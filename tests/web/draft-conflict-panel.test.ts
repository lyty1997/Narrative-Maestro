// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实草稿控制器上核对冲突比较、两次确认、跨页接手和失效回调。
 */

import { createElement, StrictMode } from "react";
import { act, render, cleanup, fireEvent, screen } from "@testing-library/react";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { DraftPatchResponse } from "@narrative-maestro/shared";
import {
  DraftConflictPanel,
  type DraftConflictPanelProps
} from "../../apps/web/src/features/editor/conflict-panel.tsx";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import {
  LocalComparison,
  type ComparisonProps
} from "../../apps/web/src/features/versions/local-comparison.tsx";
import { ConflictDialog } from "../../apps/web/src/ui/conflict-dialog.tsx";
import { setupEditorDialogs } from "../helpers/editor-dialog.ts";
import { blocked, denied, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { official, pending, backup, startup } from "../helpers/editor-startup.ts";
import { OTHER, SHA } from "../helpers/writer-fixture.ts";
import { copies, input, take } from "../helpers/local-drafts.ts";

let f: DraftFixture;
const writeText = vi.fn<(value: string) => Promise<void>>(() => Promise.resolve());
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const advance = { revision: 8, status: "APPROVED" as const };
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string): void => {
  fireEvent.click(button(name));
};
const choose = (source: string): void => {
  fireEvent.change(screen.getByRole("combobox", { name: "选择要保留的正文" }), { target: { value: source } });
};
const adopt = "基于当前版本继续编辑";
const confirm = "确认采用这份正文";
const accept = "使用已保存的版本";
const forget = "确认放弃本机工作稿";
const later = "稍后处理";
const again = "查看草稿冲突";
const handoff = "丢弃已保存的草稿…";
const diff = "查看逐行对比";
const popup = () => screen.getByRole("dialog");
const tick = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
function show(sync: DraftSync, rest: Partial<DraftConflictPanelProps> = {}) {
  return render(
    createElement(
      StrictMode,
      null,
      createElement(DraftConflictPanel, { sync, compare: LocalComparison, ...rest })
    )
  );
}
setupEditorDialogs();
beforeEach(() => {
  vi.useFakeTimers();
  f = new DraftFixture();
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(async () => {
  cleanup();
  f.close();
  await tick();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  expect(f.env.held.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("#211 查看和复制不会授权", () => {
  it.each([d.known, d.unknown, d.empty])(
    "无本机工作稿 %# 查看和稍后不产生写入，焦点可继续",
    async (draft) => {
      const s = await f.open(draft, null, advance);
      const bytes = f.raw;
      const first = f.state.conflict;
      const onRequestDiscard = vi.fn();
      show(s, { onRequestDiscard });
      expect(button("关闭冲突对话框")).toHaveFocus();
      expect(popup()).toHaveTextContent(
        draft === d.unknown ? "无法确定已保存的草稿是从哪一版开始写的" : "正文未变，章节状态已更新"
      );
      expect(popup()).toHaveTextContent("章节第 8 版");
      expect(popup().querySelector("time")).toHaveAttribute("datetime", draft.draft_updated_at);
      expect(popup()).toHaveTextContent(SHA);
      const number = popup().querySelector("details code");
      expect(number).toHaveTextContent(SHA);
      expect(number).not.toBeVisible();
      expect(popup()).not.toHaveTextContent(backup.content);
      expect(screen.queryByRole("button", { name: accept })).toBeNull();
      expect(screen.queryByRole("button", { name: adopt })).toBeNull();
      expect(screen.queryByRole("option", { name: "本机工作稿" })).toBeNull();
      click(diff);
      expect(popup()).toHaveTextContent("正式版 → 已保存的草稿");
      expect(screen.getByRole("list", { name: "逐行变化" })).toBeVisible();
      click("复制已保存的草稿");
      await tick();
      expect(writeText).toHaveBeenCalledWith(draft.draft_content_temp);
      click("复制正式版");
      await tick();
      expect(writeText).toHaveBeenLastCalledWith(official);
      choose("l2");
      click(adopt);
      expect(popup()).toHaveTextContent("采用已保存的草稿？");
      click("返回比较");
      expect(screen.queryByRole("button", { name: adopt })).toBeNull();
      click(later);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(button(again)).toHaveFocus();
      await tick(180000);
      expect(f.raw).toBe(bytes);
      expect(f.state.conflict).toBe(first);
      expect(s.change("未授权修改")).toBe(false);
      expect(s.checkpoint()).toBe(false);
      expect(await s.force({ content: "强制重送", generation: 0 })).toBeNull();
      click(again);
      expect(screen.queryByRole("button", { name: adopt })).toBeNull();
      fireEvent(popup(), new Event("cancel", { cancelable: true }));
      expect(button(again)).toHaveFocus();
      expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
      expect(onRequestDiscard).not.toHaveBeenCalled();
    }
  );

  it("三份稿件可逐对切换，方向不替代所选正文，换对后清除许可", async () => {
    const s = await f.open(d.known, pending, advance);
    const compare = vi.fn((props: ComparisonProps) =>
      createElement("span", null, props.base.label + " 至 " + props.head.label)
    );
    show(s, { compare });
    expect(compare).not.toHaveBeenCalled();
    click(diff);
    expect(popup()).toHaveTextContent("正式版 至 本机工作稿");
    choose("l1");
    expect(button(adopt)).toBeVisible();
    fireEvent.change(screen.getByRole("combobox", { name: "比较方向" }), { target: { value: "2" } });
    expect(screen.queryByRole("button", { name: adopt })).toBeNull();
    click(diff);
    expect(popup()).toHaveTextContent("本机工作稿 至 已保存的草稿");
    choose("l3");
    expect(popup()).toHaveTextContent("正式版");
    click(adopt);
    expect(popup()).toHaveTextContent("采用正式版？");
    click("关闭冲突对话框");
    expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });

  it("复制受阻报告失败，不能冒充成功或解冻", async () => {
    const s = await f.open(d.unknown, pending);
    show(s);
    writeText.mockRejectedValueOnce(new Error("permission denied"));
    click("复制本机工作稿");
    await tick();
    expect(popup()).toHaveTextContent("无法复制");
    expect(f.state.kind).toBe("conflict");
    expect(f.env.writes).toHaveLength(0);
  });
  it("转给云端丢弃只交付当前快照，不先确认采用或删除本机稿", async () => {
    const s = await f.open(d.known, pending, advance);
    const launch = vi.fn();
    show(s, { onRequestDiscard: launch });
    const c = f.state.conflict;
    const control = button(handoff);
    fireEvent.click(control);
    fireEvent.click(control);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(c);
    expect(button(again)).toHaveFocus();
    expect(f.state.kind).toBe("conflict");
    expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });

  it("通用冲突基元拒绝坏动作时不渲染补充控件", () => {
    const snapshot = { kind: "text" as const, label: "原文", content: "仅阅读" };
    const ui = render(
      createElement(ConflictDialog, {
        model: {
          kind: "conflict",
          title: "比较",
          description: "简介",
          localSnapshot: snapshot,
          serverSnapshot: snapshot,
          actions: []
        },
        children: createElement("button", null, "额外操作")
      })
    );
    expect(screen.queryByText("额外操作")).toBeNull();
    ui.rerender(
      createElement(ConflictDialog, {
        model: {
          kind: "conflict",
          title: "比较",
          description: "简介",
          localSnapshot: snapshot,
          serverSnapshot: snapshot,
          actions: [null] as unknown as []
        },
        children: createElement("button", null, "额外操作")
      })
    );
    expect(screen.queryByText("额外操作")).toBeNull();
    expect(popup()).toHaveAttribute("data-integrity", "fallback");
  });

  it.each([{ compare: null }, { onRequestDiscard: 1 }])("调用方能力损坏 %# 拒绝显示和写入", async (input) => {
    const s = await f.open(d.known, pending, advance);
    show(s, input as unknown as Partial<DraftConflictPanelProps>);
    expect(screen.getByRole("alert")).toHaveTextContent("保存已暂停");
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).not.toContain(pending.content);
  });
});
describe("#211 明确确认与竞态", () => {
  it.each(["l1", "l2", "l3"] as const)(
    "确认才采用 %s，连续点击只有一次，回执前没有替换工作稿",
    async (source) => {
      const s = await f.open(d.known, pending, advance);
      const before = f.raw,
        wait = blocked<DraftPatchResponse>();
      f.handler = () => wait.promise;
      show(s);
      choose(source);
      click(adopt);
      expect(f.attempts).toHaveLength(0);
      const submit = button(confirm);
      fireEvent.click(submit);
      fireEvent.click(submit);
      await tick();
      expect(f.state.kind).toBe("saving");
      expect(f.raw).toBe(before);
      expect(f.attempts).toHaveLength(1);
      const selected = { l1: pending.content, l2: d.known.draft_content_temp, l3: official }[source];
      expect(f.attempts[0]?.body).toMatchObject({
        chapter_revision: 8,
        draft_revision: 4,
        base_git_ref: SHA,
        adopt_current_base: true,
        draft_content_temp: selected
      });
      wait.finish(f.commit(0));
      await tick();
      expect(f.edit.content).toBe(selected);
      expect(f.copies.working?.content).toBe(selected);
      expect(f.copies.backup).toEqual(backup);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  );
  it("放弃本机稿需要另一次确认，未知来源的 L2 仍待处理", async () => {
    const s = await f.open(d.unknown, pending);
    const prev = f.raw;
    show(s);
    click(accept);
    expect(popup()).toHaveTextContent("才能继续保存");
    click("返回比较");
    expect(f.raw).toBe(prev);
    expect(f.reads).toBe(0);
    click(accept);
    click(forget);
    await tick();
    expect(f.reads).toBe(1);
    expect(f.env.writes).toHaveLength(1);
    expect(f.copies.working).toBeNull();
    expect(f.copies.backup).toEqual(backup);
    expect(popup()).toHaveTextContent("无法确定已保存的草稿是从哪一版开始写的");
    expect(screen.queryByRole("button", { name: accept })).toBeNull();
    expect(screen.queryByRole("button", { name: adopt })).toBeNull();
    expect(f.attempts).toHaveLength(0);
  });
  it("另一设备抢先写后保留原始选项与最新值，旧确认不重复执行", async () => {
    const s = await f.open(d.known, null, advance);
    f.handler = () => {
      f.draft = { ...d.current, draft_base_git_ref: SHA };
      throw denied();
    };
    show(s);
    choose("l2");
    click(adopt);
    const old = button(confirm);
    fireEvent.click(old);
    await tick();
    expect(popup()).toHaveTextContent("版本已更新");
    expect(popup()).toHaveTextContent(d.current.draft_content_temp);
    expect(screen.queryByRole("button", { name: adopt })).toBeNull();
    fireEvent.click(old);
    choose("original_l2");
    click("复制冲突前的草稿");
    await tick();
    expect(writeText).toHaveBeenCalledWith(d.known.draft_content_temp);
    click(later);
    await tick(120000);
    expect(f.attempts).toHaveLength(1);
    expect(f.env.writes).toHaveLength(0);
  });
  it("响应不明，旧按钮与自动保存均不会重开写入", async () => {
    const s = await f.open(d.unknown, pending);
    f.handler = () => Promise.reject(new TypeError("断网"));
    show(s);
    const original = f.raw;
    choose("l1");
    click(adopt);
    const save = button(confirm);
    fireEvent.click(save);
    await tick(120000);
    fireEvent.click(save);
    expect(f.state.kind).toBe("unknown");
    expect(screen.queryByRole("button")).toBeNull();
    expect(f.attempts).toHaveLength(1);
    expect(f.raw).toBe(original);
  });
  it.each(["release", "switch", "account", "unmount"] as const)(
    "确认后失去资格 %s，旧确认和复制均不能再访问正文",
    async (mode) => {
      const s = await f.open(d.known, pending, advance);
      const ui = show(s);
      choose("l1");
      click(adopt);
      const submit = button(confirm),
        copy = button("复制本机工作稿");
      if (mode === "release")
        act(() => {
          f.lease.release();
        });
      if (mode === "switch")
        await act(async () => {
          f.authorised = false;
          await s.checkpointForAuthTransition();
        });
      if (mode === "account") {
        f.authorised = false;
        ui.rerender(createElement(DraftConflictPanel, { sync: s, compare: LocalComparison }));
      }
      if (mode === "unmount") ui.unmount();
      fireEvent.click(copy);
      fireEvent.click(submit);
      expect(writeText).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.body.textContent).not.toContain("远山");
      expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
    }
  );

  it("相同浏览器两页，持有者退出后旧放弃不能清除新页面工作稿", async () => {
    const s = await f.open(d.unknown, pending);
    const peer = f.env.store();
    expect(await peer.lock.acquire(new AbortController().signal)).toBeNull();
    const deniedStart = resolveEditorStartup({ ...startup(peer.read(), d.unknown), exclusive: false });
    expect(DraftSync.open(deniedStart, peer, f.lease, f.ports)).toBeNull();
    show(s);
    click(accept);
    const old = button(forget);
    act(() => {
      s.destroy();
    });
    await tick();
    const next = await take(peer.lock);
    try {
      const replacement = copies(
        peer.checkpoint(next, { expected: copies(peer.read()), input: { ...input, content: "下一页" } })
      );
      fireEvent.click(old);
      expect(copies(peer.read())).toEqual(replacement);
      expect(f.attempts.length + f.reads).toBe(0);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      next.release();
    }
  });

  it("同一账号跨登录先授权恢复，仍须选定正文并确认版本", async () => {
    const older = f.env.store({ authEpoch: OTHER });
    const prev = await take(older.lock);
    copies(older.checkpoint(prev, { expected: copies(older.read()), input }));
    prev.release();
    await tick();
    f.lease = await take(f.store.lock);
    f.changes = advance;
    f.draft = d.known;
    const notice = f.store.read();
    if (notice.kind !== "needs_confirmation") throw new Error("需本人确认");
    expect(
      DraftSync.open(resolveEditorStartup(startup(notice, d.known, advance)), f.store, f.lease, f.ports)
    ).toBeNull();
    const count = f.env.writes.length;
    const permitted = f.store.confirm(f.lease, notice);
    const started = resolveEditorStartup(startup(permitted, d.known, advance));
    const s = DraftSync.open(started, f.store, f.lease, f.ports);
    if (!s) throw new Error("确认后预期可比较");
    f.sync = s;
    show(s);
    choose("l1");
    click(adopt);
    await tick(61000);
    expect(f.attempts.length).toBe(0);
    expect(f.env.writes.length).toBe(count);
    click(confirm);
    await tick();
    expect(f.attempts).toHaveLength(1);
    expect(f.copies.working).toMatchObject({
      content: input.content,
      chapter_revision: 8,
      draft_revision: 5
    });
  });
});

describe("#211 首审 明确采用前精确副本已更换", () => {
  it.each(["forget", "adopt"] as const)("确认之前本机代次已换，%s 不能清理或锁死弹窗", async (operation) => {
    const s = await f.open(d.unknown, pending);
    show(s);
    if (operation === "forget") click(accept);
    else {
      choose("l1");
      click(adopt);
    }
    const replacement = copies(f.store.checkpoint(f.lease, { expected: f.copies, input }));
    const old = button(operation === "forget" ? forget : confirm);
    fireEvent.click(old);
    await tick();
    expect(f.copies).toEqual(replacement);
    expect(f.reads + f.attempts.length).toBe(0);
    expect(f.state.kind).toBe("conflict");
    expect(popup()).toHaveTextContent("暂时无法确认这份本机工作稿是否最新");
    expect(screen.queryByRole("button", { name: accept })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "选择要保留的正文" })).toBeNull();
    click(later);
    expect(button(again)).toHaveFocus();
  });
});

describe("#211 二审 撤权与复制", () => {
  it.each(["copy", "dragstart"] as const)(
    "撤权到遮罩之间，原生 %s 和业务按钮都不可带走旧原文",
    async (type) => {
      const s = await f.open(d.unknown, pending);
      const onRequestDiscard = vi.fn();
      show(s, { onRequestDiscard });
      const text = popup().querySelector("pre");
      if (!text) throw new Error("缺少原文");
      const normal = new Event(type, { bubbles: true, cancelable: true });
      expect(fireEvent(text, normal)).toBe(true);
      const staleCopy = button("复制本机工作稿"),
        staleDiscard = button(handoff);
      f.authorised = false;
      const prevented = new Event(type, { bubbles: true, cancelable: true });
      expect(fireEvent(text, prevented)).toBe(false);
      fireEvent.click(staleCopy);
      fireEvent.click(staleDiscard);
      expect(writeText).not.toHaveBeenCalled();
      expect(onRequestDiscard).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(f.reads + f.attempts.length + f.env.writes.length).toBe(0);
    }
  );
  it("过长来源可比较和复制，不显示显式写入口", async () => {
    const text = "𠮷".repeat(500001);
    const s = await f.open(d.unknown, null, { content_markdown: text });
    const onRequestDiscard = vi.fn();
    show(s, { onRequestDiscard });
    expect(popup()).toHaveTextContent("50 万个字符");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: handoff })).toBeNull();
    click(diff);
    expect(
      screen.getByRole("region", { name: "本地逐行对比" }).querySelector("details pre")?.textContent
    ).toBe(text);
    click("复制正式版");
    expect(writeText).toHaveBeenCalledWith(text);
    await tick();
    expect(f.reads + f.attempts.length + f.env.writes.length).toBe(0);
  });
});

it("逐行计算达到行数上限时说明限制，两方原件可用且未自动发请求", async () => {
  const body = "海浪\r\n".repeat(2001);
  const s = await f.open(d.unknown, null, { content_markdown: body });
  show(s);
  click(diff);
  expect(screen.getByRole("region", { name: "本地逐行对比" })).toHaveTextContent("对比不完整");
  expect(screen.getByRole("region", { name: "本地逐行对比" }).querySelector("details pre")?.textContent).toBe(
    body
  );
  expect(f.attempts.length + f.reads).toBe(0);
});
