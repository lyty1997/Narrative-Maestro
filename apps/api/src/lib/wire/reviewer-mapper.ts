/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 Reviewer 完整内部报告确定性投影为 M1 textual wire 摘要。
 */

import { ReviewReportRecordSchema, type ReviewReportRecord } from "@narrative-maestro/core";
import {
  ReviewReportSummarySchema,
  TextualReviewDimensionSchema,
  mapInternalReviewConclusionToWire,
  mapInternalReviewSeverityToWire,
  type ReviewReportSummary
} from "@narrative-maestro/shared";

/** internal→wire 映射没有 fallback；结构轮问题进入 M1 textual 响应时必须 fail closed。 */
export function reviewReportRecordToSummary(value: Readonly<ReviewReportRecord>): ReviewReportSummary {
  const report = ReviewReportRecordSchema.parse(value);
  return ReviewReportSummarySchema.parse({
    id: report.id,
    chapter_id: report.chapterId,
    reviewed_chapter_revision: report.reviewedChapterRevision,
    reviewed_git_ref: report.reviewedGitRef,
    ...(report.reviewedRuleId !== null &&
    report.reviewedRuleRevision !== null &&
    report.reviewedAuthorIntentIds !== null
      ? {
          reviewed_rule_id: report.reviewedRuleId,
          reviewed_rule_revision: report.reviewedRuleRevision,
          reviewed_author_intent_ids: report.reviewedAuthorIntentIds
        }
      : {}),
    round: "textual",
    conclusion: mapInternalReviewConclusionToWire(report.conclusion),
    issues: report.issues.map((issue) => ({
      dimension: TextualReviewDimensionSchema.parse(issue.dimension),
      severity: mapInternalReviewSeverityToWire(issue.severity),
      summary: issue.summary
    })),
    created_at: report.createdAt.toISOString()
  });
}
