/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供由 query-key 工厂驱动的精确 cache invalidation 与 draft remove 基元。
 */

import type { QueryClient } from "@tanstack/react-query";

import { qk } from "./query-keys.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

const PROPAGATE_REFETCH_ERROR = { throwOnError: true } as const;

export async function invalidateOutlineTree(
  queryClient: QueryClient,
  projectId: string,
  signal: AbortSignal
): Promise<void> {
  const queryKey = qk.outlineTree(projectId);
  // 无缓存时 TanStack 会复用在途读取；旧读取可能早于写入，不能作为写后的权威刷新。
  const previous = queryClient.getQueryCache().find({ queryKey, exact: true })?.promise;
  if (previous) await previous.catch(() => undefined);
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(queryClient)) throw new DOMException("Session 已轮换", "AbortError");
  await queryClient.invalidateQueries({ queryKey, exact: true }, PROPAGATE_REFETCH_ERROR);
}

export async function invalidateProjectList(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: qk.projects(), exact: true }, PROPAGATE_REFETCH_ERROR);
}

export async function invalidateRuleLists(
  queryClient: QueryClient,
  projectId: string,
  signal?: AbortSignal
): Promise<void> {
  const queryKey = qk.rulesRoot(projectId);
  // 首次列表读取尚无 data 时，TanStack 的 invalidate 会复用旧 promise；必须先让写前读取结束。
  const previous = queryClient
    .getQueryCache()
    .findAll({ queryKey })
    .flatMap((query) => (query.promise === undefined ? [] : [query.promise.catch(() => undefined)]));
  await Promise.all(previous);
  signal?.throwIfAborted();
  if (isRetiredSessionQueryClient(queryClient)) throw new DOMException("Session 已轮换", "AbortError");
  await queryClient.invalidateQueries({ queryKey }, PROPAGATE_REFETCH_ERROR);
}

export async function invalidateChapterDetails(queryClient: QueryClient, chapterId: string): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: qk.chapterRoot(chapterId) }, PROPAGATE_REFETCH_ERROR);
}

export async function invalidateChapterVersionList(
  queryClient: QueryClient,
  chapterId: string
): Promise<void> {
  // exact 防止 list refresh 把 immutable sha content 一并标 stale。
  await queryClient.invalidateQueries(
    { queryKey: qk.chapterVersions(chapterId), exact: true },
    PROPAGATE_REFETCH_ERROR
  );
}

export function removeChapterDraft(queryClient: QueryClient, chapterId: string): void {
  queryClient.removeQueries({ queryKey: qk.chapterDraft(chapterId), exact: true });
}

export async function invalidateChapterDraft(queryClient: QueryClient, chapterId: string): Promise<void> {
  // revert 只标 stale/refetch，不能像 discard/publish 一样提前清掉 L2 正文。
  await queryClient.invalidateQueries(
    { queryKey: qk.chapterDraft(chapterId), exact: true },
    PROPAGATE_REFETCH_ERROR
  );
}
