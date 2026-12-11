/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证自动审核请求解析的来源、作用域、身份和冻结基线边界。
 */

import { describe, expect, it, vi } from "vitest";

import {
  autoReviewIdempotencyKey,
  autoReviewWorkItemToDispatch,
  resolveAutoReviewRequest
} from "@narrative-maestro/core";
import type { AutoReviewEventRecord, TenantDb } from "@narrative-maestro/core";
import { ReviewAutoRequestedV1Schema } from "../../packages/core/src/domain/auto-review-events.ts";

const TENANT = "018f0000-0000-7000-8000-000000000a01";
const USER = "018f0000-0000-7000-8000-000000000a02";
const PROJECT = "018f0000-0000-7000-8000-000000000a03";
const CHAPTER = "018f0000-0000-7000-8000-000000000a04";
const RULE = "018f0000-0000-7000-8000-000000000a05";
const REQUEST = "018f0000-0000-7000-8000-000000000a06";
const CAUSE = "018f0000-0000-7000-8000-000000000a07";
const TASK = "018f0000-0000-7000-8000-000000000a08";
const INTENT = "018f0000-0000-7000-8000-000000000a09";
const NOW = new Date("2026-12-01T00:00:00.000Z");
const ctx = { tenantId: TENANT, userId: USER };
const payload = {
  chapter_id: CHAPTER,
  chapter_revision: 3,
  git_ref: "abcdef123",
  round: "textual",
  source: "writer_generated",
  requested_by_user_id: USER,
  review_basis: {
    v: 1,
    rule_id: RULE,
    rule_revision: 2,
    detailed_outline: "旧版细纲",
    writing_constraints: { pov: "first" },
    hook_design: { author_intents: [{ id: INTENT, kind: "suspense", summary: "悬念" }] },
    author_intent_ids: [INTENT]
  }
};
const event: AutoReviewEventRecord = {
  eventId: REQUEST,
  tenantId: TENANT,
  projectId: PROJECT,
  streamId: `chapter:${CHAPTER}`,
  streamRevision: 2,
  kind: "review.auto_requested",
  kindVersion: 1,
  actorType: "system",
  actorId: null,
  entityRef: { kind: "chapter", id: CHAPTER },
  payload,
  causeEventId: CAUSE,
  gitRef: "abcdef123",
  traceId: null,
  createdAt: NOW
};
const cause: AutoReviewEventRecord = {
  ...event,
  eventId: CAUSE,
  streamRevision: 1,
  kind: "chapter.generated",
  actorType: "writer",
  actorId: USER,
  causeEventId: null,
  payload: {
    git_ref: "abcdef123",
    task_id: TASK,
    rule_id: RULE,
    rule_revision: 2,
    base_git_ref: null,
    content_hash: "a".repeat(64),
    change_size: 2
  }
};
const input = {
  requestId: REQUEST,
  chapterId: CHAPTER,
  chapterRevision: 3,
  gitRef: "abcdef123",
  round: "textual" as const,
  idempotencyKey: autoReviewIdempotencyKey(REQUEST)
};

function fixture(
  request: AutoReviewEventRecord = event,
  origin: AutoReviewEventRecord | null = cause,
  member = true,
  settlements: readonly AutoReviewEventRecord[] = [],
  currentChapter = { status: "REVIEWING", revision: 3, gitRef: "abcdef123" }
) {
  const find = vi.fn((id: string) => Promise.resolve(id.toLowerCase() === REQUEST ? request : origin));
  const db = {
    autoReviewProjection: { findLatestRequest: () => Promise.resolve(request) },
    eventStore: {
      findAutoReviewEventById: find,
      listAutoReviewSettlements: () => Promise.resolve(settlements)
    },
    tenantMembers: { isCurrentTenantMember: () => Promise.resolve(member) },
    projects: { findProjectById: () => Promise.resolve({ tenantId: TENANT, deletedAt: null }) },
    chapters: {
      findChapterById: () =>
        Promise.resolve({
          tenantId: TENANT,
          projectId: PROJECT,
          deletedAt: null,
          ...currentChapter
        })
    }
  } as unknown as TenantDb;
  return { db, find };
}

describe("自动审核 request 解析", () => {
  it("scan 与 wake 的工作项生成与受控 HTTP 相同的 command/key/hash", async () => {
    const item = {
      requestId: REQUEST,
      tenantId: TENANT,
      projectId: PROJECT,
      chapterId: CHAPTER,
      userId: USER,
      payload: ReviewAutoRequestedV1Schema.parse(payload)
    };
    const scan = autoReviewWorkItemToDispatch(item);
    const wake = autoReviewWorkItemToDispatch(item);
    expect(scan).toEqual(wake);
    const historicalPayload = {
      ...item.payload,
      chapter_id: CHAPTER.toUpperCase(),
      requested_by_user_id: USER.toUpperCase()
    };
    expect(
      autoReviewWorkItemToDispatch({ ...item, tenantId: TENANT.toUpperCase(), payload: historicalPayload })
    ).toEqual(scan);
    expect(scan).toEqual({
      tenantContext: ctx,
      command: {
        autoReviewRequestId: REQUEST,
        chapterId: CHAPTER,
        chapterRevision: 3,
        gitRef: "abcdef123",
        round: "textual"
      },
      commandContext: { operationType: "chapter.review", idempotencyKey: input.idempotencyKey }
    });
    const fromScan = await resolveAutoReviewRequest(scan.tenantContext, fixture().db, {
      requestId: scan.command.autoReviewRequestId,
      chapterId: scan.command.chapterId,
      chapterRevision: scan.command.chapterRevision,
      gitRef: scan.command.gitRef,
      round: scan.command.round,
      idempotencyKey: scan.commandContext.idempotencyKey
    });
    const fromHttp = await resolveAutoReviewRequest(ctx, fixture().db, input);
    const streamId = event.streamId.toUpperCase();
    const historical = await resolveAutoReviewRequest(
      ctx,
      fixture({ ...event, streamId, payload: historicalPayload }, { ...cause, streamId }).db,
      input
    );
    expect(historical).toMatchObject({
      chapterId: CHAPTER,
      userId: USER,
      streamId,
      payload: historicalPayload,
      requestHash: fromHttp.requestHash
    });
    expect(fromScan.requestHash).toBe(fromHttp.requestHash);
    expect(fromScan.idempotencyKey).toBe(fromHttp.idempotencyKey);
    expect(() => autoReviewWorkItemToDispatch({ ...item, userId: RULE })).toThrow();
    expect(() => autoReviewWorkItemToDispatch({ ...item, chapterId: RULE })).toThrow();
  });
  it("只消费持久化快照，规范化身份并冻结嵌套值", async () => {
    const { db } = fixture();
    const result = await resolveAutoReviewRequest(ctx, db, input);
    expect(result).toMatchObject({
      requestId: REQUEST,
      projectId: PROJECT,
      chapterId: CHAPTER,
      userId: USER
    });
    expect(result.payload.review_basis).toEqual(payload.review_basis);
    expect(Object.isFrozen(result.payload.review_basis.hook_design)).toBe(true);
    expect(result.requestHash).toMatch(/^[a-f0-9]{64}$/u);
    const uppercase = await resolveAutoReviewRequest(ctx, db, {
      ...input,
      requestId: REQUEST.toUpperCase(),
      chapterId: CHAPTER.toUpperCase()
    });
    expect(uppercase.requestHash).toBe(result.requestHash);
  });

  it("Writer 正文缩短时，负 change_size 的合法 generated 因果事实仍可解析", async () => {
    const shortened = { ...cause, payload: { ...(cause.payload as object), change_size: -15 } };
    await expect(resolveAutoReviewRequest(ctx, fixture(event, shortened).db, input)).resolves.toMatchObject({
      requestId: REQUEST
    });
  });

  it.each([
    ["错误事件 kind", { ...event, kind: "chapter.generated" }, cause, true],
    ["错误版本", { ...event, kindVersion: 2 }, cause, true],
    ["非 system actor", { ...event, actorType: "user" }, cause, true],
    ["system 夹带 actor", { ...event, actorId: USER }, cause, true],
    ["缺来源事件", { ...event, causeEventId: null }, cause, true],
    ["请求事件缺 git ref", { ...event, gitRef: null }, cause, true],
    ["请求事件 git ref 不符", { ...event, gitRef: "1234567" }, cause, true],
    ["错误章节实体", { ...event, entityRef: { kind: "chapter", id: RULE } }, cause, true],
    ["未知 payload 字段", { ...event, payload: { ...payload, prompt: "不允许" } }, cause, true],
    ["来源缺失", event, null, true],
    ["来源类型不符", event, { ...cause, kind: "chapter.reverted" }, true],
    [
      "来源 Rule 不符",
      event,
      { ...cause, payload: { ...(cause.payload as object), rule_id: CHAPTER } },
      true
    ],
    ["租户成员不符", event, cause, false]
  ] as const)("拒绝%s", async (_label, request, origin, member) => {
    const { db } = fixture(request, origin, member);
    await expect(resolveAutoReviewRequest(ctx, db, input)).rejects.toMatchObject({
      code: "review.auto_request_not_found",
      httpStatus: 404
    });
  });

  it.each([
    { ...input, chapterId: RULE },
    { ...input, chapterRevision: 4 },
    { ...input, gitRef: "1234567" },
    { ...input, idempotencyKey: autoReviewIdempotencyKey(CAUSE) }
  ])("请求条件不匹配时统一 404", async (candidate) => {
    await expect(resolveAutoReviewRequest(ctx, fixture().db, candidate)).rejects.toMatchObject({
      code: "review.auto_request_not_found"
    });
  });

  it("损坏或重复 settlement 不能借重放绕过校验", async () => {
    const bad = { ...event, kind: "review.auto_failed", kindVersion: 1, causeEventId: REQUEST, payload: {} };
    await expect(
      resolveAutoReviewRequest(ctx, fixture(event, cause, true, [bad]).db, input)
    ).rejects.toMatchObject({
      code: "review.auto_request_not_found"
    });
    await expect(
      resolveAutoReviewRequest(ctx, fixture(event, cause, true, [bad, bad]).db, input)
    ).rejects.toMatchObject({
      code: "review.auto_request_not_found"
    });
  });

  it.each([
    ["author_publish", "chapter.publish"],
    ["chapter_revert", "chapter.revert"]
  ] as const)("无变化重审的 %s 必须由匹配的用户重审事实触发", async (source, scope) => {
    const request = { ...event, payload: { ...payload, source } };
    const resubmitted: AutoReviewEventRecord = {
      ...cause,
      kind: "chapter.review_resubmitted",
      actorType: "user",
      payload: {
        chapter_id: CHAPTER,
        git_ref: "abcdef123",
        source,
        idempotency_key: `${scope}:${TASK}`
      }
    };
    await expect(
      resolveAutoReviewRequest(ctx, fixture(request, resubmitted).db, input)
    ).resolves.toMatchObject({
      requestId: REQUEST
    });
    const badPayloads = [
      {
        ...(resubmitted.payload as object),
        source: source === "author_publish" ? "chapter_revert" : "author_publish"
      },
      { ...(resubmitted.payload as object), chapter_id: RULE },
      { ...(resubmitted.payload as object), git_ref: "1234567" },
      { ...(resubmitted.payload as object), idempotency_key: `chapter.create:${TASK}` },
      { ...(resubmitted.payload as object), idempotency_key: `${scope}:not-a-uuid` },
      { ...(resubmitted.payload as object), content: "不允许" }
    ];
    for (const bad of badPayloads) {
      await expect(
        resolveAutoReviewRequest(ctx, fixture(request, { ...resubmitted, payload: bad }).db, input)
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
    }
  });

  it.each([
    ["author_publish", "chapter.publish", "chapter.published"],
    ["chapter_revert", "chapter.revert", "chapter.reverted"]
  ] as const)("%s 的版本事实必须携带该来源合法的命令 key", async (source, scope, kind) => {
    const request = { ...event, payload: { ...payload, source } };
    const published = {
      git_ref: "abcdef123",
      content_hash: "a".repeat(64),
      change_size: -2,
      idempotency_key: `${scope}:${TASK}`,
      commit_message: "提交"
    };
    const origin: AutoReviewEventRecord = {
      ...cause,
      kind,
      actorType: "user",
      payload:
        source === "chapter_revert"
          ? { ...published, target_sha: "1234567", from_git_ref: "7654321" }
          : published
    };
    await expect(resolveAutoReviewRequest(ctx, fixture(request, origin).db, input)).resolves.toMatchObject({
      requestId: REQUEST
    });
    for (const key of [`chapter.create:${TASK}`, `${scope}:not-a-uuid`]) {
      const invalid = { ...origin, payload: { ...(origin.payload as object), idempotency_key: key } };
      await expect(resolveAutoReviewRequest(ctx, fixture(request, invalid).db, input)).rejects.toMatchObject({
        code: "review.auto_request_not_found"
      });
    }
  });

  it("合法结算后章节已前进时，仍能解析原请求以供同 key 重放", async () => {
    const settled: AutoReviewEventRecord = {
      ...event,
      eventId: TASK,
      kind: "review.report_created",
      kindVersion: 3,
      streamRevision: 3,
      actorType: "reviewer",
      actorId: USER,
      causeEventId: REQUEST,
      payload: {
        auto_review_request_id: REQUEST,
        task_id: TASK,
        report_id: RULE,
        chapter_id: CHAPTER,
        reviewed_chapter_revision: 3,
        reviewed_git_ref: "abcdef123",
        reviewed_rule_id: RULE,
        reviewed_rule_revision: 2,
        reviewed_author_intent_ids: [INTENT.toUpperCase()],
        round: "textual",
        textual_issue_count: 0,
        structural_issue_count: 0,
        blocking_issue_count: 0,
        conclusion: "pass"
      }
    };
    const { db } = fixture(event, cause, true, [settled], {
      status: "USER_REVIEW",
      revision: 4,
      gitRef: "abcdef123"
    });
    await expect(resolveAutoReviewRequest(ctx, db, input)).resolves.toMatchObject({ requestId: REQUEST });
    const streamId = event.streamId.toUpperCase();
    const request = { ...event, streamId, streamRevision: 1001 };
    const origin = { ...cause, streamId, streamRevision: 1000 };
    for (const streamRevision of [1, 1002]) {
      await expect(
        resolveAutoReviewRequest(
          ctx,
          fixture(request, origin, true, [{ ...settled, streamRevision }]).db,
          input
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
    }
    await expect(
      resolveAutoReviewRequest(
        ctx,
        fixture(request, origin, true, [{ ...settled, streamId, streamRevision: 1002 }]).db,
        input
      )
    ).resolves.toMatchObject({ requestId: REQUEST });
    await expect(
      resolveAutoReviewRequest(ctx, fixture(event, cause, true, [{ ...settled, gitRef: null }]).db, input)
    ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
  });
});
