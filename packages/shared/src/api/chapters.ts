/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节的共享 wire schema、DTO 与输入边界。
 */

/**
 * Chapter / Draft / Review / Version DTO（wire，snake_case）。
 * 对齐 `docs/backend/api/m1-api-contract.md §8.4` + 字段约束 `§1.5`，409 current 形状对齐 `§2.2a`。
 */
import { DRAFT_CODE_POINT_LIMIT } from "../draft-ranges.ts";
import { z } from "zod";

import { ChapterStatusSchema, DraftSubstateSchema, IsoDateSchema, UuidSchema } from "./common.ts";
import { PostgresTextSchema } from "./postgres.ts";
import { AuthorIntentIdsSchema, AutoReviewSummarySchema } from "./review-basis.ts";

// revision / draft_revision：PostgreSQL integer 正数范围（§1.5.1）。
const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
// git_ref / sha：7-64 字符，hex 前缀或完整 SHA（§1.5.1）。
export const GitRefSchema = PostgresTextSchema.regex(/^[0-9a-fA-F]{7,64}$/);

// ── 审核 ──────────────────────────────────────────────────────────────────
export const InternalReviewConclusionSchema = z.enum([
  "pass",
  "proceed_with_issues",
  "must_revise",
  "must_rollback"
]);
export type InternalReviewConclusion = z.infer<typeof InternalReviewConclusionSchema>;

export const WireReviewConclusionSchema = z.enum(["pass", "needs_revision", "blocked"]);
export type WireReviewConclusion = z.infer<typeof WireReviewConclusionSchema>;

export const InternalReviewSeveritySchema = z.enum(["normal", "important", "blocking"]);
export type InternalReviewSeverity = z.infer<typeof InternalReviewSeveritySchema>;

export const WireReviewSeveritySchema = z.enum(["minor", "major", "blocking"]);
export type WireReviewSeverity = z.infer<typeof WireReviewSeveritySchema>;

export const TextualReviewDimensionSchema = z.enum(["style", "character_behavior", "consistency_textual"]);
export type TextualReviewDimension = z.infer<typeof TextualReviewDimensionSchema>;

export const INTERNAL_TO_WIRE_REVIEW_CONCLUSION = {
  pass: "pass",
  proceed_with_issues: "pass",
  must_revise: "needs_revision",
  must_rollback: "blocked"
} as const satisfies Readonly<Record<InternalReviewConclusion, WireReviewConclusion>>;

export const INTERNAL_TO_WIRE_REVIEW_SEVERITY = {
  normal: "minor",
  important: "major",
  blocking: "blocking"
} as const satisfies Readonly<Record<InternalReviewSeverity, WireReviewSeverity>>;

/** 未通过内部枚举校验的 provider / 持久化值直接抛错，禁止默认降级。 */
export function mapInternalReviewConclusionToWire(value: unknown): WireReviewConclusion {
  const conclusion = InternalReviewConclusionSchema.parse(value);
  return INTERNAL_TO_WIRE_REVIEW_CONCLUSION[conclusion];
}

/** 未通过内部枚举校验的 provider / 持久化值直接抛错，禁止默认降级。 */
export function mapInternalReviewSeverityToWire(value: unknown): WireReviewSeverity {
  const severity = InternalReviewSeveritySchema.parse(value);
  return INTERNAL_TO_WIRE_REVIEW_SEVERITY[severity];
}

export const ReviewReportSummarySchema = z
  .object({
    id: UuidSchema,
    chapter_id: UuidSchema,
    reviewed_chapter_revision: RevisionSchema,
    reviewed_git_ref: GitRefSchema,
    reviewed_rule_id: UuidSchema.optional(),
    reviewed_rule_revision: RevisionSchema.optional(),
    reviewed_author_intent_ids: AuthorIntentIdsSchema.optional(),
    round: z.literal("textual"),
    conclusion: WireReviewConclusionSchema,
    issues: z.array(
      z.object({
        dimension: TextualReviewDimensionSchema,
        severity: WireReviewSeveritySchema,
        summary: z.string().min(1).max(1_000)
      })
    ),
    created_at: IsoDateSchema
  })
  .superRefine((report, ctx) => {
    const present = [
      report.reviewed_rule_id,
      report.reviewed_rule_revision,
      report.reviewed_author_intent_ids
    ].filter((value) => value !== undefined).length;
    if (present !== 0 && present !== 3)
      ctx.addIssue({ code: "custom", message: "审核 Rule 基线必须全部存在或全部省略" });
  });
export type ReviewReportSummary = z.infer<typeof ReviewReportSummarySchema>;

export const ReviewCreateRequestSchema = z
  .object({
    auto_review_request_id: UuidSchema,
    chapter_revision: RevisionSchema,
    git_ref: GitRefSchema,
    round: z.literal("textual")
  })
  .strict();
export type ReviewCreateRequest = z.infer<typeof ReviewCreateRequestSchema>;

export const ReviewDecisionSchema = z.enum(["APPROVED", "REVISING", "BLOCKED"]);
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>;

export const ReviewDecisionCreateRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    review_report_id: UuidSchema,
    decision: ReviewDecisionSchema,
    reason: PostgresTextSchema.trim().min(1).max(2_000).optional()
  })
  .strict();
export type ReviewDecisionCreateRequest = z.infer<typeof ReviewDecisionCreateRequestSchema>;

// ── 章节资源 ──────────────────────────────────────────────────────────────
const ChapterResourceFieldsSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema,
  volume_id: UuidSchema,
  chapter_number: z.number().int().min(1).max(100_000),
  title: z.string(),
  status: ChapterStatusSchema,
  draft_substate: DraftSubstateSchema,
  git_ref: GitRefSchema.nullable(),
  revision: RevisionSchema,
  draft_revision: RevisionSchema,
  draft_updated_at: IsoDateSchema.nullable(),
  has_unpublished_draft: z.boolean(),
  auto_review: AutoReviewSummarySchema.optional(),
  latest_review: ReviewReportSummarySchema.optional(),
  content_markdown: z.string().max(1_000_000).optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema
});
// DRAFTING 必须有子状态，且只有它可以生成或暂停。完成后 done 可随审核、批准或阻塞保留，
// 但下一次生成的两个待命状态必须已经清空子状态。
function validateDraftState(
  chapter: Pick<z.infer<typeof ChapterResourceFieldsSchema>, "status" | "draft_substate">,
  ctx: z.RefinementCtx
): void {
  const { status, draft_substate } = chapter;
  if (
    (status === "DRAFTING" && draft_substate === null) ||
    (status !== "DRAFTING" && (draft_substate === "streaming" || draft_substate === "paused")) ||
    ((status === "BACKLOG" || status === "REVISING") && draft_substate !== null)
  ) {
    ctx.addIssue({ code: "custom", path: ["draft_substate"], message: "草稿子状态与章节状态不一致" });
  }
}

export const ChapterResourceSchema = ChapterResourceFieldsSchema.superRefine(validateDraftState).superRefine(
  (chapter, ctx) => {
    if (chapter.content_markdown !== undefined && chapter.git_ref === null) {
      ctx.addIssue({ code: "custom", path: ["git_ref"], message: "章节正文缺少发布版本" });
    }
    if ((chapter.status === "REVIEWING") !== (chapter.auto_review !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["auto_review"], message: "自动审核状态与章节状态不一致" });
    }
  }
);
export type ChapterResource = z.infer<typeof ChapterResourceSchema>;

// 列表项不暴露正文、报告或自动审核详情；状态只在详情投影。
export const ChapterSummarySchema = ChapterResourceFieldsSchema.omit({
  content_markdown: true,
  latest_review: true,
  auto_review: true
}).superRefine(validateDraftState);
export type ChapterSummary = z.infer<typeof ChapterSummarySchema>;

// §10.3 整份目录与同一目录版本一起读取。显示号可跨卷重复，不能作为请求目标。
export const ChapterCatalogSchema = z.strictObject({
  catalog_revision: RevisionSchema,
  story_order_revision: RevisionSchema,
  numbering: z.enum(["continuous", "per_volume"]),
  chapters: z.array(
    z.strictObject({
      chapter_id: UuidSchema,
      title: PostgresTextSchema,
      volume_id: UuidSchema,
      display_number: RevisionSchema,
      effective_order: RevisionSchema,
      in_main_order: z.boolean(),
      in_story: z.boolean()
    })
  )
});
export type ChapterCatalogResource = z.infer<typeof ChapterCatalogSchema>;

const CatalogVolumeSchema = z.strictObject({
  volume_id: UuidSchema,
  volume_number: RevisionSchema,
  title: PostgresTextSchema
});
export type CatalogVolume = z.infer<typeof CatalogVolumeSchema>;
export const ChapterCatalogWithVolumesSchema = ChapterCatalogSchema.extend({
  volumes: z.array(CatalogVolumeSchema)
});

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

// 入站只接收用户看到的三个版本。来源取自锁内章节，采用意图不能从旧草稿继承。
export const DraftPatchRequestSchema = z
  .object({
    chapter_revision: RevisionSchema,
    base_git_ref: GitRefSchema.nullable(),
    adopt_current_base: z.literal(true).optional(),
    draft_content_temp: PostgresTextSchema.max(DRAFT_CODE_POINT_LIMIT),
    draft_revision: RevisionSchema,
    draft_session_id: UuidSchema,
    client_updated_at: IsoDateSchema
  })
  .strict();
export type DraftPatchRequest = z.infer<typeof DraftPatchRequestSchema>;

const draftIdentity = { chapter_id: UuidSchema, draft_revision: RevisionSchema };
const knownDraftBase = {
  draft_base_chapter_revision: RevisionSchema,
  draft_base_git_ref: GitRefSchema.nullable()
};

export const DraftPatchResponseSchema = z.strictObject({
  ...draftIdentity,
  ...knownDraftBase,
  draft_updated_at: IsoDateSchema,
  sync_status: z.literal("saved_to_l2")
});
export type DraftPatchResponse = z.infer<typeof DraftPatchResponseSchema>;

// 有稿且两项依据皆空才是来源未知。空串也是稿，已知版本可以没有 Git 引用。
const presentDraft = {
  ...draftIdentity,
  ...knownDraftBase,
  draft_base_chapter_revision: RevisionSchema.nullable(),
  draft_content_temp: PostgresTextSchema,
  draft_session_id: UuidSchema,
  draft_updated_at: IsoDateSchema
};
const absentDraft = {
  ...draftIdentity,
  draft_base_chapter_revision: z.null(),
  draft_base_git_ref: z.null(),
  draft_content_temp: z.null(),
  draft_session_id: z.null(),
  draft_updated_at: z.null()
};
function validDraftBase(draft: {
  draft_base_chapter_revision: number | null;
  draft_base_git_ref: string | null;
}): boolean {
  return draft.draft_base_chapter_revision !== null || draft.draft_base_git_ref === null;
}
export const DraftResourceSchema = z.discriminatedUnion("has_unpublished_draft", [
  z.strictObject({ ...presentDraft, has_unpublished_draft: z.literal(true) }).refine(validDraftBase),
  z.strictObject({ ...absentDraft, has_unpublished_draft: z.literal(false) })
]);
export type DraftResource = z.infer<typeof DraftResourceSchema>;

// 会话由服务端从锁内草稿取得。真实清理和 no-op 都必须明确确认无草稿。
export const DraftDiscardRequestSchema = z.union([
  z.strictObject({ draft_revision: RevisionSchema }),
  DraftPatchRequestSchema.pick({ draft_revision: true, chapter_revision: true, base_git_ref: true })
]);
export type DraftDiscardRequest = z.infer<typeof DraftDiscardRequestSchema>;
export const DraftDiscardResponseSchema = z.strictObject({
  ...draftIdentity,
  discarded: z.boolean(),
  has_unpublished_draft: z.literal(false)
});
export type DraftDiscardResponse = z.infer<typeof DraftDiscardResponseSchema>;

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
const ChapterPublishFields = {
  chapter_revision: RevisionSchema,
  draft_revision: RevisionSchema,
  base_git_ref: GitRefSchema.nullable(),
  commit_message: PostgresTextSchema.trim().min(1).max(160)
};
const ReviewRuleFields = { review_rule_id: UuidSchema, review_rule_revision: RevisionSchema };
export const ChapterPublishRequestSchema = z.discriminatedUnion("submit_for_review", [
  z.object({ ...ChapterPublishFields, submit_for_review: z.literal(false) }).strict(),
  z.object({ ...ChapterPublishFields, submit_for_review: z.literal(true), ...ReviewRuleFields }).strict()
]);
export type ChapterPublishRequest = z.infer<typeof ChapterPublishRequestSchema>;
export const ChapterPublishWireSchema = z.union([
  ChapterPublishRequestSchema,
  z.object({ ...ChapterPublishFields, submit_for_review: z.literal(true) }).strict()
]);

const ChapterRevertFields = {
  chapter_revision: RevisionSchema,
  target_sha: GitRefSchema,
  commit_message: PostgresTextSchema.trim().min(1).max(160)
};
export const ChapterRevertRequestSchema = z.discriminatedUnion("submit_for_review", [
  z.object({ ...ChapterRevertFields, submit_for_review: z.literal(false) }).strict(),
  z.object({ ...ChapterRevertFields, submit_for_review: z.literal(true), ...ReviewRuleFields }).strict()
]);
export type ChapterRevertRequest = z.infer<typeof ChapterRevertRequestSchema>;
export const ChapterRevertWireSchema = z.union([
  ChapterRevertRequestSchema,
  z.object({ ...ChapterRevertFields, submit_for_review: z.literal(true) }).strict()
]);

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
// 只约束新生成的 current。升级前持久化的错误快照由幂等层原样重放。
export const DraftConflictCurrentSchema = z.union([
  z.object(presentDraft).refine(validDraftBase),
  z.object(absentDraft)
]);
export type DraftConflictCurrent = z.infer<typeof DraftConflictCurrentSchema>;

export const GitRefConflictCurrentSchema = z.object({
  chapter_id: UuidSchema,
  chapter_revision: RevisionSchema,
  git_ref: GitRefSchema.nullable(),
  latest_version: ChapterVersionResourceSchema.optional()
});
export type GitRefConflictCurrent = z.infer<typeof GitRefConflictCurrentSchema>;
