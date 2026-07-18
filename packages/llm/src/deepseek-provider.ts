/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 DeepSeek OpenAI-compatible 单 attempt 流式调用、SSE 校验与终态 usage 提取。
 */

import { z } from "zod";

import type { LlmStreamErrorCode } from "@narrative-maestro/shared";

import type {
  LlmProvider,
  LlmProviderCallOptions,
  LlmProviderRequest,
  LlmProviderResult,
  LlmProviderStreamObserver,
  ModelId,
  ProviderId
} from "./contract.ts";
import { LlmProviderError } from "./provider-error.ts";
import { consumeSseData, SseParseError } from "./sse-parser.ts";

const SafeTokenCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DeepSeekUsageSchema = z
  .object({
    completion_tokens: SafeTokenCountSchema,
    prompt_tokens: SafeTokenCountSchema,
    prompt_cache_hit_tokens: SafeTokenCountSchema,
    prompt_cache_miss_tokens: SafeTokenCountSchema,
    total_tokens: SafeTokenCountSchema
  })
  .loose();

const DeepSeekFinishReasonSchema = z.enum([
  "stop",
  "length",
  "content_filter",
  "tool_calls",
  "insufficient_system_resource"
]);

const DeepSeekChunkSchema = z
  .object({
    id: z.string().min(1).max(240),
    model: z.string().min(1).max(160),
    choices: z
      .array(
        z
          .object({
            index: z.number().int().nonnegative(),
            delta: z
              .object({
                content: z.string().nullable().optional(),
                reasoning_content: z.string().nullable().optional()
              })
              .loose(),
            finish_reason: DeepSeekFinishReasonSchema.nullable().optional()
          })
          .loose()
      )
      .max(1),
    usage: DeepSeekUsageSchema.nullable().optional()
  })
  .loose();

type DeepSeekUsage = z.infer<typeof DeepSeekUsageSchema>;
type DeepSeekFinishReason = z.infer<typeof DeepSeekFinishReasonSchema>;

const DEFAULT_CONTEXT_LIMITS: Readonly<Record<string, number>> = {
  "deepseek-v4-flash": 1_000_000
};

export interface DeepSeekProviderConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly contextLimits?: Readonly<Record<ModelId, number>>;
  readonly fetchImpl?: typeof fetch;
}

interface FinishClassification {
  readonly status: LlmProviderResult["status"];
  readonly errorCode: LlmStreamErrorCode | null;
}

function classifyFinish(reason: DeepSeekFinishReason, content: string): FinishClassification {
  switch (reason) {
    case "stop":
      return content.length === 0
        ? { status: "failed", errorCode: "llm.empty_response" }
        : { status: "succeeded", errorCode: null };
    case "length":
      return {
        status: content.length === 0 ? "failed" : "partial_failed",
        errorCode: "llm.output_truncated"
      };
    case "content_filter":
      return {
        status: content.length === 0 ? "failed" : "partial_failed",
        errorCode: "llm.content_filtered"
      };
    case "tool_calls":
      return { status: "failed", errorCode: "llm.provider_unsupported" };
    case "insufficient_system_resource":
      return {
        status: content.length === 0 ? "failed" : "partial_failed",
        errorCode: "llm.provider_error"
      };
  }
}

function parseRetryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const normalized = value.trim();
  if (normalized.length === 0) return null;
  if (/^[0-9]+$/.test(normalized)) {
    const seconds = Number(normalized);
    return Number.isSafeInteger(seconds) && seconds <= Number.MAX_SAFE_INTEGER / 1_000
      ? seconds * 1_000
      : null;
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - Date.now());
}

function providerErrorForHttp(response: Response): LlmProviderError {
  const params = { provider_id: "deepseek", http_status: response.status } as const;
  if (response.status === 429) {
    return new LlmProviderError("DeepSeek 返回限流", {
      code: "llm.rate_limited",
      retryable: true,
      params,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"))
    });
  }
  if (response.status === 401 || response.status === 403) {
    return new LlmProviderError("DeepSeek 鉴权失败", {
      code: "llm.auth_failed",
      retryable: false,
      params
    });
  }
  return new LlmProviderError("DeepSeek 返回非成功状态", {
    code: "llm.provider_error",
    retryable: response.status >= 500,
    params
  });
}

function assertUsageArithmetic(usage: Readonly<DeepSeekUsage>): void {
  if (usage.prompt_tokens !== usage.prompt_cache_hit_tokens + usage.prompt_cache_miss_tokens) {
    throw new LlmProviderError("DeepSeek usage 的 prompt token 拆分不守恒", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: "deepseek" }
    });
  }
  if (usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) {
    throw new LlmProviderError("DeepSeek usage 的 total token 不守恒", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: "deepseek" }
    });
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null) return;
  try {
    await response.body.cancel();
  } catch {
    // 非成功响应的 body 仅用于释放连接；取消错误不能覆盖权威 HTTP 分类。
  }
}

interface ExecutionSignalScope {
  readonly signal: AbortSignal;
  didTimeout(): boolean;
  wasExternallyAborted(): boolean;
  dispose(): void;
}

function createExecutionSignalScope(timeoutMs: number, externalSignal?: AbortSignal): ExecutionSignalScope {
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;

  const onExternalAbort = (): void => {
    if (controller.signal.aborted) return;
    externallyAborted = true;
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal?.aborted === true) {
    onExternalAbort();
  } else {
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timeout = controller.signal.aborted
    ? undefined
    : setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOut = true;
        controller.abort(new Error("DeepSeek provider timeout"));
      }, timeoutMs);
  let disposed = false;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    wasExternallyAborted: () => externallyAborted,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (timeout !== undefined) clearTimeout(timeout);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  };
}

export class DeepSeekProvider implements LlmProvider {
  readonly providerId: ProviderId = "deepseek";
  readonly #apiKey: string;
  readonly #endpoint: string;
  readonly #timeoutMs: number;
  readonly #contextLimits: Readonly<Record<ModelId, number>>;
  readonly #fetch: typeof fetch;

  constructor(config: Readonly<DeepSeekProviderConfig>) {
    if (config.apiKey.trim().length === 0) throw new Error("DeepSeek apiKey 不能为空");
    const timeoutMs = config.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error("DeepSeek timeoutMs 必须是正安全整数");
    }
    const baseUrl = new URL(config.baseUrl ?? "https://api.deepseek.com");
    if (baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:") {
      throw new Error("DeepSeek baseUrl 只允许 http/https");
    }

    this.#apiKey = config.apiKey;
    this.#endpoint = new URL("chat/completions", `${baseUrl.toString().replace(/\/$/, "")}/`).toString();
    this.#timeoutMs = timeoutMs;
    this.#contextLimits = config.contextLimits ?? DEFAULT_CONTEXT_LIMITS;
    this.#fetch = config.fetchImpl ?? globalThis.fetch;
  }

  async call(
    request: Readonly<LlmProviderRequest>,
    options?: Readonly<LlmProviderCallOptions>
  ): Promise<LlmProviderResult> {
    const observer: LlmProviderStreamObserver = { onDelta: () => undefined };
    return options === undefined
      ? this.callStream(request, observer)
      : this.callStream(request, observer, options);
  }

  async callStream(
    request: Readonly<LlmProviderRequest>,
    observer: Readonly<LlmProviderStreamObserver>,
    options?: Readonly<LlmProviderCallOptions>
  ): Promise<LlmProviderResult> {
    const contextLimit = this.#contextLimits[request.model];
    if (contextLimit === undefined || !Number.isSafeInteger(contextLimit) || contextLimit <= 0) {
      throw new LlmProviderError("DeepSeek 模型缺少有效 context limit", {
        code: "llm.provider_unsupported",
        retryable: false,
        params: { provider_id: this.providerId, model: request.model }
      });
    }

    const signalScope = createExecutionSignalScope(this.#timeoutMs, options?.signal);
    try {
      let response: Response;
      try {
        response = await this.#fetch(this.#endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream"
          },
          body: JSON.stringify({
            model: request.model,
            messages: request.messages,
            max_tokens: request.budgetTokens,
            stream: true,
            stream_options: { include_usage: true }
          }),
          signal: signalScope.signal
        });
      } catch (error) {
        if (signalScope.wasExternallyAborted()) {
          throw new LlmProviderError("DeepSeek 调用被任务执行层取消", {
            code: "llm.cancelled",
            retryable: false,
            params: { provider_id: this.providerId },
            cause: error
          });
        }
        if (signalScope.didTimeout()) {
          throw new LlmProviderError("DeepSeek 调用超时", {
            code: "llm.provider_timeout",
            retryable: true,
            params: { provider_id: this.providerId },
            cause: error
          });
        }
        throw new LlmProviderError("DeepSeek 网络调用失败", {
          code: "llm.network_error",
          retryable: true,
          params: { provider_id: this.providerId },
          cause: error
        });
      }

      if (!response.ok) {
        const error = providerErrorForHttp(response);
        await cancelResponseBody(response);
        throw error;
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.startsWith("text/event-stream") || response.body === null) {
        await cancelResponseBody(response);
        throw new LlmProviderError("DeepSeek 流式响应缺少 text/event-stream body", {
          code: "llm.provider_protocol_error",
          retryable: false,
          params: { provider_id: this.providerId }
        });
      }

      let providerRequestId: string | null = null;
      let finishReason: DeepSeekFinishReason | null = null;
      let terminalUsage: DeepSeekUsage | null = null;
      let content = "";
      let sawDone = false;

      try {
        await consumeSseData(response.body, async (data) => {
          if (sawDone) {
            throw new LlmProviderError("DeepSeek 在 [DONE] 后继续发送 data", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          if (data === "[DONE]") {
            sawDone = true;
            return;
          }

          let raw: unknown;
          try {
            raw = JSON.parse(data) as unknown;
          } catch (error) {
            throw new LlmProviderError("DeepSeek SSE data 不是合法 JSON", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId },
              cause: error
            });
          }
          const parsed = DeepSeekChunkSchema.safeParse(raw);
          if (!parsed.success) {
            throw new LlmProviderError("DeepSeek SSE chunk schema 非法", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId },
              cause: parsed.error
            });
          }
          const chunk = parsed.data;
          if (terminalUsage !== null) {
            throw new LlmProviderError("DeepSeek 在 terminal usage 后继续发送非 [DONE] 数据", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          if (chunk.model !== request.model) {
            throw new LlmProviderError("DeepSeek 响应 model 与执行计划不一致", {
              code: "llm.model_mismatch",
              retryable: false,
              params: {
                provider_id: this.providerId,
                model_expected: request.model,
                model_actual: chunk.model
              }
            });
          }
          if (providerRequestId !== null && providerRequestId !== chunk.id) {
            throw new LlmProviderError("DeepSeek 流内 request id 发生变化", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          providerRequestId = chunk.id;

          if (chunk.usage !== undefined && chunk.usage !== null) {
            if (chunk.choices.length !== 0) {
              throw new LlmProviderError("DeepSeek terminal usage chunk 的 choices 必须为空", {
                code: "llm.provider_protocol_error",
                retryable: false,
                params: { provider_id: this.providerId }
              });
            }
            assertUsageArithmetic(chunk.usage);
            terminalUsage = chunk.usage;
          }

          const choice = chunk.choices[0];
          if (choice === undefined) return;
          if (choice.index !== 0) {
            throw new LlmProviderError("DeepSeek M1 只接受 choice index 0", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          const thinking = choice.delta.reasoning_content;
          if (thinking !== undefined && thinking !== null && thinking.length > 0) {
            await observer.onDelta({ type: "thinking", text: thinking, redacted: false });
          }
          const delta = choice.delta.content;
          if (delta !== undefined && delta !== null && delta.length > 0) {
            content += delta;
            await observer.onDelta({ type: "content", text: delta });
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (finishReason !== null && finishReason !== choice.finish_reason) {
              throw new LlmProviderError("DeepSeek 重复发送冲突的 finish_reason", {
                code: "llm.provider_protocol_error",
                retryable: false,
                params: { provider_id: this.providerId }
              });
            }
            finishReason = choice.finish_reason;
          }
        });
      } catch (error) {
        if (error instanceof LlmProviderError) throw error;
        if (signalScope.wasExternallyAborted()) {
          throw new LlmProviderError("DeepSeek 流被任务执行层取消", {
            code: "llm.cancelled",
            retryable: false,
            params: { provider_id: this.providerId },
            cause: error
          });
        }
        if (signalScope.didTimeout()) {
          throw new LlmProviderError("DeepSeek 流读取超时", {
            code: "llm.provider_timeout",
            retryable: true,
            params: { provider_id: this.providerId },
            cause: error
          });
        }
        if (error instanceof SseParseError) {
          throw new LlmProviderError("DeepSeek SSE 帧格式非法", {
            code: "llm.provider_protocol_error",
            retryable: false,
            params: { provider_id: this.providerId },
            cause: error
          });
        }
        throw new LlmProviderError("DeepSeek 流读取中断", {
          code: "llm.network_error",
          retryable: true,
          params: { provider_id: this.providerId },
          cause: error
        });
      }

      // TypeScript 不把异步 callback 内的赋值纳入外层控制流；通过显式返回类型的 getter 重新读取终态。
      const readTerminalUsage = (): DeepSeekUsage | null => terminalUsage;
      const readFinishReason = (): DeepSeekFinishReason | null => finishReason;
      const readProviderRequestId = (): string | null => providerRequestId;
      const readSawDone = (): boolean => sawDone;
      const finalUsage = readTerminalUsage();
      const finalFinishReason = readFinishReason();
      const finalProviderRequestId = readProviderRequestId();
      const finalSawDone = readSawDone();
      if (
        !finalSawDone ||
        finalUsage === null ||
        finalFinishReason === null ||
        finalProviderRequestId === null
      ) {
        throw new LlmProviderError("DeepSeek 流缺少 [DONE]、finish_reason、request id 或 terminal usage", {
          code: "llm.provider_protocol_error",
          retryable: false,
          params: { provider_id: this.providerId }
        });
      }

      const classified = classifyFinish(finalFinishReason, content);
      const used = finalUsage.prompt_tokens + finalUsage.completion_tokens;
      return {
        callId: request.callId,
        providerRequestId: finalProviderRequestId,
        model: request.model,
        content,
        usage: {
          inputTokens: finalUsage.prompt_cache_miss_tokens,
          outputTokens: finalUsage.completion_tokens,
          cacheHitTokens: finalUsage.prompt_cache_hit_tokens,
          cacheCreationTokens: 0
        },
        status: classified.status,
        contextCapacity: { used, limit: contextLimit, utilization: used / contextLimit },
        finishReason: finalFinishReason,
        errorCode: classified.errorCode
      };
    } finally {
      signalScope.dispose();
    }
  }
}
