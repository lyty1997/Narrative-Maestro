/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现用户章节审核决策的幂等状态迁移与审计事件链。
 */

import type { CommandContext, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome, TenantDb, WithIdempotentUnitOfWork } from "../db/transaction.ts";
import type { CreateChapterReviewDecisionCommand } from "../domain/commands.ts";
import type { ChapterRecord } from "../domain/records.ts";
import type { ReviewReportRecord } from "../domain/review-report.ts";
import { DomainError } from "../errors.ts";
import {
  chapterWriteInvariant,
  chapterRevisionConflict,
  type ChapterConflictCurrentMapper
} from "./chapter-conflict.ts";
import {
  chapterTransitionAllowed,
  requireOwningProject,
  requireVisibleChapter
} from "./chapter-service-support.ts";
import { computeRequestHash } from "./request-hash.ts";

const REVIEW_DECISION_OPERATION = "chapter.review.decision.create";

export interface ChapterReviewDecisionResult {
  readonly chapter: ChapterRecord;
  readonly latestReview: ReviewReportRecord;
}

export interface ChapterReviewDecisionDeps {
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toChapterReviewDecisionSnapshot: (result: ChapterReviewDecisionResult) => unknown;
}

export interface ChapterReviewDecisionMethods {
  createReviewDecision(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateChapterReviewDecisionCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterReviewDecisionResult>>;
}

function reportNotFound(command: Readonly<CreateChapterReviewDecisionCommand>): DomainError {
  return new DomainError("review.report_not_found", {
    params: { chapter_id: command.chapterId, review_report_id: command.reviewReportId }
  });
}

function reportStale(command: Readonly<CreateChapterReviewDecisionCommand>): DomainError {
  return new DomainError("review.report_stale", {
    params: { chapter_id: command.chapterId, review_report_id: command.reviewReportId }
  });
}

async function requireDecisionReport(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  chapter: Readonly<ChapterRecord>,
  command: Readonly<CreateChapterReviewDecisionCommand>
): Promise<ReviewReportRecord> {
  const report = await tx.reviewReports.lockReportForReviewDecision(command.reviewReportId);
  if (
    report?.tenantId !== ctx.tenantId ||
    report.projectId !== chapter.projectId ||
    report.chapterId !== chapter.id
  ) {
    throw reportNotFound(command);
  }

  const latest = await tx.reviewReports.findLatestByChapter(chapter.projectId, chapter.id);
  if (latest === null) {
    throw chapterWriteInvariant(
      `审核报告按 ID 可见但章节最新报告查询为空：chapter=${chapter.id}, report=${report.id}`
    );
  }
  if (latest.id !== report.id || report.reviewedGitRef !== chapter.gitRef) {
    throw reportStale(command);
  }
  return report;
}

async function appendDecisionEvents(args: {
  readonly tx: TenantDb;
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly command: CreateChapterReviewDecisionCommand;
  readonly before: ChapterRecord;
  readonly after: ChapterRecord;
}): Promise<void> {
  const { tx, ctx, requestContext, command, before, after } = args;
  const userDecision = await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: before.projectId,
    kind: "review.user_decided",
    actorType: "user",
    actorId: ctx.userId,
    entityRef: { kind: "chapter", id: before.id },
    payload: {
      chapter_id: before.id,
      review_report_id: command.reviewReportId,
      decision: command.decision,
      before_chapter_revision: before.revision,
      after_chapter_revision: after.revision,
      ...(command.reason === undefined ? {} : { reason: command.reason })
    },
    ...(before.gitRef === null ? {} : { gitRef: before.gitRef }),
    traceId: requestContext.traceId
  });

  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: before.projectId,
    kind: "chapter.status_changed",
    actorType: "user",
    actorId: ctx.userId,
    entityRef: { kind: "chapter", id: before.id },
    payload: {
      from_status: before.status,
      to_status: after.status,
      before_revision: before.revision,
      after_revision: after.revision
    },
    causeEventId: userDecision.eventId,
    ...(before.gitRef === null ? {} : { gitRef: before.gitRef }),
    traceId: requestContext.traceId
  });

  if (command.decision === "APPROVED") {
    await tx.eventStore.append({
      tenantId: ctx.tenantId,
      projectId: before.projectId,
      kind: "chapter.approved",
      actorType: "user",
      actorId: ctx.userId,
      entityRef: { kind: "chapter", id: before.id },
      payload: { review_report_id: command.reviewReportId },
      causeEventId: userDecision.eventId,
      ...(before.gitRef === null ? {} : { gitRef: before.gitRef }),
      traceId: requestContext.traceId
    });
  }
}

export function createChapterReviewDecision(
  deps: Readonly<ChapterReviewDecisionDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<CreateChapterReviewDecisionCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterReviewDecisionResult>> {
  if (opts.operationType !== REVIEW_DECISION_OPERATION) {
    throw new DomainError("request.invalid_idempotency_key", {
      message: `章节审核决策要求 operation_type=${REVIEW_DECISION_OPERATION}`
    });
  }
  const requestHash = computeRequestHash(opts.operationType, {
    ...command,
    reason: command.reason ?? null
  });

  return deps.withIdempotentUnitOfWork(
    ctx,
    {
      operationType: opts.operationType,
      idempotencyKey: opts.idempotencyKey,
      requestHash,
      successStatus: 200,
      resourceType: "chapter",
      resourceIdOf: (result) => result.chapter.id,
      toSnapshot: deps.toChapterReviewDecisionSnapshot
    },
    async (tx) => {
      // 事件外键也会锁作品。先按确认安排的顺序保住作品，再锁章并以锁后状态作决定。
      const visible = await requireVisibleChapter(tx, command.chapterId);
      await requireOwningProject(tx, visible.projectId, command.chapterId, "share");
      const before = await tx.chapters.lockChapterForReviewDecision(command.chapterId);
      if (before?.projectId !== visible.projectId) {
        throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
      }

      // 锁内错误优先级是公开 ABI：revision 漂移必须先于状态或报告错误返回。
      if (before.revision !== command.chapterRevision) {
        throw await chapterRevisionConflict(
          deps.toChapterConflictCurrent,
          ctx,
          tx,
          before,
          command.chapterRevision
        );
      }
      if (before.status !== "USER_REVIEW" || !chapterTransitionAllowed(before.status, command.decision)) {
        throw new DomainError("chapter.invalid_transition", {
          params: { from_status: before.status, to_status: command.decision }
        });
      }

      const report = await requireDecisionReport(tx, ctx, before, command);
      // REVISING 是下一次 Writer claim 的待命态，必须与 null 子状态一起原子落库；
      // 不能只改主状态后留下 REVIEWING/USER_REVIEW 继承来的 done。
      const targetDraftSubstate = command.decision === "REVISING" ? null : before.draftSubstate;
      const after = await tx.chapters.transitionChapterState({
        chapterId: before.id,
        fromStatus: "USER_REVIEW",
        fromDraftSubstate: before.draftSubstate,
        toStatus: command.decision,
        toDraftSubstate: targetDraftSubstate,
        expectedRevision: before.revision,
        expectedGitRef: before.gitRef
      });
      if (after === null) {
        throw chapterWriteInvariant(
          `审核决策持有章节行锁后状态更新仍未命中：chapter=${before.id}, revision=${String(before.revision)}`
        );
      }

      await appendDecisionEvents({ tx, ctx, requestContext, command, before, after });
      return { chapter: after, latestReview: report };
    }
  );
}
