// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：审核章节刷新、保存结果未知与保全失败交织时的写入和离开限制。
 */

import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { readFreshChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  entry,
  button,
  click,
  change,
  source,
  shell,
  savedLocal,
  storageKey,
  denyBackup
} from "../helpers/editor-session.ts";
import { draft, info, route } from "../helpers/revert.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const work = "最后一代尚未同步正文。";
const check = "查看保存结果";
const keep = "保留草稿稍后再编";
const action = (name: string) => screen.queryByRole("button", { name });
async function open() {
  const t = editorFixture();
  const app = await t.open();
  await click(entry);
  await click("显示格式标记");
  change(work);
  async function refresh() {
    await act(async () => {
      await readFreshChapterDetail(app.client, route, false, new AbortController().signal, "once");
    });
  }
  const go = vi.fn();
  function ask() {
    act(() => {
      expect(app.guard.intercept("route", go)).toBe(true);
    });
  }
  return { app, t, go, ask, refresh };
}
describe("#214 跨模块进度与写入权", () => {
  it.each(["正文先失败", "元数据先成功", "元数据超时", "正文失败后连续超时"] as const)(
    "自动保存回读时%s，本机配额不足仍能核实并保存后续输入",
    async (order) => {
      const t = editorFixture();
      const app = await t.open();
      await click(entry);
      await click("显示格式标记");
      const metadata = delayedRead<Response>();
      const retryMetadata = delayedRead<Response>();
      const body = delayedRead<Response>();
      t.metadata.mockReturnValueOnce(metadata.promise);
      t.chapter.mockReturnValueOnce(body.promise);
      const quota = denyBackup();
      vi.useFakeTimers();
      const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      try {
        change("内容一");
        await tick(5_050);
        expect(t.f.draft).toMatchObject({ draft_content_temp: "内容一", draft_revision: 5 });
        const request = app.requests.findLast((r) => r.path === info);
        expect(source().closest("[inert]")).toBeNull();
        change(work);
        expect(source()).toHaveValue(work);
        const current = t.f.snapshot();
        if (order === "元数据先成功") {
          metadata.resolve(writerJson(current.metadata));
          await tick(20);
        }
        body.resolve(
          order === "元数据超时" ? writerJson(current.chapter) : writerFailure("gitea.unavailable", 503)
        );
        await tick(20);
        if (order === "元数据超时" || order === "正文失败后连续超时") {
          await tick(30_000);
          expect(request?.init.signal?.aborted).toBe(true);
          expect(button(check).closest("[inert]")).not.toBeNull();
          if (order === "正文失败后连续超时") {
            t.metadata.mockReturnValueOnce(retryMetadata.promise);
            fireEvent.click(button("刷新"));
            await tick(30_050);
            expect(app.requests.findLast((r) => r.path === info)?.init.signal?.aborted).toBe(true);
          }
          expect(screen.getByText("章节信息刷新超时")).toBeVisible();
          expect(shell().getByText("暂时无法确认草稿是否已保存。")).toBeVisible();
          const retry = button("刷新");
          expect(retry.closest("[inert]")).toBeNull();
          const before = app.requests.length;
          fireEvent.click(retry);
          await tick(50);
          expect(app.requests.slice(before).map((r) => r.path)).toEqual([info]);
        } else if (order === "正文先失败") {
          expect(request?.init.signal?.aborted).toBe(false);
          metadata.resolve(writerJson(current.metadata));
          await tick(20);
        }
        expect(t.locks.held.size).toBe(1);
        expect(savedLocal()?.working).toBeFalsy();
        expect(shell().getByText(work)).toBeVisible();
        expect(button(check).closest("[inert]")).toBeNull();
        expect(button("保存版本")).toBeDisabled();
        await tick(5_100);
        expect(t.writes).toHaveLength(1);
        quota.mockRestore();
        fireEvent.click(button(check));
        await tick(50);
        expect(source()).toHaveValue(work);
        expect(t.writes).toHaveLength(1);
        await tick(5_100);
        expect(t.writes.map((w) => w.path)).toEqual([draft, draft]);
        expect(t.f.draft).toMatchObject({ draft_content_temp: work, draft_revision: 6 });
        expect(savedLocal()?.working).toMatchObject({
          content: work,
          sync_status: "synced_to_l2",
          draft_revision: 6
        });
      } finally {
        metadata.resolve(writerJson(t.f.snapshot().metadata));
        retryMetadata.resolve(writerJson(t.f.snapshot().metadata));
        body.resolve(writerJson(t.f.snapshot().chapter));
        await tick(50);
        vi.useRealTimers();
      }
    }
  );
  it("元数据先临时失败也要接收随后正文的撤权结果，清除编辑面并归还锁", async () => {
    const { t } = await open();
    const body = delayedRead<Response>();
    t.metadata.mockImplementationOnce(() => writerFailure("system.dependency_unavailable", 503));
    t.chapter.mockReturnValueOnce(body.promise);
    vi.useFakeTimers();
    try {
      change("保存后核实访问权限");
      await act(() => vi.advanceTimersByTimeAsync(5_050));
      expect(t.writes).toHaveLength(1);
      expect(t.locks.held.size).toBe(1);
      body.resolve(writerFailure("chapter.not_found", 404));
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(screen.getByText(/无法继续核实章节访问权限/u)).toBeVisible();
      expect(screen.queryByRole("region", { name: "作者编辑" })).toBeNull();
      expect(t.locks.held.size).toBe(0);
      expect(t.writes).toHaveLength(1);
    } finally {
      body.resolve(writerJson(t.f.snapshot().chapter));
      vi.useRealTimers();
    }
  });
  it("聚焦重读跨过五秒保存，原依据核实后只同步一次", async () => {
    const t = editorFixture();
    await t.open();
    await click(entry);
    await click("显示格式标记");
    vi.useFakeTimers();
    const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const pending = delayedRead<undefined>();
    const before = t.metadata.mock.calls.length;
    try {
      await tick(15_001);
      change(work);
      await tick(4_850);
      t.metadata.mockImplementation(async () => {
        await pending.promise;
        return writerJson(t.f.snapshot().metadata);
      });
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(t.metadata.mock.calls.length).toBeGreaterThan(before);
      await tick(600);
      expect(t.writes).toEqual([]);
      expect(savedLocal()?.working?.content).toBe(work);
    } finally {
      await act(async () => {
        pending.resolve(undefined);
        focusManager.setFocused(undefined);
        await vi.advanceTimersByTimeAsync(100);
      });
      vi.useRealTimers();
    }
    expect(t.writes.map((w) => w.path)).toEqual([draft]);
    expect(t.f.draft).toMatchObject({ draft_revision: 5, draft_content_temp: work });
    expect(savedLocal()?.working).toMatchObject({ sync_status: "synced_to_l2", draft_revision: 5 });
    expect(shell().getByText(/草稿已保存到作品/u)).toBeVisible();
    expect(shell().getByRole("textbox", { name: "正文与格式标记" })).toHaveValue(work);
    expect(button("保存版本")).toBeEnabled();
  });
  it.each(["已提交", "从未提交", "其他端进度"] as const)(
    "保存丢响应 %s，不因元数据改变自动离开或再发，手动核实前保持只读",
    async (mode) => {
      const { t, go, ask } = await open();
      const apply = t.save.getMockImplementation();
      if (!apply) throw Error("缺少模拟存储");
      t.save.mockImplementationOnce(async (raw) => {
        if (mode !== "从未提交") {
          await apply(raw);
          if (!t.f.draft.has_unpublished_draft) throw Error("未保存本次测试稿");
          if (mode === "其他端进度")
            t.f.draft = { ...t.f.draft, draft_revision: 6, draft_content_temp: "对端正文" };
        }
        throw Error("断开");
      });
      await click("保存版本");
      await click("确认保存");
      await screen.findByRole("button", { name: check });
      expect(button("保存版本")).toBeDisabled();
      expect(button("丢弃")).toBeDisabled();
      expect(shell().getByText(work)).toBeVisible();
      expect(t.writes.map((r) => r.path)).toEqual([draft]);
      ask();
      expect(button("保存为版本")).toBeDisabled();
      await click("继续编辑");
      expect(go).not.toHaveBeenCalled();
      const blocked = delayedRead<Response>();
      t.read.mockImplementationOnce(() => blocked.promise);
      try {
        await click(check);
        await waitFor(() => {
          expect(t.read).toHaveBeenCalledTimes(3);
        });
        expect(action("显示格式标记")).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
      } finally {
        await act(async () => {
          blocked.resolve(writerJson(t.f.draft));
          await blocked.promise;
        });
      }
      if (mode === "已提交") {
        await screen.findByText(/草稿已保存到作品/u);
        expect(button("保存版本")).toBeEnabled();
        expect(savedLocal()?.working).toMatchObject({
          sync_status: "synced_to_l2",
          draft_revision: 5,
          content: work
        });
      } else {
        await screen.findByRole("dialog", { name: /比较冲突/u });
        expect(button("保存版本")).toBeDisabled();
      }
      expect(t.writes.map((r) => r.path)).toEqual([draft]);
    }
  );
  it.each(["BLOCKED", "APPROVED"] as const)(
    "状态变为 %s 时 L1 失败，保留可复制正文，不循环重试或丢失",
    async (status) => {
      const { t, refresh, ask, go } = await open();
      const fault = denyBackup();
      let attempts = 0;
      const denied = fault.getMockImplementation();
      if (!denied) throw Error("缺少配额反例");
      fault.mockImplementation(function (this: Storage, k, v) {
        if (k === storageKey && ++attempts > 4) {
          fault.mockRestore();
          localStorage.setItem(k, v);
          return;
        }
        denied.call(this, k, v);
      });
      t.f.changes = { ...t.f.changes, status, revision: 8 };
      await refresh();
      await waitFor(() => {
        expect(attempts).toBeGreaterThan(0);
      });
      expect(attempts).toBe(1);
      expect(button("保存版本")).toBeDisabled();
      expect(button("丢弃")).toBeDisabled();
      expect(shell().getByText(work)).toBeVisible();
      expect(shell().getByText(/本机备份失败/u)).toBeVisible();
      expect(t.locks.held.size).toBe(1);
      ask();
      await click(keep);
      expect(go).not.toHaveBeenCalled();
      fault.mockRestore();
      await click(keep);
      expect(go).toHaveBeenCalledOnce();
      expect(savedLocal()?.working).toMatchObject({ content: work, chapter_revision: 7 });
      expect(t.writes).toEqual([]);
    }
  );
  it("已有冲突时外部修订不能擅自关闭比较并放行导航", async () => {
    const { t, refresh, ask, go } = await open();
    t.save.mockRejectedValueOnce(Error("断开"));
    await click("保存版本");
    await click("确认保存");
    await click(check);
    await screen.findByRole("dialog");
    await click("稍后处理");
    t.f.changes = { ...t.f.changes, status: "APPROVED", revision: 8 };
    await refresh();
    await screen.findByText("已通过");
    await click("查看草稿冲突");
    expect(screen.getByRole("dialog")).toHaveTextContent("章节已更新");
    expect(screen.queryByRole("combobox", { name: "选择要保留的正文" })).toBeNull();
    expect(action("使用已保存的版本")).toBeNull();
    await click("稍后处理");
    ask();
    expect(button("保存为版本")).toBeDisabled();
    await click("继续编辑");
    expect(go).not.toHaveBeenCalled();
    expect(savedLocal()?.working?.content).toBe(work);
    expect(t.writes.map((w) => w.path)).toEqual([draft]);
  });
});
