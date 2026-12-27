/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分别校验当前正式版、工作稿、作者决定和送审事实，拒绝跨版混用。
 */

import { z } from "zod";
import { IsoDateSchema, UuidSchema } from "./common.ts";
import { DraftResourceSchema, GitRefSchema, ReviewReportSummarySchema } from "./chapters.ts";
import { type AutoReviewSummary, AutoReviewSummarySchema } from "./review-basis.ts";

const Revision = z.number().int().positive().max(2147483647);
const Approval = z
  .strictObject({
    id: UuidSchema,
    mode: z.enum(["reviewed", "direct", "imported"]),
    version_id: UuidSchema,
    review_report_id: UuidSchema.nullable(),
    decided_at: IsoDateSchema
  })
  .refine((item) => (item.mode === "reviewed") === (item.review_report_id !== null));
const Unresolved = z.enum(["legacy_review", "review_failed"]);
export function unresolvedReviewChecks(review: AutoReviewSummary | null): z.infer<typeof Unresolved>[] {
  if (review?.status === "legacy_unresolved") return ["legacy_review"];
  if (review?.status === "failed") return ["review_failed"];
  return [];
}
const lastAdoption = z.strictObject({
  adoption_id: UuidSchema,
  before_version_id: UuidSchema,
  chapter_revision: Revision,
  draft_revision: Revision.min(2)
});
export const LastAdoptionSchema = z.union([
  lastAdoption.extend({ writing_id: UuidSchema }),
  lastAdoption.extend({ cli_contribution_id: UuidSchema })
]);
export type LastAdoption = z.infer<typeof LastAdoptionSchema>;
export const ChapterWorkbenchSchema = z
  .strictObject({
    project_id: UuidSchema,
    chapter_id: UuidSchema,
    chapter_revision: Revision,
    catalog_revision: Revision,
    story_order_revision: Revision,
    git_ref: GitRefSchema.nullable(),
    current_version_id: UuidSchema.nullable(),
    draft: DraftResourceSchema,
    draft_editable: z.boolean().optional(),
    last_adoption: LastAdoptionSchema.nullable().optional(),
    approval: Approval.nullable(),
    pending_reason: z.enum(["no_version", "version_unverified", "not_approved", "invalidated"]).nullable(),
    review: z
      .strictObject({ version_id: UuidSchema.nullable(), progress: AutoReviewSummarySchema })
      .nullable(),
    report: ReviewReportSummarySchema.nullable(),
    unresolved: z.array(Unresolved)
  })
  .refine(
    (value) => {
      if (value.chapter_id !== value.draft.chapter_id) return false;
      const last = value.last_adoption;
      if (
        last &&
        (last.chapter_revision > value.chapter_revision || last.draft_revision > value.draft.draft_revision)
      )
        return false;
      if (value.current_version_id !== null && value.git_ref === null) return false;
      if (
        value.report &&
        (value.current_version_id === null ||
          value.report.chapter_id !== value.chapter_id ||
          value.report.reviewed_git_ref !== value.git_ref)
      )
        return false;
      if (
        value.review &&
        value.review.version_id !==
          (value.review.progress.status === "legacy_unresolved" ? null : value.current_version_id)
      )
        return false;
      const expected = unresolvedReviewChecks(value.review?.progress ?? null);
      if (value.unresolved.length !== expected.length || value.unresolved[0] !== expected[0]) return false;
      if (value.approval)
        return value.approval.version_id === value.current_version_id && value.pending_reason === null;
      if (value.git_ref === null) return value.pending_reason === "no_version";
      if (value.current_version_id === null) return value.pending_reason === "version_unverified";
      return value.pending_reason === "not_approved" || value.pending_reason === "invalidated";
    },
    { error: "工作台原章、正式版本或待核依据不一致" }
  );
export type ChapterWorkbenchResource = z.infer<typeof ChapterWorkbenchSchema>;
