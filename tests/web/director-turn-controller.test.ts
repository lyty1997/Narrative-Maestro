/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以受控请求和时钟验证 Director 发送身份、错误收敛、30 秒对账及资源释放。
 */

import {
  ERROR_HTTP_STATUS,
  UuidSchema,
  type DirectorMessageCreateRequest,
  type ErrorCode
} from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthEpochChangedError } from "../../apps/web/src/api/auth-epoch.ts";
import { ApiClientContractError, ApiError, type OperationIdentity } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  createDirectorTurnController,
  DirectorTurnControllerError,
  type DirectorTurnController,
  type DirectorTurnPorts
} from "../../apps/web/src/features/director/turn-controller.ts";
import type { DirectorHistorySnapshot } from "../../apps/web/src/features/director/message-index.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

function error(errorCode: ErrorCode): ApiError {
  return new ApiError({
    errorCode,
    params: {},
    httpStatus: ERROR_HTTP_STATUS[errorCode],
    requestId: UuidSchema.parse(id(90)),
    traceId: UuidSchema.parse(id(91))
  });
}

function pair(body: Readonly<DirectorMessageCreateRequest>) {
  const user = {
    id: body.client_message_id,
    client_message_id: body.client_message_id,
    role: "user" as const,
    content: body.content,
    sequence: 1,
    task_id: id(10),
    reply_to_message_id: null,
    created_at: "2026-12-01T00:00:00Z"
  };
  const reply = {
    id: id(11),
    client_message_id: null,
    role: "director" as const,
    content: "回复",
    sequence: 2,
    task_id: user.task_id,
    reply_to_message_id: user.id,
    created_at: "2026-12-01T00:00:01Z"
  };
  return { mode: "sync" as const, user_message: user, assistant_message: reply, task_id: user.task_id };
}

const empty: DirectorHistorySnapshot = { messages: [], hasNextPage: false };
const controllers: DirectorTurnController[] = [];

function fixture(overrides: Partial<DirectorTurnPorts> = {}) {
  const log: {
    kind: "GET" | "POST";
    time: number;
    body?: Readonly<DirectorMessageCreateRequest>;
    identity?: OperationIdentity;
  }[] = [];
  const ports: DirectorTurnPorts = {
    ...(overrides.isActive ? { isActive: overrides.isActive } : {}),
    ...(overrides.subscribeHistory ? { subscribeHistory: overrides.subscribeHistory } : {}),
    async send(body, identity) {
      log.push({ kind: "POST", time: Date.now(), body, identity });
      if (overrides.send) return overrides.send(body, identity);
      return pair(body);
    },
    async readHistory(context) {
      log.push({ kind: "GET", time: Date.now() });
      if (overrides.readHistory) return overrides.readHistory(context);
      return empty;
    },
    ...(overrides.readProject ? { readProject: overrides.readProject } : {})
  };
  let message = 0;
  let key = 0;
  const controller = createDirectorTurnController({
    ports,
    createMessageId: () => id(++message),
    createKey: () => parseIdempotencyKey(`director.message.create:${id(100 + ++key)}`),
    createTraceId: () => id(200 + key)
  });
  controllers.push(controller);
  return { controller, log, identities: () => ({ message, key }) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.dispose()));
  vi.useRealTimers();
});

describe("Director turn controller", () => {
  it("一次点击先发布规范化 optimistic，再提交完整同步对并重读历史", async () => {
    const { controller, log, identities } = fixture();
    const snapshots: string[] = [];
    const unsubscribe = controller.subscribe(() => {
      snapshots.push(controller.getSnapshot().turn?.status ?? "idle");
    });
    const sent = controller.send("  第一轮  ");
    expect(controller.getSnapshot().turn?.view).toMatchObject({
      kind: "optimistic",
      user: { id: id(1), content: "第一轮" }
    });
    await sent;
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET"]);
    expect(log[0]?.body).toEqual({ client_message_id: id(1), content: "第一轮", response_mode: "sync" });
    expect(log[0]?.identity).toMatchObject({
      idempotencyKey: `director.message.create:${id(101)}`,
      traceId: id(201)
    });
    expect(controller.getSnapshot().turn).toMatchObject({ status: "succeeded", view: { kind: "paired" } });
    expect(snapshots).toContain("optimistic");
    expect(snapshots).toContain("succeeded");
    expect(identities()).toEqual({ message: 1, key: 1 });
    unsubscribe();
  });

  it("非法输入不分配身份；在途重复点击被拒绝", async () => {
    const pending = deferred<unknown>();
    const { controller, identities } = fixture({ send: () => pending.promise });
    expect(() => controller.send("  ")).toThrow();
    expect(identities()).toEqual({ message: 0, key: 0 });
    const sending = controller.send("合法");
    expect(() => controller.send("重复")).toThrow(DirectorTurnControllerError);
    pending.resolve(pair({ client_message_id: id(1), content: "合法", response_mode: "sync" }));
    await sending;
  });

  it.each([
    "auth.csrf_invalid",
    "request.validation_failed",
    "request.body_too_large",
    "request.idempotency_required",
    "request.invalid_idempotency_key",
    "request.idempotency_conflict",
    "project.not_found",
    "local"
  ] as const)("未知 POST 后 replay 的前置拒绝 %s 不结算原操作", async (failure) => {
    vi.useFakeTimers();
    let writes = 0;
    const { controller, log, identities } = fixture({
      send: () => {
        if (++writes === 1) return Promise.reject(new TypeError("首个 POST 响应丢失"));
        return Promise.reject(
          failure === "local" ? new ApiClientContractError("invalid_request", "本地准备失败") : error(failure)
        );
      }
    });
    await controller.send("原操作");
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "processing" }, reconciling: true });
    expect(() => controller.send("不能冒充新操作")).toThrow(DirectorTurnControllerError);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "outcome_unknown" },
      reconciling: false
    });
    const reads = log.filter((entry) => entry.kind === "GET").length;
    await controller.continueReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.filter((entry) => entry.kind === "GET")).toHaveLength(reads + 1);
    expect(identities()).toEqual({ message: 1, key: 1 });
    expect(log.filter((entry) => entry.kind === "POST").every((entry) => entry.body === log[0]?.body)).toBe(
      true
    );
  });

  it("未知 POST 后 replay 返回项目不存在：刷新项目，但不把原 key 判为失败", async () => {
    vi.useFakeTimers();
    let writes = 0;
    const readProject = vi.fn(() => Promise.resolve());
    const { controller } = fixture({
      send: () => Promise.reject(++writes === 1 ? new TypeError("响应丢失") : error("project.not_found")),
      readProject
    });
    await controller.send("原操作");
    await vi.advanceTimersByTimeAsync(0);
    expect(readProject).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "processing" }, reconciling: true });
    expect(() => controller.send("不能冒充新操作")).toThrow(DirectorTurnControllerError);
  });

  it("首次 POST 在幂等区前被拒绝时仍可确认该次发送失败", async () => {
    const { controller } = fixture({ send: () => Promise.reject(error("auth.csrf_invalid")) });
    await controller.send("首次拒绝");
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "failed_final",
      settlement: { reason: "auth.csrf_invalid" }
    });
  });

  it.each(["retryable", "partial"] as const)("%s 后本地或前置拒绝仍不能结算旧 key", async (first) => {
    vi.useFakeTimers();
    let writes = 0;
    const { controller } = fixture({
      send: (body) => {
        if (++writes > 1) return Promise.reject(error("auth.csrf_invalid"));
        return first === "retryable"
          ? Promise.reject(error("director.turn_in_progress"))
          : Promise.resolve({ mode: "sync", user_message: pair(body).user_message, task_id: id(10) });
      }
    });
    await controller.send("原意图");
    if (first === "retryable") await controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "processing" }, reconciling: true });
  });

  it("unknown 窗口按约定时点 GET-first，30 秒停止，继续仍复用身份", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let attempts = 0;
    const { controller, log, identities } = fixture({
      send: () => {
        attempts++;
        return Promise.reject(
          attempts === 1 ? new TypeError("断网") : error("request.idempotency_in_progress")
        );
      }
    });
    await controller.send("对账");
    await vi.advanceTimersByTimeAsync(0);
    const readTimes = [0, 5_000, 11_000, 19_000, 29_000];
    for (let i = 1; i < readTimes.length; i++) {
      await vi.advanceTimersByTimeAsync((readTimes[i] ?? 0) - (readTimes[i - 1] ?? 0));
    }
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual(readTimes);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", ...readTimes.flatMap(() => ["GET", "POST"])]);
    const posts = log.filter((entry) => entry.kind === "POST");
    expect(posts.every((entry) => entry.body === posts[0]?.body)).toBe(true);
    expect(
      posts.every(
        (entry) =>
          entry.identity?.idempotencyKey === posts[0]?.identity?.idempotencyKey &&
          entry.identity?.traceId === posts[0]?.identity?.traceId
      )
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getSnapshot()).toMatchObject({
      reconciling: false,
      turn: { status: "outcome_unknown" }
    });
    expect(vi.getTimerCount()).toBe(0);
    await controller.continueReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.at(-2)?.kind).toBe("GET");
    expect(log.at(-1)?.identity?.idempotencyKey).toBe(posts[0]?.identity?.idempotencyKey);
    expect(identities()).toEqual({ message: 1, key: 1 });
  });

  it("前一轮跨过多个读取时点时不并发、不补发，完成后等下一个时点", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pending = deferred<DirectorHistorySnapshot>();
    let reads = 0;
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress")),
      readHistory: () => (++reads === 1 ? pending.promise : Promise.resolve(empty))
    });
    await controller.send("慢读取");
    await vi.advanceTimersByTimeAsync(19_500);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([0]);
    pending.resolve(empty);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_499);
    expect(log.filter((entry) => entry.kind === "GET")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([0, 29_000]);
  });

  it("系统时钟回拨不改变窗口中的相对读取时点", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    await controller.send("系统时间调整");
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(0);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([
      100_000, 5_000, 11_000
    ]);
  });

  it("历史在第 16 秒出现完整消息对时，于第 19 秒确认并停止对账", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const request = { client_message_id: id(1), content: "稍后落库", response_mode: "sync" as const };
    const confirmed = pair(request);
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress")),
      readHistory: () =>
        Promise.resolve(
          Date.now() >= 16_000
            ? { messages: [confirmed.user_message, confirmed.assistant_message], hasNextPage: false }
            : empty
        )
    });
    await controller.send(request.content);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([
      0, 5_000, 11_000, 19_000
    ]);
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "succeeded" }, reconciling: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("截止前的迟到定时器只执行一轮，再等待下一个未来读取时点", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    await controller.send("定时器延迟");
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(8_000);
    await vi.advanceTimersToNextTimerAsync();
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([0, 13_000]);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(log.filter((entry) => entry.kind === "GET")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([
      0, 13_000, 19_000
    ]);
  });

  it("定时器恢复执行时已到截止时间，不得再发 GET 或 replay", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    await controller.send("延迟计时器");
    await vi.advanceTimersByTimeAsync(0);
    const before = log.length;
    // 模拟事件循环被挂起：墙钟已超过截止，但尚未执行排队的定时器。
    vi.setSystemTime(30_000);
    await vi.advanceTimersToNextTimerAsync();
    expect(log).toHaveLength(before);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "outcome_unknown" },
      reconciling: false
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["empty", "pair"] as const)(
    "截止后先收到 %s 历史结果时不应用它，也不继续 replay",
    async (result) => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const pending = deferred<DirectorHistorySnapshot>();
      const request = { client_message_id: id(1), content: "迟到历史", response_mode: "sync" as const };
      const confirmed = pair(request);
      const { controller, log } = fixture({
        send: () => Promise.reject(error("request.idempotency_in_progress")),
        readHistory: async (context) => {
          const history = await pending.promise;
          context.observe?.(history);
          return history;
        }
      });
      await controller.send(request.content);
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(30_000);
      pending.resolve(
        result === "pair"
          ? { messages: [confirmed.user_message, confirmed.assistant_message], hasNextPage: false }
          : empty
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(log.filter((entry) => entry.kind === "POST")).toHaveLength(1);
      expect(controller.getSnapshot()).toMatchObject({
        turn: { status: "outcome_unknown", history: { messages: [] } },
        reconciling: false
      });
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("截止后收到 replay 的成功响应时不确认消息对", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pending = deferred<unknown>();
    let writes = 0;
    const { controller, log } = fixture({
      send: () =>
        ++writes === 1 ? Promise.reject(error("request.idempotency_in_progress")) : pending.promise
    });
    await controller.send("迟到回复");
    await vi.advanceTimersByTimeAsync(0);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET", "POST"]);
    vi.setSystemTime(30_000);
    pending.resolve(pair({ client_message_id: id(1), content: "迟到回复", response_mode: "sync" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "outcome_unknown" },
      reconciling: false
    });
    expect(log).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("成功响应发布后达到截止时间，保留确认消息并报告未完成的历史刷新", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let writes = 0;
    const { controller, log } = fixture({
      send: (body) =>
        ++writes === 1
          ? Promise.reject(error("request.idempotency_in_progress"))
          : Promise.resolve(pair(body))
    });
    controller.subscribe(() => {
      if (controller.getSnapshot().turn?.status === "succeeded") vi.setSystemTime(30_000);
    });
    await controller.send("已确认");
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "succeeded", view: { kind: "paired" } },
      reconciling: false
    });
    expect(controller.getSnapshot().historyError).toBeInstanceOf(DirectorTurnControllerError);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET", "POST"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时通知中同步继续对账时，新窗口不能被旧通知清空", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { controller, log, identities } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    let resumed = false;
    controller.subscribe(() => {
      const state = controller.getSnapshot();
      if (!resumed && state.turn?.status === "outcome_unknown" && !state.busy) {
        resumed = true;
        void controller.continueReconciliation();
      }
    });
    await controller.send("交接");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resumed).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "processing" },
      reconciling: true,
      busy: true
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(log.filter((entry) => entry.kind === "GET").map((entry) => entry.time)).toEqual([
      0, 5_000, 11_000, 19_000, 29_000, 30_000
    ]);
    expect(identities()).toEqual({ message: 1, key: 1 });
  });

  it("GET 只确认消息对，显式开启下一轮不遗留上一轮 timer", async () => {
    vi.useFakeTimers();
    const original = { client_message_id: id(1), content: "第一轮", response_mode: "sync" as const };
    const confirmed = pair(original);
    let writes = 0;
    let reads = 0;
    const { controller, identities } = fixture({
      send: (body) => (++writes === 1 ? Promise.reject(new TypeError("中断")) : Promise.resolve(pair(body))),
      readHistory: () =>
        Promise.resolve(
          ++reads === 1
            ? { messages: [confirmed.user_message, confirmed.assistant_message], hasNextPage: false }
            : empty
        )
    });
    let next: Promise<void> | undefined;
    controller.subscribe(() => {
      const state = controller.getSnapshot();
      if (!next && state.turn?.status === "succeeded" && !state.busy) {
        expect(state.turn.settlement).toBeNull();
        expect(() => controller.send("第二轮")).toThrow(DirectorTurnControllerError);
        next = controller.startNewTurn("第二轮");
      }
    });
    await controller.send(original.content);
    await vi.advanceTimersByTimeAsync(0);
    await next;
    expect(identities()).toEqual({ message: 2, key: 2 });
    expect(controller.getSnapshot().turn?.status).toBe("succeeded");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["get", "post"] as const)("30 秒截止会结束不响应 abort 的 %s 并忽略迟到结果", async (stuck) => {
    vi.useFakeTimers();
    const delayed = deferred<unknown>();
    let count = 0;
    let signal: AbortSignal | undefined;
    const { controller } = fixture({
      send: async (_body, identity) => {
        count++;
        if (count === 1) throw new TypeError("断网");
        signal = identity.signal;
        return delayed.promise;
      },
      readHistory: async (context) => {
        if (stuck === "get") {
          signal = context.signal;
          return delayed.promise as Promise<DirectorHistorySnapshot>;
        }
        return empty;
      }
    });
    await controller.send("等待");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      reconciling: false,
      turn: { status: "outcome_unknown" }
    });
    expect(vi.getTimerCount()).toBe(0);
    const before = controller.getSnapshot();
    delayed.resolve(
      stuck === "get" ? empty : pair({ client_message_id: id(1), content: "等待", response_mode: "sync" })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toBe(before);
  });

  it("显式断开只 abort HTTP，立即 GET 对账，不接受迟到 POST", async () => {
    vi.useFakeTimers();
    const delayed = deferred<unknown>();
    const replay = deferred<unknown>();
    let signal: AbortSignal | undefined;
    let calls = 0;
    const { controller, log } = fixture({
      send: async (_body, identity) => {
        if (++calls === 1) {
          signal = identity.signal;
          return delayed.promise;
        }
        return replay.promise;
      }
    });
    const sending = controller.send("断开");
    await vi.advanceTimersByTimeAsync(0);
    controller.detach();
    await sending;
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    expect(log.map((entry) => entry.kind).slice(0, 2)).toEqual(["POST", "GET"]);
    delayed.resolve(pair({ client_message_id: id(1), content: "断开", response_mode: "sync" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().turn?.status).not.toBe("succeeded");
  });

  it("同栈断开尚未启动的 POST，仍立即对账且不把迟到动作当成功", async () => {
    vi.useFakeTimers();
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    const sending = controller.send("断开");
    controller.detach();
    await sending;
    await vi.advanceTimersByTimeAsync(0);
    expect(log[0]?.kind).toBe("GET");
    expect(controller.getSnapshot().turn?.status).toBe("processing");
  });

  it("turn_in_progress 不自动重放，未落库行撤下，用户显式重试 GET-first 且复用身份", async () => {
    let calls = 0;
    const { controller, log, identities } = fixture({
      send: (body) => {
        if (++calls === 1) return Promise.reject(error("director.turn_in_progress"));
        return Promise.resolve(pair(body));
      }
    });
    await controller.send("排队");
    expect(controller.getSnapshot().turn).toMatchObject({ status: "retryable", view: { kind: "absent" } });
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET"]);
    await controller.retry();
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET", "GET", "POST", "GET"]);
    expect(log[0]?.identity?.idempotencyKey).toBe(log[3]?.identity?.idempotencyKey);
    expect(controller.getSnapshot().turn?.status).toBe("succeeded");
    expect(identities()).toEqual({ message: 1, key: 1 });
  });

  it("Gateway 错误保留已落库 user 与原 key，不能猜成 final", async () => {
    const request = { client_message_id: id(1), content: "已落库", response_mode: "sync" as const };
    const { controller, identities } = fixture({
      send: () => Promise.reject(error("llm.gateway_circuit_tripped")),
      readHistory: () => Promise.resolve({ messages: [pair(request).user_message], hasNextPage: false })
    });
    await controller.send(request.content);
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "retryable",
      view: { kind: "pending_reply" }
    });
    expect(() => controller.send("另一条")).toThrow(DirectorTurnControllerError);
    expect(identities()).toEqual({ message: 1, key: 1 });
  });

  it("Gateway 可能已终态时允许显式开始新 turn，并保留旧请求证据", async () => {
    const { controller, identities } = fixture({
      send: () => Promise.reject(error("llm.gateway_circuit_tripped"))
    });
    await controller.send("第一条");
    await controller.retry();
    expect(controller.getSnapshot().turn?.status).toBe("retryable");
    await controller.startNewTurn("第二条");
    expect(identities()).toEqual({ message: 2, key: 2 });
    expect(controller.getSnapshot().retainedTurns[0]?.turn.status).toBe("retryable");
  });

  it("成功后的历史读取连续失败时，新 turn 不会抹掉已确认的上一对消息", async () => {
    const { controller } = fixture({ readHistory: () => Promise.reject(new TypeError("对话记录加载失败")) });
    await controller.send("第一条");
    const first = controller.getSnapshot().turn;
    expect(first?.view.kind).toBe("paired");
    await controller.send("第二条");
    expect(controller.getSnapshot().retainedTurns).toEqual(
      expect.arrayContaining([expect.objectContaining({ turn: first })])
    );
    expect(controller.getSnapshot().historyError).toBeInstanceOf(TypeError);
  });

  it("恢复读取只有真正包含已确认消息后才解除错误并释放旧回合证据", async () => {
    const original = { client_message_id: id(1), content: "第一条", response_mode: "sync" as const };
    const confirmed = pair(original);
    let reads = 0;
    let writes = 0;
    const { controller } = fixture({
      send: (body) =>
        ++writes === 1 ? Promise.resolve(pair(body)) : Promise.reject(error("content_safety.blocked")),
      readHistory: () => {
        if (++reads <= 2) return Promise.reject(new TypeError("历史不可读"));
        return Promise.resolve(
          reads === 3
            ? empty
            : { messages: [confirmed.user_message, confirmed.assistant_message], hasNextPage: false }
        );
      }
    });
    await controller.send(original.content);
    await controller.send("第二条");
    await controller.refreshResources();
    expect(controller.getSnapshot().historyError).toBeInstanceOf(TypeError);
    expect(controller.getSnapshot().retainedTurns).toHaveLength(1);
    await controller.refreshResources();
    expect(controller.getSnapshot().historyError).toBeNull();
    expect(controller.getSnapshot().retainedTurns).toHaveLength(0);
  });

  it("显式新 turn 不能绕过在途操作，unknown 截止后才分配新身份", async () => {
    vi.useFakeTimers();
    const { controller, identities } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    await controller.send("原消息");
    expect(() => controller.startNewTurn("过早")).toThrow(DirectorTurnControllerError);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
    expect(() => controller.startNewTurn("  ")).toThrow();
    expect(identities()).toEqual({ message: 1, key: 1 });
    await controller.startNewTurn("新的消息");
    expect(identities()).toEqual({ message: 2, key: 2 });
    expect(controller.getSnapshot().retainedTurns[0]).toMatchObject({
      turn: { status: "outcome_unknown", intent: { body: { content: "原消息" } } }
    });
  });

  it("新 turn 的历史读取也会将权威证据合并到保留的未知 turn", async () => {
    vi.useFakeTimers();
    const oldPair = pair({ client_message_id: id(1), content: "旧消息", response_mode: "sync" });
    let next = false;
    const { controller } = fixture({
      send: () => Promise.reject(error(next ? "content_safety.blocked" : "request.idempotency_in_progress")),
      readHistory: () =>
        Promise.resolve(
          next ? { messages: [oldPair.user_message, oldPair.assistant_message], hasNextPage: false } : empty
        )
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
    next = true;
    await controller.startNewTurn("新消息");
    expect(controller.getSnapshot().retainedTurns[0]?.turn).toMatchObject({
      intent: { body: { client_message_id: id(1) } },
      view: { kind: "paired", user: oldPair.user_message, reply: oldPair.assistant_message },
      settlement: null
    });
  });

  it("一次历史读取分别更新多个保留身份，且不推断任何旧 key 的结局", async () => {
    vi.useFakeTimers();
    const first = pair({ client_message_id: id(1), content: "第一条", response_mode: "sync" });
    const second = pair({ client_message_id: id(2), content: "第二条", response_mode: "sync" });
    const secondUser = { ...second.user_message, sequence: 3, task_id: id(20) };
    const secondReply = { ...second.assistant_message, id: id(21), sequence: 4, task_id: id(20) };
    let completed = false;
    const { controller } = fixture({
      send: () =>
        Promise.reject(error(completed ? "content_safety.blocked" : "request.idempotency_in_progress")),
      readHistory: () =>
        Promise.resolve(
          completed
            ? {
                messages: [first.user_message, first.assistant_message, secondUser, secondReply],
                hasNextPage: false
              }
            : empty
        )
    });
    await controller.send("第一条");
    await vi.advanceTimersByTimeAsync(30_000);
    await controller.startNewTurn("第二条");
    await vi.advanceTimersByTimeAsync(30_000);
    completed = true;
    await controller.startNewTurn("第三条");
    expect(controller.getSnapshot().retainedTurns.map(({ turn }) => turn)).toMatchObject([
      { intent: { body: { client_message_id: id(1) } }, view: { kind: "paired" }, settlement: null },
      { intent: { body: { client_message_id: id(2) } }, view: { kind: "paired" }, settlement: null }
    ]);
  });

  it("旧身份的权威消息正文不符时冻结该身份，不能污染当前 key 的失败结局", async () => {
    vi.useFakeTimers();
    const conflicting = pair({ client_message_id: id(1), content: "不同正文", response_mode: "sync" });
    let next = false;
    const { controller } = fixture({
      send: () =>
        Promise.reject(error(next ? "director.message_id_conflict" : "request.idempotency_in_progress")),
      readHistory: () =>
        Promise.resolve(
          next
            ? { messages: [conflicting.user_message, conflicting.assistant_message], hasNextPage: false }
            : empty
        )
    });
    await controller.send("旧正文");
    await vi.advanceTimersByTimeAsync(30_000);
    next = true;
    await controller.startNewTurn("新正文");
    expect(controller.getSnapshot().retainedTurns[0]?.turn).toMatchObject({
      status: "conflict",
      conflict: { reason: "intent_mismatch" },
      settlement: null
    });
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "failed_final",
      settlement: { reason: "director.message_id_conflict" }
    });
  });

  it("显式继续时可以重新使用保留 turn 的原身份", async () => {
    vi.useFakeTimers();
    let next = false;
    const { controller, log } = fixture({
      send: () => Promise.reject(error(next ? "content_safety.blocked" : "request.idempotency_in_progress"))
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    const oldIntent = controller.getSnapshot().turn?.intent;
    if (!oldIntent) throw new Error("旧 turn 身份缺失");
    next = true;
    await controller.startNewTurn("新消息");
    const count = log.length;
    next = false;
    await controller.continueReconciliation(oldIntent.key);
    await vi.advanceTimersByTimeAsync(0);
    const replay = log.slice(count).find((entry) => entry.kind === "POST");
    expect(replay?.body).toEqual(oldIntent.body);
    expect(replay?.identity?.idempotencyKey).toBe(oldIntent.key);
  });

  it("旧消息对已出现但 key 尚未结算时，显式选择仍以原 key 确认服务端结局", async () => {
    vi.useFakeTimers();
    const oldPair = pair({ client_message_id: id(1), content: "旧消息", response_mode: "sync" });
    let phase = 0;
    const { controller, log, identities } = fixture({
      send: () =>
        Promise.reject(
          error(phase === 0 ? "request.idempotency_in_progress" : "director.message_id_conflict")
        ),
      readHistory: () =>
        Promise.resolve(
          phase === 0
            ? empty
            : { messages: [oldPair.user_message, oldPair.assistant_message], hasNextPage: false }
        )
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    const original = log[0];
    const oldIntent = controller.getSnapshot().turn?.intent;
    if (!oldIntent) throw new Error("旧 turn 身份缺失");
    phase = 1;
    await controller.startNewTurn("新消息");
    expect(controller.getSnapshot().retainedTurns[0]?.turn).toMatchObject({
      status: "succeeded",
      view: { kind: "paired" },
      settlement: null
    });
    const newIntent = controller.getSnapshot().turn?.intent;
    const before = log.length;
    phase = 2;
    await controller.continueReconciliation(oldIntent.key);
    await vi.advanceTimersByTimeAsync(0);
    const operation = log.slice(before);
    expect(operation.slice(0, 2).map((entry) => entry.kind)).toEqual(["GET", "POST"]);
    expect(operation[1]).toMatchObject({
      body: oldIntent.body,
      identity: { idempotencyKey: oldIntent.key, traceId: original?.identity?.traceId }
    });
    expect(controller.getSnapshot().turn).toMatchObject({
      intent: oldIntent,
      status: "failed_final",
      settlement: { type: "failed_final", reason: "director.message_id_conflict" },
      view: { kind: "paired" }
    });
    expect(controller.getSnapshot().retainedTurns.map(({ turn }) => turn.intent)).toContain(newIntent);
    expect(identities()).toEqual({ message: 2, key: 2 });
  });

  it("选择旧 key 时拒绝打断在途的新 turn，随后仍可继续旧身份", async () => {
    vi.useFakeTimers();
    const pending = deferred<unknown>();
    let second = false;
    const { controller, log } = fixture({
      send: () => (second ? pending.promise : Promise.reject(error("request.idempotency_in_progress")))
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("旧 turn 身份缺失");
    second = true;
    const sending = controller.startNewTurn("新消息");
    await vi.advanceTimersByTimeAsync(0);
    const before = log.length;
    expect(() => controller.continueReconciliation(oldKey)).toThrow(DirectorTurnControllerError);
    expect(log).toHaveLength(before);
    pending.resolve(pair({ client_message_id: id(2), content: "新消息", response_mode: "sync" }));
    await sending;
    second = false;
    await controller.continueReconciliation(oldKey);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.slice(before).some((entry) => entry.identity?.idempotencyKey === oldKey)).toBe(true);
  });

  it("已配对旧 key 的重放遭前置拒绝时仍未结算，可继续原身份", async () => {
    vi.useFakeTimers();
    const oldPair = pair({ client_message_id: id(1), content: "旧消息", response_mode: "sync" });
    let phase = 0;
    const { controller, log, identities } = fixture({
      send: () =>
        Promise.reject(
          error(
            phase === 0
              ? "request.idempotency_in_progress"
              : phase === 1
                ? "director.message_id_conflict"
                : "auth.csrf_invalid"
          )
        ),
      readHistory: () =>
        Promise.resolve(
          phase === 0
            ? empty
            : { messages: [oldPair.user_message, oldPair.assistant_message], hasNextPage: false }
        )
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("旧 turn 身份缺失");
    phase = 1;
    await controller.startNewTurn("新消息");
    phase = 2;
    await controller.continueReconciliation(oldKey);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot()).toMatchObject({
      turn: { status: "succeeded", settlement: null, view: { kind: "paired" } },
      reconciling: false
    });
    const before = log.length;
    await controller.continueReconciliation(oldKey);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.slice(before).map((entry) => entry.kind)).toEqual(["GET", "POST"]);
    expect(log[before + 1]?.identity?.idempotencyKey).toBe(oldKey);
    expect(identities()).toEqual({ message: 2, key: 2 });
  });

  it("选择旧 key 的同步通知重入不会重复对账或创建新身份", async () => {
    vi.useFakeTimers();
    let next = false;
    const { controller, log, identities } = fixture({
      send: () =>
        Promise.reject(error(next ? "director.message_id_conflict" : "request.idempotency_in_progress"))
    });
    await controller.send("旧消息");
    await vi.advanceTimersByTimeAsync(30_000);
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("旧 turn 身份缺失");
    next = true;
    await controller.startNewTurn("新消息");
    let reentered = false;
    const unsubscribe = controller.subscribe(() => {
      if (reentered || controller.getSnapshot().turn?.intent.key !== oldKey) return;
      reentered = true;
      void controller.continueReconciliation(oldKey);
      expect(() => controller.startNewTurn("重入发送")).toThrow(DirectorTurnControllerError);
    });
    const before = log.length;
    next = false;
    await controller.continueReconciliation(oldKey);
    await vi.advanceTimersByTimeAsync(0);
    expect(reentered).toBe(true);
    expect(log.slice(before).map((entry) => entry.kind)).toEqual(["GET", "POST"]);
    expect(identities()).toEqual({ message: 2, key: 2 });
    unsubscribe();
  });

  it("多个保留 key 可逐个选择，窗口在途时不切换也不丢失其他身份", async () => {
    vi.useFakeTimers();
    let final = false;
    const { controller, log, identities } = fixture({
      send: () =>
        Promise.reject(error(final ? "director.message_id_conflict" : "request.idempotency_in_progress"))
    });
    await controller.send("第一条");
    await vi.advanceTimersByTimeAsync(30_000);
    const first = controller.getSnapshot().turn?.intent.key;
    await controller.startNewTurn("第二条");
    await vi.advanceTimersByTimeAsync(30_000);
    const second = controller.getSnapshot().turn?.intent.key;
    if (!first || !second) throw new Error("旧 turn 身份缺失");
    final = true;
    await controller.startNewTurn("第三条");
    const third = controller.getSnapshot().turn?.intent.key;
    final = false;
    const before = log.length;
    const windowStart = Date.now();
    await controller.continueReconciliation(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(log[before + 1]?.identity?.idempotencyKey).toBe(second);
    expect(() => controller.continueReconciliation(first)).toThrow(DirectorTurnControllerError);
    expect(controller.getSnapshot().retainedTurns.map(({ turn }) => turn.intent.key)).toEqual(
      expect.arrayContaining([first, third])
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      log
        .slice(before)
        .filter((entry) => entry.kind === "GET")
        .map((entry) => entry.time - windowStart)
    ).toEqual([0, 5_000, 11_000, 19_000, 29_000]);
    const after = log.length;
    await controller.continueReconciliation(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(log[after + 1]?.identity?.idempotencyKey).toBe(first);
    expect(controller.getSnapshot().retainedTurns.map(({ turn }) => turn.intent.key)).toEqual(
      expect.arrayContaining([second, third])
    );
    expect(identities()).toEqual({ message: 3, key: 3 });
  });

  it("可重试的旧 turn 也能被选择，先读历史再只重放原 key", async () => {
    let next = false;
    const { controller, log } = fixture({
      send: () => Promise.reject(error(next ? "director.message_id_conflict" : "llm.gateway_circuit_tripped"))
    });
    await controller.send("旧消息");
    const oldIntent = controller.getSnapshot().turn?.intent;
    if (!oldIntent) throw new Error("旧 turn 身份缺失");
    next = true;
    await controller.startNewTurn("新消息");
    const before = log.length;
    next = false;
    await controller.continueReconciliation(oldIntent.key);
    expect(log.slice(before, before + 2).map((entry) => entry.kind)).toEqual(["GET", "POST"]);
    expect(log[before + 1]).toMatchObject({
      body: oldIntent.body,
      identity: { idempotencyKey: oldIntent.key }
    });
    expect(controller.getSnapshot().turn?.status).toBe("retryable");
  });

  it("选择可重试旧 turn 的通知内重入 retry 和刷新，不会抢占命令或遗留锁", async () => {
    let next = false;
    const { controller, log } = fixture({
      send: () => Promise.reject(error(next ? "director.message_id_conflict" : "llm.gateway_circuit_tripped"))
    });
    await controller.send("旧消息");
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("旧 turn 身份缺失");
    next = true;
    await controller.startNewTurn("新消息");
    let reentered = false;
    let retry: Promise<void> | undefined;
    let refresh: Promise<void> | undefined;
    const unsubscribe = controller.subscribe(() => {
      if (reentered || controller.getSnapshot().turn?.intent.key !== oldKey) return;
      reentered = true;
      retry = controller.retry();
      refresh = controller.refreshResources();
    });
    next = false;
    const before = log.length;
    await controller.continueReconciliation(oldKey);
    await Promise.all([retry, refresh]);
    expect(reentered).toBe(true);
    expect(log.slice(before).map((entry) => entry.kind)).toEqual(["GET", "POST", "GET"]);
    unsubscribe();
    next = true;
    await expect(controller.startNewTurn("第三条")).resolves.toBeUndefined();
  });

  it("选择旧 turn 的订阅通知抛错后，仍可用同一身份继续", async () => {
    let next = false;
    const { controller, log } = fixture({
      send: () => Promise.reject(error(next ? "director.message_id_conflict" : "llm.gateway_circuit_tripped"))
    });
    await controller.send("旧消息");
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("旧 turn 身份缺失");
    next = true;
    await controller.startNewTurn("新消息");
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().turn?.intent.key === oldKey) throw new Error("订阅失败");
    });
    expect(() => controller.continueReconciliation(oldKey)).toThrow("订阅失败");
    unsubscribe();
    next = false;
    const before = log.length;
    await controller.continueReconciliation(oldKey);
    expect(log.slice(before, before + 2).map((entry) => entry.kind)).toEqual(["GET", "POST"]);
    expect(log[before + 1]?.identity?.idempotencyKey).toBe(oldKey);
  });

  it("历史监听随 owner 释放，迟到通知不能改变已释放的快照", async () => {
    vi.useFakeTimers();
    type Listener = Parameters<NonNullable<DirectorTurnPorts["subscribeHistory"]>>[0];
    let listener: Listener | undefined;
    const unsubscribe = vi.fn();
    const { controller } = fixture({
      subscribeHistory: (receive) => {
        listener = receive;
        return unsubscribe;
      },
      send: () => Promise.reject(error("request.idempotency_in_progress"))
    });
    await controller.send("旧消息");
    const late = listener;
    await controller.dispose();
    const snapshot = controller.getSnapshot();
    const rows = pair({ client_message_id: id(1), content: "旧消息", response_mode: "sync" });
    late?.({ messages: [rows.user_message, rows.assistant_message], hasNextPage: false });
    expect(controller.getSnapshot()).toBe(snapshot);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("历史和项目的刷新错误跨回合保留，显式刷新成功后才分别清除", async () => {
    let available = false;
    let sends = 0;
    const { controller } = fixture({
      send: () =>
        Promise.reject(error(++sends === 1 ? "director.turn_superseded" : "content_safety.blocked")),
      readHistory: () => (available ? Promise.resolve(empty) : Promise.reject(new TypeError("历史故障"))),
      readProject: () => (available ? Promise.resolve() : Promise.reject(new TypeError("项目故障")))
    });
    await controller.send("第一条");
    expect(controller.getSnapshot().historyError).toBeInstanceOf(TypeError);
    expect(controller.getSnapshot().projectRefreshError).toBeInstanceOf(TypeError);
    await controller.send("第二条");
    expect(controller.getSnapshot().historyError).toBeInstanceOf(TypeError);
    expect(controller.getSnapshot().projectRefreshError).toBeInstanceOf(TypeError);
    available = true;
    await controller.refreshResources();
    expect(controller.getSnapshot()).toMatchObject({ historyError: null, projectRefreshError: null });
  });

  it("processing 的 GET 只看到 user 时保持同一落库行，窗口耗尽不补造 reply", async () => {
    vi.useFakeTimers();
    const request = { client_message_id: id(1), content: "等待回复", response_mode: "sync" as const };
    const authoritative = pair(request).user_message;
    const { controller, identities } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress")),
      readHistory: () => Promise.resolve({ messages: [authoritative], hasNextPage: false })
    });
    await controller.send(request.content);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "outcome_unknown",
      view: { kind: "pending_reply", user: authoritative, reply: null }
    });
    expect(controller.getSnapshot().turn?.history.messages).toEqual([authoritative]);
    expect(identities()).toEqual({ message: 1, key: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["失败", "仍有更早页"] as const)("重试错误后的 GET %s 时不能断言 user 未落库", async (mode) => {
    const { controller } = fixture({
      send: () => Promise.reject(error("director.turn_in_progress")),
      readHistory: () =>
        mode === "失败"
          ? Promise.reject(new TypeError("历史不可读"))
          : Promise.resolve({ messages: [], hasNextPage: true })
    });
    await controller.send("保留意图");
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "retryable",
      view: { kind: "optimistic" }
    });
  });

  it("已成功但历史刷新未结束时拒绝覆盖当前 turn，读取结束后才允许下一次点击", async () => {
    const pending = deferred<DirectorHistorySnapshot>();
    const { controller, identities } = fixture({ readHistory: () => pending.promise });
    const sending = controller.send("第一轮");
    await vi.waitFor(() => {
      expect(controller.getSnapshot()).toMatchObject({ turn: { status: "succeeded" }, busy: true });
    });
    expect(() => controller.send("第二轮")).toThrow(DirectorTurnControllerError);
    expect(identities()).toEqual({ message: 1, key: 1 });
    pending.resolve(empty);
    await sending;
    expect(controller.getSnapshot().busy).toBe(false);
    await controller.send("第二轮");
    expect(identities()).toEqual({ message: 2, key: 2 });
  });

  it.each([
    "director.message_id_conflict",
    "content_safety.blocked",
    "director.turn_superseded",
    "quota.daily_token_limit_reached",
    "quota.project_monthly_cost_limit_reached"
  ] as const)("%s 不能被旧 GET 消息对改判成功", async (code) => {
    const request = { client_message_id: id(1), content: "旧正文", response_mode: "sync" as const };
    const old = pair(request);
    const readProject = vi.fn(() => Promise.resolve());
    const { controller, identities } = fixture({
      send: () => Promise.reject(error(code)),
      readHistory: () =>
        Promise.resolve({
          messages: [old.user_message, old.assistant_message],
          hasNextPage: false
        }),
      readProject
    });
    await controller.send(request.content);
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "failed_final",
      settlement: { reason: code },
      view: { kind: "paired" }
    });
    expect(readProject).toHaveBeenCalledTimes(code === "director.turn_superseded" ? 1 : 0);
    await controller.send("新点击");
    expect(identities()).toEqual({ message: 2, key: 2 });
  });

  it("stream 或半响应保留诊断并用完整 GET 恢复，不接流", async () => {
    const request = { client_message_id: id(1), content: "受损响应", response_mode: "sync" as const };
    const full = pair(request);
    const { controller, log } = fixture({
      send: () => Promise.resolve({ mode: "stream", user_message: full.user_message, task_id: full.task_id }),
      readHistory: () =>
        Promise.resolve({ messages: [full.user_message, full.assistant_message], hasNextPage: false })
    });
    await controller.send(request.content);
    await vi.waitFor(() => {
      expect(controller.getSnapshot().turn?.status).toBe("succeeded");
    });
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET"]);
    expect(controller.getSnapshot().turn?.invalidResponse).not.toBeNull();
  });

  it("GET 失败时不重放 POST；恢复后再以原 key 重试", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const { controller, log } = fixture({
      send: () => Promise.reject(error("request.idempotency_in_progress")),
      readHistory: () => {
        if (++reads === 1) return Promise.reject(new TypeError("GET 失败"));
        return Promise.resolve(empty);
      }
    });
    await controller.send("网络");
    await vi.advanceTimersByTimeAsync(0);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET"]);
    expect(controller.getSnapshot().historyError).toBeInstanceOf(TypeError);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(log.map((entry) => entry.kind)).toEqual(["POST", "GET", "GET", "POST"]);
    expect(controller.getSnapshot().historyError).toBeNull();
  });

  it("session epoch 变化后不发 GET、不建立新身份或重启计时器", async () => {
    vi.useFakeTimers();
    const { controller, log, identities } = fixture({
      send: () => Promise.reject(new AuthEpochChangedError())
    });
    await controller.send("切换会话");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.map((entry) => entry.kind)).toEqual(["POST"]);
    expect(controller.getSnapshot().error).toBeInstanceOf(AuthEpochChangedError);
    expect(controller.getSnapshot()).toMatchObject({
      reconciling: false,
      turn: { status: "outcome_unknown" }
    });
    await controller.send("另一个账号");
    expect(identities()).toEqual({ message: 1, key: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("对账末段收到 superseded 后两项读取并发开始，仍受原窗口截止约束", async () => {
    vi.useFakeTimers();
    const history = deferred<DirectorHistorySnapshot>();
    const project = deferred<undefined>();
    let reads = 0;
    let writes = 0;
    let projectSignal: AbortSignal | undefined;
    const { controller } = fixture({
      send: () => Promise.reject(++writes === 1 ? new TypeError("断网") : error("director.turn_superseded")),
      readHistory: () => (++reads === 1 ? Promise.resolve(empty) : history.promise),
      readProject: (context) => {
        projectSignal = context.signal;
        return project.promise;
      }
    });
    await controller.send("推进阶段");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(2);
    expect(projectSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(projectSignal?.aborted).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "failed_final" }, reconciling: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("dispose 清 timer、listener 和在途请求，即使 transport 迟到也不能更新状态", async () => {
    vi.useFakeTimers();
    const delayed = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const { controller } = fixture({
      send: async (_body, identity) => {
        signal = identity.signal;
        return delayed.promise;
      }
    });
    const listener = vi.fn();
    controller.subscribe(listener);
    const sending = controller.send("离开");
    await vi.advanceTimersByTimeAsync(0);
    const before = controller.getSnapshot();
    const calls = listener.mock.calls.length;
    await controller.dispose();
    await sending;
    expect(signal?.aborted).toBe(true);
    delayed.resolve(pair({ client_message_id: id(1), content: "离开", response_mode: "sync" }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.getSnapshot()).toBe(before);
    expect(listener).toHaveBeenCalledTimes(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("dispose 取消 session 退休订阅，重复释放保持幂等", async () => {
    const listeners = new Set<() => void>();
    const controller = createDirectorTurnController({
      ports: {
        send: (body) => Promise.resolve(pair(body)),
        readHistory: () => Promise.resolve(empty),
        subscribeRetirement: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }
      }
    });
    controllers.push(controller);
    expect(listeners.size).toBe(1);
    await controller.dispose();
    await controller.dispose();
    expect(listeners.size).toBe(0);
  });
});
