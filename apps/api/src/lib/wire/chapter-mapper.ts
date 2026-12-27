/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：负责章节领域对象到 API wire DTO 的稳定映射。
 */

/**
 * Chapter domain↔wire 映射（边界 F6/F7）：ChapterRecord（camelCase，含内部字段）→ ChapterResource / ChapterSummary。
 *
 * 同 project-mapper：映射在 apps/api 边界做，并注入给 ChapterService 作幂等 toSnapshot。经 schema.parse 兜底
 * （review #8）。章节创建快照不带正文与审核；详情读取和用户审核决策则通过 ChapterDetail 显式映射 latest_review。
 * ChapterSummary 始终 omit content_markdown / latest_review。
 */
import {
  ChapterDiffResourceSchema,
  ChapterResourceSchema,
  ChapterSummarySchema,
  ChapterVersionContentResourceSchema,
  ChapterVersionResourceSchema,
  ChapterWorkbenchSchema,
  unresolvedReviewChecks,
  DraftConflictCurrentSchema,
  DraftDiscardResponseSchema,
  DraftAdoptionReceiptSchema,
  type DraftAdoptionReceipt,
  DraftPatchResponseSchema,
  DraftResourceSchema,
  GitRefConflictCurrentSchema
} from "@narrative-maestro/shared";
import type {
  ChapterWorkbenchResource,
  AutoReviewSummary,
  ChapterDiffResource,
  ChapterResource,
  ChapterSummary,
  ChapterVersionContentResource,
  ChapterVersionResource,
  DraftDiscardResponse,
  DraftPatchResponse,
  DraftResource
} from "@narrative-maestro/shared";

import type {
  ChapterConflictErrorCode,
  ChapterWorkbench,
  ChapterDetail,
  ChapterDraft,
  ChapterPublishResult,
  ChapterRecord,
  ChapterVersionContent,
  ChapterVersionDiff,
  ChapterVersionListItem,
  ChapterVersionRecord,
  DraftDiscardResult,
  AdoptionReceipt,
  DraftSaveResult
} from "@narrative-maestro/core";

import { reviewReportRecordToSummary } from "./reviewer-mapper.ts";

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
    // 有未发布草稿 ⇔ L2 临时草稿非空（#19 起 PATCH /draft 可写入非空；新建章节 / 发布后清空 → null → false）。
    has_unpublished_draft: chapter.draftContentTemp !== null,
    created_at: chapter.createdAt.toISOString(),
    updated_at: chapter.updatedAt.toISOString()
  };
}

export function chapterRecordToResource(
  chapter: Readonly<ChapterRecord>,
  contentMarkdown?: string
): ChapterResource {
  const fields = baseChapterFields(chapter);
  return ChapterResourceSchema.parse(
    contentMarkdown === undefined ? fields : { ...fields, content_markdown: contentMarkdown }
  );
}

/** 章节详情 / 用户决策结果 → 含最近审核摘要的 ChapterResource。 */
export function chapterDetailToResource(
  detail: Readonly<ChapterDetail>,
  contentMarkdown?: string
): ChapterResource {
  return ChapterResourceSchema.parse({
    ...baseChapterFields(detail.chapter),
    ...(detail.autoReview === undefined ? {} : { auto_review: detail.autoReview }),
    ...(detail.latestReview === null
      ? {}
      : { latest_review: reviewReportRecordToSummary(detail.latestReview) }),
    ...(contentMarkdown === undefined ? {} : { content_markdown: contentMarkdown })
  });
}

export function chapterRecordToSummary(chapter: Readonly<ChapterRecord>): ChapterSummary {
  return ChapterSummarySchema.parse(baseChapterFields(chapter));
}

// 读取与冲突证据共用原始列映射，只有专用 GET 返回已校验的草稿存在标记。
function draftFields(draft: ChapterDraft) {
  return {
    chapter_id: draft.id,
    draft_revision: draft.draftRevision,
    draft_content_temp: draft.draftContentTemp,
    draft_base_chapter_revision: draft.draftBaseChapterRevision,
    draft_base_git_ref: draft.draftBaseGitRef,
    draft_updated_at: draft.draftUpdatedAt === null ? null : draft.draftUpdatedAt.toISOString(),
    draft_session_id: draft.draftSessionId
  };
}

export function draftToResource(draft: ChapterDraft): DraftResource {
  return DraftResourceSchema.parse({
    ...draftFields(draft),
    has_unpublished_draft: draft.draftContentTemp !== null
  });
}

export function chapterWorkbenchToResource(current: Readonly<ChapterWorkbench>): ChapterWorkbenchResource {
  const { chapter, approval, review, report, lastAdoption: last } = current;
  return ChapterWorkbenchSchema.parse({
    project_id: chapter.projectId,
    chapter_id: chapter.id,
    chapter_revision: chapter.revision,
    catalog_revision: current.catalogRevision,
    story_order_revision: current.storyOrderRevision,
    git_ref: chapter.gitRef,
    current_version_id: chapter.currentVersionId,
    draft: draftToResource(chapter),
    ...(current.draftEditable !== undefined && { draft_editable: current.draftEditable }),
    ...(last === undefined
      ? {}
      : {
          last_adoption: last && {
            adoption_id: last.id,
            ...(last.writingId !== undefined
              ? { writing_id: last.writingId }
              : { cli_contribution_id: last.cliContributionId }),
            before_version_id: last.beforeVersionId,
            chapter_revision: last.chapterRevision,
            draft_revision: last.resultRevision
          }
        }),
    approval: approval
      ? {
          id: approval.id,
          mode: approval.mode,
          version_id: approval.versionId,
          review_report_id: approval.reviewReportId,
          decided_at: approval.createdAt.toISOString()
        }
      : null,
    pending_reason: current.pendingReason,
    review: review
      ? {
          version_id: review.status === "legacy_unresolved" ? null : chapter.currentVersionId,
          progress: review
        }
      : null,
    report: report ? reviewReportRecordToSummary(report) : null,
    unresolved: unresolvedReviewChecks(review)
  });
}

export function draftDiscardToResponse(result: DraftDiscardResult): DraftDiscardResponse {
  return DraftDiscardResponseSchema.parse({
    chapter_id: result.chapterId,
    draft_revision: result.draftRevision,
    discarded: result.discarded,
    has_unpublished_draft: false
  });
}

export function adoptionToReceipt(result: AdoptionReceipt): DraftAdoptionReceipt {
  return DraftAdoptionReceiptSchema.parse({
    adoption_id: result.adoptionId,
    before_version_id: result.beforeVersionId,
    draft: draftSaveResultToResource(result.draft)
  });
}

/**
 * L2 草稿保存结果 → DraftPatchResponse（#19 PATCH /draft）。sync_status 恒为 "saved_to_l2"——本端点只写
 * 服务端 L2 草稿（draft_content_temp），不触发 Gitea/L3；draft_updated_at 是服务端权威时刻（非客户端提示）。
 * 经 schema.parse 兜底（与其它 wire 映射一致）。
 */
export function draftSaveResultToResource(result: Readonly<DraftSaveResult>): DraftPatchResponse {
  return DraftPatchResponseSchema.parse({
    chapter_id: result.chapterId,
    draft_revision: result.draftRevision,
    draft_updated_at: result.draftUpdatedAt.toISOString(),
    draft_base_chapter_revision: result.draftBaseChapterRevision,
    draft_base_git_ref: result.draftBaseGitRef,
    sync_status: "saved_to_l2"
  });
}

/**
 * 章节乐观锁冲突的 wire current 单源。
 *
 * 三种形状都经过对应 schema.parse，既保证首次冲突响应的 DTO，也保证幂等 failed_final 冻结的是同一份
 * JSON-safe 快照。git_ref 冲突不为 `latest_version` 额外访问 Gitea；该可选字段在 M1 直接省略。
 */
export function toChapterConflictCurrent(
  code: ChapterConflictErrorCode,
  chapter: Readonly<ChapterRecord>,
  autoReview?: AutoReviewSummary
): unknown {
  switch (code) {
    case "chapter.revision_conflict":
      return ChapterResourceSchema.parse({
        ...baseChapterFields(chapter),
        ...(autoReview === undefined ? {} : { auto_review: autoReview })
      });
    case "chapter.draft_revision_conflict":
    case "chapter.draft_base_conflict":
      return DraftConflictCurrentSchema.parse(draftFields(chapter));
    case "chapter.git_ref_conflict":
      return GitRefConflictCurrentSchema.parse({
        chapter_id: chapter.id,
        chapter_revision: chapter.revision,
        git_ref: chapter.gitRef
      });
  }
}

// 共享：domain 版本行 + commit message → ChapterVersionResource 字段（snake_case）。
// message = git commit 文案（D5：不存 chapter_versions，由 service 联 Gitea / publish 结果带出）；
// source 是 PG text，由 wire schema 的 z.enum(['writer','author','revert']) 校验（不合法即 parse 抛错，review #8）。
// ⚠️ source 取值集合分布在**三处**，扩展/修改须同步全部，漏一处则读接口 500（#28，known-issues 有沉淀）：
//   ① DB CHECK chapter_versions_source_check（migration 0002，写入即拒越界值——治本防线）；
//   ② core ChapterVersionSource 类型（chapter-version-repository.ts，写侧类型闸）；
//   ③ 此处 wire z.enum（读侧冗余校验——有了 DB CHECK 后正常不再触发，仅防手工 SQL 遗留脏数据）。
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
