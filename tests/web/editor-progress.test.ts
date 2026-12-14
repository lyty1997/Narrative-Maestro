// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：审核章节刷新、保存结果未知与保全失败交织时的写入和离开限制。
 */

import { act, screen, waitFor } from "@testing-library/react";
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
  shell,
  savedLocal,
  storageKey,
  denyBackup
} from "../helpers/editor-session.ts";
import { draft, route } from "../helpers/revert.ts";
import { writerJson } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const work = "最后一代尚未同步正文。";
const check = "重新核实云端草稿";
const keep = "保留草稿稍后再编";
const action = (name: string) => screen.queryByRole("button", { name });
async function open() {
  const t = editorFixture();
  const app = await t.open();
  await click(entry);
  await click("查看源码");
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
        expect(action("查看源码")).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
      } finally {
        await act(async () => {
          blocked.resolve(writerJson(t.f.draft));
          await blocked.promise;
        });
      }
      if (mode === "已提交") {
        await screen.findByText(/草稿已保存到云端/u);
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
      expect(shell().getByText(/本地备份失败/u)).toBeVisible();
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
    expect(screen.getByRole("dialog")).toHaveTextContent("章节依据已更新");
    expect(screen.queryByRole("combobox", { name: "选择要保留的正文" })).toBeNull();
    expect(action("接受服务端")).toBeNull();
    await click("稍后处理");
    ask();
    expect(button("保存为版本")).toBeDisabled();
    await click("继续编辑");
    expect(go).not.toHaveBeenCalled();
    expect(savedLocal()?.working?.content).toBe(work);
    expect(t.writes.map((w) => w.path)).toEqual([draft]);
  });
});
