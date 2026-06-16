/**
 * Chapter domain↔wire 映射（边界 F6/F7）：ChapterRecord（camelCase，含内部字段）→ ChapterResource / ChapterSummary。
 *
 * 同 project-mapper：映射在 apps/api 边界做，并注入给 ChapterService 作幂等 toSnapshot。经 schema.parse 兜底
 * （review #8）。M1 章节创建/读取不带正文与审核：content_markdown（走 Gitea，留 A.11）、latest_review（留 Reviewer）
 * 均不填——二者在 ChapterResource 是可选字段，省略即可；ChapterSummary 本就 omit 掉它们。
 */
import {
  ChapterResourceSchema,
  ChapterSummarySchema,
  ChapterVersionResourceSchema
} from "@narrative-maestro/shared";
import type { ChapterResource, ChapterSummary, ChapterVersionResource } from "@narrative-maestro/shared";

import type { ChapterPublishResult, ChapterRecord } from "@narrative-maestro/core";

// 资源与摘要共用的基础字段（snake_case）。摘要 = 基础字段（已不含 content_markdown / latest_review）。
function baseChapterFields(chapter: Readonly<ChapterRecord>): Record<string, unknown> {
  return {
    id: chapter.id,
    project_id: chapter.projectId,
    volume_id: chapter.volumeId,
    chapter_number: chapter.chapterNumber,
    title: chapter.title,
    status: chapter.status,
    draft_substate: chapter.draftSubstate,
    git_ref: chapter.gitRef,
    revision: chapter.revision,
    draft_revision: chapter.draftRevision,
    draft_updated_at: chapter.draftUpdatedAt === null ? null : chapter.draftUpdatedAt.toISOString(),
    // 有未发布草稿 ⇔ L2 临时草稿非空（M1 草稿保存留 M2，新建章节恒 null → false）。
    has_unpublished_draft: chapter.draftContentTemp !== null,
    created_at: chapter.createdAt.toISOString(),
    updated_at: chapter.updatedAt.toISOString()
  };
}

export function chapterRecordToResource(chapter: Readonly<ChapterRecord>): ChapterResource {
  return ChapterResourceSchema.parse(baseChapterFields(chapter));
}

export function chapterRecordToSummary(chapter: Readonly<ChapterRecord>): ChapterSummary {
  return ChapterSummarySchema.parse(baseChapterFields(chapter));
}

/**
 * publish 结果 → ChapterVersionResource（A.11）。同时作 ChapterService.publish 的幂等 toSnapshot 注入，
 * 使首次响应与重放快照用同一份映射。message = commit message（D5：不存 chapter_versions，随结果带出）；
 * source 由 schema 校验落到 'writer'|'author'|'revert' 枚举。经 schema.parse 兜底（review #8）。
 */
export function chapterPublishResultToVersionResource(
  result: Readonly<ChapterPublishResult>
): ChapterVersionResource {
  return ChapterVersionResourceSchema.parse({
    sha: result.version.gitRef,
    chapter_id: result.version.chapterId,
    source: result.version.source,
    message: result.commitMessage,
    author_user_id: result.version.createdByUserId,
    created_at: result.version.createdAt.toISOString()
  });
}
