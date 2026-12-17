/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：跨真实文件、版本登记、决定事件与工作台复核当前批准归属。
 */

import { expect, it } from "vitest";
import type {
  ChapterId,
  ChapterService,
  DbClient,
  ProjectId,
  TenantContext,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 as uuid, type OperationType } from "@narrative-maestro/shared";
import { chapterWorkbenchToResource } from "../../apps/api/src/lib/wire/chapter-mapper.ts";

interface Fixture {
  readonly ctx: TenantContext;
  readonly projectId: ProjectId;
  readonly chapterId: ChapterId;
  readonly client: DbClient;
  readonly chapterService: ChapterService;
  readonly withTenantTransaction: WithTenantTransaction;
  readonly seedDraft: (text: string, revision: number) => Promise<number>;
}
const request = () => ({ requestId: uuid(), traceId: uuid(), startedAt: new Date() });
const key = (operationType: OperationType) => ({
  operationType,
  idempotencyKey: operationType + ":" + uuid()
});
const oldText = "渡口。\n师父已死。  \n";
const newText = "渡口。\n师父获救。🔑  \n";

// 先在未批准时生成真实文件，再回放旧库各时点。不得要求新写入命令覆盖已经批准的版本。
async function createHistory({ ctx, chapterId, chapterService: service, seedDraft }: Fixture) {
  const publish = async (text: string) => {
    const before = await service.getChapter(ctx, chapterId);
    const draftRevision = await seedDraft(text, before.draftRevision);
    const published = await service.publish(
      ctx,
      request(),
      {
        chapterId,
        chapterRevision: before.revision,
        draftRevision,
        baseGitRef: before.gitRef,
        submitForReview: false,
        commitMessage: "[author] edit: 渡口"
      },
      key("chapter.publish")
    );
    if (published.replayed) throw new Error("首次写入不应重放");
    return published.result;
  };
  const a = await publish(oldText),
    b = await publish(newText);
  const reverted = await service.revert(
    ctx,
    request(),
    {
      chapterId,
      chapterRevision: b.chapter.revision,
      targetSha: a.version.gitRef,
      submitForReview: false,
      commitMessage: "[author] revert: 渡口原结局"
    },
    key("chapter.revert")
  );
  if (reverted.replayed) throw new Error("首次回退不应重放");
  return { a: a.version, b: b.version, bRevision: b.chapter.revision, c: reverted.result.version };
}

export function defineCurrentApprovalHistory(open: () => Promise<Fixture>): void {
  it.each(["direct", "imported"] as const)(
    "#374 由 %s 的 A 经审后批准 B 再恢复原文 C，三版不互借批准",
    async (mode) => {
      const f = await open();
      const { ctx, projectId, chapterId, chapterService: service, client, withTenantTransaction } = f;
      const { a, b, bRevision, c } = await createHistory(f);
      const read = async () => chapterWorkbenchToResource(await service.getWorkbench(ctx, chapterId));
      const switchTo = async (ref: string) =>
        client.system`update chapters set git_ref=${ref},revision=revision+1,status='APPROVED' where id=${chapterId}`;
      const content = async () => (await service.getChapterWithContent(ctx, chapterId)).content;
      expect(new Set([a.gitRef, b.gitRef, c.gitRef]).size).toBe(3);
      await switchTo(a.gitRef);
      const start = await read();
      expect(start).toMatchObject({
        current_version_id: a.id,
        approval: null,
        pending_reason: "not_approved"
      });
      const decision = uuid();
      await client.system`insert into chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
 values(${decision},${ctx.tenantId},${projectId},${chapterId},${ctx.userId},${a.id},${a.gitRef},${mode})`;
      const approvedA = {
        current_version_id: a.id,
        approval: { id: decision, mode, version_id: a.id },
        pending_reason: null
      };
      expect(await read()).toMatchObject(approvedA);
      expect(await content()).toBe(oldText);
      await service.saveDraft(ctx, {
        chapterId,
        draftContentTemp: newText,
        expectedRevision: start.chapter_revision,
        expectedDraftRevision: start.draft.draft_revision,
        expectedBaseGitRef: a.gitRef,
        draftSessionId: uuid()
      });
      const draft = (await read()).draft;
      expect(draft).toMatchObject({ draft_content_temp: newText, draft_base_git_ref: a.gitRef });
      expect(await read()).toMatchObject({ ...approvedA, draft });
      const ruleId = (await service.getChapterDetail(ctx, chapterId)).latestReview?.reviewedRuleId;
      if (!ruleId) throw new Error("缺少安排原件");
      const report = await withTenantTransaction(ctx, (db) =>
        db.reviewReports.insertReport({
          id: uuid(),
          tenantId: ctx.tenantId,
          projectId,
          chapterId,
          reviewedChapterRevision: bRevision,
          reviewedGitRef: b.gitRef,
          reviewedRuleId: ruleId,
          reviewedRuleRevision: 1,
          reviewedAuthorIntentIds: [],
          conclusion: "pass",
          overallRecommendation: "continue",
          issues: []
        })
      );
      expect(await read()).toMatchObject({ ...approvedA, draft, report: null });
      await switchTo(b.gitRef);
      const pending = {
        current_version_id: b.id,
        approval: null,
        pending_reason: "not_approved",
        report: { id: report.id },
        draft
      };
      expect(await read()).toMatchObject(pending);
      expect(await content()).toBe(newText);
      expect((await service.getVersion(ctx, chapterId, a.gitRef)).content).toBe(oldText);
      expect(await read()).toMatchObject(pending);
      await client.system`update chapters set status='USER_REVIEW',revision=revision+1 where id=${chapterId}`;
      const opts = key("chapter.review.decision.create");
      const command = {
        chapterId,
        chapterRevision: (await read()).chapter_revision,
        decision: "APPROVED" as const,
        reviewReportId: report.id
      };
      expect((await service.createReviewDecision(ctx, request(), command, opts)).replayed).toBe(false);
      const reviewed = await read();
      expect(reviewed).toMatchObject({
        ...pending,
        approval: { mode: "reviewed", version_id: b.id, review_report_id: report.id },
        pending_reason: null
      });
      await switchTo(c.gitRef);
      expect((await service.createReviewDecision(ctx, request(), command, opts)).replayed).toBe(true);
      expect(await read()).toMatchObject({
        current_version_id: c.id,
        approval: null,
        report: null,
        pending_reason: "not_approved",
        draft
      });
      expect(await content()).toBe(oldText);
      expect((await service.getVersion(ctx, chapterId, b.gitRef)).content).toBe(newText);
      await expect(service.getWorkbench({ ...ctx, userId: uuid() }, chapterId)).rejects.toMatchObject({
        code: "chapter.not_found"
      });
      if (!reviewed.approval) throw new Error("缺少审后批准原件");
      const invalidation = uuid();
      await switchTo(b.gitRef);
      expect((await read()).approval).toEqual(reviewed.approval);
      await client.system`insert into chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode,invalidates_id)
        values(${invalidation},${ctx.tenantId},${projectId},${chapterId},${ctx.userId},${b.id},${b.gitRef},'invalidated',${reviewed.approval.id})`;
      expect(await read()).toMatchObject({ ...pending, pending_reason: "invalidated" });
      expect(await content()).toBe(newText);
      const rows =
        await client.system`select id,version_id,mode,review_report_id from chapter_decisions where chapter_id=${chapterId} order by created_at,id`;
      expect([...rows]).toEqual([
        { id: decision, version_id: a.id, mode, review_report_id: null },
        { id: reviewed.approval.id, version_id: b.id, mode: "reviewed", review_report_id: report.id },
        { id: invalidation, version_id: b.id, mode: "invalidated", review_report_id: null }
      ]);
    }
  );
}
