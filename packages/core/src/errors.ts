/**
 * core 层域错误基类（§10 错误映射 / §7.2 幂等失败分类）。
 *
 * 分层动机：core 传输无关，**不依赖** apps/api 的 `AppError`（那是 HTTP 边界的行为类）。core 只携带稳定的
 * shared `ErrorCode` + params + httpStatus；apps/api 边界把 `DomainError` 映射成 `AppError` → 全局 onError。
 * 这与 `repositories/pg/errors.ts` 的轻量 `RepositoryConflictError` 同源思路（携 code，由边界映射），
 * 但 `DomainError` 多带 params / httpStatus / 幂等终态语义，覆盖 service facade 的业务拒绝场景。
 */
import { ERROR_HTTP_STATUS } from "@narrative-maestro/shared";
import type { ErrorCode, ErrorParams } from "@narrative-maestro/shared";

// DomainError 构造选项：httpStatus 缺省取 ERROR_HTTP_STATUS[code]（单源，避免与 shared 状态表漂移）。
export interface DomainErrorOptions {
  // 仅落日志/调试的人读消息；绝不进 HTTP 响应体（响应只暴露 code + params）。
  readonly message?: string;
  // 覆盖默认 HTTP status（同一 code 在不同上下文取不同状态码；M1 一般不传）。
  readonly httpStatus?: number;
  readonly params?: ErrorParams;
  // 幂等失败分类（§7.2）：true=确定性业务拒绝 → 记 failed_final（同 key 后续 replay 原失败）；
  // false=未预期/瞬时失败 → 记 failed_retryable（同 key 可重试，不永久占用）。缺省 true。
  readonly idempotencyFinal?: boolean;
  readonly cause?: unknown;
}

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly params: ErrorParams;
  readonly idempotencyFinal: boolean;

  constructor(code: ErrorCode, opts: Readonly<DomainErrorOptions> = {}) {
    // cause 仅在提供时传入（exactOptionalPropertyTypes 下不可传 undefined 的 cause）。
    super(opts.message ?? code, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "DomainError";
    this.code = code;
    this.httpStatus = opts.httpStatus ?? ERROR_HTTP_STATUS[code];
    this.params = opts.params ?? {};
    this.idempotencyFinal = opts.idempotencyFinal ?? true;
  }
}

/**
 * 幂等：相同作用域 + key + request_hash 的请求仍在执行（前一次 processing 未超时）。
 * 由 withIdempotentUnitOfWork 在 begin 返回 in_progress 时抛出（§10 → 409）。
 */
export class IdempotencyInProgressError extends DomainError {
  constructor() {
    super("request.idempotency_in_progress", {
      message: "幂等：相同作用域 + key + request_hash 的请求仍在执行中"
    });
  }
}

/**
 * 幂等：相同作用域 + key 被**不同** request_hash 复用（同一意图号被拿去发不同参数的写）。
 * 由 withIdempotentUnitOfWork 在 begin 返回 conflict 时抛出（§10 → 409），不执行业务。
 */
export class IdempotencyConflictError extends DomainError {
  constructor() {
    super("request.idempotency_conflict", {
      message: "幂等：相同作用域 + key 被不同 request_hash 复用"
    });
  }
}
