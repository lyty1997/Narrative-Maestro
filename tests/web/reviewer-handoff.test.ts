// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：借助明确的读写次序交错验证 Writer、自动审核与人工决定的工作台交接。
 */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import type { ChapterResource } from "@narrative-maestro/shared";
import * as keys from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { currentReviewPair } from "../../apps/web/src/features/reviewer/decision-authority.ts";
import { readCurrentChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { installChapterLocks, delayedRead } from "../helpers/browser-chapter-locks.ts";
import { mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import { userSession } from "../helpers/local-drafts.ts";
import {
  CHAPTER,
  OTHER,
  EVENT,
  PROJECT,
  SHA,
  TASK,
  writerChapter,
  writerReviewed,
  writerReviewing,
  writerRule,
  writerOperation
} from "../helpers/writer-fixture.ts";
import {
  planReply,
  writerFailure,
  writerJson,
  writerStream,
  writerSuccess
} from "../helpers/writer-stream.ts";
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
const prepare = "准备审核决定";
const legacy = writerReviewed().latest_review;
if (!legacy) throw new Error("需要审核报告");
const report = legacy;
const auto = () => screen.getByRole("region", { name: "自动审核" });
const reviewed = writerReviewed();
const reviewing = writerReviewing();
const advance = async (ms = 20) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
function success(init: RequestInit): Response {
  const operation = writerOperation();
  const traceId = new Headers(init.headers).get("x-trace-id");
  if (!traceId) throw Error("缺少 trace");
  return writerStream(...writerSuccess({ ...operation, identity: { ...operation.identity, traceId } }));
}
describe("#247 Writer、自动审核与正式正文交接", () => {
  it.each(["old-first", "new-first", "handoff-slow", "next-request"] as const)(
    "挂载工作台交错 %s，最后一份正文与报告同代，零浏览器审核",
    async (mode) => {
      const stale = delayedRead<Response>(),
        current = delayedRead<Response>(),
        poll = delayedRead<Response>();
      const received: AbortSignal[] = [];
      let done = false,
        progress = 0;
      const { client, requests, rendered } = await mountChapterWorkspace(
        (path, init) => {
          if (path.endsWith("/plan")) return planReply(writerRule());
          if (path === api + "/generate") {
            done = true;
            return success(init);
          }
          if (!done) return writerJson(writerChapter());
          if (path === metadata) {
            progress++;
            if (progress === 1) return writerJson(reviewing);
            if (progress === 2) return poll.promise;
            return writerJson(reviewed);
          }
          if (path !== body || !init.signal) throw Error("未知请求");
          received.push(init.signal);
          if (received.length === 1) return stale.promise;
          if (received.length > 2)
            return writerJson({ ...reviewed, content_markdown: "不应发起的第三次读取" });
          return current.promise;
        },
        false,
        "OUTLINE"
      );
      const generate = await screen.findByRole("button", { name: "生成章节" });
      const listener = vi.spyOn(document, "addEventListener"),
        stop = vi.spyOn(document, "removeEventListener");
      vi.useFakeTimers();
      try {
        fireEvent.click(generate);
        await advance();
        await advance();
        expect(progress).toBe(2);
        expect(received).toHaveLength(1);
        const old = writerJson({ ...reviewing, content_markdown: "先前的快照" });
        if (mode === "old-first") {
          stale.resolve(old);
          await advance();
        }
        poll.resolve(
          writerJson(
            mode === "next-request"
              ? writerReviewing({
                  auto_review: { request_id: TASK, source: "author_publish", status: "queued" }
                })
              : reviewed
          )
        );
        await advance();
        await advance();
        expect(progress).toBe(mode === "next-request" ? 3 : 2);
        expect(screen.getByText("待作者审核")).toBeVisible();
        expect(received).toHaveLength(2);
        expect(received[0]?.aborted).toBe(mode !== "old-first");
        expect(currentReviewPair(client, route)).toBeNull();
        expect(screen.queryByText(prepare)).toBeNull();
        expect(auto()).toBeEmptyDOMElement();
        expect(screen.getAllByText("旧报告没有记录当时审核的版本。")).toHaveLength(1);
        if (mode === "handoff-slow") {
          stale.resolve(old);
          await advance(1500);
          expect(received[1]?.aborted).toBe(false);
        }
        current.resolve(writerJson({ ...reviewed, content_markdown: "已核对的正文" }));
        await advance();
        stale.resolve(old);
        await advance(301000);
        expect(readCurrentChapterDetail(client, route, true, "command")?.content_markdown).toBe(
          "已核对的正文"
        );
        expect(currentReviewPair(client, route)?.target).toMatchObject({
          revision: 6,
          gitRef: SHA,
          reportId: EVENT
        });
        expect(screen.getAllByText(prepare)).toHaveLength(1);
        expect(screen.queryByText(/先前的快照|未预期错误|继续对账|审核失败/u)).toBeNull();
        expect(screen.getAllByRole("region", { name: "当前已保存正文" })).toHaveLength(1);
        expect(screen.getByText("本次生成已保存。")).toBeVisible();
        expect(requests.filter((r) => r.init.method === "POST").map((r) => r.path)).toEqual([
          api + "/generate"
        ]);
        expect(requests.filter((r) => r.path === body)).toHaveLength(2);
        expect(requests.filter((r) => r.path === metadata)).toHaveLength(mode === "next-request" ? 4 : 3);
        const tracked = listener.mock.calls.filter(([name]) => name === "visibilitychange");
        expect(tracked.length).toBeGreaterThan(0);
        for (const [, fn] of tracked)
          expect(
            stop.mock.calls.some(([name, callback]) => name === "visibilitychange" && callback === fn)
          ).toBe(true);
        rendered.unmount();
        await advance(310000);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        stale.resolve(writerJson({ ...reviewing, content_markdown: "旧正文" }));
        current.resolve(writerJson({ ...reviewed, content_markdown: "新正文" }));
        poll.resolve(writerJson(reviewed));
        await advance();
      }
    }
  );
});

describe("#247 直接进入与失效", () => {
  it("OUTLINE 直接进入按顺序放行元数据与正文，legacy 同 SHA 仍可显式选择", async () => {
    const locks = installChapterLocks();
    const key = vi.spyOn(keys, "createIdempotencyKey");
    const first = delayedRead<Response>(),
      second = delayedRead<Response>();
    let allow = false;
    const { requests, client } = await mountChapterWorkspace(
      (path) => {
        if (!allow) return path === metadata ? first.promise : second.promise;
        return writerJson(path === metadata ? reviewed : { ...reviewed, content_markdown: "正式版" });
      },
      false,
      "OUTLINE"
    );
    try {
      expect(screen.getByText("正在加载章节")).toBeVisible();
      await waitFor(() => {
        expect(requests.length).toBe(1);
      });
      expect(screen.queryByText(prepare)).toBeNull();
      first.resolve(writerJson(reviewed));
      await screen.findByText("旧报告没有记录当时审核的版本。");
      expect(requests.map((r) => r.path)).toEqual([metadata, body]);
      expect(currentReviewPair(client, route)).toBeNull();
      expect(screen.queryByText(prepare)).toBeNull();
      expect(screen.queryByText("确认通过")).toBeNull();
      second.resolve(writerJson({ ...reviewed, content_markdown: "正式版" }));
      await screen.findByText(prepare);
      expect(locks.claims).toEqual([]);
      allow = true;
      fireEvent.click(screen.getByText(prepare));
      const actions = within(await screen.findByRole("group", { name: "选择本次决定" }));
      expect(
        actions.getAllByRole("button").map((b) => [b.textContent, b.getAttribute("aria-pressed")])
      ).toEqual([
        ["确认通过", "false"],
        ["修改章节", "false"],
        ["暂停自动生成", "false"]
      ]);
      expect(requests.map((r) => r.path)).toEqual([metadata, body, metadata, body]);
      expect(currentReviewPair(client, route)?.target.revision).toBe(6);
      expect(key).not.toHaveBeenCalled();
    } finally {
      first.resolve(writerJson(reviewed));
      second.resolve(writerJson(reviewed));
    }
  });
  it.each(["不存在", "跨章", "部分依据", "缺正文", "不同报告", "旧SHA", "未授权"] as const)(
    "无有效依据 %s，不展示历史决定或原始错误",
    async (mode) => {
      const chapter: ChapterResource = { ...reviewed };
      if (mode === "不存在") delete chapter.latest_review;
      const { requests, client } = await mountChapterWorkspace((path) => {
        if (mode === "跨章")
          return writerJson({ ...reviewed, latest_review: { ...report, chapter_id: OTHER } });
        if (mode === "部分依据")
          return writerJson({ ...reviewed, latest_review: { ...report, reviewed_rule_id: OTHER } });
        if (path === metadata || mode === "缺正文") return writerJson(chapter);
        if (mode === "未授权") return writerFailure("auth.session_expired", 401);
        return writerJson({
          ...chapter,
          content_markdown: "正文",
          ...(mode === "不同报告"
            ? { latest_review: { ...report, id: TASK } }
            : mode === "旧SHA"
              ? { git_ref: "c".repeat(40) }
              : {})
        });
      });
      await waitFor(() => {
        expect(screen.queryByText(/正在加载章节|正在加载正式正文/u)).toBeNull();
      });
      if (mode === "不存在") {
        expect(await screen.findByText("还没有本章的审核报告。")).toBeVisible();
        expect(screen.getByText("刷新正文和报告")).toBeVisible();
      } else {
        await screen.findByRole("alert");
        if (mode === "未授权") expect(screen.getByText(/登录状态已失效/u)).toBeVisible();
      }
      expect(screen.queryByText(prepare)).toBeNull();
      expect(document.body.textContent).not.toMatch(
        /对应旧版本|确认通过|修改章节|阻塞并修复上游|auth.session_expired|private/u
      );
      expect(requests.every((r) => r.init.method === "GET")).toBe(true);
      expect(currentReviewPair(client, route)).toBeNull();
    }
  );
  it.each(["metadata", "content", "failed"] as const)(
    "重读或外部作废 %s 使原回调失效，迟到结果不恢复选择",
    async (mode) => {
      const locks = installChapterLocks();
      const key = vi.spyOn(keys, "createIdempotencyKey");
      let later = false;
      const slow = delayedRead<Response>();
      const { requests, client } = await mountChapterWorkspace((path) =>
        later
          ? slow.promise
          : writerJson(path === metadata ? reviewed : { ...reviewed, content_markdown: "正式版" })
      );
      fireEvent.click(await screen.findByText(prepare));
      fireEvent.click(await screen.findByText("确认通过"));
      const stale = screen.getByText("提交决定 · 确认通过");
      later = true;
      const queryKey = qk.chapter(CHAPTER, mode !== "metadata");
      let fetching: Promise<void> | undefined;
      try {
        act(() => {
          fetching = client.refetchQueries({ queryKey, exact: true });
        });
        await waitFor(() => {
          expect(locks.held.size).toBe(0);
        });
        expect(screen.queryByText("确认通过")).toBeNull();
        fireEvent.click(stale);
        if (mode !== "failed")
          await act(async () => {
            await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
          });
        slow.resolve(
          mode === "failed"
            ? writerFailure("gitea.unavailable", 503)
            : writerJson(mode === "metadata" ? reviewed : { ...reviewed, content_markdown: "迟到结果" })
        );
        await act(async () => {
          await fetching;
        });
        expect(screen.queryByText(prepare)).toBeNull();
        expect(screen.queryByText("迟到结果")).toBeNull();
        expect(currentReviewPair(client, route)).toBeNull();
        expect(key).not.toHaveBeenCalled();
        expect(requests.every((r) => r.init.method === "GET")).toBe(true);
      } finally {
        slow.resolve(writerJson(reviewed));
        await fetching;
      }
    }
  );
});
