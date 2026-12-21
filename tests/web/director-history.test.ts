// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用分页 GET 与真实 QueryClient 验证历史顺序、跨页配对、失败证据及项目缓存隔离。
 */

import type { DirectorMessageResource } from "@narrative-maestro/shared";
import { onlineManager, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import {
  Activity,
  createElement,
  lazy,
  memo,
  StrictMode,
  Suspense,
  useEffect,
  useLayoutEffect,
  type PropsWithChildren,
  type ReactElement
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionQueryClientProvider } from "../../apps/web/app/providers.tsx";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";
import type { DirectorHistoryPage } from "../../apps/web/src/features/director/api.ts";
import { DirectorHistory } from "../../apps/web/src/features/director/history.ts";
import { useDirectorHistory } from "../../apps/web/src/features/director/use-director-history.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}
const projectA = id(100);
const projectB = id(101);
const user = {
  id: id(1),
  sequence: 1,
  role: "user",
  content: "第一轮",
  client_message_id: id(1),
  task_id: id(10),
  reply_to_message_id: null,
  created_at: "2026-08-20T10:00:00Z"
} as const satisfies DirectorMessageResource;
// 用户时间更晚，且紧挨 reply 的另一条 user 有相同 sequence，两个字段都不能替代服务端身份。
const neighbor = { ...user, id: id(2), client_message_id: id(2), sequence: 3, task_id: id(11) };
const reply = {
  ...user,
  id: id(3),
  sequence: 3,
  role: "director",
  client_message_id: null,
  reply_to_message_id: user.id,
  created_at: "2026-08-19T10:00:00Z"
} as const satisfies DirectorMessageResource;
const cursor = "opaque+/=";
const first = { items: [reply, neighbor], cursor: null, next_cursor: cursor };
const last = { items: [{ ...neighbor }, user], cursor, next_cursor: null };

function history(...pages: DirectorHistoryPage[]): DirectorHistory {
  return new DirectorHistory({ pages, pageParams: pages.map((page) => page.cursor) });
}

describe("Director 权威消息索引", () => {
  it("跨页重复的整组问答不可换署名，原件与声明都相同才可合并", () => {
    const items = [{ ...reply, sequence: 2 }, user];
    const origins = items.map(({ id }) => ({
      id,
      source: "external_cli" as const,
      executor: "codex" as const
    }));
    const recent = { ...first, items, origins };
    const earlier = { ...last, items, origins };
    expect(history(recent, earlier).origin(reply.id)?.executor).toBe("codex");
    for (const other of [
      { source: "external_cli", executor: "antigravity" },
      { source: "platform", executor: null }
    ] as const) {
      const changed = { ...earlier, origins: origins.map(({ id }) => ({ id, ...other })) };
      expect(() => history(recent, changed)).toThrow(
        expect.objectContaining({ reason: "conflicting_message", messageId: reply.id })
      );
    }
  });

  it("跨页重叠只留一行，同 sequence 按 id 排序，旧快照保持 unresolved", () => {
    const partial = history(first);
    const full = history(first, last);
    expect(partial.replyTarget(reply.id)).toEqual({ kind: "unresolved", userId: user.id });
    expect(full.messages.map((message) => message.id)).toEqual([user.id, neighbor.id, reply.id]);
    expect(full.replyTarget(reply.id)).toEqual({ kind: "paired", user: full.messageById(user.id) });
    expect(full.replyTarget(neighbor.id)).toBeUndefined();
    expect(full.messageById(neighbor.id)).toBe(full.messages[1]);
    expect(first.items).toEqual([reply, neighbor]);
    expect(Object.isFrozen(full.messages)).toBe(true);
    expect(Object.isFrozen(full.messageById(user.id))).toBe(true);
    expect(Object.isFrozen(full.replyTarget(reply.id))).toBe(true);
    expect(history({ items: [], cursor: null, next_cursor: null }).messages).toEqual([]);
  });

  it.each([
    ["conflicting_message", [{ ...neighbor, content: "异文" }, user]],
    ["conflicting_message", [{ ...neighbor, created_at: reply.created_at }, user]],
    ["conflicting_message", [{ ...neighbor, sequence: 2 }, user]],
    ["conflicting_message", [{ ...neighbor, task_id: user.task_id }, user]],
    ["conflicting_message", [{ ...reply, reply_to_message_id: neighbor.id }, user]],
    ["invalid_target", [{ ...user, task_id: neighbor.task_id }]],
    [
      "invalid_target",
      [
        { ...reply, id: user.id, reply_to_message_id: id(8) },
        { ...user, id: id(8), client_message_id: id(8) }
      ]
    ],
    ["missing_target", []]
  ] as const)("拒绝损坏的权威行 %s", (reason, items) => {
    expect(() => history(first, { ...last, items })).toThrow(expect.objectContaining({ reason }));
  });

  it("target 已加载但 task 错，即使还有更早页也立即报错", () => {
    expect(() => history({ ...first, items: [reply, { ...user, task_id: neighbor.task_id }] })).toThrow(
      expect.objectContaining({ reason: "invalid_target", messageId: reply.id })
    );
  });

  it("同页回复早于它引用的 user，即使身份吻合也拒绝配对", () => {
    const target = { ...user, sequence: 2 };
    const premature = { ...reply, sequence: 1 };
    expect(() => history({ ...first, items: [target, premature] })).toThrow(
      expect.objectContaining({ reason: "invalid_target", messageId: premature.id })
    );
  });

  it("跨页补齐 target 时拒绝与回复相同的 sequence，原快照保持 unresolved", () => {
    const partial = history(first);
    const target = { ...user, sequence: reply.sequence };
    expect(() => history(first, { ...last, items: [target], next_cursor: "earlier" })).toThrow(
      expect.objectContaining({ reason: "invalid_target", messageId: reply.id })
    );
    expect(partial.replyTarget(reply.id)).toEqual({ kind: "unresolved", userId: user.id });
  });

  it.each([
    { target: "已加载", users: [user], next: null },
    { target: "仍在更早页", users: [], next: "earlier" }
  ])("同一 user $target，两条不同回复争用它即报错", ({ users, next }) => {
    const secondReply = { ...reply, id: id(4), sequence: 2 };
    expect(() => history(first, { ...last, items: [secondReply, ...users], next_cursor: next })).toThrow(
      expect.objectContaining({ reason: "invalid_target", messageId: secondReply.id })
    );
  });

  it("同一回复跨页重叠只配对一次，两个不同 user 各自保留回复", () => {
    const otherReply = {
      ...reply,
      id: id(4),
      sequence: 4,
      task_id: neighbor.task_id,
      reply_to_message_id: neighbor.id
    };
    const full = history(
      { ...first, items: [otherReply, reply] },
      { ...last, items: [{ ...reply }, neighbor, user] }
    );
    expect(full.messages.map((message) => message.id)).toEqual([
      user.id,
      neighbor.id,
      reply.id,
      otherReply.id
    ]);
    expect(full.replyTarget(reply.id)).toEqual({ kind: "paired", user });
    expect(full.replyTarget(otherReply.id)).toEqual({ kind: "paired", user: neighbor });
  });

  it("跨页出现不同 ID 的同 task user 时拒绝整个投影", () => {
    const otherUser = { ...user, id: id(4), client_message_id: id(4), sequence: 2 };
    expect(() => history({ ...first, items: [otherUser] }, { ...last, items: [user] })).toThrow(
      expect.objectContaining({ reason: "conflicting_message", messageId: user.id })
    );
  });

  it("跨页出现不同 ID 的同 task Director 时，即使两个 target 都未加载也报错", () => {
    const otherReply = { ...reply, id: id(4), reply_to_message_id: id(5), sequence: 2 };
    expect(() => history(first, { ...last, items: [otherReply], next_cursor: "earlier" })).toThrow(
      expect.objectContaining({ reason: "conflicting_message", messageId: otherReply.id })
    );
  });

  it.each(["先加载回复", "先加载 user"])("%s时，已知同 task user 的 ID 与尚未加载的 target 相斥", (order) => {
    const wrongReply = { ...reply, reply_to_message_id: id(5) };
    const [newer, older] = order === "先加载回复" ? [[wrongReply], [user]] : [[user], [wrongReply]];
    expect(() =>
      history({ ...first, items: newer }, { ...last, items: older, next_cursor: "earlier" })
    ).toThrow(expect.objectContaining({ reason: "invalid_target", messageId: wrongReply.id }));
  });

  it("缺页、终页后续页或多步 cursor 环均不能证明全历史耗尽", () => {
    const error = /invalid_page_chain/u;
    expect(() => new DirectorHistory({ pages: [first], pageParams: [] })).toThrow(error);
    expect(() => history(first, { ...last, cursor: "foreign" })).toThrow(error);
    expect(() => history(first, last, { ...first, next_cursor: null })).toThrow(error);
    expect(() =>
      history(first, { ...last, next_cursor: "next" }, { ...last, cursor: "next", next_cursor: cursor })
    ).toThrow(error);
  });
});

const meta = { request_id: id(400), trace_id: id(401) };
function success(page: DirectorHistoryPage): Response {
  return Response.json({
    data: page.items,
    page: {
      cursor: page.cursor,
      next_cursor: page.next_cursor,
      has_more: page.next_cursor !== null,
      limit: 50
    },
    meta
  });
}
function failure(status: number, error_code: string): Response {
  return Response.json({ error_code, params: {}, ...meta }, { status });
}

function pendingPage() {
  let resolve: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return {
    promise,
    finish: (response: Response) => {
      resolve(response);
    }
  };
}

describe("Director history query", () => {
  let client: ReturnType<typeof createAppQueryClient>;
  const wrapper = ({ children }: PropsWithChildren): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
  const mount = () => renderHook(useDirectorHistory, { initialProps: projectA, wrapper });
  async function mountWithOlderPage() {
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    return view;
  }
  beforeEach(() => {
    client = createAppQueryClient("browser");
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
    });
  });
  afterEach(async () => {
    cleanup();
    client.clear();
    await disposeDefaultAuthEpochCoordinator();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  describe("Director 请求重试退避", () => {
    const queryKey = qk.directorMessages(projectA);
    const retryDelay = 100;
    const gcTime = 300;
    const fresh = { items: [user], cursor: null, next_cursor: null };
    const fetch = vi.fn<typeof globalThis.fetch>();
    let wasOnline: boolean;

    beforeEach(() => {
      wasOnline = onlineManager.isOnline();
      vi.useFakeTimers();
      fetch.mockReset().mockRejectedValueOnce(new TypeError("network failure"));
      vi.stubGlobal("fetch", fetch);
      client.setQueryDefaults(queryKey, { retryDelay, gcTime, refetchOnReconnect: false });
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    });
    afterEach(() => {
      cleanup();
      client.clear();
      onlineManager.setOnline(wasOnline);
      vi.useRealTimers();
    });
    async function expectRetryScheduled(): Promise<void> {
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(client.getQueryState(queryKey)?.fetchFailureCount).toBe(1);
    }

    it.each(["显式取消", "新刷新已提交"])("退避结束前%s，离线后仍为空闲且缓存按期回收", async (scenario) => {
      fetch.mockResolvedValueOnce(success(fresh));
      const view = mount();
      const firstFetch = view.result.current.refetch();
      await expectRetryScheduled();
      const stop =
        scenario === "显式取消" ? client.cancelQueries({ queryKey }) : client.invalidateQueries({ queryKey });
      await act(() => Promise.all([firstFetch, stop]));
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
      view.unmount();
      onlineManager.setOnline(false);
      await vi.advanceTimersByTimeAsync(retryDelay);
      const afterDelay = client.getQueryState(queryKey)?.fetchStatus;
      await vi.advanceTimersByTimeAsync(gcTime);
      expect({ afterDelay, retained: client.getQueryState(queryKey) !== undefined }).toEqual({
        afterDelay: "idle",
        retained: false
      });
      expect(fetch).toHaveBeenCalledTimes(scenario === "显式取消" ? 1 : 2);
    });

    it("未取消的请求在退避后离线暂停，重连后继续并恢复缓存回收", async () => {
      fetch.mockResolvedValueOnce(success(fresh));
      const view = mount();
      const refresh = view.result.current.refetch();
      await expectRetryScheduled();
      onlineManager.setOnline(false);
      await act(() => vi.advanceTimersByTimeAsync(retryDelay));
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused");
      expect(fetch).toHaveBeenCalledTimes(1);
      await act(async () => {
        onlineManager.setOnline(true);
        await refresh;
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKey)).toEqual({ pages: [fresh], pageParams: [null] });
      view.unmount();
      await vi.advanceTimersByTimeAsync(gcTime);
      expect(client.getQueryState(queryKey)).toBeUndefined();
    });

    it("旧退避到期时，仍在传输的接管刷新保持 fetching 并提交自己的首页", async () => {
      const pending = pendingPage();
      fetch.mockImplementationOnce(() => pending.promise);
      const view = mount();
      const old = view.result.current.refetch();
      await expectRetryScheduled();
      const replacement = client.invalidateQueries({ queryKey });
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fetch).toHaveBeenCalledTimes(2);
      onlineManager.setOnline(false);
      await act(() => vi.advanceTimersByTimeAsync(retryDelay));
      const duringReplacement = client.getQueryState(queryKey)?.fetchStatus;
      await act(async () => {
        pending.finish(success(fresh));
        await Promise.all([old, replacement]);
      });
      expect(client.getQueryData(queryKey)).toEqual({ pages: [fresh], pageParams: [null] });
      expect(duringReplacement).toBe("fetching");
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("旧页 GET 失败退避时离线并卸载最后一个视图，缓存按期回收且不再请求", async () => {
      const view = mount();
      const older = view.result.current.loadOlder();
      await expectRetryScheduled();
      onlineManager.setOnline(false);
      view.unmount();
      await older;
      await vi.advanceTimersByTimeAsync(gcTime);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `/api/v1/projects/${projectA}/director/messages?limit=50&cursor=opaque%2B%2F%3D`
      ]);
      expect(client.getQueryState(queryKey)).toBeUndefined();
    });
  });

  describe("Director 隐藏视图的命令和订阅", () => {
    const queryKey = qk.directorMessages(projectA);
    const head = `/api/v1/projects/${projectA}/director/messages?limit=50`;

    function mountBoundary(boundary: "Activity" | "Suspense") {
      let oldRefetch!: () => Promise<void>;
      let loadOnReveal = false;
      const childCalls: Promise<void>[] = [];
      let release!: () => void;
      const blocked = new Promise<void>((done) => {
        release = done;
      });
      const Deferred = lazy(async () => {
        await blocked;
        return { default: () => null };
      });
      function Child({ loadOlder }: Pick<ReturnType<typeof useDirectorHistory>, "loadOlder">): null {
        useLayoutEffect(() => {
          if (loadOnReveal) {
            loadOnReveal = false;
            childCalls.push(loadOlder());
          }
        }, [loadOlder]);
        return null;
      }
      const Parent = memo(function Parent(): ReactElement {
        const { refetch, loadOlder } = useDirectorHistory(projectA);
        useLayoutEffect(() => {
          oldRefetch = refetch;
        }, [refetch]);
        return createElement(Child, { loadOlder });
      });
      // 同一 element 可在显示时直接重连布局，父组件不一定重新 render。
      const content = createElement(Parent);
      const tree = (hidden: boolean) =>
        boundary === "Activity"
          ? createElement(Activity, { mode: hidden ? "hidden" : "visible", children: content })
          : createElement(Suspense, { fallback: null }, hidden ? createElement(Deferred) : null, content);
      const view = render(tree(false), { wrapper });
      return {
        oldRefetch,
        hide() {
          view.rerender(tree(true));
        },
        reveal(loadOlder: boolean) {
          loadOnReveal = loadOlder;
          view.rerender(tree(false));
          release();
          return childCalls;
        }
      };
    }

    it.each([
      ["Activity", false],
      ["Activity", true],
      ["Suspense", false],
      ["Suspense", true]
    ] as const)(
      "%s 隐藏时调用旧命令并同栈恢复，只执行显示布局请求（翻页=%s）",
      async (boundary, loadOnReveal) => {
        client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
        const fetch = vi.fn<typeof globalThis.fetch>((url) =>
          Promise.resolve(success(url === head ? first : last))
        );
        vi.stubGlobal("fetch", fetch);
        const view = mountBoundary(boundary);
        const query = client.getQueryCache().find({ queryKey });
        view.hide();
        // Suspense 回退时布局清理，但数据订阅的 passive effect 仍然连接。
        expect(query?.getObserversCount()).toBe(boundary === "Activity" ? 0 : 1);
        const stale = view.oldRefetch();
        const childCalls = view.reveal(loadOnReveal);
        await act(() => Promise.all([stale, ...childCalls]));
        expect(childCalls).toHaveLength(loadOnReveal ? 1 : 0);
        expect({ urls: fetch.mock.calls.map(([url]) => url), observers: query?.getObserversCount() }).toEqual(
          {
            urls: loadOnReveal ? [`${head}&cursor=${encodeURIComponent(cursor)}`] : [],
            observers: 1
          }
        );
        expect(client.getQueryData(queryKey)).toMatchObject({
          pageParams: loadOnReveal ? [null, cursor] : [null]
        });
      }
    );

    it("Activity 隐藏期间反复调用旧回调不会重开 GET 或延后缓存回收", async () => {
      const gcTime = 100;
      client.setQueryDefaults(queryKey, { gcTime });
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(success(first));
      vi.stubGlobal("fetch", fetch);
      vi.useFakeTimers();
      try {
        client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
        const view = mountBoundary("Activity");
        view.hide();
        for (let call = 0; call < 2; call++) {
          await vi.advanceTimersByTimeAsync(gcTime - 1);
          await act(view.oldRefetch);
        }
        expect(fetch).not.toHaveBeenCalled();
        expect(client.getQueryState(queryKey)).toBeUndefined();
      } finally {
        cleanup();
        client.clear();
        vi.useRealTimers();
      }
    });

    it.each(["正常翻页", "首屏 fetch 时取消", "条目 added 时取消"] as const)(
      "Activity 缓存已回收，恢复子布局命令遇到%s",
      async (scenario) => {
        const gcTime = 100;
        const freshHead = { ...first, next_cursor: "fresh" };
        const freshTail = { ...last, cursor: "fresh" };
        const fetch = vi.fn<typeof globalThis.fetch>((url) =>
          Promise.resolve(success(url === head ? freshHead : freshTail))
        );
        vi.stubGlobal("fetch", fetch);
        client.setQueryDefaults(queryKey, { gcTime });
        const cache = client.getQueryCache();
        const { queryHash } = client.defaultQueryOptions({ queryKey });
        const cancellations: Promise<void>[] = [];
        let restoring = false;
        // 先于视图和缓存条目登记，覆盖外部订阅者最早的同步取消。
        const unsubscribe = cache.subscribe((event) => {
          if (!restoring || event.query.queryHash !== queryHash) return;
          if (
            (scenario === "条目 added 时取消" && event.type === "added") ||
            (scenario === "首屏 fetch 时取消" && event.type === "updated" && event.action.type === "fetch")
          ) {
            restoring = false;
            cancellations.push(client.cancelQueries({ queryKey }));
          }
        });
        vi.useFakeTimers();
        try {
          client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
          const view = mountBoundary("Activity");
          view.hide();
          await vi.advanceTimersByTimeAsync(gcTime);
          expect(client.getQueryState(queryKey)).toBeUndefined();
          restoring = true;
          const childCalls = view.reveal(true);
          await act(async () => {
            await Promise.all([...childCalls, ...cancellations]);
            // added 时取消了翻页意图；之后数据订阅可独立发起首屏请求。
            await Promise.allSettled([cache.find({ queryKey })?.promise]);
          });
          expect(childCalls).toHaveLength(1);
          expect(cancellations).toHaveLength(scenario === "正常翻页" ? 0 : 1);
          const urls = fetch.mock.calls.map(([url]) => url);
          const data = client.getQueryData(queryKey);
          if (scenario === "正常翻页") {
            expect(urls).toEqual([head, `${head}&cursor=fresh`]);
            expect(data).toEqual({ pages: [freshHead, freshTail], pageParams: [null, "fresh"] });
          } else if (scenario === "首屏 fetch 时取消") {
            expect(urls).toEqual([]);
            expect(data).toBeUndefined();
          } else {
            expect(urls).toEqual([head]);
            expect(data).toEqual({ pages: [freshHead], pageParams: [null] });
          }
          expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
        } finally {
          unsubscribe();
          cleanup();
          client.clear();
          vi.useRealTimers();
        }
      }
    );
  });

  it("仅沿本项目的 opaque cursor 前进，并发翻页只发一次 GET，切项目从 null 开始", async () => {
    const newer = Array.from({ length: 48 }, (_, i) => {
      const sequence = 51 - i;
      return { ...user, id: id(sequence), client_message_id: id(sequence), task_id: id(1000 + i), sequence };
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success({ ...first, items: [...newer, ...first.items] }))
      .mockResolvedValueOnce(success(last))
      .mockResolvedValueOnce(success({ items: [], cursor: null, next_cursor: null }));
    vi.stubGlobal("fetch", fetch);
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("unresolved");
    });
    await act(() => Promise.all([view.result.current.loadOlder(), view.result.current.loadOlder()]));
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
    expect(view.result.current.hasNextPage).toBe(false);
    expect(view.result.current.history?.messages.map((row) => row.id)).toEqual(
      Array.from({ length: 51 }, (_, i) => id(i + 1))
    );
    expect(client.getQueryData(qk.directorMessages(projectA))).toMatchObject({ pageParams: [null, cursor] });
    const frozen = client.getQueryData(qk.directorMessages(projectA));
    view.rerender(projectB);
    expect(view.result.current.history).toBeUndefined();
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([]);
    });
    expect(client.getQueryData(qk.directorMessages(projectB))).toMatchObject({ pageParams: [null] });
    expect(client.getQueryData(qk.directorMessages(projectA))).toBe(frozen);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `/api/v1/projects/${projectA}/director/messages?limit=50`,
      `/api/v1/projects/${projectA}/director/messages?limit=50&cursor=opaque%2B%2F%3D`,
      `/api/v1/projects/${projectB}/director/messages?limit=50`
    ]);
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(["invalid", "cross-list", "echo-mismatch"] as const)(
    "失败的 %s cursor 不污染缓存，刷新后沿新 cursor 恢复",
    async (kind) => {
      const token = kind === "cross-list" ? btoa(JSON.stringify({ c: user.created_at, g: user.id })) : "bad";
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(success({ ...first, next_cursor: token }))
        .mockResolvedValueOnce(
          kind === "echo-mismatch" ? success(last) : failure(400, "request.invalid_cursor")
        )
        .mockResolvedValueOnce(success(first))
        .mockResolvedValueOnce(success(last));
      vi.stubGlobal("fetch", fetch);
      const view = mount();
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      const cached = client.getQueryData(qk.directorMessages(projectA));
      await act(view.result.current.loadOlder);
      const expected =
        kind === "echo-mismatch"
          ? { reason: "page_cursor_mismatch" }
          : { errorCode: "request.invalid_cursor" };
      await waitFor(() => {
        expect(view.result.current.error).toMatchObject(expected);
      });
      expect(client.getQueryData(qk.directorMessages(projectA))).toBe(cached);
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("unresolved");
      expect(fetch).toHaveBeenCalledTimes(2);
      await act(view.result.current.refetch);
      await waitFor(() => {
        expect(view.result.current.error).toBeNull();
      });
      await act(view.result.current.loadOlder);
      await waitFor(() => {
        expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
      });
    }
  );

  it.each(["同一轮调用", "后台刷新已渲染"])("%s时，重复翻页等待刷新并使用新游标", async (timing) => {
    const background = pendingPage();
    const fresh = "refreshed";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => background.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: fresh }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const refreshing =
      timing === "同一轮调用"
        ? view.result.current.refetch()
        : client.invalidateQueries({ queryKey: qk.directorMessages(projectA) });
    if (timing === "后台刷新已渲染")
      await waitFor(() => {
        expect(view.result.current.isFetching).toBe(true);
      });
    const older = view.result.current.loadOlder();
    const again = view.result.current.loadOlder();
    await act(async () => {
      background.finish(success({ ...first, next_cursor: fresh }));
      await Promise.all([refreshing, older, again]);
    });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, path, `${path}&cursor=${fresh}`]);
    expect(again).toBe(older);
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
  });

  it("A 的旧操作在切到 B 和返回 A 后均失效", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const old = view.result.current;
    view.rerender(projectB);
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    await act(old.loadOlder);
    await act(old.refetch);
    view.rerender(projectA);
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    await act(old.refetch);
    await act(old.loadOlder);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
      [projectA, projectB].map((project) => `/api/v1/projects/${project}/director/messages?limit=50`)
    );
  });

  it.each(["无下一页", "有游标但配对损坏"] as const)(
    "旧缓存%s时，排队翻页仍依据刷新后的有效历史和新游标执行",
    async (oldState) => {
      const queryKey = qk.directorMessages(projectA);
      const oldPage =
        oldState === "无下一页"
          ? { ...first, items: [user], next_cursor: null }
          : { ...first, items: [reply, { ...user, task_id: neighbor.task_id }] };
      client.setQueryData(queryKey, { pages: [oldPage], pageParams: [null] });
      const refreshed = pendingPage();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementationOnce(() => refreshed.promise)
        .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
      vi.stubGlobal("fetch", fetch);
      const view = mount();
      expect(view.result.current.hasNextPage).toBe(false);
      const refresh = client.invalidateQueries({ queryKey });
      const older = view.result.current.loadOlder();
      await act(async () => {
        refreshed.finish(success({ ...first, next_cursor: "fresh" }));
        await Promise.all([refresh, older]);
      });
      const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, `${path}&cursor=fresh`]);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
    }
  );

  it("同一项目的命令跨渲染稳定，依赖 refetch 的 effect 每次启用只刷新一次", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success({ ...first, items: [user] })));
    vi.stubGlobal("fetch", fetch);
    const refreshes: Promise<void>[] = [];
    const view = renderHook(
      (enabled: boolean) => {
        const result = useDirectorHistory(projectA);
        const { refetch } = result;
        useEffect(() => {
          if (enabled && refreshes.length < 3) refreshes.push(refetch());
        }, [enabled, refetch]);
        return result;
      },
      { initialProps: false, wrapper }
    );
    const before = view.result.current;
    view.rerender(true);
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user]);
    });
    await act(async () => {
      await Promise.all(refreshes);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(refreshes).toHaveLength(1);
    expect(view.result.current.refetch).toBe(before.refetch);
    expect(view.result.current.loadOlder).toBe(before.loadOlder);
  });

  it("排队翻页跟随接管后台刷新的请求，并沿最终提交的游标前进一次", async () => {
    const original = pendingPage();
    const replacement = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => original.promise)
      .mockImplementationOnce(() => replacement.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const queryKey = qk.directorMessages(projectA);
    const refreshA = client.invalidateQueries({ queryKey });
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const refreshB = client.invalidateQueries({ queryKey });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      replacement.finish(success({ ...first, next_cursor: "fresh" }));
      await Promise.all([refreshA, refreshB, older]);
      original.finish(success(first));
    });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, path, path, `${path}&cursor=fresh`]);
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
  });

  it("翻页连续被两次失效刷新接管，最后的刷新同时满足两个订阅的刷新命令", async () => {
    const olderResponse = pendingPage();
    const firstRefresh = pendingPage();
    const finalRefresh = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => olderResponse.promise)
      .mockImplementationOnce(() => firstRefresh.promise)
      .mockImplementationOnce(() => finalRefresh.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: "final" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const other = await mountWithOlderPage();
    const queryKey = qk.directorMessages(projectA);
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const refresh = view.result.current.refetch();
    const joinedRefresh = other.result.current.refetch();
    const replacement = client.invalidateQueries({ queryKey });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    const final = client.invalidateQueries({ queryKey });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(4);
    });
    const joinedOlder = other.result.current.loadOlder();
    await act(async () => {
      finalRefresh.finish(success({ ...first, next_cursor: "final" }));
      await Promise.all([replacement, final, older, joinedOlder, refresh, joinedRefresh]);
      firstRefresh.finish(success({ ...first, next_cursor: "obsolete" }));
      olderResponse.finish(success(last));
    });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      path,
      `${path}&cursor=${encodeURIComponent(cursor)}`,
      path,
      path,
      `${path}&cursor=final`
    ]);
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "final"] });
  });

  it.each([
    { kind: "连续接管", cancelB: false, enqueueAgain: false },
    { kind: "显式取消后重开", cancelB: true, enqueueAgain: false },
    { kind: "显式取消后重开并发起新翻页", cancelB: true, enqueueAgain: true }
  ])("同一调用栈内$kind，只有连续接管保留原翻页", async ({ cancelB, enqueueAgain }) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const original = pendingPage();
    const finalRefresh = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>((url) => {
        if (typeof url === "string" && url.includes("&cursor="))
          return Promise.resolve(success({ ...last, cursor: "final" }));
        return finalRefresh.promise.then((response) => response.clone());
      })
      .mockImplementationOnce(() => original.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const a = client.invalidateQueries({ queryKey });
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    let oldSettled = false;
    const pending = [
      a,
      older.then(() => {
        oldSettled = true;
      })
    ];
    await act(() => {
      // B 接管 A。显式取消 B 与启动 C 之间不能让出调用栈，否则等待 A 的微任务会提前看到 B。
      pending.push(client.invalidateQueries({ queryKey }));
      if (cancelB) pending.push(client.cancelQueries({ queryKey }));
      pending.push(client.invalidateQueries({ queryKey }));
      if (enqueueAgain) pending.push(view.result.current.loadOlder());
      return Promise.resolve();
    });
    const settledBeforeC = oldSettled;
    await act(async () => {
      finalRefresh.finish(success({ ...first, next_cursor: "final" }));
      await Promise.all(pending);
      original.finish(success(first));
    });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    const olderUrls = fetch.mock.calls
      .map(([url]) => url)
      .filter((url) => typeof url === "string" && url.includes("&cursor="));
    const continued = !cancelB || enqueueAgain;
    expect(olderUrls).toEqual(continued ? [`${path}&cursor=final`] : []);
    expect(settledBeforeC).toBe(cancelB);
    expect(client.getQueryData(queryKey)).toMatchObject({
      pages: continued ? [{ next_cursor: "final" }, { cursor: "final" }] : [{ next_cursor: "final" }],
      pageParams: continued ? [null, "final"] : [null]
    });
  });

  describe.each(["自身布局", "子组件布局"])("挂载时从%s请求旧页", (phase) => {
    it.each(["冷缓存", "已过期", "仍新鲜"])("%s遵循挂载刷新策略，并等待所请求的旧页提交", async (state) => {
      const queryKey = qk.directorMessages(projectA);
      const head = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      if (state !== "冷缓存") {
        client.setQueryData(
          queryKey,
          { pages: [first], pageParams: [null] },
          {
            updatedAt: state === "已过期" ? 1 : Date.now()
          }
        );
      }
      const refreshed = pendingPage();
      const tail = pendingPage();
      const fetch = vi.fn<typeof globalThis.fetch>((url) => (url === head ? refreshed : tail).promise);
      vi.stubGlobal("fetch", fetch);
      const calls: Promise<void>[] = [];
      let settled = false;
      function load(run: () => Promise<void>): void {
        calls.push(
          run().then(() => {
            settled = true;
          })
        );
      }
      function Child({ run }: { run: () => Promise<void> }): null {
        useLayoutEffect(() => {
          load(run);
        }, [run]);
        return null;
      }
      function Parent(): ReactElement | null {
        const { loadOlder } = useDirectorHistory(projectA);
        useLayoutEffect(() => {
          if (phase === "自身布局") load(loadOlder);
        }, [loadOlder]);
        return phase === "子组件布局" ? createElement(Child, { run: loadOlder }) : null;
      }
      render(createElement(Parent), { wrapper });
      const expectedCursor = state === "仍新鲜" ? cursor : "fresh";
      const olderUrl = `${head}&cursor=${encodeURIComponent(expectedCursor)}`;
      const urls = () => fetch.mock.calls.map(([url]) => url);
      try {
        await waitFor(() => {
          expect(urls()).toEqual([state === "仍新鲜" ? olderUrl : head]);
        });
        expect(calls).toHaveLength(1);
        expect(settled).toBe(false);
        if (state !== "仍新鲜") {
          refreshed.finish(success({ ...first, next_cursor: expectedCursor }));
          await waitFor(() => {
            expect(urls()).toEqual([head, olderUrl]);
          });
          expect(settled).toBe(false);
        }
      } finally {
        refreshed.finish(success({ ...first, next_cursor: expectedCursor }));
        await act(async () => {
          tail.finish(success({ ...last, cursor: expectedCursor }));
          await Promise.all(calls);
        });
      }
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, expectedCursor] });
    });
  });

  it.each(["refetch", "loadOlder"] as const)(
    "切换项目时首屏立即返回 404，布局 %s 结算时可读到原始错误",
    async (kind) => {
      const queryKey = qk.directorMessages(projectB);
      const head = `/api/v1/projects/${projectB}/director/messages?limit=50`;
      client.setQueryData(qk.directorMessages(projectA), { pages: [first], pageParams: [null] });
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] }, { updatedAt: 1 });
      const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(failure(404, "project.not_found")));
      vi.stubGlobal("fetch", fetch);
      const results: Promise<unknown>[] = [];
      function View({ project }: { project: string }): null {
        const run = useDirectorHistory(project)[kind];
        useLayoutEffect(() => {
          if (project === projectB) results.push(run().then(() => client.getQueryState(queryKey)?.error));
        }, [project, run]);
        return null;
      }
      const view = render(createElement(View, { project: projectA }), { wrapper });
      view.rerender(createElement(View, { project: projectB }));
      const errors = await act(() => Promise.all(results));
      expect(errors).toEqual([expect.objectContaining({ httpStatus: 404, errorCode: "project.not_found" })]);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([head]);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null] });
    }
  );

  it.each(["refetch", "loadOlder"] as const)("切换到有缓存的项目时接住子组件布局阶段的 %s", async (kind) => {
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(success(kind === "loadOlder" ? last : { ...first, items: [user] }))
    );
    vi.stubGlobal("fetch", fetch);
    const cached = { pages: [first], pageParams: [null] };
    const keyA = qk.directorMessages(projectA);
    const keyB = qk.directorMessages(projectB);
    client.setQueryData(keyA, cached);
    client.setQueryData(keyB, cached);
    const actions: Promise<void>[] = [];
    let previous: ReturnType<typeof useDirectorHistory> | undefined;
    function Child({ command }: { command: () => Promise<void> }): null {
      useLayoutEffect(() => {
        if (previous) actions.push(previous.loadOlder(), previous.refetch());
        actions.push(command());
      }, []);
      return null;
    }
    function Parent({ project }: { project: string }): ReactElement | null {
      const result = useDirectorHistory(project);
      useLayoutEffect(() => {
        if (project === projectA) previous = result;
      }, [project, result]);
      return project === projectB ? createElement(Child, { command: result[kind] }) : null;
    }
    const view = render(createElement(Parent, { project: projectA }), { wrapper });
    view.rerender(createElement(Parent, { project: projectB }));
    await act(async () => {
      await Promise.all(actions);
    });
    const path = `/api/v1/projects/${projectB}/director/messages?limit=50`;
    expect(actions).toHaveLength(3);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      kind === "loadOlder" ? `${path}&cursor=${encodeURIComponent(cursor)}` : path
    ]);
    expect(client.getQueryData(keyA)).toBe(cached);
    expect(client.getQueryData(keyB)).toMatchObject(
      kind === "loadOlder" ? { pageParams: [null, cursor] } : { pages: [{ items: [user] }] }
    );
  });

  it("StrictMode 重挂布局 effect 时只执行当前挂载周期子组件发起的一次翻页", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(last));
    vi.stubGlobal("fetch", fetch);
    const actions: Promise<void>[] = [];
    function Child({ loadOlder }: Pick<ReturnType<typeof useDirectorHistory>, "loadOlder">): null {
      useLayoutEffect(() => {
        actions.push(loadOlder());
      }, [loadOlder]);
      return null;
    }
    function Parent(): ReactElement {
      const { loadOlder } = useDirectorHistory(projectA);
      return createElement(Child, { loadOlder });
    }
    render(
      createElement(StrictMode, null, createElement(QueryClientProvider, { client }, createElement(Parent)))
    );
    expect(actions).toHaveLength(2);
    await act(async () => {
      await Promise.all(actions);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, cursor] });
  });

  it("子组件在父布局就绪前登记翻页并取消在途刷新，提交后也不能复活翻页", async () => {
    const queryKey = qk.directorMessages(projectB);
    client.setQueryDefaults(queryKey, { refetchOnMount: false });
    const cached = { pages: [first], pageParams: [null] };
    client.setQueryData(queryKey, cached);
    const background = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>(() => Promise.resolve(success(last)))
      .mockImplementationOnce(() => background.promise);
    vi.stubGlobal("fetch", fetch);
    renderHook(useDirectorHistory, { initialProps: projectB, wrapper });
    const refresh = client.invalidateQueries({ queryKey });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const actions: Promise<void>[] = [];
    function Child({ loadOlder }: Pick<ReturnType<typeof useDirectorHistory>, "loadOlder">): null {
      useLayoutEffect(() => {
        actions.push(loadOlder(), client.cancelQueries({ queryKey }));
      }, [loadOlder]);
      return null;
    }
    function Parent(): ReactElement {
      const { loadOlder } = useDirectorHistory(projectB);
      return createElement(Child, { loadOlder });
    }
    render(createElement(Parent), { wrapper });
    await act(async () => {
      await Promise.all([refresh, ...actions]);
      background.finish(success(first));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(client.getQueryData(queryKey)).toBe(cached);
  });

  it("刷新刚通知 observer 时登记的翻页，也等待新首页打开游标", async () => {
    const queryKey = qk.directorMessages(projectA);
    const terminal = { ...first, items: [user], next_cursor: null };
    client.setQueryData(queryKey, { pages: [terminal], pageParams: [null] });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = mount();
    let older: Promise<void> | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== "observerResultsUpdated" || event.query.state.fetchStatus !== "fetching") return;
      unsubscribe();
      older = view.result.current.loadOlder();
    });
    try {
      await act(async () => {
        await client.invalidateQueries({ queryKey });
        await older;
      });
      expect(older).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { kind: "refetch", offline: false },
    { kind: "loadOlder", offline: false },
    { kind: "loadOlder", offline: true }
  ] as const)("独立静默取消 $kind 后保留当前缓存并结束加载（离线=$offline）", async ({ kind, offline }) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryDefaults(queryKey, { refetchOnReconnect: false });
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const cached = client.getQueryData(queryKey);
    const pending = pendingPage();
    const fetch = vi.fn<typeof globalThis.fetch>(() => pending.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const wasOnline = onlineManager.isOnline();
    try {
      if (offline) onlineManager.setOnline(false);
      const command = view.result.current[kind]();
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(offline ? 0 : 1);
        expect(client.getQueryState(queryKey)?.fetchStatus).toBe(offline ? "paused" : "fetching");
        expect(view.result.current.isFetching).toBe(!offline);
        expect(view.result.current.isFetchingNextPage).toBe(!offline && kind === "loadOlder");
      });
      // 刷新期间标记的失效状态仍属于当前缓存，不应随网络请求一起回滚。
      await client.invalidateQueries({ queryKey, refetchType: "none" });
      await act(async () => {
        await client.cancelQueries({ queryKey }, { silent: true, revert: false });
        await command;
        pending.finish(success(kind === "refetch" ? { ...first, items: [user] } : last));
      });
      if (!offline) expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(client.getQueryData(queryKey)).toBe(cached);
      expect.soft(client.getQueryState(queryKey)).toMatchObject({
        fetchStatus: "idle",
        status: "success",
        isInvalidated: true,
        error: null
      });
      await waitFor(() => {
        expect(view.result.current).toMatchObject({
          isFetching: false,
          isFetchingNextPage: false,
          error: null
        });
      });
      await act(async () => {
        onlineManager.setOnline(wasOnline);
        await Promise.resolve();
      });
      expect(fetch).toHaveBeenCalledTimes(offline ? 0 : 1);
    } finally {
      pending.finish(success(first));
      onlineManager.setOnline(wasOnline);
    }
  });

  it.each(["不回滚取消", "静默不回滚取消", "直接接管"])("%s后保持新刷新的加载状态", async (mode) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const original = pendingPage();
    const fresh = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => original.promise)
      .mockImplementationOnce(() => fresh.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const prior = view.result.current.refetch();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const cancelled =
      mode === "直接接管"
        ? undefined
        : client.cancelQueries({ queryKey }, { revert: false, silent: mode === "静默不回滚取消" });
    const independent = client.invalidateQueries({ queryKey });
    if (cancelled) await act(() => Promise.all([prior, cancelled]));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(view.result.current.isFetching).toBe(true);
    });
    const whilePending = client.getQueryState(queryKey);
    await act(async () => {
      original.finish(success(first));
      fresh.finish(success({ ...first, items: [user] }));
      await Promise.all([prior, independent]);
    });
    expect(whilePending).toMatchObject({ fetchStatus: "fetching", status: "success", error: null });
    expect(client.getQueryData(queryKey)).toMatchObject({ pages: [{ items: [user] }] });
  });

  describe.each(["refetch", "loadOlder"] as const)("取消后的独立 %s", (kind) => {
    it.each(["静默取消后", "不回滚取消的同一调用栈"])("%s发出的命令能提交自己的响应", async (timing) => {
      const queryKey = qk.directorMessages(projectA);
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      const original = pendingPage();
      const fresh = pendingPage();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementationOnce(() => original.promise)
        .mockImplementationOnce(() => fresh.promise);
      vi.stubGlobal("fetch", fetch);
      const view = await mountWithOlderPage();
      const prior = view.result.current.refetch();
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      const silent = timing === "静默取消后";
      const cancelled = client.cancelQueries({ queryKey }, { silent, revert: false });
      if (silent) await cancelled;
      let settled = false;
      const independent = view.result.current[kind]().then(() => {
        settled = true;
      });
      try {
        await act(async () => {
          await Promise.all([prior, cancelled]);
        });
        expect(settled).toBe(false);
        await waitFor(() => {
          expect(fetch).toHaveBeenCalledTimes(2);
        });
        await act(async () => {
          fresh.finish(success(kind === "refetch" ? { ...first, items: [user] } : last));
          await independent;
        });
        const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
          path,
          kind === "refetch" ? path : `${path}&cursor=${encodeURIComponent(cursor)}`
        ]);
        expect(client.getQueryData(queryKey)).toMatchObject(
          kind === "refetch" ? { pages: [{ items: [user] }] } : { pageParams: [null, cursor] }
        );
      } finally {
        original.finish(success(first));
      }
    });
  });

  it("翻页提交的同步通知中刷新，完成原翻页后保留刷新的两页", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const refreshed = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success({ ...last, next_cursor: "tail" }))
      .mockImplementationOnce(() => refreshed.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh", next_cursor: "tail" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "tail" }));
    vi.stubGlobal("fetch", fetch);
    const refreshes: Promise<void>[] = [];
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
      unsubscribe();
      refreshes.push(client.invalidateQueries({ queryKey }));
    });
    try {
      const view = await mountWithOlderPage();
      let settled = false;
      const older = view.result.current.loadOlder().then(() => {
        settled = true;
      });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      await act(() => Promise.resolve());
      const settledBeforeRefresh = settled;
      await act(async () => {
        refreshed.finish(success({ ...first, next_cursor: "fresh" }));
        await Promise.all([older, ...refreshes]);
      });
      const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${path}&cursor=${encodeURIComponent(cursor)}`,
        path,
        `${path}&cursor=fresh`
      ]);
      expect(settledBeforeRefresh).toBe(true);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
    } finally {
      unsubscribe();
    }
  });

  it("显式取消翻页会结束等待它的刷新，迟到的旧页也不能重启 GET", async () => {
    const pending = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)))
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => pending.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const queryKey = qk.directorMessages(projectA);
    const before = client.getQueryData(queryKey);
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const refreshing = view.result.current.refetch();
    await act(async () => {
      await Promise.resolve();
      await client.cancelQueries({ queryKey });
      await Promise.all([older, refreshing]);
      pending.finish(success(last));
    });
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(queryKey)).toBe(before);
  });

  it.each(["refetch", "loadOlder"] as const)(
    "同一调用栈内取消两个方向的命令，手动写缓存也不能复活 %s",
    async (kind) => {
      const pending = pendingPage();
      const fetch = vi
        .fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)))
        .mockResolvedValueOnce(success(first))
        .mockImplementationOnce(() => pending.promise);
      vi.stubGlobal("fetch", fetch);
      const view = await mountWithOlderPage();
      const queryKey = qk.directorMessages(projectA);
      const manual = { pages: [{ ...first, next_cursor: "manual" }], pageParams: [null] };
      await act(async () => {
        const firstCommand = view.result.current[kind === "refetch" ? "loadOlder" : "refetch"]();
        const queued = view.result.current[kind]();
        client.setQueryData(queryKey, manual);
        await client.cancelQueries({ queryKey });
        await Promise.all([firstCommand, queued]);
        pending.finish(success(first));
      });
      expect(client.getQueryData(queryKey)).toEqual(manual);
      // transport 也可能在浏览器 fetch 开始前就已收敛；只允许已取消的那一项操作。
      expect(fetch.mock.calls.slice(1).every(([, init]) => init?.signal?.aborted)).toBe(true);
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(2);
    }
  );

  it("后台替代刷新随即又被显式取消时，所有排队命令随它结束", async () => {
    const a = pendingPage();
    const b = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)))
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => a.promise)
      .mockImplementationOnce(() => b.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const queryKey = qk.directorMessages(projectA);
    const before = client.getQueryData(queryKey);
    const original = client.invalidateQueries({ queryKey });
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      const replacement = client.invalidateQueries({ queryKey });
      await client.cancelQueries({ queryKey });
      a.finish(success(first));
      b.finish(success(first));
      await Promise.all([original, replacement, older]);
    });
    expect(fetch.mock.calls.slice(1).every(([, init]) => init?.signal?.aborted)).toBe(true);
    expect(client.getQueryData(queryKey)).toBe(before);
  });

  it.each(["原订阅", "另一订阅"])("回滚通知中由%s发起的刷新和翻页属于新请求", async (source) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const original = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => original.promise)
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    let restart: (() => void) | undefined;
    // 订阅先于 hook 挂载，确保回滚通知还在分发时，消费者已经登记下一轮命令。
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "setState" &&
        event.action.state.fetchStatus === "idle"
      )
        restart?.();
    });
    try {
      const view = await mountWithOlderPage();
      const nextView = source === "原订阅" ? view : await mountWithOlderPage();
      const work = [client.invalidateQueries({ queryKey }), view.result.current.loadOlder()];
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      restart = () => {
        work.push(client.invalidateQueries({ queryKey }), nextView.result.current.loadOlder());
      };
      await act(async () => {
        await client.cancelQueries({ queryKey });
        original.finish(success(first));
        await Promise.all(work);
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
    } finally {
      unsubscribe();
    }
  });

  describe.each(["A→B", "B→A"])("按 %s 建立项目缓存", (order) => {
    it.each(["空闲", "共享翻页", "刷新接管", "嵌套取消"])(
      "批量取消在 A 回滚通知前固定目标，保留 B（%s）的新命令",
      async (mode) => {
        const keyA = qk.directorMessages(projectA);
        const keyB = qk.directorMessages(projectB);
        for (const key of order === "A→B" ? [keyA, keyB] : [keyB, keyA]) {
          client.setQueryData(key, { pages: [first], pageParams: [null] });
        }
        const oldA = pendingPage();
        const oldB = pendingPage();
        const hasOldB = mode !== "空闲";
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(() => oldA.promise);
        if (hasOldB) fetch.mockImplementationOnce(() => oldB.promise);
        if (mode === "刷新接管") fetch.mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }));
        const expectedCursor = mode === "刷新接管" ? "fresh" : cursor;
        fetch.mockResolvedValueOnce(success({ ...last, cursor: expectedCursor }));
        vi.stubGlobal("fetch", fetch);

        const a = mount();
        const b = renderHook(useDirectorHistory, { initialProps: projectB, wrapper });
        const bSecond = renderHook(useDirectorHistory, { initialProps: projectB, wrapper });
        const work = [a.result.current.refetch()];
        if (hasOldB) work.push(b.result.current.loadOlder(), bSecond.result.current.loadOlder());
        await waitFor(() => {
          expect(fetch).toHaveBeenCalledTimes(hasOldB ? 2 : 1);
        });

        const queryA = client.getQueryCache().find({ queryKey: keyA });
        const unsubscribe = client.getQueryCache().subscribe((event) => {
          if (event.type !== "updated" || event.action.type !== "setState" || event.query !== queryA) {
            return;
          }
          unsubscribe();
          if (mode === "刷新接管") work.push(client.invalidateQueries({ queryKey: keyB }));
          if (mode === "嵌套取消") work.push(client.cancelQueries({ queryKey: keyB }));
          work.push(b.result.current.loadOlder(), bSecond.result.current.loadOlder());
        });
        try {
          await act(async () => {
            await client.cancelQueries({ queryKey: ["director", "messages"] });
            oldA.finish(success(first));
            oldB.finish(success(last));
            await Promise.all(work);
          });
          const expectedCalls = 2 + Number(hasOldB) + Number(mode === "刷新接管");
          expect(fetch).toHaveBeenCalledTimes(expectedCalls);
          expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
          if (hasOldB) expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
          expect(fetch.mock.calls.at(-1)?.[0]).toBe(
            `/api/v1/projects/${projectB}/director/messages?limit=50&cursor=${encodeURIComponent(expectedCursor)}`
          );
          expect(client.getQueryData(keyA)).toMatchObject({ pageParams: [null] });
          expect(client.getQueryData(keyB)).toMatchObject({ pageParams: [null, expectedCursor] });
        } finally {
          unsubscribe();
        }
      }
    );
  });

  it.each(["当前项目", "其他项目", "predicate 排除"])(
    "刷新提交时取消%s，只终止匹配的排队翻页",
    async (filter) => {
      const queryKey = qk.directorMessages(projectA);
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      const refresh = pendingPage();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementationOnce(() => refresh.promise)
        .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
      vi.stubGlobal("fetch", fetch);
      const view = await mountWithOlderPage();
      const refreshing = client.invalidateQueries({ queryKey });
      const work = [view.result.current.loadOlder()];
      const predicate = vi.fn(() => filter !== "predicate 排除");
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
        unsubscribe();
        // Query 刚提交，网络已空闲，等待翻页的命令仍有效。
        const key = filter === "其他项目" ? qk.directorMessages(projectB) : queryKey;
        work.push(client.cancelQueries({ queryKey: key, predicate }));
      });
      try {
        await act(async () => {
          refresh.finish(success({ ...first, next_cursor: "fresh" }));
          await refreshing;
          await Promise.all(work);
        });
        expect(predicate).toHaveBeenCalledTimes(filter === "其他项目" ? 0 : 1);
        expect(fetch).toHaveBeenCalledTimes(filter === "当前项目" ? 1 : 2);
        expect(client.getQueryData(queryKey)).toMatchObject({
          pageParams: filter === "当前项目" ? [null] : [null, "fresh"]
        });
      } finally {
        unsubscribe();
      }
    }
  );

  it("两个订阅共享已开始的翻页，随后刷新完整的两页", async () => {
    const pending = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const firstView = await mountWithOlderPage();
    const secondView = await mountWithOlderPage();
    const older = firstView.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const joined = secondView.result.current.loadOlder();
    const refreshing = secondView.result.current.refetch();
    await act(async () => {
      pending.finish(success(last));
      await Promise.all([older, joined, refreshing]);
    });
    const key = qk.directorMessages(projectA);
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, "fresh"] });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      path,
      `${path}&cursor=${encodeURIComponent(cursor)}`,
      path,
      `${path}&cursor=fresh`
    ]);
    await waitFor(() => {
      expect(secondView.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
  });

  it("缓存同步通知触发的重复翻页也加入原操作", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(last));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    let nested: Promise<void> | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch") {
        unsubscribe();
        nested = view.result.current.loadOlder();
      }
    });
    try {
      const older = view.result.current.loadOlder();
      await act(async () => {
        await older;
        await nested;
      });
      expect(nested).toBe(older);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(qk.directorMessages(projectA))).toMatchObject({
        pageParams: [null, cursor]
      });
    } finally {
      unsubscribe();
    }
  });

  it("缓存 success 内启动新刷新时，fetch 监听器取得的命令一直等到新请求提交", async () => {
    const queryKey = qk.directorMessages(projectA);
    const next = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => next.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const operations: Promise<void>[] = [];
    const joinedStates: string[] = [];
    const cache = client.getQueryCache();
    const unsubscribe = cache.subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      unsubscribe();
      const onFetch = cache.subscribe((started) => {
        if (started.type !== "updated" || started.action.type !== "fetch") return;
        onFetch();
        operations.push(
          view.result.current.refetch().then(() => {
            joinedStates.push(client.getQueryState(queryKey)?.fetchStatus ?? "missing");
          })
        );
      });
      operations.push(client.invalidateQueries({ queryKey }));
    });
    try {
      const initial = client.invalidateQueries({ queryKey });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(3);
      });
      await act(async () => {
        await initial;
        next.finish(success({ ...first, items: [user] }));
        await Promise.all(operations);
      });
      expect(joinedStates).toEqual(["idle"]);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { next: "加入接手刷新", paging: false, failed: false },
    { next: "再次主动刷新", paging: false, failed: false },
    { next: "继续翻页", paging: true, failed: false },
    { next: "重新刷新", paging: false, failed: true },
    { next: "重试翻页", paging: true, failed: true }
  ])("请求结算通知内$next，两个命令分别等到各自的结果", async ({ next, paging, failed }) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const secondResponse = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        failed
          ? failure(404, "project.not_found")
          : success(paging ? { ...last, next_cursor: "tail" } : first)
      )
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const run = paging ? view.result.current.loadOlder : view.result.current.refetch;
    let second: Promise<void> | undefined;
    let joined: Promise<void> | undefined;
    let secondSettled = false;
    const off = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== (failed ? "error" : "success")) return;
      off();
      if (next === "加入接手刷新") void client.invalidateQueries({ queryKey });
      second = run();
      joined = run();
      void second.then(() => {
        secondSettled = true;
      });
    });
    try {
      const initial = run();
      await act(() => initial);
      const early = secondSettled;
      const status = client.getQueryState(queryKey)?.fetchStatus;
      const secondCursor = failed ? cursor : "tail";
      await act(async () => {
        secondResponse.finish(
          success(paging ? { ...last, cursor: secondCursor } : { ...first, items: [user] })
        );
        await second;
      });
      expect(second).toBeDefined();
      expect(early).toBe(false);
      expect(status).toBe("fetching");
      expect(joined).toBe(second);
      const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        paging
          ? [
              `${path}&cursor=${encodeURIComponent(cursor)}`,
              `${path}&cursor=${encodeURIComponent(secondCursor)}`
            ]
          : [path, path]
      );
      expect(client.getQueryData(queryKey)).toMatchObject(
        paging
          ? { pageParams: failed ? [null, cursor] : [null, cursor, "tail"] }
          : { pages: [{ items: [user] }] }
      );
    } finally {
      off();
    }
  });

  it("前置刷新失败的通知中再次排队翻页，分别按两次刷新的结果结算", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const rejected = pendingPage();
    const restarted = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => rejected.promise)
      .mockImplementationOnce(() => restarted.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const run = view.result.current.loadOlder;
    const refetch = () => client.invalidateQueries({ queryKey });
    const work = [refetch(), run()];
    let secondSettled = false;
    const off = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "error") return;
      off();
      work.push(
        refetch(),
        run().then(() => {
          secondSettled = true;
        })
      );
    });
    try {
      await act(async () => {
        rejected.finish(failure(404, "project.not_found"));
        await work[1];
      });
      const early = secondSettled;
      await act(async () => {
        restarted.finish(success({ ...first, next_cursor: "fresh" }));
        await Promise.all(work);
      });
      expect(early).toBe(false);
      expect(secondSettled).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
    } finally {
      off();
    }
  });

  it("终页翻页已无事可做时，同栈刷新期间的新翻页使用刷新后的游标", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, {
      pages: [{ ...first, items: [user], next_cursor: null }],
      pageParams: [null]
    });
    const refreshed = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => refreshed.promise)
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = mount();
    const terminal = view.result.current.loadOlder();
    const refresh = view.result.current.refetch();
    const queued = view.result.current.loadOlder();
    await act(async () => {
      refreshed.finish(success({ ...first, next_cursor: "fresh" }));
      await Promise.all([terminal, refresh, queued]);
    });
    const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, `${path}&cursor=fresh`]);
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
  });

  it("旧页请求返回 invalid_cursor 时，排队的显式刷新仍可从首页恢复", async () => {
    const pending = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const refresh = view.result.current.refetch();
    await act(async () => {
      pending.finish(failure(400, "request.invalid_cursor"));
      await Promise.all([older, refresh]);
    });
    expect(client.getQueryData(qk.directorMessages(projectA))).toMatchObject({
      pages: [{ next_cursor: "fresh" }],
      pageParams: [null]
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["失效刷新", "显式取消"])("在途翻页遇到%s，仅在新链成功刷新后补页", async (interruption) => {
    const pending = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const older = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const queryKey = qk.directorMessages(projectA);
    await act(async () => {
      if (interruption === "失效刷新") await client.invalidateQueries({ queryKey });
      else await client.cancelQueries({ queryKey });
      pending.finish(success(last));
      await older;
    });
    const refreshed = interruption === "失效刷新";
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: refreshed ? [null, "fresh"] : [null] });
    expect(fetch).toHaveBeenCalledTimes(refreshed ? 4 : 2);
  });

  it("切换到已缓存的项目时，提交阶段发起的翻页也只读取新项目", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(last));
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.directorMessages(projectB), { pages: [first], pageParams: [null] });
    const view = renderHook(
      (project: string) => {
        const result = useDirectorHistory(project);
        useLayoutEffect(() => {
          if (project === projectB) void result.loadOlder();
        }, [project]);
        return result;
      },
      { initialProps: projectA, wrapper }
    );
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    view.rerender(projectB);
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    expect(fetch.mock.calls[1]?.[0]).toBe(
      `/api/v1/projects/${projectB}/director/messages?limit=50&cursor=opaque%2B%2F%3D`
    );
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
  });

  it.each(["末页", "404"])("等待刷新得到%s时收起排队翻页", async (outcome) => {
    const background = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => background.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const refreshing = view.result.current.refetch();
    const older = view.result.current.loadOlder();
    await act(async () => {
      background.finish(
        outcome === "404"
          ? failure(404, "project.not_found")
          : success({ ...first, items: [user], next_cursor: null })
      );
      await Promise.all([refreshing, older]);
    });
    await waitFor(() => {
      if (outcome === "404")
        expect(view.result.current.error).toMatchObject({ errorCode: "project.not_found" });
      else expect(view.result.current.history?.messages).toEqual([user]);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("旧项目还有订阅时，刷新可以完成，已切项目的翻页不再执行", async () => {
    const background = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => background.promise)
      .mockResolvedValueOnce(success(first));
    vi.stubGlobal("fetch", fetch);
    const other = await mountWithOlderPage();
    const view = await mountWithOlderPage();
    const refreshing = view.result.current.refetch();
    const queued = view.result.current.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    view.rerender(projectB);
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    await act(async () => {
      background.finish(success({ ...first, items: [user] }));
      await Promise.all([refreshing, queued]);
    });
    await waitFor(() => {
      expect(other.result.current.history?.messages).toEqual([user]);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(client.getQueryData(qk.directorMessages(projectB))).toMatchObject({ pageParams: [null] });
  });

  it("会话轮换中止旧刷新，排队翻页和旧回调都无法写入新旧客户端", async () => {
    const background = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => background.promise)
      .mockResolvedValueOnce(success({ ...first, items: [user] }));
    vi.stubGlobal("fetch", fetch);
    const retired = client;
    const owner = createSessionQueryClientOwner(() => client);
    const view = renderHook(useDirectorHistory, {
      initialProps: projectA,
      wrapper: ({ children }) => createElement(SessionQueryClientProvider, { owner, children })
    });
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    const old = view.result.current;
    const refreshing = old.refetch();
    const queued = old.loadOlder();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    act(() => {
      client = createAppQueryClient("browser");
      owner.rotateSession();
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user]);
    });
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    background.finish(success(first));
    await Promise.all([refreshing, queued, old.refetch(), old.loadOlder()]);
    expect(retired.getQueryState(qk.directorMessages(projectA))).toBeUndefined();
    expect(client.getQueryData(qk.directorMessages(projectA))).toMatchObject({ pageParams: [null] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("卸载后持有的操作无法重建已清除的 QueryClient 缓存", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const old = view.result.current;
    view.unmount();
    client.clear();
    await old.refetch();
    await old.loadOlder();
    expect(client.getQueryState(qk.directorMessages(projectA))).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("会话轮换清除旧条目时，同栈旧命令不能重建已退休客户端的缓存", async () => {
    const queryKey = qk.directorMessages(projectA);
    const cached = { pages: [first], pageParams: [null] };
    const retired = client;
    retired.setQueryData(queryKey, cached);
    const owner = createSessionQueryClientOwner(() => client);
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)));
    vi.stubGlobal("fetch", fetch);
    const view = renderHook(useDirectorHistory, {
      initialProps: projectA,
      wrapper: ({ children }) => createElement(SessionQueryClientProvider, { owner, children })
    });
    const stale = view.result.current.refetch;
    const work: Promise<void>[] = [];
    const unsubscribe = retired.getQueryCache().subscribe((event) => {
      if (event.type === "removed") work.push(stale());
    });
    try {
      await act(async () => {
        client = createAppQueryClient("browser");
        client.setQueryData(queryKey, cached);
        owner.rotateSession();
        work.push(stale());
        await Promise.all(work);
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(retired.getQueryState(queryKey)).toBeUndefined();
    } finally {
      unsubscribe();
      retired.clear();
    }
  });

  it("挂载期间连续移除缓存后，原刷新命令重读首页且视图继续接收新条目的更新", async () => {
    const queryKey = qk.directorMessages(projectA);
    const fresh = { items: [user], cursor: null, next_cursor: null };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(first));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    const { refetch } = view.result.current;
    for (let i = 0; i < 2; i++) {
      client.removeQueries({ queryKey, exact: true });
      expect(client.getQueryState(queryKey)).toBeUndefined();
      fetch.mockResolvedValueOnce(success(fresh));
      await act(refetch);
      expect(fetch).toHaveBeenCalledTimes(i + 2);
      await waitFor(() => {
        expect(view.result.current.history?.messages).toEqual([user]);
      });
      act(() => {
        client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      });
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      expect(view.result.current.refetch).toBe(refetch);
      expect(client.getQueryCache().find({ queryKey })?.getObserversCount()).toBe(1);
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
      Array(3).fill(`/api/v1/projects/${projectA}/director/messages?limit=50`)
    );
  });

  it("原视图加入同键新条目上的在途 GET 后继续接收该条目", async () => {
    const queryKey = qk.directorMessages(projectA);
    const fresh = { items: [user], cursor: null, next_cursor: null };
    const response = pendingPage();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockImplementationOnce(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    client.removeQueries({ queryKey, exact: true });
    const peer = mount();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const work = view.result.current.refetch();
    response.finish(success(fresh));
    await act(() => work);
    await waitFor(() => {
      expect([view, peer].map((hook) => hook.result.current.history?.messages)).toEqual([[user], [user]]);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("挂载期间删除缓存后请求旧页，先重读首页并按新游标翻页", async () => {
    const queryKey = qk.directorMessages(projectA);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...last, cursor: "fresh" }));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    client.removeQueries({ queryKey });
    await act(view.result.current.loadOlder);
    const head = `/api/v1/projects/${projectA}/director/messages?limit=50`;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([head, head, `${head}&cursor=fresh`]);
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
    expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "fresh"] });
  });

  it.each(["added", "observerAdded", "fetch"])(
    "挂载视图重建条目时在 %s 取消，零新 GET 且下次刷新可恢复",
    async (cancelAt) => {
      const queryKey = qk.directorMessages(projectA);
      const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)));
      vi.stubGlobal("fetch", fetch);
      const view = await mountWithOlderPage();
      client.removeQueries({ queryKey, exact: true });
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if ((event.type === "updated" ? event.action.type : event.type) !== cancelAt) return;
        unsubscribe();
        void client.cancelQueries({ queryKey });
      });
      try {
        await act(view.result.current.refetch);
        expect(fetch).toHaveBeenCalledTimes(1);
        await act(view.result.current.refetch);
        expect(fetch).toHaveBeenCalledTimes(2);
        await waitFor(() => {
          expect(view.result.current.hasNextPage).toBe(true);
        });
      } finally {
        unsubscribe();
      }
    }
  );

  it("多步回环在写缓存前失败，保留两页有效历史，下一次可沿合法游标恢复", async () => {
    const middle = { ...last, next_cursor: "next" };
    const end = { ...last, cursor: "next" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(middle))
      .mockResolvedValueOnce(success({ ...end, next_cursor: cursor }))
      .mockResolvedValueOnce(success(end));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
    const key = qk.directorMessages(projectA);
    const cached = client.getQueryData(key);
    const previous = view.result.current.history;
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.error).toMatchObject({ reason: "invalid_page_chain" });
    });
    expect(client.getQueryData(key)).toBe(cached);
    expect(view.result.current.history).toBe(previous);
    expect(client.getQueryState(key)?.error).toBe(view.result.current.error);
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(false);
    });
    expect(view.result.current.error).toBeNull();
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, cursor, "next"] });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("孤立回复之后刷新返回的 404 原样可见，合法刷新后恢复历史", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success({ ...last, items: [] }))
      .mockResolvedValueOnce(failure(404, "project.not_found"))
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(last));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.error).toMatchObject({ reason: "missing_target" });
    });
    await act(view.result.current.refetch);
    const requestError = client.getQueryState(qk.directorMessages(projectA))?.error;
    expect(requestError).toMatchObject({ httpStatus: 404, errorCode: "project.not_found" });
    await waitFor(() => {
      expect(view.result.current.error).toBe(requestError);
    });
    expect(view.result.current.history).toBeUndefined();
    expect(view.result.current.hasNextPage).toBe(false);
    await act(view.result.current.refetch);
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    });
    expect(view.result.current.error).toBeNull();
  });

  it("三页刷新独立重建游标链，拒绝新链回环，允许旧游标换位及网络重试", async () => {
    const middle = { ...last, next_cursor: "second" };
    const end = { ...last, cursor: "second" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success(first))
      .mockResolvedValueOnce(success(middle))
      .mockResolvedValueOnce(success(end))
      .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...middle, cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...end, next_cursor: "fresh" }))
      .mockResolvedValueOnce(success({ ...first, next_cursor: "second" }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(success({ ...end, next_cursor: cursor }))
      .mockResolvedValueOnce(success(last));
    vi.stubGlobal("fetch", fetch);
    const view = await mountWithOlderPage();
    await act(view.result.current.loadOlder);
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(false);
    });
    const key = qk.directorMessages(projectA);
    const cached = client.getQueryData(key);
    const history = view.result.current.history;
    await act(view.result.current.refetch);
    await waitFor(() => {
      expect(view.result.current.error).toMatchObject({ reason: "invalid_page_chain" });
    });
    expect(client.getQueryData(key)).toBe(cached);
    expect(view.result.current.history).toBe(history);
    await act(view.result.current.refetch);
    await waitFor(() => {
      expect(view.result.current.error).toBeNull();
    });
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, "second", cursor] });
    expect(view.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it("全历史暴露 orphan 后撤回先前的 unresolved 投影", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(success(first))
        .mockResolvedValueOnce(success({ ...last, items: [] }))
    );
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.history).toBeDefined();
    });
    await act(view.result.current.loadOlder);
    await waitFor(() => {
      expect(view.result.current.error).toMatchObject({ reason: "missing_target" });
    });
    expect(view.result.current.history).toBeUndefined();
  });

  it("与 user 身份不符的 wire 消息在写缓存前失败", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(success({ ...first, items: [{ ...user, client_message_id: neighbor.id }] }))
    );
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.error).toBeInstanceOf(ApiClientContractError);
    });
    expect(client.getQueryData(qk.directorMessages(projectA))).toBeUndefined();
  });

  it.each(["404", "network"] as const)("保留 %s 原始错误及统一的重试次数", async (kind) => {
    const fetch =
      kind === "404"
        ? vi.fn().mockResolvedValue(failure(404, "project.not_found"))
        : vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetch);
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.error).toBeInstanceOf(
        kind === "404" ? ApiError : ApiPreResponseNetworkError
      );
    });
    if (kind === "404")
      expect(view.result.current.error).toMatchObject({ httpStatus: 404, errorCode: "project.not_found" });
    expect(fetch).toHaveBeenCalledTimes(kind === "404" ? 1 : 2);
  });

  describe.each(["命令返回后", "fetch 同步通知中"] as const)(
    "Director 离线分页订阅生命周期，%s 切换项目",
    (timing) => {
      it.each(["切换后无订阅", "另一订阅保留", "另一订阅稍后卸载"] as const)(
        "%s 时依据实际订阅决定重连是否继续",
        async (scenario) => {
          const key = qk.directorMessages(projectA);
          const cached = { pages: [first], pageParams: [null] };
          client.setQueryData(key, cached);
          client.setQueryData(qk.directorMessages(projectB), cached);
          const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(last));
          vi.stubGlobal("fetch", fetch);
          const view = mount();
          const peer = scenario === "切换后无订阅" ? undefined : mount();
          const watchedQuery = client.getQueryCache().find({ queryKey: key });
          const switchProject = vi.fn(() => {
            expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
            view.rerender(projectB);
          });
          const unsubscribe = client.getQueryCache().subscribe((event) => {
            if (
              timing === "fetch 同步通知中" &&
              event.type === "updated" &&
              event.action.type === "fetch" &&
              event.query === watchedQuery
            )
              switchProject();
          });
          const wasOnline = onlineManager.isOnline();
          try {
            onlineManager.setOnline(false);
            const older = view.result.current.loadOlder();
            if (timing === "命令返回后") switchProject();
            expect(switchProject).toHaveBeenCalledTimes(1);
            expect(fetch).not.toHaveBeenCalled();
            if (scenario === "另一订阅稍后卸载") peer?.unmount();
            await act(async () => {
              onlineManager.setOnline(true);
              await older;
            });
            if (scenario === "另一订阅保留") {
              await waitFor(() => {
                expect(peer?.result.current.history?.replyTarget(reply.id)?.kind).toBe("paired");
              });
              expect(fetch.mock.calls.map(([url]) => url)).toEqual([
                `/api/v1/projects/${projectA}/director/messages?limit=50&cursor=opaque%2B%2F%3D`
              ]);
            } else {
              expect(fetch).not.toHaveBeenCalled();
              expect(client.getQueryData(key)).toBe(cached);
            }
            expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
            expect(client.getQueryData(qk.directorMessages(projectB))).toBe(cached);
          } finally {
            unsubscribe();
            onlineManager.setOnline(wasOnline);
          }
        }
      );
    }
  );

  it.each(["在线", "离线"] as const)(
    "%s翻页在 fetch 通知中被显式取消，保留首页且始终没有旧页 GET",
    async (mode) => {
      const queryKey = qk.directorMessages(projectA);
      const cached = { pages: [first], pageParams: [null] };
      client.setQueryData(queryKey, cached);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(last));
      vi.stubGlobal("fetch", fetch);
      const view = mount();
      const cache = client.getQueryCache();
      const query = cache.find({ queryKey });
      let cancelled: Promise<void> | undefined;
      const unsubscribe = cache.subscribe((event) => {
        if (event.query === query && event.type === "updated" && event.action.type === "fetch") {
          cancelled = client.cancelQueries({ queryKey });
        }
      });
      const wasOnline = onlineManager.isOnline();
      try {
        onlineManager.setOnline(mode === "在线");
        await act(async () => {
          const older = view.result.current.loadOlder();
          expect(cancelled).toBeDefined();
          await Promise.all([older, cancelled]);
        });
        act(() => {
          onlineManager.setOnline(true);
        });
        await waitFor(() => {
          expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(client.getQueryData(queryKey)).toBe(cached);
      } finally {
        unsubscribe();
        onlineManager.setOnline(wasOnline);
      }
    }
  );

  describe("Director 请求启动阶段的所有权", () => {
    it.each(["在线", "离线"] as const)("%s时显式取消由失效触发的后台刷新及排队翻页", async (mode) => {
      const queryKey = qk.directorMessages(projectA);
      const cached = { pages: [first], pageParams: [null] };
      // 恢复联网只测试暂停请求的继续，独立的 reconnect 刷新会掩盖请求归属。
      client.setQueryDefaults(queryKey, { refetchOnReconnect: false });
      client.setQueryData(queryKey, cached);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(success({ ...first, next_cursor: "fresh" }));
      vi.stubGlobal("fetch", fetch);
      const view = mount();
      const cache = client.getQueryCache();
      const query = cache.find({ queryKey });
      const work: Promise<void>[] = [];
      const unsubscribe = cache.subscribe((event) => {
        if (event.query === query && event.type === "updated" && event.action.type === "fetch") {
          unsubscribe();
          work.push(view.result.current.loadOlder(), client.cancelQueries({ queryKey }));
        }
      });
      const wasOnline = onlineManager.isOnline();
      try {
        onlineManager.setOnline(mode === "在线");
        await act(async () => {
          const refresh = client.invalidateQueries({ queryKey });
          expect(work).toHaveLength(2);
          await Promise.all([refresh, ...work]);
        });
        act(() => {
          onlineManager.setOnline(true);
        });
        await waitFor(() => {
          expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(client.getQueryData(queryKey)).toBe(cached);
      } finally {
        unsubscribe();
        onlineManager.setOnline(wasOnline);
      }
    });

    it.each(["清空缓存并卸载", "离线清空缓存并卸载", "同键重建并卸载", "轮换会话"] as const)(
      "翻页的 fetch 通知中%s后，已移除的查询不发送 GET",
      async (retire) => {
        const queryKey = qk.directorMessages(projectA);
        const retired = client;
        retired.setQueryData(queryKey, { pages: [first], pageParams: [null] });
        const fresh = { pages: [{ items: [user], cursor: null, next_cursor: null }], pageParams: [null] };
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(success(last));
        vi.stubGlobal("fetch", fetch);
        const owner = createSessionQueryClientOwner(() => client);
        const view = renderHook(useDirectorHistory, {
          initialProps: projectA,
          wrapper: ({ children }) => createElement(SessionQueryClientProvider, { owner, children })
        });
        const snapshot = view.result.current;
        const cache = retired.getQueryCache();
        const query = cache.find({ queryKey });
        const wasOnline = onlineManager.isOnline();
        const dispose = vi.fn(() => {
          if (retire === "轮换会话") {
            client = createAppQueryClient("browser");
            client.setQueryData(queryKey, fresh);
            owner.rotateSession();
          } else {
            retired.clear();
            if (retire === "同键重建并卸载") retired.setQueryData(queryKey, fresh);
            view.unmount();
          }
        });
        const unsubscribe = cache.subscribe((event) => {
          if (event.query === query && event.type === "updated" && event.action.type === "fetch") {
            unsubscribe();
            dispose();
          }
        });
        try {
          if (retire === "离线清空缓存并卸载") onlineManager.setOnline(false);
          await act(snapshot.loadOlder);
          expect(dispose).toHaveBeenCalledTimes(1);
          expect(fetch).not.toHaveBeenCalled();
          if (retire === "离线清空缓存并卸载") {
            // retired query 已经无法收到 cache 的重连通知；底层请求也必须在离线状态下结算并被释放。
            await waitFor(() => {
              expect(query?.promise).toBeUndefined();
            });
          }
          if (retire === "同键重建并卸载") expect(retired.getQueryData(queryKey)).toBe(fresh);
          else expect(retired.getQueryState(queryKey)).toBeUndefined();
          if (retire === "轮换会话") {
            expect(client.getQueryData(queryKey)).toBe(fresh);
            expect(view.result.current.history?.messages).toEqual([user]);
          }
        } finally {
          unsubscribe();
          await query?.cancel({ revert: true });
          onlineManager.setOnline(wasOnline);
        }
      }
    );
  });

  it.each([
    ["observerResultsUpdated", false],
    ["observerResultsUpdated", true],
    ["fetch", true]
  ] as const)(
    "%s 通知内同步取消翻页，只有独立重开的刷新可以提交（重开=%s）",
    async (notification, reopen) => {
      const queryKey = qk.directorMessages(projectA);
      const cached = { pages: [first], pageParams: [null] };
      const fresh = { items: [user], cursor: null, next_cursor: "fresh" };
      const head = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      client.setQueryData(queryKey, cached);
      const fetch = vi.fn<typeof globalThis.fetch>((url) =>
        Promise.resolve(success(url === head ? fresh : last))
      );
      vi.stubGlobal("fetch", fetch);
      const view = mount();
      const cache = client.getQueryCache();
      const query = cache.find({ queryKey });
      const work: Promise<void>[] = [];
      const unsubscribe = cache.subscribe((event) => {
        const name = event.type === "updated" ? event.action.type : event.type;
        if (event.query !== query || name !== notification || query.state.fetchStatus !== "fetching") return;
        unsubscribe();
        work.push(client.cancelQueries({ queryKey }));
        if (reopen) work.push(client.invalidateQueries({ queryKey }));
      });
      try {
        await act(async () => {
          const older = view.result.current.loadOlder();
          expect(work).toHaveLength(reopen ? 2 : 1);
          await Promise.all([older, ...work]);
        });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(reopen ? [head] : []);
        if (reopen) expect(client.getQueryData(queryKey)).toEqual({ pages: [fresh], pageParams: [null] });
        else expect(client.getQueryData(queryKey)).toBe(cached);
      } finally {
        unsubscribe();
      }
    }
  );

  describe.each(["refetch", "loadOlder"] as const)("同项目订阅交接中的 %s", (kind) => {
    it.each(["继任组件布局", "继任子组件布局"])("保留%s发起的新命令", async (phase) => {
      const queryKey = qk.directorMessages(projectA);
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(success(kind === "loadOlder" ? last : { ...first, items: [user] }));
      vi.stubGlobal("fetch", fetch);
      const work: Promise<void>[] = [];
      function Child({ run }: { run: () => Promise<void> }): null {
        useLayoutEffect(() => {
          work.push(run());
        }, [run]);
        return null;
      }
      function View({ takeOver }: { takeOver: boolean }): ReactElement | null {
        const run = useDirectorHistory(projectA)[kind];
        useLayoutEffect(() => {
          if (takeOver && phase === "继任组件布局") work.push(run());
        }, [run, takeOver]);
        return takeOver && phase === "继任子组件布局" ? createElement(Child, { run }) : null;
      }
      const view = render(createElement(View, { key: "before", takeOver: false }), { wrapper });
      view.rerender(createElement(View, { key: "after", takeOver: true }));
      expect(work).toHaveLength(1);
      await act(() => Promise.all(work));
      const path = `/api/v1/projects/${projectA}/director/messages?limit=50`;
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        kind === "loadOlder" ? `${path}&cursor=${encodeURIComponent(cursor)}` : path
      ]);
      expect(client.getQueryData(queryKey)).toMatchObject(
        kind === "loadOlder" ? { pageParams: [null, cursor] } : { pages: [{ items: [user] }] }
      );
    });
  });

  it.each(["在线", "离线"] as const)("%s翻页由同项目的新订阅接管，只提交一次", async (mode) => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const response = pendingPage();
    const fetch = vi.fn<typeof globalThis.fetch>(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const work: Promise<void>[] = [];
    let start: (() => Promise<void>) | undefined;
    function View({ takeOver }: { takeOver: boolean }): null {
      const { loadOlder } = useDirectorHistory(projectA);
      useLayoutEffect(() => {
        if (takeOver) work.push(loadOlder());
        else start = loadOlder;
      }, [loadOlder, takeOver]);
      return null;
    }
    const view = render(createElement(View, { key: "before", takeOver: false }), { wrapper });
    const wasOnline = onlineManager.isOnline();
    try {
      onlineManager.setOnline(mode === "在线");
      if (!start) throw new Error("旧视图未就绪");
      work.push(start());
      if (mode === "在线") {
        await waitFor(() => {
          expect(fetch).toHaveBeenCalledTimes(1);
        });
      } else {
        expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused");
      }
      view.rerender(createElement(View, { key: "after", takeOver: true }));
      const initialSignal = fetch.mock.calls[0]?.[1]?.signal;
      await act(async () => {
        onlineManager.setOnline(true);
        response.finish(success(last));
        await Promise.all(work);
      });
      if (mode === "在线") expect(initialSignal?.aborted).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, cursor] });
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("布局交接后仅保留数据订阅，按项目策略响应重新聚焦和联网", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryDefaults(queryKey, {
      refetchOnMount: false,
      refetchOnWindowFocus: "always",
      refetchOnReconnect: "always"
    });
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(success(first)));
    vi.stubGlobal("fetch", fetch);
    function View(): null {
      useDirectorHistory(projectA);
      return null;
    }
    const view = render(createElement(View, { key: "before" }), { wrapper });
    view.rerender(createElement(View, { key: "after" }));
    const cache = client.getQueryCache();
    const query = cache.find({ queryKey });
    expect(query?.getObserversCount()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => {
      cache.onFocus();
      await query?.promise;
      cache.onOnline();
      await query?.promise;
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(query?.getObserversCount()).toBe(1);
    view.unmount();
    expect(query?.getObserversCount()).toBe(0);
  });

  it.each(["空闲", "在途", "离线暂停"] as const)(
    "父布局接手前最后一个外部订阅离开，保留子组件对%s查询的翻页",
    async (state) => {
      const queryKey = qk.directorMessages(projectA);
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      const response = pendingPage();
      const fetch = vi.fn<typeof globalThis.fetch>(() => response.promise);
      vi.stubGlobal("fetch", fetch);
      const keep = new QueryObserver(client, { queryKey, enabled: false });
      const release = keep.subscribe(vi.fn());
      const work: Promise<void>[] = [];
      function Child({ run }: { run: () => Promise<void> }): null {
        useLayoutEffect(() => {
          work.push(run());
          release();
        }, [run]);
        return null;
      }
      function Parent(): ReactElement {
        return createElement(Child, { run: useDirectorHistory(projectA).loadOlder });
      }
      const wasOnline = onlineManager.isOnline();
      try {
        if (state !== "空闲") {
          onlineManager.setOnline(state !== "离线暂停");
          const old = mount();
          work.push(old.result.current.loadOlder());
          if (state === "在途")
            await waitFor(() => {
              expect(fetch).toHaveBeenCalledTimes(1);
            });
          old.unmount();
        }
        render(createElement(Parent), { wrapper });
        await act(async () => {
          onlineManager.setOnline(true);
          response.finish(success(last));
          await Promise.all(work);
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
        expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, cursor] });
      } finally {
        release();
        onlineManager.setOnline(wasOnline);
      }
    }
  );

  it.each(["observerResultsUpdated", "observerAdded"] as const)(
    "子布局取得临时 observer 的 %s 通知中，显式取消能结束本次命令",
    async (notification) => {
      const queryKey = qk.directorMessages(projectA);
      client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
      const original = pendingPage();
      const fetch = vi.fn<typeof globalThis.fetch>(() => original.promise);
      vi.stubGlobal("fetch", fetch);
      const cache = client.getQueryCache();
      const previous = mount();
      const work = [previous.result.current.refetch()];
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      function Child({ run }: { run: () => Promise<void> }): null {
        useLayoutEffect(() => {
          const off = cache.subscribe((event) => {
            if (event.type !== notification) return;
            off();
            work.push(client.cancelQueries({ queryKey }));
          });
          work.push(run());
          off();
        }, [run]);
        return null;
      }
      function Parent(): ReactElement {
        return createElement(Child, { run: useDirectorHistory(projectA).loadOlder });
      }
      render(createElement(Parent), { wrapper });
      original.finish(success(first));
      await act(() => Promise.all(work));
      expect(work).toHaveLength(3);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(cache.find({ queryKey })?.getObserversCount()).toBe(2);
    }
  );

  it("真正卸载后调用旧命令不会重新登记 observer", async () => {
    const queryKey = qk.directorMessages(projectA);
    client.setQueryData(queryKey, { pages: [first], pageParams: [null] });
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const view = mount();
    const old = view.result.current;
    view.unmount();
    const cache = client.getQueryCache();
    const observed = vi.fn();
    const unsubscribe = cache.subscribe((event) => {
      if (event.type === "observerAdded") observed();
    });
    try {
      await act(() => Promise.all([old.loadOlder(), old.refetch()]));
      expect(observed).not.toHaveBeenCalled();
      expect(cache.find({ queryKey })?.getObserversCount()).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
