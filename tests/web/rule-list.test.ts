// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rule 列表 GET、分页链、筛选隔离和精确章节选择。
 */

import type { RuleResource } from "@narrative-maestro/shared";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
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
