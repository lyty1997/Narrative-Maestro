/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用受控时钟和真实请求管线验证 Writer 对账窗口、刷新边界及换代。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { WriterAttemptController } from "../../apps/web/src/features/writer/attempt.ts";
import {
  WriterReconciler,
  type WriterRecoveryProgress
} from "../../apps/web/src/features/writer/reconcile.ts";
import { CHAPTER, OTHER, PROJECT, SHA, writerChapter, writerOperation } from "../helpers/writer-fixture.ts";
import {
  pendingStream,
  writerBytes,
  writerFailure,
  writerFetch,
  writerJson,
  writerStream,
  writerSuccess
} from "../helpers/writer-stream.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const refresh = { kind: "refresh", ...route } as const;
const streaming = writerChapter({ status: "DRAFTING", draft_substate: "streaming", revision: 3 });
const paused = writerChapter({ ...streaming, draft_substate: "paused", revision: 4 });
const key = qk.chapter(CHAPTER, false);
const noop = (): void => undefined;
const advance = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

function stub(serve: Parameters<typeof writerFetch>[0]) {
  const { fetcher, requests } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  return requests;
}
function deferred() {
  let ready: ((reply: Response) => void) | undefined;
  const promise = new Promise<Response>((resolve) => {
    ready = resolve;
  });
  if (!ready) throw new Error("未创建异步响应");
  return { promise, resolve: ready };
}
async function interrupted() {
  const op = writerOperation();
  stub(() => writerStream());
  const result = await new WriterAttemptController().run(op, noop);
  if (result.kind !== "reconcile") throw new Error("EOF 缺少对账交接");
  return result;
}

let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  vi.useFakeTimers();
  client = createAppQueryClient("server");
});
afterEach(async () => {
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("#242 Writer 未知结果", () => {
  it.each(["eof", "refresh"] as const)(
    "#162 A %s 持续生成时两个完整窗口均停在结果未知，只有显式继续才再观察",
    async (entry) => {
      const input = entry === "eof" ? await interrupted() : refresh;
      // 原生成请求由 interrupted 发出，此处只计对账，不把硬刷新虚构为一次生成。
      const requests = stub(() => writerJson(streaming));
      const owner = new WriterReconciler(client, input, noop);
      try {
        for (const window of [1, 2]) {
          const pending = window === 1 ? owner.start() : owner.continue();
          await advance(299_999);
          expect(requests).toHaveLength(23 * window);
          expect(vi.getTimerCount()).toBeGreaterThan(0);
          await advance(1);
          await expect(pending).resolves.toMatchObject({ kind: "outcome_unknown" });
          expect(vi.getTimerCount()).toBe(0);
          await advance(60_000);
          expect(requests).toHaveLength(23 * window);
          expect(
            requests.every(
              ({ path, init }) =>
                path === `/api/v1/chapters/${CHAPTER}?include_content=false` &&
                init.method === "GET" &&
                !new Headers(init.headers).has("idempotency-key")
            )
          ).toBe(true);
        }
      } finally {
        owner.dispose();
      }
    }
  );

  it("先读后写精确到 300 秒，两次窗口同一操作，不重发 streaming", async () => {
    const input = await interrupted();
    const times: number[] = [];
    let complete = false;
    const requests = stub((_, init) => {
      if (init.method === "POST") return writerStream(...writerSuccess(input.operation));
      times.push(performance.now() / 1000);
      return writerJson(complete ? paused : streaming);
    });
    const recovery = new WriterReconciler(client, input, noop);
    const result = recovery.start();
    await expect(recovery.start()).rejects.toThrow("重复");
    await expect(recovery.continue()).rejects.toThrow("重复");
    await advance(299999);
    expect(times).toEqual([0, 1, 3, 7, 15, ...Array.from({ length: 18 }, (_, i) => 30 + i * 15)]);
    expect(
      requests.every(
        (r) => r.path === `/api/v1/chapters/${CHAPTER}?include_content=false` && r.init.method === "GET"
      )
    ).toBe(true);
    expect(client.getQueryData(key)).toEqual(streaming);
    expect(client.getQueryData(qk.chapter(CHAPTER, true))).toBeUndefined();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await advance(1);
    await expect(result).resolves.toMatchObject({ kind: "outcome_unknown" });
    expect(vi.getTimerCount()).toBe(0);
    await advance(90_000);
    expect(requests).toHaveLength(23);
    complete = true;
    const resumed = await recovery.continue();
    expect(resumed).toMatchObject({
      kind: "terminal",
      operation: input.operation,
      state: { status: "completed" }
    });
    expect(requests.map((r) => r.init.method).slice(-2)).toEqual(["GET", "POST"]);
    expect(new Headers(requests.at(-1)?.init.headers).get("idempotency-key")).toBe(
      input.operation.identity.idempotencyKey
    );
    expect(vi.getTimerCount()).toBe(0);
    await expect(recovery.continue()).rejects.toThrow("重复");
  });

  it("GET 依次为旧基线、生成中、暂停、后继状态，processing 和短流都只用同一份请求", async () => {
    const input = await interrupted();
    const { operation } = input;
    const responses = [
      writerJson(writerChapter()),
      writerFailure("request.idempotency_in_progress", 409),
      writerJson(streaming),
      writerJson(paused),
      writerStream(),
      writerJson(writerChapter({ status: "USER_REVIEW", git_ref: SHA, revision: 6 })),
      writerStream(...writerSuccess(operation))
    ];
    const table: string[] = [];
    const requests = stub((_, init) => {
      table.push(String(performance.now()) + " " + String(init.method));
      const response = responses.shift();
      if (!response) throw new Error("多余请求");
      return response;
    });
    const updates: WriterRecoveryProgress[] = [];
    const owner = new WriterReconciler(client, input, (u) => {
      updates.push(u);
    });
    const active = owner.start();
    await advance(7000);
    await expect(active).resolves.toMatchObject({
      kind: "terminal",
      operation,
      state: { lastSequence: 2 },
      effects: [{ type: "refetch_durable_chapter" }]
    });
    expect(table).toEqual(["0 GET", "0 POST", "1000 GET", "3000 GET", "3000 POST", "7000 GET", "7000 POST"]);
    for (const { init } of requests) {
      expect(new Headers(init.headers).get("x-trace-id")).toBe(operation.identity.traceId);
      if (init.method !== "POST") continue;
      expect(init.body).toBe(JSON.stringify(operation.body));
      const headers = new Headers(init.headers);
      expect(headers.get("idempotency-key")).toBe(operation.identity.idempotencyKey);
    }
    expect(updates.some((u) => u.kind === "attempt" && u.update.receiving)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("同一操作不能在第二个控制器开启并行对账", async () => {
    const input = await interrupted();
    const requests = stub(() => writerJson(streaming));
    const first = new WriterReconciler(client, input, noop);
    const second = new WriterReconciler(client, input, noop);
    const active = first.start();
    await advance();
    const duplicate = second.start().then(
      () => false,
      () => true
    );
    await advance();
    second.dispose();
    first.dispose();
    expect(await duplicate).toBe(true);
    await expect(active).resolves.toEqual({ kind: "detached" });
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("硬刷新无身份，窗口耗尽后只能继续读 durable 状态", async () => {
    let settled = false;
    const requests = stub(() => writerJson(settled ? paused : streaming));
    const owner = new WriterReconciler(client, refresh, noop);
    const pending = owner.start();
    await advance(300_000);
    await expect(pending).resolves.toMatchObject({ kind: "outcome_unknown" });
    expect(owner.stopReceiving()).toBe(false);
    settled = true;
    await expect(owner.continue()).resolves.toEqual({ kind: "observed", chapter: paused });
    expect(requests).toHaveLength(24);
    expect(
      requests.every((r) => r.init.method === "GET" && !new Headers(r.init.headers).has("idempotency-key"))
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["GET", "POST"] as const)("截止时 %s 未返回，跨窗口无并发旧 POST、迟到结果无效", async (hold) => {
    const input = await interrupted();
    const gate = deferred();
    let blocked = true;
    const requests = stub((_, init) => {
      if (blocked && init.method === hold) return gate.promise;
      return init.method === "POST" ? writerStream(...writerSuccess(input.operation)) : writerJson(paused);
    });
    const updates: WriterRecoveryProgress[] = [];
    const owner = new WriterReconciler(client, input, (u) => {
      updates.push(u);
    });
    const pending = owner.start();
    await advance(299999);
    const count = hold === "GET" ? 1 : 2;
    expect(requests).toHaveLength(count);
    await advance(1);
    await expect(pending).resolves.toMatchObject({ kind: "outcome_unknown" });
    expect(requests.at(-1)?.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const resumed = Promise.allSettled([owner.continue()]);
    blocked = false;
    if (hold === "POST") await advance(100);
    const beforeRelease = requests.length;
    const late = pendingStream();
    gate.resolve(hold === "POST" ? late.response : writerJson(streaming));
    await advance();
    const [outcome] = await resumed;
    if (hold === "POST") expect(beforeRelease).toBe(count);
    expect(outcome).toMatchObject({
      status: "fulfilled",
      value: { kind: "terminal", operation: input.operation }
    });
    expect(requests).toHaveLength(count + 2);
    if (hold === "POST") {
      expect(late.cancelled).toHaveLength(1);
      expect(late.stream.locked).toBe(false);
    }
    expect(client.getQueryData(key)).toEqual(paused);
    expect(
      updates.filter((u) => u.kind === "attempt" && u.update.receiving && u.update.state.lastSequence === 0)
    ).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["GET", "POST", "reader", "timer", "session"] as const)(
    "在 %s 换代后不再写入、请求或发布",
    async (phase) => {
      const session = createSessionQueryClientOwner(() => createAppQueryClient("server"));
      client = session.getSnapshot().client;
      const input = await interrupted();
      const gate = deferred();
      const stream = pendingStream();
      const requests = stub((_, init) => {
        if (init.method === "GET")
          return phase === "GET" || phase === "session"
            ? gate.promise
            : writerJson(phase === "timer" ? streaming : paused);
        return phase === "POST" ? gate.promise : stream.response;
      });
      const observe = vi.fn();
      const owner = new WriterReconciler(client, input, observe);
      const result = owner.start();
      await advance();
      const count = requests.length;
      expect(count).toBe(phase === "reader" || phase === "POST" ? 2 : 1);
      if (phase === "session") session.rotateSession();
      else owner.dispose();
      const updates = observe.mock.calls.length;
      gate.resolve(phase === "POST" ? stream.response : writerJson(paused));
      await expect(result).resolves.toEqual({ kind: "detached" });
      await advance(500_000);
      expect(requests).toHaveLength(count);
      expect(observe).toHaveBeenCalledTimes(updates);
      if (phase !== "timer") expect(requests.at(-1)?.init.signal?.aborted).toBe(true);
      if (phase === "GET" || phase === "session") expect(client.getQueryData(key)).toBeUndefined();
      if (phase === "POST" || phase === "reader") {
        expect(stream.cancelled).toHaveLength(1);
        expect(stream.stream.locked).toBe(false);
      }
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("重放握手成功但流悬挂到窗口耗尽，回收读者后继续仍先读", async () => {
    const input = await interrupted();
    const held = pendingStream();
    let delay = true;
    const requests = stub((_, init) =>
      init.method === "GET"
        ? writerJson(paused)
        : delay
          ? held.response
          : writerStream(...writerSuccess(input.operation))
    );
    const owner = new WriterReconciler(client, input, noop);
    const pending = owner.start();
    await advance(299999);
    expect(held.stream.locked).toBe(true);
    await advance(1);
    await expect(pending).resolves.toMatchObject({ kind: "outcome_unknown" });
    expect(held.stream.locked).toBe(false);
    expect(held.cancelled).toHaveLength(1);
    expect(owner.stopReceiving()).toBe(false);
    delay = false;
    await expect(owner.continue()).resolves.toMatchObject({ kind: "terminal", operation: input.operation });
    expect(requests.map((r) => r.init.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("慢 GET 结束前没有新轮，网络等待计入同一个五分钟截止", async () => {
    const held = deferred();
    let pending = true;
    const requests = stub(() => (pending ? held.promise : writerJson(streaming)));
    const owner = new WriterReconciler(client, refresh, noop);
    const result = owner.start();
    await advance(298000);
    expect(requests).toHaveLength(1);
    pending = false;
    held.resolve(writerJson(streaming));
    await advance(999);
    expect(requests).toHaveLength(1);
    await advance(1);
    expect(requests).toHaveLength(2);
    await advance(1000);
    await expect(result).resolves.toMatchObject({ kind: "outcome_unknown" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("用户停止同键接收后仍在原窗口，不能跳过下一轮 GET", async () => {
    const input = await interrupted();
    const stream = pendingStream();
    const requests = stub((_, init) => (init.method === "GET" ? writerJson(paused) : stream.response));
    const owner = new WriterReconciler(client, input, noop);
    const result = owner.start();
    expect(owner.stopReceiving()).toBe(false);
    await advance();
    expect(owner.stopReceiving()).toBe(true);
    expect(owner.stopReceiving()).toBe(false);
    await advance(999);
    expect(requests).toHaveLength(2);
    owner.dispose();
    await expect(result).resolves.toEqual({ kind: "detached" });
    expect(stream.cancelled).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("暂时读取失败、存储不可用与同键 423 只消耗当前轮次，明确拒绝保留 API 错误", async () => {
    const input = await interrupted();
    let failed = false;
    let posting = 0;
    const requests = stub((_, init) => {
      if (!failed) {
        failed = true;
        return writerFailure("system.dependency_unavailable", 503);
      }
      if (init.method === "GET") return writerJson(paused);
      if (++posting === 1) return writerFailure("gitea.unavailable", 503);
      if (posting === 2) return writerFailure("chapter.streaming_locked", 423);
      return writerFailure("chapter.not_found", 404);
    });
    const owner = new WriterReconciler(client, input, noop);
    const result = Promise.allSettled([owner.start()]);
    await advance(7000);
    expect(await result).toMatchObject([
      { status: "rejected", reason: { name: "ApiError", errorCode: "chapter.not_found" } }
    ]);
    expect(requests.map((r) => r.init.method)).toEqual(["GET", "GET", "POST", "GET", "POST", "GET", "POST"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("旧窗口仍在关闭时继续，过期 POST 的令牌拒绝不能结算新窗口", async () => {
    const input = await interrupted();
    const gate = deferred();
    let recovered = false;
    const requests = stub((_, init) => {
      if (init.method === "GET") return writerJson(paused);
      return recovered ? writerStream(...writerSuccess(input.operation)) : gate.promise;
    });
    const recovery = new WriterReconciler(client, input, noop);
    const first = recovery.start();
    await advance(300_000);
    await expect(first).resolves.toMatchObject({ kind: "outcome_unknown" });
    const next = Promise.allSettled([recovery.continue()]);
    await advance();
    expect(requests).toHaveLength(2);
    recovered = true;
    gate.resolve(writerFailure("auth.csrf_invalid", 403));
    await advance();
    expect(await next).toMatchObject([
      { status: "fulfilled", value: { kind: "terminal", operation: input.operation } }
    ]);
    expect(requests.map((r) => r.init.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("同键 423 持续到原截止只允许显式继续，绝不换新 key", async () => {
    const input = await interrupted();
    let locked = true;
    const requests = stub((_, init) => {
      if (init.method === "GET") return writerJson(paused);
      return locked
        ? writerFailure("chapter.streaming_locked", 423)
        : writerStream(...writerSuccess(input.operation));
    });
    const recovery = new WriterReconciler(client, input, noop);
    const first = Promise.allSettled([recovery.start()]);
    await advance(300_000);
    expect(await first).toMatchObject([
      {
        status: "fulfilled",
        value: { kind: "outcome_unknown", cause: { errorCode: "chapter.streaming_locked" } }
      }
    ]);
    const turn = ["GET", "POST"];
    expect(requests.map((r) => r.init.method)).toEqual(Array.from({ length: 23 }, () => turn).flat());
    expect(vi.getTimerCount()).toBe(0);
    locked = false;
    await advance(300_000);
    expect(requests).toHaveLength(46);
    await expect(recovery.continue()).resolves.toMatchObject({
      kind: "terminal",
      operation: input.operation
    });
    expect(requests.slice(-2).map((r) => r.init.method)).toEqual(turn);
    for (const { init } of requests) {
      if (init.method === "POST")
        expect(new Headers(init.headers).get("idempotency-key")).toBe(
          input.operation.identity.idempotencyKey
        );
    }
  });

  it.each(["backoff", "reading", "sending"] as const)(
    "设备在 %s 休眠跨过绝对截止，不自动发 POST",
    async (when) => {
      const input = await interrupted();
      const gate = deferred();
      let asleep = false;
      const requests = stub((_, init) => {
        if (init.method === "POST") return writerStream(...writerSuccess(input.operation));
        if (asleep || when === "sending") return writerJson(paused);
        return when === "backoff" ? writerJson(streaming) : gate.promise;
      });
      const jump = () => {
        asleep = true;
        vi.setSystemTime(Date.now() + 30 * 60_000);
      };
      const recovery = new WriterReconciler(client, input, (event) => {
        if (!asleep && when === "sending" && event.kind === "attempt") jump();
      });
      const pending = recovery.start();
      await advance();
      if (when !== "sending") jump();
      gate.resolve(writerJson(paused));
      await advance(1000);
      expect(requests.map((r) => r.init.method)).toEqual(["GET"]);
      expect(vi.getTimerCount()).toBe(0);
      await expect(pending).resolves.toMatchObject({ kind: "outcome_unknown" });
      await expect(recovery.continue()).resolves.toMatchObject({
        kind: "terminal",
        operation: input.operation
      });
      expect(requests.map((r) => r.init.method)).toEqual(["GET", "GET", "POST"]);
    }
  );

  it.each(["before", "after"] as const)(
    "迟到的清理在继续对账 %s 收敛，已接纳的 done 只交付一次",
    async (order) => {
      const input = await interrupted();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const cancel = vi.fn(() => gate);
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
        },
        cancel
      });
      const requests = stub((_, init) =>
        init.method === "GET"
          ? writerJson(paused)
          : new Response(stream, { headers: { "content-type": "text/event-stream" } })
      );
      const recovery = new WriterReconciler(client, input, noop);
      const first = recovery.start();
      await advance(299_900);
      source.enqueue(writerBytes(...writerSuccess(input.operation)));
      await advance(100);
      await expect(first).resolves.toMatchObject({ kind: "outcome_unknown" });
      const lockedDuringCancellation = stream.locked;
      if (order === "before") {
        release();
        await advance();
      }
      const resumed = Promise.allSettled([recovery.continue()]);
      await advance();
      if (order === "after") release();
      await advance();
      expect(await resumed).toMatchObject([
        {
          status: "fulfilled",
          value: { kind: "terminal", operation: input.operation, state: { status: "completed" } }
        }
      ]);
      expect(cancel).toHaveBeenCalledOnce();
      expect(lockedDuringCancellation).toBe(true);
      expect(requests.map((r) => r.init.method)).toEqual(["GET", "POST"]);
      expect(stream.locked).toBe(false);
      await expect(recovery.continue()).rejects.toThrow("重复");
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(["wrong_project", "invalid", "invalidated"] as const)(
    "元数据 %s 没有提交权限",
    async (scenario) => {
      const input = await interrupted();
      const gate = deferred();
      const requests = stub(() => gate.promise);
      const owner = new WriterReconciler(client, input, noop);
      const result = expect(owner.start()).rejects.toThrow();
      await advance();
      if (scenario === "invalidated") await client.invalidateQueries({ queryKey: key, refetchType: "none" });
      gate.resolve(
        writerJson(
          scenario === "wrong_project"
            ? { ...paused, project_id: OTHER }
            : scenario === "invalid"
              ? { ...paused, status: "DRAFT" }
              : paused
        )
      );
      await result;
      expect(requests.map((r) => r.init.method)).toEqual(["GET"]);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("详情模式绑定真实查询对象与代次，只读元数据不会篡改正文", async () => {
    const withContent = writerChapter({ status: "REVISING", git_ref: SHA, content_markdown: "现有正文" });
    const requests = stub((path) => writerJson(path.endsWith("true") ? withContent : paused));
    const signal = new AbortController().signal;
    const body = await readFreshChapterDetail(client, route, true, signal);
    const metadata = await readFreshChapterDetail(client, route, false, signal);
    expect(readCurrentChapterDetail(client, route, false)).toBe(metadata);
    expect(readCurrentChapterDetail(client, route, true)).toBe(body);
    await client.invalidateQueries({ queryKey: key, refetchType: "none" });
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(readCurrentChapterDetail(client, route, true)).toBe(body);
    client.removeQueries({ queryKey: key });
    client.setQueryData(key, metadata);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(requests).toHaveLength(2);
  });
});
