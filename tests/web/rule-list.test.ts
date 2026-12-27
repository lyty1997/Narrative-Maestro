// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rule 列表 GET、分页链、筛选隔离和精确章节选择。
 */

import type { RuleResource } from "@narrative-maestro/shared";
import { onlineManager, QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError } from "../../apps/web/src/api/client.ts";
import { invalidateRuleLists } from "../../apps/web/src/api/query-cache.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  fetchRuleListPage,
  RuleListIdentityError,
  type RuleListPage
} from "../../apps/web/src/features/rules/api.ts";
import {
  projectAuthoritativeRules,
  RuleListProjectionError,
  useExactRule,
  useRuleList
} from "../../apps/web/src/features/rules/use-rule-list.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000301";
const OTHER_PROJECT = "018f0000-0000-7000-8000-000000000302";
const VOLUME = "018f0000-0000-7000-8000-000000000303";
const OTHER_VOLUME = "018f0000-0000-7000-8000-000000000304";
const REQUEST = "018f0000-0000-7000-8000-000000000305";
const TRACE = "018f0000-0000-7000-8000-000000000306";
const INTENT = "018f0000-0000-7000-8000-000000000307";
const clients = new Set<ReturnType<typeof createAppQueryClient>>();

function rule(chapter: number, projectId = PROJECT, volumeId = VOLUME): RuleResource {
  return {
    id: `018f0000-0000-7000-8000-${String(chapter).padStart(12, "0")}`,
    project_id: projectId,
    volume_id: volumeId,
    chapter_number: chapter,
    detailed_outline: `细纲 ${String(chapter)}`,
    writing_constraints: { pov: "first" },
    hook_design: { author_intents: [{ id: INTENT, kind: "suspense", summary: "留下悬念" }] },
    revision: 1
  };
}

function success(data: unknown, cursor: string | null = null, next: string | null = null): Response {
  return new Response(
    JSON.stringify({
      data,
      page: { cursor, next_cursor: next, limit: 20, has_more: next !== null },
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function appClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}

function wrapperFor(client: ReturnType<typeof createAppQueryClient>) {
  return ({ children }: PropsWithChildren): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>): Promise<unknown> =>
        operation()
    }
  });
});
afterEach(async () => {
  clients.forEach((client) => {
    client.clear();
  });
  clients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Rule cursor list", () => {
  it("精确章节规则在首次刷新中失效后被取消，不得重新交给选择器", async () => {
    const client = appClient();
    const filter = { queryKey: qk.rules(PROJECT, { chapter_number: 1 }), exact: true };
    let finish!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)]))
      .mockReturnValueOnce(held)
      .mockResolvedValueOnce(success([rule(1)]));
    vi.stubGlobal("fetch", read);
    const view = renderHook(() => useRuleList(PROJECT, { chapter_number: 1 }), {
      wrapper: wrapperFor(client)
    });
    try {
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([rule(1)]);
      });
      const refresh = view.result.current.refetch();
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await client.invalidateQueries({ ...filter, refetchType: "none" });
        await client.cancelQueries(filter);
        const result = await refresh;
        expect(result.isSuccess).toBe(false);
        expect(result.data).toBeUndefined();
      });
      expect(view.result.current.readCurrentRules()).toBeUndefined();
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([]);
      });
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.readCurrentRules()).toEqual([rule(1)]);
      });
    } finally {
      finish(success([]));
      view.unmount();
    }
  });

  it("临时翻页失败后再显式失效，立即撤销原规则前缀", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(success([rule(1)], null, "next"))
        .mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }))
    );
    const client = appClient();
    const view = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([rule(1)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.isFetchNextPageError).toBe(true);
      });
      expect(view.result.current.rules).toEqual([rule(1)]);
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.rules(PROJECT), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([]);
      });
      expect(view.result.current.readCurrentRules()).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it("规则缓存已失效但未重读时不得作为当前规则提供给选择器", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)]))
      .mockResolvedValueOnce(success([rule(2)]));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const view = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([rule(1)]);
      });
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.rules(PROJECT), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([]);
        expect(view.result.current.isSuccess).toBe(false);
        expect(view.result.current.isError).toBe(true);
      });
      expect(view.result.current.readCurrentRules()).toBeUndefined();
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([rule(2)]);
      });
    } finally {
      view.unmount();
    }
  });

  it.each(["在途失效并重读", "在途失效不重读", "提交前失效"] as const)(
    "规则首页%s 不能把旧规则交给工作台",
    async (phase) => {
      let finish!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const read = vi
        .fn()
        .mockReturnValueOnce(held)
        .mockResolvedValueOnce(success([rule(2)]));
      vi.stubGlobal("fetch", read);
      const client = appClient();
      const key = qk.rules(PROJECT);
      const view = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
      try {
        await waitFor(() => {
          expect(read).toHaveBeenCalledTimes(1);
        });
        let invalidation: Promise<void> | undefined;
        if (phase === "提交前失效") {
          const query = client.getQueryCache().find({ queryKey: key, exact: true });
          if (!query) throw new Error("缺少在途规则列表");
          const commit = query.setData.bind(query);
          vi.spyOn(query, "setData").mockImplementationOnce((data, options) => {
            invalidation = client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
            return commit(data, options);
          });
        } else {
          act(() => {
            invalidation = client.invalidateQueries({
              queryKey: key,
              exact: true,
              ...(phase === "在途失效不重读" ? { refetchType: "none" as const } : {})
            });
          });
        }
        await act(async () => {
          finish(success([rule(1)]));
          await invalidation;
        });
        await waitFor(() => {
          expect(view.result.current.isError).toBe(true);
        });
        expect(view.result.current.readCurrentRules()).toBeUndefined();
        expect(client.getQueryData(key)).toBeUndefined();
        await act(async () => {
          await view.result.current.refetch();
        });
        await waitFor(() => {
          expect(view.result.current.readCurrentRules()).toEqual([rule(2)]);
        });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        finish(success([rule(1)]));
        view.unmount();
      }
    }
  );

  it.each([false, true])("子布局显式刷新只发一次 GET，已有缓存过期=%s", async (stale) => {
    const client = appClient();
    const page = {
      scope: { projectId: PROJECT, chapterNumber: null, volumeId: null },
      cursor: null,
      next_cursor: null,
      items: [rule(1)]
    };
    client.setQueryData(
      qk.rules(PROJECT),
      { pages: [page], pageParams: [null] },
      { updatedAt: stale ? 1 : Date.now() }
    );
    const read = vi.fn(() => Promise.resolve(success([rule(2)])));
    vi.stubGlobal("fetch", read);
    const results: Promise<unknown>[] = [];
    function Child({ refresh }: { refresh: ReturnType<typeof useRuleList>["refetch"] }): null {
      useLayoutEffect(() => {
        results.push(refresh());
      }, [refresh]);
      return null;
    }
    function List(): ReactElement {
      return createElement(Child, { refresh: useRuleList(PROJECT).refetch });
    }
    const view = render(createElement(List), { wrapper: wrapperFor(client) });
    try {
      await act(async () => {
        await expect(Promise.all(results)).resolves.toMatchObject([{ data: [rule(2)] }]);
      });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it("翻页成功通知内可沿新游标继续，第三页在该调用结算时已提交", async () => {
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      const cursor = new URL(input, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      const chapter = cursor === null ? 1 : cursor === "b" ? 2 : 3;
      return Promise.resolve(success([rule(chapter)], cursor, [null, "b", "c"][chapter] ?? null));
    });
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.hasNextPage).toBe(true);
    });
    const key = qk.rules(PROJECT);
    let followup: Promise<void> | undefined;
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const data = client.getQueryData<{ pages: RuleListPage[] }>(key);
      if (data?.pages.at(-1)?.next_cursor === "c") followup = result.current.loadMore();
    });
    try {
      await act(async () => {
        await result.current.loadMore();
        expect(followup).toBeDefined();
        await followup;
        expect(result.current.readCurrentRules()?.map((r) => r.chapter_number)).toEqual([1, 2, 3]);
      });
      expect(cursors).toEqual([null, "b", "c"]);
    } finally {
      stop();
      unmount();
    }
  });

  it.each(["added", "observerAdded", "fetch"] as const)(
    "重建条目的 %s 通知内同步取消不会续发 GET",
    async (phase) => {
      const read = vi.fn(() => Promise.resolve(success([rule(1)])));
      vi.stubGlobal("fetch", read);
      const client = appClient();
      const filters = { queryKey: qk.rules(PROJECT), exact: true };
      const cache = client.getQueryCache();
      let cancelled: Promise<void> | undefined;
      let rebuilding = false;
      const stop = cache.subscribe((event) => {
        if (!rebuilding || cancelled || event.query !== cache.find(filters)) return;
        if (
          phase === "fetch" ? event.type === "updated" && event.action.type === "fetch" : event.type === phase
        )
          cancelled = client.cancelQueries(filters);
      });
      const first = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
      const second = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
      try {
        await waitFor(() => {
          expect(second.result.current.rules).toEqual([rule(1)]);
        });
        await act(async () => {
          client.removeQueries(filters);
          rebuilding = true;
          await first.result.current.refetch().catch((error: unknown) => {
            expect(error).toMatchObject({ name: "AbortError" });
          });
          await cancelled;
        });
        expect(cancelled).toBeDefined();
        expect(read).toHaveBeenCalledTimes(1);
        expect(cache.find(filters)?.state).toMatchObject({ data: undefined, fetchStatus: "idle" });
        expect(cache.find(filters)?.getObserversCount()).toBe(2);
        expect(first.result.current.readCurrentRules()).toBeUndefined();
        await act(async () => {
          await second.result.current.refetch();
        });
        await waitFor(() => {
          expect(first.result.current.rules).toEqual([rule(1)]);
        });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        stop();
        first.unmount();
        second.unmount();
      }
    }
  );

  it("显式刷新重建条目后，已挂载的视图继续订阅新条目", async () => {
    let chapter = 1;
    const read = vi.fn(() => Promise.resolve(success([rule(chapter)])));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const first = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    const second = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(second.result.current.rules).toEqual([rule(1)]);
    });
    try {
      act(() => {
        client.removeQueries({ queryKey: qk.rules(PROJECT), exact: true });
      });
      chapter = 2;
      await act(async () => {
        await first.result.current.refetch();
      });
      expect(first.result.current.readCurrentRules()).toEqual([rule(2)]);
      await waitFor(() => {
        expect(first.result.current.rules).toEqual([rule(2)]);
        expect(second.result.current.rules).toEqual([rule(2)]);
      });
      chapter = 3;
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.rules(PROJECT) });
      });
      await waitFor(() => {
        expect(second.result.current.rules).toEqual([rule(3)]);
      });
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      first.unmount();
      second.unmount();
    }
  });

  it("多个视图等待同一次刷新后，共用新游标的 GET 并等待它提交", async () => {
    let finishRefresh!: (response: Response) => void;
    let finishPage!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const page = new Promise<Response>((resolve) => {
      finishPage = resolve;
    });
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      const cursor = new URL(input, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      if (cursors.length === 1) return Promise.resolve(success([rule(1)], null, "old"));
      return cursor === null ? refresh : page;
    });
    const client = appClient();
    const first = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    const second = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(second.result.current.hasNextPage).toBe(true);
      });
      const refreshing = first.result.current.refetch();
      const load = (view: typeof first) =>
        view.result.current.loadMore().then(() => {
          expect(view.result.current.readCurrentRules()).toEqual([rule(1), rule(2)]);
        });
      const loading = Promise.all([load(first), load(second)]);
      await act(async () => {
        finishRefresh(success([rule(1)], null, "next"));
        await refreshing;
        finishPage(success([rule(2)], "next"));
        await loading;
      });
      expect(cursors).toEqual([null, null, "next"]);
    } finally {
      finishRefresh(success([]));
      finishPage(success([], "next"));
      first.unmount();
      second.unmount();
    }
  });

  it("显式取消前置刷新时一并结束等待该刷新的翻页命令", async () => {
    let finish!: (response: Response) => void;
    const head = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "old"))
      .mockReturnValueOnce(head)
      .mockResolvedValueOnce(success([rule(2)], "old"));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(result.current.hasNextPage).toBe(true);
      });
      const refreshing = result.current.refetch();
      const loading = result.current.loadMore();
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await client.cancelQueries({ queryKey: qk.rules(PROJECT), exact: true });
        await Promise.all([refreshing, loading]);
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(result.current.readCurrentRules()).toEqual([rule(1)]);
    } finally {
      finish(success([rule(1)]));
      unmount();
    }
  });

  it("一个视图离开即释放自己的翻页等待，仍挂载的视图能取得该页", async () => {
    let finish!: (response: Response) => void;
    const page = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockReturnValueOnce(page);
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const first = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    const second = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(second.result.current.hasNextPage).toBe(true);
      });
      let released = false;
      const leaving = first.result.current.loadMore().then(() => {
        released = true;
      });
      const remaining = second.result.current.loadMore();
      first.unmount();
      await waitFor(() => {
        expect(released).toBe(true);
      });
      expect(client.getQueryState(qk.rules(PROJECT))?.fetchStatus).toBe("fetching");
      finish(success([rule(2)], "next"));
      await act(async () => {
        await Promise.all([leaving, remaining]);
      });
      expect(second.result.current.readCurrentRules()).toEqual([rule(1), rule(2)]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      finish(success([rule(2)], "next"));
      first.unmount();
      second.unmount();
    }
  });

  it("连续两次翻页失败仍可使用已验证行，并能用原游标继续", async () => {
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      const cursor = new URL(input, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      if (cursors.length === 1) return Promise.resolve(success([rule(1)], null, "next"));
      if (cursors.length <= 3) return Promise.resolve(new Response("Bad gateway", { status: 502 }));
      return Promise.resolve(success([rule(2)], cursor));
    });
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.readCurrentRules()).toHaveLength(1);
    });
    for (let retry = 0; retry < 2; retry++) {
      await act(() => result.current.loadMore());
      expect(result.current.readCurrentRules()?.map((item) => item.chapter_number)).toEqual([1]);
    }
    await act(() => result.current.loadMore());
    expect(result.current.readCurrentRules()?.map((item) => item.chapter_number)).toEqual([1, 2]);
    expect(cursors).toEqual([null, "next", "next", "next"]);
    unmount();
  });

  it("翻页期间显式失效即使随后返回 500，也不能恢复旧前缀的权威性", async () => {
    let finishPage!: (response: Response) => void;
    const pendingPage = new Promise<Response>((resolve) => {
      finishPage = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockReturnValueOnce(pendingPage);
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(result.current.readCurrentRules()).toHaveLength(1);
      });
      let loading!: Promise<void>;
      act(() => {
        loading = result.current.loadMore();
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.rules(PROJECT), exact: true, refetchType: "none" });
        finishPage(
          new Response(
            JSON.stringify({
              error_code: "system.unknown",
              params: {},
              request_id: REQUEST,
              trace_id: TRACE
            }),
            { status: 500, headers: { "content-type": "application/json" } }
          )
        );
        await loading;
      });
      expect(result.current.readCurrentRules()).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it.each(["显式失效", "替换缓存"])(
    "翻页期间%s，成功的迟到页也不能恢复旧行，重试须从首页开始",
    async (change) => {
      let finishPage!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finishPage = resolve;
      });
      const cursors: (string | null)[] = [];
      vi.stubGlobal("fetch", (input: string) => {
        const cursor = new URL(input, "http://test").searchParams.get("cursor");
        cursors.push(cursor);
        if (cursors.length === 1) return Promise.resolve(success([rule(1)], null, "old"));
        if (cursors.length === 2) return pending;
        if (cursors.length === 3) return Promise.resolve(new Response("Server error", { status: 500 }));
        return Promise.resolve(
          cursor === null ? success([rule(3)], null, "new") : success([rule(4)], cursor)
        );
      });
      const client = appClient();
      const key = qk.rules(PROJECT);
      const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
      try {
        await waitFor(() => {
          expect(result.current.readCurrentRules()).toEqual([rule(1)]);
        });
        const loading = result.current.loadMore();
        await waitFor(() => {
          expect(cursors).toEqual([null, "old"]);
        });
        await act(async () => {
          if (change === "显式失效")
            await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
          else {
            const data = client.getQueryData<InfiniteData<RuleListPage>>(key);
            if (!data) throw new Error("缺少首页");
            client.setQueryData(key, { ...data });
          }
          finishPage(success([rule(2)], "old", "stale"));
          await loading;
        });
        expect.soft(result.current.readCurrentRules()).toBeUndefined();
        expect.soft(client.getQueryData<{ pages: RuleListPage[] }>(key)?.pages).toHaveLength(1);
        await act(() => result.current.loadMore());
        expect.soft(result.current.readCurrentRules()).toBeUndefined();
        expect.soft(cursors).toEqual([null, "old", null]);
        await act(() => result.current.loadMore());
        expect(cursors).toEqual([null, "old", null, null, "new"]);
        expect(result.current.readCurrentRules()).toEqual([rule(3), rule(4)]);
      } finally {
        unmount();
      }
    }
  );

  it.each([false, true])("取消翻页后仅保留未失效的首页，显式失效=%s", async (invalidate) => {
    const client = appClient();
    const key = qk.rules(PROJECT);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => {
                reject(new DOMException("取消", "AbortError"));
              },
              { once: true }
            );
          })
      );
    vi.stubGlobal("fetch", fetchMock);
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(result.current.readCurrentRules()).toEqual([rule(1)]);
      });
      const loading = result.current.loadMore();
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        if (invalidate) await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
        await client.cancelQueries({ queryKey: key, exact: true });
        await loading;
      });
      expect(result.current.readCurrentRules()).toEqual(invalidate ? undefined : [rule(1)]);
    } finally {
      unmount();
    }
  });

  it.each(["请求开始时替换", "响应兑现时失效"])("下一页%s，不能再提交旧前缀", async (change) => {
    const client = appClient();
    const key = qk.rules(PROJECT);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(success([rule(1)], null, "next"))
        .mockResolvedValueOnce(success([rule(2)], "next"))
    );
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.readCurrentRules()).toEqual([rule(1)]);
    });
    let changed: Promise<void> | undefined;
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch") {
        if (change === "请求开始时替换") {
          // TanStack 已经选定前缀，queryFn 尚未开始。
          const data = client.getQueryData<InfiniteData<RuleListPage>>(key);
          if (!data) throw new Error("缺少首页");
          client.setQueryData(key, {
            ...data,
            pages: data.pages.map((page) => ({ ...page, items: [{ ...rule(1), revision: 2 }] }))
          });
          changed = Promise.resolve();
        } else {
          // 在 Query 开始等待请求之前登记，覆盖响应已解析但还没有 setData 的窗口。
          changed = event.query.promise?.then(() =>
            client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" })
          );
        }
      }
    });
    try {
      await act(async () => {
        await result.current.loadMore();
        await changed;
      });
      expect(changed).toBeDefined();
      expect(result.current.readCurrentRules()).toBeUndefined();
      expect(client.getQueryData<{ pages: RuleListPage[] }>(key)?.pages).toHaveLength(1);
    } finally {
      stop();
      unmount();
    }
  });

  it("跨页乱序不得提交到缓存，随后刷新必须暴露本次 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(3)], null, "next"))
      .mockResolvedValueOnce(success([rule(2)], "next"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error_code: "project.not_found",
            params: {},
            request_id: REQUEST,
            trace_id: TRACE
          }),
          { status: 404, headers: { "content-type": "application/json" } }
        )
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.hasNextPage).toBe(true);
    });
    const key = qk.rules(PROJECT);
    const first = client.getQueryData(key);
    await act(() => result.current.loadMore());
    await waitFor(() => {
      expect(result.current.error).toBeInstanceOf(RuleListProjectionError);
    });
    expect.soft(client.getQueryData(key)).toBe(first);
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => {
      expect(result.current.error).toMatchObject({ errorCode: "project.not_found" });
    });
    expect(result.current.error).toBe(client.getQueryState(key)?.error);
    unmount();
  });

  it("旧筛选的翻页和重读命令在 A→B→A 后也不再发送请求", async () => {
    const reads = vi.fn((url: string) => {
      const params = new URL(url, "http://test").searchParams;
      const cursor = params.get("cursor");
      return Promise.resolve(
        success(
          [rule(cursor ? 2 : 1, PROJECT, params.get("volume_id") ?? VOLUME)],
          cursor,
          cursor ? null : "next"
        )
      );
    });
    vi.stubGlobal("fetch", reads);
    const client = appClient();
    const view = renderHook((volume_id: string) => useRuleList(PROJECT, { volume_id }), {
      initialProps: VOLUME,
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(view.result.current.hasNextPage).toBe(true);
    });
    const stale = view.result.current;
    for (const volume of [OTHER_VOLUME, VOLUME]) {
      view.rerender(volume);
      await waitFor(() => {
        expect(view.result.current.rules[0]?.volume_id).toBe(volume);
      });
      const count = reads.mock.calls.length;
      await act(async () => {
        await stale.loadMore();
        await stale.refetch().catch((error: unknown) => {
          expect(error).toMatchObject({ name: "AbortError" });
        });
      });
      expect.soft(reads).toHaveBeenCalledTimes(count);
    }
    await act(() => view.result.current.loadMore());
    await waitFor(() => {
      expect(view.result.current.rules).toHaveLength(2);
    });
    view.unmount();
  });

  it("离线失效等待活动读取实际成功，取消等待不得在重连时续发", async () => {
    const reads = vi
      .fn()
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(success([rule(1)]));
    vi.stubGlobal("fetch", reads);
    const client = appClient();
    const view = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    const key = qk.rules(PROJECT);
    const abort = new AbortController();
    try {
      await waitFor(() => {
        expect(view.result.current.isSuccess).toBe(true);
      });
      onlineManager.setOnline(false);
      let refreshed = false;
      const refresh = invalidateRuleLists(client, PROJECT, abort.signal).then(() => {
        refreshed = true;
      });
      await waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
      });
      expect.soft(refreshed).toBe(false);
      expect(reads).toHaveBeenCalledTimes(1);
      await act(async () => {
        onlineManager.setOnline(true);
        await refresh;
      });
      await waitFor(() => {
        expect(view.result.current.rules).toEqual([rule(1)]);
      });
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      onlineManager.setOnline(false);
      const cancelled = invalidateRuleLists(client, PROJECT, abort.signal);
      await waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
      });
      abort.abort();
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      abort.abort();
      view.unmount();
      onlineManager.setOnline(true);
    }
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("四种筛选生成对应 HTTP query；服务端 cursor 原样传递", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(success([rule(3)])));
    vi.stubGlobal("fetch", fetchMock);
    const context = { signal: new AbortController().signal, traceId: TRACE };
    for (const filters of [
      {},
      { chapter_number: 3 },
      { volume_id: VOLUME },
      { chapter_number: 3, volume_id: VOLUME }
    ]) {
      const result = await fetchRuleListPage({ project_id: PROJECT, limit: 20, ...filters }, context);
      expect(result.items).toEqual([rule(3)]);
    }
    const queries = fetchMock.mock.calls.map(
      (args: unknown[]) => new URL(String(args[0]), "http://test").searchParams
    );
    expect(
      queries.map((query) => [query.get("chapter_number"), query.get("volume_id"), query.get("limit")])
    ).toEqual([
      [null, null, "20"],
      ["3", null, "20"],
      [null, VOLUME, "20"],
      ["3", VOLUME, "20"]
    ]);
    fetchMock.mockImplementationOnce(() => Promise.resolve(success([rule(4)], "opaque+/=值")));
    await fetchRuleListPage({ project_id: PROJECT, limit: 20, cursor: "opaque+/=值" }, context);
    const last = fetchMock.mock.calls.at(-1);
    expect(new URL(String(last?.[0]), "http://test").searchParams.get("cursor")).toBe("opaque+/=值");
  });

  it("非法筛选零 fetch；错误项目、卷或意图结构不进入权威结果", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(() => qk.rules(PROJECT, { chapter_number: 0 })).toThrow();
    expect(() => qk.rules(PROJECT, { volume_id: "bad" })).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(success([rule(1, OTHER_PROJECT)]));
    fetchMock.mockResolvedValueOnce(success([rule(1, PROJECT, OTHER_VOLUME)]));
    fetchMock.mockResolvedValueOnce(
      success([{ ...rule(1), hook_design: { author_intents: [{ id: INTENT, kind: "bad", summary: "x" }] } }])
    );
    const context = { signal: new AbortController().signal, traceId: TRACE };
    await expect(fetchRuleListPage({ project_id: PROJECT, limit: 20 }, context)).rejects.toBeInstanceOf(
      RuleListIdentityError
    );
    await expect(
      fetchRuleListPage({ project_id: PROJECT, limit: 20, volume_id: VOLUME }, context)
    ).rejects.toBeInstanceOf(RuleListIdentityError);
    await expect(fetchRuleListPage({ project_id: PROJECT, limit: 20 }, context)).rejects.toBeInstanceOf(
      ApiClientContractError
    );
  });

  it("请求发出后调用方修改对象，不能让其他项目的响应冒充原筛选", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal("fetch", fetchMock);
    const input: { project_id: string; limit: 20 } = { project_id: PROJECT, limit: 20 };
    const result = fetchRuleListPage(input, { signal: new AbortController().signal, traceId: TRACE });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    input.project_id = OTHER_PROJECT;
    resolveResponse?.(success([rule(1, OTHER_PROJECT)]));
    await expect(result).rejects.toBeInstanceOf(RuleListIdentityError);
  });

  it("同号跨卷只筛章号可以有两份安排，指定了卷仍要唯一", () => {
    const scope = { projectId: PROJECT, chapterNumber: 1, volumeId: null };
    const entries = [rule(1), { ...rule(1, PROJECT, OTHER_VOLUME), id: rule(2).id }];
    const page = { scope, items: entries, cursor: null, next_cursor: null };
    expect(projectAuthoritativeRules({ pages: [page], pageParams: [null] }, scope)).toEqual(entries);
    const one = { ...scope, volumeId: VOLUME };
    expect(() =>
      projectAuthoritativeRules(
        {
          pages: [{ ...page, scope: one, items: [rule(1), { ...rule(1), id: rule(2).id }] }],
          pageParams: [null]
        },
        one
      )
    ).toThrow(RuleListProjectionError);
  });
  it("投影保持后端顺序并拒绝重复、乱序、断链或跨筛选页", () => {
    const scope = { projectId: PROJECT, chapterNumber: null, volumeId: null };
    const first: RuleListPage = { scope, items: [rule(1), rule(2)], cursor: null, next_cursor: "next" };
    const second: RuleListPage = { scope, items: [rule(3)], cursor: "next", next_cursor: null };
    expect(projectAuthoritativeRules({ pages: [first, second], pageParams: [null, "next"] }, scope)).toEqual([
      rule(1),
      rule(2),
      rule(3)
    ]);
    expect(() =>
      projectAuthoritativeRules(
        { pages: [first, { ...second, items: [rule(1)] }], pageParams: [null, "next"] },
        scope
      )
    ).toThrow(RuleListProjectionError);
    expect(() =>
      projectAuthoritativeRules(
        { pages: [first, { ...second, cursor: "wrong" }], pageParams: [null, "next"] },
        scope
      )
    ).toThrow(RuleListProjectionError);
    expect(() =>
      projectAuthoritativeRules(
        {
          pages: [first, { ...second, scope: { ...scope, projectId: OTHER_PROJECT } }],
          pageParams: [null, "next"]
        },
        scope
      )
    ).toThrow(RuleListProjectionError);
  });

  it("切换筛选与项目时不显示旧 rows、不沿用旧 cursor", async () => {
    let resolveNew: ((response: Response) => void) | undefined;
    let resolveFilter: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      resolveNew = resolve;
    });
    const filtered = new Promise<Response>((resolve) => {
      resolveFilter = resolve;
    });
    const fetchMock = vi.fn((url: string) => {
      const parsed = new URL(url, "http://test");
      if (parsed.pathname.includes(OTHER_PROJECT)) return pending;
      if (parsed.searchParams.get("chapter_number") === "3") return filtered;
      if (parsed.searchParams.get("cursor") === "next") return Promise.resolve(success([rule(2)], "next"));
      return Promise.resolve(success([rule(1)], null, "next"));
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, rerender, unmount } = renderHook<
      ReturnType<typeof useRuleList>,
      { projectId: string; chapterNumber: number | null }
    >(({ projectId, chapterNumber }) => useRuleList(projectId, { chapter_number: chapterNumber }), {
      initialProps: { projectId: PROJECT, chapterNumber: null },
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1]);
    });
    await act(async () => {
      await result.current.loadMore();
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1, 2]);
    });
    rerender({ projectId: PROJECT, chapterNumber: 3 });
    expect(result.current.rules).toEqual([]);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    expect(new URL(String(fetchMock.mock.calls[2]?.[0]), "http://test").searchParams.has("cursor")).toBe(
      false
    );
    expect(
      new URL(String(fetchMock.mock.calls[2]?.[0]), "http://test").searchParams.get("chapter_number")
    ).toBe("3");
    act(() => {
      resolveFilter?.(success([rule(3)]));
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([3]);
    });
    rerender({ projectId: OTHER_PROJECT, chapterNumber: null });
    expect(result.current.rules).toEqual([]);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    expect(new URL(String(fetchMock.mock.calls[3]?.[0]), "http://test").searchParams.has("cursor")).toBe(
      false
    );
    act(() => {
      resolveNew?.(success([rule(3, OTHER_PROJECT)]));
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([3]);
    });
    unmount();
  });

  it("精确 chapter/volume selector 复用同一 list key 和服务器返回的真实 Rule", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(success([rule(3)])));
    const client = appClient();
    const { result, unmount } = renderHook(() => useExactRule(PROJECT, 3, VOLUME), {
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(result.current.rule).toEqual(rule(3));
    });
    expect(client.getQueryData(qk.rules(PROJECT, { chapter_number: 3, volume_id: VOLUME }))).toBeDefined();
    unmount();
  });

  it("旧筛选的下一页迟到时不会污染已切换的新项目", async () => {
    let resolveOld: ((response: Response) => void) | undefined;
    let resolveNew: ((response: Response) => void) | undefined;
    const oldPage = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    const newPage = new Promise<Response>((resolve) => {
      resolveNew = resolve;
    });
    const fetchMock = vi.fn((url: string) => {
      const parsed = new URL(url, "http://test");
      if (parsed.pathname.includes(OTHER_PROJECT)) return newPage;
      if (parsed.searchParams.get("cursor") === "next") return oldPage;
      return Promise.resolve(success([rule(1)], null, "next"));
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, rerender, unmount } = renderHook(
      ({ projectId }: { projectId: string }) => useRuleList(projectId),
      {
        initialProps: { projectId: PROJECT },
        wrapper: wrapperFor(client)
      }
    );
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1]);
    });
    let loading = Promise.resolve();
    act(() => {
      loading = result.current.loadMore();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    rerender({ projectId: OTHER_PROJECT });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    act(() => {
      resolveNew?.(success([rule(3, OTHER_PROJECT)]));
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([3]);
    });
    act(() => {
      resolveOld?.(success([rule(2)], "next"));
    });
    await act(async () => {
      await loading;
    });
    expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([3]);
    unmount();
  });

  it("当前筛选的响应损坏后不能把缓存旧行继续暴露为权威结果", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockResolvedValueOnce(
        success([
          { ...rule(1), hook_design: { author_intents: [{ id: INTENT, kind: "bad", summary: "x" }] } }
        ])
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.rules).toHaveLength(1);
    });
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(result.current.rules).toEqual([]);
    expect(result.current.hasNextPage).toBe(false);
    await act(async () => {
      await result.current.loadMore();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("刷新响应损坏时并发加载下一页不得复活旧页", async () => {
    let finishRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockReturnValueOnce(refreshResponse)
      .mockResolvedValueOnce(success([rule(2)], "next"));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1]);
    });

    let refreshing = Promise.resolve();
    act(() => {
      refreshing = result.current.refetch().then(() => undefined);
    });
    await waitFor(() => {
      expect(result.current.isFetching).toBe(true);
    });
    let loading = Promise.resolve();
    act(() => {
      loading = result.current.loadMore();
    });
    act(() => {
      finishRefresh?.(
        success([
          { ...rule(1), hook_design: { author_intents: [{ id: INTENT, kind: "bad", summary: "x" }] } }
        ])
      );
    });
    await act(async () => {
      await Promise.all([refreshing, loading]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(result.current.rules).toEqual([]);
    expect(result.current.hasNextPage).toBe(false);
    unmount();
  });

  it("同一事件内刚启动刷新就翻页，不得取消刷新并复活旧 cursor", async () => {
    let finishRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "old"))
      .mockReturnValueOnce(refreshResponse)
      .mockResolvedValueOnce(success([rule(2)], "old"));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1]);
    });
    let refreshing = Promise.resolve();
    let loading = Promise.resolve();
    act(() => {
      refreshing = client.invalidateQueries({ queryKey: qk.rules(PROJECT) });
      loading = result.current.loadMore();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    act(() => {
      finishRefresh?.(
        success([
          { ...rule(1), hook_design: { author_intents: [{ id: INTENT, kind: "bad", summary: "x" }] } }
        ])
      );
    });
    await act(async () => {
      await Promise.all([refreshing, loading]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(result.current.rules).toEqual([]);
    unmount();
  });

  it("两个消费者在重绘前同时翻页时合并同一请求", async () => {
    let finishPage: ((response: Response) => void) | undefined;
    const nextPage = new Promise<Response>((resolve) => {
      finishPage = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "next"))
      .mockReturnValue(nextPage);
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const first = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    const second = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(first.result.current.rules).toHaveLength(1);
      expect(second.result.current.rules).toHaveLength(1);
    });
    let firstLoad = Promise.resolve();
    let secondLoad = Promise.resolve();
    act(() => {
      firstLoad = first.result.current.loadMore();
      secondLoad = second.result.current.loadMore();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    act(() => {
      finishPage?.(success([rule(2)], "next"));
    });
    await act(async () => {
      await Promise.all([firstLoad, secondLoad]);
    });
    await waitFor(() => {
      expect(first.result.current.rules.map((entry) => entry.chapter_number)).toEqual([1, 2]);
      expect(second.result.current.rules.map((entry) => entry.chapter_number)).toEqual([1, 2]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    first.unmount();
    second.unmount();
  });

  it.each([
    { next: "fresh", expectedCalls: 3, chapters: [1, 2, 3] },
    { next: null, expectedCalls: 2, chapters: [1, 2] }
  ])("并发刷新后翻页只使用新 cursor（next=$next）", async ({ next, expectedCalls, chapters }) => {
    let finishRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([rule(1)], null, "old"))
      .mockReturnValueOnce(refreshResponse)
      .mockResolvedValueOnce(success([rule(3)], "fresh"));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, unmount } = renderHook(() => useRuleList(PROJECT), { wrapper: wrapperFor(client) });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual([1]);
    });
    let refreshing = Promise.resolve();
    act(() => {
      refreshing = result.current.refetch().then(() => undefined);
    });
    await waitFor(() => {
      expect(result.current.isFetching).toBe(true);
    });
    let loading = Promise.resolve();
    act(() => {
      loading = result.current.loadMore();
    });
    act(() => {
      finishRefresh?.(success([rule(1), rule(2)], null, next));
    });
    await act(async () => {
      await Promise.all([refreshing, loading]);
    });
    await waitFor(() => {
      expect(result.current.rules.map((entry) => entry.chapter_number)).toEqual(chapters);
    });
    expect(fetchMock).toHaveBeenCalledTimes(expectedCalls);
    if (next !== null) {
      expect(new URL(String(fetchMock.mock.calls[2]?.[0]), "http://test").searchParams.get("cursor")).toBe(
        "fresh"
      );
    }
    unmount();
  });
});
