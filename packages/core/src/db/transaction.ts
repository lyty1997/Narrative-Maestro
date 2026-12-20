/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装带租户上下文的 PostgreSQL 事务执行边界。
 */

/**
 * 事务 helper 与 Repository 工厂边界（§5 / §7.2）。
 *
 * 类型签名 + withTenantTransaction / withSystemTransaction 的 PG 实现（A.05-3）；Repository 工厂
 * （buildTenantDb / buildSystemDb）由 A.05-4 注入；幂等 UoW（withIdempotentUnitOfWork）的实现见
 * services/idempotent-uow.ts（A.07 service facade）。
 *
 * 核心约束：所有业务库访问都在 withTenantTransaction 内完成，事务里先 set_config 设 app.tenant_id/app.user_id
 * （RLS 上下文），再创建只绑定本事务的 Repository 工厂（TenantDb）。Repository 不再单独接收裸 db。
 */
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import type { CommandContext, TenantContext } from "../context.ts";
import type { AuthRepository } from "../repositories/auth-repository.ts";
import type { AutoReviewScanRepository } from "../repositories/auto-review-scan-repository.ts";
import type { AutoReviewProjectionRepository } from "../repositories/auto-review-projection-repository.ts";
import type { WritingAttemptRepository } from "../repositories/writing-attempts.ts";
import type { WritingRepository } from "../repositories/writing-repository.ts";
import type { MaterialRepository } from "../repositories/material-repository.ts";
import type { CatalogRepository } from "../repositories/catalog-repository.ts";
import type { ChapterRepository } from "../repositories/chapter-repository.ts";
import type { CliRepository, CliIdentityReader } from "../repositories/cli-repository.ts";
import type { ChapterVersionRepository } from "../repositories/chapter-version-repository.ts";
import type { ConversationRepository } from "../repositories/conversation-repository.ts";
import type { EventStoreRepository } from "../repositories/eventstore-repository.ts";
import type { IdempotencyRepository } from "../repositories/idempotency-repository.ts";
import type { OutlineRepository } from "../repositories/outline-repository.ts";
import type { ProjectRepository } from "../repositories/project-repository.ts";
import type { ReviewReportRepository } from "../repositories/review-report-repository.ts";
import type { RuleRepository } from "../repositories/rule-repository.ts";
import type { TenantRepository } from "../repositories/tenant-repository.ts";
import type { TenantMemberReader } from "../repositories/tenant-member-reader.ts";
import type { UsageRepository } from "../repositories/usage-repository.ts";
import type { VolumeRepository } from "../repositories/volume-repository.ts";
import type { DbClient } from "./client.ts";
import { setLocalStatementTimeout, setTenantSession } from "./raw-sql.ts";
import * as schema from "./schema.ts";

// 绑定到单一事务 + RLS ctx 的 Repository 工厂（§5.2）。
export interface TenantDb {
  cli: CliRepository;
  projects: ProjectRepository;
  conversations: ConversationRepository;
  volumes: VolumeRepository;
  rules: RuleRepository;
  outlines: OutlineRepository;
  chapters: ChapterRepository;
  catalog: CatalogRepository;
  materials: MaterialRepository;
  writings: WritingRepository;
  writingAttempts: WritingAttemptRepository;
  // chapter_versions 台账（A.11）：与 chapters 同租户事务内写，append chapter.published 同事务原子（§7.2）。
  chapterVersions: ChapterVersionRepository;
  // Reviewer 完整内部报告历史；#130 与事件/章节状态在本 tenant transaction 内原子组合。
  reviewReports: ReviewReportRepository;
  usage: UsageRepository;
  idempotency: IdempotencyRepository;
  eventStore: EventStoreRepository;
  tenantMembers: TenantMemberReader;
  autoReviewProjection: AutoReviewProjectionRepository;
}

// 系统事务：仅 migration / maintenance / 测试 fixture（§5.3），不绕 RLS 跑普通业务。
// 系统池仅开放 bootstrap/auth 和自动审核最小只读工作集；业务写入必须走 withTenantTransaction。
export interface SystemDb {
  cliIdentity: CliIdentityReader;
  tenants: TenantRepository;
  // auth：sessions / users 读写（方案甲后端自管 session）。与 tenants 同属系统池——都是全局无 RLS 表，
  // 登录期还没 tenantId，必须 BYPASSRLS 才能按 user/session 查。不暴露业务 project/chapter（见上注）。
  auth: AuthRepository;
  // 唯一跨租户审核入口：只枚举最小工作项，不暴露业务写仓储。
  autoReviewScan: AutoReviewScanRepository;
}

export type TenantTransactionFn<T> = (tx: TenantDb) => Promise<T>;
export type SystemTransactionFn<T> = (tx: SystemDb) => Promise<T>;

export interface TenantTransactionOptions {
  /** 需要将多条只读查询合并成同一时点时使用。不会放宽写事务。 */
  readonly readSnapshot?: true;
  /** 当前 tenant transaction 的单条 SQL 上限；省略时沿用 app pool 的全局 statement_timeout。 */
  readonly statementTimeoutMs?: number;
}

// withTenantTransaction（§5.1）：开事务 → 可选收紧 statement_timeout → SET LOCAL RLS → 建 TenantDb → commit/rollback。
export type WithTenantTransaction = <T>(
  ctx: TenantContext,
  fn: TenantTransactionFn<T>,
  options?: Readonly<TenantTransactionOptions>
) => Promise<T>;

// withSystemTransaction（§5.3）。
export type WithSystemTransaction = <T>(fn: SystemTransactionFn<T>) => Promise<T>;

// 外部副作用钩子（A.11 / chapter-publish-spec §3.2）：在 tx1(begin 已提交) 之后、tx2(业务) 之前执行的
// **非事务**副作用——如 Gitea 建仓 / commit。这样 PG 业务事务不必在外部 HTTP 往返期间持有连接（§7.3 理想时序：
// 把「调外部系统」从「持有 DB 行锁的临界区内」挪到临界区之前）。产出值 E 透传给业务回调 fn 作第二参（如 { sha }）。
// C 是经 operation 专属 decoder 校验后的不可变恢复上下文；无此需求的操作取默认 undefined。
// 仅 begin=started（首次 / reclaim）才执行；replay 命中**不执行**（避免重复副作用）。
export type ExternalEffectFn<E, C = undefined> = (ctx: TenantContext, operationContext: C) => Promise<E>;

// 外部副作用补偿钩子（chapter-publish-spec §3.2，回应 #10）：当业务以**终态(final)**失败、且 externalEffect 钩子
// **已成功执行过**时，UoW 在 markFailure 之后 best-effort 调用它拆掉钩子建立的副作用（如 createProject 删孤儿 Gitea
// 仓）。retryable 失败**不**调用——留副作用给同 key 重试 reclaim 复用（createRepo create-or-get / commit content_hash）。
// 收 effect（钩子产出，定位要拆什么）+ ctx，返回 void。补偿自身抛错由 UoW 吞掉经 onBackgroundError 上报，绝不覆盖
// 要返回用户的原始业务错误。opt-in：不提供 = 不补偿（publish/revert 的 commit 残留按 §3.5-④ 对账处理，不删历史 commit）。
export type CompensateEffectFn<E> = (effect: E, ctx: TenantContext) => Promise<void>;

// 失败终态事务内钩子：仅当本次 CAS 确实把 processing 推进到 failed_final 后执行，并与该终态同事务提交。
// 只允许本地 PG 写（典型为审计事件）；不得调用外部系统。钩子失败会回滚终态，由 onBackgroundError 响亮上报。
export type IdempotentFinalFailureFn = (tx: TenantDb, error: unknown) => Promise<void>;

// 幂等 UoW 的业务回调：tx = 绑定本事务的 TenantDb；effect = externalEffect 钩子产出（无钩子时为 undefined）。
// E 默认 undefined（与 IdempotentUowOptions / WithIdempotentUnitOfWork 的泛型默认一致）。
// 兼容旧形：仅收 tx 的回调（如 createChapter）在结构上仍可赋给本类型（少一个参数可赋给多一个参数的函数）。
export type IdempotentUowFn<T, E = undefined> = (tx: TenantDb, effect: E) => Promise<T>;

// ── 幂等 UoW 选项（§7.2）：分三层把「E 与 externalEffect 必须一致」收紧成类型层不变量（#26）───────────────
// 共用骨架：CommandContext（operationType + idempotencyKey）+ service 算好的 requestHash + 成功落库描述
// （status 语义 / 资源标识 / 快照序列化器）。T = 业务回调返回的 domain 结果。
export interface IdempotentUowOptionsBase<T> extends CommandContext {
  requestHash: string;
  /** 当前 operation 的所有 tenant transaction 局部选项；Writer 用它保证 shutdown 有界收敛。 */
  transactionOptions?: Readonly<TenantTransactionOptions>;
  // 覆盖单次 operation 的 processing TTL；Writer 流式任务按契约使用 60 分钟，其余沿用 helper 缺省值。
  processingTtlMs?: number;
  // 历史规范化兼容值；只能由 service 从同一 domain command 的等价旧表示计算，不能用来放宽业务差异。
  compatibleRequestHashes?: readonly string[];
  legacyRuleSnapshotHash?: string;
  legacyRuleIntentHash?: string;
  // 业务成功语义状态：资源新建=201 / 其余=200。写入幂等表 response_status；apps/api replay 时复用（meta 仍用当次请求）。
  // 这是"业务成功语义"（是否新建资源）而非 HTTP method/route，故不违反 §8「HTTP 概念不进 service」。
  successStatus: number;
  resourceType: string; // 资源类型（如 "chapter"），审计/索引
  // 从 tx2 实际结果提取成功主资源 ID；无变化短路 / reclaim 不得写入本次未使用的候选 ID。
  resourceIdOf: (result: T) => string;
  // domain 结果 → 可持久化 JSON 快照的纯函数。A.08 注入 domain→wire 资源映射，使快照 JSON-safe 且 replay 业务一致；
  // 注入而非 core 内写：core 不 import wire DTO（§2 分层），只调用调用方给的序列化器。
  toSnapshot: (result: T) => unknown;
  // 可选失败审计：与 failed_final CAS 原子提交；retryable、已有终态及 replay 均不调用。
  onFinalFailure?: IdempotentFinalFailureFn;
}

// 需要跨存储恢复身份的 operation 提供候选值 + 严格 decoder。候选只在首次 begin 写入；reclaim 使用 DB 首次值。
export interface IdempotentOperationContext<C> {
  readonly initialValue: C;
  readonly decode: (value: unknown) => C;
}

// 已提交结果恢复（#94）：只读并严格验证 operation_context 对应的业务结果；命中后由 UoW 在同一事务
// 投影成功快照并 CAS markSucceeded。恢复器自身不得调用外部系统，也不得改幂等状态。
export type IdempotencyCommittedResultRecovery<T> =
  { readonly kind: "not_found" } | { readonly kind: "recovered"; readonly result: T };
export type RecoverCommittedResultFn<T, C> = (
  tx: TenantDb,
  operationContext: C
) => Promise<IdempotencyCommittedResultRecovery<T>>;

type IdempotentOperationContextOptions<T, C> = [C] extends [undefined]
  ? { readonly operationContext?: undefined; readonly recoverCommittedResult?: undefined }
  : {
      readonly operationContext: IdempotentOperationContext<C>;
      readonly recoverCommittedResult?: RecoverCommittedResultFn<T, C>;
    };

// 无外部副作用钩子变体（E=undefined）：externalEffect / compensate 只能缺省或显式 undefined——纯 PG 写路径（createChapter）。
export interface IdempotentUowOptionsNoEffect<T> extends IdempotentUowOptionsBase<T> {
  externalEffect?: undefined;
  compensateExternalEffect?: undefined;
  operationContext?: undefined;
  recoverCommittedResult?: undefined;
}

// 有外部副作用钩子变体（E≠undefined）：externalEffect **必填**（E 由其产出类型确定），compensate 可选（opt-in 拆副作用）。
// 见 ExternalEffectFn / CompensateEffectFn。createProject（建 Gitea 仓）/ chapter publish·revert（commit）走此变体。
export type IdempotentUowOptionsWithEffect<T, E, C = undefined> = IdempotentUowOptionsBase<T> &
  IdempotentOperationContextOptions<T, C> & {
    externalEffect: ExternalEffectFn<E, C>;
    compensateExternalEffect?: CompensateEffectFn<E>;
  };

// 公开选项类型：按 E 是否为 undefined **在类型层**分流到上面两变体（#26 收紧核心）——
//   E=undefined ⟺ 无钩子（NoEffect）；E≠undefined ⟺ 必须提供 externalEffect（WithEffect）。
// 于是「显式钉死非 undefined E 却省略 externalEffect」这一非法组合类型层不可达（改造前 externalEffect 是与 E 无关的
// 可选属性，钉 IdempotentUowOptions<T,{sha}> 却漏 externalEffect 时编译零报错，运行期却 effect=undefined 漏给 fn
// → 读 effect.sha 崩 TypeError）。用 [E] 元组包裹避免裸 `E extends undefined` 触发联合分发。
// 注意：从 externalEffect 的返回类型**推断 E 进条件类型**会退化（inference into conditional types），故 create 路径
// 的调用方须显式给出具体 E（需要恢复上下文时也给出 C），不能依赖裸推断——见各 service 调用点注释。
export type IdempotentUowOptions<T, E = undefined, C = undefined> = [E] extends [undefined]
  ? IdempotentUowOptionsNoEffect<T>
  : IdempotentUowOptionsWithEffect<T, E, C>;

// withIdempotentUnitOfWork 的返回（§7.2）：首次执行带 domain 结果；命中重放带首次持久化的 status + 快照响应体。
// 失败 replay(failed_final) / in_progress / conflict / 未预期错误 → 一律 throw（DomainError，由 apps/api 边界映射）。
// apps/api 据 replayed 分流：首次 → domain→wire 映射；重放 → responseBody 直接作 wire 响应体（配当次 meta + responseStatus）。
export type IdempotentOutcome<T> =
  | { readonly replayed: false; readonly result: T }
  | { readonly replayed: true; readonly responseStatus: number; readonly responseBody: unknown };

// withIdempotentUnitOfWork（§7.2）：begin/replay/conflict/in_progress 判定 + markSucceeded/Failed 状态机由它统一拥有；
// 业务回调只承载业务校验 + Repository 写 + eventStore.append（在成功路径 tx2 内与 markSucceeded 原子提交）。
export type WithIdempotentUnitOfWork = <T, E = undefined, C = undefined>(
  ctx: TenantContext,
  opts: IdempotentUowOptions<T, E, C>,
  fn: IdempotentUowFn<T, E>
) => Promise<IdempotentOutcome<T>>;

// ── A.05-3 PG 实现 ──────────────────────────────────────────────────────────

// 绑定到某个连接池的 Drizzle db（带 schema，支持关系查询）。
export type AppDatabase = PostgresJsDatabase<typeof schema>;
// 从 db.transaction 回调参数提取「带 schema 的事务执行器」类型；app / system 池共用同一 schema，故同型。
export type DbTransaction = Parameters<Parameters<AppDatabase["transaction"]>[0]>[0];

// Repository 工厂：给定绑定到本事务的 Drizzle 执行器，产出 TenantDb / SystemDb；实现在 A.05-4。
// 不传 ctx：租户上下文已由 set_config 注入会话（RLS 生效），Insert 入参也自带 tenantId，故工厂无需 ctx。
export type TenantDbFactory = (tx: DbTransaction) => TenantDb;
export type SystemDbFactory = (tx: DbTransaction) => SystemDb;

export interface PgTransactionDeps {
  readonly client: DbClient;
  readonly buildTenantDb: TenantDbFactory;
  readonly buildSystemDb: SystemDbFactory;
}

export interface PgTransactions {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withSystemTransaction: WithSystemTransaction;
}

/**
 * 组装 PG 事务 helper：
 * - withTenantTransaction 跑业务池（app_user），进事务先 set_config 注入 RLS 上下文，再建只绑定本事务的 TenantDb。
 * - withSystemTransaction 跑系统池（system_role，BYPASSRLS），不设 tenant 上下文，仅 bootstrap / 维护 / fixture。
 *
 * 关键：Drizzle 的 db.transaction 保证「一个事务内所有查询走同一条连接」——这是 set_config(is_local=true)
 * 与后续 Repository 查询同连接、RLS 真生效的前提（换连接则 SET LOCAL 失效）。
 */
export function createPgTransactions(deps: Readonly<PgTransactionDeps>): PgTransactions {
  const appDb = drizzle(deps.client.app, { schema });
  const systemDb = drizzle(deps.client.system, { schema });

  const withTenantTransaction: WithTenantTransaction = (ctx, fn, options) =>
    appDb.transaction(
      async (tx) => {
        if (options?.statementTimeoutMs !== undefined) {
          await setLocalStatementTimeout(tx, options.statementTimeoutMs);
        }
        await setTenantSession(tx, ctx);
        return fn(deps.buildTenantDb(tx));
      },
      options?.readSnapshot ? { isolationLevel: "repeatable read", accessMode: "read only" } : undefined
    );

  const withSystemTransaction: WithSystemTransaction = (fn) =>
    systemDb.transaction(async (tx) => fn(deps.buildSystemDb(tx)));

  return { withTenantTransaction, withSystemTransaction };
}
