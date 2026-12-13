/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web SSE parser 的增量 framing、typed event 反例与 reader/AbortSignal 资源收敛。
 */

import { readFileSync } from "node:fs";

import {
  MAX_BLOCKED_POSITIONS_SNAPSHOT,
  MAX_BLOCKED_TERMS_SNAPSHOT,
  WRITER_SSE_FRAMING_LIMITS,
  WriterSseChunkSchema,
  type WriterSseChunk
} from "@narrative-maestro/shared";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { parseSse, SseParserError } from "../../apps/web/src/api/sse.ts";

const TRACE_ID = "00000000-0000-7000-8000-000000000001";
const REQUEST_ID = "00000000-0000-7000-8000-000000000002";
const TASK_ID = "00000000-0000-7000-8000-000000000003";
const CHAPTER_ID = "00000000-0000-7000-8000-000000000004";
const CALL_ID = "00000000-0000-7000-8000-000000000005";
const USAGE_EVENT_ID = "00000000-0000-7000-8000-000000000006";
const OCCURRED_AT = "2026-08-30T00:00:00.000Z";
const SSE_EVENT_DATA_LIMIT_BYTES = WRITER_SSE_FRAMING_LIMITS.maxEventDataBytes;
const SSE_LINE_LIMIT_BYTES = WRITER_SSE_FRAMING_LIMITS.maxLineBytes;
const SSE_DATA_LINE_LIMIT = WRITER_SSE_FRAMING_LIMITS.maxDataLines;

const WRITER_EVENTS = [
  {
    type: "content",
    sequence: 1,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: { text: "跨 UTF-8 buffer 的正文", content_offset: 18 }
  },
  {
    type: "thinking",
    sequence: 2,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: { text: "内部思考片段", redacted: false }
  },
  {
    type: "progress",
    sequence: 3,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: { stage: "streaming", percent: 50, message_key: "writer.streaming" }
  },
  {
    type: "usage",
    sequence: 4,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: {
      call_id: CALL_ID,
      usage_event_id: USAGE_EVENT_ID,
      attempt_no: 1,
      attempt_status: "succeeded",
      provider: "deepseek",
      model_used: "deepseek-v4-flash",
      input_tokens: 100,
      output_tokens: 50,
      cache_hit_tokens: 20,
      cache_creation_tokens: 0,
      cost_microunits: 300,
      currency: "CNY"
    }
  },
  {
    type: "error",
    sequence: 5,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: {
      error_code: "gitea.unavailable",
      params: { dependency: "gitea" },
      retryable: false
    }
  },
  {
    type: "done",
    sequence: 6,
    trace_id: TRACE_ID,
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    occurred_at: OCCURRED_AT,
    payload: {
      completion_status: "failed",
      chapter_id: CHAPTER_ID,
      usage_event_ids: [USAGE_EVENT_ID]
    }
  }
] as const satisfies readonly WriterSseChunk[];

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function chunkEveryByte(input: Uint8Array): Uint8Array[] {
  return Array.from(input, (byte) => Uint8Array.of(byte));
}

function streamFromChunks(
  chunks: readonly Uint8Array[],
  options: Readonly<{
    close?: boolean;
    cancel?: (reason: unknown) => void | Promise<void>;
  }> = {}
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (options.close !== false) controller.close();
    },
    cancel(reason) {
      return options.cancel?.(reason);
    }
  });
}

function writerFrame(event: WriterSseChunk, lineEnding: "\n" | "\r\n" | "\r"): string {
  return `${JSON.stringify(event, null, 2)
    .split("\n")
    .map((line) => `data: ${line}`)
    .join(lineEnding)}${lineEnding}${lineEnding}`;
}

function singleFrame(candidate: unknown): string {
  return `data: ${JSON.stringify(candidate)}\n\n`;
}

describe("parseSse typed framing", () => {
  it("跨 byte/UTF-8/CRLF/event 边界解析全部 Writer chunk，并忽略 comment heartbeat", async () => {
    const wire = [
      ": keep-alive\r\n\r\n",
      writerFrame(WRITER_EVENTS[0], "\r\n"),
      writerFrame(WRITER_EVENTS[1], "\n"),
      ": heartbeat\r\r",
      writerFrame(WRITER_EVENTS[2], "\r"),
      ...WRITER_EVENTS.slice(3).map((event) => writerFrame(event, "\r\n"))
    ].join("");
    const cancel = vi.fn();
    const stream = streamFromChunks(chunkEveryByte(bytes(wire)), { cancel });
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, "addEventListener");
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");

    expectTypeOf(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS })).toEqualTypeOf<
      AsyncGenerator<WriterSseChunk, void, undefined>
    >();
    await expect(
      collect(
        parseSse(stream, WriterSseChunkSchema, {
          limits: WRITER_SSE_FRAMING_LIMITS,
          signal: controller.signal
        })
      )
    ).resolves.toEqual(WRITER_EVENTS);
    expect(cancel).not.toHaveBeenCalled();
    expect(addListener).toHaveBeenCalledOnce();
    expect(removeListener).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("合法中文帧从字段名到最后一个换行的任意非空截断都报告未完成事件", async () => {
    const wire = bytes(singleFrame(WRITER_EVENTS[0]));
    for (let end = 1; end < wire.length; end++) {
      const stream = streamFromChunks([wire.subarray(0, end)]);
      await expect(
        collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS })),
        `截断在第 ${String(end)} 字节`
      ).rejects.toMatchObject({ reason: "truncated_event" });
      expect(stream.locked).toBe(false);
    }
  });

  it("真实单行 emitter 可承载最大有界 content-safety remediation 快照", async () => {
    const positionsPerTerm = MAX_BLOCKED_POSITIONS_SNAPSHOT / MAX_BLOCKED_TERMS_SNAPSHOT;
    const blockedTerms = Array.from({ length: MAX_BLOCKED_TERMS_SNAPSHOT }, (_, termIndex) => ({
      term: `${String.fromCharCode(1).repeat(196)}${String(termIndex).padStart(4, "0")}`,
      severity: "warning" as const,
      category: "max_snapshot",
      positions: Array.from({ length: positionsPerTerm }, (_, positionIndex) => {
        const start =
          Number.MAX_SAFE_INTEGER -
          (MAX_BLOCKED_TERMS_SNAPSHOT * positionsPerTerm - termIndex * positionsPerTerm - positionIndex) * 2;
        return { start, end: start + 1 };
      })
    }));
    const event = WriterSseChunkSchema.parse({
      ...WRITER_EVENTS[4],
      payload: {
        error_code: "content_safety.generated_blocked",
        params: {
          source: "commit",
          severity: "critical",
          blocked_terms_count: MAX_BLOCKED_TERMS_SNAPSHOT + 244
        },
        retryable: false,
        blocked_terms_truncated: true,
        blocked_terms: blockedTerms
      }
    });
    const wire = singleFrame(event);
    expect(bytes(JSON.stringify(event)).byteLength).toBeLessThanOrEqual(
      WRITER_SSE_FRAMING_LIMITS.maxEventDataBytes
    );
    const stream = streamFromChunks([bytes(wire)]);

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).resolves.toEqual([event]);
    expect(stream.locked).toBe(false);
  });

  it.each([
    ["没有冒号的 field", "data {}\n\n", "malformed_framing"],
    ["完整行缺少冒号", "da\n\n", "malformed_framing"],
    ["非法尾部字段", "date", "malformed_framing"],
    ["字段名未收完", "da", "truncated_event"],
    ["缺少字段冒号", "data", "truncated_event"],
    ["data-only 契约外 field", "event: progress\n\n", "malformed_framing"],
    ["损坏 JSON", "data: {not-json}\n\n", "malformed_json"],
    ["未知 event type", singleFrame({ ...WRITER_EVENTS[2], type: "future" }), "invalid_event"],
    ["未知 envelope field", singleFrame({ ...WRITER_EVENTS[2], future: true }), "invalid_event"],
    [
      "未知 payload field",
      singleFrame({ ...WRITER_EVENTS[2], payload: { ...WRITER_EVENTS[2].payload, future: true } }),
      "invalid_event"
    ],
    [
      "仅截断 positions 的内容安全事件夸大 severity",
      singleFrame({
        ...WRITER_EVENTS[4],
        payload: {
          error_code: "content_safety.generated_blocked",
          params: { source: "commit", severity: "critical", blocked_terms_count: 1 },
          retryable: false,
          blocked_terms_truncated: true,
          blocked_terms: [
            {
              term: "风险词",
              severity: "warning",
              category: "test",
              positions: [{ start: 0, end: 3 }]
            }
          ]
        }
      }),
      "invalid_event"
    ],
    ["缺少 event 尾空行", `data: ${JSON.stringify(WRITER_EVENTS[2])}\n`, "truncated_event"]
  ] as const)("%s fail loud", async (_label, wire, reason) => {
    const stream = streamFromChunks(chunkEveryByte(bytes(wire)));

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).rejects.toMatchObject({
      name: "SseParserError",
      reason
    });
    expect(stream.locked).toBe(false);
  });

  it.each([
    ["未终止 line", `:${"x".repeat(SSE_LINE_LIMIT_BYTES)}`],
    [
      "未终止 event",
      `data: ${"x".repeat(SSE_EVENT_DATA_LIMIT_BYTES / 2)}\ndata: ${"x".repeat(
        SSE_EVENT_DATA_LIMIT_BYTES / 2
      )}\n`
    ],
    ["过多空 data line", `${"data:\n".repeat(SSE_DATA_LINE_LIMIT + 1)}\n`]
  ] as const)("%s 在 schema 前有界失败并收敛 reader", async (_label, wire) => {
    const cancel = vi.fn();
    const stream = streamFromChunks([bytes(wire)], { close: false, cancel });

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).rejects.toMatchObject({
      name: "SseParserError",
      reason: "malformed_framing"
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("line 恰好达到上限仍可继续解析后续合法 event", async () => {
    const exactComment = `:${"x".repeat(SSE_LINE_LIMIT_BYTES - 1)}`;
    const stream = streamFromChunks([bytes(`${exactComment}\n${singleFrame(WRITER_EVENTS[2])}`)]);

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).resolves.toEqual([WRITER_EVENTS[2]]);
    expect(stream.locked).toBe(false);
  });

  it.each([
    [
      "真实单行 event data bytes 恰好达到上限",
      `data: "${"x".repeat(SSE_EVENT_DATA_LIMIT_BYTES - 2)}"\n\n`,
      "invalid_event"
    ],
    ["data line 数恰好达到上限", `${"data:\n".repeat(SSE_DATA_LINE_LIMIT)}\n`, "malformed_json"]
  ] as const)("%s 不会被 framing limit 提前拒绝", async (_label, wire, reason) => {
    const stream = streamFromChunks([bytes(wire)]);

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).rejects.toMatchObject({
      name: "SseParserError",
      reason
    });
    expect(stream.locked).toBe(false);
  });

  it.each([
    ["非法序列", new Uint8Array([...bytes("data: "), 0xc3, 0x28]), "invalid_utf8"],
    ["换行前不完整序列", new Uint8Array([...bytes("data: "), 0xe4, 0xb8, 10]), "invalid_utf8"],
    ["非法首字节", new Uint8Array([...bytes("data: "), 0xff]), "invalid_utf8"],
    ["尾部不完整序列", new Uint8Array([...bytes('data: {"text":"'), 0xe4, 0xb8]), "truncated_event"]
  ] as const)("%s UTF-8 fail loud", async (_label, input, reason) => {
    const stream = streamFromChunks([input]);

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).rejects.toMatchObject({
      name: "SseParserError",
      reason
    });
    expect(stream.locked).toBe(false);
  });

  it("schema 失败先等待 source cancel 收敛，再保留 parser 主错误", async () => {
    const cancelGate = deferred<undefined>();
    const cancel = vi.fn(() => cancelGate.promise);
    const stream = streamFromChunks([bytes(singleFrame({ type: "future" }))], {
      close: false,
      cancel
    });
    const outcome = collect(
      parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS })
    ).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error })
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledOnce();
    });
    expect(settled).toBe(false);
    cancelGate.resolve(undefined);
    const result = await outcome;

    expect(result).toMatchObject({
      status: "rejected",
      error: { name: "SseParserError", reason: "invalid_event" }
    });
    expect(stream.locked).toBe(false);
  });
});

describe("parseSse reader 与 AbortSignal 生命周期", () => {
  it("yield 后 abort 即使 consumer 永不恢复，也会等待 cancel 后主动移除 listener 并解锁", async () => {
    const cancelGate = deferred<undefined>();
    const cancel = vi.fn(() => cancelGate.promise);
    const stream = streamFromChunks([bytes(singleFrame(WRITER_EVENTS[0]))], {
      close: false,
      cancel
    });
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });

    await expect(iterator.next()).resolves.toEqual({ done: false, value: WRITER_EVENTS[0] });
    controller.abort(new DOMException("consumer abandoned", "AbortError"));

    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledOnce();
    });
    expect(stream.locked).toBe(true);
    cancelGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(stream.locked).toBe(false);
    });
    expect(removeListener).toHaveBeenCalledOnce();
  });

  it("yield 后 abort 的 cancel 即使失败，也不依赖 consumer 恢复来释放 reader", async () => {
    const cancelError = new Error("underlying cancel failed");
    const cancel = vi.fn(() => Promise.reject(cancelError));
    const stream = streamFromChunks([bytes(singleFrame(WRITER_EVENTS[0]))], {
      close: false,
      cancel
    });
    const controller = new AbortController();
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });

    await expect(iterator.next()).resolves.toEqual({ done: false, value: WRITER_EVENTS[0] });
    controller.abort(new DOMException("consumer abandoned", "AbortError"));

    await vi.waitFor(() => {
      expect(stream.locked).toBe(false);
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("pending read 的 abort 等待 cancel，传播原 reason 并移除 listener", async () => {
    const cancelGate = deferred<undefined>();
    const cancel = vi.fn(() => cancelGate.promise);
    const stream = streamFromChunks([], { close: false, cancel });
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, "addEventListener");
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const abortReason = new DOMException("页面离开", "AbortError");
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });
    const outcome = iterator.next().then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error })
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    controller.abort(abortReason);
    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledOnce();
    });
    expect(settled).toBe(false);
    cancelGate.resolve(undefined);
    const result = await outcome;

    expect(result).toEqual({ status: "rejected", error: abortReason });
    expect(addListener).toHaveBeenCalledOnce();
    expect(removeListener).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("已交付一个 event 后 abort，不再泄露同 buffer 的后续 event", async () => {
    const cancel = vi.fn();
    const stream = streamFromChunks(
      [bytes(`${singleFrame(WRITER_EVENTS[0])}${singleFrame(WRITER_EVENTS[1])}`)],
      { close: false, cancel }
    );
    const controller = new AbortController();
    const abortReason = new DOMException("停止消费", "AbortError");
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });

    await expect(iterator.next()).resolves.toEqual({ done: false, value: WRITER_EVENTS[0] });
    controller.abort(abortReason);
    await expect(iterator.next()).rejects.toBe(abortReason);

    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("同 buffer 的 malformed tail 不得在 abort 后覆盖原始 abort reason", async () => {
    const cancel = vi.fn();
    const stream = streamFromChunks([bytes(`${singleFrame(WRITER_EVENTS[0])}event: bad\n\n`)], {
      close: false,
      cancel
    });
    const controller = new AbortController();
    const abortReason = new DOMException("停止消费", "AbortError");
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });

    await expect(iterator.next()).resolves.toEqual({ done: false, value: WRITER_EVENTS[0] });
    controller.abort(abortReason);
    await expect(iterator.next()).rejects.toBe(abortReason);

    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("abort 后立即 return 复用同一 retirement，并等待 cancel settle 后才完成", async () => {
    const cancelGate = deferred<undefined>();
    const cancel = vi.fn(() => cancelGate.promise);
    const stream = streamFromChunks([bytes(singleFrame(WRITER_EVENTS[0]))], {
      close: false,
      cancel
    });
    const controller = new AbortController();
    const iterator = parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS,
      signal: controller.signal
    });

    await iterator.next();
    controller.abort(new DOMException("停止消费", "AbortError"));
    const returning = iterator.return();
    let settled = false;
    void returning.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledOnce();
    });
    expect(settled).toBe(false);
    expect(stream.locked).toBe(true);

    cancelGate.resolve(undefined);
    await expect(returning).resolves.toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("consumer 提前结束迭代会 cancel source 并释放 reader", async () => {
    const cancel = vi.fn();
    const stream = streamFromChunks([bytes(singleFrame(WRITER_EVENTS[0]))], {
      close: false,
      cancel
    });
    const collected: WriterSseChunk[] = [];

    for await (const event of parseSse(stream, WriterSseChunkSchema, {
      limits: WRITER_SSE_FRAMING_LIMITS
    })) {
      collected.push(event);
      break;
    }

    expect(collected).toEqual([WRITER_EVENTS[0]]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("reader error 原样传播且仍释放 lock", async () => {
    const sourceError = new Error("source disconnected");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(sourceError);
      }
    });

    await expect(
      collect(parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS }))
    ).rejects.toBe(sourceError);
    expect(stream.locked).toBe(false);
  });
});

describe("parseSse ownership boundary", () => {
  it("只依赖 schema，不持有 Writer/reducer/cache/router/store 语义", () => {
    const source = readFileSync("apps/web/src/api/sse.ts", "utf8");
    const imports = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/gu)].map((match) => match[1]);

    expect(imports).toEqual(["@narrative-maestro/shared", "zod"]);
    expect(source).not.toMatch(/\b(?:lastSequence|usage_event_id|completion_status|preview|QueryClient)\b/u);
    expect(source).not.toMatch(/(?:next\/navigation|zustand|query-cache|query-client|writer)/u);
  });

  it("暴露稳定 parser failure 类型，而不是把 framing 错误伪装成 EOF", () => {
    const error = new SseParserError("truncated_event", "truncated");

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "SseParserError", reason: "truncated_event" });
  });
});
