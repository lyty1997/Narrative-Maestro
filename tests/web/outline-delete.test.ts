// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲叶子删除、同身份对账、服务端守卫与资源退休。
 */

import {
  OutlineTreeResponseSchema,
  type OutlineNodeResource,
  type OutlineTreeNodeResource,
  type OutlineTreeResponse
} from "@narrative-maestro/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { OutlineDeleteAction } from "../../apps/web/src/features/outline/delete-action.tsx";
import {
  createOutlineDeleteController,
  OUTLINE_DELETE_READ_TIMEOUT_MS,
  type OutlineDeleteController,
  type OutlineDeleteDependencies
} from "../../apps/web/src/features/outline/delete-controller.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000b01";
const NODE = "018f0000-0000-7000-8000-000000000b02";
const SIBLING = "018f0000-0000-7000-8000-000000000b03";
const CHILD = "018f0000-0000-7000-8000-000000000b04";
const TRACE = "018f0000-0000-7000-8000-000000000b05";
const REQUEST = "018f0000-0000-7000-8000-000000000b06";
const KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000b07");
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const controllers = new Set<OutlineDeleteController>();

function resource(overrides: Partial<OutlineNodeResource> = {}): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title: "待删除",
    body: "正文",
    metadata: { nested: { x: 1 } },
    revision: 1,
    ...overrides
  };
}

function leaf(overrides: Partial<OutlineNodeResource> = {}): OutlineTreeNodeResource {
  return { ...resource(overrides), children: [] };
}

function tree(nodes: OutlineTreeNodeResource[]): OutlineTreeResponse {
  return { project_id: PROJECT, nodes };
}

function setup(dependencies: OutlineDeleteDependencies = {}) {
  const client = createAppQueryClient("browser");
  clients.add(client);
  const owner = createOutlineDeleteController(PROJECT, NODE, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE,
    ...dependencies
  });
  controllers.add(owner);
  return { client, owner };
}

function apiError(code: "outline.revision_conflict" | "outline.has_children", current?: unknown): ApiError {
  return new ApiError({
    errorCode: code,
    params: { outline_id: NODE },
    httpStatus: 409,
    requestId: REQUEST,
    traceId: TRACE,
    ...(current === undefined ? {} : { current })
  });
}

afterEach(() => {
  cleanup();
  for (const controller of controllers) controller.dispose();
  controllers.clear();
  for (const client of clients) client.clear();
  clients.clear();
});

describe("Outline delete controller", () => {
  it("写请求无响应时有界对账并保留原删除身份", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi
        .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
        .mockReturnValue(new Promise(() => undefined));
      const readTree = vi.fn(() => Promise.resolve(tree([leaf()])));
      const { owner } = setup({ execute, readTree });
      const pending = owner.confirm(leaf());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot()).toMatchObject({
        kind: "settlement_pending",
        current: { id: NODE },
        operation: { identity: { idempotencyKey: KEY, traceId: TRACE } }
      });
      expect(execute.mock.calls[0]?.[3].signal?.aborted).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(readTree).toHaveBeenCalledTimes(1);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("叶子成功后读取权威树，原缓存不被乐观移除", async () => {
    const execute = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockResolvedValue({ deleted: true, outline_id: NODE, revision: 2 });
    const sibling = leaf({ id: SIBLING, order_index: 1, title: "同级" });
    const readTree = vi.fn(() => Promise.resolve(tree([sibling])));
    const { client, owner } = setup({ execute, readTree });
    const original = tree([leaf(), sibling]);
    client.setQueryData(qk.outlineTree(PROJECT), original);
    const pending = owner.confirm(leaf());
    expect(owner.confirm(leaf())).toBe(pending);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toBe(original);
    await pending;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1 });
    expect(execute.mock.calls[0]?.[3]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
    expect(readTree).toHaveBeenCalledTimes(1);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      evidence: "response",
      refreshError: null
    });
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toBe(original);
  });

  it("非叶子或错误身份不能确认，也不创建操作身份", async () => {
    const createKey = vi.fn(() => KEY);
    const execute = vi.fn();
    const { owner } = setup({ execute, createKey });
    const child = leaf({ id: CHILD, parent_id: NODE });
    await owner.confirm({ ...leaf(), children: [child] });
    await owner.confirm(leaf({ id: SIBLING }));
    const state = owner.getSnapshot();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") expect(state.error).toBeInstanceOf(Error);
    expect(createKey).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("unknown 后目标已不在树中时收敛为观察到的成功，不自动重发", async () => {
    const execute = vi.fn(() => Promise.reject(new TypeError("响应丢失")));
    const readTree = vi.fn(() => Promise.resolve(tree([])));
    const { owner } = setup({ execute, readTree });
    await owner.confirm(leaf());
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed", response: null });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readTree).toHaveBeenCalledTimes(1);
  });

  it("大小写不同但相同 UUID 的节点仍存在时，不得误判删除目标已达成", async () => {
    expect(OutlineTreeResponseSchema.safeParse(tree([leaf({ id: NODE.toUpperCase() })])).success).toBe(true);
    const execute = vi.fn(() => Promise.reject(new TypeError("响应丢失")));
    const readTree = vi.fn(() => Promise.resolve(tree([leaf({ id: NODE.toUpperCase() })])));
    const { owner } = setup({ execute, readTree });
    await owner.confirm(leaf());
    expect(owner.getSnapshot().kind).toBe("failed_closed");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("unknown 后目标仍在树中，显式继续复用完全相同的 key、trace 和 body", async () => {
    const execute = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("响应丢失"))
      .mockRejectedValueOnce(
        new ApiError({
          errorCode: "auth.csrf_invalid",
          params: {},
          httpStatus: 403,
          requestId: REQUEST,
          traceId: TRACE
        })
      )
      .mockResolvedValueOnce({ deleted: true, outline_id: NODE, revision: 2 });
    const readTree = vi
      .fn()
      .mockResolvedValueOnce(tree([leaf()]))
      .mockResolvedValueOnce(tree([leaf()]))
      .mockResolvedValueOnce(tree([]));
    const createKey = vi.fn(() => KEY);
    const { owner } = setup({ execute, readTree, createKey });
    await owner.confirm(leaf());
    expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending", current: { id: NODE } });
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.continueDelete();
    expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending", current: { id: NODE } });
    await owner.continueDelete();
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "response" });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[2]?.[2]).toBe(execute.mock.calls[0]?.[2]);
    expect(execute.mock.calls[2]?.[3]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
    expect(createKey).toHaveBeenCalledTimes(1);
  });

  it("响应节点身份错误时先读树对账，不把错误响应当作成功", async () => {
    const execute = vi.fn(() =>
      Promise.resolve({ deleted: true as const, outline_id: SIBLING, revision: 2 })
    );
    const readTree = vi.fn(() => Promise.resolve(tree([leaf()])));
    const { owner } = setup({ execute, readTree });
    await owner.confirm(leaf());
    expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending", current: { id: NODE } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readTree).toHaveBeenCalledTimes(1);
  });

  it("未知状态通知中立即继续时，新 attempt 不被旧 attempt 清除", async () => {
    const execute = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("响应丢失"))
      .mockResolvedValueOnce({ deleted: true, outline_id: NODE, revision: 2 });
    const readTree = vi
      .fn()
      .mockResolvedValueOnce(tree([leaf()]))
      .mockResolvedValueOnce(tree([]));
    const { owner } = setup({ execute, readTree });
    let continued: Promise<void> | undefined;
    owner.subscribe(() => {
      if (owner.getSnapshot().kind === "settlement_pending" && continued === undefined) {
        continued = owner.continueDelete();
      }
    });
    await owner.confirm(leaf());
    await continued;
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "response" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[3]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
  });

  it("服务端新增 child 后拒绝删除，原节点和本地快照保留", async () => {
    const child = leaf({ id: CHILD, parent_id: NODE });
    const existing = tree([{ ...leaf(), children: [child] }]);
    const execute = vi.fn(() => Promise.reject(apiError("outline.has_children")));
    const readTree = vi.fn(() => Promise.resolve(existing));
    const { client, owner } = setup({ execute, readTree });
    const initial = tree([leaf()]);
    client.setQueryData(qk.outlineTree(PROJECT), initial);
    await owner.confirm(leaf());
    const state = owner.getSnapshot();
    expect(state).toMatchObject({ kind: "has_children", operation: { base: { title: "待删除" } } });
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toBe(initial);
    expect(readTree).toHaveBeenCalledTimes(1);
    await owner.continueDelete();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("revision conflict 冻结本地与 current，关闭所有旧删除入口", async () => {
    const server = resource({ title: "服务端标题", revision: 2 });
    const execute = vi.fn(() => Promise.reject(apiError("outline.revision_conflict", server)));
    const { owner } = setup({ execute });
    await owner.confirm(leaf());
    expect(owner.getSnapshot()).toMatchObject({
      kind: "conflict",
      operation: { base: { title: "待删除", revision: 1 }, body: { revision: 1 } },
      current: { title: "服务端标题", revision: 2 }
    });
    const state = owner.getSnapshot();
    if (state.kind === "conflict") expect(Object.isFrozen(state.current.metadata)).toBe(true);
    await owner.confirm(leaf());
    await owner.continueDelete();
    expect(execute).toHaveBeenCalledTimes(1);
    render(createElement(OutlineDeleteAction, { controller: owner, node: leaf() }));
    expect(screen.queryByRole("button", { name: "删除节点" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续确认删除" })).toBeNull();
  });

  it("操作快照独立冻结，不冻结或跟随树缓存中的 metadata", async () => {
    const selected = leaf({ metadata: { nested: { value: 1 } } });
    const server = resource({ revision: 2, metadata: { nested: { value: 2 } } });
    const execute = vi.fn(() => Promise.reject(apiError("outline.revision_conflict", server)));
    const { owner } = setup({ execute });
    const pending = owner.confirm(selected);
    const source = selected.metadata as { nested: { value: number } };
    source.nested.value = 9;
    await pending;
    const state = owner.getSnapshot();
    expect(state.kind).toBe("conflict");
    if (state.kind !== "conflict") throw new Error("测试状态不是 conflict");
    expect(state.operation.base.metadata).toEqual({ nested: { value: 1 } });
    expect(Object.isFrozen(state.operation.base.metadata)).toBe(true);
    expect(Object.isFrozen(selected.metadata)).toBe(false);
    const currentSource = server.metadata as { nested: { value: number } };
    currentSource.nested.value = 8;
    expect(state.current.metadata).toEqual({ nested: { value: 2 } });
  });

  it.each([
    ["错误 ID", resource({ id: SIBLING, revision: 2 })],
    ["修订回退", resource({ revision: 1 })],
    ["格式非法", { id: NODE }]
  ])("冲突 current %s 时 fail closed", async (_label, current) => {
    const execute = vi.fn(() => Promise.reject(apiError("outline.revision_conflict", current)));
    const { owner } = setup({ execute });
    await owner.confirm(leaf());
    expect(owner.getSnapshot().kind).toBe("failed_closed");
    await owner.continueDelete();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["相同大小写", NODE],
    ["不同大小写", NODE.toUpperCase()]
  ])("写入成功但权威树仍含%s的节点时报告刷新错误", async (_label, id) => {
    const execute = vi.fn(() => Promise.resolve({ deleted: true as const, outline_id: NODE, revision: 2 }));
    const { owner } = setup({ execute, readTree: () => Promise.resolve(tree([leaf({ id })])) });
    await owner.confirm(leaf());
    const state = owner.getSnapshot();
    expect(state.kind).toBe("succeeded");
    if (state.kind === "succeeded") expect(state.refreshError).toBeInstanceOf(Error);
    render(createElement(OutlineDeleteAction, { controller: owner, node: leaf() }));
    expect(screen.getByText("删除请求已确认。")).toBeTruthy();
    expect(screen.queryByText("节点已不在活动树中。")).toBeNull();
  });

  it("unknown 读取失败保留原写入错误，只显式重读或同身份继续", async () => {
    const failure = new TypeError("响应丢失");
    const readError = new Error("读取失败");
    const execute = vi.fn(() => Promise.reject(failure));
    const readTree = vi
      .fn()
      .mockRejectedValueOnce(readError)
      .mockResolvedValueOnce(tree([leaf()]));
    const { owner } = setup({ execute, readTree });
    await owner.confirm(leaf());
    expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending", error: failure, readError });
    const view = render(createElement(OutlineDeleteAction, { controller: owner, node: leaf() }));
    expect(screen.getByRole("button", { name: "重新读取" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "继续确认删除" })).toBeNull();
    view.unmount();
    await owner.continueDelete();
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.checkAgain();
    expect(owner.getSnapshot()).toMatchObject({
      kind: "settlement_pending",
      error: failure,
      readError: null
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("对账通知内退休后不启动读取；排队中的写入也不进入 executor", async () => {
    const execute = vi.fn(() => Promise.reject(new TypeError("断线")));
    const readTree = vi.fn(() => Promise.resolve(tree([])));
    const { owner } = setup({ execute, readTree });
    owner.subscribe(() => {
      if (owner.getSnapshot().kind === "reconciling") owner.dispose();
    });
    await owner.confirm(leaf());
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readTree).not.toHaveBeenCalled();
    const lateExecute = vi.fn();
    const other = setup({ execute: lateExecute }).owner;
    const pending = other.confirm(leaf());
    other.dispose();
    await pending;
    expect(lateExecute).not.toHaveBeenCalled();
  });

  it("会话轮换后迟到的删除响应不能刷新旧树", async () => {
    const sessions = createSessionQueryClientOwner(() => {
      const client = createAppQueryClient("browser");
      clients.add(client);
      return client;
    });
    let resolveWrite: ((value: { deleted: true; outline_id: string; revision: number }) => void) | undefined;
    let announceWrite: (() => void) | undefined;
    const write = new Promise<{ deleted: true; outline_id: string; revision: number }>((resolve) => {
      resolveWrite = resolve;
    });
    const started = new Promise<void>((resolve) => {
      announceWrite = resolve;
    });
    const readTree = vi.fn(() => Promise.resolve(tree([])));
    const owner = createOutlineDeleteController(PROJECT, NODE, sessions.getSnapshot().client, {
      execute: () => {
        announceWrite?.();
        return write;
      },
      readTree,
      createKey: () => KEY,
      createTraceId: () => TRACE
    });
    controllers.add(owner);
    const pending = owner.confirm(leaf());
    await started;
    sessions.rotateSession();
    await pending;
    resolveWrite?.({ deleted: true, outline_id: NODE, revision: 2 });
    await Promise.resolve();
    expect(readTree).not.toHaveBeenCalled();
  });

  it("读树超时后保留未知状态，不自动重发", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn(() => Promise.reject(new TypeError("断线")));
      const readTree = vi.fn(() => new Promise<OutlineTreeResponse>(() => undefined));
      const { owner } = setup({ execute, readTree });
      const pending = owner.confirm(leaf());
      await vi.advanceTimersByTimeAsync(OUTLINE_DELETE_READ_TIMEOUT_MS);
      await pending;
      expect(owner.getSnapshot()).toMatchObject({
        kind: "settlement_pending",
        readError: { message: "大纲树读取超时" }
      });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("删除响应已确认但读树超时，保留成功及刷新错误且不重发", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn(() => Promise.resolve({ deleted: true as const, outline_id: NODE, revision: 2 }));
      const readTree = vi.fn(() => new Promise<OutlineTreeResponse>(() => undefined));
      const { owner } = setup({ execute, readTree });
      const pending = owner.confirm(leaf());
      await vi.advanceTimersByTimeAsync(OUTLINE_DELETE_READ_TIMEOUT_MS);
      await pending;
      expect(owner.getSnapshot()).toMatchObject({
        kind: "succeeded",
        evidence: "response",
        refreshError: { message: "大纲树读取超时" }
      });
      await owner.continueDelete();
      await owner.confirm(leaf());
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Outline delete action", () => {
  it("非叶子不展示入口；选中叶子后必须再确认一次", () => {
    const execute = vi.fn(() => Promise.resolve({ deleted: true as const, outline_id: NODE, revision: 2 }));
    const { owner } = setup({ execute, readTree: () => Promise.resolve(tree([])) });
    const child = leaf({ id: CHILD, parent_id: NODE });
    const view = render(
      createElement(OutlineDeleteAction, { controller: owner, node: { ...leaf(), children: [child] } })
    );
    expect(screen.queryByRole("button", { name: "删除节点" })).toBeNull();
    view.rerender(createElement(OutlineDeleteAction, { controller: owner, node: leaf() }));
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    expect(execute).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "确认删除叶子节点" })).toBeTruthy();
    view.rerender(
      createElement(OutlineDeleteAction, { controller: owner, node: { ...leaf(), children: [child] } })
    );
    expect(screen.queryByRole("button", { name: "确认删除" })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});
