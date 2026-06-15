/**
 * withIdempotentUnitOfWork 的实现（§7.2）——幂等 + Unit of Work 的统一编排 helper。
 *
 * 三事务结构（见契约 §7.2「三事务结构」）：
 *   tx1  begin 独立短事务提交 —— 让 processing 标记 / 失败终态在业务回滚后仍存活，并让并发同 key retry
 *        立刻读到 processing（→ in_progress），而非阻塞在长业务事务上。
 *   tx2  业务写 + eventStore.append + markSucceeded **同一事务原子提交** —— 绝不出现「业务行落库但无成功标记」
 *        或「有成功标记但业务行回滚」的中间态。
 *   tx3  业务回调抛错 → 另起事务记失败终态（tx2 已整体回滚）。DomainError(final) → failed_final（同 key 后续 replay）；
 *        其余未预期错误 → failed_retryable（同 key 可重试，不永久占用 key）。
 *
 * 职责切分：begin / replay / conflict / in_progress 判定 + markSucceeded/Failed 状态机由本 helper 拥有；
 * 业务回调 fn 只承载业务校验 + Repository 写 + eventStore.append。N 个 service 不再各抄一遍幂等样板。
 */
import type { ErrorParams } from "@narrative-maestro/shared";

import type { TenantContext } from "../context.ts";
import type {
  IdempotentOutcome,
  IdempotentUowFn,
  IdempotentUowOptions,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import { DomainError, IdempotencyConflictError, IdempotencyInProgressError } from "../errors.ts";
import type { IdempotencyFailureInput } from "../repositories/idempotency-repository.ts";
import { RepositoryConflictError } from "../repositories/pg/errors.ts";

// §6.6：M1 processing 超时默认 15 分钟（writer.generate 可在 opts 调长，本 helper 通过 deps 统一设）。
const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;

export interface IdempotentUowDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  // processing 行的存活时长；超时即视为前次崩溃，后续同 key + 同 hash 可 reclaim 重试。
  readonly idempotencyTtlMs?: number;
  // 记失败终态（tx3）本身失败时的观测钩子（DB 抖动等）。不传则次级错误被吞掉——
  // 但绝不掩盖原始业务错误（见下 catch）；processing 行留到 expiresAt 由后续重试 reclaim。
  readonly onBackgroundError?: (context: string, err: unknown) => void;
}

// 失败分类结果：决定记 failed_final 还是 failed_retryable，以及落库的错误体形状。
interface FailureClassification {
  readonly final: boolean;
  readonly errorCode: string;
  readonly httpStatus: number;
  readonly params: ErrorParams;
}

function classifyFailure(err: unknown): FailureClassification {
  // DomainError：service facade 的业务拒绝，自带终态语义 + 错误码 + params。
  if (err instanceof DomainError) {
    return {
      final: err.idempotencyFinal,
      errorCode: err.code,
      httpStatus: err.httpStatus,
      params: err.params
    };
  }
  // RepositoryConflictError：确定性业务冲突（如草稿版本冲突）。httpStatus 由 apps/api 据 code 映射，409 仅审计占位。
  if (err instanceof RepositoryConflictError) {
    return { final: true, errorCode: err.code, httpStatus: 409, params: {} };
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
  async function markFailure(ctx: TenantContext, recordId: string, err: unknown): Promise<void> {
    const cls = classifyFailure(err);
    const input: IdempotencyFailureInput = {
      id: recordId,
      responseStatus: cls.httpStatus,
      // 错误体用 wire 形状 { error_code, params }（不含 meta），replay 时 apps/api 直接据此包错误响应 + 当次 meta。
      responseBody: { error_code: cls.errorCode, params: cls.params },
      errorCode: cls.errorCode
    };
    await withTenantTransaction(ctx, (tx) =>
      cls.final ? tx.idempotency.markFailedFinal(input) : tx.idempotency.markFailedRetryable(input)
    );
  }

  // 实现显式声明泛型 <T, E> 并显式标注参数（生成的钩子产出值得以按名收窄到 E）；签名与 WithIdempotentUnitOfWork 一致。
  const withIdempotentUnitOfWork = async <T, E = undefined>(
    ctx: TenantContext,
    opts: IdempotentUowOptions<T, E>,
    fn: IdempotentUowFn<T, E>
  ): Promise<IdempotentOutcome<T>> => {
    // ── tx1：begin（独立提交）─────────────────────────────────────────────────
    const begun = await withTenantTransaction(ctx, (tx) =>
      tx.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: opts.operationType,
        idempotencyKey: opts.idempotencyKey,
        requestHash: opts.requestHash,
        expiresAt: new Date(Date.now() + ttlMs)
      })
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

    // tx1(begin) 已独立提交（processing 行存活）→ 外部副作用钩子（§3.2）→ tx2 业务原子。
    // 钩子与 tx2 同处一个 try：两者任一失败都走 tx3 markFailure。钩子失败时外部副作用「可能已发生」，
    // 由 classifyFailure 决定 final/retryable——retryable 不删幂等行，保留同 key 自愈空间（详见 chapter-publish-spec §3.3）。
    try {
      // ── 外部副作用钩子：tx1 提交后、tx2 开启前（仅 begin=started 走到这里，replay 已在上面 return，不重复副作用）──
      // 无钩子（createChapter 等纯 PG 写）→ effect=undefined（默认 E=undefined），与改造前行为完全一致。
      // `as E` 把 `E | undefined` 收窄回 `E`。健全性依赖调用约定「提供非 undefined E ⇔ 提供 externalEffect」：
      //   - 正常用法 E 由 externalEffect 的返回类型推断，约定天然成立；
      //   - 该约定当前未在类型层强制（externalEffect 是可选属性，E 与其未关联），靠调用方自律——
      //     若有人显式钉死非 undefined E 却省略 externalEffect，else 分支会把 undefined 当 E 漏给 fn（运行期隐患）。
      // 现有消费者（createProject 传钩子 / createChapter 用默认 E=undefined）均遵守；收紧为关联联合见 #26。
      const effect = (opts.externalEffect ? await opts.externalEffect(ctx) : undefined) as E;

      // ── tx2：业务写 + append + markSucceeded 同一事务原子 ─────────────────────────
      const result = await withTenantTransaction(ctx, async (tx) => {
        const value = await fn(tx, effect);
        await tx.idempotency.markSucceeded({
          id: recordId,
          responseStatus: opts.successStatus,
          responseBody: opts.toSnapshot(value), // 由调用方注入的序列化器产出 JSON-safe 快照
          resourceType: opts.resourceType,
          resourceId: opts.resourceId
        });
        return value;
      });
      return { replayed: false, result };
    } catch (err) {
      // ── tx3：记失败终态（best-effort），随后**重新抛出原始业务错误** ──────────────
      try {
        await markFailure(ctx, recordId, err);
      } catch (markErr) {
        deps.onBackgroundError?.("idempotency.markFailure", markErr);
      }
      throw err;
    }
  };

  return { withIdempotentUnitOfWork };
}
