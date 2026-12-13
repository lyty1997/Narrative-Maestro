// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节 GET、项目游标链与列表视图的并发及失效边界。
 */

import type { ChapterSummary } from "@narrative-maestro/shared";
import { QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { CHAPTER_LIST_PAGE_SIZE, type ChapterListPageRequest } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  ChapterListIdentityError,
  fetchChapterListPage,
  type ChapterListPage
} from "../../apps/web/src/features/chapters/api.ts";
import {
  ChapterListProjectionError,
  projectAuthoritativeChapters,
  useChapterList
} from "../../apps/web/src/features/chapters/use-chapter-list.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000301";
const OTHER_PROJECT = "018f0000-0000-7000-8000-000000000302";
const VOLUME = "018f0000-0000-7000-8000-000000000303";
const REQUEST = "018f0000-0000-7000-8000-000000000305";
const TRACE = "018f0000-0000-7000-8000-000000000306";
const CONTEXT = { signal: new AbortController().signal, traceId: TRACE };
const clients = new Set<ReturnType<typeof createAppQueryClient>>();

function chapter(id: number, projectId = PROJECT, chapterNumber = id): ChapterSummary {
  return {
    id: `018f0000-0000-7000-8000-${String(id).padStart(12, "0")}`,
    project_id: projectId,
    volume_id: VOLUME,
    chapter_number: chapterNumber,
    title: id === 1 ? "最后的标题" : "最前的标题",
    status: "BACKLOG",
    draft_substate: null,
    git_ref: null,
    revision: 1,
    draft_revision: 1,
    draft_updated_at: null,
    has_unpublished_draft: false,
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z"
  };
}

function page(
  items: readonly ChapterSummary[],
  cursor: string | null,
  next: string | null,
  projectId = PROJECT
): ChapterListPage {
  return { projectId, items, cursor, next_cursor: next };
}

function success(
  data: unknown,
  cursor: string | null = null,
  next: string | null = null,
  overrides: Record<string, unknown> = {}
): Response {
  return new Response(
    JSON.stringify({
      data,
      page: {
        cursor,
        next_cursor: next,
        limit: CHAPTER_LIST_PAGE_SIZE,
        has_more: next !== null,
        ...overrides
      },
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function failure(code: string, status: number): Response {
  return new Response(
    JSON.stringify({ error_code: code, params: {}, request_id: REQUEST, trace_id: TRACE }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => operation()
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

describe("Chapter list GET", () => {
  it("空页和两页以固定 50 条读取，不解释或改写游标", async () => {
    const cursor = "opaque+/= cursor";
    const first = Array.from({ length: 50 }, (_, index) => chapter(index + 1));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(success(first, null, cursor))
      .mockResolvedValueOnce(success([chapter(51)], cursor));
    vi.stubGlobal("fetch", fetchMock);
    const request = { project_id: PROJECT, limit: CHAPTER_LIST_PAGE_SIZE } as const;
    await expect(fetchChapterListPage(request, CONTEXT)).resolves.toEqual(page([], null, null));
    await expect(fetchChapterListPage(request, CONTEXT)).resolves.toEqual(page(first, null, cursor));
    await expect(fetchChapterListPage({ ...request, cursor }, CONTEXT)).resolves.toEqual(
      page([chapter(51)], cursor, null)
    );
    const firstUrl = new URL(String(fetchMock.mock.calls[1]?.[0]), "http://test");
    const secondUrl = new URL(String(fetchMock.mock.calls[2]?.[0]), "http://test");
    expect(firstUrl.pathname).toBe(`/api/v1/projects/${PROJECT}/chapters`);
    expect([...firstUrl.searchParams.entries()]).toEqual([["limit", "50"]]);
    expect([...secondUrl.searchParams.entries()]).toEqual([
      ["limit", "50"],
      ["cursor", cursor]
    ]);
    const init = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(init).toMatchObject({ method: "GET", credentials: "include" });
    expect(new Headers(init.headers).has("Idempotency-Key")).toBe(false);
  });

  it("请求额外筛选、错误页大小或非法项目时不发 HTTP", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const request of [
      { project_id: PROJECT, limit: 50, status: "BACKLOG" },
      { project_id: PROJECT, limit: 50, volume_id: VOLUME },
      { project_id: PROJECT, limit: 20 },
      { project_id: "bad", limit: 50 },
      { project_id: PROJECT, limit: 50, cursor: "" }
    ]) {
      await expect(
        fetchChapterListPage(request as unknown as ChapterListPageRequest, CONTEXT)
      ).rejects.toMatchObject({ reason: "invalid_request" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("缺失、损坏或越权的响应及无效游标均保留错误", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1, OTHER_PROJECT)]))
      .mockResolvedValueOnce(success([{ ...chapter(1), status: "UNKNOWN" }]))
      .mockResolvedValueOnce(success([{ ...chapter(1), tenant_id: PROJECT }]))
      .mockResolvedValueOnce(success([chapter(1)], "wrong"))
      .mockResolvedValueOnce(success([chapter(1)], "old", "old"))
      .mockResolvedValueOnce(failure("request.invalid_cursor", 400));
    vi.stubGlobal("fetch", fetchMock);
    const request = { project_id: PROJECT, limit: CHAPTER_LIST_PAGE_SIZE } as const;
    await expect(fetchChapterListPage(request, CONTEXT)).rejects.toBeInstanceOf(ChapterListIdentityError);
    await expect(fetchChapterListPage(request, CONTEXT)).rejects.toBeInstanceOf(ApiClientContractError);
    await expect(fetchChapterListPage(request, CONTEXT)).rejects.toBeInstanceOf(ApiClientContractError);
    await expect(fetchChapterListPage(request, CONTEXT)).rejects.toMatchObject({
      reason: "page_cursor_mismatch"
    });
    await expect(fetchChapterListPage({ ...request, cursor: "old" }, CONTEXT)).rejects.toMatchObject({
      reason: "invalid_next_cursor"
    });
    await expect(fetchChapterListPage({ ...request, cursor: "old" }, CONTEXT)).rejects.toMatchObject({
      errorCode: "request.invalid_cursor",
      httpStatus: 400
    });
  });

  it.each([
    { draft_substate: "streaming" },
    { status: "DRAFTING", draft_substate: null },
    { git_ref: "" },
    { git_ref: "not-a-sha" }
  ])("列表也拒绝状态矛盾或版本引用无效的行 %#", async (fields) => {
    vi.stubGlobal("fetch", () => Promise.resolve(success([{ ...chapter(1), ...fields }])));
    await expect(
      fetchChapterListPage({ project_id: PROJECT, limit: CHAPTER_LIST_PAGE_SIZE }, CONTEXT)
    ).rejects.toBeInstanceOf(ApiClientContractError);
  });

  it("发送后修改原请求不能改变响应项目或游标的校验基准", async () => {
    const pending = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pending.promise)
    );
    const request: { project_id: string; limit: 50; cursor?: string } = { project_id: PROJECT, limit: 50 };
    const reading = fetchChapterListPage(request, CONTEXT);
    request.project_id = OTHER_PROJECT;
    request.cursor = "changed";
    pending.resolve(success([chapter(1)]));
    await expect(reading).resolves.toEqual(page([chapter(1)], null, null));
  });
});

describe("Chapter authoritative projection", () => {
  it("空、单页与跨页同章号按服务端顺序投影", () => {
    expect(
      projectAuthoritativeChapters({ pages: [page([], null, null)], pageParams: [null] }, PROJECT)
    ).toEqual([]);
    const rows = [chapter(1), chapter(2, PROJECT, 1), chapter(3)];
    expect(
      projectAuthoritativeChapters(
        {
          pages: [page(rows.slice(0, 2), null, "next"), page(rows.slice(2), "next", null)],
          pageParams: [null, "next"]
        },
        PROJECT
      )
    ).toEqual(rows);
  });

  it.each([
    { label: "页数与游标数不同", pages: [page([chapter(1)], null, null)], params: [] },
    {
      label: "游标断链",
      pages: [page([chapter(1)], null, "a"), page([chapter(2)], "b", null)],
      params: [null, "b"]
    },
    {
      label: "游标回环",
      pages: [page([chapter(1)], null, "a"), page([chapter(2)], "a", "a")],
      params: [null, "a"]
    },
    {
      label: "跨页重复 ID",
      pages: [page([chapter(1)], null, "a"), page([chapter(1)], "a", null)],
      params: [null, "a"]
    },
    { label: "乱序", pages: [page([chapter(2), chapter(1)], null, null)], params: [null] },
    {
      label: "项目串页",
      pages: [page([chapter(1, OTHER_PROJECT)], null, null, OTHER_PROJECT)],
      params: [null]
    }
  ])("$label 不得产生权威章节", ({ pages, params }) => {
    expect(() => projectAuthoritativeChapters({ pages, pageParams: params }, PROJECT)).toThrow(
      ChapterListProjectionError
    );
  });
});

describe("useChapterList", () => {
  it.each(["原对象", "整链重读的中间页"])("回填%s不能取得新的读取证明", async (mode) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "next"))
      .mockResolvedValueOnce(success([chapter(2)], "next"))
      .mockResolvedValueOnce(success([chapter(3)], null, "new"))
      .mockResolvedValueOnce(success([chapter(4)], "new"))
      .mockResolvedValueOnce(failure("project.not_found", 404));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const key = qk.chapters(PROJECT);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      await act(() => view.result.current.loadMore());
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(3), chapter(4)]);
      });
      const data = client.getQueryData<InfiniteData<ChapterListPage>>(key);
      if (!data) throw new Error("缺少列表");
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([]);
      });
      act(() => {
        client.setQueryData(
          key,
          mode === "原对象" ? data : { pages: data.pages.slice(0, 1), pageParams: [null] },
          { updatedAt: Date.now() + 1 }
        );
      });
      await waitFor(() => {
        expect(view.result.current.error).toMatchObject({ name: "ChapterListAuthorityError" });
      });
      expect(view.result.current.chapters).toEqual([]);
      expect(view.result.current.hasNextPage).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it.each([false, true])("取消首次刷新不能恢复失效前的章节或游标，显式失效=%s", async (invalidate) => {
    const held = deferred<Response>();
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const cursor = new URL(url, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      if (cursors.length === 1) return Promise.resolve(success([chapter(1)], null, "old"));
      if (cursors.length === 2) return held.promise;
      return Promise.resolve(
        cursor === null ? success([chapter(2)], null, "new") : success([chapter(3)], cursor)
      );
    });
    const client = appClient();
    const filter = { queryKey: qk.chapters(PROJECT), exact: true };
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      const refresh = view.result.current.refetch();
      await waitFor(() => {
        expect(cursors).toHaveLength(2);
      });
      await act(async () => {
        if (invalidate) await client.invalidateQueries({ ...filter, refetchType: "none" });
        await client.cancelQueries(filter);
        await refresh;
      });
      await waitFor(() => {
        expect(view.result.current.isFetching).toBe(false);
      });
      expect.soft(view.result.current.isSuccess).toBe(!invalidate);
      expect.soft(view.result.current.hasNextPage).toBe(!invalidate);
      expect.soft(view.result.current.chapters).toEqual(invalidate ? [] : [chapter(1)]);
      await act(() => view.result.current.loadMore());
      expect(cursors).toEqual(invalidate ? [null, null, null, "new"] : [null, null, "old"]);
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(invalidate ? 2 : 1), chapter(3)]);
      });
    } finally {
      held.resolve(success([]));
      view.unmount();
    }
  });

  it("活动条目被移除即关闭列表，刷新重建后继续接收分页与失效通知", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "old"))
      .mockResolvedValueOnce(success([chapter(2)], null, "new"))
      .mockResolvedValueOnce(success([chapter(3)], "new"));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const filter = { queryKey: qk.chapters(PROJECT), exact: true };
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      act(() => {
        client.removeQueries(filter);
      });
      expect(view.result.current.chapters).toEqual([]);
      expect(view.result.current.isSuccess).toBe(false);
      expect(view.result.current.isError).toBe(true);
      expect(view.result.current.hasNextPage).toBe(false);
      expect(client.getQueryState(filter.queryKey)).toBeUndefined();
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(2)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(2), chapter(3)]);
      });
      expect(read).toHaveBeenCalledTimes(3);
      await act(() => client.invalidateQueries({ ...filter, refetchType: "none" }));
      expect(view.result.current.chapters).toEqual([]);
    } finally {
      view.unmount();
    }
  });

  it("临时翻页失败后再显式失效，立即撤销原前缀", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(success([chapter(1)], null, "next"))
        .mockResolvedValueOnce(failure("system.unknown", 500))
    );
    const client = appClient();
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.isFetchNextPageError).toBe(true);
      });
      expect(view.result.current.chapters).toEqual([chapter(1)]);
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.chapters(PROJECT), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([]);
      });
    } finally {
      view.unmount();
    }
  });

  it.each(["在途失效并重读", "在途失效不重读", "提交前失效"] as const)(
    "首页%s 时旧数据不能进入缓存或作为当前列表",
    async (phase) => {
      const held = deferred<Response>();
      const read = vi
        .fn()
        .mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce(success([chapter(2)]));
      vi.stubGlobal("fetch", read);
      const client = appClient();
      const key = qk.chapters(PROJECT);
      const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
      try {
        await waitFor(() => {
          expect(read).toHaveBeenCalledTimes(1);
        });
        let invalidation: Promise<void> | undefined;
        if (phase === "提交前失效") {
          const query = client.getQueryCache().find({ queryKey: key, exact: true });
          if (!query) throw new Error("缺少在途章节列表");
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
          held.resolve(success([chapter(1)]));
          await invalidation;
        });
        await waitFor(() => {
          expect(view.result.current.isError).toBe(true);
        });
        expect(view.result.current.chapters).toEqual([]);
        expect(client.getQueryData(key)).toBeUndefined();
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => {
          await view.result.current.refetch();
        });
        await waitFor(() => {
          expect(view.result.current.chapters).toEqual([chapter(2)]);
        });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        held.resolve(success([chapter(1)]));
        view.unmount();
      }
    }
  );

  it("并发翻页只请求一次，并将 cursor 放在 pageParam 而非 key", async () => {
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "next"))
      .mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      let loads: Promise<void>[] = [];
      act(() => {
        loads = [view.result.current.loadMore(), view.result.current.loadMore()];
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        pending.resolve(success([chapter(2)], "next"));
        await Promise.all(loads);
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1), chapter(2)]);
      });
      expect(client.getQueryData(qk.chapters(PROJECT))).toMatchObject({ pageParams: [null, "next"] });
      expect(
        client
          .getQueryCache()
          .getAll()
          .map((entry) => entry.queryKey)
      ).toEqual([qk.chapters(PROJECT)]);
    } finally {
      view.unmount();
    }
  });

  it("切换项目时不沿用旧行或游标，迟到页及旧回调不能污染新视图", async () => {
    const oldPage = deferred<Response>();
    const newPage = deferred<Response>();
    const reads = vi.fn((input: string) => {
      const url = new URL(input, "http://test");
      if (url.pathname.includes(OTHER_PROJECT)) return newPage.promise;
      if (url.searchParams.has("cursor")) return oldPage.promise;
      return Promise.resolve(success([chapter(1)], null, "old"));
    });
    vi.stubGlobal("fetch", reads);
    const client = appClient();
    const view = renderHook((projectId: string) => useChapterList(projectId), {
      initialProps: PROJECT,
      wrapper: wrapperFor(client)
    });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      const stale = view.result.current;
      let loading!: Promise<void>;
      act(() => {
        loading = stale.loadMore();
      });
      await waitFor(() => {
        expect(reads).toHaveBeenCalledTimes(2);
      });
      view.rerender(OTHER_PROJECT);
      expect(view.result.current.chapters).toEqual([]);
      await waitFor(() => {
        expect(reads).toHaveBeenCalledTimes(3);
      });
      expect(new URL(reads.mock.calls[2]?.[0] ?? "", "http://test").searchParams.has("cursor")).toBe(false);
      act(() => {
        newPage.resolve(success([chapter(3, OTHER_PROJECT)]));
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(3, OTHER_PROJECT)]);
      });
      await act(async () => {
        oldPage.resolve(success([chapter(2)], "old"));
        await loading;
        await stale.loadMore();
      });
      expect(view.result.current.chapters).toEqual([chapter(3, OTHER_PROJECT)]);
      expect(reads).toHaveBeenCalledTimes(3);
      view.rerender(PROJECT);
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      await act(async () => {
        await stale.loadMore();
        await expect(stale.refetch()).rejects.toMatchObject({ name: "AbortError" });
      });
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });

  it("两个视图同时翻页只发一次共享请求", async () => {
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "next"))
      .mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const first = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    const second = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(first.result.current.chapters).toEqual([chapter(1)]);
        expect(second.result.current.chapters).toEqual([chapter(1)]);
      });
      let loads: Promise<void>[] = [];
      act(() => {
        loads = [first.result.current.loadMore(), second.result.current.loadMore()];
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        pending.resolve(success([chapter(2)], "next"));
        await Promise.all(loads);
      });
      await waitFor(() => {
        expect(first.result.current.chapters).toEqual([chapter(1), chapter(2)]);
        expect(second.result.current.chapters).toEqual([chapter(1), chapter(2)]);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      first.unmount();
      second.unmount();
    }
  });

  it("读取只继承公共网络重试策略", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network offline"))
      .mockResolvedValueOnce(success([chapter(1)]));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(appClient()) });
    try {
      await waitFor(
        () => {
          expect(view.result.current.chapters).toEqual([chapter(1)]);
        },
        { timeout: 4000 }
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstHeaders = new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.headers);
      const retryHeaders = new Headers((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.headers);
      expect(retryHeaders.get("X-Trace-Id")).toBe(firstHeaders.get("X-Trace-Id"));
      expect(firstHeaders.get("X-Trace-Id")).toBeTruthy();
    } finally {
      view.unmount();
    }
  });

  it.each(["invalidate", "replace"] as const)("翻页期间%s 前缀，迟到成功页不能提交", async (change) => {
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "old"))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(success([chapter(3)], null, "new"))
      .mockResolvedValueOnce(success([chapter(4)], "new"));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const key = qk.chapters(PROJECT);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      let loading!: Promise<void>;
      act(() => {
        loading = view.result.current.loadMore();
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        if (change === "invalidate")
          await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
        else {
          const cached = client.getQueryData<InfiniteData<ChapterListPage>>(key);
          if (!cached) throw new Error("缺少首页");
          client.setQueryData(key, { ...cached });
        }
        pending.resolve(success([chapter(2)], "old"));
        await loading;
      });
      expect(client.getQueryData<InfiniteData<ChapterListPage>>(key)?.pages).toHaveLength(1);
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(3), chapter(4)]);
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      view.unmount();
    }
  });

  it("已失效但未重读的缓存不能伪装成成功的空列表", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)]))
      .mockResolvedValueOnce(success([chapter(2)]));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.chapters(PROJECT), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([]);
        expect(view.result.current.isSuccess).toBe(false);
        expect(view.result.current.isError).toBe(true);
      });
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(2)]);
      });
      expect(view.result.current.isSuccess).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it("后续页临时失败保留已验证前缀；损坏的刷新响应关闭旧行", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "next"))
      .mockResolvedValueOnce(failure("system.unknown", 500))
      .mockResolvedValueOnce(success([{ ...chapter(1), status: "UNKNOWN" }]));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(appClient()) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.error).toBeInstanceOf(ApiError);
      });
      expect(view.result.current.chapters).toEqual([chapter(1)]);
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.error).toBeInstanceOf(ApiClientContractError);
      });
      expect(view.result.current.chapters).toEqual([]);
      expect(view.result.current.hasNextPage).toBe(false);
      await act(() => view.result.current.loadMore());
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });

  it.each([
    { title: "重复章节", row: chapter(3) },
    { title: "错误项目", row: chapter(2, OTHER_PROJECT) },
    { title: "乱序", row: chapter(2, PROJECT, 1) }
  ])("后续页$title 时不能提交或显示旧权威行", async ({ row }) => {
    const first = chapter(3);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([first], null, "next"))
      .mockResolvedValueOnce(success([row], "next"));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const key = qk.chapters(PROJECT);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(client) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([first]);
      });
      const original = client.getQueryData(key);
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.isError).toBe(true);
      });
      expect(view.result.current.chapters).toEqual([]);
      expect(view.result.current.hasNextPage).toBe(false);
      expect(client.getQueryData(key)).toBe(original);
    } finally {
      view.unmount();
    }
  });

  it("后续页权限失效不能继续暴露原项目或再次翻页", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success([chapter(1)], null, "next"))
      .mockResolvedValueOnce(failure("project.not_found", 404));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderHook(() => useChapterList(PROJECT), { wrapper: wrapperFor(appClient()) });
    try {
      await waitFor(() => {
        expect(view.result.current.chapters).toEqual([chapter(1)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.error).toMatchObject({ errorCode: "project.not_found" });
      });
      expect(view.result.current.chapters).toEqual([]);
      expect(view.result.current.hasNextPage).toBe(false);
      await act(() => view.result.current.loadMore());
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  });
});
