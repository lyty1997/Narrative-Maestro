/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验作者明确选择的计划与原章，以及历史列表和所选原件。
 */

import { z } from "zod";
import { UuidSchema } from "./common.ts";
import { RuleResourceSchema } from "./rules.ts";

const revision = z.number().int().positive().max(2147483647);
export const PlanConfirmationSchema = z
  .object({ revision, chapter_id: UuidSchema.toLowerCase(), chapter_revision: revision })
  .strict();
export const PlanVersionSchema = PlanConfirmationSchema.extend({
  id: UuidSchema,
  kind: z.literal("chapter_plan"),
  material_id: UuidSchema,
  catalog_revision: revision,
  operation: z.literal("link"),
  source: z.literal("author"),
  created_at: z.iso.datetime(),
  restorable: z.boolean()
});
export type PlanVersionResource = z.infer<typeof PlanVersionSchema>;
export const PlanDetailSchema = PlanVersionSchema.extend({ original: RuleResourceSchema }).refine(
  (value) => value.original.id === value.material_id && value.original.revision === value.revision
);
export type PlanDetailResource = z.infer<typeof PlanDetailSchema>;
