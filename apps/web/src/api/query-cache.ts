/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供由 query-key 工厂驱动的精确 cache invalidation 与 draft remove 基元。
 */

import { CancelledError, type QueryClient, type QueryFilters, type QueryKey } from "@tanstack/react-query";

import { waitForOperation } from "./operation-utils.ts";
import { qk } from "./query-keys.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

const PROPAGATE_REFETCH_ERROR = { throwOnError: true } as const;

const refreshOwners = new WeakMap<Promise<unknown>, object>();

/** 读取被取消或替换时，不可用回滚数据确认结果。持续观察者可等下一轮正式读取。 */
export class UncommittedQueryError extends Error {
  override readonly name = "UncommittedQueryError";
}

export function isInterruptedQuery(error: unknown): boolean {
  return error instanceof UncommittedQueryError || error instanceof CancelledError;
}

/** 取消会让 query() 兑现为回滚值。对账只接受本轮 GET 提交且仍属于该条目的原始数据。 */
export async function readCommittedQuery<T>(
  client: QueryClient,
  queryKey: QueryKey,
  read: () => Promise<T>
): Promise<T> {
  const cache = client.getQueryCache();
  const { queryHash } = client.defaultQueryOptions({ queryKey });
  let committed: { query: object; data: unknown } | undefined;
  const stop = cache.subscribe((event) => {
    if (event.type !== "updated" || event.query.queryHash !== queryHash) return;
    if (event.action.type === "success") {
      committed = event.action.manual ? undefined : { query: event.query, data: event.action.data };
    }
  });
  try {
    const data = await read();
    const query = cache.get(queryHash);
    if (
      !query ||
      committed?.query !== query ||
      committed.data !== data ||
      query.state.data !== data ||
      query.state.status !== "success" ||
      query.state.fetchStatus !== "idle" ||
      query.state.isInvalidated
    )
      throw new UncommittedQueryError("查询尚未完成权威读取");
    return data;
  } finally {
    stop();
  }
}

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
  let cancellation: Promise<void> | undefined;
  const cancelOwnedReads = (): Promise<void> =>
    (cancellation ??= client.cancelQueries({
      ...filters,
      predicate: (query) => query.promise !== undefined && refreshOwners.get(query.promise) === owner
    }));
  const abort = (): void => {
    void cancelOwnedReads();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const value = await (signal ? waitForOperation(pending, signal) : pending);
    signal?.throwIfAborted();
    return value;
  } catch (error: unknown) {
    // 一次刷新可能包含多个读取；任意一个失败或等待被取消，都要回收仍由本次持有的读取。
    await cancelOwnedReads();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

async function invalidateAndConfirmReads(
  client: QueryClient,
  filters: QueryFilters,
  signal?: AbortSignal
): Promise<void> {
  const cache = client.getQueryCache();
  const active = cache.findAll({ ...filters, type: "active" }).map((query) => ({
    query,
    updates: query.state.dataUpdateCount
  }));
  // invalidateQueries 会放弃等待 paused 的 fetch。保留其默认拒绝处理，下面从各次读取取回真实结果。
  const invalidation = client.invalidateQueries(filters);
  const reads = active.map(({ query }) => {
    if (!signal && query.state.fetchStatus === "paused")
      return Promise.reject(new Error("活动查询尚未完成，网络读取已暂停"));
    return query.promise;
  });
  await Promise.all([invalidation, ...reads]);
  for (const { query, updates } of active) {
    const state = query.state;
    if (state.status === "error")
      throw state.error instanceof Error
        ? state.error
        : new Error("活动查询读取失败", { cause: state.error });
    if (cache.get(query.queryHash) !== query || state.isInvalidated || state.dataUpdateCount <= updates)
      throw new Error("活动查询尚未完成权威读取");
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
    invalidateAndConfirmReads(client, filters, signal)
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
  await replaceActiveReads(queryClient, { queryKey: qk.projects(), exact: true });
}

export async function invalidateRuleLists(
  queryClient: QueryClient,
  projectId: string,
  signal?: AbortSignal
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.rulesRoot(projectId) }, signal);
}

export async function invalidateChapterList(
  queryClient: QueryClient,
  projectId: string,
  signal?: AbortSignal
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.chapters(projectId), exact: true }, signal);
}

export async function invalidateChapterDetails(
  queryClient: QueryClient,
  chapterId: string,
  signal?: AbortSignal
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.chapterRoot(chapterId) }, signal);
}

export async function invalidateChapterVersionList(
  queryClient: QueryClient,
  chapterId: string,
  signal?: AbortSignal
): Promise<void> {
  // exact 防止 list refresh 把 immutable sha content 一并标 stale。
  await replaceActiveReads(queryClient, { queryKey: qk.chapterVersions(chapterId), exact: true }, signal);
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
