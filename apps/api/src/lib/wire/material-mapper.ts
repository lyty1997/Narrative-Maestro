/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把关联历史投影为清单回执或包含当时原件的详情。
 */

import type {
  PlanDetail,
  PlanVersion,
  MaterialEntry,
  MaterialDetail,
  SourceRange
} from "@narrative-maestro/core";
import {
  MaterialEntrySchema,
  type MaterialEntryResource,
  SavedMaterialSchema,
  type SavedMaterialResource,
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

export function entryToResource(row: MaterialEntry): MaterialEntryResource {
  const base = {
    id: row.id,
    kind: row.kind,
    material_id: row.materialId,
    revision: row.revision,
    chapter_id: row.chapterId,
    chapter_revision: row.chapterRevision,
    catalog_revision: row.catalogRevision,
    operation: row.operation,
    source: "author",
    created_at: row.createdAt.toISOString(),
    restorable: true
  };
  return MaterialEntrySchema.parse(
    row.operation === "link" ? base : { ...base, name: row.name, snapshot_id: row.snapshotId }
  );
}
export function sourceToResource(item: SourceRange) {
  const { start, end, source } = item;
  return "sourceId" in item
    ? { start, end, source, source_id: item.sourceId, source_start: item.sourceStart }
    : { start, end, source };
}
export function materialToResource(item: MaterialDetail): PlanDetailResource | SavedMaterialResource {
  if (!("sourceRanges" in item)) return planDetail(item);
  const row = item.original;
  const identity = { id: row.id, project_id: row.projectId, revision: row.revision };
  const original =
    row.kind === "manuscript"
      ? {
          chapter_id: row.id,
          version_id: row.versionId,
          chapter_revision: row.chapterRevision,
          git_ref: row.gitRef,
          draft_revision: row.revision,
          draft_session_id: row.draftSessionId,
          draft_base_chapter_revision: row.draftBaseChapterRevision,
          draft_base_git_ref: row.draftBaseGitRef,
          content: row.content,
          has_unpublished_draft: row.draftSessionId !== null
        }
      : row.kind === "outline"
        ? {
            ...identity,
            order_index: row.orderIndex,
            node_type: row.nodeType,
            parent_id: row.parentId,
            title: row.title,
            body: row.body,
            metadata: row.metadata
          }
        : {
            ...identity,
            volume_id: row.volumeId,
            chapter_number: row.chapterNumber,
            detailed_outline: row.detailedOutline,
            writing_constraints: row.writingConstraints,
            hook_design: row.hookDesign
          };
  return SavedMaterialSchema.parse({
    ...entryToResource(item),
    original,
    source_ranges: item.sourceRanges.map(sourceToResource)
  });
}
