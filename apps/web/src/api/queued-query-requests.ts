/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将排队命令的取消与实际 Query 条目绑定，按请求身份区分独立操作。
 */

import type { CancelOptions, Query, QueryCache } from "@tanstack/react-query";

type RequestQuery = Pick<Query, "promise" | "cancel" | "state" | "getObserversCount">;

class QueryRequests {
  readonly commands = new Set<() => void>();
  private readonly cancelled = new WeakSet<Promise<unknown>>();

  constructor(private readonly query: RequestQuery) {}

  active() {
    const promise = this.query.promise;
    if (!promise || this.query.state.fetchStatus === "idle" || this.cancelled.has(promise)) return;
    return { promise, direction: this.query.state.fetchMeta?.fetchMore?.direction };
  }

  cancelNetwork(options: CancelOptions): Promise<void> {
    const network = this.query.promise;
    if (network) this.cancelled.add(network);
    return this.query.cancel(options);
  }

  cancel(options: CancelOptions): Promise<void> {
    // 先结束此刻已登记的命令。回滚通知中登记的新命令可独立推进。
    for (const finish of [...this.commands]) finish();
    return this.cancelNetwork(options);
  }
}

const requestsByQuery = new WeakMap<RequestQuery, QueryRequests>();
const awaitingByCache = new WeakMap<QueryCache, Map<string, Set<() => void>>>();

// 新视图恢复已回收的键时，先登记意图再创建 Query。同步 added 监听器中的显式取消也能结束它。
export function registerBeforeQueryCreation(
  cache: QueryCache,
  queryHash: string,
  finish: () => void
): () => void {
  const byHash = awaitingByCache.get(cache) ?? new Map<string, Set<() => void>>();
  awaitingByCache.set(cache, byHash);
  const waiting = byHash.get(queryHash) ?? new Set<() => void>();
  byHash.set(queryHash, waiting);
  waiting.add(finish);
  return () => {
    if (waiting.delete(finish) && waiting.size === 0) byHash.delete(queryHash);
  };
}

export function queuedQueryRequests(cache: QueryCache, query: RequestQuery): QueryRequests {
  const known = requestsByQuery.get(query);
  if (known) return known;
  const requests = new QueryRequests(query);
  requestsByQuery.set(query, requests);
  const unsubscribe = cache.subscribe((event) => {
    if (event.query !== query) return;
    if (event.type === "removed") {
      unsubscribe();
      void requests.cancel({ silent: true });
    } else if (event.type === "observerRemoved" && query.getObserversCount() === 0) {
      // 订阅归零只释放无人使用的网络。命令由发起它的视图清理，显式取消或缓存移除才会清空整批命令。
      void requests.cancelNetwork({ revert: true });
    }
  });
  return requests;
}

export function cancelQueryAndCommands(
  cache: QueryCache,
  query: Query,
  options: CancelOptions
): Promise<void> {
  const waiting = awaitingByCache.get(cache)?.get(query.queryHash);
  if (waiting && cache.get(query.queryHash) === query) {
    for (const finish of [...waiting]) finish();
  }
  return requestsByQuery.get(query)?.cancel(options) ?? query.cancel(options);
}
