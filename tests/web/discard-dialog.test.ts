// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对编辑期内的丢弃确认、比较移交、同键对账及迟到回调。
 */

import { createElement as h, StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftDiscardResponse } from "@narrative-maestro/shared";
import { DiscardDialog } from "../../apps/web/src/features/editor/discard-dialog.tsx";
import { useDiscard, type BoundDiscard } from "../../apps/web/src/features/editor/use-discard.ts";
import { DraftConflictPanel } from "../../apps/web/src/features/editor/conflict-panel.tsx";
import { LocalComparison } from "../../apps/web/src/features/versions/local-comparison.tsx";
import { canRequestDiscard, undoNotice } from "../../apps/web/src/features/editor/discard.ts";
import { setupEditorDialogs } from "../helpers/editor-dialog.ts";
import { DiscardFixture } from "../helpers/discard.ts";
import { blocked, denied } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { backup, pending } from "../helpers/editor-startup.ts";
import { SHA } from "../helpers/writer-fixture.ts";

let f: DiscardFixture;
let bound: BoundDiscard | null;
setupEditorDialogs();
beforeEach(() => {
  vi.useFakeTimers();
  f = new DiscardFixture();
  bound = null;
});
const tick = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
afterEach(async () => {
  cleanup();
  f.close();
  await tick();
  expect(f.env.held.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Fixture({ editor }: { editor: DiscardFixture }) {
  const { sync } = editor;
  if (!sync) throw new Error("没有控制器");
  const binding = useDiscard(sync, editor.send);
  bound = binding;
  if (!binding) return null;
  const { controller, state } = binding;
  const active = sync.getSnapshot();
  return h(
    "div",
    null,
    active.kind === "ready"
      ? h(
          "button",
          {
            type: "button",
            disabled: !canRequestDiscard(state),
            onClick: () => {
              controller.request(active);
            }
          },
          "丢弃"
        )
      : null,
    h(DraftConflictPanel, {
      sync,
      notice: active.kind === "conflict" ? undoNotice(state, active.error) : undefined,
      compare: LocalComparison,
      onRequestDiscard: (conflict) => {
        if (active.kind === "conflict" && active.conflict === conflict) controller.request(active);
      }
    }),
    h(DiscardDialog, binding)
  );
}
const ui = (editor: DiscardFixture = f) => h(StrictMode, null, h(Fixture, { editor }));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string): void => {
  fireEvent.click(button(name));
};
const dialog = () => screen.getByRole("dialog");
const confirm = "确认丢弃";
const cancel = "取消丢弃";

describe("#212 丢弃确认与服务端结果", () => {
  it("撤销遇到正式版更新，明确提示未确认恢复并保留原稿对照", async () => {
    await f.open(d.known);
    render(ui());
    act(() => {
      bound?.controller.request(f.state, "undo");
    });
    expect(dialog()).toHaveTextContent("保留原来的正式版");
    f.reply = () => {
      f.changes = { revision: 8, git_ref: "b".repeat(40), content_markdown: "B" };
      return Promise.reject(denied(409, "chapter.revision_conflict"));
    };
    click("确认撤销");
    await tick();
    expect(dialog()).toHaveAccessibleDescription(/章节版本已变，这次没有撤销采纳/u);
    expect(screen.queryByText(/已撤销这次采纳/u)).toBeNull();
    expect(f.draft).toEqual(d.known);
    expect(f.commands).toHaveLength(1);
  });

  it.each(["取消", "Escape"])("实际展示三份不同的原文，%s 还原焦点且无副作用", async (method) => {
    const sync = await f.open(d.known, pending);
    sync.change("未落盘的部分\r\n");
    const raw = f.raw;
    render(ui());
    button("丢弃").focus();
    click("丢弃");
    expect(button(cancel)).toHaveFocus();
    expect(dialog()).toHaveTextContent("草稿第 4 版");
    expect(dialog()).toHaveTextContent("本页的修改不会保存");
    expect(dialog()).not.toHaveTextContent(backup.content);
    expect(Array.from(dialog().querySelectorAll("pre"), (el) => el.textContent)).toEqual([
      "未落盘的部分\r\n",
      pending.content,
      d.known.draft_content_temp
    ]);
    await tick(61000);
    if (method === "Escape") fireEvent(dialog(), new Event("cancel", { cancelable: true }));
    else click(cancel);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("丢弃")).toHaveFocus();
    expect(f.raw).toBe(raw);
    expect(f.commands.length + f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });

  it.each([d.unknown, d.empty, d.known])(
    "从旧 L2 的比较界面单独移交，取消后可重新明确丢弃 %#",
    async (draft) => {
      await f.open(draft, null, { revision: 8, status: "APPROVED" });
      const raw = f.raw;
      render(ui());
      click("丢弃已保存的草稿…");
      expect(dialog()).toHaveTextContent("确认丢弃草稿");
      expect(dialog()).toHaveTextContent(
        draft === d.unknown ? "无法确定已保存的草稿是从哪一版开始写的" : "正文未变，章节状态已更新"
      );
      expect(dialog()).toHaveTextContent(SHA);
      expect(dialog().querySelector("pre")?.textContent).toBe(draft.draft_content_temp || "（空内容）");
      expect(dialog()).not.toHaveTextContent(backup.content);
      expect(f.commands.length + f.reads).toBe(0);
      click(cancel);
      expect(f.raw).toBe(raw);
      const again = screen.queryByRole("button", { name: "查看草稿冲突" });
      if (again) fireEvent.click(again);
      click("丢弃已保存的草稿…");
      const yes = button(confirm);
      fireEvent.click(yes);
      fireEvent.click(yes);
      await tick();
      expect(screen.getByRole("status")).toHaveTextContent("已丢弃草稿");
      expect(f.commands).toHaveLength(1);
      expect(f.raw).toBe(raw);
    }
  );

  it("无稿仍核实，空白工作稿经过二次确认才退出，独立备份不展示不改动", async () => {
    await f.open(d.absent, { ...pending, content: "" });
    render(ui());
    click("丢弃");
    expect(dialog()).toHaveTextContent("（空内容）");
    expect(dialog()).toHaveTextContent("当前没有草稿");
    expect(f.commands).toHaveLength(0);
    click(confirm);
    await tick();
    expect(f.reads).toBe(1);
    expect(screen.getByRole("status")).toHaveTextContent("作品中已没有草稿");
    expect(f.copies.working).toBeNull();
    expect(f.copies.backup).toEqual(backup);
  });

  it("失联、同键对账、重读失败，分别只出现当前允许的入口", async () => {
    await f.open(d.known, pending);
    const before = f.raw;
    f.reply = (op) => {
      const result = f.commitDiscard(op);
      if (f.commands.length === 1) throw denied(503, "system.dependency_unavailable");
      return Promise.resolve(result);
    };
    f.read = () => Promise.reject(new TypeError());
    render(ui());
    click("丢弃");
    click(confirm);
    await tick();
    const warning = screen.getByRole("alert");
    expect(warning).toHaveTextContent("丢弃是否成功还不确定");
    expect(warning.querySelectorAll("dd")).toHaveLength(2);
    expect(button("丢弃")).toBeDisabled();
    expect(f.raw).toBe(before);
    click("继续核对丢弃结果");
    await tick();
    expect(f.commands[0]).toBe(f.commands[1]);
    expect(screen.getByRole("alert")).toHaveTextContent("还需确认");
    expect(f.raw).toBe(before);
    expect(screen.queryByRole("button", { name: "继续核对丢弃结果" })).toBeNull();
    f.read = () => Promise.resolve(f.snapshot());
    click("重新查看草稿");
    await tick();
    expect(f.commands).toHaveLength(2);
    expect(f.reads).toBe(2);
    expect(f.copies.working).toBeNull();
  });

  it("旧授权撤销后，原生复制和确认都不再生效", async () => {
    await f.open(d.known, pending);
    const before = f.raw;
    render(ui());
    click("丢弃");
    const yes = button(confirm);
    f.authorised = false;
    expect(fireEvent.copy(dialog())).toBe(false);
    expect(document.body.textContent).not.toContain("待比较的原稿");
    fireEvent.click(yes);
    await tick();
    expect(f.commands.length + f.reads).toBe(0);
    expect(f.raw).toBe(before);
  });

  it("失锁直接移除敏感内容，旧闭包不能再发出请求", async () => {
    await f.open(d.known, pending);
    render(ui());
    click("丢弃");
    const old = bound;
    if (old?.state.kind !== "confirming") throw new Error("没有确认对象");
    act(() => {
      f.lease.release();
    });
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain(d.known.draft_content_temp.trim());
    await old.controller.confirm(old.state);
    expect(f.commands).toHaveLength(0);
  });

  it.each(["unmount", "replace"])("请求已退役 %s 时不清理原文或后续编辑", async (step) => {
    await f.open(d.known, pending);
    const reply = blocked<DraftDiscardResponse>();
    f.reply = () => reply.promise;
    const start = f.raw;
    const view = render(ui());
    click("丢弃");
    click(confirm);
    await tick();
    expect(f.commands).toHaveLength(1);
    const next = new DiscardFixture();
    try {
      await next.open(d.known, pending);
      if (step === "replace") view.rerender(ui(next));
      else view.unmount();
      const op = f.commands[0];
      if (!op) throw new Error("未见旧请求");
      reply.finish(f.commitDiscard(op));
      await tick();
      expect(f.raw).toBe(start);
      expect(f.reads).toBe(0);
      expect(next.commands).toHaveLength(0);
      expect(next.copies.working).toEqual(pending);
    } finally {
      next.close();
    }
  });
});

it("#212 二审 真正换版的旧稿仍展示不同引用，明确状态撤权后 Escape 必须移除旧稿", async () => {
  await f.open(d.known, null, { revision: 8, status: "APPROVED", git_ref: "b".repeat(40) });
  render(ui());
  click("丢弃已保存的草稿…");
  expect(dialog()).toHaveTextContent("写下这份草稿后，正式版有了变化");
  expect(dialog()).toHaveTextContent(SHA);
  expect(dialog()).toHaveTextContent("b".repeat(40));
  f.authorised = false;
  fireEvent(dialog(), new Event("cancel", { cancelable: true }));
  expect(document.body.textContent).not.toContain("待比较的原稿");
  expect(f.commands.length + f.env.writes.length).toBe(0);
});
