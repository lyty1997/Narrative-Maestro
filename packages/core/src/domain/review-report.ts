/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Reviewer 内部报告的严格领域 schema 与 PostgreSQL 往返边界。
 */

import { z } from "zod";

import {
  AuthorIntentIdsSchema,
  InternalReviewConclusionSchema,
  InternalReviewSeveritySchema,
  PostgresTextSchema,
  UuidSchema
} from "@narrative-maestro/shared";

const PositivePgIntegerSchema = z.number().int().positive().max(2_147_483_647);
const ReviewGitRefSchema = PostgresTextSchema.min(7).max(64);
const NonEmptyReviewTextSchema = PostgresTextSchema.min(1);

export const ReviewOverallRecommendationSchema = z.enum([
  "continue",
  "local_revise",
  "rewrite_chapter",
  "rollback_outline"
]);
export type ReviewOverallRecommendation = z.infer<typeof ReviewOverallRecommendationSchema>;

export const ReviewDimensionSchema = z.enum([
  "style",
  "character_behavior",
  "consistency_textual",
  "structure",
  "consistency_structural",
  "pacing",
  "foreshadowing",
  "world_rules",
  "plotline_progress"
]);
export type ReviewDimension = z.infer<typeof ReviewDimensionSchema>;

export const ReviewLayerSchema = z.enum(["textual", "structural"]);
export type ReviewLayer = z.infer<typeof ReviewLayerSchema>;

const ParagraphRangeSchema = z
  .tuple([PositivePgIntegerSchema, PositivePgIntegerSchema])
  .refine(([start, end]) => start <= end, { message: "paragraph_range 起点不得大于终点" });

export const ReviewEvidenceRefSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("chapter_paragraph"),
      chapter_id: UuidSchema,
      paragraph_range: ParagraphRangeSchema
    })
    .strict(),
  z.object({ kind: z.literal("plot_event"), plot_event_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("plotline"), plotline_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("character"), character_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("outline_node"), outline_node_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("world_rule"), world_rule_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("foreshadowing"), foreshadowing_id: UuidSchema }).strict(),
  z.object({ kind: z.literal("pending_patch"), pending_patch_id: UuidSchema }).strict()
]);
export type ReviewEvidenceRef = z.infer<typeof ReviewEvidenceRefSchema>;

export const ReviewBaselineRefSchema = z.object({ kind: NonEmptyReviewTextSchema, id: UuidSchema }).strict();
export type ReviewBaselineRef = z.infer<typeof ReviewBaselineRefSchema>;

const DIMENSION_LAYER = {
  style: "textual",
  character_behavior: "textual",
  consistency_textual: "textual",
  structure: "structural",
  consistency_structural: "structural",
  pacing: "structural",
  foreshadowing: "structural",
  world_rules: "structural",
  plotline_progress: "structural"
} as const satisfies Readonly<Record<ReviewDimension, ReviewLayer>>;

export const ReviewIssueSchema = z
  .object({
    issue_id: UuidSchema,
    dimension: ReviewDimensionSchema,
    severity: InternalReviewSeveritySchema,
    layer: ReviewLayerSchema,
    round: ReviewLayerSchema,
    summary: NonEmptyReviewTextSchema.max(1_000),
    evidence_refs: z.array(ReviewEvidenceRefSchema).min(1),
    metrics: z.record(NonEmptyReviewTextSchema, z.number()).optional(),
    baseline_ref: ReviewBaselineRefSchema.optional(),
    reasoning_summary: NonEmptyReviewTextSchema,
    suggestion: NonEmptyReviewTextSchema,
    blocks_next_chapter: z.boolean()
  })
  .strict()
  .superRefine((issue, ctx) => {
    const expected = DIMENSION_LAYER[issue.dimension];
    if (issue.layer !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["layer"],
        message: `dimension ${issue.dimension} 必须属于 ${expected} layer`
      });
    }
    if (issue.round !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["round"],
        message: `dimension ${issue.dimension} 必须由 ${expected} round 产出`
      });
    }
  });
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

// cross_chapter_signals 的结构字段属 M2 structural 生成逻辑；#133 只冻结其为严格 JSON object 数组。
// 递归 schema 拒绝 undefined / bigint / 循环等非 JSON 值，并使所有字符串满足 PostgreSQL 的 NUL 边界。
export type ReviewJsonValue =
  string | number | boolean | null | ReviewJsonValue[] | { [key: string]: ReviewJsonValue };

const ReviewJsonValueSchema: z.ZodType<ReviewJsonValue> = z.lazy(() =>
  z.union([
    PostgresTextSchema,
    z.number(),
    z.boolean(),
    z.null(),
    z.array(ReviewJsonValueSchema),
    z.record(PostgresTextSchema, ReviewJsonValueSchema)
  ])
);

export const CrossChapterSignalSchema = z.record(PostgresTextSchema, ReviewJsonValueSchema);
export const CrossChapterSignalsSchema = z.array(CrossChapterSignalSchema);
export type CrossChapterSignal = z.infer<typeof CrossChapterSignalSchema>;

interface ReviewReportSemanticInput {
  readonly conclusion: z.infer<typeof InternalReviewConclusionSchema>;
  readonly issues: readonly {
    readonly severity: z.infer<typeof InternalReviewSeveritySchema>;
    readonly blocks_next_chapter: boolean;
  }[];
}

/** Reviewer spec 明确的报告级一致性；provider 输出与持久化边界复用同一组约束。 */
export function refineReviewReportSemantics(
  report: Readonly<ReviewReportSemanticInput>,
  ctx: z.RefinementCtx
): void {
  const hasBlockingIssue = report.issues.some((issue) => issue.severity === "blocking");
  if (hasBlockingIssue && report.conclusion !== "must_revise" && report.conclusion !== "must_rollback") {
    ctx.addIssue({
      code: "custom",
      path: ["conclusion"],
      message: "包含 blocking issue 时 conclusion 必须为 must_revise 或 must_rollback"
    });
  }
  const importantIssueCount = report.issues.filter((issue) => issue.severity === "important").length;
  if (!hasBlockingIssue && importantIssueCount >= 2 && report.conclusion !== "proceed_with_issues") {
    ctx.addIssue({
      code: "custom",
      path: ["conclusion"],
      message: "无 blocking 且包含多条 important issue 时 conclusion 必须为 proceed_with_issues"
    });
  }
  report.issues.forEach((issue, index) => {
    if (issue.severity === "blocking" && !issue.blocks_next_chapter) {
      ctx.addIssue({
        code: "custom",
        path: ["issues", index, "blocks_next_chapter"],
        message: "blocking issue 必须显式阻塞下一章"
      });
    }
  });
}

/**
 * Repository 写入的完整领域事实。严格 object 是为了防止滚动版本间把未知字段静默剥离后落库。
 * crossChapterSignals 可省略；M1 textual 路径会明确规范化为 []。
 */
const ReviewReportFactObjectSchema = z
  .object({
    id: UuidSchema,
    tenantId: UuidSchema,
    projectId: UuidSchema,
    chapterId: UuidSchema,
    reviewedChapterRevision: PositivePgIntegerSchema,
    reviewedGitRef: ReviewGitRefSchema,
    conclusion: InternalReviewConclusionSchema,
    overallRecommendation: ReviewOverallRecommendationSchema,
    issues: z.array(ReviewIssueSchema),
    crossChapterSignals: CrossChapterSignalsSchema.optional().default([])
  })
  .strict();

const reviewBasisFields = {
  reviewedRuleId: UuidSchema,
  reviewedRuleRevision: PositivePgIntegerSchema,
  reviewedAuthorIntentIds: AuthorIntentIdsSchema
};

export const ReviewReportFactSchema = ReviewReportFactObjectSchema.extend(reviewBasisFields)
  .strict()
  .superRefine(refineReviewReportSemantics);

export const ReviewReportRecordSchema = ReviewReportFactObjectSchema.extend({
  reviewedRuleId: UuidSchema.nullable(),
  reviewedRuleRevision: PositivePgIntegerSchema.nullable(),
  reviewedAuthorIntentIds: AuthorIntentIdsSchema.nullable(),
  deletedAt: z.date().nullable(),
  createdAt: z.date()
})
  .strict()
  .superRefine((report, ctx) => {
    refineReviewReportSemantics(report, ctx);
    const present = [
      report.reviewedRuleId,
      report.reviewedRuleRevision,
      report.reviewedAuthorIntentIds
    ].filter((value) => value !== null).length;
    if (present !== 0 && present !== 3)
      ctx.addIssue({ code: "custom", message: "审核 Rule 基线必须全部存在或全部为历史 NULL" });
  });

export type ReviewReportFactInput = z.input<typeof ReviewReportFactSchema>;
export type ReviewReportFact = z.output<typeof ReviewReportFactSchema>;
export type ReviewReportRecord = z.output<typeof ReviewReportRecordSchema>;
