// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲 revision PATCH 的对账分支、冲突冻结与零乐观树写入。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutlineNodeResource } from "@narrative-maestro/shared";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { waitForWriteOperation } from "../../apps/web/src/api/operation-utils.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createOutlinePatchController,
  OutlinePatchControllerError,
  type OutlinePatchController,
  type OutlinePatchDependencies
} from "../../apps/web/src/features/outline/patch-controller.ts";
import { OutlinePatchFormView } from "../../apps/web/src/features/outline/patch-form.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000701";
const OTHER = "018f0000-0000-7000-8000-000000000702";
const NODE = "018f0000-0000-7000-8000-000000000703";
const TRACE = "018f0000-0000-7000-8000-000000000704";
const REQUEST = "018f0000-0000-7000-8000-000000000705";
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const controllers = new Set<OutlinePatchController>();

function resource(overrides: Partial<OutlineNodeResource> = {}): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title: "旧标题",
    body: "旧正文",
    metadata: { a: 1 },
    revision: 1,
    ...overrides
  };
}

function setup(dependencies: OutlinePatchDependencies = {}, base = resource()) {
  const client = createAppQueryClient("browser");
  clients.add(client);
  const owner = createOutlinePatchController(PROJECT, base, client, {
    createTraceId: () => TRACE,
    ...dependencies
  });
  controllers.add(owner);
  return { client, owner };
}

function editTitle(owner: OutlinePatchController, title = "新标题"): void {
  const state = owner.getSnapshot();
  if (state.kind !== "editing") throw new Error("测试状态不是 editing");
  owner.setForm({ ...state.form, title });
}

function apiError(code: "outline.revision_conflict" | "outline.order_conflict", current?: unknown): ApiError {
  return new ApiError({
    errorCode: code,
    params: {},
    httpStatus: 409,
    requestId: REQUEST,
    traceId: TRACE,
    ...(current === undefined ? {} : { current })
  });
}

afterEach(() => {
  cleanup();
  for (const owner of controllers) owner.dispose();
  controllers.clear();
  for (const client of clients) client.clear();
  clients.clear();
});

describe("Outline PATCH controller", () => {
  it("写等待成功或取消时清理期限计时器", async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      await expect(
        waitForWriteOperation(
          () => Promise.resolve("ok"),
          parent.signal,
          () => undefined
        )
      ).resolves.toBe("ok");
      expect(vi.getTimerCount()).toBe(0);
      const pending = waitForWriteOperation(
        () => new Promise(() => undefined),
        parent.signal,
        () => undefined
      );
      const result = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      parent.abort();
      await result;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("写超时后表单展示保留的输入与显式复核入口", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>(
        () => new Promise(() => undefined)
      );
      const { owner } = setup({ execute, readCurrent: () => Promise.resolve(resource()) });
      render(createElement(OutlinePatchFormView, { controller: owner }));
      fireEvent.change(screen.getByLabelText("标题"), { target: { value: "本地修改" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByLabelText("标题")).toHaveValue("本地修改");
      expect(screen.getByText("还不能确定这次修改是否已保存。请先查看已保存的内容。")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "确认后再次保存" })).toBeEnabled();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("写请求无响应时有界对账，迟到成功不能覆盖未知状态", async () => {
    vi.useFakeTimers();
    let resolveWrite!: (node: OutlineNodeResource) => void;
    try {
      const write = new Promise<OutlineNodeResource>((resolve) => {
        resolveWrite = resolve;
      });
      const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockReturnValue(write);
      const readCurrent = vi.fn(() => Promise.resolve(resource()));
      const { owner } = setup({ execute, readCurrent });
      editTitle(owner);
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: resource() });
      expect(execute.mock.calls[0]?.[3].signal?.aborted).toBe(true);
      expect(readCurrent).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toBeUndefined();
      resolveWrite(resource({ title: "新标题", revision: 2 }));
      await Promise.resolve();
      expect(owner.getSnapshot().kind).toBe("outcome_unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("写入和对账各有独立期限，超时后旧写入不能继续发送", async () => {
    vi.useFakeTimers();
    try {
      let assertWriteActive!: () => void;
      let readSignal!: AbortSignal;
      const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>(
        (_project, _id, _body, _context, assertActive) => {
          assertWriteActive = assertActive;
          return new Promise(() => undefined);
        }
      );
      const readCurrent = vi.fn<NonNullable<OutlinePatchDependencies["readCurrent"]>>(
        (_client, _project, _id, signal) => {
          readSignal = signal;
          return new Promise(() => undefined);
        }
      );
      const { owner } = setup({ execute, readCurrent });
      editTitle(owner);
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(owner.getSnapshot().kind).toBe("submitting");
      await vi.advanceTimersByTimeAsync(1);
      expect(owner.getSnapshot().kind).toBe("reconciling");
      expect(readSignal.aborted).toBe(false);
      expect(assertWriteActive).toThrow("写请求等待超时");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(owner.getSnapshot().kind).toBe("reconciling");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(owner.getSnapshot()).toMatchObject({
        kind: "outcome_unknown",
        error: { message: "写请求等待超时" },
        readError: { message: "大纲树读取超时" }
      });
      expect(readSignal.aborted).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("可直接从大纲树选中的节点建立编辑控制器", async () => {
    const client = createAppQueryClient("browser");
    clients.add(client);
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockResolvedValue(resource());
    const selected = { ...resource(), children: [] };
    const owner = createOutlinePatchController(PROJECT, selected, client, {
      execute,
      refresh: () => Promise.resolve(),
      createTraceId: () => TRACE
    });
    controllers.add(owner);
    await expect(owner.submit()).resolves.toMatchObject({ id: NODE, revision: 1 });
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1 });
  });

  it("拒绝归属错误的选中子树", () => {
    const client = createAppQueryClient("browser");
    clients.add(client);
    const selected = {
      ...resource(),
      children: [{ ...resource({ id: OTHER, parent_id: OTHER }), children: [] }]
    };
    expect(() => createOutlinePatchController(PROJECT, selected, client)).toThrow();
  });

  it("冻结最小字段与 revision，成功后刷新并且不乐观写树", async () => {
    const updated = resource({ title: "新标题", revision: 2 });
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockResolvedValue(updated);
    const refresh = vi.fn(() => Promise.resolve());
    const { client, owner } = setup({ execute, refresh });
    const tree = { project_id: PROJECT, nodes: [{ ...resource(), children: [] }] };
    client.setQueryData(qk.outlineTree(PROJECT), tree);
    editTitle(owner);
    await expect(owner.submit()).resolves.toMatchObject({ title: "新标题", revision: 2 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1, title: "新标题" });
    expect(execute.mock.calls[0]?.[3]).not.toHaveProperty("idempotencyKey");
    expect(Object.isFrozen(execute.mock.calls[0]?.[2])).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toBe(tree);
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "response" });
  });

  it("no-op 发送 revision，接受相同 revision 返回", async () => {
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockResolvedValue(resource());
    const { owner } = setup({ execute, refresh: () => Promise.resolve() });
    await expect(owner.submit()).resolves.toMatchObject({ revision: 1 });
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1 });
  });

  it("已确认 PATCH 后刷新超时，保留成功和刷新错误且不重发", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi
        .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
        .mockResolvedValue(resource({ title: "新标题", revision: 2 }));
      const refresh = vi.fn(() => new Promise<void>(() => undefined));
      const { owner } = setup({ execute, refresh });
      editTitle(owner);
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toMatchObject({ title: "新标题", revision: 2 });
      expect(owner.getSnapshot()).toMatchObject({
        kind: "succeeded",
        refreshError: { message: "大纲树读取超时" }
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unknown 后读取超时保留写入错误，只开放刷新", async () => {
    vi.useFakeTimers();
    try {
      const failure = new TypeError("断线");
      const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockRejectedValue(failure);
      const readCurrent = vi.fn(() => new Promise<OutlineNodeResource>(() => undefined));
      const { owner } = setup({ execute, readCurrent });
      editTitle(owner);
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toBeUndefined();
      expect(owner.getSnapshot()).toMatchObject({
        kind: "outcome_unknown",
        current: null,
        error: failure,
        readError: { message: "大纲树读取超时" }
      });
      await owner.retryAfterReview();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(readCurrent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("字段改变却返回旧 revision 时不得伪装成成功，须读回对账", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockResolvedValue(resource({ title: "新标题", revision: 1 }));
    const readCurrent = vi.fn(() => Promise.resolve(resource()));
    const { owner } = setup({ execute, readCurrent });
    editTitle(owner);
    await owner.submit();
    expect(readCurrent).toHaveBeenCalledTimes(1);
    expect(owner.getSnapshot().kind).toBe("outcome_unknown");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["目标字段已满足", resource({ title: "新标题", revision: 2 }), "succeeded"],
    ["revision 分叉", resource({ title: "其他标题", revision: 2 }), "conflict"],
    ["revision 未推进", resource(), "outcome_unknown"]
  ] as const)("unknown 对账：%s，绝不自动 PATCH", async (_label, current, expected) => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const readCurrent = vi.fn(() => Promise.resolve(current));
    const { owner } = setup({ execute, readCurrent });
    editTitle(owner);
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe(expected);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readCurrent).toHaveBeenCalledTimes(1);
    const state = owner.getSnapshot();
    if (state.kind === "succeeded") expect(state.evidence).toBe("observed");
    if (state.kind === "conflict") {
      expect(state.attempt.form.title).toBe("新标题");
      expect(state.current.title).toBe("其他标题");
      expect(Object.isFrozen(state.current.metadata)).toBe(true);
    }
  });

  it.each([
    ["正文", { body: "并发修改的正文" }],
    ["排序", { order_index: 2 }],
    ["metadata", { metadata: { a: 2 } }]
  ])("unknown 对账时未编辑的%s已分叉，不能只凭目标标题匹配判成功", async (_label, divergent) => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const { owner } = setup({
      execute,
      readCurrent: () => Promise.resolve(resource({ title: "新标题", revision: 2, ...divergent }))
    });
    editTitle(owner);
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("conflict");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("unknown 的 no-op 遇到其他字段变化仍进入 conflict", async () => {
    const { owner } = setup({
      execute: () => Promise.reject(new TypeError("断线")),
      readCurrent: () => Promise.resolve(resource({ title: "其他标题", revision: 2 }))
    });
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("conflict");
  });

  it("未知且 revision 未推进时，仅显式复核后才允许再次 PATCH", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("断线"))
      .mockResolvedValueOnce(resource({ title: "新标题", revision: 2 }));
    const { owner } = setup({
      execute,
      readCurrent: () => Promise.resolve(resource()),
      refresh: () => Promise.resolve()
    });
    editTitle(owner);
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("outcome_unknown");
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[2]).toEqual({ revision: 1, title: "新标题" });
  });

  it("unknown 对账比较全部提交字段和 metadata 语义", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const current = resource({
      title: "新标题",
      body: "新正文",
      order_index: 2,
      metadata: { b: 2, a: 1 },
      revision: 2
    });
    const { owner } = setup({ execute, readCurrent: () => Promise.resolve(current) });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("初始状态非法");
    owner.setForm({ title: "新标题", body: "新正文", order_index: "2", metadata: '{"a":1,"b":2}' });
    await expect(owner.submit()).resolves.toMatchObject({ revision: 2 });
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("409 current 与 attempt 冻结，错误身份或同 revision 内容漂移均 fail closed", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(apiError("outline.revision_conflict", resource({ title: "服务端", revision: 2 })));
    const { owner } = setup({ execute });
    editTitle(owner);
    await owner.submit();
    const conflict = owner.getSnapshot();
    expect(conflict.kind).toBe("conflict");
    if (conflict.kind === "conflict") {
      expect(conflict.attempt.form.title).toBe("新标题");
      expect(conflict.current.title).toBe("服务端");
      expect(Object.isFrozen(conflict.current.metadata)).toBe(true);
    }
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(1);

    for (const current of [resource({ project_id: OTHER, revision: 2 }), resource({ title: "漂移" })]) {
      const next = setup({
        execute: () => Promise.reject(new TypeError("断线")),
        readCurrent: () => Promise.resolve(current)
      }).owner;
      editTitle(next);
      await next.submit();
      expect(next.getSnapshot().kind).toBe("failed_closed");
    }
  });

  it("冲突响应的参数、HTTP 状态或 current 不可信时禁止再次写入", async () => {
    const cases = [
      new ApiError({
        errorCode: "outline.revision_conflict",
        params: { outline_id: OTHER },
        httpStatus: 409,
        requestId: REQUEST,
        traceId: TRACE,
        current: resource({ revision: 2 })
      }),
      new ApiError({
        errorCode: "outline.revision_conflict",
        params: {},
        httpStatus: 500,
        requestId: REQUEST,
        traceId: TRACE,
        current: resource({ revision: 2 })
      }),
      new ApiError({
        errorCode: "outline.revision_conflict",
        params: {},
        httpStatus: 409,
        requestId: REQUEST,
        traceId: TRACE,
        current: { id: NODE }
      })
    ];
    for (const error of cases) {
      const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockRejectedValue(error);
      const { owner } = setup({ execute });
      editTitle(owner);
      await owner.submit();
      expect(owner.getSnapshot().kind).toBe("failed_closed");
      await owner.submit();
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it("冲突 current 深层 metadata 独立冻结，不受原对象后续修改影响", async () => {
    const current = resource({ revision: 2, metadata: { nested: { value: "原值" } } });
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(apiError("outline.revision_conflict", current));
    const { owner } = setup({ execute });
    editTitle(owner);
    await owner.submit();
    const state = owner.getSnapshot();
    if (state.kind !== "conflict") throw new Error("未进入冲突态");
    const nested = current.metadata["nested"] as { value: string };
    nested.value = "外部修改";
    expect(state.current.metadata["nested"]).toEqual({ value: "原值" });
    expect(Object.isFrozen(state.current.metadata["nested"])).toBe(true);
  });

  it("order conflict 重读权威树并保留本地表单", async () => {
    const error = apiError("outline.order_conflict");
    const refresh = vi.fn(() => Promise.resolve());
    const { owner } = setup({ execute: () => Promise.reject(error), refresh });
    editTitle(owner);
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", form: { title: "新标题" }, error });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("目标消失时 fail closed；读取失败仅允许再次读取", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const missing = setup({
      execute,
      readCurrent: () => Promise.reject(new OutlinePatchControllerError("目标消失"))
    }).owner;
    editTitle(missing);
    await missing.submit();
    expect(missing.getSnapshot().kind).toBe("failed_closed");
    const unavailable = setup({
      execute,
      readCurrent: () => Promise.reject(new TypeError("读取失败"))
    }).owner;
    editTitle(unavailable);
    await unavailable.submit();
    expect(unavailable.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: null });
    await unavailable.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("对账读取失败和刷新不会丢失原始 PATCH 失败证据", async () => {
    const writeError = new TypeError("PATCH 响应丢失");
    const readError = new TypeError("树读取失败");
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>().mockRejectedValue(writeError);
    const readCurrent = vi.fn(() => Promise.reject(readError));
    const { owner } = setup({ execute, readCurrent });
    editTitle(owner);
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({
      kind: "outcome_unknown",
      current: null,
      error: writeError,
      readError
    });
    await owner.checkAgain();
    expect(owner.getSnapshot()).toMatchObject({
      kind: "outcome_unknown",
      current: null,
      error: writeError,
      readError
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readCurrent).toHaveBeenCalledTimes(2);
  });

  it("对账通知内退休时不能启动迟到读取", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const readCurrent = vi.fn(() => Promise.resolve(resource()));
    const { owner } = setup({ execute, readCurrent });
    editTitle(owner);
    const unsubscribe = owner.subscribe(() => {
      if (owner.getSnapshot().kind === "reconciling") owner.dispose();
    });
    await owner.submit();
    expect(readCurrent).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("排队中的 PATCH 在退休后不能进入 executor", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockResolvedValue(resource({ title: "新标题", revision: 2 }));
    const { owner } = setup({ execute });
    editTitle(owner);
    const pending = owner.submit();
    owner.dispose();
    await pending;
    expect(execute).not.toHaveBeenCalled();
  });

  it("结果未知通知中刷新会启动独立读取但不会重发 PATCH", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断线"));
    const readCurrent = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("读取失败"))
      .mockResolvedValueOnce(resource({ title: "新标题", revision: 2 }));
    const { owner } = setup({ execute, readCurrent });
    editTitle(owner);
    let follow: Promise<OutlineNodeResource | undefined> | undefined;
    const unsubscribe = owner.subscribe(() => {
      if (owner.getSnapshot().kind === "outcome_unknown") follow = owner.checkAgain();
    });
    await owner.submit();
    if (follow === undefined) throw new Error("未启动刷新");
    await expect(follow).resolves.toMatchObject({ title: "新标题", revision: 2 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readCurrent).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe("Outline PATCH form", () => {
  it.each(["[]", '{"ref":-9007199254740993}'])("非法 metadata %s 显示错误并且零请求", (input) => {
    const execute = vi.fn<NonNullable<OutlinePatchDependencies["execute"]>>();
    const { owner } = setup({ execute });
    render(createElement(OutlinePatchFormView, { controller: owner }));
    expect(screen.queryByLabelText(/JSON/u)).toBeNull();
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("表单不可编辑");
    act(() => {
      owner.setForm({ ...state.form, metadata: input });
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "编辑大纲段落" }));
    expect(execute).not.toHaveBeenCalled();
  });

  it("revision 未推进时展示服务端快照，只有明确确认后才再发 PATCH", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("断线"))
      .mockResolvedValueOnce(resource({ title: "新标题", revision: 2 }));
    const { owner } = setup({
      execute,
      readCurrent: () => Promise.resolve(resource()),
      refresh: () => Promise.resolve()
    });
    render(createElement(OutlinePatchFormView, { controller: owner }));
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "新标题" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    const review = await screen.findByRole("region", { name: "已保存的内容" });
    expect(within(review).getByText("标题：旧标题")).toBeTruthy();
    expect(within(review).getByText("当前为第 1 版，还没有新版本。")).toBeTruthy();
    expect(screen.getByLabelText("标题")).toHaveValue("新标题");
    expect(screen.getByLabelText("标题")).toBeDisabled();
    expect(execute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认后再次保存" }));
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(2);
    });
  });
});

it.each([
  [0, "甲\n乙"],
  [2, "甲\r\n乙"]
] as const)("删除重复行的选区从 %i 开始，保留另一行原始换行", async (start, body) => {
  const execute = vi
    .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
    .mockResolvedValue(resource({ body, revision: 2 }));
  const { owner } = setup({ execute, refresh: () => Promise.resolve() }, resource({ body: "甲\r\n甲\n乙" }));
  render(createElement(OutlinePatchFormView, { controller: owner }));
  const field = screen.getByLabelText<HTMLTextAreaElement>("正文");
  field.setSelectionRange(start, start + 2);
  fireEvent(field, new InputEvent("beforeinput", { bubbles: true, inputType: "deleteContentBackward" }));
  fireEvent.input(field, {
    target: { value: "甲\n乙", selectionStart: start, selectionEnd: start },
    inputType: "deleteContentBackward"
  });
  fireEvent.submit(screen.getByRole("form", { name: "编辑大纲段落" }));
  await waitFor(() => {
    expect(execute).toHaveBeenCalledOnce();
  });
  expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1, body });
});

it("先在开头插入同文行，再删除原行，外观回到起点也不能覆盖新行的 LF", () => {
  const { owner } = setup({}, resource({ body: "甲\r\n乙" }));
  render(createElement(OutlinePatchFormView, { controller: owner }));
  const field = screen.getByLabelText<HTMLTextAreaElement>("正文");
  field.setSelectionRange(0, 0);
  fireEvent(field, new InputEvent("beforeinput", { bubbles: true, inputType: "insertFromPaste" }));
  fireEvent.input(field, {
    target: { value: "甲\n甲\n乙", selectionStart: 2, selectionEnd: 2 },
    inputType: "insertFromPaste"
  });
  field.setSelectionRange(2, 4);
  fireEvent(field, new InputEvent("beforeinput", { bubbles: true, inputType: "deleteByCut" }));
  fireEvent.input(field, {
    target: { value: "甲\n乙", selectionStart: 2, selectionEnd: 2 },
    inputType: "deleteByCut"
  });
  expect(owner.getSnapshot()).toMatchObject({ form: { body: "甲\n乙" } });
});

it("浏览器局部修改大纲时保留前后混合换行，提交原始文字", async () => {
  const before = "甲  \r\n乙\r末🔑\n";
  const body = before.replace("乙", "新\n段");
  const execute = vi
    .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
    .mockResolvedValue(resource({ body, revision: 2 }));
  const { owner } = setup({ execute, refresh: () => Promise.resolve() }, resource({ body: before }));
  render(createElement(OutlinePatchFormView, { controller: owner }));
  const field = screen.getByLabelText("正文");
  fireEvent.change(field, { target: { value: "甲  \n新\n段\n末🔑\n" } });
  fireEvent.submit(screen.getByRole("form", { name: "编辑大纲段落" }));
  await waitFor(() => {
    expect(execute).toHaveBeenCalledOnce();
  });
  expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1, body });
});

it("#440 大纲标题与正文共用本节点的顺序，外部重置同文也要丢弃旧记录", () => {
  const { owner } = setup();
  render(createElement(OutlinePatchFormView, { controller: owner }));
  const title = screen.getByLabelText("标题"),
    body = screen.getByLabelText("正文");
  const set = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
  const undo = () => screen.getByRole("button", { name: "撤销" });
  set(title, "重逢");
  set(body, "雨。\n雪。  ");
  set(body, "");
  fireEvent.click(undo());
  expect(body).toHaveValue("雨。\n雪。  ");
  fireEvent.keyDown(title, { key: "z", ctrlKey: true });
  expect(body).toHaveValue("旧正文");
  expect(title).toHaveValue("重逢");
  fireEvent.keyDown(body, { key: "y", ctrlKey: true });
  expect(body).toHaveValue("雨。\n雪。  ");
  const seen = owner.getSnapshot();
  if (seen.kind !== "editing") throw new Error("未进入编辑");
  act(() => {
    owner.setForm({ ...seen.form });
  });
  expect(undo()).toBeDisabled();
  expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
  fireEvent.keyDown(body, { key: "z", ctrlKey: true });
  expect(body).toHaveValue("雨。\n雪。  ");
});

it("#440 另窗改动后控制器在点击瞬间拒写，当前内容和可撤销步骤都保持", () => {
  const { owner } = setup();
  let current = true;
  const guarded: OutlinePatchController = {
    ...owner,
    setForm(next) {
      if (current) owner.setForm(next);
    }
  };
  render(createElement(OutlinePatchFormView, { controller: guarded }));
  const area = screen.getByLabelText("正文");
  fireEvent.change(area, { target: { value: "本地" } });
  const undo = screen.getByRole("button", { name: "撤销" });
  current = false;
  fireEvent.click(undo);
  expect(area).toHaveValue("本地");
  expect(undo).toBeEnabled();
  expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
  current = true;
  fireEvent.click(undo);
  expect(area).toHaveValue("旧正文");
});
