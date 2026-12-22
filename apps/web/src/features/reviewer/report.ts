/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按章节归属和正式版本投影只读审核报告，保留审核时的规则和创作意图依据。
 */

import {
  ChapterResourceSchema,
  type ReviewReportSummary,
  type TextualReviewDimension,
  type WireReviewConclusion,
  type WireReviewSeverity
} from "@narrative-maestro/shared";

export interface ReviewRoute {
  readonly projectId: string;
  readonly chapterId: string;
}

type ReviewBasis =
  | { readonly kind: "legacy"; readonly message: "旧报告没有记录当时审核的版本。" }
  | {
      readonly kind: "recorded";
      readonly ruleId: string;
      readonly revision: number;
      readonly intentIds: readonly string[];
    };

interface ReviewGroup {
  readonly dimension: TextualReviewDimension;
  readonly issues: readonly Readonly<{ severity: WireReviewSeverity; summary: string }>[];
}

export type ReviewPresentation =
  | { readonly kind: "hidden" }
  | { readonly kind: "unavailable"; readonly reason: "invalid" | "missing" | "version_changed" }
  | {
      readonly kind: "visible";
      readonly reportId: string;
      readonly reviewedRevision: number;
      readonly reviewedGitRef: string;
      readonly basis: ReviewBasis;
      readonly conclusion: WireReviewConclusion;
      readonly groups: readonly ReviewGroup[];
    };

const DIMENSIONS = ["style", "character_behavior", "consistency_textual"] as const;
const ORDER = { blocking: 0, major: 1, minor: 2 } satisfies Record<WireReviewSeverity, number>;
const INVALID = Object.freeze({ kind: "unavailable", reason: "invalid" } as const);

function reportBasis(report: ReviewReportSummary): ReviewBasis {
  const {
    reviewed_rule_id: ruleId,
    reviewed_rule_revision: revision,
    reviewed_author_intent_ids: intentIds
  } = report;
  // 共享 schema 拒绝部分缺失。历史报告不能借用此刻的规则去解释过去的审核。
  if (ruleId === undefined || revision === undefined || intentIds === undefined)
    return Object.freeze({ kind: "legacy", message: "旧报告没有记录当时审核的版本。" } as const);
  return Object.freeze({ kind: "recorded", ruleId, revision, intentIds: Object.freeze(intentIds) } as const);
}

/** 只读报告可以在正文读取失败时展示。这里不产生决定权限或回调。 */
export function presentReview(route: ReviewRoute, value: unknown): ReviewPresentation {
  const parsed = ChapterResourceSchema.safeParse(value);
  if (!parsed.success) return INVALID;
  const chapter = parsed.data;
  if (chapter.project_id.toLowerCase() !== route.projectId || chapter.id.toLowerCase() !== route.chapterId)
    return INVALID;
  if (chapter.status !== "USER_REVIEW") return Object.freeze({ kind: "hidden" } as const);
  const report = chapter.latest_review;
  if (!report) return Object.freeze({ kind: "unavailable", reason: "missing" } as const);
  if (report.chapter_id.toLowerCase() !== route.chapterId || chapter.git_ref === null) return INVALID;
  // 审核完成本身会推进章节 revision。仅在双方版本可核实、同章时解释为正文换版。
  if (report.reviewed_git_ref !== chapter.git_ref)
    return Object.freeze({ kind: "unavailable", reason: "version_changed" } as const);

  const groups = DIMENSIONS.map((dimension) => {
    const issues = report.issues
      .filter((issue) => issue.dimension === dimension)
      .sort((a, b) => ORDER[a.severity] - ORDER[b.severity])
      .map(({ severity, summary }) => Object.freeze({ severity, summary }));
    return Object.freeze({ dimension, issues: Object.freeze(issues) });
  });
  return Object.freeze({
    kind: "visible",
    reportId: report.id,
    reviewedRevision: report.reviewed_chapter_revision,
    reviewedGitRef: report.reviewed_git_ref,
    conclusion: report.conclusion,
    basis: reportBasis(report),
    groups: Object.freeze(groups)
  } as const);
}
