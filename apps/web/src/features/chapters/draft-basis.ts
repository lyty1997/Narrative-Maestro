/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对工作稿的版本和原始章节依据，不依赖传输方式或时间。
 */

import type { ChapterResource, DraftResource } from "@narrative-maestro/shared";

export function editableStatus(status: ChapterResource["status"]): status is "USER_REVIEW" | "APPROVED" {
  return status === "USER_REVIEW" || status === "APPROVED";
}

export function sameDraftVersion(
  chapter: Readonly<ChapterResource>,
  draft: Readonly<DraftResource>
): boolean {
  return (
    chapter.id.toLowerCase() === draft.chapter_id.toLowerCase() &&
    chapter.draft_revision === draft.draft_revision &&
    chapter.has_unpublished_draft === draft.has_unpublished_draft
  );
}

/** 先确认是同章同一份草稿，再区分没有稿、历史来源未知与来源明确但尚无正式版。 */
export function draftOrigin(
  chapter: Readonly<Pick<ChapterResource, "revision" | "git_ref">>,
  draft: Readonly<DraftResource>
): "empty" | "unknown" | "changed" | "current" {
  if (!draft.has_unpublished_draft) return "empty";
  if (draft.draft_base_chapter_revision === null) return "unknown";
  return draft.draft_base_chapter_revision === chapter.revision &&
    draft.draft_base_git_ref === chapter.git_ref
    ? "current"
    : "changed";
}
