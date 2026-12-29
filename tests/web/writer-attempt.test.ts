/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证生成流真实请求、错流隔离、资源释放与同键对账入口。
 */

import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../apps/web/src/api/client.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import {
  WriterAttemptController,
  type WriterAttemptUpdate
} from "../../apps/web/src/features/writer/attempt.ts";
import { CHAPTER, OTHER, TASK, writerOperation } from "../helpers/writer-fixture.ts";
import {
  pendingStream,
  writerBytes,
  writerChunk,
  writerFailure,
  writerFetch,
  writerStream,
  writerSuccess
} from "../helpers/writer-stream.ts";

afterEach(async () => {
  vi.useRealTimers();
  await disposeDefaultAuthEpochCoordinator();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stub(serve: Parameters<typeof writerFetch>[0]) {
  const { fetcher, requests } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  return requests;
}

function capture() {
  const updates: WriterAttemptUpdate[] = [];
  return {
    updates,
    observe: (update: WriterAttemptUpdate) => {
      updates.push(update);
    }
  };
}

describe("#241 Writer 流的唯一接收者", () => {
  it("冻结请求经真实鉴权、分段 SSE、终态重放与 reducer，恰好一次 POST 和一次 reader", async () => {
    const op = writerOperation();
    const stream = pendingStream();
    const bytes = writerBytes(...writerSuccess(op));
    stream.source.enqueue(bytes.slice(0, 15));
    stream.source.enqueue(bytes.slice(15));
    stream.source.close();
    const reader = vi.spyOn(stream.stream, "getReader");
    const requests = stub(() => stream.response);
    const controller = new WriterAttemptController();
    const { updates, observe } = capture();
    const result = await controller.run(op, observe);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: `/api/v1/chapters/${CHAPTER}/generate`,
      init: { method: "POST", body: JSON.stringify(op.body) }
    });
    const h = new Headers(requests[0]?.init.headers);
    expect([h.get("idempotency-key"), h.get("x-trace-id"), h.get("accept"), h.get("x-csrf-token")]).toEqual([
      op.identity.idempotencyKey,
      op.identity.traceId,
      "text/event-stream",
      "csrf-writer"
    ]);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(updates.map((u) => [u.receiving, u.state.lastSequence])).toEqual([
      [false, 0],
      [true, 0],
      [true, 1],
      [false, 1]
    ]);
    expect(updates.at(-1)?.effects).toEqual([]);
    expect(result).toMatchObject({
      kind: "terminal",
      operation: op,
      taskId: TASK,
      state: { status: "completed", lastSequence: 2 },
      effects: [{ type: "refetch_durable_chapter" }]
    });
    expect(stream.stream.locked).toBe(false);
    expect(controller.stopReceiving()).toBe(false);
    await expect(controller.run(op, observe)).rejects.toMatchObject({ reason: "settled" });
    expect(requests).toHaveLength(1);
  });

  it("拒绝同键异体及同 operation 在本实例或另一个实例并发开启", async () => {
    const op = writerOperation();
    const stream = pendingStream();
    const requests = stub(() => stream.response);
    const controller = new WriterAttemptController();
    const { observe, updates } = capture();
    await expect(controller.run({ ...op, body: { ...op.body, rule_revision: 8 } }, observe)).rejects.toThrow(
      "身份"
    );
    expect(requests).toEqual([]);
    const active = controller.run(op, observe);
    await expect(controller.run(op, observe)).rejects.toMatchObject({ reason: "busy" });
    await expect(new WriterAttemptController().run(op, observe)).rejects.toMatchObject({ reason: "busy" });
    await vi.waitFor(() => {
      expect(updates.at(-1)?.receiving).toBe(true);
    });
    expect(requests).toHaveLength(1);
    expect(controller.stopReceiving()).toBe(true);
    expect(controller.stopReceiving()).toBe(false);
    await expect(active).resolves.toMatchObject({
      kind: "reconcile",
      state: { reception: "locally_aborted" },
      effects: [{ type: "reconcile_writer_operation", reason: "local_abort" }]
    });
    expect(requests[0]?.init.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(1);
    expect(stream.cancelled).toHaveLength(1);
    expect(stream.stream.locked).toBe(false);
  });

  it.each(["first_trace", "trace", "request", "task", "chapter", "missing_chapter", "late"] as const)(
    "拒绝 %s，保持此前有效状态",
    async (reason) => {
      const op = writerOperation();
      const stream = pendingStream();
      const requests = stub(() => stream.response);
      const { updates, observe } = capture();
      const frame = writerChunk(op, 1, "progress", { stage: "streaming" });
      const bad = writerChunk(
        op,
        2,
        "done",
        {
          completion_status: "cancelled",
          ...(reason === "missing_chapter" ? {} : { chapter_id: reason === "chapter" ? OTHER : CHAPTER })
        },
        {
          task_id: reason === "task" ? OTHER : TASK,
          request_id: reason === "request" ? TASK : OTHER,
          trace_id: reason === "trace" ? OTHER : op.identity.traceId
        }
      );
      stream.source.enqueue(
        reason === "first_trace"
          ? writerBytes({ ...frame, trace_id: OTHER })
          : writerBytes(frame, bad, ...(reason === "late" ? [{ ...frame, sequence: 3 }] : []))
      );
      const failure =
        reason === "late"
          ? "late_semantic_chunk"
          : reason === "first_trace"
            ? "trace"
            : reason === "missing_chapter"
              ? "chapter"
              : reason;
      await expect(new WriterAttemptController().run(op, observe)).rejects.toMatchObject({ reason: failure });
      expect(updates.at(-1)?.state.lastSequence).toBe(reason === "first_trace" ? 0 : 1);
      expect(updates.flatMap((u) => u.effects)).toHaveLength(0);
      expect(stream.stream.locked).toBe(false);
      expect(stream.cancelled).toHaveLength(1);
      expect(requests).toHaveLength(1);
    }
  );

  it("错误身份不能占用首个有效 task，跨同键再握手后 task 仍必须一致", async () => {
    const op = writerOperation();
    const frame = writerChunk(op, 1, "progress", { stage: "streaming" });
    const frames = [
      { ...frame, trace_id: OTHER, task_id: OTHER },
      frame,
      { ...frame, task_id: OTHER },
      { ...frame, request_id: TASK }
    ];
    const requests = stub(() => writerStream(frames.shift()));
    const { observe } = capture();
    const run = () => new WriterAttemptController().run(op, observe);
    await expect(run()).rejects.toMatchObject({ reason: "trace" });
    await expect(run()).resolves.toMatchObject({ kind: "reconcile" });
    await expect(run()).rejects.toMatchObject({ reason: "task" });
    await expect(run()).resolves.toMatchObject({ kind: "reconcile" });
    expect(requests).toHaveLength(4);
  });
  it.each(["abort", "eof", "network", "truncated"] as const)(
    "有 partial 时 %s 丢弃预览并交对账，绝不重连",
    async (how) => {
      const op = writerOperation();
      const stream = pendingStream();
      const requests = stub(() => stream.response);
      const { updates, observe } = capture();
      const controller = new WriterAttemptController();
      const active = controller.run(op, observe);
      stream.source.enqueue(
        writerBytes(writerChunk(op, 2, "content", { text: "从不持久化", content_offset: 5 }))
      );
      await vi.waitFor(() => {
        expect(updates.at(-1)?.state.lastSequence).toBe(2);
      });
      expect(updates.at(-1)?.effects).toMatchObject([{ type: "prompt_stream_refresh" }]);
      switch (how) {
        case "abort":
          controller.stopReceiving();
          break;
        case "network":
          stream.source.error(new TypeError("reset"));
          break;
        case "truncated":
          stream.source.enqueue(new TextEncoder().encode("data: {"));
          stream.source.close();
          break;
        case "eof":
          stream.source.close();
          break;
      }
      await expect(active).resolves.toMatchObject({
        kind: "reconcile",
        operation: op,
        state: { terminal: null, desynced: true, preview: { disposition: "discarded" } },
        effects: [
          { type: "discard_partial_preview", hadContent: true },
          {
            type: "reconcile_writer_operation",
            metadataOnly: true,
            reason: how === "abort" ? "local_abort" : "stream_ended_without_done"
          }
        ]
      });
      expect(requests).toHaveLength(1);
      expect(stream.stream.locked).toBe(false);
    }
  );

  it("同号回放收到 done 后允许延迟的 HTTP 正常结束，不抢先取消读者", async () => {
    vi.useFakeTimers();
    const op = writerOperation();
    const stream = pendingStream();
    const requests = stub(() => stream.response);
    const controller = new WriterAttemptController();
    stream.source.enqueue(writerBytes(...writerSuccess(op)));
    const pending = controller.run(op, capture().observe);
    await vi.advanceTimersByTimeAsync(40);
    expect(stream.cancelled).toHaveLength(0);
    expect(stream.stream.locked).toBe(true);
    expect(controller.stopReceiving()).toBe(false);
    stream.source.close();
    await expect(pending).resolves.toMatchObject({ kind: "terminal", state: { status: "completed" } });
    expect(requests).toHaveLength(1);
    expect(stream.cancelled).toHaveLength(0);
    expect(stream.stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("收到 done 后即使底层连接不主动结束也释放 reader", async () => {
    vi.useFakeTimers();
    const op = writerOperation();
    const stream = pendingStream();
    stub(() => stream.response);
    stream.source.enqueue(writerBytes(...writerSuccess(op)));
    const pending = new WriterAttemptController().run(op, capture().observe);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toMatchObject({
      kind: "terminal"
    });
    expect(stream.stream.locked).toBe(false);
    expect(stream.cancelled).toHaveLength(1);
  });

  it.each(["reading", "opening"] as const)(
    "在 %s 换代，即使旧 transport 忽略 abort 也只能清理",
    async (phase) => {
      const op = writerOperation();
      const next = writerOperation();
      const stream = pendingStream();
      let release: () => void = () => {
        throw new Error("尚未挂起");
      };
      const held = new Promise<Response>((resolve) => {
        release = () => {
          resolve(stream.response);
        };
      });
      const requests = stub((_, init) =>
        new Headers(init.headers).get("x-trace-id") === op.identity.traceId
          ? phase === "reading"
            ? stream.response
            : held
          : writerStream(...writerSuccess(next))
      );
      const { observe, updates } = capture();
      const controller = new WriterAttemptController();
      const previous = controller.run(op, observe);
      await vi.waitFor(() => {
        expect(phase === "reading" ? updates.at(-1)?.receiving : requests.length === 1).toBe(true);
      });
      const count = updates.length;
      if (phase === "reading") stream.source.enqueue(writerBytes(...writerSuccess(op)));
      const current = controller.run(next, observe);
      release();
      await expect(previous).resolves.toEqual({ kind: "detached" });
      await expect(current).resolves.toMatchObject({ kind: "terminal", operation: next });
      expect(updates.slice(count).every((u) => u.operation === next)).toBe(true);
      expect(stream.cancelled).toHaveLength(1);
      expect(stream.stream.locked).toBe(false);
      expect(requests[0]?.init.signal?.aborted).toBe(true);
    }
  );

  it("卸载立即停收，旧读者不产生对账或终态", async () => {
    const op = writerOperation();
    const stream = pendingStream();
    const requests = stub(() => stream.response);
    const { observe, updates } = capture();
    const controller = new WriterAttemptController();
    const pending = controller.run(op, observe);
    await vi.waitFor(() => {
      expect(stream.stream.locked).toBe(true);
    });
    const count = updates.length;
    controller.dispose();
    controller.dispose();
    await expect(pending).resolves.toEqual({ kind: "detached" });
    expect(updates).toHaveLength(count);
    expect(stream.cancelled).toHaveLength(1);
    expect(stream.stream.locked).toBe(false);
    expect(requests).toHaveLength(1);
    await expect(controller.run(op, observe)).rejects.toMatchObject({ reason: "disposed" });
  });

  it.each(["opening", "streaming"] as const)(
    "%s 观察者抛错即回收流，绝不将组件错误误报为网络中断",
    async (when) => {
      const stream = pendingStream();
      const op = writerOperation();
      stream.source.enqueue(writerBytes(writerChunk(op, 1, "progress", { stage: "queued" })));
      stub(() => stream.response);
      const problem = new Error("observer");
      const pending = new WriterAttemptController().run(op, (update) => {
        if (update.receiving && (when === "opening" || update.state.lastSequence === 1)) throw problem;
      });
      await expect(pending).rejects.toBe(problem);
      expect(stream.cancelled).toHaveLength(1);
      expect(stream.stream.locked).toBe(false);
    }
  );

  it("终态、无 done EOF、本地停止与协议错误都成对移除读取监听器", async () => {
    const added = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const op = writerOperation();
    const held = pendingStream();
    const replies = [
      writerStream(...writerSuccess(op)),
      writerStream(),
      held.response,
      writerStream({ invalid: true })
    ];
    stub(() => {
      const response = replies.shift();
      if (!response) throw new Error("发生额外请求");
      return response;
    });
    const controller = new WriterAttemptController();
    await controller.run(op, capture().observe);
    await controller.run(writerOperation(), capture().observe);
    const active = controller.run(writerOperation(), capture().observe);
    await vi.waitFor(() => {
      expect(held.stream.locked).toBe(true);
    });
    controller.stopReceiving();
    await active;
    await expect(controller.run(writerOperation(), capture().observe)).rejects.toMatchObject({
      reason: "invalid_event"
    });
    // 传输层的 cancel 和在途 pull 可先后清理同一监听器，直接核对每个信号的最终集合。
    let checked = 0;
    for (const [index, [event, handler]] of added.mock.calls.entries()) {
      if (event !== "abort" || typeof handler !== "function" || handler.name !== "onAbort") continue;
      const source: unknown = added.mock.contexts[index];
      if (!(source instanceof AbortSignal)) throw new Error("未找到监听器来源");
      expect(getEventListeners(source, event)).not.toContain(handler);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it("处理中的 JSON 保留 ApiError 并交回对账，明确失败原样抛出", async () => {
    let busy = true;
    const requests = stub(() =>
      busy
        ? writerFailure("request.idempotency_in_progress", 409)
        : writerFailure("chapter.streaming_locked", 423)
    );
    const controller = new WriterAttemptController();
    const result = await controller.run(writerOperation(), capture().observe);
    expect(result).toMatchObject({
      kind: "reconcile",

      effects: [{ type: "reconcile_writer_operation" }]
    });
    expect(result.kind === "reconcile" && result.cause).toBeInstanceOf(ApiError);
    busy = false;
    await expect(controller.run(writerOperation(), capture().observe)).rejects.toMatchObject({
      name: "ApiError",
      httpStatus: 423,
      errorCode: "chapter.streaming_locked"
    });
    expect(requests).toHaveLength(2);
  });

  it("握手前网络失败保留原操作，不创建第二次请求", async () => {
    const op = writerOperation();
    const requests = stub(() => {
      throw new TypeError("network");
    });
    const result = await new WriterAttemptController().run(op, capture().observe);
    expect(result).toMatchObject({ kind: "reconcile", operation: op });
    expect(result.kind === "reconcile" && result.cause).toBeInstanceOf(Error);
    expect(requests).toHaveLength(1);
  });

  it("无效帧保留 parser 错误且关闭，控制器不写缓存或重做协议", async () => {
    const stream = pendingStream();
    const requests = stub(() => stream.response);
    stream.source.enqueue(writerBytes({ bogus: true }));
    await expect(
      new WriterAttemptController().run(writerOperation(), capture().observe)
    ).rejects.toMatchObject({ name: "SseParserError", reason: "invalid_event" });
    expect(stream.stream.locked).toBe(false);
    expect(requests).toHaveLength(1);
    const source = readFileSync("apps/web/src/features/writer/attempt.ts", "utf8");
    expect(source).not.toMatch(
      /getReader\(|TextDecoder|JSON\.parse|\.sequence\b|usage_event_ids|completion_status|QueryClient|queryClient|localStorage|indexedDB|fetch\(/
    );
  });
});
