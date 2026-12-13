/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为章节写入后的详情、草稿与列表建立新的权威读取边界。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import {
  invalidateChapterDetails,
  invalidateChapterDraft,
  invalidateChapterList,
  withQueryReadTimeout,
  UncommittedQueryError
} from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { readCurrentChapterDetail, readFreshChapterDetail, type ChapterRoute } from "./use-chapter-detail.ts";

/** 本轮读取由其 signal 归还。离页不能取消接手者的读取或失效已经推进的正式版。 */
export function retireChapterWrite(
  client: QueryClient,
  route: ChapterRoute & { readonly revision: number }
): void {
  if (isRetiredSessionQueryClient(client)) return;
  const filters: QueryFilters[] = [
    {
      queryKey: qk.chapterRoot(route.chapterId),
      predicate: ({ state: { data } }) =>
        !(
          typeof data === "object" &&
          data !== null &&
          "revision" in data &&
          typeof data.revision === "number" &&
          data.revision > route.revision
        )
    },
    { queryKey: qk.chapters(route.projectId), exact: true },
    { queryKey: qk.chapterDraft(route.chapterId), exact: true }
  ];
  for (const filter of filters) {
    void client.invalidateQueries({ ...filter, fetchStatus: "idle", refetchType: "none" });
  }
}

/** 只使用失效后已提交的 GET。模式未挂载时补读，不能把幂等响应作为当前状态。 */
export async function refreshChapterAfterWrite(
  client: QueryClient,
  route: ChapterRoute,
  owner: AbortSignal,
  traceId: string
): Promise<Readonly<ChapterResource>> {
  return withQueryReadTimeout(owner, async (signal) => {
    const results = await Promise.allSettled([
      invalidateChapterDetails(client, route.chapterId, signal, traceId),
      invalidateChapterList(client, route.projectId, signal, traceId),
      invalidateChapterDraft(client, route.chapterId, signal, traceId)
    ]);
    signal.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    const current = (mode: boolean) => readCurrentChapterDetail(client, route, mode, "command");
    const read = (mode: boolean) => readFreshChapterDetail(client, route, mode, signal, "once", traceId);
    const metadata = current(false) ?? (await read(false));
    if (!metadata.git_ref) return metadata;
    const content = current(true) ?? (await read(true));
    if (
      current(false) !== metadata ||
      current(true) !== content ||
      metadata.revision !== content.revision ||
      metadata.status !== content.status ||
      metadata.git_ref !== content.git_ref ||
      metadata.latest_review?.id.toLowerCase() !== content.latest_review?.id.toLowerCase()
    )
      throw new UncommittedQueryError("章节信息与正式正文不一致，请重新读取。");
    return metadata;
  });
}
