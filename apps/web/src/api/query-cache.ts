/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供由 query-key 工厂驱动的精确 cache invalidation 与 draft remove 基元。
 */

import type { QueryClient, QueryFilters } from "@tanstack/react-query";

import { waitForOperation } from "./operation-utils.ts";
import { qk } from "./query-keys.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

const PROPAGATE_REFETCH_ERROR = { throwOnError: true } as const;

const refreshOwners = new WeakMap<Promise<unknown>, object>();

/** 截止只取消本次启动的读取；晚到的旧 owner 无权取消替代它的新查询。 */
export async function readWithQuerySignal<T>(
  client: QueryClient,
  filters: QueryFilters,
  signal: AbortSignal | undefined,
  read: () => Promise<T>
): Promise<T> {
  signal?.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const pending = read();
  // 同一事件循环发起的刷新可能共享 TanStack 的 promise；后发 owner 接管其取消权。
  const owner = {};
  for (const query of client.getQueryCache().findAll(filters))
    if (query.promise) refreshOwners.set(query.promise, owner);
  const abort = () => {
    void client.cancelQueries({
      ...filters,
      predicate: (query) => query.promise !== undefined && refreshOwners.get(query.promise) === owner
    });
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const value = await (signal ? waitForOperation(pending, signal) : pending);
    signal?.throwIfAborted();
    return value;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
async function replaceActiveReads(
  client: QueryClient,
  filters: QueryFilters,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  await client.cancelQueries(filters);
  await readWithQuerySignal(client, filters, signal, () =>
    client.invalidateQueries(filters, PROPAGATE_REFETCH_ERROR)
  );
}

export async function invalidateOutlineTree(
  queryClient: QueryClient,
  projectId: string,
  signal: AbortSignal
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.outlineTree(projectId), exact: true }, signal);
}

export async function invalidateProjectList(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: qk.projects(), exact: true }, PROPAGATE_REFETCH_ERROR);
}

export async function invalidateRuleLists(
  queryClient: QueryClient,
  projectId: string,
  signal?: AbortSignal
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.rulesRoot(projectId) }, signal);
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
