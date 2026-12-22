// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实编辑入口核对 Unicode 上限、对比方向和独立的审核资格。
 */

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  entry,
  shell,
  source,
  button,
  click,
  change,
  savedLocal,
  seedLocal,
  storageKey,
  decide
} from "../helpers/editor-session.ts";
import { backup } from "../helpers/editor-startup.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const exact = "雨".repeat(499_999) + "𠮷";
const excess = exact + "夜";
const action = (name: string) => screen.queryByRole("button", { name });
describe("#214 码点上限和原文读取", () => {
  it.each([false, true])("超限正式版在本人确认上次登录的发布备份后可审核，云端稿 %s", async (cloud) => {
    const t = editorFixture(cloud ? d.known : d.absent, { content_markdown: excess });
    const raw = seedLocal(null, true, true);
    await t.open();
    await click("准备审核决定");
    await screen.findByText(/还不确定最新的修改有没有备份/u);
    expect(action("确认通过")).toBeNull();
    const claims = t.locks.claims.length;
    await click(cloud ? "对比当前版本" : "查看只读原文");
    const name = cloud ? "本地逐行对比" : "只读正文";
    await shell().findByRole("region", { name });
    expect(t.locks.claims).toHaveLength(claims);
    await click("核对本机副本");
    await screen.findByRole("button", { name: "允许检查本机副本" });
    expect(t.locks.held.size).toBe(1);
    expect(document.body).not.toHaveTextContent(backup.content);
    await click("允许检查本机副本");
    await shell().findByRole("region", { name });
    expect(shell().getByText(/本机副本已检查/u)).toBeVisible();
    expect(t.locks.held.size).toBe(0);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(action("保存版本")).toBeNull();
    expect(t.writes).toEqual([]);
    await click("准备审核决定");
    await click("确认通过");
    await click(cloud ? "通过并保留草稿" : "提交决定 · 确认通过");
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    expect(t.writes.map((r) => r.path)).toEqual([decide]);
    expect(localStorage.getItem(storageKey)).toBe(raw);
    expect(t.locks.held.size).toBe(0);
  });
  it.each(["锁忙", "拒绝", "副本换代", "未同步工作稿"] as const)(
    "超限章节核对本机副本时%s，不能授权审核或写回",
    async (mode) => {
      const t = editorFixture(d.absent, { content_markdown: excess });
      let raw = seedLocal(mode === "未同步工作稿" ? "本机私稿" : null, true, true);
      await t.open();
      await screen.findByRole("button", { name: "核对本机副本" });
      t.locks.state.busy = mode === "锁忙";
      await click("核对本机副本");
      if (mode === "锁忙") {
        await screen.findByText(/本章已在另一页打开/u);
        expect(action("接手编辑")).toBeNull();
        expect(action("允许检查本机副本")).toBeNull();
        t.locks.state.busy = false;
      } else {
        await screen.findByRole("dialog");
        expect(document.body).not.toHaveTextContent(/本机私稿|上一次发布的本地备份/u);
        if (mode === "副本换代") raw = seedLocal("新副本", true, true);
        await click(mode === "拒绝" ? "暂不检查" : "允许检查本机副本");
        if (mode === "副本换代") await screen.findByText(/本地副本已变化/u);
      }
      await waitFor(() => {
        expect(t.locks.held.size).toBe(0);
      });
      await click("准备审核决定");
      await screen.findByText(/还不确定最新的修改有没有备份/u);
      expect(action("确认通过")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(localStorage.getItem(storageKey)).toBe(raw);
      expect(t.writes).toEqual([]);
    }
  );
  it("本人确认期间正文变短也不能把核对升级为编辑", async () => {
    const t = editorFixture(d.absent, { content_markdown: excess });
    const raw = seedLocal(null, true, true);
    await t.open();
    await click("核对本机副本");
    await screen.findByRole("dialog");
    t.f.changes = { ...t.f.changes, revision: 8, git_ref: "b".repeat(40), content_markdown: "短正文" };
    await click("允许检查本机副本");
    expect(await shell().findByRole("region", { name: "只读正文" })).toHaveTextContent("短正文");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(t.locks.held.size).toBe(0);
    expect(localStorage.getItem(storageKey)).toBe(raw);
    expect(t.writes).toEqual([]);
  });
  it("500,000 码点仍可修改，粘贴越界拒绝整笔，退出保留最后合法输入", async () => {
    const t = editorFixture(d.absent, { content_markdown: exact });
    await t.open();
    await click(entry);
    await screen.findByRole("button", { name: "保存版本" });
    if (action("显示格式标记")) await click("显示格式标记");
    expect((source() as HTMLTextAreaElement).value === exact).toBe(true);
    expect(button("保存版本")).toBeEnabled();
    change(excess);
    expect(shell().getByRole("alert")).toHaveTextContent("50 万个字符");
    expect((source() as HTMLTextAreaElement).value === exact).toBe(true);
    const next = "城" + exact.slice(1);
    change(next);
    await click("退出编辑");
    await click("保留草稿稍后再编");
    expect(savedLocal()?.working?.content === next).toBe(true);
    expect(t.writes).toEqual([]);
  });
  it.each([false, true])("500,001 码点只读，保留全量与审核，云端稿 %s", async (cloud) => {
    const t = editorFixture(cloud ? d.known : d.absent, { content_markdown: excess });
    const app = await t.open();
    await screen.findByRole("button", { name: "准备审核决定" });
    expect(shell().getByText(/50 万个字符/u)).toBeVisible();
    expect(action(entry)).toBeNull();
    if (cloud) {
      expect(button("继续编辑")).toBeDisabled();
      expect(button("丢弃")).toBeDisabled();
    }
    await click(cloud ? "对比当前版本" : "查看只读原文");
    await screen.findByRole("button", { name: "返回章节" });
    const panel = shell().getByRole("region", { name: cloud ? "本地逐行对比" : "只读正文" });
    expect(panel.querySelector("pre")?.textContent === excess).toBe(true);
    fireEvent.keyDown(panel, { key: "Enter", ctrlKey: true });
    fireEvent.paste(panel, { clipboardData: { getData: () => "绕过长度" } });
    expect(screen.queryByRole("textbox")).toBeNull();
    for (const name of ["显示格式标记", "保存版本", "返回排版视图", "确认保存"])
      expect(action(name)).toBeNull();
    expect(t.writes).toHaveLength(0);
    expect(t.locks.held.size).toBe(0);
    expect(app.requests.some((r) => r.path.includes("diff"))).toBe(false);
    await click("准备审核决定");
    await click("确认通过");
    expect(t.writes).toHaveLength(0);
    await click(cloud ? "通过并保留草稿" : "提交决定 · 确认通过");
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    await waitFor(() => {
      expect(t.locks.held.size).toBe(0);
    });
    expect(t.writes.map((r) => r.path)).toEqual([decide]);
  });
});
