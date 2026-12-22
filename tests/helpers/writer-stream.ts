/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 Writer 信封构造可分段、延迟或失败的浏览器响应。
 */

import { WriterSseChunkSchema, type WriterSseChunk } from "@narrative-maestro/shared";
import type { WriterOperation } from "../../apps/web/src/features/writer/action.ts";
import { CHAPTER, EVENT, OTHER, PROJECT, SHA, TASK } from "./writer-fixture.ts";

export const USAGE = "018f0000-0000-7000-8000-000000000108";

export function writerChunk(
  op: WriterOperation,
  sequence: number,
  type: WriterSseChunk["type"],
  payload: unknown,
  identity: Partial<Pick<WriterSseChunk, "task_id" | "trace_id" | "request_id">> = {}
): WriterSseChunk {
  return WriterSseChunkSchema.parse({
    type,
    sequence,
    trace_id: op.identity.traceId,
    request_id: OTHER,
    task_id: TASK,
    occurred_at: "2026-10-01T10:00:01Z",
    ...identity,
    payload
  });
}

export function writerSuccess(op: WriterOperation): readonly WriterSseChunk[] {
  return [
    writerChunk(op, 1, "progress", { stage: "completed" }),
    writerChunk(op, 2, "done", {
      completion_status: "succeeded",
      chapter_id: CHAPTER,
      git_ref: SHA,
      chapter_revision: op.body.chapter_revision + 3,
      event_id: EVENT,
      usage_event_ids: [USAGE]
    })
  ];
}

export function writerLive(
  op: WriterOperation,
  outcome: "success" | "failed" | "safety" | "cancelled"
): WriterSseChunk[] {
  const frames = [
    writerChunk(op, 1, "progress", { stage: "streaming" }),
    writerChunk(op, 2, "thinking", { text: "仅用于阶段判断", redacted: false }),
    writerChunk(op, 3, "content", { text: "临时预览", content_offset: 4 })
  ];
  if (outcome === "cancelled")
    return [...frames, writerChunk(op, 4, "done", { chapter_id: CHAPTER, completion_status: "cancelled" })];
  if (outcome === "success") {
    const done = writerSuccess(op)[1];
    if (!done) throw new Error("缺少生成终态");
    return [
      ...frames,
      writerChunk(op, 4, "usage", {
        call_id: OTHER,
        usage_event_id: USAGE,
        attempt_no: 1,
        attempt_status: "succeeded",
        provider: "deepseek",
        model_used: "deepseek-v4-flash",
        input_tokens: 100,
        output_tokens: 50,
        cost_microunits: 120,
        currency: "CNY"
      }),
      { ...done, sequence: 5 }
    ];
  }
  const error =
    outcome === "safety"
      ? {
          error_code: "content_safety.generated_blocked",
          params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
          retryable: false,
          blocked_terms_truncated: false,
          blocked_terms: [
            { term: "风险词", severity: "warning", category: "test", positions: [{ start: 0, end: 3 }] }
          ]
        }
      : { error_code: "llm.provider_timeout", params: {}, retryable: true };
  return [
    ...frames,
    writerChunk(op, 4, "error", error),
    writerChunk(op, 5, "done", { chapter_id: CHAPTER, completion_status: "failed" })
  ];
}

export function writerBytes(...events: readonly unknown[]): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
}

export function writerStream(...events: readonly unknown[]): Response {
  return new Response(writerBytes(...events), { headers: { "content-type": "text/event-stream" } });
}

export function pendingStream() {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancelled: unknown[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
    cancel(reason: unknown) {
      cancelled.push(reason);
    }
  });
  if (!source) throw new Error("读取流未初始化");
  return {
    source,
    cancelled,
    stream,
    response: new Response(stream, { headers: { "content-type": "text/event-stream" } })
  };
}

export function writerJson(data: unknown): Response {
  return Response.json({ data, meta: { request_id: OTHER, trace_id: TASK } });
}

export function planReply(
  rule: unknown,
  match: "position" | "confirmed" = "position",
  chapterId = CHAPTER
): Response {
  return writerJson({
    project_id: PROJECT,
    chapter_id: chapterId,
    match: rule === null ? null : match,
    rule
  });
}

export function writerFailure(error_code: string, status: number): Response {
  return Response.json({ error_code, params: {}, request_id: OTHER, trace_id: TASK }, { status });
}

export function writerFetch(serve: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const requests: { path: string; init: RequestInit }[] = [];
  const fetcher = async (input: string, init: RequestInit): Promise<Response> => {
    if (input === "/api/auth/csrf") return writerJson({ csrf_token: "csrf-writer" });
    requests.push({ path: input, init });
    return serve(input, init);
  };
  return { requests, fetcher };
}
