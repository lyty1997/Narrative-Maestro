/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：回退写后核实正式版、版本列表与保留草稿，独立识别已推进的章节。
 */

import type { ChapterResource, ChapterVersionResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import {
  invalidateChapterVersionList,
  isInterruptedQuery,
  readWithQuerySignal,
  withQueryReadTimeout,
  UncommittedQueryError
} from "../../api/query-cache.ts";
import { waitForOperation } from "../../api/operation-utils.ts";
import { qk } from "../../api/query-keys.ts";
import { hasVerifiedCursorPages } from "../../api/query-options.ts";
import { refreshChapterAfterWrite } from "../chapters/refresh-after-write.ts";
import {
  ChapterReadBehindError,
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../chapters/use-chapter-detail.ts";
import { draftBaseStatus, readChapterDraft } from "../chapters/draft-read.ts";
import {
  readVersionTarget,
  versionContentOptions,
  versionListOptions,
  projectVersions,
  type VersionPages
} from "./queries.ts";
import type { RevertOperation } from "./revert-api.ts";
import type { VersionPage } from "./api.ts";

export interface RevertReceipt {
  readonly operation: RevertOperation;
  readonly version: Readonly<ChapterVersionResource>;
}
export interface RevertResult extends RevertReceipt {
  readonly current: string;
  readonly revision: number;
  readonly draftRevision: number;
  readonly draft: ReturnType<typeof draftBaseStatus>;
}

async function refreshHistory(
  client: QueryClient,
  operation: RevertOperation,
  signal: AbortSignal
): Promise<VersionPages> {
  const {
    chapterId,
    identity: { traceId }
  } = operation;
  const exact = { queryKey: qk.chapterVersions(chapterId), exact: true };
  await invalidateChapterVersionList(client, chapterId, signal, traceId);
  // 发送后允许收起历史。没有活动观察者时仍须跨过写入边界读取新列表。
  const list = () => client.getQueryCache().find<VersionPage, Error, VersionPages>(exact);
  const existing = list();
  if (!existing || !hasVerifiedCursorPages(client, existing)) {
    await readWithQuerySignal(
      client,
      exact,
      signal,
      () => client.infiniteQuery(versionListOptions(client, chapterId)),
      traceId
    );
  }
  const query = list();
  if (!query?.state.data || query.state.status !== "success" || !hasVerifiedCursorPages(client, query))
    throw new UncommittedQueryError("未能核实回退后的版本列表。");
  return query.state.data;
}

async function registeredVersion(
  client: QueryClient,
  receipt: RevertReceipt,
  data: VersionPages,
  signal: AbortSignal
): Promise<void> {
  const { operation, version } = receipt;
  const { chapterId } = operation;
  let row = projectVersions(data, chapterId).find((item) => item.sha === version.sha);
  if (!row && data.pages.at(-1)?.next_cursor) {
    // 旧操作的重放可能落在已加载分页之外。按原 SHA 读取，不能以首页缺项推断历史丢失。
    const options = versionContentOptions({ chapter_id: chapterId, sha: version.sha });
    await readWithQuerySignal(
      client,
      { queryKey: options.queryKey, exact: true },
      signal,
      () => client.query(options),
      operation.identity.traceId
    );
    row = readVersionTarget(client, chapterId, version.sha);
  }
  // 回执记录本次操作的说明。历史列表来自原提交，同版时两者可以不同。
  if (
    row?.source !== version.source ||
    row.created_at !== version.created_at ||
    row.author_user_id !== version.author_user_id
  )
    throw new UncommittedQueryError("回退回执与已登记版本不一致。");
}

function verifyCurrent(
  receipt: RevertReceipt,
  chapter: Readonly<ChapterResource>,
  content: Readonly<ChapterResource>
): string {
  const { operation, version } = receipt;
  // 前向提交增加一次，送审再增加一次。允许更高版本，但不能用早期回执覆盖它。
  const expected =
    operation.revision +
    Number(operation.previous !== version.sha) +
    Number(operation.body.submit_for_review);
  const statusMatches = operation.body.submit_for_review
    ? chapter.status === "REVIEWING" &&
      chapter.auto_review?.status !== "legacy_unresolved" &&
      chapter.auto_review?.source === "chapter_revert"
    : chapter.status === operation.previousStatus;
  if (
    !chapter.git_ref ||
    chapter.revision < expected ||
    (chapter.revision === expected && (chapter.git_ref !== version.sha || !statusMatches)) ||
    (chapter.git_ref === version.sha && content.content_markdown !== operation.targetMarkdown)
  )
    throw new UncommittedQueryError("回退后的章节、正文或审核状态与回执不一致。");
  return chapter.git_ref;
}

async function readAfterRevert(
  client: QueryClient,
  operation: RevertOperation,
  signal: AbortSignal,
  detail: PromiseSettledResult<Readonly<ChapterResource>>
) {
  const current = (mode: boolean) => readCurrentChapterDetail(client, operation, mode, "command");
  const check = async (chapter: Readonly<ChapterResource>) => {
    const draft = await readChapterDraft(operation.chapterId, signal, operation.identity.traceId);
    signal.throwIfAborted();
    const content = current(true);
    if (
      !content ||
      chapter !== current(false) ||
      content.revision !== chapter.revision ||
      content.git_ref !== chapter.git_ref ||
      content.status !== chapter.status ||
      content.latest_review?.id !== chapter.latest_review?.id
    )
      throw new UncommittedQueryError("读取草稿期间章节已变化。");
    return { chapter, content, draft };
  };
  try {
    if (detail.status === "rejected") throw detail.reason;
    return await check(detail.value);
  } catch (error) {
    signal.throwIfAborted();
    if (
      !operation.body.submit_for_review ||
      !(isInterruptedQuery(error) || error instanceof ChapterReadBehindError)
    )
      throw error;
    // 重审交接会取消旧正文。等待轮询及报告页接手的 GET，不能再次失效整个章节或抢占其读取。
    const follow = async (mode: boolean) => {
      const entry = client
        .getQueryCache()
        .find({ queryKey: qk.chapter(operation.chapterId, mode), exact: true });
      if (entry?.promise && entry.state.fetchStatus !== "idle") await waitForOperation(entry.promise, signal);
      signal.throwIfAborted();
      return current(mode);
    };
    const chapter = await follow(false);
    if (!chapter || chapter.revision <= operation.revision) throw error;
    const content = await follow(true);
    if (!content || content.revision < chapter.revision)
      await readFreshChapterDetail(client, operation, true, signal, "once", operation.identity.traceId);
    return check(chapter);
  }
}

export async function refreshRevert(
  client: QueryClient,
  receipt: RevertReceipt,
  owner: AbortSignal
): Promise<RevertResult> {
  const { operation } = receipt;
  return withQueryReadTimeout(owner, async (signal) => {
    const [detail, history] = await Promise.allSettled([
      refreshChapterAfterWrite(client, operation, signal, operation.identity.traceId),
      refreshHistory(client, operation, signal)
    ]);
    signal.throwIfAborted();
    if (history.status === "rejected") throw history.reason;
    await registeredVersion(client, receipt, history.value, signal);
    const { chapter, content, draft } = await readAfterRevert(client, operation, signal, detail);
    const current = verifyCurrent(receipt, chapter, content);
    return Object.freeze({
      ...receipt,
      current,
      revision: chapter.revision,
      draftRevision: chapter.draft_revision,
      draft: draftBaseStatus(chapter, draft)
    });
  });
}
