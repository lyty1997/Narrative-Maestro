// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证回退弹窗、确认与只读接手，以及回退后章节、版本、差异和审核的交接。
 */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { installChapterLocks, delayedRead } from "../helpers/browser-chapter-locks.ts";
import { openVersionText, mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import { ChapterWriting } from "../../apps/web/src/features/chapters/chapter-writing.ts";
import { userSession, copies, take, input } from "../helpers/local-drafts.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { CHAPTER, SHA, RULE, TASK, writerRule } from "../helpers/writer-fixture.ts";
import { writerFailure } from "../helpers/writer-stream.ts";
import { BASE, revision, versionBody } from "../helpers/versions.ts";
import {
  api,
  info,
  draft,
  body,
  history,
  forward,
  revertServer,
  revertFailure,
  current,
  report,
  route,
  receipt
} from "../helpers/revert.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    registerMemoryConsumer: () => () => undefined,
    state: { kind: "authenticated", session: userSession }
  })
}));
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    }
  });
});
afterEach(() => {
  if (showModal === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  else Object.defineProperty(HTMLDialogElement.prototype, "showModal", showModal);
  if (close === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  else Object.defineProperty(HTMLDialogElement.prototype, "close", close);
});
setupChapterBrowser();
const restore = "恢复此版本";
const submit = "确认恢复";
const cancel = "取消恢复";
const option = "恢复后重新提交审核";
const chooseElement = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => {
  fireEvent.click(chooseElement(name));
};
const start = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name }));
};
const rendered = () => screen.findByRole("dialog", { name: "恢复到这个版本？" });
const absent = (name: string) => expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
const result = () => screen.getByRole("region", { name: "恢复旧版" });
const setup = async (f = revertServer(), sha = BASE) => {
  const locks = installChapterLocks();
  const view = await mountChapterWorkspace(f.serve, true, "OUTLINE");
  await start("查看版本历史");
  await openVersionText(sha);
  await screen.findByRole("region", { name: "历史正文" });
  return {
    ...f,
    ...view,
    locks,
    reads: (path: string) => view.requests.filter((r) => r.path === path).length
  };
};
const open = async () => {
  await start(restore);
  return within(await rendered());
};
describe("#216 从真实版本浏览器选择目标", () => {
  it.each(["取消", "Escape"] as const)("%s 释放锁、还原焦点，未确认不生成写入", async (mode) => {
    const f = await setup();
    const dialog = await open();
    expect(chooseElement(cancel)).toHaveFocus();
    expect(dialog.getByText(SHA)).not.toBeVisible();
    expect(dialog.getByText(BASE)).not.toBeVisible();
    fireEvent.click(dialog.getByText("查看两个版本的编号"));
    expect(dialog.getByText(SHA)).toBeVisible();
    expect(dialog.getByText(BASE)).toBeVisible();
    expect(dialog.getByText(revision.message)).toBeVisible();
    expect(dialog.getByText("7")).toBeVisible();
    expect(dialog.getByText(/现有草稿会保留/u)).toBeVisible();
    expect(dialog.getByRole("checkbox", { name: option })).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: option })).toBeEnabled();
    const field = dialog.getByRole("textbox", { name: "恢复说明" });
    fireEvent.change(field, { target: { value: "   " } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(chooseElement(submit)).toBeDisabled();
    fireEvent.change(field, { target: { value: "恢复渡口" } });
    expect(field).toHaveValue("恢复渡口");
    expect(dialog.queryByText(forward.message)).toBeNull();
    expect(f.locks.held.size).toBe(1);
    const button = chooseElement(submit);
    if (mode === "取消") click(cancel);
    else fireEvent(await rendered(), new Event("cancel", { cancelable: true }));
    await waitFor(() => {
      expect(f.locks.held.size).toBe(0);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(chooseElement(restore)).toHaveFocus();
    fireEvent.click(button);
    expect(f.posts).toEqual([]);
  });
  it("显式关闭重审后旧报告不能用于新 SHA。展示实际版本和原版本到新版本的差异", async () => {
    const f = await setup();
    const before = f.client.getQueryData(qk.chapterVersionContent(CHAPTER, BASE));
    const dialog = await open();
    fireEvent.click(dialog.getByRole("checkbox", { name: option }));
    expect(dialog.getByText(/旧报告将无法用于审核决定/u)).toBeVisible();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "恢复渡口" } });
    const n = f.requests.length;
    click(submit);
    await screen.findByText(/已恢复正文并保存为新版本/u);
    expect(result()).toHaveTextContent(/草稿已保留.*对比两份稿件/u);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body).toEqual({
      chapter_revision: 7,
      target_sha: BASE,
      commit_message: forward.message,
      submit_for_review: false
    });
    expect(f.state.draft).toBe(draftSamples.known);
    await screen.findByText(/这份报告对应旧版/u);
    absent("准备审核决定");
    const diff = await screen.findByRole("region", { name: "历史版本差异" });
    expect(screen.getByLabelText("起点版本")).toHaveValue(SHA);
    expect(screen.getByLabelText("终点版本")).toHaveValue(forward.sha);
    expect(diff).toHaveTextContent(SHA + " → " + forward.sha);
    const text = await screen.findByRole("region", { name: "历史正文" });
    expect(text).toHaveTextContent(forward.sha);
    expect(text.querySelector("pre")?.textContent).toBe(versionBody(revision).content_markdown);
    expect(f.client.getQueryData(qk.chapterVersionContent(CHAPTER, BASE))).toBe(before);
    const paths = f.requests.slice(n).map((r) => r.path);
    for (const p of [
      info,
      body,
      draft,
      history,
      api + "/versions/" + forward.sha,
      api + "/diff?base=" + SHA + "&head=" + forward.sha
    ])
      expect(paths).toContain(p);
    expect(paths).not.toContain(api + "/versions/" + BASE);
    expect(f.locks.held.size).toBe(0);
  });
  it("规则已变化须重新送审，不代发其它命令，等待审核时只读", async () => {
    const web = revertServer();
    web.state.rule = writerRule({ revision: 8 });
    const f = await setup(web);
    const dialog = await open();
    const check = dialog.getByRole("checkbox", { name: option });
    expect(check).toBeDisabled();
    expect(check).toBeChecked();
    expect(dialog.getByText(/会重新送审/u)).toBeVisible();
    click(submit);
    await screen.findByText(/已恢复正文并保存为新版本/u);
    expect(f.posts[0]?.body).toMatchObject({
      chapter_revision: 7,
      target_sha: BASE,
      submit_for_review: true,
      review_rule_id: RULE,
      review_rule_revision: 8
    });
    expect(f.requests.filter((r) => r.init.method !== "GET").map((r) => r.path)).toEqual([api + "/revert"]);
    expect(f.state.chapter.status).toBe("REVIEWING");
    absent(restore);
    expect(await screen.findByRole("region", { name: "历史版本差异" })).toBeVisible();
  });
  it("已通过同版不重审，无差异伪请求，不将旧稿标为冲突", async () => {
    const web = revertServer();
    web.state.chapter = { ...current, status: "APPROVED" };
    const f = await setup(web, SHA);
    const dialog = await open();
    fireEvent.click(dialog.getByRole("checkbox", { name: option }));
    expect(dialog.queryByText(/旧报告/u)).toBeNull();
    click(submit);
    await screen.findByText(/正文相同，沿用原版本/u);
    expect(result()).toHaveTextContent("草稿仍然对应当前正式版");
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body).toMatchObject({ submit_for_review: false, target_sha: SHA });
    expect(f.requests.some((r) => r.path.includes("/diff?"))).toBe(false);
    expect(f.state.versions).toHaveLength(3);
  });
});

describe("#216 只读、接手、异常和对账", () => {
  it.each(["DRAFTING", "BACKLOG", "BLOCKED", "REVISING"] as const)(
    "%s 可读历史，不出现回退",
    async (status) => {
      const web = revertServer();
      web.state.chapter = { ...current, status, draft_substate: status === "DRAFTING" ? "paused" : null };
      const f = await setup(web);
      absent(restore);
      expect(f.locks.claims).toHaveLength(0);
    }
  );
  it.each(["另一页", "本页决定"] as const)(
    "%s 已持有时版本面板仍可读与对比。失效确认无法写入",
    async (owner) => {
      const f = await setup();
      if (owner === "本页决定") {
        await start("准备审核决定");
        await screen.findByRole("group", { name: "选择本次决定" });
      } else f.locks.state.busy = true;
      const n = f.requests.length;
      await start(restore);
      await screen.findByText(/本章正在另一页编辑/u);
      expect(f.requests).toHaveLength(n);
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.change(screen.getByLabelText("起点版本"), { target: { value: BASE } });
      fireEvent.change(screen.getByLabelText("终点版本"), { target: { value: SHA } });
      click("查看差异");
      await screen.findByRole("region", { name: "历史版本差异" });
      expect(f.posts).toHaveLength(0);
      if (owner === "本页决定") click("取消决定");
      else f.locks.state.busy = false;
      await waitFor(() => {
        expect(f.locks.held.size).toBe(0);
      });
      const reads = f.reads(info);
      const targetReads = f.reads(api + "/versions/" + BASE);
      expect(targetReads).toBeGreaterThan(0);
      click("接手并重新核对版本");
      await rendered();
      expect(f.reads(info)).toBe(reads + 1);
      expect(f.reads(api + "/versions/" + BASE)).toBe(targetReads);
      const old = chooseElement(submit);
      await act(async () => {
        f.locks.drop();
        await Promise.resolve();
      });
      await screen.findByText(/章节、本章安排或编辑权限已变化/u);
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(old);
      expect(f.posts).toHaveLength(0);
      expect(f.locks.held.size).toBe(0);
    }
  );
  it("接手时章节已推进，需要重新选择，不能沿用原确认", async () => {
    const f = await setup();
    f.locks.state.busy = true;
    await start(restore);
    await screen.findByText(/本章正在另一页编辑/u);
    f.locks.state.busy = false;
    f.state.chapter = { ...current, revision: 8, status: "APPROVED" };
    click("接手并重新核对版本");
    await screen.findByText(/章节、本章安排或编辑权限已变化/u);
    expect(screen.queryByRole("dialog")).toBeNull();
    const dialog = await open();
    expect(dialog.getByText("8")).toBeVisible();
    expect(f.posts).toEqual([]);
  });
  it("提交后丢失响应，收起历史仍可原键对账，刷新只选真实 SHA", async () => {
    const f = await setup();
    const send = f.server.revert;
    const delayed = delayedRead<Response>();
    f.server.revert = (input) => {
      void send(input);
      return delayed.promise;
    };
    const dialog = await open();
    fireEvent.click(dialog.getByRole("checkbox", { name: option }));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "恢复渡口" } });
    click(submit);
    await waitFor(() => {
      expect(f.posts).toHaveLength(1);
    });
    click("收起版本历史");
    delayed.resolve(revertFailure("gitea.unavailable"));
    await screen.findByText(/还不能确定是否已恢复/u);
    expect(result()).toHaveFocus();
    click("查看版本历史");
    await openVersionText(BASE);
    await screen.findByRole("region", { name: "历史正文" });
    absent(restore);
    f.server.revert = () => receipt();
    click("查看恢复结果");
    await screen.findByText(/已恢复正文并保存为新版本/u);
    expect(f.posts).toHaveLength(2);
    expect(f.posts[0]).toEqual(f.posts[1]);
    expect(f.state.versions).toHaveLength(4);
    expect(await screen.findByRole("region", { name: "历史正文" })).toHaveTextContent(forward.sha);
    expect(f.locks.held.size).toBe(0);
  });
  it("恢复时章节有变化且刷新失败，分别说明未能恢复和无法打开最新版", async () => {
    const f = await setup();
    await open();
    f.server.revert = () => revertFailure("chapter.revision_conflict");
    f.server.info = () => writerFailure("system.dependency_unavailable", 503);
    click(submit);
    await screen.findByText(/暂时无法打开最新版本/u);
    expect(result()).toHaveTextContent("章节已被更新");
    expect(result()).toHaveTextContent("服务暂时不可用");
    expect(f.posts).toHaveLength(1);
  });
  it("明确拦截不展示敏感词，只保留当前工作，手工新确认才允许写", async () => {
    const f = await setup();
    f.server.revert = () => revertFailure("content_safety.revert_blocked");
    await open();
    click(submit);
    await screen.findByText(/这版正文未通过安全检查/u);
    expect(result()).not.toHaveTextContent("违禁词");
    absent("查看恢复结果");
    expect(f.state.draft).toBe(draftSamples.known);
    expect(f.state.chapter).toBe(current);
    expect(f.state.versions).toHaveLength(3);
    await open();
    expect(f.posts).toHaveLength(1);
    click(cancel);
  });
  it("读取失败只显示补读，补读后提示来源未知，保持基线", async () => {
    const f = await setup();
    const read = f.server.draft;
    f.server.draft = () => writerFailure("system.dependency_unavailable", 503);
    const dialog = await open();
    fireEvent.click(dialog.getByRole("checkbox", { name: option }));
    click(submit);
    await screen.findByText(/已恢复正文，暂时无法显示最新版本/u);
    absent(restore);
    absent("查看恢复结果");
    f.state.draft = draftSamples.unknown;
    f.server.draft = read;
    click("重新加载恢复结果");
    await screen.findByText(/还不确定它从哪一版开始写/u);
    expect(f.state.draft).toBe(draftSamples.unknown);
    expect(f.posts).toHaveLength(1);
    expect(f.reads(draft)).toBe(2);
  });
});

describe("#216 与自动审核并发交接", () => {
  it.each(["同版", "前向"] as const)("%s 送审后自动轮询取消旧正文，直接接到已完成的报告", async (mode) => {
    const web = revertServer();
    const f = await setup(web, mode === "同版" ? SHA : BASE);
    const dialog = await open();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "恢复渡口" } });
    const read = f.server.info,
      get = f.server.body;
    const lag = delayedRead<Response>();
    let polls = 0,
      initial: Response | undefined;
    f.server.info = () => {
      if (f.state.chapter.status === "REVIEWING" && ++polls === 2) {
        const sha = mode === "同版" ? SHA : forward.sha;
        const revision = f.state.chapter.revision + 1;
        f.state.chapter = {
          ...current,
          revision,
          git_ref: sha,
          latest_review: {
            ...report,
            id: TASK,
            reviewed_git_ref: sha,
            reviewed_chapter_revision: revision - 1
          }
        };
      }
      return read();
    };
    f.server.body = async () => {
      if (f.state.chapter.status === "REVIEWING" && !initial) {
        initial = await get();
        return lag.promise;
      }
      return get();
    };
    try {
      click(submit);
      await waitFor(() => {
        expect(polls).toBe(2);
      });
      if (initial) lag.resolve(initial);
      await screen.findByText(/已恢复正文|已恢复。正文相同/u);
      expect(result()).not.toHaveTextContent(/暂时无法打开最新版本/u);
      expect(result()).toHaveTextContent(/对比两份稿件/u);
      expect(f.posts).toHaveLength(1);
      await screen.findByRole("button", { name: "准备审核决定" });
      expect(f.client.getQueryData(qk.chapter(CHAPTER, true))).toMatchObject(f.state.chapter);
    } finally {
      lag.resolve(await get());
    }
  });
});

describe("#216 恢复说明和草稿提示边界", () => {
  it("回退弹窗允许含前缀恰好 160 个码点，超限或残缺代理项不能提交", async () => {
    const f = await setup();
    const dialog = await open();
    const field = dialog.getByRole("textbox");
    const input = (value: string) => {
      fireEvent.change(field, { target: { value } });
    };
    const exact = "𠮷".repeat(143);
    input(exact + "a");
    expect(chooseElement(submit)).toBeDisabled();
    input("\ud800");
    expect(chooseElement(submit)).toBeDisabled();
    input(exact);
    expect(chooseElement(submit)).toBeEnabled();
    expect(field).toHaveValue(exact);
    click(submit);
    await screen.findByText(/已恢复正文并保存为新版本/u);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body.commit_message).toBe("[author] revert: " + exact);
  });
  it("回退目标日期和编号保持可见，生成记录可按需核对", async () => {
    const web = revertServer();
    const message = "[writer] draft: chapter 1\n\nNM-Task-Id: " + TASK;
    web.state.versions[1] = { ...revision, source: "writer", message };
    const f = await setup(web);
    const dialog = await open();
    expect(dialog.getByText(BASE)).not.toBeVisible();
    expect(dialog.getByText("按本章安排生成的正文")).toBeVisible();
    expect(dialog.queryByText(/NM-Task-Id|\[writer\]/u)).toBeNull();
    fireEvent.click(dialog.getByText("查看两个版本的编号"));
    expect(dialog.getByText(BASE)).toBeVisible();
    expect(dialog.queryByText(/NM-Task-Id|\[writer\]/u)).toBeNull();
    click(cancel);
    expect(f.posts).toEqual([]);
  });
  it("未发布草稿不存在时不提示，空备注不冒充恢复说明", async () => {
    const web = revertServer();
    web.state.draft = draftSamples.absent;
    web.state.chapter = { ...current, draft_updated_at: null, has_unpublished_draft: false };
    web.state.versions[1] = { ...revision, message: "" };
    const f = await setup(web);
    const dialog = await open();
    expect(dialog.queryByText(/现有草稿会保留/u)).toBeNull();
    expect(dialog.getByText("未填写备注")).toBeVisible();
    expect(dialog.getByRole("textbox")).toHaveValue(
      "恢复到 " + dialog.getByText((_, element) => element?.tagName === "TIME").textContent + " 的版本"
    );
    click(cancel);
    expect(f.posts).toEqual([]);
  });
  it("历史中有目标，刷新列表失败时不复用保留项", async () => {
    const f = await setup();
    const read = f.server.history;
    const sha = qk.chapterVersionContent(CHAPTER, BASE);
    const target = f.client.getQueryData(sha);
    f.server.history = () => writerFailure("system.dependency_unavailable", 503);
    click("刷新版本");
    await waitFor(() => {
      expect(f.client.getQueryState(qk.chapterVersions(CHAPTER))?.status).toBe("error");
    });
    expect(await screen.findByText("版本列表读取失败")).toBeVisible();
    absent(restore);
    expect(f.client.getQueryData(sha)).toBe(target);
    f.server.history = read;
    click("刷新");
    expect(await screen.findByRole("button", { name: restore })).toBeVisible();
    expect(f.client.getQueryData(sha)).toBe(target);
    expect(f.posts).toEqual([]);
  });
});

describe("#216 本机工作稿和上一份发布备份", () => {
  it("回退后两份本地原文、来源与时间逐字节不变，旧稿不自动采用新版本", async () => {
    const f = await setup();
    const { store } = new ChapterWriting(f.client, route, userSession);
    const lease = await take(store.lock);
    const expected = copies(store.read());
    const before = { chapter_revision: 6, base_git_ref: BASE, draft_revision: 1 };
    const a = copies(
      store.checkpoint(lease, {
        expected,
        input: { ...input, ...before, content: versionBody().content_markdown }
      })
    );
    const savedA = copies(store.sync(lease, a, { ...before, draft_revision: 2 }));
    const published = copies(
      store.published(lease, savedA, { chapter_revision: 7, base_git_ref: SHA, draft_revision: 3 })
    );
    const b = copies(
      store.checkpoint(lease, {
        expected: published,
        input: {
          ...input,
          draft_session_id: draftSamples.known.draft_session_id,
          draft_revision: 3,
          content: draftSamples.known.draft_content_temp
        }
      })
    );
    const savedB = copies(
      store.sync(lease, b, { chapter_revision: 7, base_git_ref: SHA, draft_revision: 4 })
    );
    lease.release();
    await waitFor(() => {
      expect(f.locks.held.size).toBe(0);
    });
    const raw = window.localStorage.getItem(store.key);
    expect(savedB.working?.content).toBe(draftSamples.known.draft_content_temp);
    expect(savedB.backup?.content).toBe(versionBody().content_markdown);
    expect(raw).not.toBeNull();
    const dialog = await open();
    fireEvent.click(dialog.getByRole("checkbox", { name: option }));
    click(submit);
    await screen.findByText(/已恢复正文并保存为新版本/u);
    expect(result()).toHaveTextContent(/对比两份稿件/u);
    expect(f.state.chapter).toMatchObject({ revision: 8, git_ref: forward.sha });
    expect(f.state.draft).toBe(draftSamples.known);
    expect(window.localStorage.getItem(store.key)).toBe(raw);
    expect(copies(store.read())).toEqual(savedB);
  });
});
