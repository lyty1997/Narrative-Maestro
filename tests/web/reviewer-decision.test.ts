/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿真实查询与请求管线验证审核决定的授权、同键恢复、权威收敛和清理。
 */

import {
  ERROR_HTTP_STATUS,
  type ErrorCode,
  type ChapterResource,
  type ReviewDecision
} from "@narrative-maestro/shared";
import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import * as keys from "../../apps/web/src/api/idempotency.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { readFreshChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import type { ChapterWriteLease } from "../../apps/web/src/features/chapters/write-access.ts";
import {
  ReviewDecisionController,
  decisionActions,
  type DecisionState,
  type DecisionChoice
} from "../../apps/web/src/features/reviewer/decision.ts";
import {
  currentReviewPair,
  type ReviewDraft,
  type ReviewPair
} from "../../apps/web/src/features/reviewer/decision-authority.ts";
import { CHAPTER, EVENT, OTHER, PROJECT, TASK, writerReviewed } from "../helpers/writer-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const chapter = `/api/v1/chapters/${CHAPTER}`;
const metadata = qk.chapter(CHAPTER, false);
const content = qk.chapter(CHAPTER, true);
const list = qk.chapters(PROJECT);
const draft = qk.chapterDraft(CHAPTER);
const decisions = ["APPROVED", "REVISING", "BLOCKED"] as const;
const secondSha = "b".repeat(40);
const reviewer = writerReviewed().latest_review;
if (!reviewer) throw new Error("测试需要一份审核报告");
const report = reviewer;
const newer = writerReviewed({
  revision: 8,
  git_ref: secondSha,
  latest_review: { ...report, id: TASK, reviewed_git_ref: secondSha }
});
const unavailable = () => writerFailure("system.dependency_unavailable", 503);

function failure(error_code: ErrorCode): Response {
  const status = ERROR_HTTP_STATUS[error_code];
  if (error_code !== "chapter.revision_conflict") return writerFailure(error_code, status);
  return Response.json(
    { error_code, params: {}, current: { revision: 8 }, request_id: OTHER, trace_id: TASK },
    { status }
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("server"));
  const { client } = owner.getSnapshot();
  const states: DecisionState[] = [];
  const release = vi.fn();
  const lock = new AbortController();
  const lease: ChapterWriteLease = { ...route, signal: lock.signal, release, isCurrent: () => true };
  const acquire = vi.fn((): Promise<ChapterWriteLease | null> => Promise.resolve(lease));
  const readDraft = vi.fn((): Promise<ReviewDraft> =>
    Promise.resolve({
      kind: "protected",
      markdown: null,
      isCurrent: () => true
    })
  );
  const controller = new ReviewDecisionController(client, route, { acquire, readDraft }, (state) => {
    states.push(state);
  });
  const key = vi.spyOn(keys, "createIdempotencyKey");
  const server = { current: writerReviewed(), text: "正式版 A" };
  const respond = vi.fn((): Response | Promise<Response> => writerJson(server.current));
  const full = vi.fn((): Response | Promise<Response> =>
    writerJson({ ...server.current, content_markdown: server.text })
  );
  const info = vi.fn((): Response | Promise<Response> => writerJson(server.current));
  const token = vi.fn((): Response | Promise<Response> => writerJson({ csrf_token: "token" }));
  const requests: string[] = [];
  const posts: { body: BodyInit | null | undefined; key: string | null; trace: string | null }[] = [];
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    if (path === "/api/auth/csrf") return token();
    requests.push(`${init.method} ${path}`);
    if (path === chapter + "?include_content=false") return info();
    if (path === chapter + "?include_content=true") return full();
    if (path !== chapter + "/review-decisions" || init.method !== "POST") throw new Error("意外请求");
    const headers = new Headers(init.headers);
    posts.push({ body: init.body, key: headers.get("idempotency-key"), trace: headers.get("x-trace-id") });
    return respond();
  });
  const read = async (mode: boolean) =>
    readFreshChapterDetail(client, route, mode, new AbortController().signal, "once");
  const pair = (): ReviewPair => {
    const result = currentReviewPair(client, route);
    if (!result) throw new Error("未找到匹配的正文和报告");
    return result;
  };
  async function load(): Promise<ReviewPair> {
    await read(false);
    await read(true);
    return pair();
  }
  function state<K extends "ready" | "refresh_failed" | "outcome_unknown" | "succeeded">(
    kind: K
  ): Extract<DecisionState, { kind: K }> {
    const actual = controller.state;
    expect(actual).toMatchObject({ kind });
    return actual as Extract<DecisionState, { kind: K }>;
  }
  async function choose(decision: ReviewDecision = "APPROVED"): Promise<DecisionChoice> {
    await controller.prepare(await load());
    controller.select(state("ready"), decision);
    return state("ready");
  }
  function succeed(decision: ReviewDecision): ChapterResource {
    server.current = { ...server.current, revision: server.current.revision + 1, status: decision };
    return server.current;
  }
  function observe(mode: boolean): () => void {
    const queryKey = qk.chapter(CHAPTER, mode);
    const existing = client.getQueryCache().find({ queryKey, exact: true });
    if (!existing) throw new Error("未挂载");
    return new QueryObserver(client, { ...existing.options, queryKey, staleTime: Infinity }).subscribe(
      () => undefined
    );
  }
  return {
    client,
    owner,
    controller,
    states,
    key,
    lock,
    lease,
    acquire,
    readDraft,
    release,
    respond,
    info,
    full,
    token,
    requests,
    posts,
    read,
    load,
    pair,
    state,
    choose,
    succeed,
    server,
    observe
  };
}
let f: ReturnType<typeof fixture>;
beforeEach(() => {
  vi.useFakeTimers();
  f = fixture();
});
afterEach(async () => {
  f.controller.dispose();
  f.client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(decisions)("#246 %s 的显式授权", (decision) => {
  it.each(["pass", "needs_revision", "blocked"] as const)(
    "建议 %s 不能替作者选择或提交",
    async (conclusion) => {
      f.server.current = writerReviewed({
        latest_review: { ...report, conclusion },
        has_unpublished_draft: true
      });
      f.server.text = "";
      f.readDraft.mockResolvedValue({ kind: "protected", markdown: "保留未发布的 B", isCurrent: () => true });
      const pair = await f.load();
      await Promise.all([f.controller.prepare(pair), f.controller.prepare(pair)]);
      const first = f.state("ready");
      expect(decisionActions(first, f.pair())).toEqual({
        kind: "choose",
        choice: first,
        decisions,
        canConfirm: false
      });
      expect(decisionActions(first, pair)).toEqual({ kind: "none" });
      expect(decisionActions(first, null)).toEqual({ kind: "none" });
      expect(first.selection).toBeNull();
      expect(first.draft).toBe("保留未发布的 B");
      expect(first.pair.content.content_markdown).toBe("");
      expect(first.pair.content).not.toBe(pair.content);
      expect(f.acquire).toHaveBeenCalledOnce();
      await f.controller.confirm(first);
      f.controller.select(first, decision);
      const selected = f.state("ready");
      expect(decisionActions(selected, f.pair())).toMatchObject({ kind: "choose", canConfirm: true });
      f.controller.cancel(first);
      expect(f.key).not.toHaveBeenCalled();
      expect(f.posts).toHaveLength(0);
      f.succeed(decision);
      const writes = vi.spyOn(f.client, "setQueryData");
      f.client.setQueryData(list, []);
      f.client.setQueryData(draft, {});
      writes.mockClear();
      const run = f.controller.confirm(selected);
      expect(f.controller.state.kind).toBe("sending");
      expect(decisionActions(f.controller.state, f.pair())).toEqual({ kind: "none" });
      expect(f.key).toHaveBeenCalledOnce();
      await Promise.all([run, f.controller.confirm(selected), f.controller.prepare(pair)]);
      const { operation } = f.state("succeeded");
      for (const item of [operation, operation.identity, operation.body])
        expect(Object.isFrozen(item)).toBe(true);
      expect(operation.body).toStrictEqual({ chapter_revision: 6, review_report_id: EVENT, decision });
      expect(operation.identity.idempotencyKey).toMatch(/^chapter\.review\.decision\.create:[0-9a-f-]{36}$/u);
      expect(operation.identity.traceId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]{21}$/u);
      expect(f.posts).toEqual([
        {
          key: operation.identity.idempotencyKey,
          trace: operation.identity.traceId,
          body: JSON.stringify(operation.body)
        }
      ]);
      const reads = [`GET ${chapter}?include_content=false`, `GET ${chapter}?include_content=true`];
      expect(f.requests).toEqual([...reads, ...reads, `POST ${chapter}/review-decisions`, ...reads]);
      expect(f.release).toHaveBeenCalledOnce();
      expect(writes).not.toHaveBeenCalled();
      for (const query of [list, draft]) expect(f.client.getQueryState(query)?.isInvalidated).toBe(true);
      expect(currentReviewPair(f.client, route)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it.each([
    "无锁",
    "他章",
    "正文 503",
    "缺正文",
    "B 没有副本",
    "不明草稿",
    "确认后失锁",
    "草稿变化",
    "旧读取"
  ] as const)("%s 时零新键、零首发", async (bad) => {
    const pair = await f.load();
    let copied = true;
    switch (bad) {
      case "无锁":
        f.acquire.mockResolvedValue(null);
        break;
      case "他章":
        f.acquire.mockResolvedValue({ ...f.lease, chapterId: OTHER });
        break;
      case "正文 503":
        f.full.mockImplementationOnce(unavailable);
        break;
      case "缺正文":
        f.full.mockReturnValueOnce(writerJson(f.server.current));
        break;
      case "B 没有副本":
        f.readDraft.mockResolvedValue({ kind: "unsafe" });
        break;
      case "不明草稿":
        f.server.current.has_unpublished_draft = true;
        break;
      case "旧读取":
        await f.read(true);
        break;
      case "确认后失锁":
      case "草稿变化":
        f.readDraft.mockResolvedValue({ kind: "protected", markdown: "", isCurrent: () => copied });
    }
    await f.controller.prepare(pair);
    if (bad === "确认后失锁" || bad === "草稿变化") {
      f.controller.select(f.state("ready"), decision);
      const choice = f.state("ready");
      if (bad === "确认后失锁") f.lock.abort();
      else copied = false;
      await f.controller.confirm(choice);
    }
    expect(["rejected", "busy", "changed", "unsafe"]).toContain(f.controller.state.kind);
    expect(f.release).toHaveBeenCalledTimes(bad === "无锁" || bad === "旧读取" ? 0 : 1);
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["正文", "报告"] as const)("单独变更%s后撤销旧回调", async (change) => {
    if (change === "报告") f.server.current = newer;
    const choice = await f.choose(decision);
    const old = choice.pair;
    f.server.current =
      change === "正文"
        ? writerReviewed({ git_ref: secondSha })
        : { ...newer, latest_review: { ...report, id: OTHER, reviewed_git_ref: secondSha } };
    await f.read(false);
    await f.read(true);
    expect(currentReviewPair(f.client, route)?.target.reportId ?? null).toBe(
      change === "正文" ? null : OTHER
    );
    expect(f.controller.state.kind).toBe("changed");
    await f.controller.prepare(old);
    f.controller.select(choice, decision);
    await f.controller.confirm(choice);
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
    if (change === "报告") {
      await f.controller.prepare(f.pair());
      expect(f.state("ready").selection).toBeNull();
      await f.controller.confirm(choice);
      expect(f.key).not.toHaveBeenCalled();
    }
  });
  it.each(["锁", "正文", "报告"] as const)("冻结后等待 CSRF 时%s失效，停止首发", async (lost) => {
    const choice = await f.choose(decision);
    const token = deferred<Response>();
    f.token.mockReturnValueOnce(token.promise);
    const run = f.controller.confirm(choice);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.token).toHaveBeenCalledOnce();
    if (lost === "锁") f.lock.abort();
    else await f.read(lost === "正文");
    token.resolve(writerJson({ csrf_token: "expired" }));
    await run;
    expect(["rejected", "changed"]).toContain(f.controller.state.kind);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.key).toHaveBeenCalledOnce();
    expect(f.posts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("#246 未知、重放与失效", () => {
  it.each(["成功", "同键重放", "报告过期", "读回失败", "读回中离页"] as const)(
    "%s 时持有本次编辑权直到核对结束或取消，只归还一次",
    async (mode) => {
      const choice = await f.choose();
      if (mode === "同键重放") {
        f.respond.mockImplementationOnce(unavailable);
        await f.controller.confirm(choice);
        expect(f.release).toHaveBeenCalledOnce();
        f.release.mockClear();
      }
      if (mode === "报告过期") f.respond.mockImplementationOnce(() => failure("review.report_stale"));
      else f.succeed("APPROVED");
      const pending = deferred<Response>();
      f.full.mockReturnValueOnce(pending.promise);
      const run =
        mode === "同键重放"
          ? f.controller.continue(f.state("outcome_unknown"))
          : f.controller.confirm(choice);
      await vi.advanceTimersByTimeAsync(0);
      const duringRead = [f.controller.state.kind, f.release.mock.calls.length];
      if (mode === "读回中离页") f.controller.dispose();
      pending.resolve(
        mode === "读回失败"
          ? unavailable()
          : writerJson({ ...f.server.current, content_markdown: f.server.text })
      );
      await run;
      expect(duringRead).toEqual(["refreshing", 0]);
      expect(f.release).toHaveBeenCalledOnce();
      const expected = {
        成功: "succeeded",
        同键重放: "succeeded",
        报告过期: "changed",
        读回失败: "refresh_failed",
        读回中离页: "idle"
      };
      expect(f.controller.state.kind).toBe(expected[mode]);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it.each(["断线", "处理中", "503", "超时", "失锁", "坏响应"] as const)(
    "%s 即使读到预期终态也须原身份显式对账",
    async (reason) => {
      const choice = await f.choose();
      const frozen = f.succeed("APPROVED");
      const delayed = deferred<Response>();
      f.respond.mockImplementationOnce(() => {
        switch (reason) {
          case "处理中":
            return failure("request.idempotency_in_progress");
          case "503":
            return unavailable();
          case "超时":
            return delayed.promise;
          case "失锁":
            f.lock.abort();
            return delayed.promise;
          case "坏响应":
            return writerJson({});
          case "断线":
            throw new TypeError("断线");
        }
      });
      const run = f.controller.confirm(choice);
      await vi.advanceTimersByTimeAsync(30_000);
      delayed.resolve(writerJson(frozen));
      await run;
      const first = f.state("outcome_unknown");
      expect(decisionActions(first, null)).toEqual({ kind: "continue", previous: first });
      expect(f.info).toHaveBeenCalledTimes(3);
      expect(f.full).toHaveBeenCalledTimes(2);
      expect(f.client.getQueryData(metadata)).toEqual(frozen);
      expect(f.posts).toHaveLength(1);
      expect(f.release).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300_000);
      await f.controller.confirm(choice);
      await f.controller.prepare(choice.pair);
      f.acquire.mockResolvedValueOnce(null);
      await f.controller.continue(first);
      const busy = f.state("outcome_unknown");
      expect(busy.operation).toBe(first.operation);
      expect(f.posts).toHaveLength(1);
      f.server.current = newer;
      f.acquire.mockResolvedValue({ ...f.lease, signal: new AbortController().signal });
      f.respond.mockReturnValueOnce(writerJson(frozen));
      const writes = vi.spyOn(f.client, "setQueryData");
      await Promise.all([
        f.controller.continue(busy),
        f.controller.continue(busy),
        f.controller.continue(first)
      ]);
      expect(f.state("succeeded").operation).toBe(first.operation);
      expect(f.key).toHaveBeenCalledOnce();
      expect(f.posts).toHaveLength(2);
      expect(f.posts[1]).toEqual(f.posts[0]);
      expect(f.release).toHaveBeenCalledTimes(2);
      expect(f.client.getQueryData(metadata)).toEqual(newer);
      expect(f.client.getQueryData(content)).toMatchObject(newer);
      expect(writes).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it("只有 CSRF 明确拒绝允许一次自动同键重放", async () => {
    const choice = await f.choose("REVISING");
    f.succeed("REVISING");
    f.respond.mockImplementationOnce(() => failure("auth.csrf_invalid"));
    await f.controller.confirm(choice);
    f.state("succeeded");
    expect(f.token).toHaveBeenCalledTimes(2);
    expect(f.key).toHaveBeenCalledOnce();
    expect(f.posts).toHaveLength(2);
    expect(f.posts[0]).toEqual(f.posts[1]);
  });
  it("第二次 CSRF 前失去原授权，零第二次业务发送", async () => {
    const choice = await f.choose();
    f.respond.mockImplementationOnce(() => failure("auth.csrf_invalid"));
    f.token.mockReturnValueOnce(writerJson({ csrf_token: "old" })).mockImplementationOnce(() => {
      f.lock.abort();
      return writerJson({ csrf_token: "new" });
    });
    await f.controller.confirm(choice);
    expect(f.controller.state.kind).toBe("rejected");
    expect(f.posts).toHaveLength(1);
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("首发前 CSRF 失败没有未知业务操作", async () => {
    const choice = await f.choose();
    f.token.mockImplementationOnce(unavailable);
    await f.controller.confirm(choice);
    expect(f.controller.state.kind).toBe("rejected");
    expect(f.posts).toHaveLength(0);
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("未知后的只读 503 和接手时无权都不能解冻原决定", async () => {
    const choice = await f.choose();
    f.respond.mockImplementationOnce(unavailable);
    f.info.mockImplementationOnce(unavailable).mockImplementationOnce(() => failure("chapter.not_found"));
    await f.controller.confirm(choice);
    const first = f.state("outcome_unknown");
    expect(first.readError).toBeInstanceOf(Error);
    await f.controller.continue(first);
    expect(f.state("outcome_unknown").operation).toBe(first.operation);
    expect(f.posts).toHaveLength(1);
    expect(f.key).toHaveBeenCalledOnce();
    expect(f.info).toHaveBeenCalledTimes(4);
  });
  it.each([
    "chapter.revision_conflict",
    "chapter.invalid_transition",
    "review.report_not_found",
    "review.report_stale",
    "chapter.not_found"
  ] as const)("%s 清除旧操作，只在重新判断后用新报告建新键", async (error) => {
    const choice = await f.choose();
    f.respond.mockImplementationOnce(() => failure(error));
    f.server.current = newer;
    await f.controller.confirm(choice);
    expect(f.controller.state).toMatchObject({ kind: "changed", error: { errorCode: error } });
    expect(f.info).toHaveBeenCalledTimes(3);
    expect(f.full).toHaveBeenCalledTimes(3);
    await f.controller.confirm(choice);
    expect(f.posts).toHaveLength(1);
    await f.controller.prepare(f.pair());
    const again = f.state("ready");
    expect(again.selection).toBeNull();
    f.controller.select(again, "BLOCKED");
    f.succeed("BLOCKED");
    await f.controller.confirm(f.state("ready"));
    f.state("succeeded");
    expect(f.posts).toHaveLength(2);
    expect(f.posts[1]?.key).not.toBe(f.posts[0]?.key);
    expect(f.posts[1]?.trace).not.toBe(f.posts[0]?.trace);
    expect(f.posts[1]?.body).toBe(
      JSON.stringify({ chapter_revision: 8, review_report_id: TASK, decision: "BLOCKED" })
    );
  });
  it.each([
    { project_id: OTHER },
    { id: OTHER },
    { revision: 8 },
    { status: "BLOCKED" },
    { git_ref: secondSha },
    { latest_review: undefined },
    { latest_review: { ...report, id: TASK } },
    { latest_review: { ...report, chapter_id: OTHER } },
    { latest_review: { ...report, reviewed_git_ref: secondSha } }
  ] as const)("冻结响应身份被篡改 %j 时不报告成功", async (substitution) => {
    const choice = await f.choose();
    const frozen = f.succeed("APPROVED");
    f.respond.mockReturnValueOnce(writerJson({ ...frozen, ...substitution }));
    await f.controller.confirm(choice);
    expect(f.state("outcome_unknown").error).toMatchObject({ name: "DecisionResponseError" });
    expect(f.posts).toHaveLength(1);
  });
  it.each(["旧元数据", "正文失败", "两次 GET 不一致", "同版本状态不符"] as const)(
    "已提交但%s 只重读，不重发",
    async (problem) => {
      const choice = await f.choose();
      const next = f.succeed("APPROVED");
      if (problem === "旧元数据") {
        f.info.mockReturnValueOnce(writerJson(writerReviewed()));
        f.full.mockReturnValueOnce(writerJson(writerReviewed({ content_markdown: "A" })));
      } else if (problem === "正文失败") f.full.mockImplementationOnce(unavailable);
      else if (problem === "两次 GET 不一致")
        f.full.mockReturnValueOnce(writerJson({ ...next, content_markdown: "A", status: "BLOCKED" }));
      else {
        f.info.mockReturnValueOnce(writerJson({ ...next, status: "BLOCKED" }));
        f.full.mockReturnValueOnce(writerJson({ ...next, content_markdown: "A", status: "BLOCKED" }));
      }
      await f.controller.confirm(choice);
      const retry = f.state("refresh_failed");
      expect(decisionActions(retry, null)).toEqual({ kind: "refresh", previous: retry });
      await Promise.all([f.controller.retryRefresh(retry), f.controller.retryRefresh(retry)]);
      expect(f.state("succeeded").operation).toBe(retry.result.operation);
      expect(f.posts).toHaveLength(1);
      expect(f.key).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it("已有两个挂载的查询，都要通过失效后的新读取提交，不用冻结响应覆盖更高版本", async () => {
    const choice = await f.choose("REVISING");
    const stops = [f.observe(false), f.observe(true)];
    f.respond.mockReturnValueOnce(writerJson(f.succeed("REVISING")));
    f.server.current = newer;
    const invalidated = vi.spyOn(f.client, "invalidateQueries");
    await f.controller.confirm(choice);
    f.state("succeeded");
    expect(invalidated).toHaveBeenCalledWith({ queryKey: qk.chapterRoot(CHAPTER) });
    expect(f.info).toHaveBeenCalledTimes(3);
    expect(f.full).toHaveBeenCalledTimes(3);
    expect(f.pair().metadata).toEqual(newer);
    for (const stop of stops) stop();
  });
});

describe("#246 读取证明和生命周期", () => {
  it("只有元数据的审核 SHA 漂移，正式正文即使携带同 ID 的正确报告也不能补权", async () => {
    f.info.mockReturnValueOnce(
      writerJson(writerReviewed({ latest_review: { ...report, reviewed_git_ref: secondSha } }))
    );
    await f.read(false);
    await f.read(true);
    expect(decisionActions(f.controller.state, currentReviewPair(f.client, route))).toEqual({ kind: "none" });
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
  });
  it("单有形状正确的缓存或编辑器文本不提供决定权", async () => {
    f.client.setQueryData(metadata, f.server.current);
    f.client.setQueryData(content, { ...f.server.current, content_markdown: "B" });
    expect(currentReviewPair(f.client, route)).toBeNull();
    await f.read(false);
    expect(currentReviewPair(f.client, route)).toBeNull();
    expect(f.key).not.toHaveBeenCalled();
  });
  it.each([
    { status: "BLOCKED" },
    { revision: 7 },
    { git_ref: secondSha },
    { draft_revision: 2 },
    { has_unpublished_draft: true },
    { latest_review: undefined },
    { latest_review: { ...report, id: TASK } },
    { latest_review: { ...report, reviewed_git_ref: secondSha } }
  ] as const)("持锁重读正文与元数据的 %j 不一致", async (change) => {
    const expected = await f.load();
    f.full.mockReturnValueOnce(writerJson({ ...f.server.current, content_markdown: "A", ...change }));
    await f.controller.prepare(expected);
    expect(f.controller.state.kind).toBe("changed");
    expect(f.readDraft).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.posts).toHaveLength(0);
  });
  it("拿锁时最新报告变化，不能用新报告接续旧授权", async () => {
    const old = await f.load();
    f.server.current = writerReviewed({ latest_review: { ...report, id: TASK } });
    await f.controller.prepare(old);
    expect(f.controller.state.kind).toBe("changed");
    expect(f.full).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("返回阅读立即归还锁，过期取消和选择不作用于新一轮", async () => {
    const old = await f.choose();
    f.controller.cancel(old);
    expect(f.release).toHaveBeenCalledOnce();
    await f.controller.prepare(f.pair());
    const next = f.state("ready");
    f.controller.cancel(old);
    f.controller.select(old, "BLOCKED");
    await f.controller.confirm(old);
    expect(f.controller.state).toBe(next);
    f.controller.dispose();
    f.controller.dispose();
    expect(f.release).toHaveBeenCalledTimes(2);
    expect(f.key).not.toHaveBeenCalled();
  });
  it.each(["超时", "会话轮换", "离页"] as const)("申请期间%s，迟到持有权释放一次", async (reason) => {
    const lock = deferred<ChapterWriteLease>();
    f.acquire.mockReturnValueOnce(lock.promise);
    const run = f.controller.prepare(await f.load());
    if (reason === "超时") await vi.advanceTimersByTimeAsync(30_000);
    else if (reason === "会话轮换") f.owner.rotateSession();
    else f.controller.dispose();
    await run;
    lock.resolve(f.lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.info).toHaveBeenCalledOnce();
    expect(f.posts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["会话轮换", "离页"] as const)(
    "已首发时%s 后不向新界面回写，旧查询不可继续授权",
    async (reason) => {
      const choice = await f.choose();
      const delayed = deferred<Response>();
      f.respond.mockReturnValueOnce(delayed.promise);
      const run = f.controller.confirm(choice);
      await vi.advanceTimersByTimeAsync(0);
      const published = f.states.length;
      if (reason === "会话轮换") f.owner.rotateSession();
      else f.controller.dispose();
      delayed.resolve(writerJson(f.succeed("APPROVED")));
      await run;
      expect(f.posts).toHaveLength(1);
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.info).toHaveBeenCalledTimes(2);
      expect(f.states).toHaveLength(published);
      expect(currentReviewPair(f.client, route)).toBeNull();
      if (reason === "会话轮换") expect(f.owner.getSnapshot().client.getQueryCache().getAll()).toEqual([]);
      else
        for (const query of [metadata, content])
          expect(f.client.getQueryState(query)?.isInvalidated).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it("正文读取开始后取消回滚，旧决定不可复活", async () => {
    const choice = await f.choose();
    const full = deferred<Response>();
    f.full.mockReturnValueOnce(full.promise);
    const competing = f.read(true).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await f.client.cancelQueries({ queryKey: content });
    full.resolve(writerJson({ ...f.server.current, content_markdown: "忽略取消的迟到值" }));
    await competing;
    expect(f.client.getQueryData(content)).toBe(choice.pair.content);
    expect(currentReviewPair(f.client, route)).toBeNull();
    await f.controller.confirm(choice);
    expect(f.controller.state.kind).toBe("changed");
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
  });
});

describe("#246 二审命令交接", () => {
  it.each(["等待令牌", "写入已发", "对账已读"] as const)(
    "旧页面%s时卸载不能取消接手者的详情读取",
    async (phase) => {
      const choice = await f.choose();
      const delayed = deferred<Response>();
      const read = deferred<Response>();
      if (phase === "等待令牌") f.token.mockReturnValueOnce(delayed.promise);
      if (phase === "写入已发") f.respond.mockReturnValueOnce(delayed.promise);
      if (phase === "对账已读") f.respond.mockImplementationOnce(unavailable);
      const run = f.controller.confirm(choice);
      await vi.advanceTimersByTimeAsync(0);
      if (phase === "对账已读") f.state("outcome_unknown");
      f.info.mockReturnValueOnce(read.promise);
      const next = f.read(false).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      f.controller.dispose();
      read.resolve(writerJson(newer));
      delayed.resolve(
        phase === "等待令牌" ? writerJson({ csrf_token: "late" }) : writerJson(f.succeed("APPROVED"))
      );
      await run;
      expect(await next).toEqual(newer);
      expect(f.client.getQueryData(metadata)).toEqual(newer);
      expect(f.client.getQueryState(content)?.isInvalidated).toBe(phase !== "等待令牌");
      expect(f.posts).toHaveLength(phase === "等待令牌" ? 0 : 1);
      expect(f.release).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it("对账后已有更高版本被接手方提交，旧页面卸载不撤销这份新证明", async () => {
    const choice = await f.choose();
    f.respond.mockImplementationOnce(unavailable);
    await f.controller.confirm(choice);
    f.server.current = newer;
    const accepted = await f.load();
    f.controller.dispose();
    expect(currentReviewPair(f.client, route)).toEqual(accepted);
  });
});

describe("#246 一审交接窗口", () => {
  it("申请成功与接收回调之间路由卸载，仍然归还持有权", async () => {
    const lock = deferred<ChapterWriteLease>();
    f.acquire.mockReturnValueOnce(lock.promise);
    const run = f.controller.prepare(await f.load());
    lock.resolve(f.lease);
    await Promise.resolve();
    f.controller.dispose();
    await run;
    expect(f.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["正文", "草稿"] as const)("等待%s时其他读取被取消，即使回滚到原值也不能授权", async (step) => {
    const expected = await f.load();
    const draftRead = deferred<ReviewDraft>();
    const fullRead = deferred<Response>();
    const other = deferred<Response>();
    if (step === "草稿") f.readDraft.mockReturnValueOnce(draftRead.promise);
    else f.full.mockReturnValueOnce(fullRead.promise);
    const run = f.controller.prepare(expected);
    await vi.advanceTimersByTimeAsync(0);
    const body = step === "草稿";
    const proof = f.client.getQueryData(body ? content : metadata);
    (body ? f.full : f.info).mockReturnValueOnce(other.promise);
    const competing = f.read(body).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await f.client.cancelQueries({ queryKey: body ? content : metadata, exact: true });
    other.resolve(unavailable());
    await competing;
    expect(f.client.getQueryData(body ? content : metadata)).toBe(proof);
    fullRead.resolve(writerJson({ ...f.server.current, content_markdown: "A" }));
    draftRead.resolve({ kind: "protected", markdown: null, isCurrent: () => true });
    await run;
    expect(f.controller.state.kind).toBe("changed");
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
  });
});
