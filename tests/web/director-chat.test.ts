// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 页面按权威证据渲染、保留输入并通过原回合身份执行用户操作。
 */

import { ERROR_HTTP_STATUS, UuidSchema, type DirectorMessageCreateRequest } from "@narrative-maestro/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, useSyncExternalStore, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, type OperationIdentity } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { selectDirectorStageReadiness } from "../../apps/web/src/features/director/chat-model.ts";
import { DirectorChatView } from "../../apps/web/src/features/director/director-chat.tsx";
import { DirectorHistory } from "../../apps/web/src/features/director/history.ts";
import {
  createDirectorTurnController,
  EMPTY_DIRECTOR_TURN_SNAPSHOT,
  type DirectorTurnController,
  type DirectorTurnPorts,
  type DirectorTurnSnapshot
} from "../../apps/web/src/features/director/turn-controller.ts";
import { reduceDirectorTurn } from "../../apps/web/src/features/director/turn-reconciler.ts";
import type { DirectorHistoryQuery } from "../../apps/web/src/features/director/use-director-history.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

function pair(body: Readonly<DirectorMessageCreateRequest>, offset = 0) {
  const user = {
    id: body.client_message_id,
    client_message_id: body.client_message_id,
    role: "user" as const,
    content: body.content,
    sequence: 1 + offset,
    task_id: id(100 + offset),
    reply_to_message_id: null,
    created_at: "2026-12-01T00:00:00Z"
  };
  const reply = {
    id: id(200 + offset),
    client_message_id: null,
    role: "director" as const,
    content: `回复 ${body.content}`,
    sequence: 2 + offset,
    task_id: user.task_id,
    reply_to_message_id: user.id,
    created_at: "2026-12-01T00:00:01Z"
  };
  return { mode: "sync" as const, user_message: user, assistant_message: reply, task_id: user.task_id };
}

function history(
  items: readonly ReturnType<typeof pair>["user_message" | "assistant_message"][] = []
): DirectorHistory {
  return new DirectorHistory({ pages: [{ items, cursor: null, next_cursor: null }], pageParams: [null] });
}

function query(projection = history(), changes: Partial<DirectorHistoryQuery> = {}): DirectorHistoryQuery {
  return {
    history: projection,
    error: null,
    hasNextPage: false,
    isPending: false,
    isFetching: false,
    isFetchingNextPage: false,
    loadOlder: () => Promise.resolve(),
    refetch: () => Promise.resolve(),
    ...changes
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const controllers: DirectorTurnController[] = [];

function fixture(overrides: Partial<DirectorTurnPorts> = {}) {
  const calls: { body: Readonly<DirectorMessageCreateRequest>; identity: OperationIdentity }[] = [];
  let next = 0;
  const controller = createDirectorTurnController({
    ports: {
      ...(overrides.subscribeHistory ? { subscribeHistory: overrides.subscribeHistory } : {}),
      async send(body, identity) {
        calls.push({ body, identity });
        return overrides.send ? overrides.send(body, identity) : pair(body);
      },
      async readHistory(context) {
        return overrides.readHistory ? overrides.readHistory(context) : { messages: [], hasNextPage: false };
      }
    },
    createMessageId: () => id(++next),
    createKey: () => parseIdempotencyKey(`director.message.create:${id(500 + next)}`),
    createTraceId: () => id(900 + next)
  });
  controllers.push(controller);
  return { controller, calls };
}

function Harness({
  controller,
  projection,
  status = "INSPIRATION"
}: Readonly<{
  controller: DirectorTurnController;
  projection: DirectorHistoryQuery;
  status?: unknown;
}>): ReactElement {
  const snapshot = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getSnapshot(),
    () => EMPTY_DIRECTOR_TURN_SNAPSHOT
  );
  return createElement(DirectorChatView, {
    projectId: id(50),
    projectStatus: status,
    history: projection,
    controller,
    snapshot,
    stageSlot: (ready) =>
      createElement(
        "output",
        { "aria-label": "阶段条件" },
        `${String(ready.hasSuccessfulPair)}/${String(ready.mainTurnPending)}`
      )
  });
}

afterEach(async () => {
  cleanup();
  await Promise.all(controllers.splice(0).map((controller) => controller.dispose()));
  vi.useRealTimers();
});

describe("Director 对话页面", () => {
  it("回合 owner 尚未接手时不把旧历史配对开放为阶段决策", () => {
    const result = pair({ client_message_id: id(20), content: "历史", response_mode: "sync" });
    render(
      createElement(DirectorChatView, {
        projectId: id(50),
        projectStatus: "INSPIRATION",
        history: query(history([result.user_message, result.assistant_message])),
        controller: null,
        snapshot: EMPTY_DIRECTOR_TURN_SNAPSHOT,
        stageSlot: (ready) =>
          createElement(
            "output",
            { "aria-label": "阶段条件" },
            `${String(ready.hasSuccessfulPair)}/${String(ready.mainTurnPending)}`
          )
      })
    );
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");
  });

  it("发送前保留输入，权威确认后清除，并只按权威顺序展示一次消息", async () => {
    const pending = deferred<unknown>();
    const { controller, calls } = fixture({ send: () => pending.promise });
    const view = render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    expect(screen.getByText("故事从这里开始")).toBeInTheDocument();
    await user.type(input, "第一轮");
    await user.click(screen.getByRole("button", { name: /发送消息/u }));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(input).toHaveValue("第一轮");
    expect(screen.getByText("等待确认")).toBeInTheDocument();
    expect(screen.getByText("Director 正在处理本轮消息…")).toBeInTheDocument();
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");

    const body = calls[0]?.body;
    if (!body) throw new Error("缺少发送正文");
    const response = pair(body);
    await act(async () => {
      pending.resolve(response);
      await pending.promise;
    });
    await waitFor(() => expect(input).toHaveValue(""));
    const authoritative = history([response.assistant_message, response.user_message]);
    view.rerender(createElement(Harness, { controller, projection: query(authoritative) }));
    const list = screen.getByRole("list", { name: "按时间顺序排列的对话记录" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((node) => node.textContent)
    ).toEqual([expect.stringContaining("第一轮"), expect.stringContaining("回复 第一轮")]);
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("true/false");
    view.rerender(createElement(Harness, { controller, projection: query(authoritative) }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });

  it("确认旧正文时不会清除用户正在编辑的下一份草稿", async () => {
    const pending = deferred<unknown>();
    const { controller, calls } = fixture({ send: () => pending.promise });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    await user.type(input, "第一轮");
    await user.click(screen.getByRole("button", { name: /发送消息/u }));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await user.clear(input);
    await user.type(input, "下一份草稿");
    const body = calls[0]?.body;
    if (!body) throw new Error("缺少发送正文");
    await act(async () => {
      pending.resolve(pair(body));
      await pending.promise;
    });
    expect(input).toHaveValue("下一份草稿");
  });

  it("旧消息与未结算 key 撞 ID 时不提前清空本次草稿", async () => {
    const pending = deferred<unknown>();
    let publishHistory: Parameters<NonNullable<DirectorTurnPorts["subscribeHistory"]>>[0] | undefined;
    const { controller, calls } = fixture({
      send: () => pending.promise,
      subscribeHistory(listener) {
        publishHistory = listener;
        return () => undefined;
      }
    });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    await user.type(input, "可能冲突的内容");
    await user.click(screen.getByRole("button", { name: /发送消息/u }));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const body = calls[0]?.body;
    if (!body || !publishHistory) throw new Error("缺少发送或历史监听器");
    const previous = pair(body);
    await act(async () => {
      publishHistory?.({ messages: [previous.user_message, previous.assistant_message], hasNextPage: false });
      await Promise.resolve();
    });
    try {
      expect(controller.getSnapshot().turn?.settlement).toBeNull();
      expect(input).toHaveValue("可能冲突的内容");
    } finally {
      await act(async () => {
        pending.reject(
          new ApiError({
            errorCode: "director.message_id_conflict",
            params: {},
            httpStatus: ERROR_HTTP_STATUS["director.message_id_conflict"],
            requestId: UuidSchema.parse(id(990)),
            traceId: UuidSchema.parse(id(991))
          })
        );
        await pending.promise.catch(() => undefined);
      });
    }
    expect(input).toHaveValue("可能冲突的内容");
  });

  it("键盘可聚焦输入与发送按钮，输入框内回车只换行", async () => {
    const pending = deferred<unknown>();
    const { controller, calls } = fixture({ send: () => pending.promise });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("region", { name: "对话记录滚动区" })).toHaveFocus();
    await user.tab();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    expect(input).toHaveFocus();
    await user.keyboard("第一行{Enter}第二行");
    expect(input).toHaveValue("第一行\n第二行");
    expect(calls).toHaveLength(0);
    await user.tab();
    expect(screen.getByRole("button", { name: "清空草稿" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /发送消息/u })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const body = calls[0]?.body;
    if (!body) throw new Error("缺少键盘发送正文");
    await act(async () => {
      pending.resolve(pair(body));
      await pending.promise;
    });
  });

  it("turn_in_progress 留住原输入，显式重试复用原 key 和正文", async () => {
    let writes = 0;
    const { controller, calls } = fixture({
      send(body) {
        if (++writes === 1)
          return Promise.reject(
            new ApiError({
              errorCode: "director.turn_in_progress",
              params: {},
              httpStatus: ERROR_HTTP_STATUS["director.turn_in_progress"],
              requestId: UuidSchema.parse(id(990)),
              traceId: UuidSchema.parse(id(991))
            })
          );
        return Promise.resolve(pair(body));
      }
    });
    const view = render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    await user.type(input, "需要重试");
    await user.click(screen.getByRole("button", { name: /发送消息/u }));
    const retry = await screen.findByRole("button", { name: "按原内容重试" });
    expect(input).toHaveValue("需要重试");
    expect(screen.queryByText("等待确认")).not.toBeInTheDocument();
    expect(screen.getByText(/director.turn_in_progress/u)).toBeInTheDocument();
    expect(screen.getByText(/请求编号/u)).toBeInTheDocument();
    view.rerender(createElement(Harness, { controller, projection: query(), status: "OUTLINE" }));
    expect(screen.getByRole("button", { name: "按原内容重试" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "作为新一轮发送" })).toBeDisabled();
    await user.click(retry);
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(calls[1]?.identity.idempotencyKey).toBe(calls[0]?.identity.idempotencyKey);
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("权威响应冲突时保留草稿并冻结发送与重试", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { controller } = fixture({
      send: (body) => Promise.resolve(pair({ ...body, client_message_id: id(777) }))
    });
    const view = render(
      createElement(Harness, { controller, projection: query(history(), { refetch: refresh }) })
    );
    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "你的想法" });
    await user.type(input, "不应被覆盖");
    await user.click(screen.getByRole("button", { name: /发送消息/u }));
    expect(await screen.findByText(/消息证据发生冲突/u)).toBeInTheDocument();
    expect(input).toHaveValue("不应被覆盖");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    const other = pair({
      client_message_id: id(78),
      content: "其他页面",
      response_mode: "sync"
    }).user_message;
    view.rerender(
      createElement(Harness, { controller, projection: query(history([other]), { refetch: refresh }) })
    );
    expect(screen.queryByRole("button", { name: "作为新一轮发送" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续对账" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");
    await user.click(screen.getByRole("button", { name: "重新读取历史" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().turn?.status).toBe("conflict");
    expect(input).toHaveValue("不应被覆盖");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
  });

  it("未解析目标不靠相邻消息猜配对；未知项目状态保持只读", async () => {
    const first = pair({ client_message_id: id(1), content: "甲", response_mode: "sync" });
    const second = pair({ client_message_id: id(2), content: "乙", response_mode: "sync" }, 2);
    const partial = new DirectorHistory({
      pages: [{ items: [second.assistant_message, first.user_message], cursor: null, next_cursor: "older" }],
      pageParams: [null]
    });
    const { controller } = fixture();
    render(createElement(Harness, { controller, projection: query(partial), status: "FUTURE_STAGE" }));
    expect(screen.getByText("关联的提问尚未加载")).toBeInTheDocument();
    expect(screen.getByText("已送达 · 回复尚未确认")).toBeInTheDocument();
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "你的想法" }), "新内容");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
  });

  it("只有权威 user 而本地没有回合身份时，不会把普通发送当成当前回合已结束", async () => {
    const row = pair({ client_message_id: id(77), content: "先前提问", response_mode: "sync" }).user_message;
    const { controller, calls } = fixture();
    render(createElement(Harness, { controller, projection: query(history([row])) }));
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "你的想法" }), "新一轮");
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    expect(calls).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "作为新一轮发送" }));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
  });

  it("已完成的本地回合不能代表其他页面的新待回复消息", async () => {
    const { controller, calls } = fixture();
    await controller.send("本地已完成");
    const first = calls[0]?.body;
    if (!first) throw new Error("缺少本地回合");
    const complete = pair(first);
    const other = pair({ client_message_id: id(77), content: "另一页面", response_mode: "sync" }, 2);
    render(
      createElement(Harness, {
        controller,
        projection: query(history([complete.user_message, complete.assistant_message, other.user_message]))
      })
    );
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "你的想法" }), "新一轮");
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("true/true");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    expect(screen.getByText(/最新消息仍可能收到回复/u)).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "作为新一轮发送" }));
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
  });

  it("被拒绝的同 ID 发送不能代表历史里同一消息的 key 已结算", async () => {
    const { controller, calls } = fixture({
      send: () =>
        Promise.reject(
          new ApiError({
            errorCode: "director.message_id_conflict",
            params: {},
            httpStatus: ERROR_HTTP_STATUS["director.message_id_conflict"],
            requestId: UuidSchema.parse(id(990)),
            traceId: UuidSchema.parse(id(991))
          })
        )
    });
    await controller.send("旧 ID");
    const first = calls[0]?.body;
    if (!first) throw new Error("缺少被拒绝的回合");
    render(createElement(Harness, { controller, projection: query(history([pair(first).user_message])) }));
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "你的想法" }), "新内容");
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    expect(screen.getByRole("button", { name: "作为新一轮发送" })).toBeEnabled();
  });

  it("页面可停止等待挂起的首次发送并按原身份开始对账", async () => {
    const pendingPost = deferred<unknown>();
    const replayPost = deferred<unknown>();
    const pendingRead = deferred<{ messages: []; hasNextPage: false }>();
    const readHistory = vi.fn(() => pendingRead.promise);
    let writes = 0;
    const { controller, calls } = fixture({
      send: () => (++writes === 1 ? pendingPost.promise : replayPost.promise),
      readHistory
    });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    try {
      await user.type(screen.getByRole("textbox", { name: "你的想法" }), "慢连接");
      await user.click(screen.getByRole("button", { name: /发送消息/u }));
      await waitFor(() => {
        expect(calls).toHaveLength(1);
      });
      await user.click(screen.getByRole("button", { name: "停止等待" }));
      await waitFor(() => {
        expect(readHistory).toHaveBeenCalledOnce();
      });
      expect(calls[0]?.identity.signal?.aborted).toBe(true);
      expect(controller.getSnapshot().reconciling).toBe(true);
      expect(controller.getSnapshot().turn?.settlement).toBeNull();
      expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue("慢连接");
      await act(async () => {
        pendingRead.resolve({ messages: [], hasNextPage: false });
        await pendingRead.promise;
      });
      await waitFor(() => {
        expect(calls).toHaveLength(2);
      });
      expect(calls[1]?.identity.idempotencyKey).toBe(calls[0]?.identity.idempotencyKey);
      expect(calls[1]?.body).toEqual(calls[0]?.body);
      const body = calls[0]?.body;
      if (!body) throw new Error("缺少原发送正文");
      await act(async () => {
        pendingPost.resolve(pair(body));
        await pendingPost.promise;
      });
      expect(controller.getSnapshot().turn?.settlement).toBeNull();
      expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue("慢连接");
      await act(async () => {
        replayPost.resolve(pair(body));
        await replayPost.promise;
      });
      await waitFor(() => {
        expect(controller.getSnapshot().turn?.settlement?.type).toBe("sync_response");
      });
      await waitFor(() => expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue(""));
    } finally {
      await controller.dispose();
      pendingPost.resolve({});
      replayPost.resolve({});
      pendingRead.resolve({ messages: [], hasNextPage: false });
    }
  });

  it("停止等待也能结束显式重试前卡住的历史读取", async () => {
    const pendingRead = deferred<{ messages: []; hasNextPage: false }>();
    let reads = 0;
    let readSignal: AbortSignal | undefined;
    const { controller, calls } = fixture({
      send: () =>
        Promise.reject(
          new ApiError({
            errorCode: "director.turn_in_progress",
            params: {},
            httpStatus: ERROR_HTTP_STATUS["director.turn_in_progress"],
            requestId: UuidSchema.parse(id(990)),
            traceId: UuidSchema.parse(id(991))
          })
        ),
      readHistory: ({ signal }) => {
        if (++reads === 1) return Promise.resolve({ messages: [], hasNextPage: false });
        readSignal = signal;
        return pendingRead.promise;
      }
    });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    try {
      await user.type(screen.getByRole("textbox", { name: "你的想法" }), "稍后重试");
      await user.click(screen.getByRole("button", { name: /发送消息/u }));
      await user.click(await screen.findByRole("button", { name: "按原内容重试" }));
      await waitFor(() => {
        expect(reads).toBe(2);
      });
      await user.click(screen.getByRole("button", { name: "停止等待" }));
      await waitFor(() => {
        expect(readSignal?.aborted).toBe(true);
      });
      await waitFor(() => {
        expect(controller.getSnapshot().turn?.status).toBe("retryable");
      });
      expect(calls).toHaveLength(1);
      expect(screen.getByRole("button", { name: "按原内容重试" })).toBeEnabled();
    } finally {
      await controller.dispose();
      pendingRead.resolve({ messages: [], hasNextPage: false });
    }
  });

  it("同步结果已确认后可停止挂起的历史读取，保留成功证据并释放发送", async () => {
    const pendingRead = deferred<{ messages: []; hasNextPage: false }>();
    let readSignal: AbortSignal | undefined;
    const { controller, calls } = fixture({
      readHistory: ({ signal }) => {
        readSignal = signal;
        return pendingRead.promise;
      }
    });
    render(createElement(Harness, { controller, projection: query() }));
    const user = userEvent.setup();
    try {
      const input = screen.getByRole("textbox", { name: "你的想法" });
      await user.type(input, "已确认");
      await user.click(screen.getByRole("button", { name: /发送消息/u }));
      await waitFor(() => {
        expect(readSignal).toBeDefined();
      });
      expect(controller.getSnapshot().turn).toMatchObject({
        status: "succeeded",
        settlement: { type: "sync_response" },
        view: { kind: "paired" }
      });
      expect(controller.getSnapshot().busy).toBe(true);
      await user.click(screen.getByRole("button", { name: "停止等待" }));
      await waitFor(() => {
        expect(controller.getSnapshot().busy).toBe(false);
      });
      expect(readSignal?.aborted).toBe(true);
      expect(controller.getSnapshot().turn).toMatchObject({
        status: "succeeded",
        settlement: { type: "sync_response" },
        view: { kind: "paired" }
      });
      expect(calls).toHaveLength(1);
      expect(input).toHaveValue("");
      await user.type(input, "下一轮");
      expect(screen.getByRole("button", { name: /发送消息/u })).toBeEnabled();
    } finally {
      await controller.dispose();
      pendingRead.resolve({ messages: [], hasNextPage: false });
    }
  });

  it("对账重放成功后的挂起读取也可停止，窗口和成功结果都能收敛", async () => {
    vi.useFakeTimers();
    const pendingRead = deferred<{ messages: []; hasNextPage: false }>();
    let readSignal: AbortSignal | undefined;
    let reads = 0;
    let writes = 0;
    const { controller, calls } = fixture({
      send: (body) => (++writes === 1 ? Promise.reject(new Error("响应丢失")) : Promise.resolve(pair(body))),
      readHistory: ({ signal }) => {
        if (++reads === 1) return Promise.resolve({ messages: [], hasNextPage: false });
        readSignal = signal;
        return pendingRead.promise;
      }
    });
    render(createElement(Harness, { controller, projection: query() }));
    try {
      await act(async () => {
        await controller.send("对账后成功");
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(controller.getSnapshot()).toMatchObject({
        reconciling: true,
        activeRequest: "get",
        turn: { status: "succeeded", settlement: { type: "sync_response" } }
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "停止等待" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(readSignal?.aborted).toBe(true);
      expect(controller.getSnapshot()).toMatchObject({
        busy: false,
        reconciling: false,
        activeRequest: null,
        turn: { status: "succeeded", settlement: { type: "sync_response" } }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(reads).toBe(2);
      expect(calls).toHaveLength(2);
    } finally {
      await controller.dispose();
      pendingRead.resolve({ messages: [], hasNextPage: false });
    }
  });

  it("加载更早消息走历史命令，读取错误显示安全文案和恢复动作", async () => {
    const older = vi.fn(() => Promise.resolve());
    const refresh = vi.fn(() => Promise.resolve());
    const { controller } = fixture();
    render(
      createElement(Harness, {
        controller,
        projection: query(history(), {
          hasNextPage: true,
          loadOlder: older,
          error: new Error("不应显示的内部信息"),
          refetch: refresh
        })
      })
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "加载更早消息" }));
    await user.click(screen.getByRole("button", { name: "重新读取历史" }));
    expect(older).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.queryByText("不应显示的内部信息")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
  });

  it("阶段选择器对未知回合、乐观消息和未结算的已配对旧身份保持保守", async () => {
    const { controller } = fixture();
    const base = controller.getSnapshot();
    expect(selectDirectorStageReadiness(undefined, base)).toEqual({
      hasSuccessfulPair: false,
      mainTurnPending: false
    });
    const pending = deferred<unknown>();
    const other = fixture({ send: () => pending.promise });
    const task = other.controller.send("想法");
    const optimistic = other.controller.getSnapshot();
    expect(selectDirectorStageReadiness(history(), optimistic)).toEqual({
      hasSuccessfulPair: false,
      mainTurnPending: true
    });
    const turn = optimistic.turn;
    if (!turn) throw new Error("缺少 optimistic 回合");
    const unexpected = {
      ...optimistic,
      busy: false,
      turn: { ...turn, status: "future" }
    } as unknown as DirectorTurnSnapshot;
    expect(selectDirectorStageReadiness(history(), unexpected).mainTurnPending).toBe(true);
    const unknownView = render(
      createElement(DirectorChatView, {
        projectId: id(50),
        projectStatus: "INSPIRATION",
        history: query(),
        controller,
        snapshot: unexpected
      })
    );
    fireEvent.change(screen.getByRole("textbox", { name: "你的想法" }), { target: { value: "不应发送" } });
    expect(screen.getByText("回合状态无法识别，请刷新后重试")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    unknownView.unmount();
    const response = pair(turn.intent.body);
    const complete = history([response.user_message, response.assistant_message]);
    expect(selectDirectorStageReadiness(history([response.user_message]), base)).toEqual({
      hasSuccessfulPair: false,
      mainTurnPending: true
    });
    const later = pair({ client_message_id: id(77), content: "后续", response_mode: "sync" }, 2);
    expect(
      selectDirectorStageReadiness(
        history([response.user_message, later.user_message, later.assistant_message]),
        base
      )
    ).toEqual({ hasSuccessfulPair: true, mainTurnPending: false });
    const failed = reduceDirectorTurn(turn, { type: "failed_final" }).state;
    expect(
      selectDirectorStageReadiness(history([response.user_message]), {
        ...base,
        turn: failed,
        traceId: id(9)
      })
    ).toEqual({ hasSuccessfulPair: false, mainTurnPending: true });
    const observed = reduceDirectorTurn(turn, {
      type: "authoritative_pages_merged",
      messages: complete.messages,
      hasNextPage: false
    }).state;
    const retained = {
      ...base,
      retainedTurns: [{ turn: observed, traceId: id(9), error: null }]
    };
    expect(selectDirectorStageReadiness(complete, retained)).toEqual({
      hasSuccessfulPair: true,
      mainTurnPending: true
    });
    await other.controller.dispose();
    pending.resolve(response);
    await task;
  });

  it("旧回合结果未知后明确开启新回合，仍能从页面按旧 key 继续对账", async () => {
    vi.useFakeTimers();
    const { controller, calls } = fixture({
      send(body) {
        if (body.content === "旧想法") return Promise.reject(new Error("连接中断"));
        return Promise.resolve(pair(body, 2));
      }
    });
    const view = render(createElement(Harness, { controller, projection: query() }));
    await act(async () => {
      await controller.send("旧想法");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
    const original = calls[0];
    if (!original) throw new Error("缺少首次发送");
    const input = screen.getByRole("textbox", { name: "你的想法" });
    fireEvent.change(input, { target: { value: "新想法" } });
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    expect(screen.getByText(/上一轮仍可能完成/u)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "作为新一轮发送" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(controller.getSnapshot().turn?.status).toBe("succeeded");
    expect(controller.getSnapshot().retainedTurns).toHaveLength(1);
    expect(screen.getByLabelText("阶段条件")).toHaveTextContent("false/true");
    view.rerender(createElement(Harness, { controller, projection: query(), status: "OUTLINE" }));
    const oldRetry = screen.getByRole("button", { name: "继续对账" });
    expect(oldRetry).toBeEnabled();
    expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
    await act(async () => {
      fireEvent.click(oldRetry);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls.at(-1)?.body).toEqual(original.body);
    expect(calls.at(-1)?.identity.idempotencyKey).toBe(original.identity.idempotencyKey);
  });

  it("意外 stream 响应不会打开新发送或伪造回复，窗口到期后只提供显式恢复", async () => {
    vi.useFakeTimers();
    const EventSourceSpy = vi.fn();
    vi.stubGlobal("EventSource", EventSourceSpy);
    const { controller } = fixture({
      send: () => Promise.resolve({ mode: "stream", stream_url: "/unexpected" })
    });
    render(createElement(Harness, { controller, projection: query() }));
    try {
      await act(async () => {
        await controller.send("流式反例");
      });
      expect(controller.getSnapshot().reconciling).toBe(true);
      expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
      expect(screen.getByRole("button", { name: "继续对账" })).toBeEnabled();
      expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
      expect(EventSourceSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
