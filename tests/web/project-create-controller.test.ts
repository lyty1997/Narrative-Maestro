// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Project create controller 的冻结身份、结果未知对账、表单门禁与零 optimistic 写入。
 */

import { onlineManager } from "@tanstack/query-core";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ERROR_HTTP_STATUS,
  type ErrorCode,
  type ProjectResource,
  type TemplateId
} from "@narrative-maestro/shared";

import { ApiError, type OperationIdentity } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey, type IdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import type { ProjectCreateBody } from "../../apps/web/src/features/projects/api.ts";
import {
  ProjectCreateControllerError,
  useProjectCreate
} from "../../apps/web/src/features/projects/use-project-create.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000011";
const TRACE_ID_1 = "018f0000-0000-7000-8000-000000000012";
const TRACE_ID_2 = "018f0000-0000-7000-8000-000000000013";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000014";
const KEY_1 = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000015");
const KEY_2 = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000016");
const queryClients = new Set<ReturnType<typeof createAppQueryClient>>();

type ExecuteProjectCreate = (
  body: ProjectCreateBody,
  identity: OperationIdentity
) => Promise<Readonly<ProjectResource>>;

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

function projectResource(title = "长夜将明", templateId: TemplateId = "xuanhuan"): ProjectResource {
  return {
    id: PROJECT_ID,
    title,
    template_id: templateId,
    status: "INSPIRATION",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z"
  };
}

function apiError(errorCode: ErrorCode): ApiError {
  return new ApiError({
    errorCode,
    params: {},
    httpStatus: ERROR_HTTP_STATUS[errorCode],
    requestId: REQUEST_ID,
    traceId: TRACE_ID_1
  });
}

function createTestQueryClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  queryClients.add(client);
  return client;
}

function wrapperFor(client: ReturnType<typeof createAppQueryClient>) {
  return function Wrapper({ children }: PropsWithChildren): ReactElement {
    return createElement(QueryClientProvider, { client }, children);
  };
}

function sequentialFactory<T>(values: readonly T[]): () => T {
  let index = 0;
  return () => {
    const value = values[index];
    if (value === undefined) throw new Error("测试 identity factory 已耗尽");
    index += 1;
    return value;
  };
}

afterEach(() => {
  for (const client of queryClients) client.clear();
  queryClients.clear();
});

describe("useProjectCreate", () => {
  it("double-click 共享唯一 pending attempt，成功只失效项目列表且不 optimistic 插行", async () => {
    const result = deferred<Readonly<ProjectResource>>();
    const execute = vi.fn<ExecuteProjectCreate>(() => result.promise);
    const client = createTestQueryClient();
    const existingList = {
      pages: [{ items: [], cursor: null, next_cursor: null }],
      pageParams: [null]
    } as const;
    client.setQueryData(qk.projects(), existingList);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const view = renderHook(
      () =>
        useProjectCreate({
          execute,
          createKey: () => KEY_1,
          createTraceId: () => TRACE_ID_1
        }),
      { wrapper: wrapperFor(client) }
    );

    act(() => {
      view.result.current.setTitle("  长夜将明  ");
    });
    let first: Promise<Readonly<ProjectResource> | undefined> | undefined;
    let second: Promise<Readonly<ProjectResource> | undefined> | undefined;
    act(() => {
      first = view.result.current.submit();
      second = view.result.current.submit();
    });
    if (first === undefined || second === undefined) throw new Error("submit promise 未初始化");

    expect(first).toBe(second);
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    expect(view.result.current.state.kind).toBe("submitting");
    expect(client.getQueryData(qk.projects())).toBe(existingList);
    const body = execute.mock.calls[0]?.[0];
    const identity = execute.mock.calls[0]?.[1];
    expect(body).toEqual({
      title: "长夜将明",
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: false
    });
    expect(Object.isFrozen(body)).toBe(true);
    expect(identity).toEqual({ idempotencyKey: KEY_1, traceId: TRACE_ID_1 });
    expect(Object.isFrozen(identity)).toBe(true);

    await act(async () => {
      result.resolve(projectResource());
      await first;
    });
    expect(view.result.current.state).toMatchObject({
      kind: "succeeded",
      project: { id: PROJECT_ID }
    });
    expect(invalidate.mock.calls.map(([target]) => target)).toEqual([
      { queryKey: qk.projects(), exact: true }
    ]);
    expect(client.getQueryState(qk.projects())?.isInvalidated).toBe(true);
    expect(client.getQueryData(qk.projects())).toBe(existingList);
    view.unmount();
  });

  it.each([
    ["network unknown", new TypeError("connection lost"), "network_unknown"],
    ["processing", apiError("request.idempotency_in_progress"), "processing"],
    ["retryable Gitea", apiError("gitea.unavailable"), "retryable_gitea"],
    ["system unknown", apiError("system.unknown"), "network_unknown"]
  ] as const)("%s 只能 same-key/same-body 继续", async (_label, firstError, reason) => {
    const retry = deferred<Readonly<ProjectResource>>();
    const execute = vi
      .fn<ExecuteProjectCreate>()
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(apiError("auth.csrf_invalid"))
      .mockImplementationOnce(() => retry.promise);
    const client = createTestQueryClient();
    const existingList = { pages: [{ items: [], cursor: null, next_cursor: null }], pageParams: [null] };
    client.setQueryData(qk.projects(), existingList);
    const view = renderHook(
      () =>
        useProjectCreate({
          execute,
          createKey: () => KEY_1,
          createTraceId: () => TRACE_ID_1
        }),
      { wrapper: wrapperFor(client) }
    );

    act(() => {
      view.result.current.setTitle("长夜将明");
    });
    await act(async () => {
      await view.result.current.submit();
    });
    expect(view.result.current.state).toMatchObject({ kind: "settlement_pending", reason });
    expect(client.getQueryData(qk.projects())).toBe(existingList);
    expect(() => {
      view.result.current.setTitle("另一个项目");
    }).toThrow(ProjectCreateControllerError);

    await act(async () => {
      await view.result.current.continueCreate();
    });
    expect(view.result.current.state).toMatchObject({
      kind: "settlement_pending",
      reason: "network_unknown"
    });
    let firstRetry: Promise<Readonly<ProjectResource> | undefined> | undefined;
    let secondRetry: Promise<Readonly<ProjectResource> | undefined> | undefined;
    act(() => {
      firstRetry = view.result.current.continueCreate();
      secondRetry = view.result.current.continueCreate();
    });
    if (firstRetry === undefined || secondRetry === undefined) {
      throw new Error("continue promise 未初始化");
    }
    expect(firstRetry).toBe(secondRetry);
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(3);
    });
    expect(execute.mock.calls[2]?.[0]).toBe(execute.mock.calls[0]?.[0]);
    expect(execute.mock.calls[1]?.[1]).toBe(execute.mock.calls[0]?.[1]);
    expect(execute.mock.calls[1]?.[1]).toEqual({
      idempotencyKey: KEY_1,
      traceId: TRACE_ID_1
    });

    await act(async () => {
      retry.resolve(projectResource());
      await firstRetry;
    });
    expect(view.result.current.state).toMatchObject({
      kind: "succeeded",
      project: { id: PROJECT_ID }
    });
    expect(client.getQueryData(qk.projects())).toBe(existingList);
    view.unmount();
  });

  it.each([
    ["project.title_conflict", "title"],
    ["template.not_found", "template"]
  ] as const)("%s 保留表单，只有 canonical body 真实变化后才用新 key", async (errorCode, editedField) => {
    const execute = vi
      .fn<ExecuteProjectCreate>()
      .mockRejectedValueOnce(apiError(errorCode))
      .mockImplementationOnce((body) => Promise.resolve(projectResource(body.title, body.template_id)));
    const createKey = vi.fn(sequentialFactory<IdempotencyKey>([KEY_1, KEY_2]));
    const createTraceId = vi.fn(sequentialFactory([TRACE_ID_1, TRACE_ID_2]));
    const client = createTestQueryClient();
    const view = renderHook(() => useProjectCreate({ execute, createKey, createTraceId }), {
      wrapper: wrapperFor(client)
    });

    act(() => {
      view.result.current.setTitle("长夜将明");
    });
    await act(async () => {
      await view.result.current.submit();
    });
    expect(view.result.current.state).toMatchObject({
      kind: "known_failure",
      form: { title: "长夜将明", template_id: "xuanhuan" },
      error: { errorCode }
    });
    const firstBody = execute.mock.calls[0]?.[0];
    const firstIdentity = execute.mock.calls[0]?.[1];

    await act(async () => {
      await view.result.current.submit();
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(createKey).toHaveBeenCalledTimes(1);

    act(() => {
      if (editedField === "title") view.result.current.setTitle("长夜将明·新");
      else view.result.current.setTemplateId("xianxia");
    });
    expect(view.result.current.state.kind).toBe("editing");
    await act(async () => {
      await view.result.current.submit();
    });

    expect(execute).toHaveBeenCalledTimes(2);
    const secondBody = execute.mock.calls[1]?.[0];
    const secondIdentity = execute.mock.calls[1]?.[1];
    expect(secondBody).not.toEqual(firstBody);
    expect(firstIdentity).toEqual({ idempotencyKey: KEY_1, traceId: TRACE_ID_1 });
    expect(secondIdentity).toEqual({ idempotencyKey: KEY_2, traceId: TRACE_ID_2 });
    expect(secondIdentity?.idempotencyKey).not.toBe(firstIdentity?.idempotencyKey);
    expect(view.result.current.state).toMatchObject({ kind: "succeeded", project: { id: PROJECT_ID } });
    view.unmount();
  });

  it.each([
    [
      "trim 后等价的 raw edit",
      (controller: ReturnType<typeof useProjectCreate>) => {
        controller.setTitle("  长夜将明  ");
      }
    ],
    [
      "字段改动后还原",
      (controller: ReturnType<typeof useProjectCreate>) => {
        controller.setGuidanceLevel("autonomous");
        controller.setGuidanceLevel("balanced");
      }
    ]
  ] as const)("已知失败后的%s不能绕过 canonical true-change 门禁", async (_label, edit) => {
    const execute = vi.fn<ExecuteProjectCreate>().mockRejectedValue(apiError("project.title_conflict"));
    const createKey = vi.fn(sequentialFactory<IdempotencyKey>([KEY_1, KEY_2]));
    const createTraceId = vi.fn(sequentialFactory([TRACE_ID_1, TRACE_ID_2]));
    const client = createTestQueryClient();
    const view = renderHook(() => useProjectCreate({ execute, createKey, createTraceId }), {
      wrapper: wrapperFor(client)
    });

    act(() => {
      view.result.current.setTitle("长夜将明");
    });
    await act(async () => {
      await view.result.current.submit();
    });
    if (view.result.current.state.kind !== "known_failure") {
      throw new Error("首次 project.title_conflict 必须进入 known_failure");
    }
    const failedOperation = view.result.current.state.operation;

    act(() => {
      edit(view.result.current);
    });
    expect(view.result.current.state.kind).toBe("known_failure");
    await act(async () => {
      await view.result.current.submit();
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(createKey).toHaveBeenCalledTimes(1);
    expect(createTraceId).toHaveBeenCalledTimes(1);
    expect(view.result.current.state).toMatchObject({
      kind: "known_failure",
      form: { guidance_level: "balanced" },
      error: { errorCode: "project.title_conflict" }
    });
    expect(view.result.current.state.operation).toBe(failedOperation);
    expect(view.result.current.state.operation.body).toEqual({
      title: "长夜将明",
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: false
    });
    view.unmount();
  });

  it("离线提交立即结算，unmount 后重连不会恢复旧 mutation", async () => {
    const execute = vi.fn<ExecuteProjectCreate>().mockRejectedValue(new TypeError("offline"));
    const client = createTestQueryClient();
    const view = renderHook(
      () =>
        useProjectCreate({
          execute,
          createKey: () => KEY_1,
          createTraceId: () => TRACE_ID_1
        }),
      { wrapper: wrapperFor(client) }
    );

    onlineManager.setOnline(false);
    try {
      act(() => {
        view.result.current.setTitle("长夜将明");
      });
      await act(async () => {
        await view.result.current.submit();
      });

      expect(execute).toHaveBeenCalledTimes(1);
      expect(view.result.current.state).toMatchObject({
        kind: "settlement_pending",
        reason: "network_unknown"
      });
      view.unmount();

      onlineManager.setOnline(true);
      await Promise.resolve();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("create 已成功时单独暴露列表刷新失败", async () => {
    const refreshError = new Error("project list refetch failed");
    const execute = vi.fn<ExecuteProjectCreate>().mockResolvedValue(projectResource());
    const invalidateList = vi.fn().mockRejectedValue(refreshError);
    const client = createTestQueryClient();
    const view = renderHook(
      () =>
        useProjectCreate({
          execute,
          createKey: () => KEY_1,
          createTraceId: () => TRACE_ID_1,
          invalidateList
        }),
      { wrapper: wrapperFor(client) }
    );

    act(() => {
      view.result.current.setTitle("长夜将明");
    });
    await act(async () => {
      await view.result.current.submit();
    });

    expect(view.result.current.state).toMatchObject({
      kind: "succeeded",
      project: { id: PROJECT_ID },
      refreshError
    });
    view.unmount();
  });

  it("非法表单不生成 identity、不调用 mutation", async () => {
    const execute = vi.fn<ExecuteProjectCreate>();
    const createKey = vi.fn(() => KEY_1);
    const client = createTestQueryClient();
    const view = renderHook(() => useProjectCreate({ execute, createKey }), {
      wrapper: wrapperFor(client)
    });

    await act(async () => {
      await view.result.current.submit();
    });
    expect(execute).not.toHaveBeenCalled();
    expect(createKey).not.toHaveBeenCalled();
    expect(view.result.current.state).toMatchObject({
      kind: "editing",
      error: { name: "ProjectCreateInputError" }
    });
    view.unmount();
  });
});
