// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用分页 GET 与真实 QueryClient 验证历史顺序、跨页配对、失败证据及项目缓存隔离。
 */

import type { DirectorMessageResource } from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import {
  createElement,
  StrictMode,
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
});
