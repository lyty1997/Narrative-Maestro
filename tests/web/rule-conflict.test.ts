// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rule reload-only 冲突快照与迟到回调隔离。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuleResource } from "@narrative-maestro/shared";
import {
  createRuleConflictController,
  reduceRuleConflict
} from "../../apps/web/src/features/rules/conflict-controller.ts";
import { RuleConflictView } from "../../apps/web/src/features/rules/conflict-view.tsx";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule,
  snapshotRule
} from "../../apps/web/src/features/rules/patch-draft.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000c01";
const VOLUME = "018f0000-0000-7000-8000-000000000c02";
const RULE = "018f0000-0000-7000-8000-000000000c03";
const OTHER = "018f0000-0000-7000-8000-000000000c04";
const TRACE = "018f0000-0000-7000-8000-000000000c05";
function rule(overrides: Partial<RuleResource> = {}): RuleResource {
  return {
    id: RULE,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: 2,
    detailed_outline: "原细纲",
    writing_constraints: { nested: { count: 1 } },
    hook_design: { ending: "原钩子" },
    revision: 1,
    ...overrides
  };
}
function evidence(base = rule(), current = rule({ detailed_outline: "服务端细纲", revision: 2 })) {
  const snapshot = snapshotRule(base);
  const original = rulePatchFormFromRule(snapshot);
  const form = { ...original, detailed_outline: "本地细纲" };
  return {
    attempt: {
      projectId: PROJECT,
      ruleId: RULE,
      base: snapshot,
      form,
      body: rulePatchBodyFromForm(snapshot, original, form),
      traceId: TRACE
    },
    current
  };
}
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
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
  if (showModal === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  else Object.defineProperty(HTMLDialogElement.prototype, "showModal", showModal);
  if (close === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  else Object.defineProperty(HTMLDialogElement.prototype, "close", close);
  vi.unstubAllGlobals();
});

describe("Rule reload-only conflict", () => {
  it("冻结 local/current；关闭、重开和迟到冲突不会替换证据", () => {
    const owner = createRuleConflictController(rule());
    const input = evidence();
    owner.raise(0, input);
    const first = owner.getSnapshot();
    if (first.kind !== "conflict") throw new Error("缺少冲突");
    const nested = input.current.writing_constraints["nested"] as { count: number };
    nested.count = 99;
    expect(first.evidence.current.writing_constraints).toEqual({ nested: { count: 1 } });
    expect(Object.isFrozen(first.evidence.current.writing_constraints)).toBe(true);
    owner.dismiss(0, 0);
    owner.raise(0, evidence(rule(), rule({ revision: 3, detailed_outline: "迟到" })));
    owner.open();
    const reopened = owner.getSnapshot();
    expect(reopened.kind === "conflict" && reopened.evidence === first.evidence).toBe(true);
    owner.loadCurrent(0, 0);
    expect(owner.getSnapshot()).toBe(reopened);
    owner.loadCurrent(0, 1);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "editable",
      generation: 1,
      rule: { revision: 2 },
      form: { detailed_outline: "服务端细纲" }
    });
    owner.raise(0, input);
    expect(owner.getSnapshot().kind).toBe("editable");
    owner.dispose();
  });

  it("关闭、重开与迟到冲突的 27 种排列保留首个证据", () => {
    const actions = ["dismiss", "open", "late"] as const;
    for (const first of actions)
      for (const second of actions)
        for (const third of actions) {
          const owner = createRuleConflictController(rule());
          owner.raise(0, evidence());
          const initial = owner.getSnapshot();
          if (initial.kind !== "conflict") throw new Error("缺少冲突");
          for (const action of [first, second, third]) {
            const before = owner.getSnapshot();
            if (before.kind !== "conflict") throw new Error("意外解冻");
            if (action === "dismiss") owner.dismiss(before.generation, before.dialogVersion);
            if (action === "open") owner.open();
            if (action === "late") owner.raise(0, evidence(rule(), rule({ revision: 3 })));
            const after = owner.getSnapshot();
            expect(after.kind === "conflict" && after.evidence === initial.evidence).toBe(true);
          }
          owner.dispose();
        }
  });

  it("错误项目、Rule、版本、表单和未知事件均关闭写入口", () => {
    for (const current of [
      rule({ id: OTHER, revision: 2 }),
      rule({ project_id: OTHER, revision: 2 }),
      rule()
    ]) {
      const owner = createRuleConflictController(rule());
      owner.raise(0, evidence(rule(), current));
      expect(owner.getSnapshot().kind).toBe("failed_closed");
      owner.dispose();
    }
    const owner = createRuleConflictController(rule());
    const input = evidence();
    input.attempt.form.detailed_outline = "与请求不符";
    owner.raise(0, input);
    expect(owner.getSnapshot().kind).toBe("failed_closed");
    const safe = createRuleConflictController(rule());
    safe.raise(0, evidence());
    expect(reduceRuleConflict(safe.getSnapshot(), { kind: "overwrite" }).kind).toBe("failed_closed");
    const hostileEvent = new Proxy(
      {},
      {
        get() {
          throw new Error("corrupt event");
        }
      }
    );
    expect(reduceRuleConflict(safe.getSnapshot(), hostileEvent).kind).toBe("failed_closed");
    const hostileCurrent = new Proxy(rule({ revision: 2 }), {
      get(target, property, receiver) {
        if (property === "id") throw new Error("corrupt current");
        return Reflect.get(target, property, receiver) as unknown;
      }
    });
    const corrupt = createRuleConflictController(rule());
    expect(() => {
      corrupt.raise(0, evidence(rule(), hostileCurrent));
    }).not.toThrow();
    expect(corrupt.getSnapshot().kind).toBe("failed_closed");
    corrupt.dispose();
    owner.dispose();
    safe.dispose();
  });

  it("对话框只读展示、稍后处理和明确加载均不发网络请求", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const owner = createRuleConflictController(rule());
    owner.raise(0, evidence());
    render(createElement(RuleConflictView, { controller: owner }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText(/本地细纲/u)).toBeTruthy();
    expect(screen.getByText(/服务端细纲/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /覆盖|合并|重试/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: false });
    fireEvent.click(screen.getByRole("button", { name: "对比章节安排" }));
    fireEvent.click(screen.getByRole("button", { name: "打开最新版本" }));
    expect(owner.getSnapshot()).toMatchObject({ kind: "editable", rule: { revision: 2 } });
    expect(fetchMock).not.toHaveBeenCalled();
    owner.dispose();
  });

  it("只复制可读的本章安排，原始设置仍冻结且不发请求", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const owner = createRuleConflictController(rule());
    try {
      owner.raise(0, evidence());
      render(createElement(RuleConflictView, { controller: owner }));
      fireEvent.click(screen.getByRole("button", { name: "复制我的修改" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      expect(writeText.mock.calls[0]?.[0]).toContain("本地细纲");
      expect(writeText.mock.calls[0]?.[0]).not.toContain('"nested"');
      expect(writeText.mock.calls[0]?.[0]).toContain("原钩子");
      expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: true });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });

  it("关闭并重开后，旧复制失败不能污染新对话框", async () => {
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let rejectOld: ((error: Error) => void) | undefined;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectOld = reject;
    });
    const writeText = vi.fn().mockReturnValue(pending);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const owner = createRuleConflictController(rule());
    try {
      owner.raise(0, evidence());
      render(createElement(RuleConflictView, { controller: owner }));
      fireEvent.click(screen.getByRole("button", { name: "复制我的修改" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
      fireEvent.click(screen.getByRole("button", { name: "对比章节安排" }));
      await act(async () => {
        rejectOld?.(new Error("旧复制失败"));
        await Promise.resolve();
      });
      expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: true, dialogVersion: 1 });
      expect(screen.queryByText(/复制失败/u)).toBeNull();
    } finally {
      owner.dispose();
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });

  it("加载后出现的新冲突不继承上次复制失败提示", async () => {
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockRejectedValue(new Error("复制失败"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const owner = createRuleConflictController(rule());
    try {
      owner.raise(0, evidence());
      render(createElement(RuleConflictView, { controller: owner }));
      fireEvent.click(screen.getByRole("button", { name: "复制我的修改" }));
      await waitFor(() => {
        expect(screen.getByText(/复制失败/u)).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "打开最新版本" }));
      const nextBase = rule({ revision: 2, detailed_outline: "服务端细纲" });
      act(() => {
        owner.raise(1, evidence(nextBase, rule({ revision: 3, detailed_outline: "更新后的服务端细纲" })));
      });
      expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", generation: 1, open: true });
      expect(screen.queryByText(/复制失败/u)).toBeNull();
    } finally {
      owner.dispose();
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });

  it("同一对话框较早复制失败不会覆盖后一次成功", async () => {
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let rejectOld: ((error: Error) => void) | undefined;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectOld = reject;
    });
    const writeText = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const owner = createRuleConflictController(rule());
    try {
      owner.raise(0, evidence());
      render(createElement(RuleConflictView, { controller: owner }));
      fireEvent.click(screen.getByRole("button", { name: "复制我的修改" }));
      fireEvent.click(screen.getByRole("button", { name: "复制我的修改" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        rejectOld?.(new Error("旧复制失败"));
        await Promise.resolve();
      });
      expect(screen.queryByText(/复制失败/u)).toBeNull();
      expect(owner.getSnapshot()).toMatchObject({ kind: "conflict", open: true });
    } finally {
      owner.dispose();
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });
});
