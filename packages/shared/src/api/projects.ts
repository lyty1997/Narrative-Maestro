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

// JSONB 配置对象：M1 只透传受控对象（§1.5.3，序列化大小上限由 service 校验，不在类型层表达）。
const JsonObjectSchema = z.record(z.string(), z.unknown());

// POST /api/v1/projects 入站。
export const ProjectCreateRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(80),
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
    title: z.string().trim().min(1).max(80).optional(),
    guidance_level: GuidanceLevelSchema.optional(),
    auto_advance: z.boolean().optional(),
    // 同 create：上限 300_000_000 microunits（¥300，data-model §149）。
    monthly_cost_limit_microunits: z.number().int().min(0).max(300_000_000).optional(),
    model_preferences: JsonObjectSchema.optional(),
    style_config: JsonObjectSchema.optional()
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
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
