/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证单节点编辑、删除与冲突操作的同步围栏和回收。
 */

import type { OutlineNodeResource, OutlineTreeNodeResource } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import type { OutlineDeleteDependencies } from "../../apps/web/src/features/outline/delete-controller.ts";
import type { OutlinePatchDependencies } from "../../apps/web/src/features/outline/patch-controller.ts";
import {
  createOutlineSelectionSession,
  type OutlineSelectionSession
} from "../../apps/web/src/features/outline/selection-session.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000e01";
const NODE = "018f0000-0000-7000-8000-000000000e02";
const TRACE = "018f0000-0000-7000-8000-000000000e03";
const REQUEST = "018f0000-0000-7000-8000-000000000e04";
const KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000e05");
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const sessions = new Set<OutlineSelectionSession>();

function resource(overrides: Partial<OutlineNodeResource> = {}): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title: "原节点",
    body: "原正文",
    metadata: {},
    revision: 1,
    ...overrides
  };
}

function node(overrides: Partial<OutlineNodeResource> = {}): OutlineTreeNodeResource {
  return { ...resource(overrides), children: [] };
}

function setup(patch: OutlinePatchDependencies = {}, deletion: OutlineDeleteDependencies = {}) {
  const client = createAppQueryClient("browser");
  clients.add(client);
  client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [node()] });
  const session = createOutlineSelectionSession(node(), client, () => true, {
    patch: { createTraceId: () => TRACE, ...patch },
    deletion: { createTraceId: () => TRACE, createKey: () => KEY, ...deletion }
  });
  sessions.add(session);
  return { session, client };
}

it.each([false, true])("远端刷新时按本地草稿更新表单 dirty=%s", (dirty) => {
  const { client, session } = setup();
  const original = session.getSnapshot();
  if (original.patch.kind !== "editing") throw new Error("初始状态非法");
  if (dirty) original.patchController.setForm({ ...original.patch.form, title: "本地" });
  const remote = node({ revision: 2, title: "远端" });
  client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [remote] });
  session.syncNode(remote, true);
  if (dirty) {
    expect(session.getSnapshot()).toMatchObject({
      patchBlocked: true,
      deleteBlocked: true,
      authorityChanged: true,
      patch: { base: { revision: 1 }, form: { title: "本地" } }
    });
    session.reloadAuthoritative();
  }
  expect(session.getSnapshot()).toMatchObject({
    patchBlocked: false,
    deleteBlocked: false,
    patch: { base: { revision: 2 }, form: { title: "远端" } }
  });
});
afterEach(() => {
  for (const session of sessions) session.dispose();
  sessions.clear();
  for (const client of clients) client.clear();
  clients.clear();
});

describe("Outline selection session", () => {
  it("手动改树不能结算未知 PATCH，旧按钮也不能据此重发，随后 GET 可确认目标", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const { session, client } = setup({ execute, readCurrent: () => Promise.resolve(resource()) });
    const { patchController, patch } = session.getSnapshot();
    if (patch.kind !== "editing") throw new Error("缺少初始表单");
    patchController.setForm({ ...patch.form, body: "我的修改" });
    await patchController.submit();
    expect(session.getSnapshot().patch).toMatchObject({ kind: "outcome_unknown", current: { revision: 1 } });
    const key = qk.outlineTree(PROJECT);
    const tree = { project_id: PROJECT, nodes: [node({ revision: 2, body: "我的修改" })] };
    client.setQueryData(key, tree);
    await patchController.retryAfterReview();
    expect(execute).toHaveBeenCalledOnce();
    expect(session.getSnapshot()).toMatchObject({ patchBlocked: true, patch: { kind: "outcome_unknown" } });
    await client.query({ queryKey: key, staleTime: 0, queryFn: () => Promise.resolve(tree) });
    expect(session.getSnapshot().patch).toMatchObject({
      kind: "succeeded",
      evidence: "observed",
      node: { revision: 2 }
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("编辑未结算时同步阻止删除；权威新 revision 后才更换操作 owner", async () => {
    let resolvePatch: ((value: OutlineNodeResource) => void) | undefined;
    const response = new Promise<OutlineNodeResource>((resolve) => {
      resolvePatch = resolve;
    });
    const executePatch = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockReturnValue(response);
    const executeDelete = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockResolvedValue({ deleted: true, outline_id: NODE, revision: 3 });
    const { session, client } = setup(
      { execute: executePatch, refresh: () => Promise.resolve() },
      { execute: executeDelete, readTree: () => Promise.resolve({ project_id: PROJECT, nodes: [] }) }
    );
    const initial = session.getSnapshot();
    if (initial.patch.kind !== "editing") throw new Error("初始状态非法");
    initial.patchController.setForm({ ...initial.patch.form, title: "新标题" });
    const saving = initial.patchController.submit();
    await initial.deleteController.confirm(node());
    expect(executeDelete).not.toHaveBeenCalled();
    resolvePatch?.(resource({ title: "新标题", revision: 2 }));
    await saving;
    expect(session.getSnapshot().patch.kind).toBe("succeeded");
    session.syncNode(node({ title: "新标题", revision: 1 }));
    expect(session.getSnapshot().patch.kind).toBe("succeeded");
    client.setQueryData(qk.outlineTree(PROJECT), {
      project_id: PROJECT,
      nodes: [node({ title: "新标题", revision: 2 })]
    });
    session.syncNode(node({ title: "新标题", revision: 2 }));
    const fresh = session.getSnapshot();
    expect(fresh.patch).toMatchObject({ kind: "editing", base: { revision: 2 } });
    await fresh.deleteController.confirm(node({ title: "新标题", revision: 2 }));
    expect(executeDelete.mock.calls[0]?.[2]).toEqual({ revision: 2 });
    expect(executeDelete.mock.calls[0]?.[3]).toMatchObject({ idempotencyKey: KEY });
  });

  it("删除 409 保留确认时尚未保存的原始表单，包括未完成的 JSON", async () => {
    const current = resource({ revision: 2, title: "服务端" });
    const { session } = setup(
      {},
      {
        execute: () =>
          Promise.reject(
            new ApiError({
              errorCode: "outline.revision_conflict",
              httpStatus: 409,
              params: {},
              requestId: TRACE,
              traceId: TRACE,
              current
            })
          )
      }
    );
    const editing = session.getSnapshot();
    if (editing.patch.kind !== "editing") throw new Error("初始状态非法");
    const draft = { ...editing.patch.form, title: "本地标题", body: "未保存正文", metadata: "{" };
    editing.patchController.setForm(draft);
    await editing.deleteController.confirm(node());
    expect(session.getSnapshot().conflict).toMatchObject({
      kind: "conflict",
      evidence: { kind: "delete", operation: { form: draft }, current }
    });
    session.getSnapshot().conflictController.loadCurrent(0, 0);
    expect(session.getSnapshot().patch).toMatchObject({ kind: "editing", form: { title: "服务端" } });
  });
  it("删除未结算时不能通过旧编辑引用提交", async () => {
    let resolveDelete: ((value: { deleted: true; outline_id: string; revision: number }) => void) | undefined;
    const response = new Promise<{ deleted: true; outline_id: string; revision: number }>((resolve) => {
      resolveDelete = resolve;
    });
    const executePatch = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>();
    const executeDelete = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockReturnValue(response);
    const { session } = setup(
      { execute: executePatch },
      { execute: executeDelete, readTree: () => Promise.resolve({ project_id: PROJECT, nodes: [] }) }
    );
    const initial = session.getSnapshot();
    if (initial.patch.kind !== "editing") throw new Error("初始状态非法");
    const deleting = initial.deleteController.confirm(node());
    initial.patchController.setForm({ ...initial.patch.form, title: "迟到编辑" });
    await initial.patchController.submit();
    expect(executePatch).not.toHaveBeenCalled();
    resolveDelete?.({ deleted: true, outline_id: NODE, revision: 2 });
    await deleting;
    expect(session.getSnapshot().deletion.kind).toBe("succeeded");
  });

  it("冲突同步锁住两种写操作，加载 current 后旧引用仍无效", async () => {
    const current = resource({ title: "服务端", revision: 2 });
    const failure = new ApiError({
      errorCode: "outline.revision_conflict",
      params: { outline_id: NODE },
      httpStatus: 409,
      requestId: REQUEST,
      traceId: TRACE,
      current
    });
    const executePatch = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ ...current, title: "重做", revision: 3 });
    const executeDelete = vi.fn<NonNullable<OutlineDeleteDependencies["execute"]>>();
    const { client, session } = setup(
      { execute: executePatch, refresh: () => Promise.resolve() },
      { execute: executeDelete }
    );
    const old = session.getSnapshot();
    if (old.patch.kind !== "editing") throw new Error("初始状态非法");
    old.patchController.setForm({ ...old.patch.form, title: "本地" });
    await old.patchController.submit();
    const frozen = session.getSnapshot();
    expect(frozen.conflict.kind).toBe("conflict");
    await old.deleteController.confirm(node());
    expect(executeDelete).not.toHaveBeenCalled();
    frozen.conflictController.loadCurrent(0, 0);
    const loaded = session.getSnapshot();
    expect(loaded.patch).toMatchObject({ kind: "editing", base: { revision: 2, title: "服务端" } });
    expect(session.isClean()).toBe(true);
    expect(session.canEvict()).toBe(false);
    client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [node(current)] });
    expect(session.canEvict()).toBe(true);
    await old.patchController.submit();
    expect(executePatch).toHaveBeenCalledTimes(1);
    if (loaded.patch.kind !== "editing") throw new Error("加载后应可编辑");
    loaded.patchController.setForm({ ...loaded.patch.form, title: "重做" });
    await loaded.patchController.submit();
    expect(executePatch.mock.calls[1]?.[2]).toEqual({ revision: 2, title: "重做" });
  });

  it("仅清洁且无待处理操作的会话可回收", () => {
    const { session } = setup();
    expect(session.canEvict()).toBe(true);
    const snapshot = session.getSnapshot();
    if (snapshot.patch.kind !== "editing") throw new Error("初始状态非法");
    snapshot.patchController.setForm({ ...snapshot.patch.form, title: "未保存" });
    expect(session.canEvict()).toBe(false);
    snapshot.patchController.setForm(snapshot.patch.original);
    expect(session.canEvict()).toBe(true);
  });

  it("权威树移除节点后，旧操作引用不能写入", async () => {
    const executePatch = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>();
    const executeDelete = vi.fn<NonNullable<OutlineDeleteDependencies["execute"]>>();
    const { session, client } = setup({ execute: executePatch }, { execute: executeDelete });
    const old = session.getSnapshot();
    if (old.patch.kind !== "editing") throw new Error("初始状态非法");
    client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
    expect(session.getSnapshot()).toMatchObject({ patchBlocked: true, deleteBlocked: true });
    old.patchController.setForm({ ...old.patch.form, title: "迟到修改" });
    await old.patchController.submit();
    await old.deleteController.confirm(node());
    expect(executePatch).not.toHaveBeenCalled();
    expect(executeDelete).not.toHaveBeenCalled();
  });

  it("确认前权威树新增 child，旧叶子引用不能绕过当前树守卫", async () => {
    const execute = vi.fn<NonNullable<OutlineDeleteDependencies["execute"]>>();
    const createKey = vi.fn(() => KEY);
    const { session, client } = setup({}, { execute, createKey });
    const old = session.getSnapshot().deleteController;
    const child = {
      ...resource({ id: "018f0000-0000-7000-8000-000000000e06", parent_id: NODE }),
      children: []
    };
    client.setQueryData(qk.outlineTree(PROJECT), {
      project_id: PROJECT,
      nodes: [{ ...node(), children: [child] }]
    });
    await old.confirm(node());
    expect(execute).not.toHaveBeenCalled();
    expect(createKey).not.toHaveBeenCalled();
  });

  it("节点从权威树消失后旧冲突动作不能加载并恢复写入口", async () => {
    const failure = new ApiError({
      errorCode: "outline.revision_conflict",
      params: { outline_id: NODE },
      httpStatus: 409,
      requestId: REQUEST,
      traceId: TRACE,
      current: resource({ title: "服务端", revision: 2 })
    });
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockRejectedValue(failure);
    const { session, client } = setup({ execute });
    const old = session.getSnapshot();
    if (old.patch.kind !== "editing") throw new Error("初始状态非法");
    old.patchController.setForm({ ...old.patch.form, title: "本地" });
    await old.patchController.submit();
    const frozen = session.getSnapshot();
    expect(frozen.conflict.kind).toBe("conflict");
    client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
    frozen.conflictController.loadCurrent(0, 0);
    expect(session.getSnapshot().conflict.kind).toBe("conflict");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("节点消失时禁止继续删除，但允许只读对账确认目标已不在树中", async () => {
    const execute = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const readTree = vi
      .fn()
      .mockResolvedValueOnce({ project_id: PROJECT, nodes: [node()] })
      .mockResolvedValueOnce({ project_id: PROJECT, nodes: [] });
    const { session, client } = setup({}, { execute, readTree });
    const owner = session.getSnapshot().deleteController;
    await owner.confirm(node());
    expect(session.getSnapshot().deletion.kind).toBe("settlement_pending");
    client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
    await owner.continueDelete();
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.checkAgain();
    expect(session.getSnapshot().deletion).toMatchObject({ kind: "succeeded", evidence: "observed" });
  });

  it("写入已成功但刷新失败时不能仅凭旧树恢复编辑", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockResolvedValue(resource({ title: "新标题", revision: 2 }));
    const { session, client } = setup({ execute, refresh: () => Promise.reject(new Error("读取失败")) });
    const initial = session.getSnapshot();
    if (initial.patch.kind !== "editing") throw new Error("初始状态非法");
    initial.patchController.setForm({ ...initial.patch.form, title: "新标题" });
    await initial.patchController.submit();
    client.setQueryData(qk.outlineTree(PROJECT), {
      project_id: PROJECT,
      nodes: [node({ title: "新标题", revision: 2 })]
    });
    session.syncNode(node({ title: "新标题", revision: 2 }));
    expect(session.getSnapshot().patch.kind).toBe("succeeded");
    session.syncNode(node({ title: "新标题", revision: 2 }), true);
    expect(session.getSnapshot().patch.kind).toBe("editing");
  });
});
