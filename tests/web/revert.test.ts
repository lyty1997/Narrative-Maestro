/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证回退的持有权、版本证明、重审策略、同键确认与可变资源刷新。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChapterRevertRequestSchema,
  type ChapterResource,
  type ChapterVersionResource
} from "@narrative-maestro/shared";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import * as keys from "../../apps/web/src/api/idempotency.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  readFreshChapterDetail,
  readCurrentChapterDetail
} from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import type { ChapterWriteLease } from "../../apps/web/src/features/chapters/write-access.ts";
import { createDraftQuery } from "../../apps/web/src/features/editor/draft-query.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import {
  versionContentOptions,
  versionListOptions,
  versionDiffOptions
} from "../../apps/web/src/features/versions/queries.ts";
import {
  RevertController,
  canStartRevert,
  type RevertState
} from "../../apps/web/src/features/versions/revert.ts";
import { revertAllowed } from "../../apps/web/src/features/versions/revert-authority.ts";
import { revertMessage } from "../../apps/web/src/features/versions/revert-api.ts";
import {
  current,
  api,
  info,
  body,
  draft,
  route,
  history,
  receipt,
  report,
  forward,
  revertServer,
  revertFailure
} from "../helpers/revert.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { localRead } from "../helpers/editor-startup.ts";
import { partition } from "../helpers/local-drafts.ts";
import {
  CHAPTER,
  PROJECT,
  RULE,
  SHA,
  OTHER,
  TASK,
  writerRule,
  writerReviewed,
  writerReviewing
} from "../helpers/writer-fixture.ts";
import { latest, revision, BASE, versionBody, historyReply } from "../helpers/versions.ts";
import { planReply, writerFailure, writerJson } from "../helpers/writer-stream.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";

const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0)) stop();
  await disposeDefaultAuthEpochCoordinator();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const versions = qk.chapterVersions(CHAPTER);
const metadata = qk.chapter(CHAPTER, false);
const content = qk.chapter(CHAPTER, true);
const selected = qk.chapterVersionContent(CHAPTER, BASE);
const ruleKey = qk.chapterRule(PROJECT, CHAPTER);
const otherDraft = qk.chapterDraft(OTHER);
const decision = "恢复渡口";
const endpoint = api + "/revert";
const fixture = () => {
  const web = revertServer(),
    { serve } = web;
  const paths: string[] = [];
  const draftTraces: (string | null)[] = [];
  const token = vi.fn((): Response | Promise<Response> => writerJson({ csrf_token: "test-revert" }));
  vi.stubGlobal("fetch", async (path: string, init: RequestInit): Promise<Response> => {
    if (path === "/api/auth/csrf") return token();
    paths.push(path);
    if (path === draft) draftTraces.push(new Headers(init.headers).get("x-trace-id"));
    return serve(path, init);
  });
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("server"));
  const { client } = owner.getSnapshot();
  const changes: RevertState[] = [];
  const loss = new AbortController();
  const release = vi.fn();
  const lease: ChapterWriteLease = {
    ...route,
    signal: loss.signal,
    isCurrent: () => !loss.signal.aborted,
    release
  };
  const acquire = vi.fn((): Promise<ChapterWriteLease | null> => Promise.resolve(lease));
  const key = vi.spyOn(keys, "createIdempotencyKey");
  const controller = new RevertController(client, route, acquire, (next) => {
    changes.push(next);
  });
  cleanups.push(() => {
    controller.dispose();
    client.clear();
  });
  const read = (mode = false) =>
    readFreshChapterDetail(client, route, mode, new AbortController().signal, "once");
  const load = async (item: ChapterVersionResource = revision) => {
    const chapter = await read();
    await client.infiniteQuery(versionListOptions(client, CHAPTER));
    const version = await client.query(versionContentOptions({ chapter_id: CHAPTER, sha: item.sha }));
    return { chapter, version };
  };
  const open = async (item: ChapterVersionResource = revision) => {
    const { chapter, version } = await load(item);
    await controller.open(controller.state, chapter, version);
    return controller.state;
  };
  const prepare = async (item: ChapterVersionResource = revision) => {
    const state = await open(item);
    if (state.kind !== "ready")
      throw new Error("未取得确认资格 " + state.kind, {
        cause: state.kind === "failed" ? state.error : undefined
      });
    return state;
  };
  function expectState<K extends "refresh_failed" | "succeeded" | "failed" | "outcome_unknown">(
    kind: K
  ): Extract<RevertState, { kind: K }> {
    const state = controller.state;
    if (state.kind !== kind)
      throw new Error("预期 " + kind + "，实际 " + state.kind, {
        cause: "error" in state ? state.error : undefined
      });
    return state as Extract<RevertState, { kind: K }>;
  }
  return {
    ...web,
    owner,
    client,
    key,
    paths,
    draftTraces,
    changes,
    token,
    loss,
    release,
    lease,
    acquire,
    controller,
    read,
    load,
    open,
    prepare,
    expectState
  };
};
describe("#216 冻结意图与刷新", () => {
  it("恢复说明与两个重审分支共用完整的码点和无损编码边界", async () => {
    const f = fixture();
    const ready = await f.prepare();
    for (const subject of [
      "𠮷".repeat(143),
      "文".repeat(143),
      "e\u0301".repeat(71) + "𠮷",
      "e\u0301".repeat(72),
      "𠮷".repeat(144),
      "\ud800",
      "\udfff",
      "\u0000"
    ]) {
      const message = "[author] revert: " + subject;
      for (const review of [
        { submit_for_review: false },
        { submit_for_review: true, review_rule_id: RULE, review_rule_revision: 7 }
      ]) {
        const wire = ChapterRevertRequestSchema.safeParse({
          chapter_revision: 7,
          target_sha: BASE,
          commit_message: message,
          ...review
        });
        if (wire.success) expect(revertMessage(subject)).toBe(wire.data.commit_message);
        else expect(() => revertMessage(subject)).toThrow();
      }
    }
    await f.controller.confirm(ready, "𠮷".repeat(143), false);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body.commit_message).toBe("[author] revert: " + "𠮷".repeat(143));
    expect(f.expectState("succeeded").result.current).toBe(forward.sha);
  });
  it("回退按已确认的跨卷安排生成送审依据", async () => {
    const f = fixture();
    f.server.rule = () => planReply(writerRule({ volume_id: OTHER, chapter_number: 18 }), "confirmed");
    const ready = await f.prepare();
    await f.controller.confirm(ready, decision, true);
    expect(f.expectState("succeeded").result.current).toBe(forward.sha);
    expect(f.posts[0]?.body).toMatchObject({ review_rule_id: RULE, review_rule_revision: 7 });
  });
  it.each(["USER_REVIEW", "APPROVED"] as const)(
    "从 %s 恢复新版本，失效不触碰已读目标，正文和草稿均重读",
    async (status) => {
      const f = fixture();
      f.state.chapter = { ...current, status };
      await f.read(true);
      f.client.setQueryData(qk.chapterDraft(CHAPTER), draftSamples.known);
      f.client.setQueryData(otherDraft, draftSamples.absent);
      f.client.setQueryData(qk.chapters(PROJECT), { pages: [], pageParams: [] });
      const oldDiff = await f.client.query(
        versionDiffOptions({ chapter_id: CHAPTER, base: BASE, head: SHA })
      );
      const ready = await f.prepare();
      expect(ready.policy).toMatchObject({ canDisable: true, defaultSubmit: true, forced: false });
      expect(f.key).not.toHaveBeenCalled();
      expect(f.paths.filter((p) => p === info)).toHaveLength(2);
      const rule = f.paths.find((p) => p.endsWith("/plan"));
      expect(rule).toBe("/api/v1/chapters/" + CHAPTER + "/plan");
      const target = f.client.getQueryData(selected);
      const begin = f.paths.length;
      await Promise.all([
        f.controller.confirm(ready, decision, false),
        f.controller.confirm(ready, "改名", true)
      ]);
      if (f.controller.state.kind === "failed" || f.controller.state.kind === "refresh_failed")
        throw f.controller.state.error;
      expect(f.controller.state).toMatchObject({
        kind: "succeeded",
        result: { version: forward, current: forward.sha, revision: 8, draftRevision: 4, draft: "changed" }
      });
      expect(f.posts).toHaveLength(1);
      expect(f.posts[0]?.body).toEqual({
        chapter_revision: 7,
        target_sha: BASE,
        commit_message: forward.message,
        submit_for_review: false
      });
      expect(f.posts[0]?.key).toMatch(/^chapter\.revert:[0-9a-f-]{36}$/u);
      expect(f.posts[0]?.trace).toMatch(/^[0-9a-f-]{36}$/u);
      expect(f.release).toHaveBeenCalledTimes(1);
      expect(f.key).toHaveBeenCalledTimes(1);
      expect(f.paths.slice(begin).sort()).toEqual([endpoint, history, info, body, draft].sort());
      expect(f.draftTraces.at(-1)).toBe(f.posts[0]?.trace);
      expect(f.state.draft).toBe(draftSamples.known);
      expect(f.client.getQueryState(qk.chapters(PROJECT))?.isInvalidated).toBe(true);
      expect(f.client.getQueryState(qk.chapterDraft(CHAPTER))?.isInvalidated).toBe(true);
      expect(f.client.getQueryState(otherDraft)?.isInvalidated).toBe(false);
      expect(f.client.getQueryState(selected)?.isInvalidated).toBe(false);
      expect(f.client.getQueryData(selected)).toBe(target);
      expect(f.client.getQueryData(qk.chapterDiff(CHAPTER, BASE, SHA))).toBe(oldDiff);
      expect(f.client.getQueryState(qk.chapterDiff(CHAPTER, BASE, SHA))?.isInvalidated).toBe(false);
      expect(f.client.getQueryData(content)).toMatchObject({
        revision: 8,
        status,
        git_ref: forward.sha,
        content_markdown: versionBody(revision).content_markdown
      });
      expect(f.client.getQueryData(metadata)).toMatchObject({ revision: 8, status, git_ref: forward.sha });
      expect(f.client.getQueryData(versions)).toMatchObject({ pages: [{ items: f.state.versions }] });
    }
  );
  it.each([true, false])("同版复用原 SHA，重审 %s 不得误认新版本或制造来源变化", async (submit) => {
    const f = fixture();
    const ready = await f.prepare(latest);
    await f.controller.confirm(ready, decision, submit);
    if (f.controller.state.kind === "failed" || f.controller.state.kind === "refresh_failed")
      throw f.controller.state.error;
    expect(f.controller.state).toMatchObject({
      kind: "succeeded",
      result: {
        current: SHA,
        version: { ...latest, message: forward.message },
        draft: submit ? "changed" : "current",
        revision: submit ? 8 : 7
      }
    });
    expect(f.posts[0]?.body).toEqual({
      chapter_revision: 7,
      target_sha: SHA,
      commit_message: forward.message,
      submit_for_review: submit,
      ...(submit ? { review_rule_id: RULE, review_rule_revision: 7 } : {})
    });
    expect(f.state.versions).toHaveLength(3);
    expect(f.state.chapter.status).toBe(submit ? "REVIEWING" : "USER_REVIEW");
    expect(f.state.draft).toEqual(draftSamples.known);
  });
});

describe("#216 只接受已提交的目标和有效持有期", () => {
  it.each(["REVIEWING", "BACKLOG", "DRAFTING", "REVISING", "BLOCKED", "unknown"] as const)(
    "不可回退状态 %s",
    async (status) => {
      const f = fixture();
      if (status === "unknown") {
        expect(revertAllowed({ ...current, status } as unknown as ChapterResource)).toBe(false);
        return;
      }
      f.state.chapter =
        status === "REVIEWING"
          ? writerReviewing()
          : { ...current, status, draft_substate: status === "DRAFTING" ? "paused" : null };
      const result = await f.open();
      expect(result.kind).toBe("failed");
      expect(f.acquire).not.toHaveBeenCalled();
      expect(f.key).not.toHaveBeenCalled();
      expect(f.posts).toEqual([]);
    }
  );
  it.each([
    "跨章",
    "伪造状态",
    "复制快照",
    "伪造正文",
    "伪造缓存",
    "改写列表",
    "列表失效",
    "正文失效",
    "章节失效",
    "报告更替",
    "正式版更新"
  ] as const)("选择时%s无法进入确认", async (reason) => {
    const f = fixture();
    const { chapter, version } = await f.load();
    let shown = version,
      chosen = chapter;
    if (reason === "跨章") shown = { ...version, chapter_id: OTHER };
    if (reason === "伪造状态") chosen = { ...chapter, status: "APPROVED" };
    if (reason === "复制快照") chosen = { ...chapter };
    if (reason === "伪造正文") shown = { ...version, content_markdown: "冒充历史版本" };
    if (reason === "伪造缓存") f.client.setQueryData(selected, { ...version });
    if (reason === "改写列表") f.client.setQueryData(versions, { pages: [], pageParams: [] });
    if (reason === "列表失效" || reason === "正文失效" || reason === "章节失效") {
      const queryKey = reason === "列表失效" ? versions : reason === "正文失效" ? selected : metadata;
      await f.client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    }
    if (reason === "报告更替") f.state.chapter = { ...chapter, latest_review: { ...report, id: TASK } };
    if (reason === "正式版更新") f.state.chapter = { ...chapter, revision: 8, git_ref: forward.sha };
    await f.controller.open(f.controller.state, chosen, shown);
    expect(f.controller.state.kind).toBe("failed");
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toEqual([]);
  });
  it.each(["失锁", "取消", "会话", "离页", "章节", "目标", "历史", "规则"] as const)(
    "已打开时%s，旧确认不能提交",
    async (reason) => {
      const f = fixture();
      const ready = await f.prepare();
      if (reason === "失锁") f.loss.abort();
      if (reason === "取消") f.controller.cancel(ready);
      if (reason === "会话") f.owner.rotateSession();
      if (reason === "离页") f.controller.dispose();
      if (reason === "章节" || reason === "目标" || reason === "历史" || reason === "规则") {
        const queryKey = { 章节: metadata, 目标: selected, 历史: versions, 规则: ruleKey }[reason];
        await f.client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
      }
      await f.controller.confirm(ready, decision, true);
      expect(f.controller.state.kind).not.toBe("ready");
      expect(f.release).toHaveBeenCalledTimes(1);
      expect(f.key).not.toHaveBeenCalled();
      expect(f.posts).toEqual([]);
    }
  );
  it("拿锁返回前卸载只归还迟到的锁", async () => {
    const f = fixture();
    const wait = delayedRead<ChapterWriteLease>();
    const { chapter, version } = await f.load();
    f.acquire.mockReturnValueOnce(wait.promise);
    const pending = f.controller.open(f.controller.state, chapter, version);
    expect(f.acquire).toHaveBeenCalledOnce();
    f.controller.dispose();
    await pending;
    wait.resolve(f.lease);
    await wait.promise;
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.paths.filter((p) => p === info)).toHaveLength(1);
    expect(f.posts).toHaveLength(0);
  });
  it.each(["占用", "跨章", "失效", "无规则", "错误筛选"] as const)("准备期间%s停止写入", async (reason) => {
    const f = fixture();
    if (reason === "占用") f.acquire.mockResolvedValueOnce(null);
    if (reason === "跨章") f.acquire.mockResolvedValueOnce({ ...f.lease, chapterId: OTHER });
    if (reason === "失效") f.loss.abort();
    if (reason === "无规则") f.state.rule = null;
    if (reason === "错误筛选") f.state.rule = writerRule({ volume_id: OTHER });
    const state = await f.open();
    expect(state.kind).toBe(reason === "占用" ? "busy" : "failed");
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
    expect(f.release).toHaveBeenCalledTimes(reason === "占用" ? 0 : 1);
  });
  it.each(["legacy", "missing", "changed"] as const)(
    "审核基线 %s 强制重审，手工 false 也不能出站",
    async (mode) => {
      const f = fixture();
      if (mode === "legacy") f.state.chapter = writerReviewed({ revision: 7 });
      if (mode === "missing") {
        const noReport = { ...current };
        delete noReport.latest_review;
        f.state.chapter = noReport;
      }
      if (mode === "changed") f.state.rule = writerRule({ revision: 8 });
      const ready = await f.prepare();
      expect(ready.policy).toMatchObject({ forced: true, defaultSubmit: true, canDisable: false });
      await f.controller.confirm(ready, decision, false);
      expect(f.key).not.toHaveBeenCalled();
      expect(f.posts).toHaveLength(0);
      expect(f.release).toHaveBeenCalledTimes(1);
    }
  );
  it.each(["", " ", "a\nb", "a\0b", "a".repeat(144)])("非法恢复说明 %s 不产生 key", async (text) => {
    expect(() => revertMessage(text)).toThrow();
    const f = fixture();
    await f.controller.confirm(await f.prepare(), text, false);
    expect(f.key).not.toHaveBeenCalled();
    expect(f.posts).toEqual([]);
  });
  it("签名准备期间被替换的规则失去授权，零发送", async () => {
    const f = fixture();
    const ready = await f.prepare();
    const pending = delayedRead<Response>();
    f.token.mockReturnValueOnce(pending.promise);
    const sending = f.controller.confirm(ready, decision, false);
    await vi.waitFor(() => {
      expect(f.token).toHaveBeenCalled();
    });
    await f.client.invalidateQueries({ queryKey: ruleKey, exact: true, refetchType: "none" });
    pending.resolve(writerJson({ csrf_token: "test" }));
    await sending;
    expect(f.controller.state.kind).toBe("failed");
    expect(f.posts).toEqual([]);
    expect(f.release).toHaveBeenCalledOnce();
  });
});

describe("#188 侧栏所见依据与回退拒绝同步", () => {
  it.each(["review.intent_requires_review", "rule.revision_conflict"] as const)(
    "%s 后立即重读报告和精确规则，不能等到下次回退才切换依据",
    async (code) => {
      const f = fixture();
      const selected = await f.prepare();
      const read = vi.spyOn(f.server, "rule");
      const currentInfo = vi.spyOn(f.server, "info");
      f.server.revert = () => {
        f.state.rule = writerRule({ revision: 8 });
        return revertFailure(code);
      };
      await f.controller.confirm(selected, decision, false);
      expect(f.expectState("failed").error).toMatchObject({ errorCode: code });
      expect(read).toHaveBeenCalledOnce();
      expect(currentInfo).toHaveBeenCalledOnce();
      expect(f.posts).toHaveLength(1);
      expect(f.state.draft).toBe(draftSamples.known);
      expect(f.release).toHaveBeenCalledOnce();
      expect((await f.prepare()).policy.forced).toBe(true);
    }
  );
});

const stopped = () => writerFailure("system.dependency_unavailable", 503);
describe("#216 不确定响应与明确失败的身份边界", () => {
  it.each([
    "chapter.not_found",
    "chapter.invalid_transition",
    "chapter.edit_not_allowed",
    "chapter.revision_conflict",
    "rule.not_found",
    "rule.revision_conflict",
    "review.intent_requires_review",
    "content_safety.revert_blocked",
    "gitea.version_not_found"
  ] as const)("%s 确定失败允许重新确认，原确认不能复用", async (code) => {
    const f = fixture(),
      first = await f.prepare();
    const succeed = f.server.revert;
    f.server.revert = () => revertFailure(code);
    await f.controller.confirm(first, decision, false);
    expect(f.expectState("failed").error).toMatchObject({ errorCode: code });
    expect(f.state.chapter).toBe(current);
    expect(f.state.draft).toBe(draftSamples.known);
    await f.controller.confirm(first, "旧回调", true);
    expect(f.posts).toHaveLength(1);
    const other = await f.prepare();
    expect(f.key).toHaveBeenCalledTimes(1);
    f.server.revert = succeed;
    await f.controller.confirm(other, "另一次", false);
    expect(f.expectState("succeeded").result.current).toBe(forward.sha);
    expect(f.posts[1]?.key).not.toBe(f.posts[0]?.key);
    expect(f.posts[1]?.body.commit_message).toBe("[author] revert: 另一次");
    expect(f.state.draft).toBe(draftSamples.known);
  });
  it.each(["断线", "处理中", "503", "超时", "失锁", "坏封套", "跨章", "历史引用", "非法来源"] as const)(
    "%s 后禁止新操作，接手同键核对，已产生更高版本时只选实际当前",
    async (reason) => {
      vi.useFakeTimers();
      const f = fixture(),
        ready = await f.prepare();
      const wait = delayedRead<Response>();
      const succeed = f.server.revert;
      f.server.revert = (input) => {
        void succeed(input);
        switch (reason) {
          case "断线":
            throw new TypeError("断线");
          case "处理中":
            return revertFailure("request.idempotency_in_progress");
          case "503":
            return revertFailure("gitea.unavailable");
          case "超时":
            return wait.promise;
          case "失锁":
            f.loss.abort();
            return wait.promise;
          case "坏封套":
            return writerJson({});
          case "跨章":
            return receipt({ ...forward, chapter_id: OTHER });
          case "历史引用":
            return receipt({ ...forward, sha: BASE });
          case "非法来源":
            return receipt({ ...forward, source: "writer" });
        }
      };
      const sending = f.controller.confirm(ready, decision, true);
      await vi.advanceTimersByTimeAsync(30_000);
      wait.resolve(receipt());
      await sending;
      const first = f.expectState("outcome_unknown");
      expect(canStartRevert(first)).toBe(false);
      expect(
        Object.isFrozen(first.operation) &&
          Object.isFrozen(first.operation.body) &&
          Object.isFrozen(first.operation.identity)
      ).toBe(true);
      expect(first.operation.body).toEqual({
        chapter_revision: 7,
        target_sha: BASE,
        commit_message: forward.message,
        submit_for_review: true,
        review_rule_id: RULE,
        review_rule_revision: 7
      });
      await vi.advanceTimersByTimeAsync(300_000);
      await f.controller.confirm(ready, "改写", false);
      await f.controller.open(first, ready.chapter, ready.target);
      expect(f.release).toHaveBeenCalledTimes(1);
      f.acquire.mockResolvedValueOnce(null);
      await f.controller.resume(first);
      const busy = f.expectState("outcome_unknown");
      expect(busy.operation).toBe(first.operation);
      expect(f.posts).toHaveLength(1);
      const newer = {
        ...forward,
        sha: "e".repeat(40),
        source: "author" as const,
        created_at: "2026-12-13T17:25:45Z"
      };
      f.state.versions = [newer, ...f.state.versions];
      f.state.chapter = {
        ...current,
        revision: 11,
        git_ref: newer.sha,
        draft_revision: 5,
        draft_updated_at: draftSamples.current.draft_updated_at
      };
      f.state.draft = {
        ...draftSamples.current,
        draft_base_chapter_revision: 11,
        draft_base_git_ref: newer.sha
      };
      f.state.rule = writerRule({ revision: 19 });
      f.server.revert = () => receipt();
      f.acquire.mockResolvedValueOnce({
        ...f.lease,
        signal: new AbortController().signal,
        isCurrent: () => true
      });
      const writes = vi.spyOn(f.client, "setQueryData");
      await Promise.all([f.controller.resume(busy), f.controller.resume(busy), f.controller.resume(first)]);
      const result = f.expectState("succeeded").result;
      expect(result.operation).toBe(first.operation);
      expect(result).toMatchObject({
        revision: 11,
        current: newer.sha,
        version: forward,
        draft: "current",
        draftRevision: 5
      });
      expect(f.key).toHaveBeenCalledOnce();
      expect(f.posts).toHaveLength(2);
      expect(f.posts[0]).toEqual(f.posts[1]);
      expect(f.state.versions).toHaveLength(5);
      expect(f.release).toHaveBeenCalledTimes(2);
      expect(readCurrentChapterDetail(f.client, route, false, "command")).toMatchObject(f.state.chapter);
      expect(f.client.getQueryData(content)).toMatchObject(f.state.chapter);
      expect(f.paths.filter((path) => path === info)).toHaveLength(4);
      expect(writes).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
  it("首次尚未发送时预备读取失败可重新确认", async () => {
    const f = fixture();
    f.token.mockImplementationOnce(stopped);
    await f.controller.confirm(await f.prepare(), decision, true);
    expect(f.expectState("failed").error).toMatchObject({ errorCode: "system.dependency_unavailable" });
    expect(f.posts).toHaveLength(0);
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("CSRF 内部重试不更换操作，第二次发送前仍核对权限", async () => {
    const f = fixture();
    const succeed = f.server.revert;
    f.server.revert = (body) => (f.posts.length === 1 ? revertFailure("auth.csrf_invalid") : succeed(body));
    await f.controller.confirm(await f.prepare(), decision, true);
    expect(f.expectState("succeeded").result.current).toBe(forward.sha);
    expect(f.posts).toHaveLength(2);
    expect(f.posts[0]).toEqual(f.posts[1]);
    expect(f.key).toHaveBeenCalledTimes(1);
  });
  it("同键继续的读失败、发送前拒绝均不能结算，直到确定的错误快照", async () => {
    const f = fixture();
    const read = f.server.info;
    f.server.revert = stopped;
    await f.controller.confirm(await f.prepare(), decision, false);
    const first = f.expectState("outcome_unknown");
    f.server.info = () => revertFailure("chapter.not_found");
    await f.controller.resume(first);
    f.server.info = read;
    expect(f.posts).toHaveLength(1);
    f.server.revert = () => revertFailure("auth.csrf_invalid");
    f.token.mockImplementationOnce(stopped);
    await f.controller.resume(f.expectState("outcome_unknown"));
    expect(f.posts).toHaveLength(2);
    expect(f.expectState("outcome_unknown").operation).toBe(first.operation);
    f.server.revert = () => revertFailure("chapter.revision_conflict");
    await f.controller.resume(f.expectState("outcome_unknown"));
    expect(f.expectState("failed").error).toMatchObject({ errorCode: "chapter.revision_conflict" });
    expect(f.posts).toHaveLength(3);
    expect(f.posts[0]).toEqual(f.posts[2]);
    expect(f.posts[0]).toEqual(f.posts[1]);
    expect(f.key).toHaveBeenCalledOnce();
    expect(f.state.draft).toBe(draftSamples.known);
  });
});

describe("#216 读取真实现状，保留所有草稿字段", () => {
  it.each(["原稿", "无稿", "仅展示时间变化", "换会话", "异文", "再失效", "离开", "重审"] as const)(
    "同版回退核实编辑器持有的读取，%s",
    async (mode) => {
      const f = fixture();
      if (mode === "无稿") {
        f.state.draft = draftSamples.absent;
        f.state.chapter = { ...current, has_unpublished_draft: false, draft_updated_at: null };
      }
      const query = createDraftQuery(f.client, partition);
      cleanups.unshift(query.release);
      const read = await query.reread(new AbortController().signal, TASK);
      const start = resolveEditorStartup({
        ...read,
        identity: partition,
        authorised: true,
        exclusive: true,
        local: localRead()
      });
      if (!("snapshot" in start)) throw Error("缺少编辑依据");
      const key = qk.chapterDraft(CHAPTER);
      const ready = await f.prepare(latest);
      expect(query.current(start.snapshot)).toBe(true);
      if (mode === "仅展示时间变化") {
        const stamp = "2026-05-26T00:00:01.000000Z";
        f.state.chapter = { ...current, draft_updated_at: stamp };
        f.state.draft = { ...draftSamples.known, draft_updated_at: stamp };
      }
      const original = f.state.draft;
      f.server.draft = async () => {
        expect(query.current(start.snapshot)).toBe(false);
        if (mode === "离开") query.release();
        if (mode === "再失效") await f.client.invalidateQueries({ queryKey: key, refetchType: "none" });
        if (mode === "换会话") return writerJson({ ...original, draft_session_id: OTHER });
        if (mode === "异文") return writerJson({ ...original, draft_content_temp: "另一份稿" });
        return writerJson(original);
      };
      await f.controller.confirm(ready, decision, mode === "重审");
      f.expectState("succeeded");
      const matched = mode === "原稿" || mode === "无稿" || mode === "仅展示时间变化";
      expect(query.current(start.snapshot)).toBe(matched);
      expect(f.client.getQueryData(key)).toEqual(mode === "离开" ? undefined : original);
      if (mode !== "离开") expect(f.client.getQueryState(key)?.isInvalidated).toBe(!matched);
      expect(f.paths.filter((p) => p === draft)).toHaveLength(2);
    }
  );
  it.each(["unknown", "absent", "unpublished", "empty"] as const)(
    "无变化 %s 按实际来源判定",
    async (kind) => {
      const f = fixture();
      f.state.draft = draftSamples[kind];
      if (kind === "absent")
        f.state.chapter = { ...current, has_unpublished_draft: false, draft_updated_at: null };
      await f.controller.confirm(await f.prepare(latest), decision, false);
      const result = f.expectState("succeeded").result;
      expect(result.draft).toBe(
        { unknown: "unknown", absent: "empty", unpublished: "changed", empty: "current" }[kind]
      );
      expect(f.state.draft).toBe(draftSamples[kind]);
      expect(f.paths.filter((p) => p === draft)).toHaveLength(1);
    }
  );
  it.each([
    "章节未推进",
    "版本不符",
    "未送审",
    "其它任务",
    "正文失败",
    "列表为空",
    "草稿读失败",
    "跨章草稿",
    "缺失草稿",
    "保存先行",
    "刷新"
  ] as const)("%s 时已知成功只补读，不重发回退", async (reason) => {
    const f = fixture();
    const ready = await f.prepare();
    const original = { ...f.server };
    const submit = reason === "未送审" || reason === "其它任务";
    const pending = delayedRead<Response>();
    const saved = { ...draftSamples.current, draft_base_git_ref: forward.sha };
    f.server.revert = async (input) => {
      const response = await original.revert(input);
      if (reason === "章节未推进") f.state.chapter = current;
      if (reason === "版本不符") f.state.chapter = { ...current, revision: 8 };
      if (reason === "未送审") f.state.chapter = { ...current, revision: 9, git_ref: forward.sha };
      if (reason === "其它任务")
        f.state.chapter = writerReviewing({
          ...f.state.chapter,
          auto_review: { request_id: OTHER, source: "writer_generated", status: "queued" }
        });
      return response;
    };
    if (reason === "正文失败") f.server.body = stopped;
    if (reason === "列表为空") f.server.history = () => historyReply([]);
    if (reason === "草稿读失败") f.server.draft = stopped;
    if (reason === "跨章草稿")
      f.server.draft = () => writerJson({ ...draftSamples.known, chapter_id: OTHER });
    if (reason === "缺失草稿") f.server.draft = () => writerJson(draftSamples.absent);
    if (reason === "保存先行") f.state.draft = saved;
    if (reason === "刷新") f.server.draft = () => pending.promise;
    const confirm = f.controller.confirm(ready, decision, submit);
    if (reason === "刷新") {
      await vi.waitFor(() => {
        expect(f.paths).toContain(draft);
      });
      await f.read();
      pending.resolve(writerJson(f.state.draft));
    }
    await confirm;
    const failed = f.expectState("refresh_failed");
    expect(canStartRevert(failed)).toBe(false);
    expect(failed.receipt.version).toEqual(forward);
    await f.controller.confirm(ready, decision, false);
    await f.controller.open(failed, ready.chapter, ready.target);
    Object.assign(f.server, original);
    f.state.versions = [forward, latest, revision];
    f.state.chapter = {
      ...current,
      git_ref: forward.sha,
      revision: submit ? 10 : 8,
      ...(submit
        ? {
            latest_review: {
              ...report,
              id: TASK,
              reviewed_git_ref: forward.sha,
              reviewed_chapter_revision: 9
            }
          }
        : {})
    };
    if (reason === "保存先行")
      f.state.chapter = { ...f.state.chapter, draft_revision: 5, draft_updated_at: saved.draft_updated_at };
    await Promise.all([f.controller.retryRead(failed), f.controller.retryRead(failed)]);
    const result = f.expectState("succeeded").result;
    expect(result).toMatchObject({
      current: forward.sha,
      revision: submit ? 10 : 8,
      draft: reason === "保存先行" ? "current" : "changed"
    });
    expect(result.operation).toBe(failed.receipt.operation);
    expect(f.state.draft).toBe(reason === "保存先行" ? saved : draftSamples.known);
    expect(f.posts).toHaveLength(1);
    expect(f.key).toHaveBeenCalledTimes(1);
    expect(f.acquire).toHaveBeenCalledTimes(1);
  });
  it.each(["原发送", "核对发送", "已知成功", "身份轮换"] as const)(
    "离开时%s的迟到响应不再改变工作台",
    async (phase) => {
      const f = fixture(),
        ready = await f.prepare();
      const wait = delayedRead<Response>();
      let send: Promise<void>;
      if (phase === "核对发送") {
        f.server.revert = stopped;
        await f.controller.confirm(ready, decision, true);
        f.server.revert = () => wait.promise;
        send = f.controller.resume(f.expectState("outcome_unknown"));
      } else {
        if (phase === "已知成功") f.server.draft = () => wait.promise;
        else f.server.revert = () => wait.promise;
        send = f.controller.confirm(ready, decision, true);
      }
      const count = phase === "核对发送" ? 2 : 1;
      if (phase === "已知成功")
        await vi.waitFor(() => {
          expect(f.paths).toContain(draft);
        });
      else
        await vi.waitFor(() => {
          expect(f.posts).toHaveLength(count);
        });
      const reached = f.changes.length;
      if (phase === "身份轮换") f.owner.rotateSession();
      else f.controller.dispose();
      await send;
      expect(f.release).toHaveBeenCalledTimes(count);
      if (phase !== "身份轮换") {
        expect(f.client.getQueryState(versions)?.isInvalidated).toBe(true);
        expect(f.client.getQueryState(selected)?.isInvalidated).toBe(false);
        expect(f.client.getQueryState(metadata)?.isInvalidated).toBe(phase !== "已知成功");
      }
      wait.resolve(phase === "已知成功" ? writerJson(f.state.draft) : receipt());
      await wait.promise;
      await f.controller.confirm(ready, decision, false);
      await f.controller.open(f.controller.state, ready.chapter, ready.target);
      expect(f.posts).toHaveLength(count);
      expect(f.changes).toHaveLength(reached);
    }
  );
});

describe("#216 版本回执与真实正文交叉核实", () => {
  it.each(["备注不符", "未登记", "登记冲突", "正文不符", "误报同版", "未重审却进入审核"] as const)(
    "%s 不报告已核实恢复",
    async (issue) => {
      const f = fixture();
      const ready = await f.prepare();
      const base = f.server.revert;
      f.server.revert = async (input) => {
        if (issue === "误报同版") return receipt({ ...latest, message: input.commit_message });
        const answer = await base(input);
        if (issue === "备注不符") return receipt({ ...forward, message: "[author] revert: 无关操作" });
        if (issue === "未登记") f.state.versions = [latest, revision];
        if (issue === "登记冲突") f.state.versions = [{ ...forward, source: "author" }, latest, revision];
        if (issue === "正文不符")
          f.server.body = () => writerJson({ ...f.state.chapter, content_markdown: "正文已串换" });
        if (issue === "未重审却进入审核")
          f.state.chapter = {
            ...f.state.chapter,
            status: "REVIEWING",
            auto_review: { source: "chapter_revert", status: "queued", request_id: TASK }
          };
        return answer;
      };
      await f.controller.confirm(ready, decision, false);
      expect(f.controller.state.kind).toBe(issue === "备注不符" ? "outcome_unknown" : "refresh_failed");
      expect(f.posts).toHaveLength(1);
      expect(f.state.draft).toBe(draftSamples.known);
    }
  );
  it("已登记的同内容历史 SHA 不是当前 SHA，回执备注对应本次请求，原历史仍保留", async () => {
    const f = fixture();
    const original = f.server.version;
    f.server.version = (item) =>
      item.sha === BASE
        ? writerJson({ ...item, content_markdown: versionBody(latest).content_markdown })
        : original(item);
    f.server.revert = (body) => receipt({ ...latest, message: body.commit_message });
    await f.controller.confirm(await f.prepare(), decision, false);
    const { result } = f.expectState("succeeded");
    expect(result.current).toBe(SHA);
    expect(result.version.sha).toBe(SHA);
    expect(f.posts[0]?.body.target_sha).toBe(BASE);
    expect(f.state.versions[0]).toEqual(latest);
    expect(result.draft).toBe("current");
  });
  it("重审与草稿 GET 交错时，等接手的同一请求读取提交后核对实际结果", async () => {
    const f = fixture();
    const ready = await f.prepare();
    const wait = delayedRead<Response>();
    f.server.draft = () => wait.promise;
    const send = f.controller.confirm(ready, decision, true);
    await vi.waitFor(() => {
      expect(f.paths).toContain(draft);
    });
    f.state.chapter = {
      ...current,
      revision: 10,
      git_ref: forward.sha,
      latest_review: { ...report, id: TASK, reviewed_chapter_revision: 9, reviewed_git_ref: forward.sha }
    };
    await f.read();
    await f.read(true);
    f.server.draft = () => writerJson(f.state.draft);
    wait.resolve(writerJson(f.state.draft));
    await send;
    expect(f.expectState("succeeded").result).toMatchObject({
      revision: 10,
      current: forward.sha,
      draft: "changed"
    });
    expect(f.posts).toHaveLength(1);
  });
});

describe("#216 高版本重放的登记证据", () => {
  it.each([false, true])("超出首屏的原回执按 SHA 验证，读取失败 %s 不用当前版本冒充", async (missing) => {
    const f = fixture();
    const ready = await f.prepare();
    const later = { ...forward, sha: "f".repeat(40), created_at: "2026-12-13T17:26:45Z" };
    f.server.revert = () => {
      f.state.versions = [later, forward, latest, revision];
      f.state.chapter = { ...current, revision: 10, git_ref: later.sha };
      return receipt();
    };
    const version = f.server.version;
    f.server.version = (item) => (missing ? revertFailure("gitea.version_not_found") : version(item));
    f.server.history = () => historyReply([later], null, "next");
    await f.controller.confirm(ready, decision, false);
    expect(f.paths).toContain(api + "/versions/" + forward.sha);
    if (missing) expect(f.controller.state.kind).toBe("refresh_failed");
    else expect(f.expectState("succeeded").result).toMatchObject({ current: later.sha, revision: 10 });
    expect(f.posts).toHaveLength(1);
  });
});

describe("#216 二审交接与可见错误", () => {
  it("审核已接手正文时，不能再次失效或取消接手者的 GET", async () => {
    const f = fixture(),
      ready = await f.prepare();
    const pending = delayedRead<Response>();
    const latestBody = delayedRead<Response>();
    const readDraft = f.server.draft;
    const readBody = f.server.body;
    f.server.draft = () => pending.promise;
    const send = f.controller.confirm(ready, decision, true);
    await vi.waitFor(() => {
      expect(f.paths).toContain(draft);
    });
    f.state.chapter = {
      ...current,
      revision: 10,
      git_ref: forward.sha,
      latest_review: { ...report, id: TASK, reviewed_chapter_revision: 9, reviewed_git_ref: forward.sha }
    };
    await f.read();
    let requests = 0;
    f.server.body = () => (++requests === 1 ? latestBody.promise : readBody());
    const other = f.read(true).catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(requests).toBe(1);
    });
    f.server.draft = readDraft;
    pending.resolve(await readDraft());
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(f.paths.filter((p) => p === info)).toHaveLength(4);
      expect(requests).toBe(1);
    } finally {
      latestBody.resolve(await readBody());
    }
    expect(await other).toMatchObject(f.state.chapter);
    await send;
    expect(f.expectState("succeeded").result.revision).toBe(10);
    expect(f.posts).toHaveLength(1);
    expect(f.paths.filter((p) => p === history)).toHaveLength(2);
  });
  it("首发尚未取到令牌就离页，不失效已核实过的历史和章节", async () => {
    const f = fixture(),
      ready = await f.prepare();
    const wait = delayedRead<Response>();
    f.token.mockReturnValueOnce(wait.promise);
    const submit = f.controller.confirm(ready, decision, false);
    await vi.waitFor(() => {
      expect(f.token).toHaveBeenCalledOnce();
    });
    f.controller.dispose();
    wait.resolve(writerJson({ csrf_token: "obsolete" }));
    await submit;
    expect(f.posts).toEqual([]);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.client.getQueryState(versions)?.isInvalidated).toBe(false);
    expect(f.client.getQueryState(metadata)?.isInvalidated).toBe(false);
  });
  it("章节冲突后补读失败，分别保留原始错误和读取错误", async () => {
    const f = fixture(),
      ready = await f.prepare();
    f.server.revert = () => revertFailure("chapter.revision_conflict");
    f.server.info = stopped;
    await f.controller.confirm(ready, decision, false);
    expect(f.expectState("failed")).toMatchObject({
      error: { errorCode: "chapter.revision_conflict" },
      readError: { errorCode: "system.dependency_unavailable" }
    });
    expect(f.posts).toHaveLength(1);
    expect(f.release).toHaveBeenCalledOnce();
  });
});

it("#213 同源检查 回退后的审核高一版但仍为旧报告，不能宣布读回成功", async () => {
  const f = fixture(),
    ready = await f.prepare();
  const revert = f.server.revert;
  f.server.revert = async (input) => {
    const result = await revert(input);
    f.state.chapter = { ...current, revision: 10, git_ref: forward.sha };
    return result;
  };
  await f.controller.confirm(ready, decision, true);
  expect(f.controller.state.kind).toBe("refresh_failed");
  expect(f.posts).toHaveLength(1);
});
