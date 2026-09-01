// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Project cursor GET、权威多页投影与 useInfiniteQuery 加载生命周期。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectSummary } from "@narrative-maestro/shared";

import { SessionQueryClientProvider } from "../../apps/web/app/providers.tsx";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { PROJECT_LIST_PAGE_SIZE } from "../../apps/web/src/api/query-options.ts";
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

    await waitFor(() => {
      expect(view.result.current.isSuccess).toBe(true);
    });
    const loadMoreBeforeRefetchRender = view.result.current.loadMore;

    let backgroundRefetch: ReturnType<typeof view.result.current.refetch> | undefined;
    act(() => {
      backgroundRefetch = view.result.current.refetch();
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    let load: Promise<void> | undefined;
    act(() => {
      load = loadMoreBeforeRefetchRender();
    });
    if (backgroundRefetch === undefined || load === undefined) {
      throw new Error("Project list 竞态测试 promise 未初始化");
    }
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(`/api/v1/projects?limit=20&cursor=${CURSOR_2}`);

    await act(async () => {
      backgroundPage.resolve(successEnvelope([project(1)], null, CURSOR_2));
      secondPage.resolve(successEnvelope([project(2)], CURSOR_2, null));
      await Promise.all([backgroundRefetch, load]);
    });
    await waitFor(() => {
      expect(view.result.current.projects).toEqual([project(1), project(2)]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    view.unmount();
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
