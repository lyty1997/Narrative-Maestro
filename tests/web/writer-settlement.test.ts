/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer 终态身份、正文归属和权威版本推进时的结算行为。
 */

import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { readFreshChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { observeAutoReview } from "../../apps/web/src/features/auto-review/polling.ts";
import { WriterAttemptController, type WriterTerminal } from "../../apps/web/src/features/writer/attempt.ts";
import { settleWriter } from "../../apps/web/src/features/writer/settlement.ts";
import {
  CHAPTER,
  PROJECT,
  SHA,
  OTHER,
  writerChapter,
  writerOperation,
  writerReviewed,
  writerReviewing
} from "../helpers/writer-fixture.ts";
import {
  writerFetch,
  writerJson,
  writerFailure,
  writerStream,
  writerSuccess,
  writerLive,
  USAGE
} from "../helpers/writer-stream.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const detail = qk.chapter(CHAPTER, true);
const metadata = qk.chapter(CHAPTER, false);
const controller = () => new AbortController();

function stub(serve: Parameters<typeof writerFetch>[0]) {
  const { fetcher, requests } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  return requests;
}
async function terminal(
  mode: "replay" | "success" | "failed" | "safety" | "cancelled" = "replay"
): Promise<WriterTerminal> {
  const op = writerOperation();
  stub(() => writerStream(...(mode === "replay" ? writerSuccess(op) : writerLive(op, mode))));
  const result = await new WriterAttemptController().run(op, () => undefined);
  if (result.kind !== "terminal") throw new Error("流未交付终态");
  return result;
}
function observeMode(mode: boolean): () => void {
  const queryKey = qk.chapter(CHAPTER, mode);
  const entry = client.getQueryCache().find({ queryKey, exact: true });
  if (!entry) throw new Error("需要先建立读取证明");
  const observer = new QueryObserver(client, { ...entry.options, queryKey, staleTime: Infinity });
  return observer.subscribe(() => undefined);
}

let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  vi.useFakeTimers();
  client = createAppQueryClient("server");
});
afterEach(async () => {
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("#243 Writer 结算", () => {
  it.each([
    [true, true],
    [false, true],
    [false, false],
    [true, false]
  ])("已有 revision 8（正文模式 %s），迟到的 revision 7 不得提交到 %s", async (mode, lateMode) => {
    const current = writerChapter({
      status: "APPROVED",
      revision: 8,
      git_ref: SHA,
      ...(mode ? { content_markdown: "已确认的新正文" } : {})
    });
    const older = writerChapter({
      status: "REVISING",
      revision: 7,
      git_ref: "b".repeat(40),
      ...(lateMode ? { content_markdown: "过期响应" } : {})
    });
    const responses = [current, older];
    stub(() => writerJson(responses.shift()));
    const { signal } = controller();
    await readFreshChapterDetail(client, route, mode, signal);
    await expect(readFreshChapterDetail(client, route, lateMode, signal)).rejects.toThrow("版本");
    expect(client.getQueryData(qk.chapter(CHAPTER, lateMode))).toEqual(
      mode === lateMode ? current : undefined
    );
    expect(client.getQueryData(qk.chapter(CHAPTER, mode))).toEqual(current);
  });
  it.each(["replay", "success"] as const)(
    "%s 失效两种详情、列表和版本，只有权威 GET 可以提交正文",
    async (mode) => {
      const result = await terminal(mode);
      const list = qk.chapters(PROJECT),
        versions = qk.chapterVersions(CHAPTER);
      const sha = qk.chapterVersionContent(CHAPTER, SHA);
      const draft = qk.chapterDraft(CHAPTER);
      const unrelated = qk.chapter(OTHER, false);
      for (const key of [metadata, detail, list, versions, sha, draft, unrelated])
        client.setQueryData(key, { unchanged: true });
      const current = writerReviewing({ content_markdown: "权威版本" });
      const invalidated = vi.spyOn(client, "invalidateQueries");
      const writes = vi.spyOn(client, "setQueryData");
      const requests = stub(() => writerJson(current));
      const settlement = await settleWriter(client, result, controller().signal);
      expect(settlement).toEqual({ kind: "durable", chapter: current });
      expect(requests.map((r) => [r.path, r.init.method])).toEqual([
        [`/api/v1/chapters/${CHAPTER}?include_content=true`, "GET"]
      ]);
      expect(new Headers(requests[0]?.init.headers).get("x-trace-id")).toBe(
        result.operation.identity.traceId
      );
      expect(invalidated).toHaveBeenCalledWith({ queryKey: qk.chapterRoot(CHAPTER) });
      for (const key of [metadata, list, versions])
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      for (const key of [sha, draft, unrelated]) {
        expect(client.getQueryState(key)?.isInvalidated).toBe(false);
        expect(client.getQueryData(key)).toEqual({ unchanged: true });
      }
      expect(writes).not.toHaveBeenCalled();
      expect(client.getQueryData(detail)).toEqual(current);
      expect(JSON.stringify(settlement)).not.toMatch(/临时预览|仅用于阶段判断/);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(["failed", "cancelled", "safety"] as const)(
    "%s 正文未完成时只重读元数据，保留旧版本和草稿",
    async (mode) => {
      const result = await terminal(mode);
      const list = qk.chapters(PROJECT);
      const draft = qk.chapterDraft(CHAPTER);
      const versions = qk.chapterVersions(CHAPTER);
      const base = writerChapter({
        revision: 1,
        status: "REVISING",
        git_ref: SHA,
        content_markdown: "旧正文"
      });
      client.setQueryData(detail, base);
      for (const key of [draft, list, versions]) client.setQueryData(key, { marker: true });
      const meta = writerChapter({ revision: 4, status: "DRAFTING", draft_substate: "paused", git_ref: SHA });
      const writes = vi.spyOn(client, "setQueryData");
      const requests = stub(() => writerJson(meta));
      const settlement = await settleWriter(client, result, controller().signal);
      expect(settlement).toEqual({
        kind: "failed",
        chapter: meta,
        status: mode === "cancelled" ? "cancelled" : "failed",
        errorCode:
          mode === "safety"
            ? "content_safety.generated_blocked"
            : mode === "cancelled"
              ? null
              : "llm.provider_timeout"
      });
      expect(requests.map((r) => [r.path, r.init.method])).toEqual([
        [`/api/v1/chapters/${CHAPTER}?include_content=false`, "GET"]
      ]);
      expect(new Headers(requests[0]?.init.headers).get("x-trace-id")).toBe(
        result.operation.identity.traceId
      );
      expect(client.getQueryData(metadata)).toEqual(meta);
      expect(client.getQueryData(detail)).toBe(base);
      expect(client.getQueryState(list)?.isInvalidated).toBe(true);
      for (const key of [detail, draft, versions])
        expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      expect(client.getQueryData(draft)).toEqual({ marker: true });
      expect(writes).not.toHaveBeenCalled();
      expect(JSON.stringify(settlement)).not.toMatch(/临时预览|仅用于阶段判断|风险词/);
    }
  );

  it.each([
    writerReviewing(),
    writerReviewed(),
    writerReviewed({ revision: 7, git_ref: "b".repeat(40) }),
    writerReviewed({ status: "APPROVED", revision: 7 }),
    writerReviewed({ status: "BLOCKED", revision: 7 }),
    writerReviewed({ status: "REVISING", revision: 8, git_ref: "b".repeat(40) }),
    writerReviewing({
      revision: 9,
      git_ref: "c".repeat(40),
      auto_review: { source: "author_publish", status: "queued", request_id: OTHER }
    })
  ])("只展示权威 $revision / $status，不补发审核", async (chapter) => {
    const result = await terminal();
    const current = { ...chapter, content_markdown: "并发后的权威正文" };
    const requests = stub(() => writerJson(current));
    await expect(settleWriter(client, result, controller().signal)).resolves.toEqual({
      kind: "durable",
      chapter: current
    });
    expect(requests.map((r) => r.init.method)).toEqual(["GET"]);
    expect(client.getQueryData(detail)).toEqual(current);
  });

  it.each(["git", "missing", "legacy", "source", "same_status", "no_report", "wrong_report"] as const)(
    "拒绝当前矛盾 %s，禁止自动补审核",
    async (reason) => {
      const result = await terminal();
      const chapter =
        reason === "no_report" || reason === "wrong_report" ? writerReviewed() : writerReviewing();
      const current = { ...chapter, content_markdown: "当前正文" };
      switch (reason) {
        case "git":
        case "wrong_report":
          current.git_ref = "f".repeat(40);
          break;
        case "missing":
          delete current.auto_review;
          break;
        case "no_report":
          delete current.latest_review;
          break;
        case "legacy":
          current.auto_review = { status: "legacy_unresolved" };
          break;
        case "source":
          current.auto_review = { status: "queued", source: "chapter_revert", request_id: OTHER };
          break;
        case "same_status":
          current.status = "REVISING";
          delete current.auto_review;
          break;
      }
      const requests = stub(() => writerJson(current));
      await expect(settleWriter(client, result, controller().signal)).rejects.toThrow();
      expect(requests.map((r) => r.init.method)).toEqual(["GET"]);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it.each([
    "chapter",
    "task",
    "trace",
    "missing_revision",
    "revision",
    "missing_git",
    "git",
    "event",
    "usage",
    "duplicate",
    "effect",
    "operation"
  ] as const)("终态 %s 损坏时零网络、零失效", async (reason) => {
    const result = await terminal();
    const done = result.state.terminal;
    if (done?.payload.completion_status !== "succeeded") throw new Error("缺少成功终态");
    switch (reason) {
      case "chapter":
        done.payload.chapter_id = OTHER;
        break;
      case "task":
        done.task_id = OTHER;
        break;
      case "trace":
        done.trace_id = OTHER;
        break;
      case "missing_revision":
        delete done.payload.chapter_revision;
        break;
      case "revision":
        done.payload.chapter_revision = result.operation.body.chapter_revision;
        break;
      case "missing_git":
        delete done.payload.git_ref;
        break;
      case "git":
        done.payload.git_ref = "invalid";
        break;
      case "event":
        delete done.payload.event_id;
        break;
      case "usage":
        done.payload.usage_event_ids = [];
        break;
      case "duplicate":
        done.payload.usage_event_ids = [USAGE, USAGE];
        break;
      case "effect":
      case "operation":
        break;
    }
    const corrupted =
      reason === "operation"
        ? { ...result, operation: writerOperation() }
        : reason === "effect"
          ? { ...result, effects: [] }
          : result;
    const requests = stub(() => writerJson(writerReviewing({ content_markdown: "本不应读取" })));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await expect(settleWriter(client, corrupted, controller().signal)).rejects.toMatchObject({
      name: "WriterSettlementError"
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it.each([writerReviewing(), writerReviewed()])(
    "#249 审核交接早于 Writer 正文 $status 返回，结算只重读正文",
    async (earlier) => {
      const done = await terminal();
      const { signal } = controller();
      stub(() => writerJson(writerChapter()));
      await readFreshChapterDetail(client, route, false, signal);
      const stop = observeMode(false);
      let resolve!: (reply: Response) => void;
      const slow = new Promise<Response>((done) => {
        resolve = done;
      });
      let first = true;
      let reviewed = false;
      const current = writerReviewed({ content_markdown: "已审核正文" });
      const requests = stub((path) => {
        if (path.endsWith("false")) return writerJson(reviewed ? writerReviewed() : writerReviewing());
        if (first) {
          first = false;
          return slow;
        }
        return writerJson(current);
      });
      const result = settleWriter(client, done, signal).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(first).toBe(false);
      reviewed = true;
      const observation = observeAutoReview(
        client,
        route,
        OTHER,
        () => undefined,
        Object.assign(new EventTarget(), { hidden: false })
      );
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(client.getQueryData(metadata)).toEqual(writerReviewed());
        resolve(writerJson({ ...earlier, content_markdown: "失效前读取" }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(await result).toEqual({ kind: "durable", chapter: current });
        expect(requests.map((r) => r.path.split("=")[1])).toEqual(["false", "true", "false", "true"]);
        expect(requests.every((r) => r.init.method === "GET")).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        observation.dispose();
        stop();
      }
    }
  );

  it("元数据追上版本期间正文被接管又取消，不能以回滚值结束结算", async () => {
    const input = await terminal();
    const { signal } = controller();
    stub(() => writerJson(writerChapter()));
    await readFreshChapterDetail(client, route, false, signal);
    const stop = observeMode(false);
    const metadataRead = delayedRead<Response>();
    const cancelled = delayedRead<Response>();
    const final = writerReviewed({ content_markdown: "重读后确认" });
    let first = true;
    let bodies = 0;
    const requests = stub((path) => {
      if (path.endsWith("false")) {
        if (!first) return metadataRead.promise;
        first = false;
        return writerJson(writerReviewing());
      }
      bodies++;
      if (bodies === 1) return writerJson(writerReviewed({ content_markdown: "回滚前" }));
      return bodies === 2 ? cancelled.promise : writerJson(final);
    });
    try {
      const result = settleWriter(client, input, signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.map((r) => r.path.split("=")[1])).toEqual(["false", "true", "false"]);
      const replacement = controller();
      const abort = expect(
        readFreshChapterDetail(client, route, true, replacement.signal)
      ).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(0);
      replacement.abort();
      await abort;
      cancelled.resolve(writerJson(writerReviewed({ content_markdown: "忽略取消的响应" })));
      metadataRead.resolve(writerJson(writerReviewed()));
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toEqual({ kind: "durable", chapter: final });
      expect(bodies).toBe(3);
      expect(client.getQueryData(detail)).toEqual(final);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
    }
  });

  it("低版本按原窗口重读，最后一次 GET 才是正式结果", async () => {
    const result = await terminal();
    const older = writerChapter({
      status: "REVISING",
      revision: 3,
      git_ref: "c".repeat(40),
      content_markdown: "旧版"
    });
    const newer = writerReviewed({ content_markdown: "快速完成审核" });
    const replies = [older, older, newer];
    const requests = stub(() => writerJson(replies.shift()));
    const pending = settleWriter(client, result, controller().signal);
    await vi.advanceTimersByTimeAsync(2999);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ kind: "durable", chapter: newer });
    expect(requests).toHaveLength(3);
    expect(client.getQueryData(detail)).toEqual(newer);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("持续低版本到 300 秒即报告矛盾", async () => {
    const result = await terminal();
    const requests = stub(() =>
      writerJson(writerChapter({ status: "REVISING", revision: 4, git_ref: SHA, content_markdown: "旧版" }))
    );
    const pending = expect(settleWriter(client, result, controller().signal)).rejects.toMatchObject({
      reason: "revision"
    });
    await vi.advanceTimersByTimeAsync(300000);
    await pending;
    expect(requests).toHaveLength(23);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("明确成功但暂时读不到，重复确认只会读取正文，绝不生成", async () => {
    const result = await terminal();
    let available = false;
    const requests = stub(() =>
      available
        ? writerJson(writerReviewed({ content_markdown: "正式" }))
        : writerFailure("gitea.unavailable", 503)
    );
    const pending = settleWriter(client, result, controller().signal);
    await vi.advanceTimersByTimeAsync(300000);
    await expect(pending).resolves.toMatchObject({
      kind: "outcome_unknown",
      cause: { errorCode: "gitea.unavailable" }
    });
    available = true;
    await expect(settleWriter(client, result, controller().signal)).resolves.toMatchObject({
      kind: "durable"
    });
    expect(requests).toHaveLength(24);
    expect(requests.every(({ init }) => init.method === "GET")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("旧操作取消后，即使 transport 忽略信号且旧结果晚到也不能回写", async () => {
    const result = await terminal();
    const old = controller();
    const current = writerReviewed({ status: "APPROVED", revision: 8, content_markdown: "新操作的结果" });
    let release: (response: Response) => void = () => {
      throw new Error("未排队");
    };
    const waiting = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const requests = stub(() => (old.signal.aborted ? writerJson(current) : waiting));
    const settled = expect(settleWriter(client, result, old.signal)).rejects.toMatchObject({
      name: "AbortError"
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    old.abort();
    await settled;
    await readFreshChapterDetail(client, route, true, controller().signal);
    release(writerJson(writerReviewing({ content_markdown: "迟到的旧操作" })));
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getQueryData(detail)).toEqual(current);
    expect(requests[0]?.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["behind", "metadata_first", "metadata_only", "wrong_git", "matching"] as const)(
    "两种模式都已挂载，元数据 %s 时仍核对正文与状态",
    async (mode) => {
      const input = await terminal();
      const { signal } = controller();
      const base = writerChapter({ revision: 2, status: "REVISING", git_ref: "b".repeat(40) });
      stub((path) => writerJson(path.endsWith("false") ? base : { ...base, content_markdown: "已有正文" }));
      for (const content of mode === "metadata_first" ? [false, true] : [true, false])
        await readFreshChapterDetail(client, route, content, signal);
      const stop = mode === "metadata_only" ? [observeMode(false)] : [observeMode(false), observeMode(true)];
      let reads = 0;
      const requests = stub((path) => {
        if (path.endsWith("true")) return writerJson(writerReviewing({ content_markdown: "本次权威正文" }));
        reads++;
        if (mode !== "wrong_git" && mode !== "matching" && reads === 1) return writerJson(base);
        return writerJson(writerReviewing(mode === "wrong_git" ? { git_ref: "b".repeat(40) } : {}));
      });
      try {
        const pending = Promise.allSettled([settleWriter(client, input, signal)]);
        await vi.advanceTimersByTimeAsync(1000);
        const [outcome] = await pending;
        if (mode === "wrong_git") {
          expect(outcome).toMatchObject({ status: "rejected", reason: { reason: "git" } });
        } else {
          expect(outcome).toMatchObject({
            status: "fulfilled",
            value: { kind: "durable", chapter: { revision: 5 } }
          });
          expect(client.getQueryData(metadata)).toEqual(writerReviewing());
          for (const { init } of requests)
            expect(new Headers(init.headers).get("x-trace-id")).toBe(input.operation.identity.traceId);
          if (mode === "matching") expect(requests).toHaveLength(2);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        for (const release of stop) release();
      }
    }
  );
  it("失败结算的列表刷新出错，元数据仍须完成，不能用其中一个成功掩盖另一个失败", async () => {
    const input = await terminal("failed");
    const meta = writerChapter({ status: "DRAFTING", draft_substate: "paused", revision: 4 });
    const requests = stub(() => writerJson(meta));
    const error = new Error("当前项目列表失效失败");
    vi.spyOn(client, "invalidateQueries").mockRejectedValueOnce(error);
    await expect(settleWriter(client, input, controller().signal)).rejects.toBe(error);
    expect(requests.map((r) => r.init.method)).toEqual(["GET"]);
    expect(client.getQueryData(metadata)).toEqual(meta);
    expect(client.getQueryData(detail)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
