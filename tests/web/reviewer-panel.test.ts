// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证真实审核面板与决定控制器、编辑权和正式正文的交接。
 */

import { readFileSync } from "node:fs";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import type { ChapterResource, ReviewDecision } from "@narrative-maestro/shared";
import * as keys from "../../apps/web/src/api/idempotency.ts";
import { readFreshChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { currentReviewPair } from "../../apps/web/src/features/reviewer/decision-authority.ts";
import { installChapterLocks, delayedRead } from "../helpers/browser-chapter-locks.ts";
import { mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import { userSession } from "../helpers/local-drafts.ts";
import {
  CHAPTER,
  OTHER,
  EVENT,
  PROJECT,
  RULE,
  SHA,
  TASK,
  writerReviewed,
  writerRule
} from "../helpers/writer-fixture.ts";
import { planReply, writerFailure, writerJson } from "../helpers/writer-stream.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    registerMemoryConsumer: () => () => undefined,
    state: { kind: "authenticated", session: userSession }
  })
}));
setupChapterBrowser();
const route = { chapterId: CHAPTER, projectId: PROJECT };
const api = "/api/v1/chapters/" + CHAPTER;
const body = api + "?include_content=true",
  metadata = api + "?include_content=false";
const endpoint = api + "/review-decisions";
const reviewer = () => within(screen.getByRole("region", { name: "章节审核" }));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => {
  fireEvent.click(button(name));
};
const labels = ["确认通过", "修改章节", "暂停自动生成"] as const;
const prepare = "准备审核决定";
function showBasis(): void {
  const summary = reviewer().getByText("查看审核版本和编号");
  expect(summary.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(summary);
}
async function choose(label = prepare) {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  await screen.findByRole("group", { name: "选择本次决定" });
  for (const name of labels) expect(screen.getAllByRole("button", { name })).toEqual([button(name)]);
  for (const name of labels) expect(button(name)).toHaveAttribute("aria-pressed", "false");
}
const legacy = writerReviewed().latest_review;
if (!legacy) throw new Error("需要审核报告");
const report = legacy;

const draft = draftSamples.known;
const reportWithBasis = {
  ...report,
  reviewed_chapter_revision: 6,
  reviewed_rule_id: RULE,
  reviewed_rule_revision: 3,
  reviewed_author_intent_ids: [TASK, OTHER],
  conclusion: "blocked",
  issues: [
    { dimension: "style", severity: "minor", summary: "句尾停顿" },
    { dimension: "style", severity: "blocking", summary: "语气冲突" },
    { dimension: "character_behavior", severity: "major", summary: "动机缺失" },
    { dimension: "consistency_textual", severity: "minor", summary: "地名不一致" }
  ]
} satisfies NonNullable<ChapterResource["latest_review"]>;
const reviewed = writerReviewed({
  revision: 7,
  draft_revision: 4,
  has_unpublished_draft: true,
  draft_updated_at: draft.draft_updated_at,
  latest_review: reportWithBasis
});
function fixture(current: ChapterResource = reviewed) {
  const locks = installChapterLocks();
  const key = vi.spyOn(keys, "createIdempotencyKey");
  const server = {
    current,
    text: "舟上灯火。\n庭院月色。",
    draft: () => writerJson(draft),
    read: (): Response | Promise<Response> => writerJson(server.current),
    content: (): Response | Promise<Response> =>
      writerJson({ ...server.current, content_markdown: server.text }),
    decide: (choice: ReviewDecision): Response | Promise<Response> => {
      server.current = { ...server.current, status: choice, revision: server.current.revision + 1 };
      return writerJson(server.current);
    }
  };
  const posts: { key: string | null; trace: string | null; body: unknown }[] = [];
  const serve = (path: string, init: RequestInit) => {
    if (path === metadata) return server.read();
    if (path === body) return server.content();
    if (path === api + "/draft") return server.draft();
    if (path.endsWith("/plan")) return planReply(writerRule());
    if (path !== endpoint || init.method !== "POST" || typeof init.body !== "string")
      throw Error("非预期请求");
    const headers = new Headers(init.headers);
    const input = JSON.parse(init.body) as { decision: ReviewDecision };
    posts.push({ key: headers.get("Idempotency-Key"), trace: headers.get("X-Trace-Id"), body: input });
    return server.decide(input.decision);
  };
  return { key, locks, server, posts, mount: () => mountChapterWorkspace(serve, false, "OUTLINE") };
}
describe("#247 报告、确认与实际写入分开", () => {
  it("先取得报告，正文悬停和 503 期间都没有决定入口，重读为空串后允许准备", async () => {
    const { mount, server, locks, key } = fixture();
    const pending = delayedRead<Response>();
    server.content = () => pending.promise;
    const { requests, client } = await mount();
    await screen.findByText("审核结论 · 建议暂停自动生成");
    expect(reviewer().getByText("正在加载正式正文…")).toBeVisible();
    expect(screen.queryByText(prepare)).toBeNull();
    expect(requests.map((r) => r.path)).toEqual([metadata, body]);
    expect(currentReviewPair(client, route)).toBeNull();
    await act(async () => {
      pending.resolve(writerFailure("gitea.unavailable", 503));
      await pending.promise;
    });
    await screen.findByText("刷新正文和报告");
    expect(reviewer().getByText(RULE)).not.toBeVisible();
    showBasis();
    expect(reviewer().getByText(RULE)).toBeVisible();
    expect(screen.queryByText(prepare)).toBeNull();
    server.content = () => writerJson({ ...reviewed, content_markdown: "" });
    click("刷新正文和报告");
    await screen.findByText("正式正文为空。");
    expect(button(prepare)).toBeEnabled();
    expect(
      requests
        .slice(2)
        .map((r) => r.path)
        .sort()
    ).toEqual([metadata, body]);
    expect(locks.claims).toEqual([]);
    expect(key).not.toHaveBeenCalled();
  });
  it("只读三维按严重程度稳定排序，冻结的规则与意图原样展示，建议不生成操作", async () => {
    const { mount, key, locks, posts } = fixture();
    const { requests } = await mount();
    await screen.findByText(prepare);
    const zone = screen.getByRole("region", { name: "章节审核" });
    expect([...zone.querySelectorAll("summary")].map((n) => n.textContent)).toEqual([
      "文风 · 2 项",
      "人物行为 · 1 项",
      "文本一致性 · 1 项",
      "查看审核版本和编号"
    ]);
    expect(reviewer().getByText(EVENT)).not.toBeVisible();
    expect(reviewer().getByText("优先处理")).toBeVisible();
    const style = reviewer().getByText("文风 · 2 项");
    fireEvent.click(style);
    expect(reviewer().getByText("优先处理")).not.toBeVisible();
    fireEvent.click(style);
    showBasis();
    expect(reviewer().getByText(EVENT)).toBeVisible();
    expect(
      reviewer()
        .getAllByRole("listitem")
        .map((n) => n.textContent)
    ).toEqual(["优先处理 语气冲突", "细节 句尾停顿", "重要 动机缺失", "细节 地名不一致"]);
    expect([...zone.querySelectorAll("dd")].map((n) => n.textContent)).toEqual([
      EVENT,
      "6",
      SHA,
      RULE,
      "3",
      TASK + OTHER
    ]);
    expect(reviewer().getByText("当前章节版本 7")).toBeVisible();
    expect(requests.map((r) => r.path)).toEqual([metadata, body]);
    expect(posts).toHaveLength(0);
    expect(key).not.toHaveBeenCalled();
    expect(locks.claims).toEqual([]);
    expect(screen.queryByRole("button", { name: labels[0] })).toBeNull();
    for (const file of ["review-panel", "decision-controls"]) {
      const source = readFileSync("apps/web/src/features/reviewer/" + file + ".tsx", "utf8");
      expect(source).not.toMatch(
        /chapter-lock|draft-read|queryClient|useQuery|requestJson|fetch\(|setInterval|setTimeout|createIdempotencyKey|\.latest_review|\.reviewed_git_ref|presentReview|localStorage|navigator\.locks|\/review[-/]/iu
      );
    }
  });
  it("未申请前可对比，进入确认后查看对比先释放锁。返回和取消不提交", async () => {
    const { mount, locks, posts, key } = fixture();
    const { requests, client } = await mount();
    await screen.findByText(prepare);
    click("对比正式版与工作稿");
    await screen.findByText("正式版 → 工作稿");
    expect(locks.claims).toEqual([]);
    expect(screen.getByRole("region", { name: "本地逐行对比" }).querySelectorAll("pre")[1]?.textContent).toBe(
      draft.draft_content_temp
    );
    click("返回审核");
    expect(button("对比正式版与工作稿")).toHaveFocus();
    await choose();
    expect(button("确认通过")).toHaveFocus();
    expect(screen.getByText(/想继续写，可以选“修改章节”/u)).toBeVisible();
    expect(locks.held.size).toBe(1);
    click("确认通过");
    click("对比正式版与工作稿");
    await screen.findByText("正式版 → 工作稿");
    expect(locks.held.size).toBe(0);
    expect(screen.queryByText("通过并保留草稿")).toBeNull();
    click("返回审核");
    await choose();
    click("修改章节");
    click("取消决定");
    await waitFor(() => {
      expect(locks.held.size).toBe(0);
    });
    expect(button(prepare)).toHaveFocus();
    expect(posts).toEqual([]);
    expect(requests.every((r) => r.init.method === "GET" && !r.path.includes("diff?"))).toBe(true);
    expect(client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(key).not.toHaveBeenCalled();
  });
  it.each([
    ["APPROVED", "确认通过", "通过并保留草稿"],
    ["REVISING", "修改章节", "提交决定 · 修改章节"],
    ["BLOCKED", "暂停自动生成", "提交决定 · 暂停自动生成"]
  ] as const)(
    "建议阻塞也必须显式选择 %s，重复点击一次提交，工作稿始终保留",
    async (status, label, confirm) => {
      const { server, mount, key, locks, posts } = fixture();
      const pending = delayedRead<Response>();
      server.decide = () => pending.promise;
      const { requests, client } = await mount();
      await choose();
      expect(requests.map((r) => r.path)).toEqual([metadata, body, metadata, body, api + "/draft"]);
      expect(key).not.toHaveBeenCalled();
      click(label);
      expect(button(label)).toHaveAttribute("aria-pressed", "true");
      if (status === "APPROVED")
        expect(reviewer().getByText(/工作稿会保留，这次不会一起通过/u)).toBeVisible();
      else expect(reviewer().getByText(/工作稿会保留，继续编辑时可以查看变化/u)).toBeVisible();
      expect(posts).toHaveLength(0);
      const submit = button(confirm);
      fireEvent.click(submit);
      fireEvent.click(submit);
      expect(await screen.findByText(/正在提交审核决定/u)).toBeVisible();
      await waitFor(() => {
        expect(posts).toHaveLength(1);
      });
      expect(posts[0]?.body).toEqual({ chapter_revision: 7, review_report_id: EVENT, decision: status });
      expect(posts[0]?.key).toMatch(/^chapter\.review\.decision\.create:/u);
      expect(key).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(label)).toBeNull();
      server.current = { ...reviewed, status, revision: 8 };
      await act(async () => {
        pending.resolve(writerJson(server.current));
        await pending.promise;
      });
      const decision = await screen.findByText(
        /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
      );
      expect(decision).toBeVisible();
      expect(decision).toHaveTextContent(
        { APPROVED: "正式版已通过", BLOCKED: "暂停自动生成", REVISING: "退回修改" }[status]
      );
      expect(locks.held.size).toBe(0);
      expect(currentReviewPair(client, route)).toBeNull();
      expect(reviewer().queryByText("文本审核报告")).toBeNull();
      expect(reviewer().queryByRole("button")).toBeNull();
      expect(client.getQueryData(qk.chapter(CHAPTER, true))).toMatchObject({
        status,
        revision: 8,
        content_markdown: server.text,
        draft_revision: 4,
        has_unpublished_draft: true
      });
      expect(requests.filter((r) => r.init.method !== "GET").map((r) => r.path)).toEqual([endpoint]);
    }
  );
});

describe("#247 历史快照与决定权限", () => {
  it("退回重生成后新报告不沿用旧决定，即使正文和 Git 引用相同也要重新选择", async () => {
    const { server, mount, posts } = fixture();
    const { client } = await mount();
    await choose();
    click("修改章节");
    click("提交决定 · 修改章节");
    await waitFor(() => {
      expect(screen.getByText(/本章已退回修改/u)).toBeVisible();
      expect(screen.getByText("修订中")).toBeVisible();
    });
    server.current = {
      ...reviewed,
      revision: 12,
      latest_review: { ...reportWithBasis, id: TASK, reviewed_chapter_revision: 11 }
    };
    await act(async () => {
      await client.refetchQueries({ queryKey: qk.chapterRoot(CHAPTER), type: "active" });
    });
    expect(await screen.findByRole("button", { name: prepare })).toBeEnabled();
    expect(
      screen.queryByText(
        /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
      )
    ).toBeNull();
    await choose();
    expect(posts).toHaveLength(1);
  });
  it.each([false, true])("另一页持锁或本机不支持独占 %s 时只读，显式接手必重读", async (disabled) => {
    const { key, locks, posts, mount } = fixture();
    locks.state.busy = !disabled;
    locks.state.disabled = disabled;
    const { requests } = await mount();
    fireEvent.click(await screen.findByText(prepare));
    await screen.findByText(/本章正在另一页编辑|暂时无法编辑这一章/u);
    expect(requests.map((r) => r.path)).toEqual([metadata, body]);
    expect(screen.queryByText(labels[0])).toBeNull();
    expect(key).not.toHaveBeenCalled();
    locks.state.busy = false;
    locks.state.disabled = false;
    await choose(disabled ? prepare : "接手并重新核对");
    expect(requests.slice(2).map((r) => r.path)).toEqual([metadata, body, api + "/draft"]);
    click("确认通过");
    const stale = button("通过并保留草稿");
    await act(async () => {
      locks.drop();
      await Promise.resolve();
    });
    await screen.findByText(/请查看最新的报告和正文/u);
    fireEvent.click(stale);
    expect(key).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
    expect(locks.held.size).toBe(0);
  });
  it.each(["revision", "chapter", "timestamp", "missing"] as const)(
    "L2 与本章摘要不符 %s，无法确认",
    async (mode) => {
      const { server, key, posts, mount, locks } = fixture();
      const change = {
        revision: { draft_revision: 5 },
        chapter: { chapter_id: OTHER },
        timestamp: { draft_updated_at: "2026-01-01T00:00:00Z" },
        missing: draftSamples.absent
      }[mode];
      server.draft = () => writerJson({ ...draft, ...change });
      await mount();
      fireEvent.click(await screen.findByText(prepare));
      await screen.findByText(/工作稿与当前章节信息不一致/u);
      expect(locks.held.size).toBe(0);
      expect(screen.queryByText(labels[0])).toBeNull();
      expect(key).not.toHaveBeenCalled();
      expect(posts).toEqual([]);
    }
  );
  it("换版 R1(A) 只提示重送，旧报告再来仍无入口，新 R2(B) 重新选择", async () => {
    const second = "b".repeat(40);
    const { server, mount, key, posts } = fixture(writerReviewed({ revision: 7, git_ref: second }));
    const { client, requests } = await mount();
    const hint = "这份报告对应旧版。想审核新稿，请在保存版本时勾选“保存后重新提交审核”。";
    await screen.findByText(hint);
    await screen.findByText("舟上灯火。 庭院月色。");
    expect(requests.map((r) => r.path)).toEqual([metadata, body]);
    const reload = async () => {
      await act(async () => {
        await client.refetchQueries({ queryKey: qk.chapterRoot(CHAPTER) });
      });
    };
    await reload();
    expect(screen.getByText(hint)).toBeVisible();
    expect(reviewer().queryByRole("button")).toBeNull();
    expect(reviewer().queryByText(/审核结论|历史报告/u)).toBeNull();
    expect(requests).toHaveLength(4);
    server.current = writerReviewed({
      revision: 9,
      git_ref: second,
      latest_review: { ...report, id: TASK, reviewed_chapter_revision: 8, reviewed_git_ref: second }
    });
    await reload();
    await choose();
    expect(screen.queryByText(hint)).toBeNull();
    showBasis();
    expect(reviewer().getByText(TASK)).toBeVisible();
    expect(key).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });
  it("同一正式版的旧选择在替换最新报告或取消后均失效", async () => {
    const { server, mount, key, posts } = fixture(writerReviewed());
    const { client } = await mount();
    await choose();
    click("确认通过");
    const stale = button("提交决定 · 确认通过");
    const late = delayedRead<Response>();
    const restore = server.content;
    server.content = () => late.promise;
    await act(async () => {
      void client.refetchQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
      await client.cancelQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
    });
    late.resolve(writerJson({ ...server.current, content_markdown: "回滚值" }));
    await screen.findByText(/请查看最新的报告和正文/u);
    expect(screen.queryByText(prepare)).toBeNull();
    expect(currentReviewPair(client, route)).toBeNull();
    server.content = restore;
    server.current = writerReviewed({ revision: 8, latest_review: { ...report, id: TASK } });
    click("刷新正文和报告");
    await choose();
    fireEvent.click(stale);
    expect(key).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
    showBasis();
    expect(reviewer().getByText(TASK)).toBeVisible();
  });
  it("草稿读到空串同样明确保留，原锁在切换路由时归还", async () => {
    const { server, mount, locks } = fixture();
    server.draft = () => writerJson(draftSamples.empty);
    const { navigate } = await mount();
    await choose();
    click("确认通过");
    const old = button("通过并保留草稿");
    expect(locks.held.size).toBe(1);
    await navigate(OTHER);
    fireEvent.click(old);
    await waitFor(() => {
      expect(locks.held.size).toBe(0);
    });
    expect(screen.queryByText("文本审核报告")).toBeNull();
    expect(screen.queryByText("通过并保留草稿")).toBeNull();
  });
});

describe("#247 已发送决定的归属", () => {
  it("结果未知且核对时报告已变，只有原操作的继续确认按钮", async () => {
    const { mount, server, posts, key } = fixture(writerReviewed());
    const next = writerReviewed({
      revision: 8,
      latest_review: { ...report, id: TASK, reviewed_chapter_revision: 7 }
    });
    server.decide = () => {
      server.current = next;
      return writerFailure("request.idempotency_in_progress", 409);
    };
    const { requests } = await mount();
    await choose();
    click("修改章节");
    click("提交决定 · 修改章节");
    const retry = await screen.findByRole("button", { name: "继续确认" });
    showBasis();
    expect(reviewer().getByText(TASK)).toBeVisible();
    const actions = reviewer()
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(actions).toEqual(["继续确认"]);
    expect(requests.map((item) => item.path)).toEqual([metadata, body, metadata, body, endpoint, metadata]);
    server.decide = () => writerFailure("review.report_stale", 409);
    fireEvent.click(retry);
    await screen.findByText(/请查看最新的报告和正文/u);
    expect(await screen.findByText(prepare)).toBeEnabled();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(posts[1]?.body).toMatchObject({ chapter_revision: 6, review_report_id: EVENT });
    expect(key).toHaveBeenCalledTimes(1);
  });

  it.each(["断开", "处理中"] as const)("结果%s即使看到相同终态，也只有原决定继续确认", async (mode) => {
    const { server, mount, key, locks, posts } = fixture(writerReviewed());
    const approved = writerReviewed({ status: "APPROVED", revision: 7 });
    const pending = delayedRead<Response>();
    server.decide = () => {
      server.current = approved;
      if (mode === "断开") throw new TypeError("private");
      return writerFailure("request.idempotency_in_progress", 409);
    };
    const { client, requests } = await mount();
    await choose();
    click("确认通过");
    click("提交决定 · 确认通过");
    const keep = await screen.findByRole("button", { name: "继续确认" });
    expect(locks.held.size).toBe(0);
    expect(requests.map((r) => r.path)).toEqual([metadata, body, metadata, body, endpoint, metadata]);
    expect(reviewer().getAllByRole("button")).toEqual([keep]);
    expect(screen.getByText("已通过")).toBeVisible();
    expect(document.body.textContent).not.toContain("private");
    expect(posts).toHaveLength(1);
    const refresh = delayedRead<Response>();
    const load = server.read;
    server.read = () => refresh.promise;
    act(() => {
      void client.refetchQueries({ queryKey: qk.chapter(CHAPTER, false) });
    });
    await waitFor(() => {
      expect(keep).not.toBeInTheDocument();
    });
    expect(reviewer().queryByRole("button")).toBeNull();
    server.read = load;
    await act(async () => {
      refresh.resolve(writerJson(approved));
      await refresh.promise;
    });
    const current = await screen.findByRole("button", { name: "继续确认" });
    fireEvent.click(keep);
    expect(posts).toHaveLength(1);
    server.decide = () => pending.promise;
    fireEvent.click(current);
    fireEvent.click(current);
    await waitFor(() => {
      expect(posts).toHaveLength(2);
    });
    expect(posts[1]).toEqual(posts[0]);
    expect(key).toHaveBeenCalledTimes(1);
    expect(locks.held.size).toBe(1);
    server.current = writerReviewed({ revision: 9, status: "BLOCKED" });
    await act(async () => {
      pending.resolve(writerJson(approved));
      await pending.promise;
    });
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    expect(screen.getByText("已暂停生成")).toBeVisible();
    expect(locks.held.size).toBe(0);
    expect(reviewer().queryByRole("button")).toBeNull();
    expect(posts).toHaveLength(2);
  });
  it.each([
    ["review.report_stale", 409],
    ["review.report_not_found", 404],
    ["chapter.invalid_transition", 409]
  ] as const)("收到 %s 后新报告重新核对，原选择无法重发", async (code, status) => {
    const { server, mount, posts, key } = fixture(writerReviewed());
    server.decide = () => {
      server.current = writerReviewed({
        revision: 8,
        latest_review: { ...report, id: TASK, reviewed_chapter_revision: 7 }
      });
      return writerFailure(code, status);
    };
    await mount();
    await choose();
    click("修改章节");
    const stale = button("提交决定 · 修改章节");
    fireEvent.click(stale);
    await screen.findByText(/请查看最新的报告和正文/u);
    showBasis();
    expect(reviewer().getByText(TASK)).toBeVisible();
    expect(screen.queryByText("继续确认")).toBeNull();
    expect(reviewer().queryByText(labels[1])).toBeNull();
    await choose();
    fireEvent.click(stale);
    expect(posts).toHaveLength(1);
    expect(key).toHaveBeenCalledTimes(1);
  });
  it.each(["原有读取", "接手重读"] as const)(
    "提交后元数据先到且审核区撤下，慢正文仍须完成%s",
    async (mode) => {
      const { server, mount, posts } = fixture(writerReviewed());
      const slow = delayedRead<Response>();
      const success = server.decide;
      server.decide = (status) => {
        server.content = () => slow.promise;
        return success(status);
      };
      const { client, requests, rendered } = await mount();
      async function checkReader(expected: string) {
        // 已通过的正式正文由只读区接手。审核区不能残留观察者，离页后两者都必须退出。
        const bodyQuery = client.getQueryCache().find({ queryKey: qk.chapter(CHAPTER, true), exact: true });
        const visible = await screen.findByRole("region", { name: "当前已保存正文" });
        expect(visible.textContent).toBe(expected);
        expect(reviewer().queryByRole("region", { name: "当前已保存正文" })).toBeNull();
        expect(bodyQuery?.getObserversCount()).toBe(1);
        rendered.unmount();
        expect(bodyQuery?.getObserversCount()).toBe(0);
      }
      await choose();
      click("确认通过");
      click("提交决定 · 确认通过");
      await screen.findByText("已通过");
      expect(screen.queryByText("文本审核报告")).toBeNull();
      const reads = requests.filter((r) => r.path === body);
      expect(reads).toHaveLength(3);
      const wasAborted = reads[2]?.init.signal?.aborted;
      if (mode === "接手重读") {
        const later = delayedRead<Response>();
        server.content = () => later.promise;
        const outcome = readFreshChapterDetail(
          client,
          route,
          true,
          new AbortController().signal,
          "once"
        ).then(
          (data) => data,
          (error: unknown) => error
        );
        await waitFor(() => {
          expect(requests.filter((r) => r.path === body)).toHaveLength(4);
        });
        await screen.findByRole("button", { name: "查看最新章节" });
        const replacement = requests.filter((r) => r.path === body)[3];
        const cancelled = replacement?.init.signal?.aborted;
        later.resolve(writerJson({ ...server.current, content_markdown: "接手后的正文" }));
        slow.resolve(writerJson({ ...server.current, content_markdown: "旧读取" }));
        const next = await outcome;
        expect(cancelled).toBe(false);
        expect(next).toMatchObject({ content_markdown: "接手后的正文" });
        expect(client.getQueryData(qk.chapter(CHAPTER, true))).toBe(next);
        await checkReader("接手后的正文");
        expect(requests.filter((r) => r.path === body)).toHaveLength(4);
        expect(posts).toHaveLength(1);
        return;
      }
      await act(async () => {
        slow.resolve(writerJson({ ...server.current, content_markdown: "最终正文" }));
        await slow.promise;
      });
      expect(wasAborted).toBe(false);
      expect(
        await screen.findByText(
          /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
        )
      ).toBeVisible();
      await checkReader("最终正文");
      expect(client.getQueryData(qk.chapter(CHAPTER, true))).toMatchObject({
        status: "APPROVED",
        content_markdown: "最终正文"
      });
      expect(requests.filter((r) => r.path === body)).toHaveLength(3);
      expect(posts).toHaveLength(1);
    }
  );

  it("成功后正文重读失败，重试刷新不会再发决定", async () => {
    const { mount, server, posts } = fixture(writerReviewed());
    const success = server.decide;
    const read = server.content;
    server.decide = (status) => {
      server.content = () => writerFailure("gitea.unavailable", 503);
      return success(status);
    };
    await mount();
    await choose();
    click("确认通过");
    click("提交决定 · 确认通过");
    const retry = await screen.findByRole("button", { name: "查看最新章节" });
    expect(posts).toHaveLength(1);
    server.content = read;
    fireEvent.click(retry);
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    expect(posts).toHaveLength(1);
  });
});
