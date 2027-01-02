/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 M1 LLM Gateway 的 observer 流、单次重试、attempt 规划与计量闭环。
 */

import { DeepSeekProvider } from "./deepseek-provider.ts";
import { FLASH_MODEL, isFlashModel } from "./deepseek-models.ts";
import type {
  ErrorParams,
  LlmMessage,
  LlmProviderFamily,
  LlmStreamErrorCode,
  TaskKind,
  UUIDv7
} from "@narrative-maestro/shared";
import { adjustUtf16SliceEnd, createUuidV7 } from "@narrative-maestro/shared";

import type {
  LlmProvider,
  LlmProviderStreamDelta,
  MeteredLlmCallInput,
  MeteredLlmCallResult,
  MeteringContext,
  ModelId,
  ProviderAttemptReason,
  ProviderId
} from "./contract.ts";
import {
  AttributionError,
  MeteringWriteError,
  ProviderAttemptError,
  meteredLlmStream,
  ReleasedAttemptError,
  type MeteredLlmCallDeps
} from "./metered-call.ts";
import { LlmProviderError } from "./provider-error.ts";

const MAX_WIRE_TEXT_CHARACTERS = 8_000;
const MAX_M1_ATTEMPTS = 2;
const MAX_M1_RETRY_AFTER_MS = 5_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const M1_CONTEXT_SAFETY_MARGIN_TOKENS = 4_096;

interface M1TaskBudgetProfile {
  readonly inputBudgetTokens: number;
  readonly maxOutputTokens: number;
}

function localBudget(taskKind: TaskKind, windowTokens: number): M1TaskBudgetProfile {
  const normal = m1TaskBudgetProfile(taskKind);
  const usable = windowTokens - M1_CONTEXT_SAFETY_MARGIN_TOKENS;
  if (normal.inputBudgetTokens + normal.maxOutputTokens <= usable) return normal;
  const maxOutputTokens = Math.min(normal.maxOutputTokens, 4096);
  return { inputBudgetTokens: Math.min(normal.inputBudgetTokens, usable - maxOutputTokens), maxOutputTokens };
}

function m1TaskBudgetProfile(taskKind: TaskKind): M1TaskBudgetProfile {
  switch (taskKind) {
    case "writer_proposal":
    case "writer_chapter_draft":
      return { inputBudgetTokens: 100_000, maxOutputTokens: 16_000 };
    case "director_planning":
    case "chapter_review":
    case "director_verify":
      return { inputBudgetTokens: 80_000, maxOutputTokens: 8_000 };
    case "import_analysis":
      return { inputBudgetTokens: 100_000, maxOutputTokens: 8_000 };
    case "director_inspiration":
    case "director_side_query":
    case "director_translate":
    case "graphbuilder_extract":
      return { inputBudgetTokens: 16_000, maxOutputTokens: 4_000 };
    default:
      return { inputBudgetTokens: 16_000, maxOutputTokens: 4_000 };
  }
}

export interface LlmGatewayRoutingRequest {
  readonly taskKind: TaskKind;
  readonly model?: ModelId;
}

export interface LlmGatewayRequest extends LlmGatewayRoutingRequest {
  /** 服务端为多次模型请求分配不同的稳定 ID。单次任务默认复用任务 ID。 */
  readonly requestId?: UUIDv7;
  readonly taskId: UUIDv7;
  readonly messages: readonly LlmMessage[];
  readonly inputTokensEstimate: number;
  readonly maxOutputTokens: number;
  readonly traceId: UUIDv7;
  readonly isByok?: boolean;
}

export interface LlmGatewayPlanRequest {
  readonly taskKind: TaskKind;
  readonly modelOverride?: ModelId;
}

export interface LlmCallBudgetPlan {
  readonly model: ModelId;
  readonly inputBudgetTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
}

export interface LlmGatewayRoute {
  readonly providerId: ProviderId;
  readonly providerFamily: LlmProviderFamily;
  readonly defaultModel: ModelId;
}

export type LlmGatewayStreamEvent =
  | {
      readonly type: "content";
      readonly text: string;
      readonly contentOffset: number;
    }
  | {
      readonly type: "thinking";
      readonly text: string;
      readonly redacted: boolean;
    }
  | {
      readonly type: "progress";
      readonly stage: "calling_provider" | "streaming";
      readonly attemptNo: number;
    }
  | {
      readonly type: "usage";
      readonly providerFamily: LlmProviderFamily;
      readonly attempt: MeteredLlmCallResult;
    };

export interface LlmGatewayStreamObserver {
  onEvent(event: Readonly<LlmGatewayStreamEvent>): void | Promise<void>;
}

export interface LlmGatewayAttemptLog {
  readonly callId: UUIDv7;
  readonly attemptNo: number;
  readonly reason: ProviderAttemptReason;
  readonly providerId: ProviderId;
  readonly model: ModelId;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly outcome: "succeeded" | "failed" | "partial_failed" | "retriable_error";
  readonly errorCode: LlmStreamErrorCode | null;
  readonly usageEventId: UUIDv7 | null;
}

export interface LlmGatewayStreamResult {
  readonly content: string;
  readonly finalAttempt: MeteredLlmCallResult;
  readonly attempts: readonly LlmGatewayAttemptLog[];
  readonly usageEventIds: readonly UUIDv7[];
}

export interface LlmGatewayCallOptions {
  readonly writingAttempt?: MeteredLlmCallDeps["writingAttempt"];
  readonly executionSignal?: AbortSignal;
}

export interface LlmGatewayDeps {
  readonly providers: ReadonlyMap<ProviderId, LlmProvider>;
  readonly resolveRoute: (request: Readonly<LlmGatewayRoutingRequest>) => LlmGatewayRoute;
  readonly contextWindowTokensByModel: Readonly<Record<ModelId, number>>;
  readonly metering: Omit<MeteredLlmCallDeps, "provider">;
  readonly createCallId?: () => UUIDv7;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly onObserverError?: (error: unknown) => void | Promise<void>;
}

export class LlmGatewayError extends Error {
  readonly code: LlmStreamErrorCode;
  readonly retryable: boolean;
  readonly params: ErrorParams;
  readonly attempts: readonly LlmGatewayAttemptLog[];
  readonly usageEventIds: readonly UUIDv7[];

  constructor(
    message: string,
    options: {
      readonly code: LlmStreamErrorCode;
      readonly retryable: boolean;
      readonly params?: ErrorParams;
      readonly attempts?: readonly LlmGatewayAttemptLog[];
      readonly usageEventIds?: readonly UUIDv7[];
      readonly cause?: unknown;
    }
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LlmGatewayError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.params = options.params ?? {};
    this.attempts = options.attempts ?? [];
    this.usageEventIds = options.usageEventIds ?? [];
  }
}

function splitWireText(text: string): readonly string[] {
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + MAX_WIRE_TEXT_CHARACTERS);
    // 不在 UTF-16 surrogate pair 中间切开；否则单个 JSON chunk 会携带孤立代理项。
    end = adjustUtf16SliceEnd(text, end);
    parts.push(text.slice(offset, end));
    offset = end;
  }
  return parts;
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  const rejectionFor = (target: AbortSignal): Error =>
    target.reason instanceof Error
      ? target.reason
      : new Error("LLM retry 等待被取消", { cause: target.reason });
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(rejectionFor(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal === undefined ? new Error("LLM retry 等待被取消") : rejectionFor(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toIso(date: Date): string {
  return date.toISOString();
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function retryDelay(error: Readonly<LlmProviderError>): number | null {
  if (error.code !== "llm.rate_limited") return DEFAULT_RETRY_DELAY_MS;
  if (error.retryAfterMs === null) return DEFAULT_RETRY_DELAY_MS;
  if (!Number.isSafeInteger(error.retryAfterMs) || error.retryAfterMs < 0) return null;
  return error.retryAfterMs <= MAX_M1_RETRY_AFTER_MS ? error.retryAfterMs : null;
}

function memoizeMeteringResolvers(
  deps: Omit<MeteredLlmCallDeps, "provider">
): Omit<MeteredLlmCallDeps, "provider"> {
  const chapterResolver = deps.resolveChapterProjectId;
  const timezoneResolver = deps.resolveUserTimezone;
  let chapterResolution: ReturnType<NonNullable<typeof deps.resolveChapterProjectId>> | undefined;
  let timezoneResolution: ReturnType<NonNullable<typeof deps.resolveUserTimezone>> | undefined;

  return {
    ...deps,
    ...(chapterResolver === undefined
      ? {}
      : {
          resolveChapterProjectId: (ctx, chapterId) => {
            chapterResolution ??= chapterResolver(ctx, chapterId);
            return chapterResolution;
          }
        }),
    ...(timezoneResolver === undefined
      ? {}
      : {
          resolveUserTimezone: (ctx) => {
            timezoneResolution ??= timezoneResolver(ctx);
            return timezoneResolution;
          }
        })
  };
}

export class LlmGateway {
  readonly #deps: LlmGatewayDeps;

  constructor(deps: Readonly<LlmGatewayDeps>) {
    this.#deps = deps;
  }

  #contextWindowTokens(model: ModelId): number {
    const limits = this.#deps.contextWindowTokensByModel;
    const value = Object.hasOwn(limits, model) ? limits[model] : undefined;
    if (value === undefined || !Number.isSafeInteger(value) || value < 1) {
      throw new LlmGatewayError("模型缺少有效 context window 配置", {
        code: "llm.provider_unsupported",
        retryable: false,
        params: { model }
      });
    }
    return value;
  }

  /** 纯进程内预算规划：不访问 provider，也不产生 usage。 */
  planCall(request: Readonly<LlmGatewayPlanRequest>): LlmCallBudgetPlan {
    const routingRequest: LlmGatewayRoutingRequest = {
      taskKind: request.taskKind,
      ...(request.modelOverride === undefined ? {} : { model: request.modelOverride })
    };
    const route = this.#deps.resolveRoute(routingRequest);
    const model = request.modelOverride ?? route.defaultModel;
    const contextWindowTokens = this.#contextWindowTokens(model);
    const profile =
      route.providerFamily === "local"
        ? localBudget(request.taskKind, contextWindowTokens)
        : m1TaskBudgetProfile(request.taskKind);
    if (
      profile.inputBudgetTokens + profile.maxOutputTokens + M1_CONTEXT_SAFETY_MARGIN_TOKENS >
      contextWindowTokens
    ) {
      throw new LlmGatewayError("模型 context window 无法容纳 M1 任务预算", {
        code: "llm.budget_exceeded",
        retryable: false,
        params: {
          model,
          context_window_tokens: contextWindowTokens,
          input_budget_tokens: profile.inputBudgetTokens,
          max_output_tokens: profile.maxOutputTokens
        }
      });
    }
    return { model, ...profile, contextWindowTokens };
  }

  async callStream(
    meterCtx: Readonly<MeteringContext>,
    request: Readonly<LlmGatewayRequest>,
    observer: Readonly<LlmGatewayStreamObserver>,
    options?: Readonly<LlmGatewayCallOptions>
  ): Promise<LlmGatewayStreamResult> {
    const route = this.#deps.resolveRoute(request);
    const provider = this.#deps.providers.get(route.providerId);
    if (provider === undefined) {
      throw new LlmGatewayError("路由指向未注册 provider", {
        code: "llm.provider_unsupported",
        retryable: false,
        params: { provider_id: route.providerId }
      });
    }

    const modelRequested = request.model ?? route.defaultModel;
    const contextWindowTokens = this.#contextWindowTokens(modelRequested);
    if (
      !Number.isSafeInteger(request.inputTokensEstimate) ||
      request.inputTokensEstimate < 0 ||
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1
    ) {
      throw new LlmGatewayError("LLM 调用预算字段非法", {
        code: "llm.budget_exceeded",
        retryable: false,
        params: {
          input_tokens_estimate: request.inputTokensEstimate,
          max_output_tokens: request.maxOutputTokens
        }
      });
    }
    if (route.providerFamily === "local") {
      const plan = localBudget(request.taskKind, contextWindowTokens);
      if (
        request.inputTokensEstimate > plan.inputBudgetTokens ||
        request.maxOutputTokens > plan.maxOutputTokens
      ) {
        throw new LlmGatewayError("本地模型请求超出任务预算", {
          code: "llm.budget_exceeded",
          retryable: false
        });
      }
    }
    if (request.inputTokensEstimate + request.maxOutputTokens > contextWindowTokens) {
      throw new LlmGatewayError("LLM 输入估算与输出上限超过 context window", {
        code: "llm.prompt_too_long",
        retryable: false,
        params: {
          model: modelRequested,
          input_tokens_estimate: request.inputTokensEstimate,
          max_output_tokens: request.maxOutputTokens,
          context_window_tokens: contextWindowTokens
        }
      });
    }
    const modelUsed =
      route.providerFamily === "deepseek" && isFlashModel(modelRequested) ? FLASH_MODEL : modelRequested;
    const attempts: LlmGatewayAttemptLog[] = [];
    const usageEventIds: UUIDv7[] = [];
    const metering = memoizeMeteringResolvers(this.#deps.metering);
    const createCallId = this.#deps.createCallId ?? createUuidV7;
    const sleep = this.#deps.sleep ?? defaultSleep;
    let observerAttached = true;
    let contentOffset = 0;

    const emit = async (event: Readonly<LlmGatewayStreamEvent>): Promise<void> => {
      if (!observerAttached) return;
      try {
        await observer.onEvent(event);
      } catch (error) {
        observerAttached = false;
        if (this.#deps.onObserverError !== undefined) {
          try {
            await this.#deps.onObserverError(error);
          } catch {
            // 观测回调失败不能反向取消 provider；原 observer 错误已完成 detach。
          }
        }
      }
    };

    // 规划和写作委托的重试必须先核对原尝试。连接失败以及未收到 delta 都不是未执行证明。
    const managed =
      route.providerFamily === "local" ||
      request.taskKind === "writer_proposal" ||
      request.taskKind === "director_planning";
    const writingAttempt = request.taskKind === "writer_proposal" ? options?.writingAttempt : undefined;
    for (let attemptNo: number = writingAttempt?.number ?? 1; attemptNo <= MAX_M1_ATTEMPTS; attemptNo += 1) {
      if (isAborted(options?.executionSignal)) {
        throw new LlmGatewayError("LLM 任务在外呼前被取消", {
          code: "llm.cancelled",
          retryable: false,
          attempts,
          usageEventIds
        });
      }

      const callId = createCallId();
      const reason: ProviderAttemptReason = attemptNo === 1 ? "primary" : "retry";
      const startedAt = toIso(this.#deps.metering.clock.now());
      let hasSemanticOutput = false;
      const readHasSemanticOutput = (): boolean => hasSemanticOutput;
      let emittedStreamingProgress = false;
      await emit({ type: "progress", stage: "calling_provider", attemptNo });

      const input: MeteredLlmCallInput = {
        taskId: request.taskId,
        taskKind: request.taskKind,
        modelRequested,
        requestId: request.requestId ?? request.taskId,
        attempt: { callId, attemptNo, reason, model: modelUsed, providerId: route.providerId },
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens,
        traceId: request.traceId,
        ...(request.isByok === undefined ? {} : { isByok: request.isByok })
      };

      const providerObserver = {
        onDelta: async (delta: Readonly<LlmProviderStreamDelta>): Promise<void> => {
          if (delta.text.length === 0) return;
          hasSemanticOutput = true;
          if (!emittedStreamingProgress) {
            emittedStreamingProgress = true;
            await emit({ type: "progress", stage: "streaming", attemptNo });
          }
          for (const part of splitWireText(delta.text)) {
            if (delta.type === "content") {
              contentOffset += part.length;
              await emit({ type: "content", text: part, contentOffset });
            } else {
              await emit({ type: "thinking", text: part, redacted: delta.redacted });
            }
          }
        }
      } as const;

      try {
        const deps: MeteredLlmCallDeps = { ...metering, provider, writingAttempt };
        const result =
          options?.executionSignal === undefined
            ? await meteredLlmStream(deps, meterCtx, input, providerObserver)
            : await meteredLlmStream(deps, meterCtx, input, providerObserver, {
                signal: options.executionSignal
              });
        usageEventIds.push(result.usageEventId);
        await emit({ type: "usage", providerFamily: route.providerFamily, attempt: result });

        const endedAt = toIso(this.#deps.metering.clock.now());
        if (result.status === "succeeded") {
          attempts.push({
            callId,
            attemptNo,
            reason,
            providerId: route.providerId,
            model: result.modelUsed,
            startedAt,
            endedAt,
            outcome: "succeeded",
            errorCode: null,
            usageEventId: result.usageEventId
          });
          return {
            content: result.content,
            finalAttempt: result,
            attempts,
            usageEventIds
          };
        }

        const code = result.errorCode ?? "llm.provider_protocol_error";
        attempts.push({
          callId,
          attemptNo,
          reason,
          providerId: route.providerId,
          model: result.modelUsed,
          startedAt,
          endedAt,
          outcome: result.status,
          errorCode: code,
          usageEventId: result.usageEventId
        });
        throw new LlmGatewayError("provider attempt 以失败终态结束", {
          code,
          retryable: false,
          params: { provider_id: route.providerId },
          attempts,
          usageEventIds
        });
      } catch (error) {
        if (error instanceof LlmGatewayError) throw error;

        const endedAt = toIso(this.#deps.metering.clock.now());
        if (isAborted(options?.executionSignal)) {
          attempts.push({
            callId,
            attemptNo,
            reason,
            providerId: route.providerId,
            model: modelUsed,
            startedAt,
            endedAt,
            outcome: readHasSemanticOutput() ? "partial_failed" : "failed",
            errorCode: "llm.cancelled",
            usageEventId: null
          });
          throw new LlmGatewayError("LLM 任务执行层已取消 provider attempt", {
            code: "llm.cancelled",
            retryable: false,
            attempts,
            usageEventIds,
            cause: error
          });
        }
        if (error instanceof LlmProviderError) {
          const delay = retryDelay(error);
          const canRetry =
            !managed &&
            attemptNo < MAX_M1_ATTEMPTS &&
            !readHasSemanticOutput() &&
            error.retryable &&
            provider instanceof DeepSeekProvider &&
            error instanceof ReleasedAttemptError &&
            error.code === "llm.rate_limited" &&
            delay !== null;
          attempts.push({
            callId,
            attemptNo,
            reason,
            providerId: route.providerId,
            model: modelUsed,
            startedAt,
            endedAt,
            outcome: canRetry ? "retriable_error" : readHasSemanticOutput() ? "partial_failed" : "failed",
            errorCode: error.code,
            usageEventId: null
          });
          if (canRetry) {
            try {
              await sleep(delay, options?.executionSignal);
            } catch (sleepError) {
              throw new LlmGatewayError("LLM retry 等待被取消", {
                code: "llm.cancelled",
                retryable: false,
                attempts,
                usageEventIds,
                cause: sleepError
              });
            }
            continue;
          }
          throw new LlmGatewayError("provider 流式调用失败", {
            code: error.code,
            retryable: false,
            params: error.params,
            attempts,
            usageEventIds,
            cause: error
          });
        }

        const code: LlmStreamErrorCode =
          error instanceof MeteringWriteError
            ? "llm.metering_write_failed"
            : error instanceof AttributionError || error instanceof ProviderAttemptError
              ? "llm.provider_protocol_error"
              : "llm.provider_error";
        attempts.push({
          callId,
          attemptNo,
          reason,
          providerId: route.providerId,
          model: modelUsed,
          startedAt,
          endedAt,
          outcome: readHasSemanticOutput() ? "partial_failed" : "failed",
          errorCode: code,
          usageEventId: null
        });
        throw new LlmGatewayError("LLM Gateway 内部边界失败", {
          code,
          retryable: false,
          params: { provider_id: route.providerId },
          attempts,
          usageEventIds,
          cause: error
        });
      }
    }

    throw new LlmGatewayError("LLM Gateway attempt 上限耗尽", {
      code: "llm.provider_error",
      retryable: false,
      attempts,
      usageEventIds
    });
  }
}
