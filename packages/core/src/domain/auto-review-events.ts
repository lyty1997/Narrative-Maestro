/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义自动审核 durable request 与任务、报告事件的版本化载荷。
 */

import { z } from "zod";

import {
  AuthorIntentIdsSchema,
  AutoReviewSourceSchema,
  ErrorCodeSchema,
  ErrorParamsSchema,
  FrozenReviewBasisV1Schema,
  InternalReviewConclusionSchema,
  PostgresTextSchema,
  UuidSchema
} from "@narrative-maestro/shared";

const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
const GitRefSchema = PostgresTextSchema.min(7).max(64);

export const ChapterReviewResubmittedV1Schema = z
  .object({
    chapter_id: UuidSchema,
    git_ref: GitRefSchema,
    source: z.enum(["author_publish", "chapter_revert"]),
    idempotency_key: PostgresTextSchema.max(128)
  })
  .strict()
  .superRefine((event, ctx) => {
    const prefix = event.source === "author_publish" ? "chapter.publish:" : "chapter.revert:";
    if (
      !event.idempotency_key.startsWith(prefix) ||
      !UuidSchema.safeParse(event.idempotency_key.slice(prefix.length)).success
    ) {
      ctx.addIssue({ code: "custom", path: ["idempotency_key"], message: "重审事实的命令身份与来源不一致" });
    }
  });

export const ReviewAutoRequestedV1Schema = z
  .object({
    chapter_id: UuidSchema,
    chapter_revision: RevisionSchema,
    git_ref: GitRefSchema,
    round: z.literal("textual"),
    source: AutoReviewSourceSchema,
    requested_by_user_id: UuidSchema,
    review_basis: FrozenReviewBasisV1Schema
  })
  .strict();
export type ReviewAutoRequestedV1 = z.infer<typeof ReviewAutoRequestedV1Schema>;

export const ReviewAutoFailedV1Schema = z
  .object({
    auto_review_request_id: UuidSchema,
    task_id: UuidSchema,
    chapter_id: UuidSchema,
    error_code: ErrorCodeSchema,
    params: ErrorParamsSchema
  })
  .strict();

export const ReviewOperationContextV2Schema = z
  .object({
    v: z.literal(2),
    auto_review_request_id: UuidSchema,
    task_id: UuidSchema,
    report_id: UuidSchema,
    chapter_id: UuidSchema
  })
  .strict();
export type ReviewOperationContextV2 = z.infer<typeof ReviewOperationContextV2Schema>;

export const ReviewerTaskStartedV3Schema = z
  .object({
    task_id: UuidSchema,
    agent_type: z.literal("reviewer"),
    task_kind: z.literal("chapter_review"),
    source_snapshot: z
      .object({
        auto_review_request_id: UuidSchema,
        chapter_id: UuidSchema,
        chapter_revision: RevisionSchema,
        git_ref: GitRefSchema,
        rule_id: UuidSchema,
        rule_revision: RevisionSchema,
        author_intent_ids: AuthorIntentIdsSchema,
        recent_chapters: z.array(z.object({ chapter_id: UuidSchema, git_ref: GitRefSchema }).strict()).max(3)
      })
      .strict()
      .superRefine((snapshot, ctx) => {
        const ids = new Set<string>([snapshot.chapter_id.toLowerCase()]);
        for (const [index, chapter] of snapshot.recent_chapters.entries()) {
          const id = chapter.chapter_id.toLowerCase();
          if (ids.has(id)) {
            ctx.addIssue({ code: "custom", path: ["recent_chapters", index], message: "最近章节身份重复" });
            return;
          }
          ids.add(id);
        }
      })
  })
  .strict();

export const ReviewReportCreatedV3Schema = z
  .object({
    auto_review_request_id: UuidSchema,
    task_id: UuidSchema,
    report_id: UuidSchema,
    chapter_id: UuidSchema,
    reviewed_chapter_revision: RevisionSchema,
    reviewed_git_ref: GitRefSchema,
    reviewed_rule_id: UuidSchema,
    reviewed_rule_revision: RevisionSchema,
    reviewed_author_intent_ids: AuthorIntentIdsSchema,
    round: z.literal("textual"),
    textual_issue_count: z.number().int().nonnegative(),
    structural_issue_count: z.literal(0),
    blocking_issue_count: z.number().int().nonnegative(),
    conclusion: InternalReviewConclusionSchema
  })
  .strict()
  .superRefine((event, ctx) => {
    if (event.blocking_issue_count > event.textual_issue_count) {
      ctx.addIssue({ code: "custom", path: ["blocking_issue_count"], message: "阻塞问题数超过总问题数" });
    }
  });
