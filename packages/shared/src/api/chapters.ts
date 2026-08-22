/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节的共享 wire schema、DTO 与输入边界。
 */

/**
 * Chapter / Draft / Review / Version DTO（wire，snake_case）。
 * 对齐 `docs/backend/api/m1-api-contract.md §8.4` + 字段约束 `§1.5`，409 current 形状对齐 `§2.2a`。
 */
import { z } from "zod";

import { ChapterStatusSchema, DraftSubstateSchema, IsoDateSchema, UuidSchema } from "./common.ts";
import { PostgresTextSchema } from "./postgres.ts";

// revision / draft_revision：PostgreSQL integer 正数范围（§1.5.1）。
const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
// git_ref / sha：7-64 字符，hex 前缀或完整 SHA（§1.5.1）。
const GitRefSchema = PostgresTextSchema.min(7).max(64);

// ── 审核 ──────────────────────────────────────────────────────────────────
export const ReviewReportSummarySchema = z.object({
  id: UuidSchema,
  chapter_id: UuidSchema,
  round: z.literal("textual"),
  conclusion: z.enum(["pass", "needs_revision", "blocked"]),
  issues: z.array(
    z.object({
      dimension: z.enum(["style", "character_behavior", "consistency_textual"]),
      severity: z.enum(["info", "minor", "major", "blocking"]),
      summary: z.string().min(1).max(1_000)
    })
  ),
  created_at: IsoDateSchema
});
export type ReviewReportSummary = z.infer<typeof ReviewReportSummarySchema>;

export const ReviewCreateRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    git_ref: GitRefSchema,
    round: z.literal("textual")
  })
  .strict();
export type ReviewCreateRequest = z.infer<typeof ReviewCreateRequestSchema>;

// ── 章节资源 ──────────────────────────────────────────────────────────────
export const ChapterResourceSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema,
  volume_id: UuidSchema,
  chapter_number: z.number().int().min(1).max(100_000),
  title: z.string(),
  status: ChapterStatusSchema,
  draft_substate: DraftSubstateSchema,
  git_ref: z.string().nullable(),
  revision: RevisionSchema,
  draft_revision: RevisionSchema,
  draft_updated_at: IsoDateSchema.nullable(),
  has_unpublished_draft: z.boolean(),
  latest_review: ReviewReportSummarySchema.optional(),
  content_markdown: z.string().max(1_000_000).optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema
});
export type ChapterResource = z.infer<typeof ChapterResourceSchema>;

// 列表项（§8.4：Omit<ChapterResource, 'content_markdown'|'latest_review'>）。
export const ChapterSummarySchema = ChapterResourceSchema.omit({
  content_markdown: true,
  latest_review: true
});
export type ChapterSummary = z.infer<typeof ChapterSummarySchema>;

export const ChapterCreateRequestSchema = z
  .object({
    chapter_number: z.number().int().min(1).max(100_000),
    title: PostgresTextSchema.trim().min(1).max(120),
    volume_id: UuidSchema.nullable().optional(),
    rule_id: UuidSchema.nullable().optional()
  })
  .strict();
export type ChapterCreateRequest = z.infer<typeof ChapterCreateRequestSchema>;

// GET /projects/{project_id}/chapters 的业务过滤；cursor / limit 由通用分页 helper 处理。
export const ChapterListFiltersSchema = z
  .object({
    status: ChapterStatusSchema.optional(),
    volume_id: UuidSchema.optional()
  })
  .strict();
export type ChapterListFilters = z.infer<typeof ChapterListFiltersSchema>;

// GET /chapters/{chapter_id} 查询参数。HTTP query 是字符串，只接受完整的 true / false 字面量。
export const ChapterDetailQuerySchema = z
  .object({ include_content: z.enum(["true", "false"]).optional() })
  .strict();
export type ChapterDetailQuery = z.infer<typeof ChapterDetailQuerySchema>;

// ── L2 草稿保存（draft_revision 乐观锁）──────────────────────────────────────
export const DraftPatchRequestSchema = z
  .object({
    draft_content_temp: PostgresTextSchema.max(500_000),
    draft_revision: RevisionSchema,
    draft_session_id: UuidSchema,
    client_updated_at: IsoDateSchema
  })
  .strict();
export type DraftPatchRequest = z.infer<typeof DraftPatchRequestSchema>;

export const DraftPatchResponseSchema = z.object({
  chapter_id: UuidSchema,
  draft_revision: RevisionSchema,
  draft_updated_at: IsoDateSchema,
  sync_status: z.literal("saved_to_l2")
});
export type DraftPatchResponse = z.infer<typeof DraftPatchResponseSchema>;

// ── Writer 生成 ──────────────────────────────────────────────────────────
export const ChapterGenerateRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    // Writer M1 必须把实际 prompt 使用的 Rule 身份与 revision 一起绑定进 request hash。
    rule_id: UuidSchema,
    rule_revision: RevisionSchema,
    model_override: PostgresTextSchema.nullable().optional()
  })
  .strict();
export type ChapterGenerateRequest = z.infer<typeof ChapterGenerateRequestSchema>;

// ── 版本（Gitea commit）──────────────────────────────────────────────────
export const ChapterPublishRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    draft_revision: RevisionSchema,
    base_git_ref: GitRefSchema.nullable(),
    commit_message: PostgresTextSchema.trim().min(1).max(160),
    submit_for_review: z.boolean()
  })
  .strict();
export type ChapterPublishRequest = z.infer<typeof ChapterPublishRequestSchema>;

export const ChapterRevertRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    target_sha: GitRefSchema,
    commit_message: PostgresTextSchema.trim().min(1).max(160),
    submit_for_review: z.boolean()
  })
  .strict();
export type ChapterRevertRequest = z.infer<typeof ChapterRevertRequestSchema>;

export const ChapterVersionResourceSchema = z.object({
  sha: GitRefSchema,
  chapter_id: UuidSchema,
  source: z.enum(["writer", "author", "revert"]),
  message: z.string(),
  author_user_id: UuidSchema.nullable(),
  created_at: IsoDateSchema
});
export type ChapterVersionResource = z.infer<typeof ChapterVersionResourceSchema>;

export const ChapterVersionContentResourceSchema = ChapterVersionResourceSchema.extend({
  content_markdown: z.string().max(1_000_000)
});
export type ChapterVersionContentResource = z.infer<typeof ChapterVersionContentResourceSchema>;

export const ChapterDiffResourceSchema = z.object({
  chapter_id: UuidSchema,
  base_sha: GitRefSchema,
  head_sha: GitRefSchema,
  diff_unified: z.string().max(1_000_000),
  stats: z.object({
    added_lines: z.number().int().min(0),
    removed_lines: z.number().int().min(0)
  }),
  diff_truncated: z.boolean()
});
export type ChapterDiffResource = z.infer<typeof ChapterDiffResourceSchema>;

// ── 409 冲突 current 形状（§2.2a）──────────────────────────────────────────
export const DraftConflictCurrentSchema = z.object({
  chapter_id: UuidSchema,
  draft_revision: RevisionSchema,
  draft_content_temp: z.string().nullable(),
  draft_updated_at: IsoDateSchema.nullable(),
  draft_session_id: UuidSchema.nullable()
});
export type DraftConflictCurrent = z.infer<typeof DraftConflictCurrentSchema>;

export const GitRefConflictCurrentSchema = z.object({
  chapter_id: UuidSchema,
  chapter_revision: RevisionSchema,
  git_ref: z.string().nullable(),
  latest_version: ChapterVersionResourceSchema.optional()
});
export type GitRefConflictCurrent = z.infer<typeof GitRefConflictCurrentSchema>;
