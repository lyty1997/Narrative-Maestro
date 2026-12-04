/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一验证自动审核请求的成功或失败结算事实。
 */
import { z } from "zod";
import { UuidSchema, type ErrorCode, type ErrorParams } from "@narrative-maestro/shared";

import { ReviewAutoFailedV1Schema, ReviewReportCreatedV3Schema } from "./auto-review-events.ts";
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
