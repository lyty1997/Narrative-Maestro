// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲创建的冻结身份、表单门禁、服务端对账与项目缓存隔离。
 */

import { QueryObserver } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OutlineNodeResource, OutlineTreeResponse } from "@narrative-maestro/shared";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createOutlineTreeQueryOptions } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { OutlineCreateResponseError } from "../../apps/web/src/features/outline/create-api.ts";
import {
  createOutlineCreateController,
  emptyOutlineCreateForm,
  OUTLINE_CREATE_REFRESH_TIMEOUT_MS,
  type OutlineCreateController,
  type OutlineCreateDependencies
} from "../../apps/web/src/features/outline/create-controller.ts";
import { OutlineCreateFormView } from "../../apps/web/src/features/outline/create-form.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000401";
const OTHER = "018f0000-0000-7000-8000-000000000402";
const ROOT = "018f0000-0000-7000-8000-000000000403";
const CHILD = "018f0000-0000-7000-8000-000000000404";
const TRACE = "018f0000-0000-7000-8000-000000000405";
const REQUEST = "018f0000-0000-7000-8000-000000000406";
const KEY = parseIdempotencyKey("outline.create:018f0000-0000-7000-8000-000000000407");
const KEY2 = parseIdempotencyKey("outline.create:018f0000-0000-7000-8000-000000000408");
const controllers = new Set<OutlineCreateController>();
const clients = new Set<ReturnType<typeof createAppQueryClient>>();

function client() {
  const instance = createAppQueryClient("browser");
  clients.add(instance);
  return instance;
}

function controller(
  queryClient: ReturnType<typeof createAppQueryClient>,
  dependencies: OutlineCreateDependencies
) {
  const result = createOutlineCreateController(PROJECT, queryClient, {
    createKey: () => KEY,
    createTraceId: () => TRACE,
    ...dependencies
  });
  controllers.add(result);
  return result;
}

function node(id: string, parent: string | null, title: string): OutlineNodeResource {
  return {
    id,
    project_id: PROJECT,
    parent_id: parent,
    order_index: 0,
    node_type: "act",
    title,
    body: "",
    metadata: {},
    revision: 1
  };
}

function deferred<T>() {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

afterEach(() => {
  for (const item of controllers) item.dispose();
  controllers.clear();
  for (const item of clients) item.clear();
  clients.clear();
});

describe("Outline create controller", () => {
  it("写请求无响应时保留身份，只有显式继续才同身份重放", async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<OutlineNodeResource>();
      const execute = vi
        .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(node(ROOT, null, "根"));
      const owner = controller(client(), { execute, refresh: () => Promise.resolve() });
      owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending" });
      expect(execute.mock.calls[0]?.[2].signal?.aborted).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toBeUndefined();
      first.resolve(node(ROOT, null, "根"));
      await Promise.resolve();
      expect(owner.getSnapshot().kind).toBe("settlement_pending");
      await expect(owner.continueCreate()).resolves.toMatchObject({ id: ROOT });
      expect(execute.mock.calls[1]?.[1]).toEqual(execute.mock.calls[0]?.[1]);
      expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY);
      expect(execute.mock.calls[1]?.[2].traceId).toBe(TRACE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("根与子创建不乐观写树，成功后只刷新本项目权威树", async () => {
    const queryClient = client();
    const initial: OutlineTreeResponse = { project_id: PROJECT, nodes: [] };
    const other: OutlineTreeResponse = { project_id: OTHER, nodes: [] };
    queryClient.setQueryData(qk.outlineTree(PROJECT), initial);
    queryClient.setQueryData(qk.outlineTree(OTHER), other);
    let server = initial;
    const options = createOutlineTreeQueryOptions(
      PROJECT,
      () => Promise.resolve(server),
      () => TRACE
    );
    const observer = new QueryObserver(queryClient, { ...options, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => undefined);
    const first = deferred<OutlineNodeResource>();
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(node(CHILD, ROOT, "子"));
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const keys = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2);
    const owner = controller(queryClient, { execute, createKey: keys });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    const creating = owner.submit();
    expect(owner.submit()).toBe(creating);
    expect(queryClient.getQueryData(qk.outlineTree(PROJECT))).toBe(initial);
    server = { project_id: PROJECT, nodes: [{ ...node(ROOT, null, "根"), children: [] }] };
    first.resolve(node(ROOT, null, "根"));
    await expect(creating).resolves.toMatchObject({ id: ROOT });
    expect(queryClient.getQueryData(qk.outlineTree(PROJECT))).toEqual(server);
    expect(queryClient.getQueryData(qk.outlineTree(OTHER))).toBe(other);
    owner.startNew(ROOT);
    owner.setForm({ ...emptyOutlineCreateForm(ROOT), title: "子" });
    server = {
      project_id: PROJECT,
      nodes: [{ ...node(ROOT, null, "根"), children: [{ ...node(CHILD, ROOT, "子"), children: [] }] }]
    };
    await expect(owner.submit()).resolves.toMatchObject({ id: CHILD });
    expect(execute.mock.calls[0]?.[2].idempotencyKey).toBe(KEY);
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
    expect(queryClient.getQueryData(qk.outlineTree(PROJECT))).toEqual(server);
    const filter = { queryKey: qk.outlineTree(PROJECT), exact: true };
    expect(invalidate.mock.calls.map(([target]) => target)).toEqual([filter, filter]);
    expect(queryClient.getQueryState(qk.outlineTree(PROJECT))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.outlineTree(OTHER))?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it("unknown 后冻结嵌套请求，只能显式 same-key、same-trace、same-body 继续", async () => {
    const queryClient = client();
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("连接中断"))
      .mockRejectedValueOnce(
        new ApiError({
          errorCode: "auth.csrf_invalid",
          params: {},
          httpStatus: 403,
          requestId: REQUEST,
          traceId: TRACE
        })
      )
      .mockResolvedValueOnce(node(ROOT, null, "根"));
    const keyFactory = vi.fn(() => KEY);
    const owner = controller(queryClient, { execute, createKey: keyFactory });
    owner.setForm({ ...emptyOutlineCreateForm(), title: " 根 ", metadata: '{"a":{"b":[1,2]}}' });
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("settlement_pending");
    expect(() => {
      owner.setForm(emptyOutlineCreateForm());
    }).toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
    const body = execute.mock.calls[0]?.[1];
    expect(Object.isFrozen(body)).toBe(true);
    expect(Object.isFrozen(body?.metadata["a"])).toBe(true);
    expect(await owner.submit()).toBeUndefined();
    const pending = owner.getSnapshot();
    if (pending.kind !== "settlement_pending") throw new Error("首次创建应等待结算");
    await owner.continueCreate();
    const replay = owner.getSnapshot();
    expect(replay.kind).toBe("settlement_pending");
    if (replay.kind !== "settlement_pending") throw new Error("403 后仍应允许重放");
    expect(replay.operation).toBe(pending.operation);
    await expect(owner.continueCreate()).resolves.toMatchObject({ id: ROOT });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[2]?.[1]).toBe(body);
    expect(execute.mock.calls[2]?.[2]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
    expect(keyFactory).toHaveBeenCalledTimes(1);
  });

  it.each([
    new ApiError({
      errorCode: "request.idempotency_in_progress",
      params: {},
      httpStatus: 409,
      requestId: REQUEST,
      traceId: TRACE
    }),
    new ApiError({
      errorCode: "system.unknown",
      params: {},
      httpStatus: 500,
      requestId: REQUEST,
      traceId: TRACE
    }),
    new OutlineCreateResponseError("响应归属不符")
  ])("不确定结果保留身份直到显式继续：%s", async (error) => {
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(node(ROOT, null, "根"));
    const keys = vi.fn(() => KEY);
    const owner = controller(client(), { execute, createKey: keys });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("settlement_pending");
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.continueCreate();
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY);
    expect(keys).toHaveBeenCalledTimes(1);
  });

  it("排序冲突的刷新失败不会被编辑、校验或另一操作的读取清除", async () => {
    const queryClient = client();
    const queryKey = qk.outlineTree(PROJECT);
    const tree = { project_id: PROJECT, nodes: [] };
    queryClient.setQueryData(queryKey, tree);
    const refreshError = new Error("树读取失败");
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => Promise.reject(refreshError)
    });
    const stop = observer.subscribe(() => undefined);
    const error = new ApiError({
      errorCode: "outline.order_conflict",
      params: {},
      httpStatus: 409,
      requestId: REQUEST,
      traceId: TRACE
    });
    const execute = vi.fn(() => Promise.reject(error));
    const owner = controller(queryClient, { execute });
    try {
      const draft = { ...emptyOutlineCreateForm(), title: "草稿", order_index: "0" };
      owner.setForm(draft);
      await owner.submit();
      const initial = owner.getSnapshot();
      if (initial.kind !== "editing" || !initial.baseline) throw new Error("未保留冲突基线");
      expect(initial.refreshError).toBe(refreshError);
      owner.setForm({ ...draft, metadata: "[" });
      await owner.submit();
      expect(owner.getSnapshot()).toMatchObject({ refreshError });
      owner.setForm(draft);
      await owner.submit();
      owner.confirmRefresh({ ...initial.baseline.operation });
      expect(owner.getSnapshot()).toMatchObject({ form: draft, error, refreshError });
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("已知顺序冲突保留表单，语义相同的 JSON/空白编辑不会分配新 key", async () => {
    const conflict = new ApiError({
      errorCode: "outline.order_conflict",
      params: {},
      httpStatus: 409,
      requestId: REQUEST,
      traceId: TRACE
    });
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce(node(ROOT, null, "根"));
    const keys = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2);
    const owner = controller(client(), { execute, createKey: keys });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根", metadata: '{"a":1,"b":2}', order_index: "1" });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", error: conflict });
    owner.setForm({
      ...emptyOutlineCreateForm(),
      title: " 根 ",
      metadata: '{"b":2,"a":1}',
      order_index: "01"
    });
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(keys).toHaveBeenCalledTimes(1);
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根", metadata: '{"b":2,"a":1}', order_index: "2" });
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
  });

  it.each([
    [null, "7"],
    [ROOT, "7"],
    [null, ""],
    [ROOT, ""]
  ] as const)(
    "排序冲突后须重新读到同级位置空闲，原表单才能以新 key 创建，parent=%s，order=%s",
    async (parentId, order) => {
      const queryClient = client();
      const key = qk.outlineTree(PROJECT);
      const conflict = new ApiError({
        errorCode: "outline.order_conflict",
        params: {},
        httpStatus: 409,
        requestId: REQUEST,
        traceId: TRACE
      });
      const execute = vi
        .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce(node(CHILD, parentId, "新节点"));
      const owner = controller(queryClient, {
        execute,
        createKey: vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2),
        refresh: () => Promise.resolve()
      });
      const root = { ...node(ROOT, null, "根"), order_index: parentId === null ? 1 : 7, children: [] };
      const occupied = {
        ...node(CHILD, parentId, "占位"),
        order_index: order === "" ? 1_000_000 : 7,
        children: []
      };
      const free = { project_id: PROJECT, nodes: [root] };
      queryClient.setQueryData(key, free);
      owner.setForm({ ...emptyOutlineCreateForm(parentId), title: "新节点", order_index: order });
      await owner.submit();
      await owner.submit();
      expect(execute).toHaveBeenCalledTimes(1);
      queryClient.setQueryData(key, {
        project_id: PROJECT,
        nodes: parentId === null ? [root, occupied] : [{ ...root, children: [occupied] }]
      });
      await owner.submit();
      expect(execute).toHaveBeenCalledTimes(1);
      queryClient.setQueryData(key, free);
      expect(execute).toHaveBeenCalledTimes(1);
      await owner.submit();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[1]?.[1]).toEqual(execute.mock.calls[0]?.[1]);
      expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
    }
  );

  it.each(["{", "[]", "null", '"text"', '{"深层":[{"ref":9007199254740993}]}'])(
    "非法 metadata %s 在发请求前失败",
    async (metadata) => {
      const execute = vi.fn<NonNullable<OutlineCreateDependencies["execute"]>>();
      const owner = controller(client(), { execute });
      owner.setForm({ ...emptyOutlineCreateForm(), title: "根", metadata });
      await owner.submit();
      expect(execute).not.toHaveBeenCalled();
      const state = owner.getSnapshot();
      expect(state.kind).toBe("editing");
      if (state.kind === "editing") expect(state.error).toBeInstanceOf(Error);
    }
  );

  it.each(["project.not_found", "outline.not_found"] as const)(
    "%s 保留表单且不修改树缓存",
    async (errorCode) => {
      const queryClient = client();
      const initial: OutlineTreeResponse = { project_id: PROJECT, nodes: [] };
      queryClient.setQueryData(qk.outlineTree(PROJECT), initial);
      const error = new ApiError({
        errorCode,
        params: {},
        httpStatus: 404,
        requestId: REQUEST,
        traceId: TRACE
      });
      const owner = controller(queryClient, { execute: () => Promise.reject(error) });
      const form = { ...emptyOutlineCreateForm(), title: "草稿" };
      owner.setForm(form);
      await owner.submit();
      expect(owner.getSnapshot()).toMatchObject({ kind: "editing", form, error });
      expect(queryClient.getQueryData(qk.outlineTree(PROJECT))).toBe(initial);
    }
  );

  it("会话退休会停止等待，迟到成功不能刷新旧或新会话缓存", async () => {
    const owner = createSessionQueryClientOwner(() => client());
    const oldClient = owner.getSnapshot().client;
    const delayed = deferred<OutlineNodeResource>();
    const refresh = vi.fn(() => Promise.resolve());
    const create = createOutlineCreateController(PROJECT, oldClient, {
      execute: () => delayed.promise,
      refresh,
      createKey: () => KEY,
      createTraceId: () => TRACE
    });
    controllers.add(create);
    create.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    const pending = create.submit();
    await Promise.resolve();
    const newClient = owner.rotateSession().client;
    await expect(pending).resolves.toBeUndefined();
    delayed.resolve(node(ROOT, null, "根"));
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
    expect(newClient.getQueryData(qk.outlineTree(PROJECT))).toBeUndefined();
  });

  it("unknown 通知中显式继续必须启动新的同身份尝试", async () => {
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("连接中断"))
      .mockResolvedValueOnce(node(ROOT, null, "根"));
    const owner = controller(client(), { execute });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    let follow: Promise<OutlineNodeResource | undefined> | undefined;
    const unsubscribe = owner.subscribe(() => {
      if (owner.getSnapshot().kind === "settlement_pending") follow = owner.continueCreate();
    });
    await owner.submit();
    if (follow === undefined) throw new Error("未发出显式继续");
    await follow;
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY);
    unsubscribe();
  });

  it("请求执行前已退休时不能调用 executor", async () => {
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockResolvedValue(node(ROOT, null, "根"));
    const owner = controller(client(), { execute });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    const pending = owner.submit();
    owner.dispose();
    await pending;
    expect(execute).not.toHaveBeenCalled();
  });

  it("成功通知中启动新创建不会加入已结束的旧 attempt", async () => {
    const execute = vi
      .fn<NonNullable<OutlineCreateDependencies["execute"]>>()
      .mockResolvedValueOnce(node(ROOT, null, "根"))
      .mockResolvedValueOnce(node(CHILD, ROOT, "子"));
    const keys = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2);
    const owner = controller(client(), { execute, createKey: keys });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    let next: Promise<OutlineNodeResource | undefined> | undefined;
    const unsubscribe = owner.subscribe(() => {
      const state = owner.getSnapshot();
      if (state.kind === "succeeded" && state.node.id === ROOT) {
        owner.startNew(ROOT);
        owner.setForm({ ...emptyOutlineCreateForm(ROOT), title: "子" });
        next = owner.submit();
      }
    });
    await expect(owner.submit()).resolves.toMatchObject({ id: ROOT });
    if (next === undefined) throw new Error("未启动第二次创建");
    await expect(next).resolves.toMatchObject({ id: CHILD });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
    unsubscribe();
  });

  it("创建成功前启动的旧树读取不能代替成功后的权威刷新", async () => {
    const queryClient = client();
    const oldRead = deferred<OutlineTreeResponse>();
    const fresh: OutlineTreeResponse = {
      project_id: PROJECT,
      nodes: [{ ...node(ROOT, null, "根"), children: [] }]
    };
    const fetchTree = vi.fn().mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce(fresh);
    const observer = new QueryObserver(
      queryClient,
      createOutlineTreeQueryOptions(PROJECT, fetchTree, () => TRACE)
    );
    const unsubscribe = observer.subscribe(() => undefined);
    await waitFor(() => {
      expect(fetchTree).toHaveBeenCalledTimes(1);
    });
    const execute = vi.fn(() => Promise.resolve(node(ROOT, null, "根")));
    const owner = controller(queryClient, { execute });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    const creating = owner.submit();
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    oldRead.resolve({ project_id: PROJECT, nodes: [] });
    await creating;
    expect(fetchTree).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(qk.outlineTree(PROJECT))).toEqual(fresh);
    unsubscribe();
  });

  it("创建已确认但树刷新失败时不重发创建请求", async () => {
    const execute = vi.fn(() => Promise.resolve(node(ROOT, null, "根")));
    const refreshError = new Error("读取失败");
    const refresh = vi.fn(() => Promise.reject(refreshError));
    const owner = controller(client(), { execute, refresh });
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    await expect(owner.submit()).resolves.toMatchObject({ id: ROOT });
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", refreshError });
    await owner.submit();
    await owner.continueCreate();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("已确认创建后的读取一直挂起时有界结束，保留成功与刷新错误", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn(() => Promise.resolve(node(ROOT, null, "根")));
      const refresh = vi.fn(() => new Promise<void>(() => undefined));
      const owner = controller(client(), { execute, refresh });
      owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(OUTLINE_CREATE_REFRESH_TIMEOUT_MS);
      await expect(pending).resolves.toMatchObject({ id: ROOT });
      const state = owner.getSnapshot();
      expect(state.kind).toBe("succeeded");
      if (state.kind === "succeeded") expect(state.refreshError).toMatchObject({ message: "大纲树刷新超时" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("刷新超时后旧读取迟到不能触发失效", async () => {
    vi.useFakeTimers();
    try {
      const queryClient = client();
      const oldRead = deferred<OutlineTreeResponse>();
      const options = createOutlineTreeQueryOptions(
        PROJECT,
        () => oldRead.promise,
        () => TRACE
      );
      const reading = queryClient.query(options);
      void reading.catch(() => undefined);
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      const owner = controller(queryClient, { execute: () => Promise.resolve(node(ROOT, null, "根")) });
      owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(OUTLINE_CREATE_REFRESH_TIMEOUT_MS);
      await pending;
      oldRead.resolve({ project_id: PROJECT, nodes: [] });
      const callsAfterDeadline = invalidate.mock.calls.length;
      await reading.catch(() => undefined);
      await Promise.resolve();
      expect(invalidate).toHaveBeenCalledTimes(callsAfterDeadline);
      expect(queryClient.getQueryState(qk.outlineTree(PROJECT))?.fetchStatus).not.toBe("fetching");
    } finally {
      vi.useRealTimers();
    }
  });

  it("等待旧读取时会话退休，迟到读取不能触发树失效", async () => {
    const sessions = createSessionQueryClientOwner(() => client());
    const previousClient = sessions.getSnapshot().client;
    const oldRead = deferred<OutlineTreeResponse>();
    const observer = new QueryObserver(
      previousClient,
      createOutlineTreeQueryOptions(
        PROJECT,
        () => oldRead.promise,
        () => TRACE
      )
    );
    const unsubscribe = observer.subscribe(() => undefined);
    const invalidate = vi.spyOn(previousClient, "invalidateQueries");
    const execute = vi.fn(() => Promise.resolve(node(ROOT, null, "根")));
    const create = createOutlineCreateController(PROJECT, previousClient, {
      execute,
      createKey: () => KEY,
      createTraceId: () => TRACE
    });
    controllers.add(create);
    create.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    const pending = create.submit();
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    const callsBeforeRotation = invalidate.mock.calls.length;
    const currentClient = sessions.rotateSession().client;
    await expect(pending).resolves.toBeUndefined();
    oldRead.resolve({ project_id: PROJECT, nodes: [] });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(invalidate).toHaveBeenCalledTimes(callsBeforeRotation);
    expect(currentClient.getQueryData(qk.outlineTree(PROJECT))).toBeUndefined();
    unsubscribe();
  });
});

describe("Outline create form", () => {
  it("无效 JSON 与已消失父节点均提示并禁止提交", async () => {
    const execute = vi.fn<NonNullable<OutlineCreateDependencies["execute"]>>();
    const owner = controller(client(), { execute });
    const view = render(
      createElement(OutlineCreateFormView, { controller: owner, parents: [{ id: ROOT, title: "根" }] })
    );
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "子" } });
    fireEvent.change(screen.getByLabelText("上级段落"), { target: { value: ROOT } });
    expect(screen.queryByLabelText(/JSON/u)).toBeNull();
    const state = owner.getSnapshot();
    act(() => {
      owner.setForm({ ...state.form, metadata: "[]" });
    });
    expect(screen.getByRole("button", { name: "添加段落" })).toBeDisabled();
    expect(screen.getByRole("alert")).toBeTruthy();
    act(() => {
      owner.setForm(state.form);
    });
    expect(screen.getByRole("button", { name: "添加段落" })).toBeEnabled();
    view.rerender(createElement(OutlineCreateFormView, { controller: owner, parents: [] }));
    expect(screen.getByRole("alert")).toHaveTextContent("上级段落已不在大纲中");
    expect(screen.getByRole("button", { name: "添加段落" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "创建大纲段落" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(execute).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByLabelText("上级段落")).toHaveValue(ROOT);
    });
  });
});
