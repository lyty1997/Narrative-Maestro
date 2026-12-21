/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供API 应用错误能力及其 API 层边界。
 */

/**
 * AppError：业务 / 系统错误基类（在 shared 错误码 ABI 的纯数据之上建行为，契约见 repository-and-transaction-contract §4.3）。
 *
 * HTTP 响应只暴露 code + params（+ 409 的 current）；logMessage 仅落日志，绝不进响应体——
 * 防止把内部细节（SQL、stack、上游报文）泄露给前端。httpStatus 默认取 ERROR_HTTP_STATUS[code]，
 * 个别场景可覆盖（同一 code 在不同上下文用不同状态码，M1 暂不需要但保留入口）。
 */
import { ERROR_HTTP_STATUS } from "@narrative-maestro/shared";
import type {
  ConflictErrorCode,
  ContentSafetyBlockedErrorCode,
  ContentSafetyBlockedTerm,
  ErrorCode,
  ErrorParams
} from "@narrative-maestro/shared";

export interface AppErrorOptions {
  params?: ErrorParams;
  httpStatus?: number;
  logMessage?: string;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly params: ErrorParams;
  readonly httpStatus: number;
  // 显式 `| undefined`（非可选属性）：exactOptionalPropertyTypes 下允许赋 undefined，onError 读时判空。
  readonly logMessage: string | undefined;

  constructor(code: ErrorCode, opts: Readonly<AppErrorOptions> = {}) {
    // Error.message 用 logMessage（仅内部 / 日志可见），缺省退化为 code 本身，便于日志定位。
    super(opts.logMessage ?? code, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.params = opts.params ?? {};
    this.httpStatus = opts.httpStatus ?? ERROR_HTTP_STATUS[code];
    this.logMessage = opts.logMessage;
  }
}

export class RateLimitError extends AppError {
  constructor(
    readonly limit: number,
    readonly remaining: number,
    readonly retryAfter: number
  ) {
    super("request.rate_limit_exceeded");
  }
}

/**
 * 409 冲突错误：额外携带服务端当前值快照 current（供前端对比 / 覆盖 / 放弃，§2.2a）。
 * onError 命中本类时在响应体加 `current` 字段。
 */
export class ConflictError extends AppError {
  // current 用 unknown：后端 throw 时由 caller 构造具体快照，onError 只回传不关心其形状；
  // 前端的强类型快照走 shared 的 ConflictErrorResponse<C, TCurrent>（wire 层），与后端 throw 解耦。
  readonly current: unknown;

  constructor(code: ConflictErrorCode, current: unknown, opts: Readonly<AppErrorOptions> = {}) {
    super(code, opts);
    this.name = "ConflictError";
    this.current = current;
  }
}

/**
 * 422 内容合规错误：顶层 blocked_terms 是前端定位用快照，不得写入日志。
 * code 取内容安全子集（content_safety.blocked / .revert_blocked，#99），驱动前端差异化引导文案。
 */
export class ContentSafetyError extends AppError {
  override readonly code: ContentSafetyBlockedErrorCode;
  readonly blockedTerms: readonly ContentSafetyBlockedTerm[];
  readonly blockedTermsTruncated: boolean;

  constructor(
    code: ContentSafetyBlockedErrorCode,
    blockedTerms: readonly ContentSafetyBlockedTerm[],
    blockedTermsTruncated: boolean,
    opts: Readonly<AppErrorOptions> = {}
  ) {
    super(code, opts);
    this.name = "ContentSafetyError";
    this.code = code;
    this.blockedTerms = blockedTerms;
    this.blockedTermsTruncated = blockedTermsTruncated;
  }
}
