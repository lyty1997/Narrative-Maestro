// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对编辑期间访问被撤销时旧内容不可再见，临时读取失败仍需保全。
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  observeChapterRequests,
  captureChapterFailure
} from "../../apps/web/src/features/chapters/chapter-request.ts";
import { DraftReadMismatchError, readChapterDraft } from "../../apps/web/src/features/chapters/draft-read.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { readFreshChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import {
  editorAuth,
  me,
  project,
  decide,
  setupEditorRoute,
  editorFixture,
  entry,
  button,
  click,
  change,
  seedLocal,
  savedLocal,
  storageKey
} from "../helpers/editor-session.ts";
import { history, route, revertServer } from "../helpers/revert.ts";
import { openVersionText, mountChapterWorkspace } from "../helpers/chapter-workspace.ts";
import { BASE } from "../helpers/versions.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
import { CHAPTER, OTHER } from "../helpers/writer-fixture.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const text = "只属于原作者的 L1 副本。";
const action = (name: string) => screen.queryByRole("button", { name });
describe("#214 进入后失去访问资格", () => {
  it.each([
    "元数据",
    "正式正文",
    "正文错项目",
    "正文错章",
    "请求同步",
    "请求发布",
    "请求删除",
    "对账撤权",
    "对账错章"
  ] as const)("%s 返回明确不可访问，原编辑期不可导出复制或回写", async (reason) => {
    const t = editorFixture();
    seedLocal(text, true);
    const app = await t.open();
    await click(entry);
    await click("显示格式标记");
    const stale = button("保存版本");
    const missing = () => writerFailure("chapter.not_found", 404);
    if (reason.startsWith("对账")) {
      t.save.mockRejectedValueOnce(Error("迟到响应"));
      t.read.mockImplementationOnce(
        reason === "对账撤权" ? missing : () => writerJson({ ...t.f.draft, chapter_id: OTHER })
      );
      await click("保存版本");
      await click("确认保存");
    } else if (reason.startsWith("请求")) {
      if (reason === "请求删除") {
        t.drop.mockImplementationOnce(missing);
        await click("丢弃");
        await click("确认丢弃");
      } else {
        if (reason === "请求同步") t.save.mockImplementationOnce(missing);
        else t.send.mockImplementationOnce(missing);
        await click("保存版本");
        await click("确认保存");
      }
    } else {
      if (reason === "元数据") t.metadata.mockImplementationOnce(missing);
      else if (reason === "正式正文") t.chapter.mockImplementationOnce(missing);
      else
        t.chapter.mockImplementationOnce(() =>
          writerJson({
            ...t.f.snapshot().chapter,
            ...(reason === "正文错章" ? { id: OTHER } : { project_id: OTHER })
          })
        );
      await act(async () => {
        await expect(
          readFreshChapterDetail(app.client, route, reason !== "元数据", new AbortController().signal, "once")
        ).rejects.toThrow();
      });
    }
    await waitFor(() => {
      expect(t.locks.held.size).toBe(0);
    });
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(document.body).not.toHaveTextContent(text);
    expect(action("复制原文")).toBeNull();
    expect(action("保存版本")).toBeNull();
    expect(action("导出本页正文")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(app.guard.intercept("route", vi.fn())).toBe(false);
    expect(savedLocal()?.working?.content).toBe(text);
    expect(savedLocal()?.backup).not.toBeNull();
    const before = localStorage.getItem(storageKey);
    const size = t.writes.length;
    fireEvent.click(stale);
    expect(localStorage.getItem(storageKey)).toBe(before);
    expect(t.writes).toHaveLength(size);
  });
  it("正文 503 暂停授权，仍保留最新输入并允许主动留稿", async () => {
    const t = editorFixture();
    const app = await t.open();
    await click(entry);
    await click("显示格式标记");
    change(text);
    t.chapter.mockImplementationOnce(() => writerFailure("internal_error", 503));
    await act(async () => {
      await expect(
        readFreshChapterDetail(app.client, route, true, new AbortController().signal, "once")
      ).rejects.toThrow();
    });
    await waitFor(() => {
      expect(button("保存版本")).toBeDisabled();
    });
    expect(t.locks.held.size).toBe(1);
    await click("退出编辑");
    await click("保留草稿稍后再编");
    expect(savedLocal()?.working?.content).toBe(text);
    expect(t.writes).toHaveLength(0);
  });
});

describe("#214 被动失效针对已授权的整个查看期", () => {
  it.each(["只读", "确认", "比较", "离开提示"] as const)(
    "撤权时卸载%s，后续 503 不让旧视图复活",
    async (mode) => {
      const t = editorFixture();
      if (mode === "只读") t.locks.state.busy = true;
      const raw = seedLocal(text, true, mode === "确认");
      const app = await t.open();
      await click(entry);
      if (mode === "确认") await screen.findByRole("button", { name: "允许检查本机副本" });
      else if (mode === "只读") await screen.findByRole("button", { name: "接手编辑" });
      else if (mode === "比较") {
        await click("对比当前版本");
        const comparison = await screen.findByRole("region", { name: "本地逐行对比" });
        expect(comparison.querySelectorAll("pre")[1]?.textContent).toBe(text);
        await click("收起对比");
        await click("对比当前版本");
      } else await click("退出编辑");
      const stale = action("保留草稿稍后再编") ?? action("允许检查本机副本") ?? action("接手编辑");
      t.chapter
        .mockImplementationOnce(() => writerFailure("chapter.not_found", 404))
        .mockImplementationOnce(() => writerFailure("internal_error", 503));
      await act(async () => {
        for (let i = 0; i < 2; i++)
          await expect(
            readFreshChapterDetail(app.client, route, true, new AbortController().signal, "once")
          ).rejects.toThrow();
      });
      expect(screen.getByText(/无法继续核实章节访问权限/u)).toBeVisible();
      if (stale) fireEvent.click(stale);
      expect(t.locks.held.size).toBe(0);
      expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.body).not.toHaveTextContent(text);
      expect(localStorage.getItem(storageKey)).toBe(raw);
      expect(t.writes).toEqual([]);
    }
  );
});

describe("#214 平行入口读取草稿遇到撤权", () => {
  it.each(["审核对比", "准备决定", "发布读回", "只读比较"] as const)(
    "%s 发现无访问权或错章，不能让原稿停留在编辑区",
    async (mode) => {
      const t = editorFixture(draftSamples.known);
      const app = await t.open();
      if (mode === "只读比较") t.locks.state.busy = true;
      await click("继续编辑");
      if (mode === "只读比较") await screen.findByRole("button", { name: "接手编辑" });
      else {
        await click("显示格式标记");
        change(text);
      }
      if (mode === "发布读回") t.read.mockImplementationOnce(() => writerJson(t.f.draft));
      if (mode === "准备决定")
        t.read.mockImplementationOnce(() => writerJson({ ...t.f.draft, chapter_id: OTHER }));
      else t.read.mockImplementationOnce(() => writerFailure("chapter.not_found", 404));
      if (mode === "发布读回") {
        await click("保存版本");
        await click("确认保存");
      } else await click(mode === "准备决定" ? "准备审核决定" : "对比正式版与工作稿");
      await waitFor(() => {
        expect(t.read.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
      await waitFor(() => {
        expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      });
      expect(t.locks.held.size).toBe(0);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(action("保存版本")).toBeNull();
      expect(action("接手编辑")).toBeNull();
      expect(document.body).not.toHaveTextContent(text);
      expect(app.guard.intercept("route", vi.fn())).toBe(false);
      expect(t.writes).toHaveLength(mode === "发布读回" ? 2 : 0);
    }
  );
});

describe("#214 章内其他面板发现撤权", () => {
  it("独立审核中元数据确认缺章，仍显示缺章提示且清理两种详情和历史缓存", async () => {
    const t = editorFixture(draftSamples.known);
    const app = await t.open();
    await click("对比正式版与工作稿");
    await screen.findByRole("region", { name: "本地逐行对比" });
    app.client.setQueryData(qk.chapterVersionContent(CHAPTER, BASE), { text });
    t.metadata.mockImplementationOnce(() => writerFailure("chapter.not_found", 404));
    await act(async () => {
      await expect(
        readFreshChapterDetail(app.client, route, false, new AbortController().signal, "once")
      ).rejects.toThrow();
    });
    await screen.findByText("找不到该章节");
    expect(document.body).not.toHaveTextContent("待比较的原稿");
    expect(app.client.getQueryState(qk.chapter(CHAPTER, true))).toBeUndefined();
    expect(app.client.getQueryState(qk.chapter(CHAPTER, false))).toBeUndefined();
    expect(app.client.getQueryState(qk.chapterVersionContent(CHAPTER, BASE))).toBeUndefined();
    expect(t.writes).toEqual([]);
  });
  it.each(["internal_error", "gitea.version_not_found"])(
    "独立审核时版本接口返回 %s 不撤下仍获授权的对比",
    async (error) => {
      const t = editorFixture(draftSamples.known);
      const reply = vi.fn(() => writerFailure(error, error === "internal_error" ? 503 : 404));
      const app = await mountChapterWorkspace(
        (path, init) => (path === history ? reply() : t.serve(path, init)),
        true,
        "OUTLINE"
      );
      await click("对比正式版与工作稿");
      const comparison = await screen.findByRole("region", { name: "本地逐行对比" });
      await click("查看版本历史");
      await waitFor(() => {
        expect(app.client.getQueryState(qk.chapterVersions(CHAPTER))?.status).toBe("error");
      });
      expect(comparison).toBeVisible();
      expect(button("准备审核决定")).toBeEnabled();
      expect(t.writes).toEqual([]);
    }
  );
  it.each(["历史", "审核取稿", "退出编辑后查看历史"] as const)(
    "无编辑器时%s发现本章不可访问，撤下正文、对比与复制并清理缓存",
    async (mode) => {
      const t = editorFixture(draftSamples.known, { content_markdown: "当前正式正文" });
      const denied = () => writerFailure("chapter.not_found", 404);
      const app = await mountChapterWorkspace(
        (path, init) => (path === history ? denied() : t.serve(path, init)),
        true,
        "OUTLINE"
      );
      if (mode === "退出编辑后查看历史") {
        await click("继续编辑");
        await click("退出编辑");
        await click("保留草稿稍后再编");
        await screen.findByRole("button", { name: "继续编辑" });
      }
      await click("对比正式版与工作稿");
      const comparison = await screen.findByRole("region", { name: "本地逐行对比" });
      expect(comparison.querySelectorAll("pre")[1]?.textContent).toBe(draftSamples.known.draft_content_temp);
      expect(t.locks.held.size).toBe(0);
      if (mode === "审核取稿") {
        t.read.mockImplementationOnce(denied);
        await click("准备审核决定");
      } else await click("查看版本历史");
      await screen.findByText(/无法继续核实章节访问权限/u);
      expect(comparison).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(/当前正式正文|待比较的原稿/u);
      expect(screen.queryAllByRole("button", { name: /复制/u })).toHaveLength(0);
      for (const key of [qk.chapter(CHAPTER, true), qk.chapter(CHAPTER, false), qk.chapterVersions(CHAPTER)])
        expect(app.client.getQueryState(key)).toBeUndefined();
      expect(t.locks.held.size).toBe(0);
      expect(t.writes).toEqual([]);
    }
  );
  it.each(["历史", "回退", "决定", "规则"] as const)(
    "%s 读取或提交被拒绝，编辑器停写并卸载",
    async (mode) => {
      const server = revertServer();
      const t = editorFixture();
      let editing = false;
      const denied = vi.fn((kind = "chapter") =>
        writerFailure(kind === "chapter" ? "chapter.not_found" : "project.not_found", 404)
      );
      const app = await mountChapterWorkspace(
        (path, init) => {
          if (mode === "决定" && path === decide) return denied();
          if (mode === "历史" && path.startsWith("/api/v1/chapters/" + CHAPTER + "/versions?"))
            return denied();
          if (mode === "回退" && path.endsWith("/revert")) return denied();
          if (editing && mode === "规则" && path === "/api/v1/chapters/" + CHAPTER + "/plan")
            return denied("project");
          if (mode === "回退" && path !== me && path !== project) return server.serve(path, init);
          return t.serve(path, init);
        },
        true,
        "OUTLINE"
      );
      await click(mode === "回退" ? "继续编辑" : entry);
      await click("显示格式标记");
      change(text);
      editing = true;
      if (mode === "决定") {
        await click("准备审核决定");
        await click("确认通过");
        await click("通过并保留草稿");
      } else if (mode === "规则") await click("保存版本");
      else {
        await click("查看版本历史");
        if (mode === "回退") {
          await openVersionText(BASE);
          await click("恢复此版本");
          fireEvent.change(await screen.findByRole("textbox", { name: "恢复说明" }), {
            target: { value: "恢复渡口" }
          });
          await click("确认恢复");
        }
      }
      await waitFor(() => {
        expect(denied).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(t.locks.held.size).toBe(0);
      });
      expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
      expect(action("保存版本")).toBeNull();
      expect(screen.queryByRole("textbox", { name: "正文与格式标记" })).toBeNull();
      expect(t.writes).toEqual([]);
      expect(document.body).not.toHaveTextContent(text);
    }
  );
});

describe("#214 撤权的影响范围", () => {
  it("同会话本章的正式版、工作稿、历史与对比一起移除，不影响其他章节", async () => {
    const t = editorFixture();
    const app = await t.open();
    await click(entry);
    await click("显示格式标记");
    const roots = (id: string) => [
      qk.chapter(id, true),
      qk.chapter(id, false),
      qk.chapterDraft(id),
      qk.chapterVersions(id),
      qk.chapterVersionContent(id, BASE),
      qk.chapterDiff(id, BASE, "b".repeat(40))
    ];
    const keys = roots(CHAPTER),
      others = roots(OTHER);
    for (const key of [...others, ...keys.slice(3)]) app.client.setQueryData(key, { text });
    t.read.mockImplementationOnce(() => writerFailure("chapter.not_found", 404));
    await act(async () => {
      await expect(readChapterDraft(app.client, CHAPTER, new AbortController().signal)).rejects.toThrow();
    });
    await screen.findByText(/无法继续核实章节访问权限/u);
    for (const key of keys) expect(app.client.getQueryState(key)).toBeUndefined();
    for (const key of others) expect(app.client.getQueryData(key)).toEqual({ text });
    expect(t.writes).toEqual([]);
  });

  it("独立会话、另章、已移除和新订阅都不能收到旧错误", () => {
    const a = createAppQueryClient("browser"),
      b = createAppQueryClient("browser");
    const active = vi.fn(),
      foreign = vi.fn();
    const stop = observeChapterRequests(a, CHAPTER, active);
    const stops = [
      observeChapterRequests(a, OTHER, foreign),
      observeChapterRequests(b, CHAPTER, foreign),
      observeChapterRequests(a, CHAPTER, foreign)
    ];
    const report = captureChapterFailure(a, CHAPTER);
    stops[2]?.();
    const next = observeChapterRequests(a, CHAPTER, foreign);
    report(new DraftReadMismatchError());
    expect(active).toHaveBeenCalledOnce();
    expect(foreign).not.toHaveBeenCalled();
    stop();
    next();
    for (const end of stops) end();
    a.clear();
    b.clear();
  });

  it("旧查看期草稿 404 迟到时，重新接手页可继续输入", async () => {
    const t = editorFixture();
    const app = await t.open();
    await click(entry);
    await click("显示格式标记");
    const hold = delayedRead<Response>();
    t.read.mockImplementationOnce(() => hold.promise);
    const stale = readChapterDraft(app.client, CHAPTER, new AbortController().signal);
    await waitFor(() => {
      expect(t.read).toHaveBeenCalledTimes(2);
    });
    await click("退出编辑");
    await click("保留草稿稍后再编");
    await click(entry);
    await click("显示格式标记");
    await act(async () => {
      hold.resolve(writerFailure("chapter.not_found", 404));
      await expect(stale).rejects.toThrow();
    });
    change(text);
    expect(button("保存版本")).toBeEnabled();
    expect(t.locks.held.size).toBe(1);
    expect(t.writes).toEqual([]);
  });

  it("仅退出编辑仍在查看原章节，先前同页请求的撤权结果继续有效", async () => {
    const t = editorFixture(draftSamples.known);
    const app = await t.open();
    await click("继续编辑");
    await screen.findByRole("button", { name: "退出编辑" });
    const hold = delayedRead<Response>();
    t.read.mockImplementationOnce(() => hold.promise);
    const response = readChapterDraft(app.client, CHAPTER, new AbortController().signal);
    try {
      await waitFor(() => {
        expect(t.read).toHaveBeenCalledTimes(2);
      });
      await click("退出编辑");
      await click("保留草稿稍后再编");
      await screen.findByRole("button", { name: "继续编辑" });
    } finally {
      await act(async () => {
        hold.resolve(writerFailure("chapter.not_found", 404));
        await expect(response).rejects.toThrow();
      });
    }
    await screen.findByText(/无法继续核实章节访问权限/u);
    expect(app.client.getQueryState(qk.chapter(CHAPTER, true))).toBeUndefined();
    expect(t.writes).toEqual([]);
  });

  it.each(["gitea.version_not_found", "rule.not_found", "auth.csrf_invalid", "internal_error"])(
    "局部 %s 不应撤下本章",
    async (error) => {
      const t = editorFixture();
      const app = await t.open();
      await click(entry);
      await click("显示格式标记");
      change(text);
      const code = error === "auth.csrf_invalid" ? 403 : error === "internal_error" ? 503 : 404;
      t.read.mockImplementationOnce(() => writerFailure(error, code));
      await act(async () => {
        await expect(readChapterDraft(app.client, CHAPTER, new AbortController().signal)).rejects.toThrow();
      });
      expect(button("保存版本")).toBeEnabled();
      expect(t.locks.held.size).toBe(1);
      expect(t.writes).toEqual([]);
    }
  );
});
