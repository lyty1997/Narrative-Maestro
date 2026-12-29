// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从工作台真实章节入口验证生成、对账、流内容隔离与卸载。
 */

import { readFileSync } from "node:fs";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChapterResource, WriterSseChunk } from "@narrative-maestro/shared";

import { qk } from "../../apps/web/src/api/query-keys.ts";
import { readWriterChapter } from "../../apps/web/src/features/writer/flow.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  PROJECT,
  OTHER,
  RULE,
  SHA,
  writerChapter,
  writerOperation,
  writerReviewing,
  writerReviewed,
  writerRule
} from "../helpers/writer-fixture.ts";
import {
  planReply,
  pendingStream,
  USAGE,
  writerBytes,
  writerChunk,
  writerFailure,
  writerJson,
  writerLive,
  writerStream,
  writerSuccess
} from "../helpers/writer-stream.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => {
  // 同一会话的重新渲染必须保持身份，否则撤权通知本身就会创建另一套工作台。
  const auth = {
    registerMemoryConsumer: () => () => undefined,
    state: { kind: "authenticated", session: { user: { timezone: "Asia/Shanghai" } } }
  };
  return { useAuthSession: () => auth };
});
setupChapterBrowser();

const paused = writerChapter({ status: "DRAFTING", draft_substate: "paused", revision: 4, git_ref: SHA });
const streaming = writerChapter({ status: "DRAFTING", draft_substate: "streaming", revision: 3 });
const generate = (): HTMLElement => screen.getByRole("button", { name: "生成章节" });
function rulesRequest(path: string): boolean {
  return path.endsWith("/plan");
}
function fromRequest(init: RequestInit) {
  const trace = new Headers(init.headers).get("x-trace-id");
  if (!trace) throw new Error("缺少本次 trace");
  const op = writerOperation();
  return { ...op, identity: { ...op.identity, traceId: trace } };
}

function respond(chapter: ChapterResource, plan: (init: RequestInit) => Response, body = "正式章节内容") {
  let current = chapter;
  return {
    set(next: ChapterResource) {
      current = next;
    },
    serve: (path: string, init: RequestInit) => {
      if (rulesRequest(path)) return planReply(writerRule());
      if (init.method === "POST") return plan(init);
      if (path.endsWith("include_content=true")) return writerJson({ ...current, content_markdown: body });
      return writerJson(current);
    }
  };
}

describe("#244 真实章节路由挂载 Writer 面板", () => {
  it("位置对应的安排被另一章认领后，原来的按钮不能再用", async () => {
    let own = true;
    const { requests, client } = await mountChapterWorkspace((path) =>
      rulesRequest(path) ? planReply(own ? writerRule() : null) : writerJson(writerChapter())
    );
    const old = await screen.findByRole("button", { name: "生成章节" });
    own = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: qk.chapterRule(PROJECT, CHAPTER) });
      fireEvent.click(old);
    });
    await screen.findByText(/用几句话安排第 4 章/u);
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(0);
  });

  it("流内另行确认安排后清除预览并核对本章，不能沿用旧安排重新生成", async () => {
    let current = writerChapter();
    const { requests } = await mountChapterWorkspace((path, init) => {
      if (rulesRequest(path)) return planReply(current.status === "BACKLOG" ? writerRule() : null);
      if (init.method === "POST") {
        current = writerChapter({ status: "DRAFTING", draft_substate: "paused", revision: 3 });
        const op = fromRequest(init);
        return writerStream(
          ...writerLive(op, "success").slice(0, 4),
          writerChunk(op, 5, "error", {
            error_code: "rule.not_found",
            params: { rule_id: RULE },
            retryable: false
          }),
          writerChunk(op, 6, "done", {
            chapter_id: CHAPTER,
            completion_status: "failed",
            usage_event_ids: [USAGE]
          })
        );
      }
      return writerJson(
        path.endsWith("include_content=true") ? { ...current, content_markdown: null } : current
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
    await screen.findByText(/安排的归属已变更，本次生成已暂停/u);
    await screen.findByText(/用几句话安排第 4 章/u);
    expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
    expect(screen.queryByText("临时预览")).toBeNull();
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
  });

  it("跨卷关联的安排按原章和版本发起一次生成", async () => {
    const chapter = writerChapter({ chapter_number: 18 });
    const rule = writerRule({ volume_id: OTHER, revision: 9 });
    const { requests } = await mountChapterWorkspace((path, init) => {
      if (rulesRequest(path)) return planReply(rule, "confirmed");
      if (init.method === "POST") return writerFailure("rule.not_found", 404);
      return writerJson(chapter);
    });
    fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
    await waitFor(() => {
      expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
    });
    const post = requests.find((r) => r.init.method === "POST");
    expect(post?.path).toBe("/api/v1/chapters/" + CHAPTER + "/generate");
    if (typeof post?.init.body !== "string") throw new Error("缺少生成请求");
    expect(JSON.parse(post.init.body)).toMatchObject({ rule_id: RULE, rule_revision: 9 });
  });
  it.each([
    [writerChapter(), "生成章节"],
    [writerChapter({ status: "REVISING", git_ref: SHA }), "按本章安排重新生成"],
    [paused, "重新生成"]
  ] as const)("$1 只按明确点击提交当前规则，不复用上一次任务", async (chapter, label) => {
    const server = respond(chapter, () => writerFailure("chapter.streaming_locked", 423));
    const { requests } = await mountChapterWorkspace(server.serve);
    const button = await screen.findByRole("button", { name: label });
    expect(screen.getByText(/本章安排第 7 版/u)).toBeVisible();
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(0);
    const rule = requests.find((r) => rulesRequest(r.path));
    expect(rule?.path).toBe("/api/v1/chapters/" + CHAPTER + "/plan");
    fireEvent.click(button);
    await screen.findByText(/章节正在生成中/u);
    const posts = requests.filter((r) => r.init.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      path: `/api/v1/chapters/${CHAPTER}/generate`,
      init: {
        body: JSON.stringify({
          chapter_revision: chapter.revision,
          rule_id: RULE,
          rule_revision: 7,
          model_override: null
        })
      }
    });
    expect(screen.queryByRole("button", { name: /继续生成|恢复|续传/u })).toBeNull();
  });

  it.each([
    writerReviewing(),
    writerReviewed(),
    writerChapter({ status: "APPROVED" }),
    writerChapter({ status: "BLOCKED" })
  ])("$status 无生成入口", async (chapter) => {
    const { requests } = await mountChapterWorkspace((path) =>
      writerJson(path.endsWith("=true") ? { ...chapter, content_markdown: "待审核内容" } : chapter)
    );
    await screen.findByRole("heading", { name: chapter.title });
    expect(screen.queryByRole("button", { name: /生成|停止接收/u })).toBeNull();
    // REVIEWING 只跟踪元数据，USER_REVIEW 额外读取正式正文。均不得触发 Writer 或规则读取。
    const content = chapter.status === "USER_REVIEW";
    const count = chapter.status === "REVIEWING" || content ? 2 : 1;
    await waitFor(() => {
      expect(requests).toHaveLength(count);
    });
    for (const [index, { path, init }] of requests.entries()) {
      expect([path, init.method]).toEqual([
        `/api/v1/chapters/${CHAPTER}?include_content=${String(content && index === 1)}`,
        "GET"
      ]);
      expect(new Headers(init.headers).has("Idempotency-Key")).toBe(false);
    }
  });

  it.each(["APPROVED", "BLOCKED", "REVISING"] as const)(
    "直接打开 %s 仍能读到当前正式版，不依赖本页生成记录或编辑资格",
    async (status) => {
      const chapter = writerReviewed({ status, revision: 7, has_unpublished_draft: true });
      const server = respond(
        chapter,
        () => {
          throw new Error("不应生成");
        },
        "重开后读到的正式版。𠮷"
      );
      const { requests } = await mountChapterWorkspace(server.serve);
      const body = await screen.findByRole("region", { name: "当前已保存正文" });
      expect(body.textContent).toBe("重开后读到的正式版。𠮷");
      if (status === "BLOCKED") {
        expect(screen.getByText(/可以继续写工作稿.*不会自动恢复生成/u)).toBeVisible();
        expect(screen.getByRole("link", { name: "查看大纲" })).toHaveAttribute(
          "href",
          `/projects/${PROJECT}/outline`
        );
        expect(screen.getByRole("link", { name: "查看本章安排" })).toHaveAttribute(
          "href",
          `/projects/${PROJECT}/rules`
        );
      } else expect(screen.queryByRole("complementary", { name: "本章已暂停" })).toBeNull();
      expect(screen.queryByText(/本次生成已保存|生成预览|准备审核决定/u)).toBeNull();
      expect(requests.filter((r) => r.path.endsWith("=true"))).toHaveLength(1);
      expect(requests.some((r) => r.path.endsWith("/draft") || r.init.method !== "GET")).toBe(false);
    }
  );

  it.each([
    [writerReviewed({ status: "REVISING", revision: 7 }), "按本章安排重新生成"],
    [paused, "重新生成"]
  ] as const)("旧正文不可用时仍可点击「$1」按当前章节与规则生成", async (chapter, label) => {
    const { requests } = await mountChapterWorkspace((path, init) => {
      if (rulesRequest(path)) return planReply(writerRule());
      if (path.endsWith("=true")) return writerFailure("gitea.unavailable", 503);
      if (init.method === "POST") return writerFailure("chapter.streaming_locked", 423);
      return writerJson(chapter);
    });
    expect(await screen.findByRole("button", { name: "刷新正文" })).toBeEnabled();
    const retry = await screen.findByRole("button", { name: label });
    expect(retry).toBeEnabled();
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    fireEvent.click(retry);
    await screen.findByText(/章节正在生成中/u);
    const posts = requests.filter((r) => r.init.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.init.body).toBe(
      JSON.stringify({
        chapter_revision: chapter.revision,
        rule_id: RULE,
        rule_revision: 7,
        model_override: null
      })
    );
  });

  it("本页生成取消后，旧正文仍在读取或不可用都不阻塞新任务", async () => {
    const body = delayedRead<Response>();
    let sent = 0;
    const { requests } = await mountChapterWorkspace((path, init) => {
      if (rulesRequest(path)) return planReply(writerRule());
      if (init.method === "POST")
        return ++sent === 1
          ? writerStream(...writerLive(fromRequest(init), "cancelled"))
          : writerFailure("chapter.streaming_locked", 423);
      if (path.endsWith("=true")) return body.promise;
      return writerJson(sent ? paused : writerChapter());
    });
    fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
    try {
      expect(await screen.findByRole("button", { name: "重新生成" })).toBeEnabled();
      expect(screen.getByText(/正在加载已保存正文/u)).toBeVisible();
      expect(sent).toBe(1);
    } finally {
      body.resolve(writerFailure("gitea.unavailable", 503));
    }
    await screen.findByRole("button", { name: "刷新正文" });
    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    await screen.findByText(/章节正在生成中/u);
    const posts = requests.filter((r) => r.init.method === "POST");
    expect(posts).toHaveLength(2);
    const keys = posts.map((r) => new Headers(r.init.headers).get("idempotency-key"));
    expect(keys).not.toContain(null);
    expect(keys[0]).not.toBe(keys[1]);
    expect(posts[1]?.init.body).toBe(
      JSON.stringify({
        chapter_revision: paused.revision,
        rule_id: RULE,
        rule_revision: 7,
        model_override: null
      })
    );
  });

  it.each([writerReviewed({ status: "APPROVED", revision: 7 }), paused])(
    "$status 正式版引用不匹配时不展示正文或生成入口，显式重读后再显示",
    async (chapter) => {
      let outdated = true;
      const { requests } = await mountChapterWorkspace((path) =>
        rulesRequest(path)
          ? planReply(writerRule())
          : writerJson(
              path.endsWith("=true")
                ? {
                    ...chapter,
                    git_ref: outdated ? "b".repeat(40) : SHA,
                    content_markdown: outdated ? "另一份正文" : ""
                  }
                : chapter
            )
      );
      const retry = await screen.findByRole("button", { name: "刷新正文" });
      expect(document.body.textContent).not.toContain("另一份正文");
      expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
      outdated = false;
      fireEvent.click(retry);
      await screen.findByText("正式正文为空。");
      if (chapter.status === "DRAFTING")
        expect(await screen.findByRole("button", { name: "重新生成" })).toBeEnabled();
      expect(requests.filter((r) => r.path.endsWith("=true"))).toHaveLength(2);
      expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    }
  );

  it("旧正文先证明元数据已过期，再暂时读不到时仍须先核实版本", async () => {
    const newer = { ...paused, revision: paused.revision + 1 };
    let metadata = paused;
    let unavailable = false;
    const { client, requests } = await mountChapterWorkspace((path) => {
      if (rulesRequest(path)) return planReply(writerRule());
      if (!path.endsWith("=true")) return writerJson(metadata);
      return unavailable
        ? writerFailure("gitea.unavailable", 503)
        : writerJson({ ...newer, content_markdown: "新版本" });
    });
    await screen.findByText(/章节版本已变化/u);
    unavailable = true;
    await act(async () => {
      await client.refetchQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
    });
    await screen.findByText(/暂时无法访问作品版本/u);
    expect(readWriterChapter(client, { projectId: PROJECT, chapterId: CHAPTER })).toBeUndefined();
    expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
    unavailable = false;
    metadata = newer;
    fireEvent.click(screen.getByRole("button", { name: "刷新正文" }));
    expect(await screen.findByText("新版本")).toBeVisible();
    expect(await screen.findByRole("button", { name: "重新生成" })).toBeEnabled();
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
  });

  it("重开后只读正式版，正文权限撤销时同时移除旧文字和编辑入口", async () => {
    const chapter = writerReviewed({ status: "APPROVED", revision: 7 });
    let allowed = true;
    const { client, requests } = await mountChapterWorkspace((path) => {
      if (!path.endsWith("=true")) return writerJson(chapter);
      return allowed
        ? writerJson({ ...chapter, content_markdown: "不能在撤权后留下" })
        : writerFailure("chapter.not_found", 404);
    });
    await screen.findByText("不能在撤权后留下");
    expect(screen.getByRole("button", { name: "编辑章节正文" })).toBeEnabled();
    allowed = false;
    await act(async () => {
      await client.refetchQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
    });
    await screen.findByText("无法继续核实章节访问权限");
    expect(document.body.textContent).not.toContain("不能在撤权后留下");
    expect(screen.queryByRole("button", { name: "编辑章节正文" })).toBeNull();
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
  });

  it("直写暂停又缺少安排时，生成入口不会建议作者先手写", async () => {
    const { requests } = await mountChapterWorkspace((path) =>
      rulesRequest(path) ? planReply(null) : writerJson({ ...paused, git_ref: null })
    );
    await screen.findByText(/用几句话安排第 4 章/u);
    expect(screen.queryByText(/可以先自己写/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "改为手写" })).toBeNull();
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
  });

  it.each(["missing", "empty", "wrong", "unauthorized", "invalid"] as const)(
    "规则或章节 %s 时不发起生成",
    async (mode) => {
      const { requests } = await mountChapterWorkspace((path) => {
        if (!rulesRequest(path))
          return writerJson(mode === "invalid" ? { ...writerChapter(), status: "UNKNOWN" } : writerChapter());
        if (mode === "unauthorized") return writerFailure("auth.session_expired", 401);
        return planReply(
          mode === "missing"
            ? null
            : writerRule(mode === "empty" ? { detailed_outline: " " } : { volume_id: OTHER })
        );
      });
      if (mode === "missing" || mode === "empty") {
        expect(await screen.findByText(/可以先自己写.*第 4 章.*写什么/u)).toBeVisible();
        expect(screen.getByRole("link", { name: "前往章节安排" })).toHaveAttribute(
          "href",
          `/projects/${PROJECT}/rules`
        );
      } else if (mode === "invalid") await screen.findByText("未能打开章节");
      else await screen.findByRole("alert");
      expect(screen.queryByRole("button", { name: /生成/u })).toBeNull();
      expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    }
  );

  it.each(["success", "failed", "cancelled", "safety"] as const)(
    "真实接收 %s 展示预览、用量和正式版本，永不渲染思考",
    async (mode) => {
      const stream = pendingStream();
      let frames: WriterSseChunk[] = [];
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const server = respond(writerChapter(), (init) => {
        frames = writerLive(fromRequest(init), mode);
        return stream.response;
      });
      const { requests, client } = await mountChapterWorkspace(server.serve, true);
      const button = await screen.findByRole("button", { name: "生成章节" });
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByRole("button", { name: "关闭预览" });
      stream.source.enqueue(writerBytes(...frames.slice(0, 2)));
      await screen.findByText("思考中");
      expect(document.body.textContent).not.toContain("仅用于阶段判断");
      stream.source.enqueue(writerBytes(frames[2]));
      await screen.findByText("临时预览");
      expect(
        JSON.stringify(
          client
            .getQueryCache()
            .getAll()
            .map((q) => q.state.data)
        )
      ).not.toContain("临时预览");
      server.set(mode === "success" ? writerReviewing() : paused);
      vi.useFakeTimers();
      try {
        await act(async () => {
          stream.source.enqueue(writerBytes(...frames.slice(3)));
          await vi.advanceTimersByTimeAsync(160);
        });
        expect(screen.queryByText("关闭预览")).toBeNull();
        expect(screen.queryByText("临时预览")).toBeNull();
        expect(stream.cancelled).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
      stream.source.close();
      await screen.findByText("正式章节内容");
      expect(screen.queryByText("临时预览")).toBeNull();
      expect(screen.queryByText("关闭预览")).toBeNull();
      expect(document.body.textContent).not.toMatch(/仅用于阶段判断|风险词/u);
      expect(JSON.stringify(log.mock.calls)).not.toContain("仅用于阶段判断");
      if (mode === "success") {
        expect(screen.getByText(/输入 100 \/ 输出 50/u)).not.toBeVisible();
        fireEvent.click(screen.getByText("查看生成用量"));
        expect(screen.getByText(/输入 100 /u)).toBeVisible();
        expect(screen.getByText(/本次生成已保存/u)).toBeVisible();
      } else {
        expect(await screen.findByRole("button", { name: "重新生成" })).toBeEnabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
          mode === "safety" ? /安全检查/u : mode === "cancelled" ? /取消/u : /没有写完/u
        );
      }
      expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
      expect(requests.some((r) => r.path.endsWith("/review"))).toBe(false);
      expect(stream.stream.locked).toBe(false);
    }
  );
  it.each(["unmount", "navigation", "stop"] as const)("%s 清理并隔离旧读者", async (mode) => {
    const held = pendingStream();
    const server = respond(writerChapter(), () => held.response);
    const { rendered, navigate, requests } = await mountChapterWorkspace((path, init) =>
      path.includes(OTHER)
        ? writerJson(writerChapter({ id: OTHER, title: "另一个章节", status: "BLOCKED" }))
        : server.serve(path, init)
    );
    await screen.findByRole("button", { name: "生成章节" });
    fireEvent.click(generate());
    const stop = await screen.findByRole("button", { name: "关闭预览" });
    server.set(streaming);
    if (mode === "unmount") rendered.unmount();
    if (mode === "navigation") {
      await navigate(OTHER);
      await screen.findByText("另一个章节");
    }
    if (mode === "stop") {
      fireEvent.click(stop);
      await screen.findByText(/正文正在生成/u);
      expect(screen.queryByRole("button", { name: /停止接收|生成/u })).toBeNull();
    }
    await waitFor(() => {
      expect(held.stream.locked).toBe(false);
    });
    expect(held.cancelled).toHaveLength(1);
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
    expect(requests.filter((r) => r.path.includes(CHAPTER) && r.path.endsWith("=false"))).toHaveLength(
      mode === "stop" ? 2 : 1
    );
  });

  it.each([SHA, null])("硬刷新暂停章节，按持久引用 %s 恢复已保存的正文", async (gitRef) => {
    const server = respond({ ...paused, git_ref: gitRef }, () =>
      writerFailure("chapter.streaming_locked", 423)
    );
    const { requests } = await mountChapterWorkspace(server.serve);
    expect(await screen.findByRole("button", { name: "重新生成" })).toBeEnabled();
    if (gitRef) expect(await screen.findByText("正式章节内容")).toBeVisible();
    else expect(screen.queryByText("正式章节内容")).toBeNull();
    expect(screen.queryByText(/生成预览|本次生成已保存/u)).toBeNull();
    expect(requests.filter((r) => r.path.endsWith("=true"))).toHaveLength(gitRef ? 1 : 0);
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
  });

  it("硬刷新只用元数据对账，后台生成结束后才重开合法入口", async () => {
    const server = respond(streaming, () => writerFailure("chapter.streaming_locked", 423));
    const { requests } = await mountChapterWorkspace(server.serve);
    await screen.findByText(/正文正在生成/u);
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests.every((r) => r.init.method === "GET" && r.path.endsWith("include_content=false"))).toBe(
      true
    );
    expect(screen.queryByRole("button", { name: /停止接收|生成/u })).toBeNull();
    server.set(paused);
    await screen.findByRole("button", { name: "重新生成" }, { timeout: 2500 });
    expect(await screen.findByText("正式章节内容")).toBeVisible();
    expect(requests.some((r) => r.init.method === "POST")).toBe(false);
  });

  it("路由中的超时只给继续对账，继续时沿原 key 成功短重放", async () => {
    let replay = false;
    const server = respond(writerChapter(), (init) => {
      if (!replay) return writerStream();
      server.set(writerReviewed());
      return writerStream(...writerSuccess(fromRequest(init)));
    });
    const { requests } = await mountChapterWorkspace(server.serve);
    await screen.findByRole("button", { name: "生成章节" });
    vi.useFakeTimers();
    fireEvent.click(generate());
    server.set(streaming);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_010);
    });
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    const resume = screen.getByRole("button", { name: "查看处理结果" });
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
    replay = true;
    server.set(paused);
    fireEvent.click(resume);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const posts = requests.filter((r) => r.init.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.init.body).toBe(posts[0]?.init.body);
    for (const name of ["idempotency-key", "x-trace-id"])
      expect(new Headers(posts[1]?.init.headers).get(name)).toBe(
        new Headers(posts[0]?.init.headers).get(name)
      );
    expect(screen.getByText("正式章节内容")).toBeVisible();
  });

  it("已有成功终态但正文暂不可读时，继续对账只读当前版本", async () => {
    let available = false;
    const server = respond(writerChapter(), (init) => {
      server.set(writerReviewed());
      return writerStream(...writerSuccess(fromRequest(init)));
    });
    const { requests } = await mountChapterWorkspace((path, init) =>
      !available && path.endsWith("include_content=true")
        ? writerFailure("gitea.unavailable", 503)
        : server.serve(path, init)
    );
    const start = await screen.findByRole("button", { name: "生成章节" });
    vi.useFakeTimers();
    fireEvent.click(start);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_010);
    });
    expect(screen.getByText(/查看结果不会再次生成正文/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    expect(requests.filter((r) => r.path.endsWith("include_content=true"))).toHaveLength(23);
    const bodyTraces = requests
      .filter((r) => r.path.endsWith("=true"))
      .map((r) => new Headers(r.init.headers).get("X-Trace-Id"));
    expect(new Set(bodyTraces)).toEqual(
      new Set([new Headers(requests.find((r) => r.init.method === "POST")?.init.headers).get("X-Trace-Id")])
    );
    available = true;
    fireEvent.click(screen.getByRole("button", { name: "查看处理结果" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(screen.getByText("正式章节内容")).toBeVisible();
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
  });

  it("不接受刚刚失效的旧规则，组件不接触协议、键或缓存写口", async () => {
    const server = respond(writerChapter(), () => writerFailure("chapter.streaming_locked", 423));
    const { client, requests } = await mountChapterWorkspace(server.serve);
    const button = await screen.findByRole("button", { name: "生成章节" });
    await act(async () => {
      const invalidated = client.invalidateQueries({
        queryKey: qk.rulesRoot(PROJECT),
        refetchType: "none"
      });
      fireEvent.click(button);
      await invalidated;
    });
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    const source = readFileSync("apps/web/src/features/writer/writer-panel.tsx", "utf8");
    expect(source).not.toMatch(
      /stream-reducer|parseSse|openSse|WriterSseChunk|QueryClient|idempotency|localStorage|indexedDB|diagnosticThinkingChunks/
    );
  });
  it.each([true, false, null] as const)(
    "思考标志 %s 只影响阶段，缺口可见，原文不出现在 DOM、日志与持久化",
    async (redacted) => {
      const stream = pendingStream();
      const marker = "MODEL_PRIVATE_SENTINEL_244";
      const logs = (["info", "log", "warn", "error", "debug"] as const).map((key) =>
        vi.spyOn(console, key).mockImplementation(() => undefined)
      );
      const server = respond(writerChapter(), (init) => {
        const thought = writerLive(fromRequest(init), "success")[1];
        stream.source.enqueue(writerBytes({ ...thought, payload: { text: marker, redacted } }));
        return stream.response;
      });
      const { client, rendered } = await mountChapterWorkspace(server.serve);
      fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
      if (redacted === null) {
        expect(await screen.findByRole("alert")).toHaveTextContent("无法确认生成结果");
        expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
      } else {
        expect(await screen.findByText("思考中")).toBeVisible();
        expect(screen.getByText(/预览漏掉了部分文字/u)).toBeVisible();
      }
      expect(document.documentElement.outerHTML).not.toContain(marker);
      expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(marker);
      expect(
        JSON.stringify([
          localStorage,
          sessionStorage,
          client
            .getQueryCache()
            .getAll()
            .map((q) => q.state.data)
        ])
      ).not.toContain(marker);
      rendered.unmount();
      await waitFor(() => {
        expect(stream.stream.locked).toBe(false);
      });
    }
  );

  it("请求未握手不显示停止，收到章节锁定后需先重读章节", async () => {
    let release: () => void = () => {
      throw new Error("尚未出站");
    };
    const pending = new Promise<Response>((resolve) => {
      release = () => {
        resolve(writerFailure("chapter.streaming_locked", 423));
      };
    });
    let current = writerChapter();
    const { requests } = await mountChapterWorkspace((path, init) =>
      init.method === "POST" ? pending : rulesRequest(path) ? planReply(writerRule()) : writerJson(current)
    );
    fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
    await screen.findByText(/正在准备写作/u);
    expect(screen.queryByRole("button", { name: "关闭预览" })).toBeNull();
    current = streaming;
    release();
    await screen.findByText(/章节正在生成中/u);
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新章节" }));
    await screen.findByText(/正文正在生成/u);
    expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
  });
});
