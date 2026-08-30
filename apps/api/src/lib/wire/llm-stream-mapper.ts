/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 Gateway transport-neutral event 映射为严格递增的 Writer SSE wire chunk。
 */

import { Buffer } from "node:buffer";

import {
  MAX_WRITER_SSE_EVENT_DATA_BYTES,
  WriterSseChunkSchema,
  type UUIDv7,
  type WriterDonePayload,
  type WriterErrorPayload,
  type WriterSseChunk
} from "@narrative-maestro/shared";

import type { WriterGenerationEvent, WriterTerminalOutcome } from "@narrative-maestro/core";
import type { LlmGatewayError, LlmGatewayStreamEvent } from "@narrative-maestro/llm";

import { writerTerminalErrorPayload } from "./writer-terminal-mapper.ts";

export interface WriterSseMapperContext {
  readonly traceId: UUIDv7;
  readonly requestId: UUIDv7;
  readonly taskId: UUIDv7;
  readonly clock: { now: () => Date };
}

type WriterStreamState = "open" | "error_sent" | "done_sent";

export class WriterSseMapper {
  readonly #ctx: WriterSseMapperContext;
  #sequence = 0;
  #state: WriterStreamState = "open";
  #hasSucceededUsage = false;
  readonly #usageEventIds: UUIDv7[] = [];

  constructor(ctx: Readonly<WriterSseMapperContext>) {
    this.#ctx = ctx;
  }

  fromGatewayEvent(event: Readonly<LlmGatewayStreamEvent>): WriterSseChunk {
    if (this.#state !== "open") throw new Error("终止 chunk 后不能继续发送 Gateway event");
    switch (event.type) {
      case "content":
        return this.#next("content", {
          text: event.text,
          content_offset: event.contentOffset
        });
      case "thinking":
        return this.#next("thinking", { text: event.text, redacted: event.redacted });
      case "progress":
        return this.#next("progress", { stage: event.stage });
      case "usage": {
        const chunk = this.#next("usage", {
          call_id: event.attempt.callId,
          usage_event_id: event.attempt.usageEventId,
          attempt_no: event.attempt.attemptNo,
          attempt_status: event.attempt.status,
          provider: event.providerFamily,
          model_used: event.attempt.modelUsed,
          input_tokens: event.attempt.usage.inputTokens,
          output_tokens: event.attempt.usage.outputTokens,
          cache_hit_tokens: event.attempt.usage.cacheHitTokens,
          cache_creation_tokens: event.attempt.usage.cacheCreationTokens,
          cost_microunits: event.attempt.costMicrounits,
          currency: event.attempt.currency
        });
        this.#usageEventIds.push(event.attempt.usageEventId);
        if (event.attempt.status === "succeeded") this.#hasSucceededUsage = true;
        return chunk;
      }
    }
  }

  fromWriterEvent(event: Readonly<WriterGenerationEvent>): readonly WriterSseChunk[] {
    this.#assertTaskId(event.taskId);
    switch (event.type) {
      case "content":
        return [this.#next("content", { text: event.text, content_offset: event.contentOffset })];
      case "thinking":
        return [this.#next("thinking", { text: event.text, redacted: event.redacted })];
      case "progress":
        return [
          this.#next("progress", {
            stage: event.stage,
            ...(event.percent === undefined ? {} : { percent: event.percent }),
            ...(event.messageKey === undefined ? {} : { message_key: event.messageKey })
          })
        ];
      case "usage": {
        const chunk = this.#next("usage", {
          call_id: event.attempt.callId,
          usage_event_id: event.attempt.usageEventId,
          attempt_no: event.attempt.attemptNo,
          attempt_status: event.attempt.attemptStatus,
          provider: event.attempt.providerFamily,
          model_used: event.attempt.modelUsed,
          input_tokens: event.attempt.inputTokens,
          output_tokens: event.attempt.outputTokens,
          cache_hit_tokens: event.attempt.cacheHitTokens,
          cache_creation_tokens: event.attempt.cacheCreationTokens,
          cost_microunits: event.attempt.costMicrounits,
          currency: event.attempt.currency
        });
        this.#usageEventIds.push(event.attempt.usageEventId);
        if (event.attempt.attemptStatus === "succeeded") this.#hasSucceededUsage = true;
        return [chunk];
      }
      case "terminal":
        return this.#terminal(event.outcome, false);
    }
  }

  /** 幂等终态重放不重放正文 / usage；只发 completed + error? + done。 */
  replayTerminal(outcome: Readonly<WriterTerminalOutcome>): readonly WriterSseChunk[] {
    this.#assertTaskId(outcome.taskId);
    if (this.#state !== "open") throw new Error("Writer SSE 终态只能重放一次");
    const completed = this.#next("progress", { stage: "completed" });
    return [completed, ...this.#terminal(outcome, true)];
  }

  error(payload: Readonly<WriterErrorPayload>): WriterSseChunk {
    if (this.#state !== "open") throw new Error("Writer SSE error 必须且只能发送一次");
    const chunk = this.#next("error", payload);
    this.#state = "error_sent";
    return chunk;
  }

  fromGatewayError(error: Pick<LlmGatewayError, "code" | "params" | "retryable">): WriterSseChunk {
    return this.error({
      error_code: error.code,
      params: error.params,
      retryable: error.retryable
    });
  }

  done(payload: Readonly<WriterDonePayload>): WriterSseChunk {
    return this.#done(payload, false);
  }

  #terminal(outcome: Readonly<WriterTerminalOutcome>, isReplay: boolean): readonly WriterSseChunk[] {
    switch (outcome.completionStatus) {
      case "succeeded":
        return [
          this.#done(
            {
              completion_status: "succeeded",
              chapter_id: outcome.chapterId,
              git_ref: outcome.gitRef,
              chapter_revision: outcome.chapterRevision,
              event_id: outcome.eventId,
              usage_event_ids: [...outcome.usageEventIds]
            },
            isReplay
          )
        ];
      case "failed":
        return [
          this.error(writerTerminalErrorPayload(outcome)),
          this.#done(
            {
              completion_status: "failed",
              chapter_id: outcome.chapterId,
              usage_event_ids: [...outcome.usageEventIds]
            },
            isReplay
          )
        ];
      case "cancelled":
        return [
          this.#done(
            {
              completion_status: "cancelled",
              chapter_id: outcome.chapterId,
              usage_event_ids: [...outcome.usageEventIds]
            },
            isReplay
          )
        ];
    }
  }

  #done(payload: Readonly<WriterDonePayload>, allowUnseenUsage: boolean): WriterSseChunk {
    if (this.#state === "done_sent") throw new Error("Writer SSE done 必须且只能发送一次");
    if (payload.completion_status === "failed" && this.#state !== "error_sent") {
      throw new Error("Writer SSE done.failed 前必须发送 error");
    }
    if (this.#state === "error_sent" && payload.completion_status !== "failed") {
      throw new Error("Writer SSE error 后的 done 必须标记 failed");
    }
    if (payload.completion_status === "succeeded" && !allowUnseenUsage && !this.#hasSucceededUsage) {
      throw new Error("Writer SSE done.succeeded 前必须发送 succeeded usage");
    }
    const payloadUsageEventIds = payload.usage_event_ids ?? [];
    const unseenPrefixLength = payloadUsageEventIds.length - this.#usageEventIds.length;
    if (
      !allowUnseenUsage &&
      (unseenPrefixLength < 0 ||
        this.#usageEventIds.some((id, index) => id !== payloadUsageEventIds[unseenPrefixLength + index]))
    ) {
      throw new Error("Writer SSE done.usage_event_ids 必须以已发送 usage 作为有序后缀");
    }
    const chunk = this.#next("done", payload);
    this.#state = "done_sent";
    return chunk;
  }

  #assertTaskId(taskId: UUIDv7): void {
    if (taskId !== this.#ctx.taskId) throw new Error("Writer event.task_id 与 SSE request task_id 不一致");
  }

  #next(type: WriterSseChunk["type"], payload: unknown): WriterSseChunk {
    const candidate = {
      type,
      sequence: this.#sequence + 1,
      trace_id: this.#ctx.traceId,
      request_id: this.#ctx.requestId,
      task_id: this.#ctx.taskId,
      occurred_at: this.#ctx.clock.now().toISOString(),
      payload
    };
    const parsed = WriterSseChunkSchema.parse(candidate);
    this.#sequence = parsed.sequence;
    return parsed;
  }
}

export function encodeWriterSseChunk(chunk: Readonly<WriterSseChunk>): string {
  const data = JSON.stringify(WriterSseChunkSchema.parse(chunk));
  if (Buffer.byteLength(data, "utf8") > MAX_WRITER_SSE_EVENT_DATA_BYTES) {
    throw new Error("Writer SSE event data 超过 1 MiB wire 上限");
  }
  return `data: ${data}\n\n`;
}
