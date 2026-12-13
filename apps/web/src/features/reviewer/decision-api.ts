/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从作者已确认的正文与报告冻结决定请求，并核对首次及重放响应。
 */

import {
  ChapterResourceSchema,
  ReviewDecisionCreateRequestSchema,
  UuidSchema,
  createUuidV7,
  type ReviewDecision,
  type ReviewDecisionCreateRequest
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestGuard } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import type { ChapterRoute } from "../chapters/use-chapter-detail.ts";

const decisionEndpoint = defineEndpoint({
  method: "POST",
  path: ({ chapter_id }) => `/api/v1/chapters/${encodeURIComponent(chapter_id)}/review-decisions`,
  requestSchema: z.strictObject({
    chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    body: ReviewDecisionCreateRequestSchema
  }),
  body: ({ body }) => body,
  responseSchema: ChapterResourceSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export interface DecisionTarget extends ChapterRoute {
  readonly revision: number;
  readonly gitRef: string;
  readonly reportId: string;
}

export interface DecisionOperation extends DecisionTarget {
  readonly body: Readonly<Omit<ReviewDecisionCreateRequest, "reason">>;
  readonly identity: Readonly<{ traceId: string; idempotencyKey: IdempotencyKey }>;
}

export function freezeDecision(target: DecisionTarget, decision: ReviewDecision): DecisionOperation {
  const body = Object.freeze({
    chapter_revision: target.revision,
    review_report_id: target.reportId,
    decision
  });
  ReviewDecisionCreateRequestSchema.parse(body);
  return Object.freeze({
    projectId: target.projectId,
    chapterId: target.chapterId,
    revision: target.revision,
    gitRef: target.gitRef,
    reportId: target.reportId,
    body,
    identity: Object.freeze({
      idempotencyKey: createIdempotencyKey("chapter.review.decision.create"),
      traceId: createUuidV7()
    })
  });
}

export class DecisionResponseError extends Error {
  override readonly name = "DecisionResponseError";
}

/** 冻结响应只能证明该决定的结果，界面必须再读取当前章节。 */
export async function sendDecision(
  operation: DecisionOperation,
  signal: AbortSignal,
  assertActive: RequestGuard
): Promise<void> {
  const { data } = await requestJson(decisionEndpoint, {
    input: { chapter_id: operation.chapterId, body: operation.body },
    context: { ...operation.identity, signal },
    assertActive
  });
  const report = data.latest_review;
  if (
    data.project_id.toLowerCase() !== operation.projectId ||
    data.id.toLowerCase() !== operation.chapterId ||
    data.status !== operation.body.decision ||
    data.revision !== operation.revision + 1 ||
    data.git_ref !== operation.gitRef ||
    report?.chapter_id.toLowerCase() !== operation.chapterId ||
    report.id.toLowerCase() !== operation.reportId ||
    report.reviewed_git_ref !== operation.gitRef
  )
    throw new DecisionResponseError("审核决定响应与本次操作不一致。");
}
