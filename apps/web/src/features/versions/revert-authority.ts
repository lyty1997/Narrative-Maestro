/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在章节编辑权内复核已选版本、正式章节和同章规则，拒绝保留值与旧确认。
 */

import { legacyVersionStatus } from "../chapters/draft-basis.ts";
import type { ChapterResource, ChapterVersionContentResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { qk } from "../../api/query-keys.ts";
import { hasVerifiedCursorPages } from "../../api/query-options.ts";
import {
  readCurrentChapterDetail,
  readFreshChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import {
  deriveReviewSubmissionPolicy,
  buildReviewSubmissionFields,
  type ReviewSubmissionPolicy,
  type ReviewSubmissionFields
} from "../chapters/review-submission-policy.ts";
import { readCurrentChapterPlan, readFreshChapterPlan } from "../rules/chapter-plan.ts";
import { projectVersions, readVersionTarget, type VersionPages } from "./queries.ts";
import type { VersionPage } from "./api.ts";

export interface RevertProposal {
  readonly kind: "ready";
  readonly chapter: Readonly<ChapterResource>;
  readonly target: Readonly<ChapterVersionContentResource>;
  readonly policy: ReviewSubmissionPolicy;
}

export class RevertChangedError extends Error {
  override readonly name = "RevertChangedError";
  constructor(message = "章节、本章安排或编辑权限已变化，请重新选择要恢复的版本。") {
    super(message);
  }
}

export function revertAllowed(chapter: Readonly<ChapterResource>): boolean {
  return legacyVersionStatus(chapter.status);
}

/** 必须是本工作台已提交的详情、已登记的历史项目和读到的那份正文。 */
export function checkedTarget(
  client: QueryClient,
  route: ChapterRoute,
  chapter: Readonly<ChapterResource>,
  shown: Readonly<ChapterVersionContentResource>
): Readonly<ChapterVersionContentResource> {
  if (
    !revertAllowed(chapter) ||
    readCurrentChapterDetail(client, route, false, "command") !== chapter ||
    shown.chapter_id.toLowerCase() !== route.chapterId
  )
    throw new RevertChangedError();
  const list = client
    .getQueryCache()
    .find<VersionPage, Error, VersionPages>({ queryKey: qk.chapterVersions(route.chapterId), exact: true });
  if (
    !list?.state.data ||
    list.state.status !== "success" ||
    list.state.fetchStatus !== "idle" ||
    !hasVerifiedCursorPages(client, list)
  )
    throw new RevertChangedError();
  const item = projectVersions(list.state.data, route.chapterId).find((v) => v.sha === shown.sha);
  const target = readVersionTarget(client, route.chapterId, shown.sha);
  if (
    !target ||
    item?.source !== target.source ||
    item.created_at !== target.created_at ||
    item.author_user_id !== target.author_user_id ||
    target.source !== shown.source ||
    target.author_user_id !== shown.author_user_id ||
    target.created_at !== shown.created_at ||
    target.message !== shown.message ||
    target.content_markdown !== shown.content_markdown
  )
    throw new RevertChangedError();
  return target;
}

export async function prepareRevert(
  client: QueryClient,
  route: ChapterRoute,
  expected: Readonly<ChapterResource>,
  target: Readonly<ChapterVersionContentResource>,
  signal: AbortSignal
): Promise<RevertProposal> {
  if (checkedTarget(client, route, expected, target) !== target) throw new RevertChangedError();
  const chapter = await readFreshChapterDetail(client, route, false, signal, "once");
  if (
    chapter.revision !== expected.revision ||
    chapter.status !== expected.status ||
    chapter.git_ref !== expected.git_ref ||
    chapter.latest_review?.id !== expected.latest_review?.id
  )
    throw new RevertChangedError();
  const { rule: currentRule } = await readFreshChapterPlan(client, chapter, signal);
  signal.throwIfAborted();
  if (checkedTarget(client, route, chapter, target) !== target) throw new RevertChangedError();
  const policy = deriveReviewSubmissionPolicy({
    operation: "revert",
    latestReport: chapter.latest_review,
    currentRule
  });
  if (!policy.canConfirm) throw new RevertChangedError("找不到本章的安排。请先到「章节安排」查看。");
  return Object.freeze({ kind: "ready", chapter, target, policy });
}

export function revertFields(
  client: QueryClient,
  route: ChapterRoute,
  proposal: RevertProposal,
  submit: boolean
): ReviewSubmissionFields {
  const { chapter, target, policy } = proposal;
  if (checkedTarget(client, route, chapter, target) !== target) throw new RevertChangedError();
  const rule = readCurrentChapterPlan(client, chapter)?.rule;
  if (!rule) throw new RevertChangedError();
  try {
    return buildReviewSubmissionFields(
      { operation: "revert", latestReport: chapter.latest_review, currentRule: rule },
      policy,
      submit
    );
  } catch {
    throw new RevertChangedError();
  }
}

export function observeRevertBasis(
  client: QueryClient,
  route: ChapterRoute,
  proposal: RevertProposal,
  changed: () => void
): () => void {
  const cache = client.getQueryCache();
  const { target } = proposal;
  const keys = [
    qk.chapter(route.chapterId, false),
    qk.chapterVersions(route.chapterId),
    qk.chapterVersionContent(route.chapterId, target.sha),
    qk.chapterRule(route.projectId, route.chapterId)
  ];
  const entries = keys.map((queryKey) => cache.find({ queryKey, exact: true }));
  return cache.subscribe((event) => {
    if ((event.type === "updated" || event.type === "removed") && entries.includes(event.query)) changed();
  });
}
