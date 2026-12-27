/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义规则的共享 wire schema、DTO 与输入边界。
 */

/**
 * Rule DTO（wire，snake_case）。
 * 对齐 `docs/backend/api/m1-api-contract.md §7.4 / §8.3`。
 *
 * `volume_id` 只允许在 create 命令边界省略或传 null，表示由服务端解析项目的真实默认卷；
 * RuleResource 始终返回已解析并持久化的非空 UUID。
 */
import { z } from "zod";

import { UuidSchema } from "./common.ts";
import { createBoundedJsonObjectSchema, JsonObjectSchema } from "./json-object.ts";
import { PostgresTextSchema } from "./postgres.ts";
import { HookDesignSchema, HookDesignSnapshotSchema } from "./review-basis.ts";

const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
const ChapterNumberSchema = z.number().int().min(1).max(100_000);
const WritingConstraintsSchema = createBoundedJsonObjectSchema(32 * 1024);

export const RuleCreateRequestSchema = z
  .object({
    chapter_number: ChapterNumberSchema,
    volume_id: UuidSchema.nullable().optional(),
    detailed_outline: PostgresTextSchema.max(20_000),
    writing_constraints: WritingConstraintsSchema.optional().default({}),
    hook_design: HookDesignSchema.optional().default({})
  })
  .strict();
export type RuleCreateRequest = z.infer<typeof RuleCreateRequestSchema>;
// 服务端保留旧请求参与 hash 的摘要原文，新写入统一在 RuleService 规范化。
export const RuleCreateWireSchema = RuleCreateRequestSchema.extend({
  hook_design: HookDesignSnapshotSchema.optional().default({})
});

export const RulePatchRequestSchema = z
  .object({
    chapter_id: UuidSchema.optional(),
    revision: RevisionSchema,
    detailed_outline: PostgresTextSchema.max(20_000).optional(),
    writing_constraints: WritingConstraintsSchema.optional(),
    hook_design: HookDesignSnapshotSchema.optional()
  })
  .strict();
export type RulePatchRequest = z.infer<typeof RulePatchRequestSchema>;

export const RuleResourceSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema,
  volume_id: UuidSchema,
  chapter_number: ChapterNumberSchema,
  detailed_outline: z.string().max(20_000),
  writing_constraints: JsonObjectSchema,
  hook_design: HookDesignSnapshotSchema,
  revision: RevisionSchema
});
export type RuleResource = z.infer<typeof RuleResourceSchema>;

const ChapterPlanIdentity = { project_id: UuidSchema, chapter_id: UuidSchema };
export const ChapterPlanSchema = z
  .union([
    z.strictObject({
      ...ChapterPlanIdentity,
      match: z.enum(["confirmed", "position"]),
      rule: RuleResourceSchema.strict()
    }),
    z.strictObject({ ...ChapterPlanIdentity, match: z.null(), rule: z.null() })
  ])
  .refine((plan) => !plan.rule || plan.rule.project_id.toLowerCase() === plan.project_id.toLowerCase());
export type ChapterPlan = z.infer<typeof ChapterPlanSchema>;

// GET /projects/{project_id}/rules 的可选业务过滤；cursor / limit 由通用分页 helper 处理。
export const RuleListFiltersSchema = z
  .object({
    chapter_number: ChapterNumberSchema.optional(),
    volume_id: UuidSchema.optional()
  })
  .strict();
export type RuleListFilters = z.infer<typeof RuleListFiltersSchema>;
