/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Writer LLM 流式 SSE 的共享 wire schema、稳定错误码与终态载荷。
 */

import { z } from "zod";

import { CurrencyCodeSchema, IsoDateSchema, UuidSchema } from "./common.ts";
import { ContentSafetyBlockedTermSchema } from "./content-safety.ts";

const SafeNonnegativeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PositiveSequenceSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const LlmCallStatusSchema = z.enum(["succeeded", "failed", "partial_failed"]);
export type LlmCallStatus = z.infer<typeof LlmCallStatusSchema>;

export const LlmProviderFamilySchema = z.enum(["mock", "deepseek", "kimi", "glm"]);
export type LlmProviderFamily = z.infer<typeof LlmProviderFamilySchema>;

export const LLM_STREAM_ERROR_CODES = [
  "llm.network_error",
  "llm.provider_timeout",
  "llm.rate_limited",
  "llm.auth_failed",
  "llm.provider_error",
  "llm.provider_protocol_error",
  "llm.model_mismatch",
  "llm.prompt_too_long",
  "llm.content_filtered",
  "llm.schema_validation_failed",
  "llm.empty_response",
  "llm.output_truncated",
  "llm.provider_unsupported",
  "llm.budget_exceeded",
  "llm.cost_threshold_blocked",
  "llm.metering_write_failed",
  "llm.cancelled",
  "llm.gateway_circuit_tripped"
] as const;

export const LlmStreamErrorCodeSchema = z.enum(LLM_STREAM_ERROR_CODES);
export type LlmStreamErrorCode = z.infer<typeof LlmStreamErrorCodeSchema>;

export const WRITER_ORCHESTRATION_STREAM_ERROR_CODES = [
  "writer.lease_lost",
  "chapter.revision_conflict",
  "chapter.git_ref_conflict",
  "content_safety.generated_blocked",
  "gitea.unavailable",
  "system.dependency_unavailable",
  "system.unknown"
] as const;

export const WriterOrchestrationStreamErrorCodeSchema = z.enum(WRITER_ORCHESTRATION_STREAM_ERROR_CODES);
export type WriterOrchestrationStreamErrorCode = z.infer<typeof WriterOrchestrationStreamErrorCodeSchema>;

export const WRITER_STREAM_ERROR_CODES = [
  ...LLM_STREAM_ERROR_CODES,
  ...WRITER_ORCHESTRATION_STREAM_ERROR_CODES
] as const;
export const WriterStreamErrorCodeSchema = z.enum(WRITER_STREAM_ERROR_CODES);
export type WriterStreamErrorCode = z.infer<typeof WriterStreamErrorCodeSchema>;

export const WriterProgressStageSchema = z.enum([
  "queued",
  "assembling_context",
  "calling_provider",
  "streaming",
  "committing_git",
  "updating_chapter",
  "completed"
]);
export type WriterProgressStage = z.infer<typeof WriterProgressStageSchema>;

export const WriterContentPayloadSchema = z
  .object({
    text: z.string().min(1).max(8_000),
    content_offset: SafeNonnegativeIntegerSchema.optional()
  })
  .strict();
export type WriterContentPayload = z.infer<typeof WriterContentPayloadSchema>;

export const WriterThinkingPayloadSchema = z
  .object({
    text: z.string().min(1).max(8_000),
    redacted: z.boolean()
  })
  .strict();
export type WriterThinkingPayload = z.infer<typeof WriterThinkingPayloadSchema>;

export const WriterProgressPayloadSchema = z
  .object({
    stage: WriterProgressStageSchema,
    percent: z.number().int().min(0).max(100).optional(),
    message_key: z.string().min(1).max(160).optional()
  })
  .strict();
export type WriterProgressPayload = z.infer<typeof WriterProgressPayloadSchema>;

export const WriterUsagePayloadSchema = z
  .object({
    call_id: UuidSchema,
    usage_event_id: UuidSchema,
    attempt_no: z.number().int().min(1).max(1_000),
    attempt_status: LlmCallStatusSchema,
    provider: LlmProviderFamilySchema,
    model_used: z.string().min(1).max(160),
    input_tokens: SafeNonnegativeIntegerSchema,
    output_tokens: SafeNonnegativeIntegerSchema,
    cache_hit_tokens: SafeNonnegativeIntegerSchema.optional(),
    cache_creation_tokens: SafeNonnegativeIntegerSchema.optional(),
    cost_microunits: SafeNonnegativeIntegerSchema,
    currency: CurrencyCodeSchema
  })
  .strict();
export type WriterUsagePayload = z.infer<typeof WriterUsagePayloadSchema>;

const ErrorParamValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const WriterErrorPayloadSchema = z
  .object({
    error_code: WriterStreamErrorCodeSchema,
    params: z.record(z.string(), ErrorParamValueSchema),
    retryable: z.boolean(),
    blocked_terms: z.array(ContentSafetyBlockedTermSchema).min(1).max(10_000).optional()
  })
  .strict()
  .superRefine((payload, ctx) => {
    const requiresTerms = payload.error_code === "content_safety.generated_blocked";
    if (requiresTerms !== (payload.blocked_terms !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["blocked_terms"],
        message: "blocked_terms 仅 content_safety.generated_blocked 必填，其它 Writer stream error 必须省略"
      });
    }
  });
export type WriterErrorPayload = z.infer<typeof WriterErrorPayloadSchema>;

const WriterDoneCommonFields = {
  chapter_id: UuidSchema.optional(),
  git_ref: z.string().min(1).max(160).optional(),
  chapter_revision: z.number().int().min(1).max(2_147_483_647).optional(),
  event_id: UuidSchema.optional()
} as const;
// 同一 task 可跨 failed_retryable reclaim 累积多次 Gateway 调用；done 必须覆盖全部已提交 usage。
// 与持久化 terminal snapshot 使用同一上限，避免第 17 条证据在 wire 映射阶段被截断或拒绝。
const OptionalUsageEventIdsSchema = z.array(UuidSchema).max(64).optional();
export const WriterDonePayloadSchema = z.discriminatedUnion("completion_status", [
  z
    .object({
      completion_status: z.literal("succeeded"),
      ...WriterDoneCommonFields,
      usage_event_ids: z.array(UuidSchema).min(1).max(64)
    })
    .strict(),
  z
    .object({
      completion_status: z.literal("failed"),
      ...WriterDoneCommonFields,
      usage_event_ids: OptionalUsageEventIdsSchema
    })
    .strict(),
  z
    .object({
      completion_status: z.literal("cancelled"),
      ...WriterDoneCommonFields,
      usage_event_ids: OptionalUsageEventIdsSchema
    })
    .strict()
]);
export type WriterDonePayload = z.infer<typeof WriterDonePayloadSchema>;

const WriterSseEnvelopeFields = {
  sequence: PositiveSequenceSchema,
  trace_id: UuidSchema,
  request_id: UuidSchema,
  task_id: UuidSchema,
  occurred_at: IsoDateSchema
} as const;

export const WriterSseChunkSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("content"), ...WriterSseEnvelopeFields, payload: WriterContentPayloadSchema })
    .strict(),
  z
    .object({ type: z.literal("thinking"), ...WriterSseEnvelopeFields, payload: WriterThinkingPayloadSchema })
    .strict(),
  z
    .object({ type: z.literal("progress"), ...WriterSseEnvelopeFields, payload: WriterProgressPayloadSchema })
    .strict(),
  z
    .object({ type: z.literal("usage"), ...WriterSseEnvelopeFields, payload: WriterUsagePayloadSchema })
    .strict(),
  z
    .object({ type: z.literal("error"), ...WriterSseEnvelopeFields, payload: WriterErrorPayloadSchema })
    .strict(),
  z.object({ type: z.literal("done"), ...WriterSseEnvelopeFields, payload: WriterDonePayloadSchema }).strict()
]);
export type WriterSseChunk = z.infer<typeof WriterSseChunkSchema>;

/** 幂等成功 / 流内终态失败的持久化快照；正文 chunk 不进入该结构。 */
export const WriterSseTerminalSnapshotSchema = z.discriminatedUnion("completion_status", [
  z
    .object({
      response_mode: z.literal("writer_sse_terminal"),
      completion_status: z.literal("succeeded"),
      task_id: UuidSchema,
      chapter_id: UuidSchema,
      git_ref: z.string().min(1).max(160),
      chapter_revision: z.number().int().min(1).max(2_147_483_647),
      event_id: UuidSchema,
      usage_event_ids: z.array(UuidSchema).min(1).max(64)
    })
    .strict(),
  z
    .object({
      response_mode: z.literal("writer_sse_terminal"),
      completion_status: z.literal("failed"),
      task_id: UuidSchema,
      chapter_id: UuidSchema,
      usage_event_ids: z.array(UuidSchema).max(64),
      error: WriterErrorPayloadSchema
    })
    .strict(),
  z
    .object({
      response_mode: z.literal("writer_sse_terminal"),
      completion_status: z.literal("cancelled"),
      task_id: UuidSchema,
      chapter_id: UuidSchema,
      usage_event_ids: z.array(UuidSchema).max(64),
      error: WriterErrorPayloadSchema.optional()
    })
    .strict()
]);
export type WriterSseTerminalSnapshot = z.infer<typeof WriterSseTerminalSnapshotSchema>;
