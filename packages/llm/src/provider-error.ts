/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 provider 与 Gateway 之间可分类、可重试且不泄漏上游正文的错误边界。
 */

import type { ErrorParams, LlmStreamErrorCode } from "@narrative-maestro/shared";

export interface LlmProviderErrorOptions {
  readonly code: LlmStreamErrorCode;
  readonly retryable: boolean;
  readonly params?: ErrorParams;
  readonly retryAfterMs?: number | null;
  readonly cause?: unknown;
}

export class LlmProviderError extends Error {
  readonly code: LlmStreamErrorCode;
  readonly retryable: boolean;
  readonly params: ErrorParams;
  readonly retryAfterMs: number | null;

  constructor(message: string, options: Readonly<LlmProviderErrorOptions>) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LlmProviderError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.params = options.params ?? {};
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/** 适配器已验证明确未受理的回执。仍须先提交尝试终态才允许重试。 */
export class NotAcceptedError extends LlmProviderError {}
