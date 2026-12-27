/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Gateway event 到 Writer SSE wire DTO 的字段映射、序号与终止顺序。
 */

import { describe, expect, it } from "vitest";

import { WriterDonePayloadSchema, WriterSseChunkSchema } from "@narrative-maestro/shared";
import type { WriterDonePayload } from "@narrative-maestro/shared";
import type { WriterTerminalOutcome } from "@narrative-maestro/core";
import { LlmGatewayError } from "@narrative-maestro/llm";
import type { LlmGatewayStreamEvent, MeteredLlmCallResult } from "@narrative-maestro/llm";

import { WriterSseMapper, encodeWriterSseChunk } from "../../apps/api/src/lib/wire/llm-stream-mapper.ts";
import { IDS } from "../llm/test-helpers.ts";

const USAGE_EVENT_ID = "00000000-0000-7000-8000-000000000101";
const PRIOR_USAGE_EVENT_IDS = Array.from(
  { length: 16 },
  (_, index) => `00000000-0000-7000-8000-${String(index + 200).padStart(12, "0")}`
);

function meteredResult(): MeteredLlmCallResult {
  return {
    callId: IDS.call1,
    usageEventId: USAGE_EVENT_ID,
    attemptNo: 1,
    modelRequested: "deepseek-v4-flash",
    modelUsed: "deepseek-v4-flash",
    providerUsed: "deepseek",
    content: "正文",
    usage: { inputTokens: 60, outputTokens: 30, cacheHitTokens: 40, cacheCreationTokens: 0 },
    status: "succeeded",
    finishReason: "stop",
    errorCode: null,
    costMicrounits: 300,
    currency: "CNY",
    contextCapacity: { used: 130, limit: 1_000_000, utilization: 0.00013 },
    periodMonth: "2026-07-01"
  };
}

function mapper(): WriterSseMapper {
  return new WriterSseMapper({
    traceId: IDS.trace,
    requestId: IDS.request,
    taskId: IDS.task,
    clock: { now: () => new Date("2026-07-18T12:00:00.000Z") }
  });
}

function succeededTerminal(): WriterTerminalOutcome {
  return {
    completionStatus: "succeeded",
    taskId: IDS.task,
    chapterId: IDS.chapter,
    gitRef: "abcdef1234567",
    chapterRevision: 4,
    eventId: IDS.call2,
    usageEventIds: [USAGE_EVENT_ID]
  };
}

describe("WriterSseMapper", () => {
  it("统一分配从 1 开始的 sequence，并把已落账 attempt 映射为 usage", () => {
    const target = mapper();
    const events: readonly LlmGatewayStreamEvent[] = [
      { type: "progress", stage: "calling_provider", attemptNo: 1 },
      { type: "content", text: "正文", contentOffset: 2 },
      { type: "usage", providerFamily: "deepseek", attempt: meteredResult() }
    ];

    const chunks = events.map((event) => target.fromGatewayEvent(event));
    const done = target.done({
      completion_status: "succeeded",
      usage_event_ids: [USAGE_EVENT_ID]
    });

    expect([...chunks, done].map((chunk) => chunk.sequence)).toEqual([1, 2, 3, 4]);
    expect(chunks[2]).toMatchObject({
      type: "usage",
      payload: {
        call_id: IDS.call1,
        usage_event_id: USAGE_EVENT_ID,
        attempt_no: 1,
        attempt_status: "succeeded",
        provider: "deepseek",
        input_tokens: 60,
        cache_hit_tokens: 40
      }
    });
    for (const chunk of [...chunks, done]) {
      expect(WriterSseChunkSchema.safeParse(chunk).success).toBe(true);
    }
  });

  it("error 后只允许 done.failed，并禁止继续发送普通事件", () => {
    const target = mapper();
    const error = target.fromGatewayError(
      new LlmGatewayError("upstream reset", {
        code: "llm.network_error",
        params: { provider_id: "deepseek" },
        retryable: true
      })
    );

    expect(() => target.fromGatewayEvent({ type: "content", text: "不应再发", contentOffset: 4 })).toThrow(
      "终止 chunk 后不能继续发送"
    );
    expect(() => target.done({ completion_status: "succeeded" } as unknown as WriterDonePayload)).toThrow(
      "error 后的 done 必须标记 failed"
    );
    expect(() => target.done({ completion_status: "cancelled" })).toThrow("error 后的 done 必须标记 failed");
    const done = target.done({ completion_status: "failed" });
    expect([error.sequence, done.sequence]).toEqual([1, 2]);
    expect(() => target.done({ completion_status: "failed" })).toThrow("done 必须且只能发送一次");
  });

  it("done.failed 前必须先发送类型化 error", () => {
    expect(() => mapper().done({ completion_status: "failed" })).toThrow("done.failed 前必须发送 error");
  });

  it("失败流保留 error 前已发送的 usage_event_ids", () => {
    const target = mapper();
    const failedAttempt: MeteredLlmCallResult = {
      ...meteredResult(),
      content: "",
      status: "failed",
      errorCode: "llm.network_error"
    };

    const usage = target.fromGatewayEvent({
      type: "usage",
      providerFamily: "deepseek",
      attempt: failedAttempt
    });
    const error = target.error({
      error_code: "llm.network_error",
      params: { provider_id: "deepseek" },
      retryable: true
    });
    const done = target.done({
      completion_status: "failed",
      usage_event_ids: [USAGE_EVENT_ID]
    });

    expect([usage.sequence, error.sequence, done.sequence]).toEqual([1, 2, 3]);
    expect(done).toMatchObject({
      type: "done",
      payload: { usage_event_ids: [USAGE_EVENT_ID] }
    });
  });

  it("done.succeeded 必须有成功 usage，且 usage_event_ids 以本次已发 ledger 作为有序后缀", () => {
    expect(WriterDonePayloadSchema.safeParse({ completion_status: "succeeded" }).success).toBe(false);

    const target = mapper();
    expect(() =>
      target.done({
        completion_status: "succeeded",
        usage_event_ids: [USAGE_EVENT_ID]
      })
    ).toThrow("必须发送 succeeded usage");

    target.fromGatewayEvent({ type: "usage", providerFamily: "deepseek", attempt: meteredResult() });
    expect(() =>
      target.done({
        completion_status: "succeeded",
        usage_event_ids: [IDS.call2]
      })
    ).toThrow("必须以已发送 usage 作为有序后缀");

    expect(
      target.done({
        completion_status: "succeeded",
        usage_event_ids: [...PRIOR_USAGE_EVENT_IDS, USAGE_EVENT_ID]
      })
    ).toMatchObject({
      type: "done",
      sequence: 2,
      payload: { usage_event_ids: [...PRIOR_USAGE_EVENT_IDS, USAGE_EVENT_ID] }
    });
  });

  it.each(["failed", "partial_failed"] as const)(
    "只有 %s usage 的 live 流不得用 done.succeeded 收敛",
    (status) => {
      const target = mapper();
      target.fromGatewayEvent({
        type: "usage",
        providerFamily: "deepseek",
        attempt: {
          ...meteredResult(),
          status,
          errorCode: "llm.network_error"
        }
      });

      expect(() =>
        target.done({ completion_status: "succeeded", usage_event_ids: [USAGE_EVENT_ID] })
      ).toThrow("必须发送 succeeded usage");
    }
  );

  it("terminal replay 只能从 virgin mapper 开始，不能给 live content/failed usage 加 replay 标签", () => {
    const afterContent = mapper();
    afterContent.fromGatewayEvent({ type: "content", text: "live prefix", contentOffset: 11 });
    expect(() => afterContent.replayTerminal(succeededTerminal())).toThrow("未发送任何 chunk");

    const afterFailedUsage = mapper();
    afterFailedUsage.fromGatewayEvent({
      type: "usage",
      providerFamily: "deepseek",
      attempt: {
        ...meteredResult(),
        status: "failed",
        errorCode: "llm.network_error"
      }
    });
    expect(() => afterFailedUsage.replayTerminal(succeededTerminal())).toThrow("未发送任何 chunk");

    const replay = mapper().replayTerminal(succeededTerminal());
    expect(replay.map((entry) => entry.type)).toEqual(["progress", "done"]);
    expect(replay.map((entry) => entry.sequence)).toEqual([1, 2]);
  });

  it("编码为 data-only SSE frame，末尾保留双换行", () => {
    const chunk = mapper().fromGatewayEvent({
      type: "progress",
      stage: "calling_provider",
      attemptNo: 1
    });

    const encoded = encodeWriterSseChunk(chunk);
    expect(encoded.startsWith("data: {")).toBe(true);
    expect(encoded.endsWith("\n\n")).toBe(true);
    expect(JSON.parse(encoded.slice(6).trim())).toEqual(chunk);
  });

  it("content-safety error 把 truncated 与有界高亮快照一起编码", () => {
    const target = mapper();
    const chunk = target.error({
      error_code: "content_safety.generated_blocked",
      params: {
        source: "commit",
        severity: "critical",
        blocked_terms_count: 2
      },
      retryable: false,
      blocked_terms_truncated: true,
      blocked_terms: [
        {
          term: "风险词",
          category: "test",
          severity: "warning",
          positions: [{ start: 1, end: 4 }]
        }
      ]
    });

    const encoded = encodeWriterSseChunk(chunk);
    expect(JSON.parse(encoded.slice(6).trim())).toMatchObject({
      type: "error",
      payload: {
        params: { severity: "critical", blocked_terms_count: 2 },
        blocked_terms_truncated: true,
        blocked_terms: [{ term: "风险词" }]
      }
    });
  });
});
