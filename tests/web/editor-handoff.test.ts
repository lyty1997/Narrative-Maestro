// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一章节页面交叉验证编辑器、审核面板与同章写入资格。
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  me,
  project,
  entry,
  source,
  button,
  click,
  change,
  savedLocal,
  storageKey,
  decide,
  denyBackup
} from "../helpers/editor-session.ts";
import { official } from "../helpers/editor-startup.ts";
import { CHAPTER, EVENT, SHA } from "../helpers/writer-fixture.ts";
import { writerFailure } from "../helpers/writer-stream.ts";
import { draft, revertServer } from "../helpers/revert.ts";
import { BASE } from "../helpers/versions.ts";
import { openVersionText, mountChapterWorkspace } from "../helpers/chapter-workspace.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const work = "本页刚刚修改的 B 𠮷";
const approve = "确认通过",
  accept = "通过并保留草稿";
const prepare = "准备审核决定",
  compare = "对比正式版与工作稿";
const action = (name: string) => screen.queryByRole("button", { name });
async function editing(cloud = false) {
  const t = editorFixture(cloud ? d.known : d.absent);
  const app = await t.open();
  await click(cloud ? "继续编辑" : entry);
  await click("显示格式标记");
  change(work);
  return { t, app };
}
describe("#214 编辑与审核共用一份持有权", () => {
  it.each([false, true])("本页保全尚未同步的工作稿，比较对象是最新一代（有云端稿 %s）", async (cloud) => {
    const { t } = await editing(cloud);
    await click(prepare);
    await screen.findByRole("button", { name: approve });
    expect(t.locks.claims).toHaveLength(1);
    expect(savedLocal()?.working?.content).toBe(work);
    expect(button("保存版本")).toBeDisabled();
    await click(approve);
    expect(button(accept)).toBeEnabled();
    await click(compare);
    const panel = await screen.findByRole("region", { name: "本地逐行对比" });
    expect([...panel.querySelectorAll("pre")].slice(0, 2).map((p) => p.textContent)).toEqual([
      official,
      work
    ]);
    expect(action(accept)).toBeNull();
    await click("返回审核");
    expect(button(compare)).toHaveFocus();
    expect(button("保存版本")).toBeEnabled();
    expect(source()).toHaveValue(work);
    expect(t.locks.held.size).toBe(1);
    expect(t.writes).toEqual([]);
  });
  it.each([
    ["APPROVED", approve, accept],
    ["REVISING", "修改章节", "提交决定 · 修改章节"],
    ["BLOCKED", "暂停自动生成", "提交决定 · 暂停自动生成"]
  ] as const)("批准或暂停 %s 只推进 A，旧工作稿重新核对", async (status, select, submit) => {
    const { t } = await editing(true);
    await click(prepare);
    await click(select);
    expect(t.writes).toEqual([]);
    const b = localStorage.getItem(storageKey);
    expect(savedLocal()?.working?.content).toBe(work);
    const stale = button("保存版本");
    await click(submit);
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    await waitFor(() => {
      expect(t.locks.held.size).toBe(0);
    });
    expect(localStorage.getItem(storageKey)).toBe(b);
    fireEvent.click(stale);
    expect(t.writes).toMatchObject([
      { path: decide, data: { chapter_revision: 7, review_report_id: EVENT, decision: status } }
    ]);
    expect(t.f.draft).toEqual(d.known);
    expect(action("保存版本")).toBeNull();
    await click("继续编辑");
    const conflict = await screen.findByRole("dialog");
    expect(conflict).toHaveTextContent(work);
    if (status === "APPROVED") expect(button("保存版本")).toBeDisabled();
    else expect(action("保存版本")).toBeNull();
    expect(t.writes).toHaveLength(1);
    fireEvent.change(screen.getByRole("combobox", { name: "选择要保留的正文" }), { target: { value: "l1" } });
    await click("基于当前版本继续编辑");
    expect(t.writes).toHaveLength(1);
    await click("确认采用这份正文");
    await click("显示格式标记");
    expect(source()).toHaveValue(work);
    expect(t.writes.slice(1)).toMatchObject([
      {
        path: draft,
        data: { chapter_revision: 8, draft_revision: 4, draft_content_temp: work, adopt_current_base: true }
      }
    ]);
  });
  it.each([0, 4_690])("输入后 %i 毫秒申请通过，自动保存不能抢占两份章节读回", async (elapsed) => {
    const t = editorFixture(d.known);
    await t.open();
    await click("继续编辑");
    await click("显示格式标记");
    const pending = delayedRead<undefined>();
    vi.useFakeTimers();
    try {
      change(work);
      await act(() => vi.advanceTimersByTimeAsync(elapsed));
      fireEvent.click(button(prepare));
      await act(() => vi.advanceTimersByTimeAsync(20));
      fireEvent.click(button(approve));
      for (const read of [t.metadata, t.chapter]) {
        const respond = read.getMockImplementation();
        if (!respond) throw Error("缺少章节响应");
        read.mockClear().mockImplementationOnce(async () => {
          await pending.promise;
          return respond();
        });
      }
      fireEvent.click(button(accept));
      await act(() => vi.advanceTimersByTimeAsync(500));
      pending.resolve(undefined);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect([t.metadata.mock.calls.length, t.chapter.mock.calls.length]).toEqual([1, 1]);
      expect(
        screen.getByText(
          /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
        )
      ).toBeVisible();
      expect(t.writes).toMatchObject([{ path: decide }]);
      expect(t.locks.held.size).toBe(0);
      expect(savedLocal()?.working?.content).toBe(work);
      expect(t.f.draft).toEqual(d.known);
    } finally {
      pending.resolve(undefined);
      vi.useRealTimers();
    }
  });
  it("无精确副本时阻断三个决定并保留编辑权", async () => {
    const { t } = await editing();
    denyBackup();
    await click(prepare);
    await screen.findByText(/请先回到编辑器/u);
    for (const name of [approve, "修改章节", "暂停自动生成"]) expect(action(name)).toBeNull();
    expect(t.locks.held.size).toBe(1);
    expect(source()).toHaveValue(work);
    expect(t.writes).toEqual([]);
  });
  it.each(["编辑", "确认离开", "选择决定", "确认保存"])(
    "浏览器在%s时收回独占锁，旧输入与离开回调失效",
    async (mode) => {
      const { t, app } = await editing();
      const field = source();
      const go = vi.fn();
      if (mode === "选择决定") {
        await click(prepare);
        await click(approve);
      } else if (mode === "确认离开")
        act(() => {
          app.guard.intercept("route", go);
        });
      else if (mode === "确认保存") {
        await click("保存版本");
        await screen.findByRole("button", { name: "确认保存" });
      }
      const saved = localStorage.getItem(storageKey);
      const stale = action(accept) ?? action("确认保存") ?? action("保留草稿稍后再编");
      await act(async () => {
        t.locks.drop();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      });
      expect(action("重新核对")).toBeEnabled();
      expect(screen.getByText(/本章编辑权已中断/u)).toBeVisible();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(app.guard.intercept("logout", vi.fn())).toBe(false);
      expect(go).not.toHaveBeenCalled();
      if (stale) fireEvent.click(stale);
      fireEvent.change(field, { target: { value: "失效修改" } });
      expect(localStorage.getItem(storageKey)).toBe(saved);
      expect(t.writes).toEqual([]);
      expect(t.locks.held.size).toBe(0);
    }
  );
});

describe("#214 恢复版本时保留本页修改", () => {
  async function openHistory(sha: string) {
    const server = revertServer();
    const t = editorFixture();
    const app = await mountChapterWorkspace(
      (path, init) => (path === me || path === project ? t.serve(path, init) : server.serve(path, init)),
      true,
      "OUTLINE"
    );
    await click("继续编辑");
    await click("显示格式标记");
    change(work);
    await click("查看版本历史");
    await openVersionText(sha);
    return { t, app, server };
  }
  async function sameVersion() {
    const page = await openHistory(SHA);
    await click("恢复此版本");
    await screen.findByRole("dialog", { name: "恢复到这个版本？" });
    fireEvent.click(screen.getByRole("checkbox", { name: "恢复后重新提交审核" }));
    fireEvent.change(screen.getByRole("textbox", { name: "恢复说明" }), {
      target: { value: "恢复渡口" }
    });
    return page;
  }
  it("同版不重审，草稿迟于详情返回后仍可在原编辑期续写", async () => {
    const { t, app, server } = await sameVersion();
    const pending = delayedRead<undefined>();
    const read = server.server.draft;
    server.server.draft = vi.fn(async () => {
      await pending.promise;
      return read();
    });
    vi.useFakeTimers();
    try {
      fireEvent.click(button("确认恢复"));
      // 读回慢于自动保存的剩余时间。原编辑器不能抢占本轮读取或提前提交草稿。
      await act(() => vi.advanceTimersByTimeAsync(5_500));
      expect(server.server.draft).toHaveBeenCalledOnce();
      expect(button("保存版本")).toBeDisabled();
    } finally {
      await act(async () => {
        pending.resolve(undefined);
        await vi.advanceTimersByTimeAsync(100);
      });
      vi.useRealTimers();
    }
    await screen.findByText(/草稿仍然对应当前正式版/u);
    expect(button("保存版本")).toBeEnabled();
    expect(app.client.getQueryState(qk.chapterDraft(CHAPTER))?.isInvalidated).toBe(false);
    expect(t.locks.claims).toHaveLength(1);
    expect(savedLocal()?.working?.content).toBe(work);
    expect(source()).toHaveValue(work);
    change(work + "续");
    expect(source()).toHaveValue(work + "续");
    expect(server.state.draft).toEqual(d.known);
    expect(server.posts).toHaveLength(1);
    expect(app.requests.filter((r) => r.init.method !== "GET")).toHaveLength(1);
  });
  it("同版回退读回失败，明确重读成功后恢复编辑，不重复回退", async () => {
    const { t, server } = await sameVersion();
    const read = server.server.draft;
    server.server.draft = () => writerFailure("system.dependency_unavailable", 503);
    await click("确认恢复");
    await screen.findByRole("button", { name: "重新加载恢复结果" });
    expect(button("保存版本")).toBeDisabled();
    const pending = delayedRead<undefined>();
    server.server.draft = vi.fn(async () => {
      await pending.promise;
      return read();
    });
    try {
      await click("重新加载恢复结果");
      await waitFor(() => {
        expect(server.server.draft).toHaveBeenCalledOnce();
        expect(screen.getByText(/章节已有变化，编辑已暂停/u)).toBeVisible();
      });
    } finally {
      await act(async () => {
        pending.resolve(undefined);
        await pending.promise;
      });
    }
    await screen.findByText(/草稿仍然对应当前正式版/u);
    expect(button("保存版本")).toBeEnabled();
    expect(t.locks.claims).toHaveLength(1);
    expect(server.posts).toHaveLength(1);
    expect(savedLocal()?.working?.content).toBe(work);
  });
  it.each(["取消", "提交", "撤销资格", "无备份"])(
    "历史入口 %s 按同一把锁处理，不能借机发布或删除工作稿",
    async (mode) => {
      const { t, app, server } = await openHistory(BASE);
      if (mode === "无备份") denyBackup();
      await click("恢复此版本");
      if (mode === "无备份") {
        await screen.findByText(/请先回到编辑器/u);
        expect(action("确认恢复")).toBeNull();
        expect(source()).toHaveValue(work);
        expect(t.locks.held.size).toBe(1);
      } else {
        const dialog = await screen.findByRole("dialog", { name: "恢复到这个版本？" });
        expect(dialog).toBeVisible();
        expect(button("保存版本")).toBeDisabled();
        expect(t.locks.claims).toHaveLength(1);
        const raw = localStorage.getItem(storageKey);
        expect(savedLocal()?.working?.content).toBe(work);
        const submit = button("确认恢复");
        if (mode === "提交") {
          fireEvent.click(screen.getByRole("checkbox", { name: "恢复后重新提交审核" }));
          fireEvent.change(screen.getByRole("textbox", { name: "恢复说明" }), {
            target: { value: "恢复渡口" }
          });
          await click("确认恢复");
          await screen.findByText(/已恢复正文并保存为新版本/u);
          await waitFor(() => {
            expect(t.locks.held.size).toBe(0);
          });
          await click("继续编辑");
          const conflict = await screen.findByRole("dialog");
          expect(conflict).toHaveTextContent(work);
          expect(button("保存版本")).toBeDisabled();
        } else if (mode === "撤销资格") {
          await act(async () => {
            t.locks.drop();
            await Promise.resolve();
          });
          await screen.findByText(/本章编辑权已中断/u);
          fireEvent.click(submit);
        } else {
          await click("取消恢复");
          await waitFor(() => {
            expect(button("保存版本")).toBeEnabled();
          });
          expect(t.locks.held.size).toBe(1);
          expect(source()).toHaveValue(work);
        }
        expect(localStorage.getItem(storageKey)).toBe(raw);
      }
      expect(server.state.draft).toEqual(d.known);
      expect(app.requests.filter((r) => r.init.method !== "GET")).toHaveLength(mode === "提交" ? 1 : 0);
      expect(server.posts).toHaveLength(mode === "提交" ? 1 : 0);
    }
  );
});
