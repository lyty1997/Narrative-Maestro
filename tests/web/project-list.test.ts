// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Project cursor GET、权威多页投影与 useInfiniteQuery 加载生命周期。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import {
  Activity,
  createElement,
  StrictMode,
  useLayoutEffect,
  type PropsWithChildren,
  type ReactElement
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectSummary } from "@narrative-maestro/shared";

import { SessionQueryClientProvider } from "../../apps/web/app/providers.tsx";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  createProjectListInfiniteQueryOptions,
  PROJECT_LIST_PAGE_SIZE
} from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  fetchProjectListPage,
  ProjectListPageContractError,
  type ProjectListPage
} from "../../apps/web/src/features/projects/api.ts";
import {
  projectAuthoritativeProjects,
  ProjectListProjectionError,
  useProjectList
} from "../../apps/web/src/features/projects/use-project-list.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000001";
const TRACE_ID = "018f0000-0000-7000-8000-000000000002";
const CURSOR_2 = "eyJ2IjoxLCJwYWdlIjoyfQ";
const queryClients = new Set<ReturnType<typeof createAppQueryClient>>();

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

function project(index: number): ProjectSummary {
  return {
    id: `018f0000-0000-7000-8000-${String(index).padStart(12, "0")}`,
    title: `项目 ${index}`,
    status: "INSPIRATION",
    updated_at: `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`
  };
}

function projectPage(
  items: readonly ProjectSummary[],
  cursor: string | null,
  nextCursor: string | null
): ProjectListPage {
  return { items, cursor, next_cursor: nextCursor };
}

function successEnvelope(
  items: readonly unknown[],
  cursor: string | null,
  nextCursor: string | null,
  overrides: Readonly<Record<string, unknown>> = {}
): Response {
  return new Response(
    JSON.stringify({
      data: items,
      page: {
        cursor,
        next_cursor: nextCursor,
        limit: PROJECT_LIST_PAGE_SIZE,
        has_more: nextCursor !== null,
        ...overrides
      },
      meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
  );
}

function errorEnvelope(errorCode: string, status: number): Response {
  return new Response(
    JSON.stringify({
      error_code: errorCode,
      params: {},
      request_id: REQUEST_ID,
      trace_id: TRACE_ID
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function installWebLocks(): void {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>): Promise<unknown> =>
        operation()
    }
  });
}

function createTestQueryClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  queryClients.add(client);
  return client;
}

// 布局/交接测试需要一份已完成读取的首页。手写缓存不能替代这次提交。
async function primeProjects(client: ReturnType<typeof createAppQueryClient>, next: string): Promise<void> {
  await client.infiniteQuery(
    createProjectListInfiniteQueryOptions(() => Promise.resolve(projectPage([project(1)], null, next)))
  );
}

beforeEach(() => {
  window.localStorage.clear();
  installWebLocks();
});

afterEach(async () => {
  queryClients.forEach((client) => {
    client.clear();
  });
  queryClients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Project list typed GET", () => {
  it("从 null cursor 发起固定 20 条 GET，并把 next_cursor 原样传入下一页", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockResolvedValueOnce(successEnvelope([project(2)], CURSOR_2, null));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    const context = { signal, traceId: TRACE_ID } as const;

    await expect(fetchProjectListPage({ limit: PROJECT_LIST_PAGE_SIZE }, context)).resolves.toEqual(
      projectPage([project(1)], null, CURSOR_2)
    );
    await expect(
      fetchProjectListPage({ limit: PROJECT_LIST_PAGE_SIZE, cursor: CURSOR_2 }, context)
    ).resolves.toEqual(projectPage([project(2)], CURSOR_2, null));

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/projects?limit=20",
      expect.objectContaining({ method: "GET", credentials: "include" })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `/api/v1/projects?limit=20&cursor=${CURSOR_2}`,
      expect.objectContaining({ method: "GET", credentials: "include" })
    );
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const headers = new Headers(secondInit?.headers);
    expect(headers.has("Idempotency-Key")).toBe(false);
    expect(headers.has("X-CSRF-Token")).toBe(false);
    expect(String(fetchMock.mock.calls[1]?.[0])).not.toContain("status=");
  });

  it("空列表是带 page 的成功结果", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(successEnvelope([], null, null)));
    const context = { signal: new AbortController().signal, traceId: TRACE_ID } as const;
    await expect(fetchProjectListPage({ limit: PROJECT_LIST_PAGE_SIZE }, context)).resolves.toEqual(
      projectPage([], null, null)
    );
  });

  it("缺 page、响应 schema 损坏与 cursor 回显不符均 fail loud", async () => {
    const missingPage = new Response(
      JSON.stringify({
        data: [],
        meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
    const malformedSummary = successEnvelope(
      [{ ...project(1), tenant_id: "018f0000-0000-7000-8000-000000000099" }],
      null,
      null
    );
    const responses = [missingPage, malformedSummary, successEnvelope([], "stale-cursor", null)];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(responses.shift()))
    );
    const request = { limit: PROJECT_LIST_PAGE_SIZE } as const;
    const signal = new AbortController().signal;
    const context = { signal, traceId: TRACE_ID } as const;

    await expect(fetchProjectListPage(request, context)).rejects.toMatchObject({
      name: "ProjectListPageContractError",
      reason: "missing_page_meta"
    });
    await expect(fetchProjectListPage(request, context)).rejects.toBeInstanceOf(ApiClientContractError);
    await expect(fetchProjectListPage(request, context)).rejects.toMatchObject({
      name: "ProjectListPageContractError",
      reason: "page_cursor_mismatch"
    });
  });

  it("invalid cursor API error 与不推进的 next_cursor 保留真实失败形态", async () => {
    const responses = [
      errorEnvelope("request.invalid_cursor", 400),
      successEnvelope([project(1)], CURSOR_2, CURSOR_2)
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(responses.shift()))
    );
    const request = { limit: PROJECT_LIST_PAGE_SIZE, cursor: CURSOR_2 } as const;
    const signal = new AbortController().signal;
    const context = { signal, traceId: TRACE_ID } as const;

    const invalidCursorError = await fetchProjectListPage(request, context).catch((error: unknown) => error);
    expect(invalidCursorError).toBeInstanceOf(ApiError);
    expect(invalidCursorError).toMatchObject({
      name: "ApiError",
      errorCode: "request.invalid_cursor",
      httpStatus: 400
    });
    const stalledCursorError = await fetchProjectListPage(request, context).catch((error: unknown) => error);
    expect(stalledCursorError).toBeInstanceOf(ProjectListPageContractError);
    expect(stalledCursorError).toMatchObject({
      name: "ProjectListPageContractError",
      reason: "invalid_next_cursor"
    });
  });
});

describe("Project authoritative projection", () => {
  it("空、单页与两页都保持服务端顺序", () => {
    expect(
      projectAuthoritativeProjects({ pages: [projectPage([], null, null)], pageParams: [null] })
    ).toEqual([]);
    expect(
      projectAuthoritativeProjects({
        pages: [
          projectPage([project(1), project(2)], null, CURSOR_2),
          projectPage([project(3)], CURSOR_2, null)
        ],
        pageParams: [null, CURSOR_2]
      })
    ).toEqual([project(1), project(2), project(3)]);
  });

  it("旧 cursor、重复页与重复 project ID 不进入权威集合", () => {
    expect(() =>
      projectAuthoritativeProjects({
        pages: [projectPage([project(1)], null, CURSOR_2), projectPage([project(2)], "old", null)],
        pageParams: [null, "old"]
      })
    ).toThrow(expect.objectContaining({ reason: "invalid_page_chain" }));
    const repeatedCursor = (): readonly ProjectSummary[] =>
      projectAuthoritativeProjects({
        pages: [projectPage([project(1)], null, CURSOR_2), projectPage([project(2)], CURSOR_2, CURSOR_2)],
        pageParams: [null, CURSOR_2]
      });
    expect(repeatedCursor).toThrow(ProjectListProjectionError);
    expect(repeatedCursor).toThrow(expect.objectContaining({ reason: "repeated_cursor" }));
    expect(() =>
      projectAuthoritativeProjects({
        pages: [projectPage([project(1)], null, CURSOR_2), projectPage([project(1)], CURSOR_2, null)],
        pageParams: [null, CURSOR_2]
      })
    ).toThrow(expect.objectContaining({ reason: "duplicate_project" }));
  });
});

describe("useProjectList", () => {
  it("重复项目使第二页投影失败后撤销旧行，不能沿损坏的游标继续读取", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "next"))
      .mockResolvedValueOnce(successEnvelope([project(1)], "next", "damaged"))
      .mockResolvedValueOnce(errorEnvelope("request.invalid_cursor", 400));
    vi.stubGlobal("fetch", read);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.isError).toBe(true);
      });
      expect.soft(view.result.current.projects).toEqual([]);
      expect.soft(view.result.current.hasNextPage).toBe(false);
      await act(() => view.result.current.loadMore());
      expect(read).toHaveBeenCalledTimes(2);
      expect.soft(client.getQueryData(qk.projects())).toMatchObject({ pageParams: [null] });
      await act(async () => {
        const refresh = await view.result.current.refetch();
        expect.soft(refresh.error).toMatchObject({ errorCode: "request.invalid_cursor" });
      });
      await waitFor(() => {
        expect(view.result.current.error).toMatchObject({ errorCode: "request.invalid_cursor" });
      });
    } finally {
      view.unmount();
    }
  });

  it("未翻页的项目列表在刷新中失效后被取消，续页必须从新首页开始", async () => {
    const held = deferred<Response>();
    const read = vi
      .fn<(input: string) => Promise<Response>>()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "old"))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(successEnvelope([project(2)], null, "new"))
      .mockResolvedValueOnce(successEnvelope([project(3)], "new", null));
    vi.stubGlobal("fetch", read);
    const client = createTestQueryClient();
    const filter = { queryKey: qk.projects(), exact: true };
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.hasNextPage).toBe(true);
      });
      const refresh = view.result.current.refetch();
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await client.invalidateQueries({ ...filter, refetchType: "none" });
        await client.cancelQueries(filter);
        await refresh;
      });
      await waitFor(() => {
        expect(view.result.current.isFetching).toBe(false);
      });
      expect.soft(view.result.current.projects).toEqual([]);
      expect.soft(view.result.current.isSuccess).toBe(false);
      await act(() => view.result.current.loadMore());
      expect(read.mock.calls.slice(2).map(([url]) => url)).toEqual([
        "/api/v1/projects?limit=20",
        "/api/v1/projects?limit=20&cursor=new"
      ]);
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(2), project(3)]);
      });
    } finally {
      held.resolve(successEnvelope([], null, null));
      view.unmount();
    }
  });

  it("连续临时翻页失败保留已验证项目，可用原游标重试", async () => {
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      const cursor = new URL(input, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      if (cursors.length === 1) return Promise.resolve(successEnvelope([project(1)], null, "next"));
      if (cursors.length <= 3) return Promise.resolve(errorEnvelope("system.unknown", 500));
      return Promise.resolve(successEnvelope([project(2)], cursor, null));
    });
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1)]);
      });
      for (let retry = 0; retry < 2; retry += 1) {
        await act(() => view.result.current.loadMore());
        expect(view.result.current.projects).toEqual([project(1)]);
      }
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1), project(2)]);
      });
      expect(cursors).toEqual([null, "next", "next", "next"]);
    } finally {
      view.unmount();
    }
  });

  it("失效后权威重读即使内容与旧首页相同，也能恢复项目列表", async () => {
    const reads = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "next"))
      .mockResolvedValueOnce(errorEnvelope("system.unknown", 500))
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "next"));
    vi.stubGlobal("fetch", reads);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1)]);
      });
      await act(() => view.result.current.loadMore());
      expect(view.result.current.projects).toEqual([project(1)]);
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.projects(), exact: true });
      });
      await waitFor(() => {
        expect(view.result.current.isSuccess).toBe(true);
        expect(view.result.current.projects).toEqual([project(1)]);
      });
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });

  it("临时翻页失败后再显式失效，立即撤销原项目前缀", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(successEnvelope([project(1)], null, "next"))
        .mockResolvedValueOnce(errorEnvelope("system.unknown", 500))
    );
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1)]);
      });
      await act(() => view.result.current.loadMore());
      await waitFor(() => {
        expect(view.result.current.isFetchNextPageError).toBe(true);
      });
      expect(view.result.current.projects).toEqual([project(1)]);
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.projects(), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([]);
      });
    } finally {
      view.unmount();
    }
  });

  it("项目缓存已失效但未重读时不得作为当前列表", async () => {
    const reads = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, null))
      .mockResolvedValueOnce(successEnvelope([project(2)], null, null));
    vi.stubGlobal("fetch", reads);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1)]);
      });
      await act(async () => {
        await client.invalidateQueries({ queryKey: qk.projects(), exact: true, refetchType: "none" });
      });
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([]);
        expect(view.result.current.isSuccess).toBe(false);
        expect(view.result.current.isError).toBe(true);
      });
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(2)]);
      });
    } finally {
      view.unmount();
    }
  });

  it.each(["发送通知内", "后续页在途"] as const)(
    "项目翻页%s 失效时不能恢复旧前缀，重试从首页开始",
    async (phase) => {
      const next = deferred<Response>();
      const reads = vi.fn().mockResolvedValueOnce(successEnvelope([project(1)], null, "old"));
      if (phase === "后续页在途") reads.mockReturnValueOnce(next.promise);
      reads
        .mockResolvedValueOnce(successEnvelope([project(2)], null, "new"))
        .mockResolvedValueOnce(successEnvelope([project(3)], "new", null));
      vi.stubGlobal("fetch", reads);
      const client = createTestQueryClient();
      const key = qk.projects();
      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      const view = renderHook(useProjectList, { wrapper });
      let invalidation: Promise<void> | undefined;
      let stop = (): void => undefined;
      try {
        await waitFor(() => {
          expect(view.result.current.projects).toEqual([project(1)]);
        });
        if (phase === "发送通知内") {
          stop = client.getQueryCache().subscribe((event) => {
            if (event.type === "updated" && event.action.type === "fetch" && invalidation === undefined)
              invalidation = client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
          });
        }
        let loading!: Promise<void>;
        act(() => {
          loading = view.result.current.loadMore();
        });
        if (phase === "后续页在途") {
          await waitFor(() => {
            expect(reads).toHaveBeenCalledTimes(2);
          });
          act(() => {
            invalidation = client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
          });
        } else {
          await waitFor(() => {
            expect(invalidation).toBeDefined();
          });
        }
        stop();
        await act(async () => {
          next.resolve(successEnvelope([project(4)], "old", null));
          await invalidation;
          await loading;
        });
        await waitFor(() => {
          expect(view.result.current.projects).toEqual([]);
        });
        expect(view.result.current.isSuccess).toBe(false);
        await act(() => view.result.current.loadMore());
        await waitFor(() => {
          expect(view.result.current.projects).toEqual([project(2), project(3)]);
        });
        expect(
          reads.mock.calls.map(([url]) => new URL(String(url), "http://test").searchParams.get("cursor"))
        ).toEqual(phase === "后续页在途" ? [null, "old", null, "new"] : [null, null, "new"]);
      } finally {
        stop();
        next.resolve(successEnvelope([project(4)], "old", null));
        view.unmount();
      }
    }
  );

  it.each(["在途失效并重读", "在途失效不重读", "提交前失效"] as const)(
    "项目首页%s 不能把旧列表标为当前",
    async (phase) => {
      const head = deferred<Response>();
      const read = vi
        .fn()
        .mockReturnValueOnce(head.promise)
        .mockResolvedValueOnce(successEnvelope([project(2)], null, null));
      vi.stubGlobal("fetch", read);
      const client = createTestQueryClient();
      const key = qk.projects();
      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      const view = renderHook(useProjectList, { wrapper });
      try {
        await waitFor(() => {
          expect(read).toHaveBeenCalledTimes(1);
        });
        let invalidation: Promise<void> | undefined;
        if (phase === "提交前失效") {
          const query = client.getQueryCache().find({ queryKey: key, exact: true });
          if (!query) throw new Error("缺少在途项目列表");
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
          head.resolve(successEnvelope([project(1)], null, null));
          await invalidation;
        });
        await waitFor(() => {
          expect(view.result.current.isError).toBe(true);
        });
        expect(view.result.current.projects).toEqual([]);
        expect(client.getQueryData(key)).toBeUndefined();
        await act(async () => {
          await view.result.current.refetch();
        });
        await waitFor(() => {
          expect(view.result.current.projects).toEqual([project(2)]);
        });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        head.resolve(successEnvelope([project(1)], null, null));
        view.unmount();
      }
    }
  );

  it.each(["过期", "空", "新鲜"] as const)("布局阶段翻页先等订阅判断首页是否刷新，缓存%s", async (state) => {
    const client = createTestQueryClient();
    if (state === "过期") client.setQueryDefaults(qk.projects(), { staleTime: 0 });
    if (state !== "空") await primeProjects(client, "old");
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      const cursor = new URL(url, "http://test").searchParams.get("cursor");
      cursors.push(cursor);
      return Promise.resolve(
        cursor === null
          ? successEnvelope([project(2)], null, "fresh")
          : successEnvelope([project(cursor === "old" ? 5 : 3)], cursor, null)
      );
    });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const calls: Promise<void>[] = [];
    const view = renderHook(
      () => {
        const list = useProjectList();
        useLayoutEffect(() => {
          calls.push(list.loadMore());
        }, [list.loadMore]);
        return list;
      },
      { wrapper }
    );
    try {
      await act(() => Promise.all(calls));
      expect(calls).toHaveLength(1);
      expect(cursors).toEqual(state === "新鲜" ? ["old"] : [null, "fresh"]);
      expect(client.getQueryData(qk.projects())).toMatchObject({
        pageParams: [null, state === "新鲜" ? "old" : "fresh"]
      });
      await waitFor(() => {
        expect(view.result.current.projects).toEqual(
          state === "新鲜" ? [project(1), project(5)] : [project(2), project(3)]
        );
      });
    } finally {
      view.unmount();
    }
  });

  it.each(["StrictMode", "Activity", "取消后立即重发", "隐藏时旧回调", "恢复时取消"] as const)(
    "%s 只执行当前子组件布局登记的翻页",
    async (scenario) => {
      const client = createTestQueryClient();
      const queryKey = qk.projects();
      await primeProjects(client, "next");
      const read = vi.fn(() => Promise.resolve(successEnvelope([project(2)], "next", null)));
      vi.stubGlobal("fetch", read);
      const calls: Promise<void>[] = [];
      let ready = scenario === "StrictMode" || scenario === "取消后立即重发";
      let saved!: () => Promise<void>;
      function Child({ load }: { load: () => Promise<void> }): null {
        useLayoutEffect(() => {
          if (!ready) return;
          calls.push(load());
          if (scenario === "取消后立即重发") calls.push(client.cancelQueries({ queryKey }), load());
          if (scenario === "恢复时取消") calls.push(client.cancelQueries({ queryKey }));
        }, [load]);
        return null;
      }
      function Parent(): ReactElement {
        const { loadMore } = useProjectList();
        useLayoutEffect(() => {
          saved = loadMore;
        }, [loadMore]);
        return createElement(Child, { load: loadMore });
      }
      const content = createElement(QueryClientProvider, { client }, createElement(Parent));
      const tree = (hidden: boolean) =>
        scenario === "StrictMode"
          ? createElement(StrictMode, null, content)
          : createElement(Activity, { mode: hidden ? "hidden" : "visible", children: content });
      const view = render(tree(false));
      try {
        if (!ready) {
          view.rerender(tree(true));
          if (scenario === "隐藏时旧回调") calls.push(saved());
          else ready = true;
          view.rerender(tree(false));
        }
        await act(() => Promise.all(calls));
        const cancelled = scenario === "隐藏时旧回调" || scenario === "恢复时取消";
        expect(read).toHaveBeenCalledTimes(cancelled ? 0 : 1);
        expect(client.getQueryData(queryKey)).toMatchObject({
          pageParams: cancelled ? [null] : [null, "next"]
        });
        expect(client.getQueryCache().find({ queryKey })?.getObserversCount()).toBe(1);
      } finally {
        view.unmount();
      }
    }
  );

  it("同项目视图交接保留在途翻页，旧视图立即结束等待", async () => {
    const client = createTestQueryClient();
    const queryKey = qk.projects();
    await primeProjects(client, "next");
    const page = deferred<Response>();
    const read = vi.fn<typeof fetch>(() => page.promise);
    vi.stubGlobal("fetch", read);
    const calls: Promise<void>[] = [];
    function List(): null {
      const { loadMore } = useProjectList();
      useLayoutEffect(() => {
        calls.push(loadMore());
      }, [loadMore]);
      return null;
    }
    const tree = (key: string) =>
      createElement(QueryClientProvider, { client }, createElement(List, { key }));
    const view = render(tree("before"));
    try {
      await waitFor(() => {
        expect(read).toHaveBeenCalledOnce();
      });
      view.rerender(tree("after"));
      await calls[0];
      expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await act(async () => {
        page.resolve(successEnvelope([project(2)], "next", null));
        await Promise.all(calls);
      });
      expect(calls).toHaveLength(2);
      expect(read).toHaveBeenCalledOnce();
      expect(client.getQueryData(queryKey)).toMatchObject({ pageParams: [null, "next"] });
    } finally {
      page.resolve(successEnvelope([], "next", null));
      view.unmount();
    }
    expect(client.getQueryCache().find({ queryKey })?.getObserversCount()).toBe(0);
  });

  it.each([false, true])("Activity 隐藏只结束本视图的等待，另一视图共享首页=%s", async (shared) => {
    const client = createTestQueryClient();
    const queryKey = qk.projects();
    await primeProjects(client, "old");
    const head = deferred<Response>();
    const read = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url) => {
      const cursor = new URL(url, "http://test").searchParams.get("cursor");
      return cursor === null ? head.promise : Promise.resolve(successEnvelope([project(3)], cursor, null));
    });
    vi.stubGlobal("fetch", read);
    let list!: ReturnType<typeof useProjectList>;
    function List(): null {
      const current = useProjectList();
      useLayoutEffect(() => {
        list = current;
      });
      return null;
    }
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const tree = (hidden: boolean) =>
      createElement(Activity, { mode: hidden ? "hidden" : "visible", children: createElement(List) });
    const view = render(tree(false), { wrapper });
    const other = shared ? renderHook(useProjectList, { wrapper }) : undefined;
    try {
      const { loadMore, refetch } = list;
      const refreshing = client.invalidateQueries({ queryKey });
      const loading = loadMore();
      const waiting = other?.result.current.loadMore();
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(1);
      });
      view.rerender(tree(true));
      expect(client.getQueryCache().find({ queryKey })?.getObserversCount()).toBe(shared ? 1 : 0);
      expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(!shared);
      const settled = vi.fn();
      void loading.then(settled);
      await waitFor(() => {
        expect(settled).toHaveBeenCalledOnce();
      });
      expect(read).toHaveBeenCalledOnce();
      await act(async () => {
        const stale = loadMore();
        const staleRefresh = refetch();
        head.resolve(successEnvelope([project(2)], null, "fresh"));
        await expect(staleRefresh).rejects.toMatchObject({ name: "AbortError" });
        await Promise.all([refreshing, waiting, stale]);
      });
      expect(read.mock.calls.map(([url]) => new URL(url, "http://test").searchParams.get("cursor"))).toEqual(
        shared ? [null, "fresh"] : [null]
      );
      if (other) {
        await waitFor(() => {
          expect(other.result.current.projects).toEqual([project(2), project(3)]);
        });
      }
    } finally {
      head.resolve(successEnvelope([], null, null));
      view.unmount();
      other?.unmount();
    }
  });

  it("只继承 query policy：pre-response 网络失败重试一次后成功", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network before response"))
      .mockResolvedValueOnce(successEnvelope([], null, null))
      .mockResolvedValueOnce(successEnvelope([], null, null));
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(
      () => {
        expect(view.result.current.isSuccess).toBe(true);
      },
      { timeout: 3_000 }
    );
    expect(view.result.current.projects).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstAttemptInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const retryAttemptInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const firstOperationTraceId = new Headers(firstAttemptInit?.headers).get("X-Trace-Id");
    expect(firstOperationTraceId).not.toBeNull();
    expect(new Headers(retryAttemptInit?.headers).get("X-Trace-Id")).toBe(firstOperationTraceId);

    await act(async () => {
      await view.result.current.refetch();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const nextOperationInit = fetchMock.mock.calls[2]?.[1] as RequestInit | undefined;
    expect(new Headers(nextOperationInit?.headers).get("X-Trace-Id")).not.toBe(firstOperationTraceId);

    view.unmount();
  });

  it("HTTP 响应 schema 错误不自动 retry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        successEnvelope([{ ...project(1), tenant_id: "018f0000-0000-7000-8000-000000000099" }], null, null)
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
    });
    expect(view.result.current.error).toBeInstanceOf(ApiClientContractError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it("只公开扁平 projects，并让重复 loadMore 共享同一页请求", async () => {
    const secondPage = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockImplementationOnce(() => secondPage.promise);
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });
    expect(view.result.current.projects).toEqual([project(1)]);
    expect(view.result.current.hasNextPage).toBe(true);

    const loads: Promise<void>[] = [];
    act(() => {
      loads.push(view.result.current.loadMore(), view.result.current.loadMore());
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`/api/v1/projects?limit=20&cursor=${CURSOR_2}`);

    await act(async () => {
      secondPage.resolve(successEnvelope([project(2)], CURSOR_2, null));
      await Promise.all(loads);
    });
    await waitFor(() => {
      expect(view.result.current.projects).toEqual([project(1), project(2)]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(view.result.current.hasNextPage).toBe(false);

    view.unmount();
  });

  it("后台 refetch 期间排队一次 loadMore，并让重复点击加入同一 forward 请求", async () => {
    const backgroundPage = deferred<Response>();
    const secondPage = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockImplementationOnce(() => backgroundPage.promise)
      .mockImplementationOnce(() => secondPage.promise);
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });

    let backgroundRefetch: ReturnType<typeof view.result.current.refetch> | undefined;
    act(() => {
      backgroundRefetch = view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.isRefetching).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/projects?limit=20");

    let firstLoad: Promise<void> | undefined;
    let secondLoad: Promise<void> | undefined;
    act(() => {
      firstLoad = view.result.current.loadMore();
      secondLoad = view.result.current.loadMore();
    });
    if (backgroundRefetch === undefined || firstLoad === undefined || secondLoad === undefined) {
      throw new Error("Project list 并发测试 promise 未初始化");
    }
    const duplicateLoadsSharePromise = firstLoad === secondLoad;
    expect(fetchMock).toHaveBeenCalledTimes(2);

    act(() => {
      backgroundPage.resolve(successEnvelope([project(1)], null, CURSOR_2));
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(`/api/v1/projects?limit=20&cursor=${CURSOR_2}`);

    await act(async () => {
      secondPage.resolve(successEnvelope([project(2)], CURSOR_2, null));
      await Promise.all([backgroundRefetch, firstLoad, secondLoad]);
    });
    await waitFor(() => {
      expect(view.result.current.projects).toEqual([project(1), project(2)]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(duplicateLoadsSharePromise).toBe(true);

    view.unmount();
  });

  it("项目页成功通知内可以继续读取下一游标", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "b"))
      .mockResolvedValueOnce(successEnvelope([project(2)], "b", "c"))
      .mockResolvedValueOnce(successEnvelope([project(3)], "c", null));
    vi.stubGlobal("fetch", read);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const { result, unmount } = renderHook(useProjectList, { wrapper });
    await waitFor(() => {
      expect(result.current.hasNextPage).toBe(true);
    });
    let next: Promise<void> | undefined;
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const data = client.getQueryData<{ pages: ProjectListPage[] }>(qk.projects());
      if (data?.pages.at(-1)?.next_cursor === "c") next = result.current.loadMore();
    });
    try {
      await act(async () => {
        await result.current.loadMore();
        await next;
      });
      expect(
        read.mock.calls.map(([url]) => new URL(String(url), "http://test").searchParams.get("cursor"))
      ).toEqual([null, "b", "c"]);
      await waitFor(() => {
        expect(result.current.projects).toEqual([project(1), project(2), project(3)]);
      });
    } finally {
      stop();
      unmount();
    }
  });

  it("两个项目视图等待刷新时共用新游标读取", async () => {
    const head = deferred<Response>();
    const page = deferred<Response>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, "old"))
      .mockReturnValueOnce(head.promise)
      .mockReturnValue(page.promise);
    vi.stubGlobal("fetch", read);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const first = renderHook(useProjectList, { wrapper });
    const second = renderHook(useProjectList, { wrapper });
    try {
      await waitFor(() => {
        expect(second.result.current.hasNextPage).toBe(true);
      });
      const refreshing = first.result.current.refetch();
      await waitFor(() => {
        expect(first.result.current.isRefetching).toBe(true);
        expect(second.result.current.isRefetching).toBe(true);
      });
      const loading = [first.result.current.loadMore(), second.result.current.loadMore()];
      await act(async () => {
        head.resolve(successEnvelope([project(1)], null, "new"));
        await refreshing;
        page.resolve(successEnvelope([project(2)], "new", null));
        await Promise.all(loading);
      });
      expect(
        read.mock.calls.map(([url]) => new URL(String(url), "http://test").searchParams.get("cursor"))
      ).toEqual([null, null, "new"]);
      await waitFor(() => {
        expect(second.result.current.projects).toEqual([project(1), project(2)]);
      });
    } finally {
      head.resolve(successEnvelope([], null, null));
      page.resolve(successEnvelope([], "new", null));
      first.unmount();
      second.unmount();
    }
  });

  it("即使 loadMore 持有 refetch 前的 render 快照，也不会把 forward 请求并入后台 fetch", async () => {
    const backgroundPage = deferred<Response>();
    const secondPage = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockImplementationOnce(() => backgroundPage.promise)
      .mockImplementationOnce(() => secondPage.promise);
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    try {
      await waitFor(() => {
        expect(view.result.current.isSuccess).toBe(true);
      });
      const loadMore = view.result.current.loadMore;
      const background = view.result.current.refetch();
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      const loading = loadMore();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      backgroundPage.resolve(successEnvelope([project(1)], null, "fresh"));
      await waitFor(() => {
        expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/v1/projects?limit=20&cursor=fresh");
      });
      await act(async () => {
        secondPage.resolve(successEnvelope([project(2)], "fresh", null));
        await Promise.all([background, loading]);
      });
      await waitFor(() => {
        expect(view.result.current.projects).toEqual([project(1), project(2)]);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      backgroundPage.resolve(successEnvelope([], null, null));
      secondPage.resolve(successEnvelope([], "fresh", null));
      view.unmount();
    }
  });

  it("observer 卸载会退休排队的 loadMore，不在取消的 refetch 后续发请求", async () => {
    let backgroundSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        if (!(init?.signal instanceof AbortSignal)) {
          throw new Error("Project background refetch 缺少 AbortSignal");
        }
        const signal = init.signal;
        backgroundSignal = signal;
        return new Promise<Response>((_resolve, reject) => {
          const rejectOnAbort = (): void => {
            reject(
              signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError")
            );
          };
          if (signal.aborted) rejectOnAbort();
          else signal.addEventListener("abort", rejectOnAbort, { once: true });
        });
      })
      .mockResolvedValueOnce(successEnvelope([project(2)], CURSOR_2, null));
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });
    act(() => {
      void view.result.current.refetch();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    let queuedLoadMore: Promise<void> | undefined;
    act(() => {
      queuedLoadMore = view.result.current.loadMore();
    });
    if (queuedLoadMore === undefined) {
      throw new Error("Project list 卸载测试 promise 未初始化");
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    view.unmount();
    await queuedLoadMore;

    expect(backgroundSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.isFetching()).toBe(0);
  });

  it("session keyed-remount 不让旧 loadMore 重建已退休 QueryClient cache", async () => {
    let backgroundSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope([project(1)], null, CURSOR_2))
      .mockImplementationOnce((_input: RequestInfo | URL, init?: RequestInit) => {
        if (!(init?.signal instanceof AbortSignal)) {
          throw new Error("Project background refetch 缺少 AbortSignal");
        }
        const signal = init.signal;
        backgroundSignal = signal;
        return new Promise<Response>((_resolve, reject) => {
          const rejectOnAbort = (): void => {
            reject(
              signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError")
            );
          };
          if (signal.aborted) rejectOnAbort();
          else signal.addEventListener("abort", rejectOnAbort, { once: true });
        });
      })
      .mockResolvedValueOnce(successEnvelope([], null, null))
      .mockResolvedValueOnce(successEnvelope([project(2)], null, null));
    vi.stubGlobal("fetch", fetchMock);
    const owner = createSessionQueryClientOwner(createTestQueryClient);
    const retiredClient = owner.getSnapshot().client;
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(SessionQueryClientProvider, { owner, children });
    const view = renderHook(useProjectList, { wrapper });

    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });
    act(() => {
      void view.result.current.refetch();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    let queuedLoadMore: Promise<void> | undefined;
    act(() => {
      queuedLoadMore = view.result.current.loadMore();
    });
    if (queuedLoadMore === undefined) {
      throw new Error("Project list session 轮换测试 promise 未初始化");
    }

    act(() => {
      owner.rotateSession();
    });
    await queuedLoadMore;
    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });

    expect(backgroundSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/v1/projects?limit=20");
    expect(retiredClient.getQueryCache().find({ queryKey: qk.projects() })).toBeUndefined();

    view.unmount();
  });
});
