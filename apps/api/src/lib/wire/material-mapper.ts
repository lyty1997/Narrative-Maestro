/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把关联历史投影为清单回执或包含当时原件的详情。
 */

import type { PlanDetail, PlanVersion } from "@narrative-maestro/core";
import {
  PlanDetailSchema,
  PlanVersionSchema,
  type PlanVersionResource,
  type PlanDetailResource
} from "@narrative-maestro/shared";
export function planSummary(row: PlanVersion): PlanVersionResource {
  return PlanVersionSchema.parse({
    id: row.id,
    kind: "chapter_plan",
    material_id: row.ruleId,
    revision: row.revision,
    chapter_id: row.chapterId,
    chapter_revision: row.chapterRevision,
    catalog_revision: row.catalogRevision,
    operation: row.operation,
    source: "author",
    created_at: row.createdAt.toISOString(),
    restorable: true
  });
}
export function planDetail(row: PlanDetail): PlanDetailResource {
  const plan = row.original;
  return PlanDetailSchema.parse({
    ...planSummary(row),
    original: {
      id: row.ruleId,
      project_id: row.projectId,
      volume_id: plan.volumeId,
      chapter_number: plan.chapterNumber,
      revision: row.revision,
      detailed_outline: plan.detailedOutline,
      writing_constraints: plan.writingConstraints,
      hook_design: plan.hookDesign
    }
  });
}
