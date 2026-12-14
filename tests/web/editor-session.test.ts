// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节进入期间的读取竞争、侧栏资格以及持有期终止后的旧命令。
 */

import { act, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { ChapterWriting } from "../../apps/web/src/features/chapters/chapter-writing.ts";
import { readCurrentChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { EditorSession, type EditorView } from "../../apps/web/src/features/editor/editor-session.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  entry,
  click,
  seedLocal,
  savedLocal,
  storageKey
} from "../helpers/editor-session.ts";
import { userSession } from "../helpers/local-drafts.ts";
import { route } from "../helpers/revert.ts";
import { CHAPTER } from "../helpers/writer-fixture.ts";
import { writerJson } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const text = "本页私稿。";
async function routeFixture() {
  const t = editorFixture();
  const app = await t.open();
  await screen.findByRole("button", { name: entry });
  const client = app.client;
  const access = new ChapterWriting(client, route, userSession);
  const updates: EditorView[] = [];
  const session = new EditorSession(client, access, "edit", (v) => {
    updates.push(v);
  });
  const current = () => {
    const value = readCurrentChapterDetail(client, route, false, "command");
    if (!value) throw Error("缺少已核验的元数据");
    return value;
  };
  return { t, app, client, access, updates, session, current };
}

describe("#214 编辑期身份、读取与交接", () => {
  it.each(["复制", "状态", "过期", "重复"] as const)("入口元数据 %s 不能另起编辑期", async (mode) => {
    const { t, session, current } = await routeFixture();
    const start = current();
    if (mode === "过期") session.close();
    if (mode === "重复")
      await act(async () => {
        await session.open(start);
      });
    await act(async () => {
      await session.open(
        mode === "复制" ? { ...start } : mode === "状态" ? { ...start, status: "REVISING" } : start
      );
    });
    expect(t.locks.claims).toHaveLength(mode === "重复" ? 1 : 0);
    expect(t.read).toHaveBeenCalledTimes(mode === "重复" ? 1 : 0);
    expect(t.writes).toEqual([]);
    session.close();
  });
  it.each(["account", "workspace", "chapter", "read"] as const)(
    "离开期间 %s 迟到，无本机读取和旧缓存",
    async (kind) => {
      const { t, app } = await routeFixture();
      const blocked = delayedRead<Response>();
      seedLocal(text, false, true);
      const reads = vi.spyOn(Storage.prototype, "getItem");
      t[kind].mockImplementationOnce(() => blocked.promise);
      const before = t[kind].mock.calls.length;
      await click(entry);
      await waitFor(() => {
        expect(t[kind].mock.calls.length).toBeGreaterThan(before);
      });
      await click("返回章节");
      await act(async () => {
        blocked.resolve(
          writerJson(
            { account: userSession, workspace: {}, chapter: t.f.snapshot().chapter, read: d.absent }[kind]
          )
        );
        await blocked.promise;
      });
      expect(reads).not.toHaveBeenCalledWith(storageKey);
      expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      expect(document.body).not.toHaveTextContent(text);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(t.locks.held.size).toBe(0);
      expect(t.writes).toHaveLength(0);
    }
  );
  it("前一轮本人确认失锁后，关闭旧窗口不影响新持有者", async () => {
    const { t, session, current, client, access } = await routeFixture();
    const raw = seedLocal(text, false, true);
    await act(async () => {
      await session.open(current());
    });
    const seen = session.view;
    if (seen.kind !== "confirm") throw Error("本人确认入口缺失");
    await act(async () => {
      t.locks.drop();
      await Promise.resolve();
    });
    expect(session.view.kind).toBe("failed");
    const next = new EditorSession(client, access, "edit", () => undefined);
    await act(async () => {
      await next.open(current());
    });
    expect(next.view.kind).toBe("confirm");
    await session.confirm(seen);
    session.close();
    expect(client.getQueryData(qk.chapterDraft(CHAPTER))).toEqual(d.absent);
    expect(localStorage.getItem(storageKey)).toBe(raw);
    expect(t.locks.held.size).toBe(1);
    next.close();
  });
  it("侧栏和同页借用按实际命令复核，不能从旧回调再入", async () => {
    const { t, session, access, current, client } = await routeFixture();
    await act(async () => {
      await session.open(current());
    });
    const view = session.view;
    if (view.kind !== "editing") throw Error("编辑期缺失");
    const allowed = () => session.canWrite(view);
    const acquire = () => access.acquire(new AbortController().signal);
    expect(allowed()).toBe(true);
    expect(view.sync.change(text)).toBe(true);
    session.block(true);
    expect(allowed()).toBe(false);
    await expect(acquire()).rejects.toThrow();
    session.block(false);
    const loan = await acquire();
    if (!loan) throw Error("缺少借用");
    expect(savedLocal()?.working?.content).toBe(text);
    expect(t.locks.claims).toHaveLength(1);
    expect(allowed()).toBe(false);
    expect(view.sync.change("未授权")).toBe(false);
    await expect(acquire()).rejects.toThrow();
    const work = await access.readDraft(loan, current(), new AbortController().signal);
    if (work.kind !== "protected") throw Error("缺少保全凭据");
    expect(work.markdown).toBe(text);
    expect(work.isCurrent()).toBe(true);
    loan.release();
    expect(work.isCurrent()).toBe(false);
    const after = session.view;
    if (after.kind !== "editing") throw Error("编辑期丢失");
    expect(session.canWrite(after)).toBe(true);
    expect(allowed()).toBe(false);
    client.removeQueries({ queryKey: qk.chapterDraft(CHAPTER) });
    expect(session.canWrite(after)).toBe(false);
    await expect(acquire()).rejects.toThrow();
    session.close();
    session.close();
    expect(t.writes).toEqual([]);
    expect(session.canWrite(after)).toBe(false);
    expect(loan.isCurrent()).toBe(false);
    expect(view.sync.change("退役后修改")).toBe(false);
  });
});
