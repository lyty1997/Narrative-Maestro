/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目的共享 wire schema、DTO 与输入边界。
 */

/**
 * Project DTO（wire，snake_case）。
 * 对齐 `docs/backend/api/m1-api-contract.md §8.2` + 字段约束 `§1.5.2 / §1.5.3`。
 *
 * 这些是 HTTP 边界形状；service facade 说的是 domain（`ProjectRecord` / `CreateProjectCommand`），
 * wire↔domain 映射只在 apps/api 边界做（F6/F7）。
 */
import { z } from "zod";

import {
  CurrencyCodeSchema,
  GuidanceLevelSchema,
  IsoDateSchema,
  ProjectStatusSchema,
  TemplateIdSchema,
  UuidSchema
} from "./common.ts";
import { createBoundedJsonObjectSchema } from "./json-object.ts";
import { PostgresTextSchema } from "./postgres.ts";

// 出站 JSONB 只验证 object 形状；入站另用有字节/深度/JSON 值边界的 schema，避免把越界对象写进 PG。
const JsonObjectSchema = z.record(z.string(), z.unknown());
const ProjectConfigSchema = createBoundedJsonObjectSchema(16 * 1024);

// POST /api/v1/projects 入站。
export const ProjectCreateRequestSchema = z
  .object({
    title: PostgresTextSchema.trim().min(1).max(80),
    template_id: TemplateIdSchema,
    guidance_level: GuidanceLevelSchema,
    auto_advance: z.boolean(),
    // 上限 300_000_000 microunits（¥300）：data-model §149 文档上限；防止超 2^53 精度丢失 / 超 bigint 溢出 500。
    monthly_cost_limit_microunits: z.number().int().min(0).max(300_000_000).optional()
  })
  .strict();
export type ProjectCreateRequest = z.infer<typeof ProjectCreateRequestSchema>;

// PATCH /api/v1/projects/{id} 入站（字段级 PATCH，全部可选）。
export const ProjectPatchRequestSchema = z
  .object({
    title: PostgresTextSchema.trim().min(1).max(80).optional(),
    guidance_level: GuidanceLevelSchema.optional(),
    auto_advance: z.boolean().optional(),
    // 同 create：上限 300_000_000 microunits（¥300，data-model §149）。
    monthly_cost_limit_microunits: z.number().int().min(0).max(300_000_000).optional(),
    model_preferences: ProjectConfigSchema.optional(),
    style_config: ProjectConfigSchema.optional()
  })
  .strict();
export type ProjectPatchRequest = z.infer<typeof ProjectPatchRequestSchema>;

// 出站资源（不暴露内部 git_repo_path；git_repo_ready 由 service 从 ProjectRecord 映射）。
export const ProjectResourceSchema = z.object({
  id: UuidSchema,
  title: z.string(),
  template_id: TemplateIdSchema,
  status: ProjectStatusSchema,
  guidance_level: GuidanceLevelSchema,
  auto_advance: z.boolean(),
  git_repo_ready: z.boolean(),
  model_preferences: JsonObjectSchema,
  style_config: JsonObjectSchema,
  monthly_cost_limit_microunits: z.number().int(),
  currency: CurrencyCodeSchema,
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema
});
export type ProjectResource = z.infer<typeof ProjectResourceSchema>;

// 列表项（§8.2：Pick<ProjectResource, 'id'|'title'|'status'|'updated_at'>）。
export const ProjectSummarySchema = ProjectResourceSchema.pick({
  id: true,
  title: true,
  status: true,
  updated_at: true
}).strict();
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

// GET /projects 的业务过滤；cursor / limit 由 API 的通用分页 helper 处理。
export const ProjectListFiltersSchema = z.object({ status: ProjectStatusSchema.optional() }).strict();
export type ProjectListFilters = z.infer<typeof ProjectListFiltersSchema>;

// DELETE /projects/{project_id} 固定响应。用独立 schema 守住对外字段名，避免内部 `id` 漂到 wire。
export const ProjectDeleteResponseSchema = z
  .object({ project_id: UuidSchema, deleted: z.literal(true) })
  .strict();
export type ProjectDeleteResponse = z.infer<typeof ProjectDeleteResponseSchema>;
