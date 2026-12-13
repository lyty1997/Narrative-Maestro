// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Workspace Project detail 的 typed GET、query identity、trace 与切项目隔离。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectResourceSchema, type ProjectResource } from "@narrative-maestro/shared";

import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import {
  markProjectReconciliation,
  projectReconciliationConstraintError
} from "../../apps/web/src/api/project-reconciliation.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  QueryInputContractError,
  createProjectDetailQueryOptions,
  projectDetailRequestFromQueryKey,
  type QueryOperationContext
} from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";
import { ProjectDetailContractError, fetchProjectDetail } from "../../apps/web/src/features/workspace/api.ts";
import { useProjectDetail } from "../../apps/web/src/features/workspace/use-project-detail.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000301";
const TRACE_ID = "018f0000-0000-7000-8000-000000000302";
const PROJECT_A = "018f0000-0000-7000-8000-000000000303";
const PROJECT_B = "018f0000-0000-7000-8000-000000000304";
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

function projectResource(id: string, overrides: Partial<ProjectResource> = {}): Readonly<ProjectResource> {
  return {
    id,
    title: id === PROJECT_A ? "甲项目" : "乙项目",
    template_id: "xuanhuan",
    status: "OUTLINE",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-02T00:00:00.000Z",
    ...overrides
  };
}

function successEnvelope(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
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

it("项目第二次 GET 以及直接写缓存均保留配置的 JSON 自有键", async () => {
  const client = createTestQueryClient();
  const queryKey = qk.project(PROJECT_A);
  client.setQueryData(queryKey, projectResource(PROJECT_A));
  for (const write of ["GET", "cache"] as const) {
    const config = { ["__proto__"]: { value: write }, nested: { ["__proto__"]: null } };
    const resource = projectResource(PROJECT_A, { style_config: config, model_preferences: config });
    if (write === "GET") await client.query({ queryKey, queryFn: () => resource, staleTime: 0 });
    else client.setQueryData(queryKey, resource);
    const cached = ProjectResourceSchema.parse(client.getQueryData(queryKey));
    for (const field of [cached.style_config, cached.model_preferences]) {
      expect(Object.hasOwn(field, "__proto__")).toBe(true);
      expect(field).toEqual(config);
    }
  }
});

function wrapperFor(client: ReturnType<typeof createAppQueryClient>) {
  return ({ children }: PropsWithChildren): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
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

describe("Project detail query identity", () => {
  it("只从完整 qk.project key 重建 request，畸形与 list key fail loud", () => {
    expect(projectDetailRequestFromQueryKey(qk.project(PROJECT_A))).toEqual({ project_id: PROJECT_A });
    expect(() => projectDetailRequestFromQueryKey(qk.projects())).toThrow(QueryInputContractError);
    expect(() => projectDetailRequestFromQueryKey(["projects", "detail", ""])).toThrow(
      expect.objectContaining({ reason: "malformed_query_key" })
    );
  });

  it("同一 Query.fetch 的 pre-response retry 复用 trace，显式 refetch 换新 trace", async () => {
    const traces = [TRACE_ID, "018f0000-0000-7000-8000-000000000305"] as const;
    let traceIndex = 0;
    const createTraceId = vi.fn((): string => {
      const trace = traces[traceIndex];
      traceIndex += 1;
      if (trace === undefined) throw new Error("Project detail trace factory 被额外调用");
      return trace;
    });
    const records: QueryOperationContext[] = [];
    let firstAttempt = true;
    const fetcher = vi.fn(
      (
        request: ReturnType<typeof projectDetailRequestFromQueryKey>,
        context: QueryOperationContext
      ): Promise<Readonly<ProjectResource>> => {
        expect(request).toEqual({ project_id: PROJECT_A });
        records.push(context);
        if (firstAttempt) {
          firstAttempt = false;
          return Promise.reject(new ApiPreResponseNetworkError(new TypeError("response 前断网")));
        }
        return Promise.resolve(projectResource(PROJECT_A));
      }
    );
    const client = createTestQueryClient();
    const options = createProjectDetailQueryOptions(PROJECT_A, fetcher, createTraceId);

    await expect(client.query({ ...options, retryDelay: 0 })).resolves.toEqual(projectResource(PROJECT_A));
    expect(records).toHaveLength(2);
    expect(records[0]?.traceId).toBe(TRACE_ID);
    expect(records[0]).toBe(records[1]);

    await client.invalidateQueries({ queryKey: qk.project(PROJECT_A), exact: true });
    await expect(client.query({ ...options, retryDelay: 0 })).resolves.toEqual(projectResource(PROJECT_A));
    expect(records[2]?.traceId).toBe(traces[1]);
    expect(records[2]).not.toBe(records[0]);
    expect(createTraceId).toHaveBeenCalledTimes(2);
  });
});

describe("Project detail typed GET", () => {
  it("已确认阶段约束按 session 隔离，轮换时清除旧证明", () => {
    const owner = createSessionQueryClientOwner(() => createTestQueryClient());
    const previous = owner.getSnapshot().client;
    markProjectReconciliation(previous, PROJECT_A, new Error("已确认推进"), () => false);
    expect(projectReconciliationConstraintError(previous, PROJECT_A)).toBeTruthy();
    const current = owner.rotateSession().client;
    expect(projectReconciliationConstraintError(previous, PROJECT_A)).toBeNull();
    expect(projectReconciliationConstraintError(current, PROJECT_A)).toBeNull();
  });

  it("读取开始后收到写入证明时，旧结果不得提交，后续新读才能解除约束", async () => {
    const client = createTestQueryClient();
    const old = deferred<Readonly<ProjectResource>>();
    const options = createProjectDetailQueryOptions(
      PROJECT_A,
      () => old.promise,
      () => TRACE_ID
    );
    const reading = client.query(options);
    const contradiction = new Error("与已确认推进冲突");
    const accepted = projectResource(PROJECT_A);
    markProjectReconciliation(client, PROJECT_A, contradiction, (value) => value === accepted);
    markProjectReconciliation(client, PROJECT_A, new Error("较新的对账标志"));
    old.resolve(projectResource(PROJECT_A, { status: "INSPIRATION" }));
    await expect(reading).rejects.toThrow("与已确认推进冲突");
    expect(client.getQueryData(qk.project(PROJECT_A))).toBeUndefined();
    expect(client.getQueryData(qk.projectReconciliation(PROJECT_A))).toBeTruthy();
    const fresh = createProjectDetailQueryOptions(
      PROJECT_A,
      () => Promise.resolve(accepted),
      () => TRACE_ID
    );
    await expect(client.query(fresh)).resolves.toEqual(accepted);
    expect(client.getQueryData(qk.projectReconciliation(PROJECT_A))).toBeNull();
  });

  it("项目查询工厂的非 hook 消费者也只在新读取提交后清除未确认标志", async () => {
    const client = createTestQueryClient();
    markProjectReconciliation(client, PROJECT_A, new Error("阶段未确认"));
    const pending = deferred<Readonly<ProjectResource>>();
    const options = createProjectDetailQueryOptions(
      PROJECT_A,
      () => pending.promise,
      () => TRACE_ID
    );
    const reading = client.query(options);
    expect(client.getQueryData(qk.projectReconciliation(PROJECT_A))).toBeTruthy();
    pending.resolve(projectResource(PROJECT_A));
    await reading;
    expect(client.getQueryData(qk.projectReconciliation(PROJECT_A))).toBeNull();
  });

  it("发送 exact GET/cookie/trace/signal，且不带 body、CSRF 或 Idempotency-Key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(successEnvelope(projectResource(PROJECT_A)));
    vi.stubGlobal("fetch", fetchMock);
    const abortController = new AbortController();

    const project = await fetchProjectDetail(
      { project_id: PROJECT_A },
      { signal: abortController.signal, traceId: TRACE_ID }
    );

    expect(project).toEqual(projectResource(PROJECT_A));
    expect(Object.isFrozen(project)).toBe(true);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/projects/${PROJECT_A}`,
      expect.objectContaining({ method: "GET", credentials: "include" })
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.body).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    abortController.abort();
    expect(init?.signal?.aborted).toBe(true);
    const headers = new Headers(init?.headers);
    expect(headers.get("x-trace-id")).toBe(TRACE_ID);
    expect(headers.has("x-csrf-token")).toBe(false);
    expect(headers.has("idempotency-key")).toBe(false);
  });

  it("uppercase/伪造 request 在 fetch 前失败，strict response 与错 ID 均 fail loud", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const context = { signal: new AbortController().signal, traceId: TRACE_ID } as const;

    await expect(fetchProjectDetail({ project_id: PROJECT_A.toUpperCase() }, context)).rejects.toMatchObject({
      name: "ApiClientContractError",
      reason: "invalid_request"
    });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      successEnvelope({ ...projectResource(PROJECT_A), git_repo_path: "private/repo.git" })
    );
    await expect(fetchProjectDetail({ project_id: PROJECT_A }, context)).rejects.toBeInstanceOf(
      ApiClientContractError
    );

    fetchMock.mockResolvedValueOnce(successEnvelope(projectResource(PROJECT_B)));
    await expect(fetchProjectDetail({ project_id: PROJECT_A }, context)).rejects.toBeInstanceOf(
      ProjectDetailContractError
    );
  });

  it("project.not_found 保留 404 ApiError，且不会被 query policy 自动 retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorEnvelope("project.not_found", 404));
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const options = createProjectDetailQueryOptions(PROJECT_A, fetchProjectDetail, () => TRACE_ID);

    const error = await client.query({ ...options, retryDelay: 0 }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ errorCode: "project.not_found", httpStatus: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.project(PROJECT_A))).toBeUndefined();
  });
});

describe("useProjectDetail project switch isolation", () => {
  it("A 成功后切 B，B pending/404 期间不发布 A，cache identity 仍隔离", async () => {
    const projectBResponse = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request): Promise<Response> => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (path.endsWith(PROJECT_A)) return Promise.resolve(successEnvelope(projectResource(PROJECT_A)));
      if (path.endsWith(PROJECT_B)) return projectBResponse.promise;
      return Promise.reject(new Error(`未登记 Project detail fixture：${path}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const view = renderHook(({ projectId }) => useProjectDetail(projectId), {
      initialProps: { projectId: PROJECT_A },
      wrapper: wrapperFor(client)
    });

    await waitFor(() => {
      expect(view.result.current.project?.title).toBe("甲项目");
    });
    const oldRefresh = view.result.current.refetch;
    view.rerender({ projectId: PROJECT_B });
    expect(view.result.current.isPending).toBe(true);
    expect(view.result.current.project).toBeNull();

    await act(async () => {
      projectBResponse.resolve(errorEnvelope("project.not_found", 404));
      await projectBResponse.promise;
    });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
    });
    expect(view.result.current.project).toBeNull();
    expect(client.getQueryData(qk.project(PROJECT_A))).toEqual(projectResource(PROJECT_A));
    expect(client.getQueryData(qk.project(PROJECT_B))).toBeUndefined();
    await expect(oldRefresh()).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("unmount abort 当前 signal，迟到响应不能写入 Project cache", async () => {
    const response = deferred<Response>();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return response.promise;
      })
    );
    const client = createTestQueryClient();
    const view = renderHook(() => useProjectDetail(PROJECT_A), { wrapper: wrapperFor(client) });

    await waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    view.unmount();
    expect(requestSignal?.aborted).toBe(true);
    response.resolve(successEnvelope(projectResource(PROJECT_A)));
    await response.promise;
    await Promise.resolve();
    expect(client.getQueryData(qk.project(PROJECT_A))).toBeUndefined();
  });

  it("已有成功 cache 的 background refetch 失败后停止发布旧 Project", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(successEnvelope(projectResource(PROJECT_A)))
      .mockResolvedValueOnce(errorEnvelope("system.unknown", 500));
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestQueryClient();
    const view = renderHook(() => useProjectDetail(PROJECT_A), { wrapper: wrapperFor(client) });

    await waitFor(() => {
      expect(view.result.current.project?.id).toBe(PROJECT_A);
    });
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
    });

    expect(view.result.current.project).toBeNull();
    expect(client.getQueryData(qk.project(PROJECT_A))).toEqual(projectResource(PROJECT_A));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
