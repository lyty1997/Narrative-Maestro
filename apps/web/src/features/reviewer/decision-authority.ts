/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验正式正文、最新报告和持锁后重读的章节与草稿身份。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import {
  readCurrentChapterDetail,
  readFreshChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import type { AcquireChapterWrite, ChapterWriteLease } from "../chapters/write-access.ts";
import type { DecisionTarget } from "./decision-api.ts";

export type ReviewDraft =
  | { readonly kind: "unsafe" }
  | { readonly kind: "protected"; readonly markdown: string | null; readonly isCurrent: () => boolean };

export interface ReviewAccess {
  readonly acquire: AcquireChapterWrite;
  readonly readDraft: (
    lease: ChapterWriteLease,
    chapter: Readonly<ChapterResource>,
    signal: AbortSignal
  ) => Promise<ReviewDraft>;
}

export interface ReviewPair {
  readonly metadata: Readonly<ChapterResource>;
  readonly content: Readonly<ChapterResource>;
  readonly target: DecisionTarget;
}

/** 两份数据都必须来自详情读取证明。这里不接受组件缓存的 Markdown 字符串或编辑器内容。 */
export function currentReviewPair(client: QueryClient, route: ChapterRoute): ReviewPair | null {
  const metadata = readCurrentChapterDetail(client, route, false, "command");
  const content = readCurrentChapterDetail(client, route, true, "command");
  const report = metadata?.latest_review;
  if (
    !metadata ||
    !content ||
    !report ||
    metadata.status !== "USER_REVIEW" ||
    content.status !== "USER_REVIEW" ||
    !metadata.git_ref ||
    report.chapter_id.toLowerCase() !== route.chapterId ||
    report.reviewed_git_ref !== metadata.git_ref ||
    content.content_markdown === undefined ||
    content.git_ref !== metadata.git_ref ||
    content.revision !== metadata.revision ||
    content.draft_revision !== metadata.draft_revision ||
    content.has_unpublished_draft !== metadata.has_unpublished_draft ||
    content.latest_review?.id.toLowerCase() !== report.id.toLowerCase() ||
    content.latest_review.reviewed_git_ref !== metadata.git_ref
  )
    return null;
  return Object.freeze({
    metadata,
    content,
    target: Object.freeze({
      projectId: route.projectId,
      chapterId: route.chapterId,
      revision: metadata.revision,
      reportId: report.id.toLowerCase(),
      gitRef: metadata.git_ref
    })
  });
}

export function sameReviewRead(client: QueryClient, route: ChapterRoute, expected: ReviewPair): boolean {
  const pair = currentReviewPair(client, route);
  return pair?.metadata === expected.metadata && pair.content === expected.content;
}

export class ReviewChangedError extends Error {
  override readonly name = "ReviewChangedError";
  constructor() {
    super("正文、报告或本章编辑权已变化，请重新核对。");
  }
}

/** 新的持锁期必须跨过之前的读取边界。即使两次拿到相同 SHA，也要求这次 GET 确实提交。 */
export async function rereadForDecision(
  client: QueryClient,
  route: ChapterRoute,
  expected: ReviewPair,
  signal: AbortSignal
): Promise<ReviewPair> {
  if (!sameReviewRead(client, route, expected)) throw new ReviewChangedError();
  const metadata = await readFreshChapterDetail(client, route, false, signal, "once");
  const before = expected.target;
  if (
    metadata.status !== "USER_REVIEW" ||
    metadata.revision !== before.revision ||
    metadata.latest_review?.id.toLowerCase() !== before.reportId ||
    metadata.git_ref !== before.gitRef ||
    metadata.latest_review.reviewed_git_ref !== before.gitRef
  )
    throw new ReviewChangedError();
  const content = await readFreshChapterDetail(client, route, true, signal, "once");
  const pair = currentReviewPair(client, route);
  if (pair?.metadata !== metadata || pair.content !== content) throw new ReviewChangedError();
  return pair;
}
