/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对工作稿的版本和原始章节依据，不依赖传输方式或时间。
 */

import { permitsWorkingDraft, type ChapterResource, type DraftResource } from "@narrative-maestro/shared";

type DraftState = Readonly<Pick<ChapterResource, "status" | "draft_substate" | "git_ref">>;

export function canReadDraft(chapter: DraftState): boolean {
  return permitsWorkingDraft(chapter.status, chapter.draft_substate, chapter.git_ref);
}

// 章节详情不含旧版历史和原任务的终止证据。两类入口需额外核对同一版的工作台。
export function needsDraftEligibility(chapter: DraftState): boolean {
  return chapter.status === "BACKLOG" || chapter.status === "DRAFTING";
}

export function canOpenDraft(chapter: DraftState, draftEditable?: boolean): boolean {
  return canReadDraft(chapter) && (!needsDraftEligibility(chapter) || draftEditable === true);
}

// 旧发布和回退仍有单独的入口限制。
export function legacyVersionStatus(status: ChapterResource["status"]): status is "USER_REVIEW" | "APPROVED" {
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
