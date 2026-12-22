// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实版本确认的原文、重审开关、错误提示与编辑期结束后的旧回调。
 */

import { createElement as h, StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterVersionResource } from "@narrative-maestro/shared";
import { PublishDialog } from "../../apps/web/src/features/editor/publish-dialog.tsx";
import { usePublish, type BoundPublish } from "../../apps/web/src/features/editor/use-publish.ts";
import { manualSubject } from "../../apps/web/src/features/editor/publish-api.ts";
import { canRequestPublish } from "../../apps/web/src/features/editor/publish.ts";
import { setupEditorDialogs } from "../helpers/editor-dialog.ts";
import { PublishFixture } from "../helpers/publish.ts";
import { blocked, denied } from "../helpers/draft-sync.ts";
import { backup, official } from "../helpers/editor-startup.ts";
import { writerRule } from "../helpers/writer-fixture.ts";

let f: PublishFixture;
let bound: BoundPublish | null;
setupEditorDialogs();
beforeEach(() => {
  vi.useFakeTimers();
  f = new PublishFixture();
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

function Fixture({ editor }: { editor: PublishFixture }) {
  const { sync } = editor;
  if (!sync) throw new Error("没有控制器");
  const binding = usePublish(sync, editor.publish);
  bound = binding;
  if (!binding) return null;
  const { state, controller } = binding;
  const active = sync.getSnapshot();
  return h(
    "div",
    null,
    active.kind === "ready"
      ? h(
          "button",
          {
            type: "button",
            disabled: !canRequestPublish(state),
            onClick: () => void controller.request(active)
          },
          "保存版本"
        )
      : null,
    h(PublishDialog, binding)
  );
}
const ui = (editor: PublishFixture = f) => h(StrictMode, null, h(Fixture, { editor }));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string): void => {
  fireEvent.click(button(name));
};
const toggle = () => screen.getByRole("checkbox", { name: "保存后重新提交审核" });
function subject(): HTMLElement {
  const label = screen.getByText("填写版本备注（可选）");
  if (!label.closest("details")?.open) fireEvent.click(label);
  return screen.getByRole("textbox", { name: "版本备注（可选）" });
}
const change = (value: string): void => {
  fireEvent.change(subject(), { target: { value } });
};
const confirm = "确认保存",
  back = "返回编辑";
async function prepare(status: "USER_REVIEW" | "APPROVED" = "USER_REVIEW", text = official) {
  const sync = await f.start({ status });
  sync.change(text);
  const view = render(ui());
  const previous = button("保存版本");
  previous.focus();
  click("保存版本");
  await tick();
  return { sync, view, previous };
}

describe("#213 作者确认与重审选项", () => {
  it.each(["escape", "cancel"])("切换后 %s 没有强制写入，回复焦点并重置选项", async (method) => {
    const { previous } = await prepare();
    const dialog = screen.getByRole("dialog");
    expect(button(back)).toHaveFocus();
    expect(toggle()).not.toBeChecked();
    expect(screen.getByLabelText("版本备注（可选）")).not.toBeVisible();
    const basis = screen.getByText("查看本次保存的版本");
    expect(basis.closest("details")?.open).toBe(false);
    fireEvent.click(basis);
    expect(basis.closest("details")).toHaveTextContent("章节第 7 版 · 草稿第 4 版 · 本章安排第 7 版");
    expect(dialog).not.toHaveTextContent(/[0-9a-f]{40}/u);
    expect(subject()).toHaveValue("");
    expect(subject()).toHaveAttribute("placeholder", "留空使用默认备注");
    expect(dialog).toHaveTextContent("旧报告只供查看");
    expect(dialog.querySelector("pre")?.textContent).toBe(official);
    change("临时值");
    fireEvent.click(toggle());
    expect(dialog).not.toHaveTextContent("旧报告只供查看");
    if (method === "escape") fireEvent(dialog, new Event("cancel", { cancelable: true }));
    else click(back);
    await tick();
    expect(previous).toHaveFocus();
    expect(f.env.writes).toEqual([]);
    expect(f.attempts).toHaveLength(0);
    expect(f.commands).toHaveLength(0);
    click("保存版本");
    await tick();
    expect(toggle()).not.toBeChecked();
    expect(subject()).not.toHaveValue("临时值");
  });
  it("无编辑重送，空备注仍以原默认时间为准，双击只保存一次", async () => {
    await prepare();
    const initial = manualSubject(new Date());
    change("  ");
    fireEvent.click(toggle());
    await tick(61000);
    const action = button(confirm);
    fireEvent.click(action);
    fireEvent.click(action);
    await tick();
    expect(f.commands).toHaveLength(1);
    expect(f.commands[0]?.body.commit_message).toBe("[author] re-review: " + initial);
    expect(screen.getByRole("status")).toHaveTextContent("已沿用原版本");
    expect(screen.getByRole("status")).toHaveTextContent("正式版已备份到本机");
  });
  it("作者可关闭对话建议，提示原报告将不能用于新版本", async () => {
    await prepare("USER_REVIEW", "“山水”");
    expect(toggle()).toBeChecked();
    expect(toggle()).toBeEnabled();
    expect(screen.getByText(/建议重审/u)).toHaveTextContent("涉及对话");
    fireEvent.click(toggle());
    expect(screen.getByRole("dialog")).toHaveTextContent("旧报告只供查看");
    click(confirm);
    await tick();
    expect(f.commands[0]?.body.submit_for_review).toBe(false);
    expect(f.commands[0]?.body).not.toHaveProperty("review_rule_id");
  });
  it.each(["USER_REVIEW", "APPROVED"] as const)("强制重审不可取消 %s", async (status) => {
    f.rule = writerRule({ revision: 8 });
    await prepare(status);
    expect(toggle()).toBeChecked();
    expect(toggle()).toBeDisabled();
    expect(screen.getByRole("dialog")).toHaveTextContent("保存后会重新送审");
    click(confirm);
    await tick();
    expect(f.commands[0]?.body).toMatchObject({ submit_for_review: true, review_rule_revision: 8 });
  });
  it("已通过只建议，开启后按完整备注检查长度", async () => {
    await prepare("APPROVED", "“请留步。”");
    expect(toggle()).not.toBeChecked();
    expect(screen.getByRole("dialog")).toHaveTextContent("保留已通过状态");
    change("𠮷".repeat(140));
    fireEvent.click(screen.getByText("填写版本备注（可选）"));
    expect(button(confirm)).toBeEnabled();
    fireEvent.click(toggle());
    expect(button(confirm)).toBeDisabled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("最多可写 113 个字符");
    expect(screen.getByRole("dialog")).toHaveTextContent("重新进入审核");
    expect(f.attempts).toHaveLength(0);
    change("重写");
    click(confirm);
    await tick();
    expect(f.commands[0]?.body.commit_message).toContain("re-review after approved");
  });
});

describe("#213 异常与窗口退出", () => {
  it("原请求重放后只重读，分别展示错误与追踪依据", async () => {
    await prepare();
    f.reply = (op) => {
      const version = f.commitPublish(op);
      if (f.commands.length === 1) throw denied(503, "gitea.unavailable");
      return Promise.resolve(version);
    };
    f.refresh = () => Promise.reject(new Error("无法重读"));
    click(confirm);
    await tick();
    const warning = screen.getByRole("alert");
    expect(warning).toHaveTextContent("还不能确定正式版是否已保存");
    expect(warning.querySelectorAll("dd")).toHaveLength(2);
    expect(button("保存版本")).toBeDisabled();
    click("继续核对保存结果");
    await tick();
    expect(f.commands[0]).toBe(f.commands[1]);
    expect(screen.getByRole("alert")).toHaveTextContent("还需确认");
    expect(f.copies.backup).toEqual(backup);
    f.refresh = () => Promise.resolve(f.versionRead());
    click("刷新版本");
    await tick();
    expect(f.commands).toHaveLength(2);
    expect(f.copies.backup?.content).toBe(official);
  });
  it.each(["first", "last"])("本机配额不足 %s 明确区分线上成功", async (when) => {
    await prepare();
    if (when === "first") f.env.fault = "quota";
    else
      f.refresh = () => {
        f.env.fault = "quota";
        return Promise.resolve(f.versionRead());
      };
    click(confirm);
    await tick();
    expect(screen.getByRole("status")).toHaveTextContent("已保存版本");
    expect(screen.getByRole("status")).toHaveTextContent("还不能确定这台设备是否备份了新版本");
    expect(screen.getByRole("status")).not.toHaveTextContent("保留 7 天");
    expect(f.copies.backup).toEqual(backup);
  });
  it("内容检查不通过，展示真实错误并保留已同步工作稿", async () => {
    await prepare();
    f.reply = () => Promise.reject(denied(422, "content_safety.blocked"));
    click(confirm);
    await tick();
    expect(screen.getByRole("alert")).toHaveTextContent("内容未通过安全检查");
    expect(button("保存版本")).toBeEnabled();
    expect(f.copies.working?.content).toBe(official);
  });
  it.each(["失锁", "撤权", "换稿", "卸载"])("%s 后旧确认不能再读写", async (why) => {
    const { sync, view } = await prepare();
    const old = bound;
    if (old?.state.kind !== "confirming") throw new Error("无确认内容");
    if (why === "撤权") {
      f.authorised = false;
      expect(fireEvent.copy(screen.getByRole("dialog"))).toBe(false);
    }
    if (why === "失锁")
      act(() => {
        f.lease.release();
      });
    if (why === "换稿")
      act(() => {
        sync.change("后来稿");
      });
    if (why === "卸载") view.unmount();
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain("远山");
    await old.controller.confirm(old.state, "", true);
    expect(f.attempts).toHaveLength(0);
    expect(f.commands).toHaveLength(0);
  });
  it("请求已发出才卸载，旧命令作废但不能误删本机工作稿", async () => {
    const { view } = await prepare();
    const gate = blocked<ChapterVersionResource>();
    f.reply = () => gate.promise;
    click(confirm);
    await tick();
    view.unmount();
    const op = f.commands[0];
    if (!op) throw new Error("没有发布");
    gate.finish(f.commitPublish(op));
    await tick();
    expect(f.retired).toEqual([op]);
    expect(f.refreshes).toBe(0);
    expect(f.copies.working?.content).toBe(official);
    expect(f.copies.backup).toEqual(backup);
  });
});

it("#213 二审 读取规则时浏览器让禁用按钮失焦，取消仍回到原触发按钮", async () => {
  await f.start();
  const gate = blocked<undefined>();
  f.readRule = () => gate.promise;
  render(ui());
  const original = button("保存版本");
  original.focus();
  click("保存版本");
  expect(original).toBeDisabled();
  document.body.tabIndex = -1;
  document.body.focus();
  document.body.removeAttribute("tabindex");
  expect(document.activeElement).toBe(document.body);
  gate.finish(undefined);
  await tick();
  expect(button(back)).toHaveFocus();
  click(back);
  await tick();
  expect(original).toHaveFocus();
});
