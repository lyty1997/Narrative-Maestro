/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：发布与回退后并行重读版本列表、详情和草稿，核实版本登记与审核交接。
 */

import type { ChapterResource, ChapterVersionResource, DraftResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import {
  invalidateChapterVersionList,
  isInterruptedQuery,
  readWithQuerySignal,
  withQueryReadTimeout,
  UncommittedQueryError
} from "../../api/query-cache.ts";
import { waitForOperation, equalOperationJson } from "../../api/operation-utils.ts";
import { qk } from "../../api/query-keys.ts";
import { hasVerifiedCursorPages } from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { refreshChapterAfterWrite, retireChapterWrite } from "../chapters/refresh-after-write.ts";
import {
  ChapterReadBehindError,
  type ChapterRoute,
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../chapters/use-chapter-detail.ts";
import { readChapterDraft } from "../chapters/draft-read.ts";
import { captureDraftConfirmation } from "../editor/draft-query.ts";
import {
  readVersionTarget,
  versionContentOptions,
  versionListOptions,
  projectVersions,
  type VersionPages
} from "./queries.ts";
import type { VersionPage } from "./api.ts";

interface VersionWrite extends ChapterRoute {
  readonly revision: number;
  readonly identity: { readonly traceId: string };
  readonly body: { readonly submit_for_review: boolean };
}

export interface VersionReceipt {
  readonly operation: VersionWrite;
  readonly version: Readonly<ChapterVersionResource>;
}

export interface VersionRead {
  readonly chapter: Readonly<ChapterResource>;
  readonly content: Readonly<ChapterResource>;
  readonly draft: Readonly<DraftResource>;
  readonly current: () => boolean;
}

/** 只使没有后续请求接管的缓存失效，迟到的操作不能取消新编辑者的读取。 */
export function retireVersionWrite(client: QueryClient, operation: VersionWrite): void {
  if (isRetiredSessionQueryClient(client)) return;
  retireChapterWrite(client, operation);
  void client.invalidateQueries({
    queryKey: qk.chapterVersions(operation.chapterId),
    exact: true,
    fetchStatus: "idle",
    refetchType: "none"
  });
}

/** 新版和送审各推进一次。恰好多一步时只可能是 Reviewer 同事务写报告和转入待决定。 */
export function matchesVersionState(
  { operation, version }: VersionReceipt,
  chapter: Readonly<ChapterResource>,
  previous: string | null,
  previousStatus: ChapterResource["status"],
  source: "author_publish" | "chapter_revert"
): boolean {
  const submit = operation.body.submit_for_review;
  const expected = operation.revision + Number(previous !== version.sha) + Number(submit);
  if (chapter.revision < expected) return false;
  if (chapter.revision === expected) {
    return (
      chapter.git_ref === version.sha &&
      (submit
        ? chapter.status === "REVIEWING" &&
          chapter.auto_review?.status !== "legacy_unresolved" &&
          chapter.auto_review?.source === source
        : chapter.status === previousStatus)
    );
  }
  if (submit && chapter.revision === expected + 1) {
    const report = chapter.latest_review;
    return (
      chapter.status === "USER_REVIEW" &&
      chapter.git_ref === version.sha &&
      report?.chapter_id.toLowerCase() === operation.chapterId &&
      report.reviewed_git_ref === version.sha &&
      report.reviewed_chapter_revision === expected
    );
  }
  // 再往后可能还有用户决定和其他正式版本，不能要求重演中间态。
  return true;
}

async function refreshHistory(
  client: QueryClient,
  operation: VersionWrite,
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
    throw new UncommittedQueryError("未能核实保存版本后的版本列表。");
  return query.state.data;
}

async function registeredVersion(
  client: QueryClient,
  receipt: VersionReceipt,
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
    throw new UncommittedQueryError("保存版本回执与已登记版本不一致。");
}

async function readAfterWrite(
  client: QueryClient,
  operation: VersionWrite,
  signal: AbortSignal,
  detail: PromiseSettledResult<Readonly<ChapterResource>>
) {
  const current = (mode: boolean) => readCurrentChapterDetail(client, operation, mode, "command");
  const check = async (chapter: Readonly<ChapterResource>) => {
    const confirm = captureDraftConfirmation(client, operation.chapterId);
    const draft = await readChapterDraft(client, operation.chapterId, signal, operation.identity.traceId);
    signal.throwIfAborted();
    const content = current(true);
    if (
      !content ||
      chapter !== current(false) ||
      content.revision !== chapter.revision ||
      content.git_ref !== chapter.git_ref ||
      content.status !== chapter.status ||
      !equalOperationJson(content.latest_review, chapter.latest_review)
    )
      throw new UncommittedQueryError("读取草稿期间章节已变化。");
    return {
      chapter,
      content,
      draft,
      confirmDraft: () => confirm?.(draft),
      current: () => chapter === current(false) && content === current(true)
    };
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

export async function refreshWrittenVersion(
  client: QueryClient,
  receipt: VersionReceipt,
  owner: AbortSignal
): Promise<VersionRead & { readonly confirmDraft: () => void }> {
  const { operation } = receipt;
  return withQueryReadTimeout(owner, async (signal) => {
    const [detail, history] = await Promise.allSettled([
      refreshChapterAfterWrite(client, operation, signal, operation.identity.traceId),
      refreshHistory(client, operation, signal)
    ]);
    signal.throwIfAborted();
    if (history.status === "rejected") throw history.reason;
    await registeredVersion(client, receipt, history.value, signal);
    return readAfterWrite(client, operation, signal, detail);
  });
}
