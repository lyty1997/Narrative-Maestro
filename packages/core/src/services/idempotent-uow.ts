/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现幂等跨存储工作单元流程及其业务不变量。
 */

/**
 * withIdempotentUnitOfWork 的实现（§7.2）——幂等 + Unit of Work 的统一编排 helper。
 *
 * 分段事务结构（见契约 §7.2）：
 *   tx1  begin 独立短事务提交 —— 让 processing 标记 / 失败终态在业务回滚后仍存活，并让并发同 key retry
 *        立刻读到 processing（→ in_progress），而非阻塞在长业务事务上。
 *   recover（可选）在外部副作用前严格核验 operation_context 对应的已提交业务结果；命中后原子补回 succeeded。
 *   tx2  业务写 + eventStore.append + markSucceeded **同一事务原子提交** —— 绝不出现「业务行落库但无成功标记」
 *        或「有成功标记但业务行回滚」的中间态。
 *   failure 业务回调抛错 → 另起事务 CAS 失败终态。若 tx2 实际已提交而客户端只收到 commit 错误，CAS 未命中
 *        后重读 succeeded / failed_final 并直接 replay，绝不降级终态或误补偿。
 *
 * 职责切分：begin / replay / conflict / in_progress 判定 + markSucceeded/Failed 状态机由本 helper 拥有；
 * 业务回调 fn 只承载业务校验 + Repository 写 + eventStore.append。N 个 service 不再各抄一遍幂等样板。
 */
import {
  CONFLICT_ERROR_CODES,
  type ConflictErrorCode,
  type ContentSafetyBlockedTerm,
  type ErrorParams
} from "@narrative-maestro/shared";

import type { TenantContext } from "../context.ts";
import type {
  CompensateEffectFn,
  ExternalEffectFn,
  IdempotentOutcome,
  IdempotentFinalFailureFn,
  IdempotentOperationContext,
  IdempotentUowFn,
  IdempotentUowOptionsBase,
  RecoverCommittedResultFn,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import {
  ConflictDomainError,
  ContentSafetyDomainError,
  ContentSafetyResultContractError,
  DomainError,
  IdempotencyCommittedResultMismatchError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyOperationContextError,
  IdempotencyFailureSnapshotError,
  IdempotencyResultProjectionError,
  SnapshotSerializationError
} from "../errors.ts";
import type {
  IdempotencyFailureInput,
  IdempotencyFailureTransitionResult
} from "../repositories/idempotency-repository.ts";
import { RepositoryConflictError } from "../repositories/pg/errors.ts";

// §6.6：M1 processing 超时默认 15 分钟（writer.generate 可在 opts 调长，本 helper 通过 deps 统一设）。
const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;

// 实现内部用的「宽」选项类型（#26）：externalEffect / compensate 均可选。公开签名 WithIdempotentUnitOfWork 用条件类型
// IdempotentUowOptions<T,E,C> 把「E≠undefined ⟺ 必带 externalEffect」及恢复上下文收紧成**调用点**不变量；
// 但本实现是单一泛型体、
// 看不到该条件收窄，无法在未解析的条件类型上按名访问 opts.externalEffect（会报「属性不存在」）。故实现承接本宽类型：
// 公开的 NoEffect / WithEffect 两变体都可赋给它（required→optional 收窄、undefined→optional 兼容），实现整体赋给
// createIdempotentUnitOfWork 返回的 WithIdempotentUnitOfWork（其 opts 为条件类型）时靠参数逆变自然对齐、无需断言。
interface IdempotentUowOptionsAny<T, E, C> extends IdempotentUowOptionsBase<T> {
  // 显式 `| undefined`（exactOptionalPropertyTypes）：使 NoEffect 变体的 `externalEffect?: undefined` 与
  // WithEffect 变体的 `externalEffect: ExternalEffectFn<E>` 都能赋给本宽类型——否则前者的显式 undefined 不被接受，
  // 实现整体无法赋给公开条件类型签名。
  externalEffect?: ExternalEffectFn<E, C> | undefined;
  compensateExternalEffect?: CompensateEffectFn<E> | undefined;
  operationContext?: IdempotentOperationContext<C> | undefined;
  recoverCommittedResult?: RecoverCommittedResultFn<T, C> | undefined;
}

export interface IdempotentUowDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  // processing 行的存活时长；超时即视为前次崩溃，后续同 key + 同 hash 可 reclaim 重试。
  readonly idempotencyTtlMs?: number;
  // 记失败终态（tx3）本身失败时的观测钩子（DB 抖动等）。不传则次级错误被吞掉——
  // 但绝不掩盖原始业务错误（见下 catch）；processing 行留到 expiresAt 由后续重试 reclaim。
  readonly onBackgroundError?: (context: string, err: unknown) => void;
}

// 失败分类结果：决定记 failed_final 还是 failed_retryable，以及落库的错误体形状。
interface FailureClassificationBase {
  readonly final: boolean;
  readonly errorCode: string;
  readonly httpStatus: number;
  readonly params: ErrorParams;
}

type FailureClassification =
  | FailureClassificationBase
  | (FailureClassificationBase & { readonly responseBody: unknown })
  | (FailureClassificationBase & { readonly current: unknown })
  | (FailureClassificationBase & {
      readonly blockedTerms: readonly ContentSafetyBlockedTerm[];
      readonly blockedTermsTruncated: boolean;
    });

const CONFLICT_ERROR_CODE_SET: ReadonlySet<string> = new Set(CONFLICT_ERROR_CODES);

function classifyFailure(err: unknown): FailureClassification {
  if (err instanceof IdempotencyFailureSnapshotError) {
    return {
      final: err.final,
      errorCode: err.errorCode,
      httpStatus: err.responseStatus,
      params: {},
      responseBody: err.responseBody
    };
  }
  // 内容合规拒绝携前端高亮所需命中快照；必须随 failed_final 一起冻结，replay 不重新扫描正文。
  if (err instanceof ContentSafetyDomainError) {
    return {
      final: true,
      errorCode: err.code,
      httpStatus: err.httpStatus,
      params: err.params,
      blockedTerms: err.blockedTerms,
      blockedTermsTruncated: err.blockedTermsTruncated
    };
  }
  // ConflictDomainError 必须先于 DomainError：三类章节冲突的 current 是首次失败时的冻结快照，必须随失败体一起落库，
  // replay 不得重新读库。专用类型由构造器钉死 final=true；这里仍显式写 true，避免未来父类字段改动破坏契约。
  if (err instanceof ConflictDomainError) {
    // 泛型 class 经 instanceof 收窄会丢成 ConflictDomainError<any>；构造器已把 C 约束为 ConflictErrorCode，
    // 这里恢复该静态上界，避免 any 逃逸到持久化分类。
    const conflict = err as ConflictDomainError<ConflictErrorCode>;
    return {
      final: true,
      errorCode: conflict.code,
      httpStatus: conflict.httpStatus,
      params: conflict.params,
      current: conflict.current
    };
  }
  // DomainError：service facade 的业务拒绝，自带终态语义 + 错误码 + params。
  if (err instanceof DomainError) {
    // CONFLICT_ERROR_CODES 的 wire 契约要求 current 必填。普通 DomainError 无法携带这份快照，若漏用了它，
    // 必须 fail closed 成 final 500；否则首次请求与 replay 会产出缺 current 的畸形 409，且永远占住幂等 key。
    if (CONFLICT_ERROR_CODE_SET.has(err.code)) {
      return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
    }
    return {
      final: err.idempotencyFinal,
      errorCode: err.code,
      httpStatus: err.httpStatus,
      params: err.params
    };
  }
  // RepositoryConflictError：确定性业务冲突（唯一约束撞了 / 草稿版本冲突）。**防御网**——正常写路径下 service
  // facade 已在 fn 内经 translateRepositoryConflict 把它翻成 DomainError（走上面的分支，携全量 params），
  // 故这里通常不可达；保留是 defense-in-depth：万一某写路径漏翻译让它冒泡至此，也兜成 final（同 #8 教训：
  // 确定性错误重试必再抛，绝不能落 failed_retryable 造成重试风暴）。httpStatus 由 apps/api 据 code 映射，
  // 409 仅审计占位；params 空（主路径的全量 params 由 service 翻译时据 command 构造，此防御路径不复现该上下文）。
  if (err instanceof RepositoryConflictError) {
    // 与上面的 DomainError 同理：漏翻译的 ConflictErrorCode 没有可信 current，不能伪造 409。
    if (CONFLICT_ERROR_CODE_SET.has(err.code)) {
      return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
    }
    return { final: true, errorCode: err.code, httpStatus: 409, params: {} };
  }
  // resourceIdOf / toSnapshot 违反纯函数契约抛错（#8/#73，§7.2 成功结果投影）。
  // 确定性映射 bug 重试必再抛 → 归 final（避免 failed_retryable 的重试风暴）；对外仍 system.unknown/500
  // 不泄露内部。UoW 已在抛出前经 onBackgroundError 响亮上报，此处只决定落库终态。放在默认分支前拦截。
  if (err instanceof IdempotencyResultProjectionError) {
    return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
  }
  // operation_context 缺失/损坏时重新生成 identity 会重复外部资源；这是确定性持久化不变量损坏，必须冻结。
  if (err instanceof IdempotencyOperationContextError) {
    return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
  }
  // 主资源存在却无法精确证明是首次提交结果：继续执行会重插/误碰外部资源，必须冻结并人工对账。
  if (err instanceof IdempotencyCommittedResultMismatchError) {
    return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
  }
  // 可替换内容安全 adapter 的结果 schema 漂移是确定性契约缺陷；冻结 500，避免同 key 无限 retryable。
  if (err instanceof ContentSafetyResultContractError) {
    return { final: true, errorCode: "system.unknown", httpStatus: 500, params: {} };
  }
  // 未预期错误：可重试、不污染为 final；error_code 落 system.unknown，响应体不泄露内部细节。
  return { final: false, errorCode: "system.unknown", httpStatus: 500, params: {} };
}

export function createIdempotentUnitOfWork(deps: Readonly<IdempotentUowDeps>): {
  withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
} {
  const ttlMs = deps.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const { withTenantTransaction } = deps;

  // tx3：另起事务记失败终态。best-effort——次级失败经 onBackgroundError 上报后吞掉，不覆盖原始业务错误。
  // cls 由调用方（catch 块）先分类好传入：补偿判断（§3.2 三条件之一 final）与本函数共用同一份分类，避免重复 classify。
  async function markFailure(
    ctx: TenantContext,
    recordId: string,
    cls: FailureClassification,
    originalError: unknown,
    onFinalFailure: IdempotentFinalFailureFn | undefined,
    transactionOptions: IdempotentUowOptionsBase<unknown>["transactionOptions"]
  ): Promise<IdempotencyFailureTransitionResult> {
    const responseBody =
      "responseBody" in cls
        ? cls.responseBody
        : "blockedTerms" in cls
          ? {
              error_code: cls.errorCode,
              params: cls.params,
              blocked_terms_truncated: cls.blockedTermsTruncated,
              blocked_terms: cls.blockedTerms
            }
          : "current" in cls
            ? { error_code: cls.errorCode, params: cls.params, current: cls.current }
            : { error_code: cls.errorCode, params: cls.params };
    const input: IdempotencyFailureInput = {
      id: recordId,
      responseStatus: cls.httpStatus,
      // 错误体不含 meta：普通错误为 { error_code, params }；冲突额外冻结 current；内容安全额外冻结
      // blocked_terms。replay 时 apps/api
      // 直接据此包响应，并补本次请求的 meta；绝不重读业务表覆盖首次冲突快照。
      responseBody,
      errorCode: cls.errorCode
    };
    return withTenantTransaction(
      ctx,
      async (tx) => {
        const transition = cls.final
          ? await tx.idempotency.markFailedFinal(input)
          : await tx.idempotency.markFailedRetryable(input);
        // 必须在 CAS 之后：若 tx2 已实际提交而这里只收到 ambiguous error，transition 会返回已有 succeeded，
        // 此时绝不能误写失败审计。hook 与本次真正落定的 failed_final 同事务提交。
        if (transition.kind === "marked" && cls.final && onFinalFailure !== undefined) {
          await onFinalFailure(tx, originalError);
        }
        return transition;
      },
      transactionOptions
    );
  }

  // 实现显式声明泛型 <T, E, C> 并显式标注参数（钩子产出与恢复上下文得以按名收窄）；
  // 签名与 WithIdempotentUnitOfWork 一致。
  const withIdempotentUnitOfWork = async <T, E = undefined, C = undefined>(
    ctx: TenantContext,
    opts: IdempotentUowOptionsAny<T, E, C>,
    fn: IdempotentUowFn<T, E>
  ): Promise<IdempotentOutcome<T>> => {
    // ── tx1：begin（独立提交）─────────────────────────────────────────────────
    const begun = await withTenantTransaction(
      ctx,
      (tx) =>
        tx.idempotency.begin({
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash: opts.requestHash,
          ...(opts.legacyRuleSnapshotHash === undefined
            ? {}
            : { legacyRuleSnapshotHash: opts.legacyRuleSnapshotHash }),
          ...(opts.legacyRuleIntentHash === undefined
            ? {}
            : { legacyRuleIntentHash: opts.legacyRuleIntentHash }),
          ...(opts.compatibleRequestHashes === undefined
            ? {}
            : { compatibleRequestHashes: opts.compatibleRequestHashes }),
          ...(opts.operationContext === undefined
            ? {}
            : { operationContext: opts.operationContext.initialValue }),
          expiresAt: new Date(Date.now() + (opts.processingTtlMs ?? ttlMs))
        }),
      opts.transactionOptions
    );

    switch (begun.kind) {
      case "in_progress":
        throw new IdempotencyInProgressError();
      case "conflict":
        throw new IdempotencyConflictError();
      case "replay_success":
      case "replay_failure":
        // 命中重放：回首次持久化的 status + 响应体快照（成功=资源快照 / 失败=错误体）。
        // apps/api 据 responseStatus 包 wire 响应，meta 用当次 replay 请求（业务一致，非逐字节）。
        return { replayed: true, responseStatus: begun.responseStatus, responseBody: begun.responseBody };
      case "started":
        break;
      default: {
        const exhaustive: never = begun;
        throw new Error(`withIdempotentUnitOfWork：未处理 begin 结果 ${JSON.stringify(exhaustive)}`);
      }
    }

    const recordId = begun.record.id;

    // effectRan：externalEffect 是否成功执行完毕。补偿（§3.2）只在「钩子已建副作用」时才有意义——钩子自身失败
    // （effectRan=false）时副作用可能没建/建了一半，留给重试 reclaim，不补偿。effect/effectRan 提到 try 外声明，
    // 让 catch 也能读到（catch 与 try 同级）。不能用 `effect !== undefined` 替代 effectRan：钩子可能合法返回
    // undefined（如 createRepo 的 Promise<void>），那样会把「已建仓」误判成「没建」。
    let effectRan = false;
    let effect: E = undefined as E;
    let operationContext: C = undefined as C;

    // 成功投影与状态落库被 tx2 / 恢复事务共用；调用方 mapper 的确定性失败必须在事务内回滚并冻结 final。
    const persistSuccess = async (tx: TenantDb, value: T): Promise<unknown> => {
      let responseBody: unknown;
      let resourceId: string;
      try {
        resourceId = opts.resourceIdOf(value);
      } catch (resourceErr) {
        deps.onBackgroundError?.("idempotency.resourceIdOf", resourceErr);
        throw new IdempotencyResultProjectionError("resourceIdOf", resourceErr);
      }
      try {
        responseBody = opts.toSnapshot(value);
      } catch (snapErr) {
        deps.onBackgroundError?.("idempotency.toSnapshot", snapErr);
        throw new SnapshotSerializationError(snapErr);
      }
      await tx.idempotency.markSucceeded({
        id: recordId,
        responseStatus: opts.successStatus,
        responseBody,
        resourceType: opts.resourceType,
        resourceId
      });
      return responseBody;
    };

    // tx1(begin) 已独立提交（processing 行存活）→ 可选恢复 → 外部副作用钩子（§3.2）→ tx2 业务原子。
    // 恢复、钩子、tx2 同处一个 try：任一失败都走 failure CAS；final 且钩子已执行时才 best-effort 补偿。
    try {
      // 需要恢复身份的 operation 必须只使用 tx1 返回的首次持久化值。新建与 reclaim 统一走严格 decoder；
      // 历史 processing/retryable 行若缺列值或形状损坏，不能生成新 identity 猜测恢复，冻结 final 500 并告警。
      if (opts.operationContext !== undefined) {
        try {
          operationContext = opts.operationContext.decode(begun.record.operationContext);
        } catch (contextErr) {
          deps.onBackgroundError?.("idempotency.operationContext", contextErr);
          throw new IdempotencyOperationContextError(contextErr);
        }
      }

      // ── 已提交结果恢复（#94）：只在稳定 context 上启用，且必须先于任何外部调用。恢复器仅查询和严格校验；
      // 命中后由 UoW 在同一短事务投影快照 + CAS succeeded，再按 replay 返回，不重跑外部副作用或业务写。
      const recoverCommittedResult = opts.recoverCommittedResult;
      if (recoverCommittedResult !== undefined) {
        try {
          const recovered = await withTenantTransaction(
            ctx,
            async (tx) => {
              const found = await recoverCommittedResult(tx, operationContext);
              if (found.kind === "not_found") return found;
              const responseBody = await persistSuccess(tx, found.result);
              return { kind: "recovered" as const, responseBody };
            },
            opts.transactionOptions
          );
          if (recovered.kind === "recovered") {
            return {
              replayed: true,
              responseStatus: opts.successStatus,
              responseBody: recovered.responseBody
            };
          }
        } catch (recoveryErr) {
          if (recoveryErr instanceof IdempotencyCommittedResultMismatchError) {
            deps.onBackgroundError?.("idempotency.recoverCommittedResult", recoveryErr);
          }
          throw recoveryErr;
        }
      }

      // ── 外部副作用钩子：tx1 提交后、tx2 开启前（仅 begin=started 走到这里，replay 已在上面 return，不重复副作用）──
      // 无钩子（createChapter 等纯 PG 写）→ effect 保持 undefined（此时公开签名已保证 E=undefined），与改造前行为一致。
      // 上面 `undefined as E` 是单一泛型实现体内无法回避的局部占位断言，但**已由类型层背书**（#26 已落地）：
      // 公开签名 IdempotentUowOptions<T,E,C> 按 [E] extends [undefined] 分流 NoEffect / WithEffect，把不变量
      // 「E≠undefined ⟺ 提供 externalEffect」从「调用方自律」升级为**调用点类型约束**——「钉死非 undefined E 却省略
      // externalEffect」这一非法组合类型层不可达（原可编译却运行期 effect=undefined 漏给 fn → TypeError）。
      // 于是无钩子路径下 E 必为 undefined，`undefined as E` 恒等安全；有钩子路径 effect 随即被下面的钩子产出覆盖。
      if (opts.externalEffect) {
        effect = await opts.externalEffect(ctx, operationContext);
        effectRan = true;
      }

      // ── tx2：业务写 + append + markSucceeded 同一事务原子 ─────────────────────────
      const result = await withTenantTransaction(
        ctx,
        async (tx) => {
          const value = await fn(tx, effect);
          // resourceIdOf / toSnapshot 是纯投影契约（§7.2）：无 IO、确定性。它们落在 tx2「决定成败」边界内是刻意的——
          // markSucceeded 必须与业务写 + append 原子（不留「有成功标记但快照无效」或反之的中间态）。
          // 但若 mapper 违反纯函数契约抛错（#8：意外 null / 不可序列化字段），裸抛会被外层 catch 误归为
          // 「未预期瞬时错误 → failed_retryable」→「本应成功的写被回滚 + 确定性 bug 被判可重试」的重试风暴。
          // 故在此显式捕获：onBackgroundError 响亮上报（不埋雷）+ 转成 SnapshotSerializationError
          // （classifyFailure 归 final）；tx2 照常回滚（拿不到有效快照就不留半成品成功行），但落 failed_final。
          await persistSuccess(tx, value);
          return value;
        },
        opts.transactionOptions
      );
      return { replayed: false, result };
    } catch (err) {
      // ── failure CAS：异常不能证明 tx2 回滚。若 CAS 未命中且重读已有终态，直接 replay，且不得补偿。──
      const cls = classifyFailure(err);
      try {
        const transition = await markFailure(
          ctx,
          recordId,
          cls,
          err,
          opts.onFinalFailure,
          opts.transactionOptions
        );
        if (transition.kind !== "marked") {
          return {
            replayed: true,
            responseStatus: transition.responseStatus,
            responseBody: transition.responseBody
          };
        }
      } catch (markErr) {
        deps.onBackgroundError?.("idempotency.markFailure", markErr);
      }
      // ── 补偿外部副作用（§3.2，回应 #10）：仅 final + 钩子已成功执行 + 调用方提供补偿器，三者同时满足才拆。──
      // retryable 不补偿（留副作用给同 key 重试 reclaim 复用）；钩子未成功执行不补偿（无副作用可拆 / 留给 reclaim）。
      // best-effort：补偿自身抛错经 onBackgroundError 上报，**不覆盖**下面 rethrow 的原始业务错误。
      if (cls.final && effectRan && opts.compensateExternalEffect) {
        try {
          await opts.compensateExternalEffect(effect, ctx);
        } catch (compErr) {
          deps.onBackgroundError?.("idempotency.compensateExternalEffect", compErr);
        }
      }
      throw err;
    }
  };

  return { withIdempotentUnitOfWork };
}
