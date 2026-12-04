/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实 PostgreSQL 中验证自动审核请求的租户归属与冻结基线。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  autoReviewIdempotencyKey,
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  resolveAutoReviewRequest
} from "@narrative-maestro/core";
import type { DbClient, WithSystemTransaction, WithTenantTransaction } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
let withSystemTransaction: WithSystemTransaction;
let withTenantTransaction: WithTenantTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withSystemTransaction = tx.withSystemTransaction;
  withTenantTransaction = tx.withTenantTransaction;
});

afterAll(async () => {
  await client.close();
});

describe("自动审核 request 的真实 PG 解析", () => {
  it("Rule 后续变化不漂移原快照；跨成员、版本和 key 不匹配均拒绝", async () => {
    const userId = createUuidV7();
    const tenantId = createUuidV7();
    const projectId = createUuidV7();
    const volumeId = createUuidV7();
    const chapterId = createUuidV7();
    const ruleId = createUuidV7();
    const intentId = createUuidV7();
    const ctx = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@auto-request.test`})`;
    await withSystemTransaction((db) =>
      db.tenants.insertTenantWithOwner({ id: tenantId, name: "auto-request", ownerUserId: userId })
    );
    const basis = {
      v: 1 as const,
      rule_id: ruleId,
      rule_revision: 1,
      detailed_outline: "冻结细纲",
      writing_constraints: { voice: "第一人称" },
      hook_design: { author_intents: [{ id: intentId, kind: "suspense", summary: "伏笔" }] },
      author_intent_ids: [intentId]
    };
    const event = await withTenantTransaction(ctx, async (db) => {
      await db.projects.insertProject({
        id: projectId,
        tenantId,
        title: projectId,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false,
        monthlyCostLimitMicrounits: 30_000_000,
        gitRepoPath: `tests/${projectId}`
      });
      await db.volumes.insertVolume({
        id: volumeId,
        tenantId,
        projectId,
        volumeNumber: 1,
        title: "卷",
        goal: "",
        conflict: "",
        climax: "",
        hook: "",
        chapterRange: "[1,100001)",
        relatedPlotlines: [],
        metadata: {}
      });
      await db.rules.insertRule({
        id: ruleId,
        tenantId,
        projectId,
        volumeId,
        chapterNumber: 1,
        detailedOutline: basis.detailed_outline,
        writingConstraints: basis.writing_constraints,
        hookDesign: basis.hook_design
      });
      await db.chapters.insertChapter({
        id: chapterId,
        tenantId,
        projectId,
        volumeId,
        chapterNumber: 1,
        title: "章"
      });
      const cause = await db.eventStore.append({
        tenantId,
        projectId,
        kind: "chapter.generated",
        actorType: "writer",
        actorId: userId,
        entityRef: { kind: "chapter", id: chapterId },
        gitRef: "abcdef123",
        payload: {
          git_ref: "abcdef123",
          task_id: createUuidV7(),
          rule_id: ruleId,
          rule_revision: 1,
          base_git_ref: null,
          content_hash: "a".repeat(64),
          change_size: 2
        }
      });
      return db.eventStore.append({
        tenantId,
        projectId,
        kind: "review.auto_requested",
        actorType: "system",
        entityRef: { kind: "chapter", id: chapterId },
        causeEventId: cause.eventId,
        gitRef: "abcdef123",
        payload: {
          chapter_id: chapterId,
          chapter_revision: 3,
          git_ref: "abcdef123",
          round: "textual",
          source: "writer_generated",
          requested_by_user_id: userId,
          review_basis: basis
        }
      });
    });
    await client.system`
      update chapters set status = 'REVIEWING', revision = 3, git_ref = 'abcdef123' where id = ${chapterId}
    `;
    await withTenantTransaction(ctx, (db) =>
      db.rules.updateRule({ ruleId, expectedRevision: 1, detailedOutline: "之后的新细纲" })
    );
    const input = {
      requestId: event.eventId,
      chapterId,
      chapterRevision: 3,
      gitRef: "abcdef123",
      round: "textual" as const,
      idempotencyKey: autoReviewIdempotencyKey(event.eventId)
    };
    const resolved = await withTenantTransaction(ctx, (db) => {
      const forbiddenRules = new Proxy(db.rules, {
        get() {
          throw new Error("不得读取 current Rule");
        }
      });
      return resolveAutoReviewRequest(ctx, { ...db, rules: forbiddenRules }, input);
    });
    expect(resolved.payload.review_basis).toEqual(basis);
    expect(Object.isFrozen(resolved.payload.review_basis.writing_constraints)).toBe(true);
    for (const bad of [
      { ...input, chapterRevision: 4 },
      { ...input, gitRef: "1234567" },
      { ...input, idempotencyKey: autoReviewIdempotencyKey(createUuidV7()) }
    ]) {
      await expect(
        withTenantTransaction(ctx, (db) => resolveAutoReviewRequest(ctx, db, bad))
      ).rejects.toMatchObject({
        code: "review.auto_request_not_found"
      });
    }
    const outsider = { tenantId, userId: createUuidV7() };
    await expect(
      withTenantTransaction(outsider, (db) => resolveAutoReviewRequest(outsider, db, input))
    ).rejects.toMatchObject({
      code: "review.auto_request_not_found"
    });
    await client.system`update chapters set revision = 4 where id = ${chapterId}`;
    await expect(
      withTenantTransaction(ctx, (db) => resolveAutoReviewRequest(ctx, db, input))
    ).rejects.toMatchObject({
      code: "review.auto_request_not_found"
    });

    const resubmitted = await withTenantTransaction(ctx, async (db) => {
      const cause = await db.eventStore.append({
        tenantId,
        projectId,
        kind: "chapter.review_resubmitted",
        actorType: "user",
        actorId: userId,
        entityRef: { kind: "chapter", id: chapterId },
        gitRef: "abcdef123",
        payload: {
          chapter_id: chapterId,
          git_ref: "abcdef123",
          source: "author_publish",
          idempotency_key: `chapter.publish:${createUuidV7()}`
        }
      });
      return db.eventStore.append({
        tenantId,
        projectId,
        kind: "review.auto_requested",
        actorType: "system",
        entityRef: { kind: "chapter", id: chapterId },
        causeEventId: cause.eventId,
        gitRef: "abcdef123",
        payload: {
          chapter_id: chapterId,
          chapter_revision: 4,
          git_ref: "abcdef123",
          round: "textual",
          source: "author_publish",
          requested_by_user_id: userId,
          review_basis: basis
        }
      });
    });
    await expect(
      withTenantTransaction(ctx, (db) =>
        resolveAutoReviewRequest(ctx, db, {
          ...input,
          requestId: resubmitted.eventId,
          chapterRevision: 4,
          idempotencyKey: autoReviewIdempotencyKey(resubmitted.eventId)
        })
      )
    ).resolves.toMatchObject({
      requestId: resubmitted.eventId,
      payload: { source: "author_publish", review_basis: basis }
    });
  });
});
