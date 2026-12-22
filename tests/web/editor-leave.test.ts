// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证离开编辑、主动登出和被动会话切换中的最后副本与资源交接。
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  checkpoints,
  memories,
  entry,
  button,
  click,
  source,
  change,
  discard,
  publish,
  savedLocal,
  denyBackup,
  storageKey,
  seedLocal
} from "../helpers/editor-session.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { draft } from "../helpers/revert.ts";
import { CHAPTER } from "../helpers/writer-fixture.ts";
import { writerFailure } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();
const text = "本页最后一份输入𠮷。";
const keep = "保留草稿稍后再编";
const cancel = "取消退出";
const exit = "放弃未备份的修改并退出登录";
const question = () => screen.getByRole("dialog", { name: "离开正文编辑？" });
async function edit(restore = false) {
  const t = editorFixture();
  if (restore) seedLocal("之前已保全的旧稿", true);
  const app = await t.open();
  await click(entry);
  await click("显示格式标记");
  change(text);
  const old = localStorage.getItem(storageKey);
  const go = vi.fn<() => void>();
  function ask(reason: "route" | "logout" = "route"): void {
    act(() => {
      expect(app.guard.intercept(reason, go)).toBe(true);
    });
  }
  return { t, app, old, go, ask };
}
async function settled(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("#214 站内离开", () => {
  it.each(["继续编辑", "Escape", "留稿", "丢弃", "保存", "取消保存", "取消丢弃"])(
    "退出选择 %s",
    async (mode) => {
      const { t, app, go, ask } = await edit();
      ask();
      expect(question()).toBeVisible();
      expect(go).not.toHaveBeenCalled();
      expect(savedLocal()).toBeNull();
      expect(t.writes).toEqual([]);
      if (mode === "Escape") fireEvent(question(), new Event("cancel", { cancelable: true }));
      else if (mode === "留稿") await click(keep);
      else if (mode.endsWith("丢弃")) {
        await click("丢弃改动");
        expect(go).not.toHaveBeenCalled();
        await click(mode === "丢弃" ? "确认丢弃" : "取消丢弃");
      } else if (mode.endsWith("保存")) {
        await click("保存为版本");
        expect(go).not.toHaveBeenCalled();
        await click(mode === "保存" ? "确认保存" : "返回编辑");
      } else await click("继续编辑");
      if (["丢弃", "保存", "留稿"].includes(mode)) {
        await waitFor(() => {
          expect(go).toHaveBeenCalledTimes(1);
        });
        expect(t.writes.map((x) => x.path)).toEqual(
          mode === "保存" ? [draft, publish] : mode === "丢弃" ? [discard] : []
        );
        expect(t.locks.held.size).toBe(0);
        expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
        expect(savedLocal()?.working?.content).toBe(mode === "留稿" ? text : undefined);
        expect(savedLocal()?.backup?.content).toBe(mode === "保存" ? text : undefined);
      } else {
        expect(go).not.toHaveBeenCalled();
        expect(source()).toHaveValue(text);
        expect(t.locks.held.size).toBe(1);
        expect(savedLocal()).toBeNull();
        expect(t.writes).toEqual([]);
        await click("保存版本");
        await click("确认保存");
        await screen.findByText(/已保存版本/u);
        expect(go).not.toHaveBeenCalled();
      }
    }
  );
  it("本机失败不能离开，重试前保护原件", async () => {
    const { t, old, go, ask } = await edit(true);
    const fault = denyBackup();
    ask();
    await click(keep);
    expect(question()).toHaveTextContent("最新修改还没有备份");
    expect(go).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBe(old);
    expect(t.writes).toEqual([]);
    fault.mockRestore();
    await click(keep);
    expect(go).toHaveBeenCalledTimes(1);
    expect(savedLocal()?.working?.content).toBe(text);
  });
  it("冲突不默认离开或上传，原样保留旧云端稿", async () => {
    const t = editorFixture(d.unknown);
    const app = await t.open();
    await click("继续编辑");
    await click("稍后处理");
    const go = vi.fn();
    act(() => {
      app.guard.intercept("route", go);
    });
    expect(question()).toBeVisible();
    expect(button("保存为版本")).toBeDisabled();
    await click("继续编辑");
    expect(go).not.toHaveBeenCalled();
    act(() => {
      app.guard.intercept("route", go);
    });
    await click(keep);
    await settled();
    expect(go).toHaveBeenCalledOnce();
    expect(t.f.draft).toEqual(d.unknown);
    expect(t.writes).toEqual([]);
    expect(t.locks.held.size).toBe(0);
  });
  it.each(["pagehide", "freeze", "unmount"] as const)("在 %s 退役前保住不足五秒的输入", async (kind) => {
    const { t, app } = await edit();
    expect(checkpoints.size).toBe(1);
    expect(memories.size).toBe(1);
    if (kind === "unmount") app.rendered.unmount();
    else
      act(() => {
        (kind === "pagehide" ? window : document).dispatchEvent(new Event(kind));
      });
    await settled();
    expect(savedLocal()?.working?.content).toBe(text);
    expect(t.locks.held.size).toBe(0);
    expect(checkpoints.size).toBe(0);
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(app.guard.intercept("route", vi.fn())).toBe(false);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(t.writes).toEqual([]);
    if (kind === "unmount") expect(memories.size).toBe(0);
  });
  it("丢弃结果未知时退出必须明确选择，不自动补写", async () => {
    const { t, go, ask } = await edit(true);
    t.drop.mockImplementation(() => writerFailure("internal_error", 500));
    await click("丢弃");
    await click("确认丢弃");
    await screen.findByText(/丢弃是否成功还不确定/u);
    ask();
    expect(question()).toBeVisible();
    expect(button("丢弃改动")).toBeDisabled();
    expect(button("保存为版本")).toBeDisabled();
    await click("继续编辑");
    expect(go).not.toHaveBeenCalled();
    expect(t.writes.map((w) => w.path)).toEqual([discard]);
  });
});

describe("#214 身份交接", () => {
  it("有可恢复副本只继续一次，先写原账号的最后一代再释放", async () => {
    const { t, app, go, ask } = await edit();
    ask("logout");
    await settled();
    expect(savedLocal()?.working?.content).toBe(text);
    expect(go).toHaveBeenCalledExactlyOnceWith();
    expect(t.writes).toEqual([]);
    expect(t.locks.held.size).toBe(0);
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
  });
  it.each(["取消", "重试", "放弃", "导出", "导出失败"] as const)("本机配额失败，可选择 %s", async (mode) => {
    const { t, app, old, go, ask } = await edit(true);
    const fault = denyBackup();
    ask("logout");
    expect(go).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("最新修改还没有备份");
    expect(localStorage.getItem(storageKey)).toBe(old);
    expect(t.locks.held.size).toBe(1);
    if (mode === "重试") {
      await click("重试备份并退出");
      expect(go).not.toHaveBeenCalled();
      fault.mockRestore();
      await click("重试备份并退出");
      expect(go).toHaveBeenCalledOnce();
      expect(savedLocal()?.working?.content).toBe(text);
    } else if (mode === "放弃") {
      fault.mockRestore();
      await click(exit);
      expect(go).toHaveBeenCalledOnce();
      expect(localStorage.getItem(storageKey)).toBe(old);
    } else {
      if (mode !== "取消") {
        const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
        const create = vi.fn((blob: Blob) => {
          if (mode === "导出失败") throw Error("取消下载");
          expect(blob.size).toBe(new TextEncoder().encode(text).length);
          return "blob:editor";
        });
        const revoke = vi.fn();
        Object.defineProperties(window.URL, {
          createObjectURL: { value: create, configurable: true },
          revokeObjectURL: { value: revoke, configurable: true }
        });
        try {
          await click("导出本页正文");
          expect(go).not.toHaveBeenCalled();
          expect(localStorage.getItem(storageKey)).toBe(old);
          if (mode === "导出") {
            expect(download).toHaveBeenCalledOnce();
            expect(revoke).toHaveBeenCalledWith("blob:editor");
            fault.mockRestore();
            await click("已确认文件完整，退出登录");
            expect(go).toHaveBeenCalledOnce();
            expect(localStorage.getItem(storageKey)).toBe(old);
          } else {
            expect(download).not.toHaveBeenCalled();
            expect(screen.getByText(/未能发起下载/u)).toBeVisible();
          }
        } finally {
          Reflect.deleteProperty(window.URL, "createObjectURL");
          Reflect.deleteProperty(window.URL, "revokeObjectURL");
        }
      }
      if (mode !== "导出") {
        await click(cancel);
        expect(source()).toHaveValue(text);
        expect(go).not.toHaveBeenCalled();
        expect(localStorage.getItem(storageKey)).toBe(old);
        change("回到原页面。");
        fault.mockRestore();
        ask("logout");
        expect(savedLocal()?.working?.content).toBe("回到原页面。");
      }
    }
    await settled();
    expect(t.writes).toEqual([]);
    expect(t.locks.held.size).toBe(0);
    expect(app.guard.warning()).toBe(false);
  });
  it("L2 未知且本机无副本时，取消退出保持原页面与只读对账", async () => {
    const { t, old, go, ask } = await edit(true);
    denyBackup();
    t.save.mockRejectedValueOnce(Error("未取得响应"));
    await click("保存版本");
    await click("确认保存");
    await screen.findByText("查看保存结果");
    ask("logout");
    expect(go).not.toHaveBeenCalled();
    await click(cancel);
    expect(go).not.toHaveBeenCalled();
    expect(button("保存版本")).toBeDisabled();
    expect(button("丢弃")).toBeDisabled();
    expect(screen.getByText(text)).toBeVisible();
    expect(localStorage.getItem(storageKey)).toBe(old);
    ask("logout");
    await click(exit);
    expect(go).toHaveBeenCalledOnce();
    expect(t.writes.map((w) => w.path)).toEqual([draft]);
  });
  it.each(["正常", "配额", "主动退出警告中"] as const)(
    "认证已切换，无论末次备份 %s 都及时隔离",
    async (mode) => {
      const { t, app, old, go, ask } = await edit(true);
      if (mode !== "正常") denyBackup();
      if (mode === "主动退出警告中") ask("logout");
      const copies = [...checkpoints];
      expect(copies).toHaveLength(1);
      await act(async () => {
        for (const view of copies) await view.checkpointForAuthTransition();
        for (const view of memories) await view.clearForAuthTransition();
        app.rendered.unmount();
      });
      expect(document.body).not.toHaveTextContent(text);
      expect(go).not.toHaveBeenCalled();
      expect(t.writes).toEqual([]);
      expect(t.locks.held.size).toBe(0);
      expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      expect(app.guard.warning()).toBe(mode !== "正常");
      if (mode === "正常") expect(savedLocal()?.working?.content).toBe(text);
      else expect(localStorage.getItem(storageKey)).toBe(old);
      expect(JSON.stringify(sessionStorage)).not.toContain(text);
      expect(checkpoints.size).toBe(0);
      expect(memories.size).toBe(0);
    }
  );
});
