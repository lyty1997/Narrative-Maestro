/**
 * Chapter domain↔wire 映射（边界 F6/F7）：ChapterRecord（camelCase，含内部字段）→ ChapterResource / ChapterSummary。
 *
 * 同 project-mapper：映射在 apps/api 边界做，并注入给 ChapterService 作幂等 toSnapshot。经 schema.parse 兜底
 * （review #8）。M1 章节创建/读取不带正文与审核：content_markdown（走 Gitea，留 A.11）、latest_review（留 Reviewer）
 * 均不填——二者在 ChapterResource 是可选字段，省略即可；ChapterSummary 本就 omit 掉它们。
 */
import {
  ChapterDiffResourceSchema,
  ChapterResourceSchema,
  ChapterSummarySchema,
  ChapterVersionContentResourceSchema,
  ChapterVersionResourceSchema
} from "@narrative-maestro/shared";
import type {
  ChapterDiffResource,
  ChapterResource,
  ChapterSummary,
  ChapterVersionContentResource,
  ChapterVersionResource
} from "@narrative-maestro/shared";

import type {
  ChapterPublishResult,
  ChapterRecord,
  ChapterVersionContent,
  ChapterVersionDiff,
  ChapterVersionListItem,
  ChapterVersionRecord
} from "@narrative-maestro/core";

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

// 共享：domain 版本行 + commit message → ChapterVersionResource 字段（snake_case）。
// message = git commit 文案（D5：不存 chapter_versions，由 service 联 Gitea / publish 结果带出）；
// source 是 PG text，由 schema 校验落到 'writer'|'author'|'revert' 枚举（不合法即 parse 抛错，review #8）。
function versionResourceFields(
  version: Readonly<ChapterVersionRecord>,
  commitMessage: string
): Record<string, unknown> {
  return {
    sha: version.gitRef,
    chapter_id: version.chapterId,
    source: version.source,
    message: commitMessage,
    author_user_id: version.createdByUserId,
    created_at: version.createdAt.toISOString()
  };
}

/**
 * publish 结果 → ChapterVersionResource（A.11-P3）。同时作 ChapterService.publish 的幂等 toSnapshot 注入，
 * 使首次响应与重放快照用同一份映射。经 schema.parse 兜底（review #8）。
 */
export function chapterPublishResultToVersionResource(
  result: Readonly<ChapterPublishResult>
): ChapterVersionResource {
  return ChapterVersionResourceSchema.parse(versionResourceFields(result.version, result.commitMessage));
}

/**
 * 版本列表项 → ChapterVersionResource（A.11-P4 GET /versions）。与 publish 映射共用 versionResourceFields。
 */
export function chapterVersionListItemToResource(
  item: Readonly<ChapterVersionListItem>
): ChapterVersionResource {
  return ChapterVersionResourceSchema.parse(versionResourceFields(item.version, item.commitMessage));
}

/**
 * 单版本正文 → ChapterVersionContentResource（A.11-P4 GET /versions/{sha}）= 版本资源 + content_markdown。
 * 正文 > 1e6 字符为 M1 边界外（章节正文极少超；超限 stream/下载留后续，契约 §7.5）——超限时 schema.parse 抛错。
 */
export function chapterVersionContentToResource(
  content: Readonly<ChapterVersionContent>
): ChapterVersionContentResource {
  return ChapterVersionContentResourceSchema.parse({
    ...versionResourceFields(content.version, content.commitMessage),
    content_markdown: content.content
  });
}

/**
 * 两版 diff → ChapterDiffResource（A.11-P4 GET /diff）。diff_unified 已在 core 按 1e6 截断 + 置 diff_truncated。
 */
export function chapterVersionDiffToResource(diff: Readonly<ChapterVersionDiff>): ChapterDiffResource {
  return ChapterDiffResourceSchema.parse({
    chapter_id: diff.chapterId,
    base_sha: diff.baseSha,
    head_sha: diff.headSha,
    diff_unified: diff.diffUnified,
    stats: { added_lines: diff.addedLines, removed_lines: diff.removedLines },
    diff_truncated: diff.truncated
  });
}
