// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲冲突的冻结、代次围栏和显式加载交互。
 */

import type { OutlineNodeResource } from "@narrative-maestro/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createOutlineConflictController,
  reduceOutlineConflict,
  type OutlineConflictEvent
} from "../../apps/web/src/features/outline/conflict-controller.ts";
import { OutlineConflictView } from "../../apps/web/src/features/outline/conflict-view.tsx";
import {
  createOutlineDeleteController,
  type OutlineDeleteDependencies
} from "../../apps/web/src/features/outline/delete-controller.ts";
import {
  createOutlinePatchController,
  type OutlinePatchDependencies
} from "../../apps/web/src/features/outline/patch-controller.ts";
import { outlinePatchFormFromNode } from "../../apps/web/src/features/outline/patch-draft.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000d01";
const NODE = "018f0000-0000-7000-8000-000000000d02";
const OTHER = "018f0000-0000-7000-8000-000000000d03";
const TRACE = "018f0000-0000-7000-8000-000000000d04";
const KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000d05");
const NEW_KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000d06");
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function node(overrides: Partial<OutlineNodeResource> = {}): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title: "原标题",
    body: "原正文",
    metadata: { nested: { x: 1 } },
    revision: 1,
    ...overrides
  };
}

function patch(base = node(), current = node({ title: "服务端标题", revision: 2 })) {
  return {
    kind: "patch" as const,
    attempt: {
      projectId: PROJECT,
      outlineId: NODE,
      base,
      form: { ...outlinePatchFormFromNode(base), title: "本地标题" },
      body: { revision: base.revision, title: "本地标题" },
      traceId: TRACE
    },
    current
  };
}

function deletion(base = node(), current = node({ title: "服务端标题", revision: 2 })) {
  return {
    kind: "delete" as const,
    operation: {
      projectId: PROJECT,
      outlineId: NODE,
      base,
      form: { ...outlinePatchFormFromNode(base), body: "删除前未保存的正文" },
      body: { revision: base.revision },
      identity: { idempotencyKey: KEY, traceId: TRACE }
    },
    current
  };
}

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    }
  });
});

afterEach(() => {
  cleanup();
  if (originalShowModal === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  else Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShowModal);
  if (originalClose === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  else Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
  else Object.defineProperty(navigator, "clipboard", originalClipboard);
  vi.unstubAllGlobals();
});

describe("Outline conflict controller", () => {
  it.each(["patch", "delete"] as const)("%s 的 local/current 冻结，关闭与重开不解冻", (kind) => {
    const owner = createOutlineConflictController(node());
    const input = kind === "patch" ? patch() : deletion();
    owner.raise(0, input);
    const first = owner.getSnapshot();
    expect(first.kind).toBe("conflict");
    if (first.kind !== "conflict") throw new Error("测试状态不是 conflict");
    expect(first.open).toBe(true);
    expect(first.evidence.current).toMatchObject({ title: "服务端标题", revision: 2 });
    const source = input.current.metadata as { nested: { x: number } };
    source.nested.x = 9;
    expect(first.evidence.current.metadata).toEqual({ nested: { x: 1 } });
    expect(Object.isFrozen(first.evidence.current.metadata)).toBe(true);
    owner.dismiss(0, 0);
    const hidden = owner.getSnapshot();
    expect(hidden).toMatchObject({ kind: "conflict", open: false });
    if (hidden.kind === "conflict") expect(hidden.evidence).toBe(first.evidence);
    owner.raise(0, patch(node(), node({ title: "迟到的结果", revision: 3 })));
    owner.open();
    const reopened = owner.getSnapshot();
    if (reopened.kind !== "conflict") throw new Error("快照不应解冻");
    expect(reopened.evidence).toBe(first.evidence);
    expect(reopened.open).toBe(true);
    owner.dispose();
  });

  it("load-current 原子替换节点与表单；旧代次迟到结果不能覆盖", () => {
    const owner = createOutlineConflictController(node());
    const input = patch();
    owner.raise(0, input);
    owner.loadCurrent(0, 0);
    const loaded = owner.getSnapshot();
    expect(loaded).toMatchObject({
      kind: "editable",
      generation: 1,
      node: { title: "服务端标题", revision: 2 },
      form: { title: "服务端标题", body: "原正文" }
    });
    owner.raise(0, input);
    expect(owner.getSnapshot()).toBe(loaded);
    owner.dispose();
  });

  it("未知事件不得默认加载 current 或解除冲突", () => {
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    const frozen = owner.getSnapshot();
    const unknown = { kind: "overwrite" } as unknown as OutlineConflictEvent;
    expect(reduceOutlineConflict(frozen, unknown)).toBe(frozen);
    owner.dispose();
  });

  it("稍后处理后迟到的加载回调不能解除冻结", () => {
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    owner.dismiss(0, 0);
    const frozen = owner.getSnapshot();
    owner.loadCurrent(0, 0);
    expect(owner.getSnapshot()).toBe(frozen);
    owner.open();
    const reopened = owner.getSnapshot();
    owner.loadCurrent(0, 0);
    owner.dismiss(0, 0);
    expect(owner.getSnapshot()).toBe(reopened);
    owner.loadCurrent(0, 1);
    expect(owner.getSnapshot().kind).toBe("editable");
    owner.dispose();
  });

  it("旧冲突的加载动作不能解冻后续代次的新冲突", () => {
    const owner = createOutlineConflictController(node());
    const first = patch();
    owner.raise(0, first);
    owner.loadCurrent(0, 0);
    const nextBase = first.current;
    owner.raise(1, patch(nextBase, node({ title: "再次更新", revision: 3 })));
    const frozen = owner.getSnapshot();
    expect(frozen).toMatchObject({ kind: "conflict", generation: 1, dialogVersion: 0 });
    owner.loadCurrent(0, 0);
    expect(owner.getSnapshot()).toBe(frozen);
    owner.dispose();
  });

  it("关闭、重开与迟到冲突的全部三步排列保留首个证据", () => {
    const actions = ["dismiss", "open", "late"] as const;
    for (const first of actions) {
      for (const second of actions) {
        for (const third of actions) {
          const owner = createOutlineConflictController(node());
          owner.raise(0, patch());
          const initial = owner.getSnapshot();
          if (initial.kind !== "conflict") throw new Error("应已冻结冲突");
          for (const action of [first, second, third]) {
            const before = owner.getSnapshot();
            if (before.kind !== "conflict") throw new Error("排列中意外解冻");
            if (action === "dismiss") owner.dismiss(before.generation, before.dialogVersion);
            if (action === "open") owner.open();
            if (action === "late") owner.raise(0, patch(node(), node({ title: "迟到内容", revision: 3 })));
            const after = owner.getSnapshot();
            if (after.kind !== "conflict") throw new Error("排列中意外解冻");
            expect(after.evidence).toBe(initial.evidence);
          }
          owner.dispose();
        }
      }
    }
  });

  it("控制器卸载后迟到回调无副作用，也不向调用方抛出异常", () => {
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    const frozen = owner.getSnapshot();
    owner.dispose();
    expect(() => {
      owner.raise(0, patch());
    }).not.toThrow();
    expect(() => {
      owner.loadCurrent(0, 0);
    }).not.toThrow();
    expect(owner.getSnapshot()).toBe(frozen);
  });

  it("历史深层 metadata 和特殊自有键完整保留在冲突快照", () => {
    let nested: unknown = 0;
    for (let index = 0; index < 12_000; index += 1) nested = { nested };
    const metadata: Record<string, unknown> = JSON.parse('{"__proto__":{"flag":"保留"}}') as Record<
      string,
      unknown
    >;
    metadata["deep"] = nested;
    const base = node({ metadata });
    const current = node({ metadata, title: "服务端标题", revision: 2 });
    const owner = createOutlineConflictController(base);
    owner.raise(0, patch(base, current));
    const state = owner.getSnapshot();
    expect(state.kind).toBe("conflict");
    if (state.kind !== "conflict") throw new Error("深层快照应可读取");
    expect(Object.hasOwn(state.evidence.current.metadata, "__proto__")).toBe(true);
    let value: unknown = state.evidence.current.metadata["deep"];
    for (let index = 0; index < 12_000; index += 1) value = Reflect.get(Object(value), "nested");
    expect(value).toBe(0);
    owner.dispose();
  });

  it.each([
    ["未知操作", { kind: "move", current: node({ revision: 2 }) }],
    ["错误节点", patch(node(), node({ id: OTHER, revision: 2 }))],
    ["错误项目", patch(node(), node({ project_id: OTHER, revision: 2 }))],
    ["缺失 current", { ...patch(), current: null }],
    ["旧 current", patch(node(), node())],
    [
      "表单与 body 不符",
      { ...patch(), attempt: { ...patch().attempt, body: { revision: 1, title: "伪造" } } }
    ],
    [
      "错误删除 key",
      {
        ...deletion(),
        operation: {
          ...deletion().operation,
          identity: { idempotencyKey: "outline.create:018f0000-0000-7000-8000-000000000d05", traceId: TRACE }
        }
      }
    ]
  ])("%s 的输入 fail closed，不能打开写入口", (_label, input) => {
    const owner = createOutlineConflictController(node());
    owner.raise(0, input);
    const failure = owner.getSnapshot();
    expect(failure.kind).toBe("failed_closed");
    owner.loadCurrent(0, 0);
    owner.open();
    expect(owner.getSnapshot()).toBe(failure);
    owner.dispose();
  });

  it("仅用户加载 current 后新建 PATCH 才使用新 revision", async () => {
    const execute = vi
      .fn<NonNullable<OutlinePatchDependencies["execute"]>>()
      .mockResolvedValue(node({ title: "手工重做", revision: 3 }));
    const client = createAppQueryClient("browser");
    const conflict = createOutlineConflictController(node());
    conflict.raise(0, patch());
    conflict.loadCurrent(0, 0);
    expect(execute).not.toHaveBeenCalled();
    const state = conflict.getSnapshot();
    if (state.kind !== "editable") throw new Error("应已加载 current");
    const owner = createOutlinePatchController(PROJECT, state.node, client, {
      execute,
      refresh: () => Promise.resolve()
    });
    const editing = owner.getSnapshot();
    if (editing.kind !== "editing") throw new Error("应可编辑");
    owner.setForm({ ...editing.form, title: "手工重做" });
    await owner.submit();
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 2, title: "手工重做" });
    owner.dispose();
    conflict.dispose();
    client.clear();
  });

  it("删除冲突加载 current 后再次确认，使用新 revision 和新 key", async () => {
    const execute = vi
      .fn<NonNullable<OutlineDeleteDependencies["execute"]>>()
      .mockResolvedValue({ deleted: true, outline_id: NODE, revision: 3 });
    const client = createAppQueryClient("browser");
    const conflict = createOutlineConflictController(node());
    conflict.raise(0, deletion());
    conflict.loadCurrent(0, 0);
    expect(execute).not.toHaveBeenCalled();
    const state = conflict.getSnapshot();
    if (state.kind !== "editable") throw new Error("应已加载 current");
    const owner = createOutlineDeleteController(PROJECT, NODE, client, {
      execute,
      createKey: () => NEW_KEY,
      createTraceId: () => TRACE,
      readTree: () => Promise.resolve({ project_id: PROJECT, nodes: [] })
    });
    await owner.confirm({ ...state.node, children: [] });
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 2 });
    expect(execute.mock.calls[0]?.[3]).toMatchObject({ idempotencyKey: NEW_KEY });
    owner.dispose();
    conflict.dispose();
    client.clear();
  });
});

describe("Outline conflict dialog", () => {
  it.each([
    [
      patch(),
      "本地标题",
      '版本：1\n标题：本地标题\n正文：\n原正文\n数字排序：0\nMetadata：\n{"nested":{"x":1}}'
    ],
    [
      deletion(),
      "删除前未保存的正文",
      '待删除节点\n\n版本：1\n标题：原标题\n正文：\n删除前未保存的正文\n数字排序：0\nMetadata：\n{"nested":{"x":1}}'
    ]
  ] as const)(
    "冲突时复制冻结的表单、稍后处理，再显式加载服务端版本（%s）",
    async (evidence, local, expected) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const owner = createOutlineConflictController(node());
      owner.raise(0, evidence);
      render(createElement(OutlineConflictView, { controller: owner }));
      expect(screen.getByRole("dialog")).toHaveTextContent(local);
      expect(screen.getByRole("dialog")).toHaveTextContent("服务端标题");
      fireEvent.click(screen.getByRole("button", { name: "复制本地值" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      expect(writeText.mock.calls[0]?.[0]).toBe(expected);
      expect(owner.getSnapshot().kind).toBe("conflict");
      fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
      expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: false });
      fireEvent.click(screen.getByRole("button", { name: "查看大纲冲突" }));
      fireEvent.click(screen.getByRole("button", { name: "加载服务端版本" }));
      expect(owner.getSnapshot()).toMatchObject({ kind: "editable", generation: 1, node: { revision: 2 } });
      expect(fetchMock).not.toHaveBeenCalled();
      owner.dispose();
    }
  );

  it("复制失败在对话框内提示，快照仍冻结", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("clipboard denied")) }
    });
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    render(createElement(OutlineConflictView, { controller: owner }));
    fireEvent.click(screen.getByRole("button", { name: "复制本地值" }));
    expect(await screen.findByText(/复制失败/)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent("复制失败");
    expect(owner.getSnapshot().kind).toBe("conflict");
    owner.dispose();
  });

  it("剪贴板不可用时保持冲突并提供手动复制提示", () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: null });
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    render(createElement(OutlineConflictView, { controller: owner }));
    fireEvent.click(screen.getByRole("button", { name: "复制本地值" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("复制失败");
    expect(owner.getSnapshot().kind).toBe("conflict");
    owner.dispose();
  });

  it("目标已不在树中时只提供查看、复制和稍后处理", () => {
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    render(createElement(OutlineConflictView, { controller: owner, allowLoad: false }));
    expect(screen.getByRole("button", { name: "复制本地值" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "稍后处理" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载服务端版本" })).toBeNull();
    owner.dispose();
  });

  it("旧对话框的迟到复制失败不污染重新打开的对话框", async () => {
    let rejectCopy: ((reason: Error) => void) | undefined;
    const copy = new Promise<void>((_resolve, reject) => {
      rejectCopy = reject;
    });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => copy } });
    const owner = createOutlineConflictController(node());
    owner.raise(0, patch());
    render(createElement(OutlineConflictView, { controller: owner }));
    fireEvent.click(screen.getByRole("button", { name: "复制本地值" }));
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    fireEvent.click(screen.getByRole("button", { name: "查看大纲冲突" }));
    await act(async () => {
      rejectCopy?.(new Error("clipboard denied"));
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog")).not.toHaveTextContent("复制失败");
    expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: true, dialogVersion: 1 });
    owner.dispose();
  });
});
