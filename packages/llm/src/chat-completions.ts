/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一解析 OpenAI-compatible 单 attempt 流式调用、SSE 校验与终态 usage 提取。
 */

import { z } from "zod";

import { parseUniqueJson, type LlmStreamErrorCode } from "@narrative-maestro/shared";

import type {
  LlmProvider,
  LlmProviderCallOptions,
  LlmProviderRequest,
  LlmProviderResult,
  LlmProviderStreamObserver,
  ModelId
} from "./contract.ts";
import { isFlashModel } from "./deepseek-models.ts";
import { LlmProviderError, NotAcceptedError } from "./provider-error.ts";
import { consumeSseData, SseParseError } from "./sse-parser.ts";

const SafeTokenCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ChannelUsageSchema = z
  .object({
    completion_tokens: SafeTokenCountSchema,
    prompt_tokens: SafeTokenCountSchema,
    prompt_cache_hit_tokens: SafeTokenCountSchema,
    prompt_cache_miss_tokens: SafeTokenCountSchema,
    total_tokens: SafeTokenCountSchema
  })
  .loose();

// DeepSeek 的缓存别名应与计价字段一致。已知的输出明细均包含在总数中，
// 不另行加价，也不把这些渠道专有的明细规则套到本机服务。
const DeepSeekUsageSchema = ChannelUsageSchema.extend({
  prompt_tokens_details: z.object({ cached_tokens: SafeTokenCountSchema.optional() }).optional(),
  completion_tokens_details: z
    .object({
      reasoning_tokens: SafeTokenCountSchema.optional(),
      safety_tokens: SafeTokenCountSchema.optional()
    })
    .optional()
}).refine((usage) => {
  const cached = usage.prompt_tokens_details?.cached_tokens;
  const details = usage.completion_tokens_details;
  return (
    (cached === undefined || cached === usage.prompt_cache_hit_tokens) &&
    (details?.reasoning_tokens ?? 0) <= usage.completion_tokens &&
    (details?.safety_tokens ?? 0) <= usage.completion_tokens
  );
});

// llama.cpp 的输入总量包含缓存。先拆分，再走与云端相同的守恒检查。
const LocalUsageSchema = z
  .object({
    completion_tokens: SafeTokenCountSchema,
    prompt_tokens: SafeTokenCountSchema,
    total_tokens: SafeTokenCountSchema,
    prompt_tokens_details: z.object({ cached_tokens: SafeTokenCountSchema.optional() }).optional()
  })
  .transform((u) => ({
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    total_tokens: u.total_tokens,
    prompt_cache_hit_tokens: u.prompt_tokens_details?.cached_tokens ?? 0,
    prompt_cache_miss_tokens: u.prompt_tokens - (u.prompt_tokens_details?.cached_tokens ?? 0)
  }))
  .pipe(ChannelUsageSchema);

const ChatFinishReasonSchema = z.enum([
  "stop",
  "length",
  "content_filter",
  "tool_calls",
  "insufficient_system_resource",
  "aborted"
]);

const ChatChunkSchema = z
  .object({
    id: z.string().min(1).max(240),
    model: z.string().min(1).max(160),
    error: z.never().optional(),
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
            finish_reason: ChatFinishReasonSchema.nullable().optional()
          })
          .loose()
      )
      .max(1),
    usage: DeepSeekUsageSchema.nullable().optional()
  })
  .loose();

const LocalChunkSchema = ChatChunkSchema.extend({
  usage: LocalUsageSchema.nullable().optional()
});

// 本机用量归一化后只有通用计数，DeepSeek 另有可选明细。
type ChannelUsage = z.infer<typeof DeepSeekUsageSchema>;
type ChatFinishReason = z.infer<typeof ChatFinishReasonSchema>;

export interface ChatChannel {
  readonly id: "deepseek" | "local_openai";
  readonly loopbackReplay?: boolean;
  readonly timeoutMs: number;
  readonly contextLimits: Readonly<Record<ModelId, number>>;
  open(request: Readonly<LlmProviderRequest>, signal: AbortSignal): Promise<Response>;
}

interface FinishClassification {
  readonly status: LlmProviderResult["status"];
  readonly errorCode: LlmStreamErrorCode | null;
}

function classifyFinish(reason: ChatFinishReason, content: string): FinishClassification {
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
      return {
        status: content.length === 0 ? "failed" : "partial_failed",
        errorCode: "llm.provider_unsupported"
      };
    case "aborted":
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
    // RFC 9110 §10.2.3 未限制秒数的位数。超出安全表示范围仍是超长等待，
    // 不能返回 null 让网关误用未指定时的 1 秒重试。
    return Math.min(Number(normalized) * 1_000, Number.MAX_SAFE_INTEGER);
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - Date.now());
}

// 只识别隔离替身明示的拒绝证据。上游若只返回状态码或其他错误体，不推断是否已执行。
async function explicitRejection(response: Response): Promise<boolean> {
  if (
    response.status !== 429 ||
    response.redirected ||
    !response.body ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(response.headers.get("content-type") ?? "")
  )
    return false;
  const reader = response.body.getReader();
  const bytes = new Uint8Array(1024);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > bytes.length - length) return false;
      bytes.set(part.value, length);
      length += part.value.length;
    }
    const body = parseUniqueJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    return z
      .strictObject({
        error: z.strictObject({
          type: z.literal("rate_limit_error"),
          code: z.literal("request_not_accepted")
        })
      })
      .safeParse(body).success;
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

function providerErrorForHttp(response: Response, providerId: string): LlmProviderError {
  const params = { provider_id: providerId, http_status: response.status } as const;
  if (response.status === 429) {
    return new LlmProviderError("模型服务 返回限流", {
      code: "llm.rate_limited",
      retryable: true,
      params,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"))
    });
  }
  if (response.status === 401 || response.status === 403) {
    return new LlmProviderError("模型服务 鉴权失败", {
      code: "llm.auth_failed",
      retryable: false,
      params
    });
  }
  return new LlmProviderError("模型服务 返回非成功状态", {
    code: "llm.provider_error",
    retryable: response.status >= 500,
    params
  });
}

function assertUsageArithmetic(
  usage: Readonly<ChannelUsage>,
  providerId: string,
  maxOutputTokens: number,
  seen: Readonly<{ content: boolean; thinking: boolean }>
): void {
  if (
    ((seen.content || seen.thinking) && usage.completion_tokens === 0) ||
    (providerId === "deepseek" && seen.thinking && usage.completion_tokens_details?.reasoning_tokens === 0)
  ) {
    throw new LlmProviderError("模型服务已返回的片段与用量中的零计数冲突", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: providerId }
    });
  }
  if (usage.completion_tokens > maxOutputTokens) {
    throw new LlmProviderError("模型服务输出计数超过本次请求上限", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: providerId }
    });
  }
  if (usage.prompt_tokens !== usage.prompt_cache_hit_tokens + usage.prompt_cache_miss_tokens) {
    throw new LlmProviderError("模型服务 usage 的 prompt token 拆分不守恒", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: providerId }
    });
  }
  if (usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) {
    throw new LlmProviderError("模型服务 usage 的 total token 不守恒", {
      code: "llm.provider_protocol_error",
      retryable: false,
      params: { provider_id: providerId }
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
        controller.abort(new Error("模型服务 provider timeout"));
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

export class ChatCompletionsProvider implements LlmProvider {
  readonly providerId: ChatChannel["id"];
  readonly #channel: ChatChannel;

  constructor(channel: ChatChannel) {
    this.providerId = channel.id;
    this.#channel = channel;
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
    const local = this.providerId === "local_openai";
    const channel = this.#channel;
    const contextLimit = Object.hasOwn(channel.contextLimits, request.model)
      ? channel.contextLimits[request.model]
      : undefined;
    if (contextLimit === undefined || !Number.isSafeInteger(contextLimit) || contextLimit <= 0) {
      throw new LlmProviderError("模型服务 模型缺少有效 context limit", {
        code: "llm.provider_unsupported",
        retryable: false,
        params: { provider_id: this.providerId, model: request.model }
      });
    }

    const signalScope = createExecutionSignalScope(channel.timeoutMs, options?.signal);
    try {
      let response: Response;
      try {
        response = await channel.open(request, signalScope.signal);
      } catch (error) {
        if (signalScope.wasExternallyAborted()) {
          throw new LlmProviderError("模型服务 调用被任务执行层取消", {
            code: "llm.cancelled",
            retryable: false,
            params: { provider_id: this.providerId },
            ...(local ? {} : { cause: error })
          });
        }
        if (signalScope.didTimeout()) {
          throw new LlmProviderError("模型服务 调用超时", {
            code: "llm.provider_timeout",
            retryable: true,
            params: { provider_id: this.providerId },
            ...(local ? {} : { cause: error })
          });
        }
        throw new LlmProviderError("模型服务 网络调用失败", {
          code: "llm.network_error",
          retryable: true,
          params: { provider_id: this.providerId },
          ...(local ? {} : { cause: error })
        });
      }

      if (!response.ok) {
        const error = providerErrorForHttp(response, this.providerId);
        const rejected = !local && channel.loopbackReplay === true && (await explicitRejection(response));
        await cancelResponseBody(response);
        if (rejected && !signalScope.signal.aborted) throw new NotAcceptedError(error.message, error);
        throw error;
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.split(";")[0]?.trim() !== "text/event-stream" || response.body === null) {
        await cancelResponseBody(response);
        throw new LlmProviderError("模型服务 流式响应缺少 text/event-stream body", {
          code: "llm.provider_protocol_error",
          retryable: false,
          params: { provider_id: this.providerId }
        });
      }

      let providerRequestId: string | null = null;
      let finishReason: ChatFinishReason | null = null;
      let responseModel: string | undefined;
      let terminalUsage: ChannelUsage | null = null;
      let content = "";
      const seen = { content: false, thinking: false };
      let sawDone = false;

      try {
        await consumeSseData(response.body, async (data) => {
          if (sawDone) {
            throw new LlmProviderError("模型服务 在 [DONE] 后继续发送 data", {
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
            raw = parseUniqueJson(data);
          } catch (error) {
            throw new LlmProviderError("模型服务 SSE data 不是合法 JSON", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId },
              ...(local ? {} : { cause: error })
            });
          }
          const parsed = (local ? LocalChunkSchema : ChatChunkSchema).safeParse(raw);
          if (!parsed.success) {
            throw new LlmProviderError("模型服务 SSE chunk schema 非法", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId },
              ...(local ? {} : { cause: parsed.error })
            });
          }
          const chunk = parsed.data;
          if (terminalUsage !== null) {
            throw new LlmProviderError("模型服务 在 terminal usage 后继续发送非 [DONE] 数据", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          responseModel ??= chunk.model;
          if (
            chunk.model !== responseModel ||
            (chunk.model !== request.model &&
              (local || !isFlashModel(request.model) || !isFlashModel(chunk.model)))
          ) {
            throw new LlmProviderError("模型服务 响应 model 与执行计划不一致", {
              code: "llm.model_mismatch",
              retryable: false,
              params: {
                provider_id: this.providerId,
                model_expected: request.model,
                ...(local ? {} : { model_actual: chunk.model })
              }
            });
          }
          if (providerRequestId !== null && providerRequestId !== chunk.id) {
            throw new LlmProviderError("模型服务 流内 request id 发生变化", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          providerRequestId = chunk.id;

          // 用量可能随最后一个片段到达，也可能独立到达。只记有无输出，本机思考仍不外传。
          const choice = chunk.choices[0];
          const thinking = choice?.delta.reasoning_content;
          const delta = choice?.delta.content;
          if (delta) seen.content = true;
          if (thinking) seen.thinking = true;
          if (chunk.usage !== undefined && chunk.usage !== null) {
            if (choice && choice.finish_reason == null) {
              throw new LlmProviderError("用量帧不能含未结束的选择", {
                code: "llm.provider_protocol_error",
                retryable: false,
                params: { provider_id: this.providerId }
              });
            }
            assertUsageArithmetic(chunk.usage, this.providerId, request.maxOutputTokens, seen);
            terminalUsage = chunk.usage;
          }

          if (choice === undefined) {
            if (finishReason === null || terminalUsage === null)
              throw new LlmProviderError("模型用量帧顺序错误", {
                code: "llm.provider_protocol_error",
                retryable: false
              });
            return;
          }
          if (finishReason !== null)
            throw new LlmProviderError("模型结束后仍有选择帧", {
              code: "llm.provider_protocol_error",
              retryable: false
            });
          if (choice.index !== 0) {
            throw new LlmProviderError("模型服务 M1 只接受 choice index 0", {
              code: "llm.provider_protocol_error",
              retryable: false,
              params: { provider_id: this.providerId }
            });
          }
          if (!local && thinking !== undefined && thinking !== null && thinking.length > 0) {
            await observer.onDelta({ type: "thinking", text: thinking, redacted: false });
          }
          if (delta !== undefined && delta !== null && delta.length > 0) {
            content += delta;
            await observer.onDelta({ type: "content", text: delta });
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            finishReason = choice.finish_reason;
          }
        });
      } catch (error) {
        if (error instanceof LlmProviderError) throw error;
        if (signalScope.wasExternallyAborted()) {
          throw new LlmProviderError("模型服务 流被任务执行层取消", {
            code: "llm.cancelled",
            retryable: false,
            params: { provider_id: this.providerId },
            ...(local ? {} : { cause: error })
          });
        }
        if (signalScope.didTimeout()) {
          throw new LlmProviderError("模型服务 流读取超时", {
            code: "llm.provider_timeout",
            retryable: true,
            params: { provider_id: this.providerId },
            ...(local ? {} : { cause: error })
          });
        }
        if (error instanceof SseParseError) {
          throw new LlmProviderError("模型服务 SSE 帧格式非法", {
            code: "llm.provider_protocol_error",
            retryable: false,
            params: { provider_id: this.providerId },
            ...(local ? {} : { cause: error })
          });
        }
        throw new LlmProviderError("模型服务 流读取中断", {
          code: "llm.network_error",
          retryable: true,
          params: { provider_id: this.providerId },
          ...(local ? {} : { cause: error })
        });
      }

      // TypeScript 不把异步 callback 内的赋值纳入外层控制流；通过显式返回类型的 getter 重新读取终态。
      const readTerminalUsage = (): ChannelUsage | null => terminalUsage;
      const readFinishReason = (): ChatFinishReason | null => finishReason;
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
        throw new LlmProviderError("模型服务 流缺少 [DONE]、finish_reason、request id 或 terminal usage", {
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
        model: responseModel ?? request.model,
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
