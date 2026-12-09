/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一验证自动审核请求的成功或失败结算事实。
 */
import { z } from "zod";
import { PostgresTextSchema, UuidSchema, type ErrorCode, type ErrorParams } from "@narrative-maestro/shared";

import {
  ChapterReviewResubmittedV1Schema,
  ReviewAutoRequestedV1Schema,
  ReviewAutoFailedV1Schema,
  ReviewReportCreatedV3Schema
} from "./auto-review-events.ts";
import type { ReviewAutoRequestedV1 } from "./auto-review-events.ts";

export interface ReviewSettlementEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly streamId: string;
  readonly streamRevision: number;
  readonly kind: string;
  readonly kindVersion: number;
  readonly actorType: string | null;
  readonly actorId: string | null;
  readonly entityRef: unknown;
  readonly payload: unknown;
  readonly causeEventId: string | null;
  readonly gitRef: string | null;
}

export type ReviewSettlement =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "report"; readonly taskId: string; readonly reportId: string }
  | {
      readonly kind: "failed";
      readonly taskId: string;
      readonly errorCode: ErrorCode;
      readonly params: ErrorParams;
    };

export function sameReviewId(left: string | null, right: string): boolean {
  return left !== null && left.toLowerCase() === right.toLowerCase();
}

const ChapterEntitySchema = z.object({ kind: z.literal("chapter"), id: UuidSchema }).strict();

export function isReviewChapterEvent(event: Readonly<ReviewSettlementEvent>, chapterId: string): boolean {
  const entity = ChapterEntitySchema.safeParse(event.entityRef);
  return (
    entity.success &&
    sameReviewId(entity.data.id, chapterId) &&
    event.streamId.toLowerCase() === `chapter:${chapterId.toLowerCase()}`
  );
}

/** 请求本身的事件身份与载荷由扫描、租户解析和升级预检共同验证。 */
export function parseAutoReviewRequestEvent(
  event: Readonly<ReviewSettlementEvent>
): ReviewAutoRequestedV1 | null {
  const parsed = ReviewAutoRequestedV1Schema.safeParse(event.payload);
  if (
    !parsed.success ||
    event.kind !== "review.auto_requested" ||
    event.kindVersion !== 1 ||
    event.actorType !== "system" ||
    event.actorId !== null ||
    event.causeEventId === null ||
    event.gitRef !== parsed.data.git_ref ||
    !isReviewChapterEvent(event, parsed.data.chapter_id)
  )
    return null;
  return parsed.data;
}

const GitRefSchema = PostgresTextSchema.min(7).max(64);
const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
const BaseCauseSchema = {
  git_ref: GitRefSchema,
  content_hash: z.string().regex(/^[a-f0-9]{64}$/u),
  // 正文长度差可为负数；恢复复用时为 null。三种 source 共用同一事实语义。
  change_size: z.number().nullable()
};
const GeneratedCauseSchema = z
  .object({
    ...BaseCauseSchema,
    task_id: UuidSchema,
    rule_id: UuidSchema,
    rule_revision: RevisionSchema,
    base_git_ref: GitRefSchema.nullable()
  })
  .strict();
const PublishedCauseSchema = z
  .object({
    ...BaseCauseSchema,
    idempotency_key: PostgresTextSchema.min(1),
    commit_message: PostgresTextSchema.min(1)
  })
  .strict();
const RevertedCauseSchema = PublishedCauseSchema.extend({
  target_sha: GitRefSchema,
  from_git_ref: GitRefSchema.nullable()
}).strict();

export function validAutoReviewCause(
  request: Readonly<ReviewSettlementEvent>,
  cause: Readonly<ReviewSettlementEvent>,
  payload: Readonly<ReviewAutoRequestedV1>
): boolean {
  if (
    !sameReviewId(request.causeEventId, cause.eventId) ||
    cause.kindVersion !== 1 ||
    !sameReviewId(cause.tenantId, request.tenantId) ||
    !sameReviewId(cause.projectId, request.projectId) ||
    !isReviewChapterEvent(cause, payload.chapter_id) ||
    cause.streamId !== request.streamId ||
    cause.streamRevision >= request.streamRevision ||
    cause.gitRef !== payload.git_ref ||
    !sameReviewId(cause.actorId, payload.requested_by_user_id)
  )
    return false;
  if (payload.source === "writer_generated") {
    const parsed = GeneratedCauseSchema.safeParse(cause.payload);
    return (
      cause.kind === "chapter.generated" &&
      cause.actorType === "writer" &&
      parsed.success &&
      parsed.data.git_ref === payload.git_ref &&
      sameReviewId(parsed.data.rule_id, payload.review_basis.rule_id) &&
      parsed.data.rule_revision === payload.review_basis.rule_revision
    );
  }
  if (cause.kind === "chapter.review_resubmitted") {
    const parsed = ChapterReviewResubmittedV1Schema.safeParse(cause.payload);
    return (
      cause.actorType === "user" &&
      parsed.success &&
      parsed.data.source === payload.source &&
      parsed.data.git_ref === payload.git_ref &&
      sameReviewId(parsed.data.chapter_id, payload.chapter_id)
    );
  }
  const parsed =
    payload.source === "author_publish"
      ? PublishedCauseSchema.safeParse(cause.payload)
      : RevertedCauseSchema.safeParse(cause.payload);
  const operationPrefix = payload.source === "author_publish" ? "chapter.publish:" : "chapter.revert:";
  return (
    cause.kind === (payload.source === "author_publish" ? "chapter.published" : "chapter.reverted") &&
    cause.actorType === "user" &&
    parsed.success &&
    parsed.data.git_ref === payload.git_ref &&
    parsed.data.idempotency_key.startsWith(operationPrefix) &&
    UuidSchema.safeParse(parsed.data.idempotency_key.slice(operationPrefix.length)).success
  );
}

/** 唯一的完整结算校验；扫描和 tenant resolver 不得各自猜测成功条件。 */
export function classifyReviewSettlement(
  request: Readonly<ReviewSettlementEvent>,
  payload: Readonly<ReviewAutoRequestedV1>,
  settlements: readonly Readonly<ReviewSettlementEvent>[]
): ReviewSettlement {
  if (settlements.length === 0) return { kind: "none" };
  const settlement = settlements[0];
  if (settlements.length !== 1 || settlement === undefined) return { kind: "invalid" };
  if (
    !sameReviewId(settlement.tenantId, request.tenantId) ||
    !sameReviewId(settlement.projectId, request.projectId) ||
    !sameReviewId(settlement.causeEventId, request.eventId) ||
    !isReviewChapterEvent(settlement, payload.chapter_id) ||
    settlement.streamId !== request.streamId ||
    settlement.streamRevision <= request.streamRevision ||
    settlement.actorType !== "reviewer" ||
    !sameReviewId(settlement.actorId, payload.requested_by_user_id) ||
    settlement.gitRef !== payload.git_ref
  )
    return { kind: "invalid" };

  if (settlement.kind === "review.report_created") {
    const report = ReviewReportCreatedV3Schema.safeParse(settlement.payload);
    if (
      settlement.kindVersion !== 3 ||
      !report.success ||
      !sameReviewId(report.data.auto_review_request_id, request.eventId) ||
      !sameReviewId(report.data.chapter_id, payload.chapter_id) ||
      report.data.reviewed_chapter_revision !== payload.chapter_revision ||
      report.data.reviewed_git_ref !== payload.git_ref ||
      !sameReviewId(report.data.reviewed_rule_id, payload.review_basis.rule_id) ||
      report.data.reviewed_rule_revision !== payload.review_basis.rule_revision ||
      report.data.reviewed_author_intent_ids.length !== payload.review_basis.author_intent_ids.length ||
      report.data.reviewed_author_intent_ids.some(
        (id, index) => !sameReviewId(payload.review_basis.author_intent_ids[index] ?? null, id)
      )
    )
      return { kind: "invalid" };
    return { kind: "report", taskId: report.data.task_id, reportId: report.data.report_id };
  }
  const failed = ReviewAutoFailedV1Schema.safeParse(settlement.payload);
  if (
    settlement.kind !== "review.auto_failed" ||
    settlement.kindVersion !== 1 ||
    !failed.success ||
    !sameReviewId(failed.data.auto_review_request_id, request.eventId) ||
    !sameReviewId(failed.data.chapter_id, payload.chapter_id)
  )
    return { kind: "invalid" };
  return {
    kind: "failed",
    taskId: failed.data.task_id,
    errorCode: failed.data.error_code,
    params: failed.data.params
  };
}

/** 扫描、工作集维护和迁移共用同一套请求及结算事实校验。 */
export function classifyAutoReviewFacts(
  request: Readonly<ReviewSettlementEvent>,
  cause: Readonly<ReviewSettlementEvent> | null | undefined,
  settlements: readonly Readonly<ReviewSettlementEvent>[],
  projectExists: boolean
):
  | { readonly kind: "invalid_request" }
  | { readonly kind: "invalid_settlement" }
  | { readonly kind: "unsettled"; readonly payload: ReviewAutoRequestedV1 }
  | { readonly kind: "settled"; readonly payload: ReviewAutoRequestedV1 } {
  const payload = parseAutoReviewRequestEvent(request);
  if (!payload || !cause || !projectExists || !validAutoReviewCause(request, cause, payload))
    return { kind: "invalid_request" };
  const settlement = classifyReviewSettlement(request, payload, settlements);
  if (settlement.kind === "invalid") return { kind: "invalid_settlement" };
  return { kind: settlement.kind === "none" ? "unsettled" : "settled", payload };
}
