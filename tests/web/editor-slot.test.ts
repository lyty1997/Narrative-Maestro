// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证真实章节路由的编辑准入、恢复授权、比较与各显式命令的组合。
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { official, backup } from "../helpers/editor-startup.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  entry,
  source,
  shell,
  button,
  click,
  change,
  me,
  project,
  publish,
  discard,
  seedLocal,
  savedLocal,
  storageKey
} from "../helpers/editor-session.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { userSession } from "../helpers/local-drafts.ts";
import { route, info, body, draft } from "../helpers/revert.ts";
import { CHAPTER, OTHER, RULE, SHA, writerChapter } from "../helpers/writer-fixture.ts";
import { writerJson, writerFailure } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const work = "在城门下等他。\n第二封信𠮷。";
const old = "上次登录的私稿。";
const field = () => screen.findByRole("textbox", { name: "正文编辑区" });
const action = (name: string) => screen.queryByRole("button", { name });
const confirm = "允许检查本机副本";

describe("#214 权威读取与实际章节槽位", () => {
  it.each(["USER_REVIEW", "APPROVED"] as const)("从 %s 进入，分开三份缓存，原文保留", async (status) => {
    const t = editorFixture(d.absent, { status });
    const app = await t.open();
    await screen.findByRole("button", { name: entry });
    expect(t.locks.claims).toHaveLength(0);
    expect(t.read).not.toHaveBeenCalled();
    await click(entry);
    await field();
    expect(t.locks.held.size).toBe(1);
    const paths = app.requests.map((r) => r.path);
    const checks = paths.slice(paths.indexOf(me));
    expect(checks.slice(0, 2)).toEqual([me, project]);
    expect(checks).toContain(info);
    expect(checks).toContain(body);
    // 启动三份正文读取结束后，侧栏才核对本次编辑期的精确规则。
    const exactRule = "/api/v1/chapters/" + CHAPTER + "/plan";
    expect(checks.slice(checks.indexOf(draft))).toEqual([draft, exactRule, exactRule]);
    expect(app.requests.filter((r) => r.path === exactRule).map((r) => r.init.signal?.aborted)).toEqual([
      true,
      false
    ]);
    expect(app.client.getQueryData(qk.chapter(CHAPTER, false))).not.toHaveProperty("content_markdown");
    expect(app.client.getQueryData(qk.chapter(CHAPTER, true))).toMatchObject({ content_markdown: official });
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toEqual(d.absent);
    await click("显示格式标记");
    expect(source()).toHaveValue(official.replaceAll("\r\n", "\n"));
    await click("退出编辑");
    await click("保留草稿稍后再编");
    await waitFor(() => {
      expect(t.locks.held.size).toBe(0);
    });
    expect(t.writes).toEqual([]);
    expect(savedLocal()).toBeNull();
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(button(entry)).toHaveFocus();
  });
  it.each(["streaming", "done"] as const)("正在整章直写 %s 不授予编辑权", async (draft_substate) => {
    const t = editorFixture(d.absent, {
      ...writerChapter(),
      status: "DRAFTING",
      draft_substate
    });
    await t.open();
    await screen.findByRole("heading", { name: "章节概况" });
    expect(action(entry)).toBeNull();
    expect(action("继续编辑")).toBeNull();
    expect(t.locks.claims).toEqual([]);
    expect(t.read).not.toHaveBeenCalled();
    expect(t.writes).toEqual([]);
  });
  it.each([d.absent, d.known])("直写已暂停但缺少结束证据，只读且不取编辑锁 %#", async (draft) => {
    const t = editorFixture(draft, {
      status: "DRAFTING",
      draft_substate: "paused",
      revision: 7,
      git_ref: draft.has_unpublished_draft ? SHA : null
    });
    await t.open();
    await screen.findByRole("heading", { name: "章节概况" });
    expect(action("改为手写")).toBeNull();
    expect(action("继续编辑")).toBeNull();
    expect(action("丢弃")).toBeNull();
    expect(screen.getByText(/核实整章生成是否已安全结束/u)).toBeVisible();
    expect(t.read).not.toHaveBeenCalled();
    if (draft.has_unpublished_draft) {
      await click("查看只读原文");
      await screen.findByRole("button", { name: "返回章节" });
      expect(screen.getByText(/暂时只能阅读/u)).toBeVisible();
      expect(t.read).toHaveBeenCalledOnce();
    }
    expect(t.eligibility).not.toHaveBeenCalled();
    expect(action("保存工作稿")).toBeNull();
    expect(t.locks.claims).toEqual([]);
    expect(t.writes).toEqual([]);
  });
  it("暂停后等本次核实通过才装入已存稿，重开时不能沿用上次资格", async () => {
    const t = editorFixture(d.known, {
      status: "DRAFTING",
      draft_substate: "paused",
      revision: 7,
      git_ref: SHA
    });
    t.f.rule = null;
    const held = delayedRead<Response>();
    t.eligibility.mockImplementationOnce(() => held.promise);
    await t.open();
    await click("核实后手写");
    await waitFor(() => {
      expect(t.eligibility).toHaveBeenCalledOnce();
    });
    expect(action("保存工作稿")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "正文编辑区" })).toBeNull();
    await act(async () => {
      held.resolve(writerJson(t.workbench()));
      await held.promise;
    });
    await click("显示格式标记");
    expect(source()).toHaveValue(d.known.draft_content_temp.replaceAll("\r\n", "\n"));
    expect(await screen.findByText(/可以直接写正文/u)).toBeVisible();
    await click("退出编辑");
    await click("保留草稿稍后再编");
    t.eligibility.mockImplementation(() => writerJson({ ...t.workbench(), draft_editable: false }));
    await click("核实后手写");
    await screen.findByText(/暂时只能阅读/u);
    expect(await screen.findByText(/添加本章安排/u)).not.toHaveTextContent(/可以直接写正文/u);
    expect(t.eligibility).toHaveBeenCalledTimes(2);
    expect(t.locks.held.size).toBe(0);
    expect(action("保存工作稿")).toBeNull();
    expect(t.writes).toEqual([]);
  });
  it.each(["已准备输出", "无资格字段", "异章", "异书", "版本已变", "文件已变", "草稿已变", "旧版在册"])(
    "工作台核实不通过，%s 不启动同步，不试写并交回锁",
    async (mode) => {
      const backlog = mode === "旧版在册";
      const t = editorFixture(d.absent, {
        status: backlog ? "BACKLOG" : "DRAFTING",
        draft_substate: backlog ? null : "paused",
        revision: 7,
        git_ref: null
      });
      t.eligibility.mockImplementation(() =>
        writerJson({
          ...t.workbench(),
          draft_editable: mode === "无资格字段" ? undefined : !backlog && mode !== "已准备输出",
          ...(mode === "版本已变" && { chapter_revision: 8 }),
          ...(mode === "文件已变" && { git_ref: SHA, pending_reason: "version_unverified" }),
          ...(mode === "异书" && { project_id: OTHER }),
          ...(mode === "异章" && { chapter_id: OTHER, draft: { ...d.absent, chapter_id: OTHER } }),
          ...(mode === "草稿已变" && { draft: d.unpublished })
        })
      );
      await t.open();
      await click(backlog ? "开始写作" : "核实后手写");
      await screen.findByRole("button", { name: "返回章节" });
      expect(t.eligibility).toHaveBeenCalled();
      expect(t.locks.held.size).toBe(0);
      expect(action("保存工作稿")).toBeNull();
      expect(screen.queryByRole("textbox", { name: "正文编辑区" })).toBeNull();
      expect(t.writes).toEqual([]);
      expect(savedLocal()).toBeNull();
    }
  );
  it.each(["BACKLOG", "DRAFTING", "REVIEWING", "REVISING", "BLOCKED"] as const)(
    "%s 可保存工作稿，不调用旧发布",
    async (status) => {
      const blank = status === "BACKLOG" || status === "DRAFTING";
      const t = editorFixture(d.absent, {
        ...(status === "REVIEWING"
          ? {
              auto_review: {
                status: "queued" as const,
                source: "writer_generated" as const,
                request_id: OTHER
              }
            }
          : {}),
        status,
        revision: 7,
        git_ref: blank ? null : SHA,
        draft_substate: status === "DRAFTING" ? "paused" : null
      });
      const app = await t.open();
      if (status === "REVIEWING")
        await waitFor(() => {
          expect(t.metadata.mock.calls.length).toBeGreaterThan(1);
          expect(readCurrentChapterDetail(app.client, route, false, "command")).toBeDefined();
          expect(button(entry)).toBeEnabled();
        });
      await click(status === "BACKLOG" ? "开始写作" : status === "DRAFTING" ? "核实后手写" : entry);
      await click("显示格式标记");
      expect(t.eligibility).toHaveBeenCalledTimes(blank ? 1 : 0);
      expect(source()).toHaveValue(blank ? "" : official.replaceAll("\r\n", "\n"));
      expect(t.writes).toEqual([]);
      expect(action("保存版本")).toBeNull();
      change(work);
      await click("保存工作稿");
      await screen.findByText(/草稿已保存到作品/u);
      expect(savedLocal()?.working).toMatchObject({
        content: work,
        sync_status: "synced_to_l2",
        draft_revision: 5
      });
      expect(t.writes).toMatchObject([
        {
          path: draft,
          data: {
            draft_revision: 4,
            chapter_revision: 7,
            base_git_ref: blank ? null : SHA,
            draft_content_temp: work
          }
        }
      ]);
      if (blank) expect(app.requests.filter((r) => r.path === body)).toEqual([]);
      expect(action("保存版本")).toBeNull();
      change("");
      await click("保存工作稿");
      await screen.findByText(/草稿已保存到作品/u);
      expect(savedLocal()?.working).toMatchObject({
        content: "",
        sync_status: "synced_to_l2",
        draft_revision: 6
      });
      expect(t.writes.map((x) => x.path)).toEqual([draft, draft]);
    }
  );
  it("审核状态读取过程中继续输入，核实最新状态前不借用旧回调写云端", async () => {
    const t = editorFixture(d.absent, {
      status: "REVIEWING",
      auto_review: { status: "queued", source: "writer_generated", request_id: OTHER }
    });
    const app = await t.open();
    await waitFor(() => {
      expect(t.metadata.mock.calls.length).toBeGreaterThan(1);
      expect(readCurrentChapterDetail(app.client, route, false, "command")).toBeDefined();
      expect(button(entry)).toBeEnabled();
    });
    await click(entry);
    await click("显示格式标记");
    change("未完");
    const old = button("保存工作稿");
    const held = delayedRead<Response>();
    t.metadata.mockImplementationOnce(() => held.promise);
    const refreshing = readFreshChapterDetail(app.client, route, false, new AbortController().signal, "once");
    try {
      await screen.findByText(/正在(核对草稿|刷新章节信息)/u);
      expect(source().closest("[inert]")).toBeNull();
      change(work);
      expect(source()).toHaveValue(work);
      fireEvent.click(old);
      expect(t.writes).toEqual([]);
    } finally {
      await act(async () => {
        held.resolve(writerJson(t.f.snapshot().metadata));
        await refreshing;
      });
    }
    await click("保存工作稿");
    await screen.findByText(/草稿已保存到作品/u);
    expect(t.writes).toMatchObject([{ path: draft, data: { draft_content_temp: work } }]);
  });
  it("先开空白不发写请求，明确保存空稿后可重进、丢弃并重开空白", async () => {
    const t = editorFixture(d.absent, { status: "BACKLOG", git_ref: null });
    const app = await t.open();
    await click("开始写作");
    await field();
    expect(t.writes).toEqual([]);
    expect(savedLocal()).toBeNull();
    expect(shell().queryByText(/当前为正式版/u)).toBeNull();
    await click("保存工作稿");
    await screen.findByText(/草稿已保存到作品/u);
    expect(t.writes).toMatchObject([{ path: draft, data: { draft_content_temp: "", base_git_ref: null } }]);
    await click("退出编辑");
    expect(action("保存为版本")).toBeNull();
    await click("保留草稿稍后再编");
    await click("继续编辑");
    await click("显示格式标记");
    expect(source()).toHaveValue("");
    await click("丢弃");
    await click("确认丢弃");
    await screen.findByText(/已丢弃草稿/u);
    expect(t.writes.map((x) => x.path)).toEqual([draft, discard]);
    expect(savedLocal()?.working ?? null).toBeNull();
    await click("开始写作");
    await field();
    expect(app.requests.filter((r) => r.path === body)).toEqual([]);
    expect(t.writes).toHaveLength(2);
  });
  it("另一设备已开始整章生成，拒绝迟到保存但保留本机工作稿", async () => {
    const t = editorFixture(d.absent, { status: "BACKLOG", git_ref: null });
    await t.open();
    await click("开始写作");
    await click("显示格式标记");
    change(work);
    t.save.mockImplementationOnce(() => {
      t.f.changes = { ...t.f.changes, status: "DRAFTING", draft_substate: "streaming", revision: 8 };
      return writerFailure("chapter.edit_not_allowed", 422);
    });
    await click("保存工作稿");
    await screen.findByText(/未能保存。请先复制正文/u);
    expect(savedLocal()?.working).toMatchObject({
      content: work,
      chapter_revision: 7,
      draft_revision: 4,
      base_git_ref: null
    });
    expect(savedLocal()?.working?.sync_status).not.toBe("synced_to_l2");
    expect(t.writes).toHaveLength(1);
    expect(t.f.draft).toEqual(d.absent);
  });
  it.each([d.empty, d.known])("有稿的空字符串和缺稿不同 %#", async (draft) => {
    const t = editorFixture(draft);
    await t.open();
    await click("继续编辑");
    await click("显示格式标记");
    expect(source()).toHaveValue(draft.draft_content_temp.replaceAll("\r\n", "\n"));
    expect(shell().getByText("这章有草稿，可以继续写")).toBeVisible();
    expect(shell().getByText(/最后修改于/u)).toBeVisible();
    expect(t.writes).toEqual([]);
  });
  it.each([d.unknown, { ...d.known, draft_base_chapter_revision: 6 }])(
    "无 L1 的旧云端稿 %# 只交冲突面板",
    async (draft) => {
      const t = editorFixture(draft);
      await t.open();
      await click("继续编辑");
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("比较冲突正文");
      expect(dialog).toHaveTextContent("待比较的原稿");
      expect(dialog).toHaveTextContent("正式版");
      expect(button("保存版本")).toBeDisabled();
      await click("稍后处理");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(t.writes).toEqual([]);
    }
  );
  it.each(["busy", "disabled"] as const)("独占锁 %s 只能只读，接手须重读", async (kind) => {
    const t = editorFixture(d.known);
    t.locks.state[kind] = true;
    const app = await t.open();
    await click("继续编辑");
    await screen.findByRole("button", { name: "接手编辑" });
    expect(shell().getByRole("region", { name: "本地逐行对比" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(action("保存版本")).toBeNull();
    expect(action("丢弃")).toBeNull();
    expect(t.writes).toHaveLength(0);
    t.locks.state[kind] = false;
    t.f.draft = { ...d.known, draft_revision: 5, draft_content_temp: work };
    await click("接手编辑");
    await click("显示格式标记");
    expect(source()).toHaveValue(work);
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.account).toHaveBeenCalledTimes(2);
    expect(t.workspace).toHaveBeenCalledTimes(2);
    expect(app.requests.some((r) => r.path.includes("diff"))).toBe(false);
  });
  it("只读对比无需申请锁，当前正式版在前，不发送正文", async () => {
    const t = editorFixture(d.known);
    const app = await t.open();
    await click("对比当前版本");
    const view = await screen.findByRole("region", { name: "本地逐行对比" });
    expect(view.textContent.indexOf("正式版")).toBeLessThan(view.textContent.indexOf("已保存的草稿"));
    expect(t.locks.claims).toEqual([]);
    await click("返回章节");
    expect(t.writes).toEqual([]);
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(app.requests.some((r) => r.path.includes("diff"))).toBe(false);
  });
  it("新元数据、旧草稿只补读一轮", async () => {
    const t = editorFixture();
    t.read.mockImplementationOnce(() => writerJson({ ...d.absent, draft_revision: 3 }));
    await t.open();
    await click(entry);
    await field();
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.writes).toEqual([]);
  });
  it("两轮都不一致拒绝开放，作者重试另起读取", async () => {
    const t = editorFixture();
    t.read.mockImplementation(() => writerJson({ ...d.absent, draft_revision: 3 }));
    await t.open();
    await click(entry);
    await screen.findByRole("button", { name: "重新核对" });
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.locks.held.size).toBe(0);
    t.read.mockImplementation(() => writerJson(d.absent));
    await click("重新核对");
    await field();
    expect(t.read).toHaveBeenCalledTimes(3);
    expect(t.writes).toEqual([]);
  });
});

describe("#214 本地账号隔离与恢复", () => {
  it.each(["tenant", "user", "project", "chapter"] as const)(
    "%s 不匹配或撤权，旧内容零读取和回写",
    async (kind) => {
      const t = editorFixture();
      const raw = seedLocal(old);
      const reads = vi.spyOn(Storage.prototype, "getItem");
      if (kind === "project") t.workspace.mockImplementation(() => writerFailure("project.not_found", 404));
      else if (kind !== "chapter")
        t.account.mockImplementation(() =>
          writerJson({ ...userSession, [kind]: { ...userSession[kind], id: RULE } })
        );
      await t.open();
      await screen.findByRole("button", { name: entry });
      if (kind === "chapter") t.metadata.mockImplementation(() => writerFailure("chapter.not_found", 404));
      await click(entry);
      await waitFor(() => {
        expect(t.account).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(t.locks.held.size).toBe(0);
      });
      expect(reads).not.toHaveBeenCalledWith(storageKey);
      expect(document.body).not.toHaveTextContent(old);
      expect(action(confirm)).toBeNull();
      expect(t.writes).toEqual([]);
      expect(localStorage.getItem(storageKey)).toBe(raw);
    }
  );
  it.each(["拒绝", "允许", "换稿", "撤权"] as const)("旧账号本人重登 %s", async (mode) => {
    const t = editorFixture();
    const raw = seedLocal(old, false, true);
    await t.open();
    await click(entry);
    await screen.findByRole("button", { name: confirm });
    expect(document.body).not.toHaveTextContent(old);
    expect(screen.queryByRole("textbox")).toBeNull();
    if (mode === "拒绝") await click("暂不检查");
    else {
      if (mode === "换稿") seedLocal(work, false, true);
      if (mode === "撤权") t.workspace.mockImplementation(() => writerFailure("project.not_found", 404));
      await click(confirm);
    }
    if (mode === "允许") {
      await click("显示格式标记");
      expect(source()).toHaveValue(old);
      expect(t.account).toHaveBeenCalledTimes(2);
      expect(t.read).toHaveBeenCalledTimes(2);
    } else {
      if (mode !== "拒绝") await screen.findByRole("button", { name: "重新核对" });
      expect(document.body).not.toHaveTextContent(old);
      expect(document.body).not.toHaveTextContent(work);
      expect(screen.queryByRole("textbox")).toBeNull();
    }
    expect(t.writes).toEqual([]);
    if (mode !== "换稿") expect(localStorage.getItem(storageKey)).toBe(raw);
  });
  it("本人同意检查不授权采用不同基线", async () => {
    const t = editorFixture(d.unknown);
    const raw = seedLocal(old, false, true);
    await t.open();
    await click("继续编辑");
    await click(confirm);
    await screen.findByText("比较冲突正文");
    expect(document.body).toHaveTextContent(old);
    expect(t.writes).toEqual([]);
    expect(localStorage.getItem(storageKey)).toBe(raw);
  });
  it.each(["{", "{}", "旧格式", JSON.stringify({ user_id: OTHER, content: old })])(
    "损坏或未知记录保留 %#",
    async (raw) => {
      const t = editorFixture();
      localStorage.setItem(storageKey, raw);
      await t.open();
      await click(entry);
      await screen.findByText(/读不到这台设备上的草稿/u);
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(document.body).not.toHaveTextContent(old);
      expect(action("丢弃")).toBeNull();
      expect(t.locks.held.size).toBe(0);
      await click("返回章节");
      expect(localStorage.getItem(storageKey)).toBe(raw);
      expect(t.writes).toEqual([]);
    }
  );
});

describe("#214 作者命令组合", () => {
  it.each(["普通", "重送", "源码"] as const)("从页面保存 %s", async (mode) => {
    const text = mode === "源码" ? "<mark>原文</mark>\r\n" : official;
    const t = editorFixture(d.absent, { content_markdown: text });
    t.f.fast = true;
    await t.open();
    await click(entry);
    if (mode === "普通") {
      await click("显示格式标记");
      change(work);
    }
    if (mode === "源码") await screen.findByRole("textbox", { name: "正文与格式标记" });
    await click("保存版本");
    const check = await screen.findByRole("checkbox", { name: "保存后重新提交审核" });
    if (mode === "重送") fireEvent.click(check);
    expect(t.writes).toEqual([]);
    await click("确认保存");
    await screen.findByText(/已保存版本/u);
    expect(t.writes.map((w) => w.path)).toEqual([draft, publish]);
    expect(t.writes[0]?.data).toMatchObject({
      draft_content_temp: mode === "普通" ? work : text,
      draft_revision: 4
    });
    expect(t.writes[1]?.data).toMatchObject({ draft_revision: 5, submit_for_review: mode === "重送" });
    expect(savedLocal()?.working).toBeNull();
    expect(savedLocal()?.backup?.content).toEqual(mode === "普通" ? work : text);
    expect(t.locks.held.size).toBe(0);
  });
  it.each(["草稿横幅", "编辑器"] as const)("从%s丢弃仅处理工作稿", async (from) => {
    const t = editorFixture(d.known);
    seedLocal(work, true);
    await t.open();
    if (from === "编辑器") {
      await click("继续编辑");
      await click("显示格式标记");
      change("追加的修改");
    }
    await click("丢弃");
    await screen.findByRole("dialog");
    expect(t.writes).toEqual([]);
    await click("确认丢弃");
    await screen.findByText(/已丢弃草稿/u);
    expect(t.writes).toMatchObject([{ path: discard, data: { draft_revision: 4 } }]);
    expect(t.writes[0]?.key).toMatch(/^chapter\.draft\.discard:/u);
    expect(savedLocal()?.working).toBeNull();
    expect(savedLocal()?.backup?.content).toBe(backup.content);
  });
  it("状态更新后停写并保留最后不足五秒的输入", async () => {
    const t = editorFixture();
    const app = await t.open();
    await click(entry);
    await click("显示格式标记");
    change(work);
    t.f.changes = { ...t.f.changes, revision: 8, status: "BLOCKED", git_ref: SHA };
    await act(async () => {
      await readFreshChapterDetail(app.client, route, false, new AbortController().signal, "once");
    });
    await waitFor(() => {
      expect(t.locks.held.size).toBe(0);
    });
    expect(button(entry)).toBeEnabled();
    expect(action("保存版本")).toBeNull();
    expect(savedLocal()?.working?.content).toBe(work);
    expect(t.writes).toEqual([]);
  });
});
