/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中配置 M1 QueryClient 的 stale/gc/retry policy，拒绝未登记或 prefix-only 查询 key。
 */

import {
  notifyManager,
  QueryClient,
  type CancelOptions,
  type InvalidateOptions,
  type InvalidateQueryFilters,
  type QueryFilters,
  type QueryKey
} from "@tanstack/react-query";

import { cancelQueryBatch } from "./queued-query-requests.ts";
import { isChapterRuleKey, isRuleLinkKey } from "./query-keys.ts";
import { ApiPreResponseNetworkError } from "./transport-errors.ts";

export const QUERY_STALE_TIME_MS = {
  authMe: 60_000,
  projectList: 30_000,
  projectDetail: 15_000,
  localEvidence: Number.POSITIVE_INFINITY,
  directorMessages: 10_000,
  outlineTree: 15_000,
  ruleList: 15_000,
  chapterList: 15_000,
  chapterDetail: 15_000,
  chapterDraft: 0,
  chapterVersions: 15_000,
  chapterDiff: 15_000,
  immutableVersionContent: Number.POSITIVE_INFINITY
} as const;

export const QUERY_GC_TIME_MS = 5 * 60_000;
export const QUERY_NETWORK_RETRY_LIMIT = 1;

export type QueryClientRuntime = "browser" | "server";

export type QueryPolicyContractFailure = "prefix_only_query_key" | "unknown_query_key";

export class QueryPolicyContractError extends Error {
  override readonly name = "QueryPolicyContractError";
  readonly reason: QueryPolicyContractFailure;

  constructor(reason: QueryPolicyContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

function isKey(queryKey: QueryKey, ...segments: readonly unknown[]): boolean {
  return (
    queryKey.length === segments.length && segments.every((segment, index) => queryKey[index] === segment)
  );
}

export function staleTimeForQueryKey(queryKey: QueryKey): number {
  if (isKey(queryKey, "auth", "me")) return QUERY_STALE_TIME_MS.authMe;
  if (isKey(queryKey, "projects", "list")) return QUERY_STALE_TIME_MS.projectList;
  if (queryKey.length === 3 && queryKey[0] === "projects" && queryKey[1] === "detail") {
    return QUERY_STALE_TIME_MS.projectDetail;
  }
  if (
    queryKey.length === 3 &&
    ((queryKey[0] === "projects" && queryKey[1] === "reconciliation") ||
      (queryKey[0] === "director" &&
        (queryKey[1] === "message-evidence" || queryKey[1] === "input" || queryKey[1] === "pending-turn")))
  )
    return QUERY_STALE_TIME_MS.localEvidence;
  if (queryKey.length === 4 && queryKey[0] === "director" && queryKey[1] === "input")
    return QUERY_STALE_TIME_MS.localEvidence;
  if (
    queryKey.length === 3 &&
    queryKey[0] === "director" &&
    (queryKey[1] === "messages" || queryKey[1] === "workspace-messages")
  ) {
    return QUERY_STALE_TIME_MS.directorMessages;
  }
  if (queryKey.length === 3 && queryKey[0] === "outline" && queryKey[1] === "tree") {
    return QUERY_STALE_TIME_MS.outlineTree;
  }
  if (queryKey[0] === "rules" && queryKey[1] === "list") {
    if (queryKey.length === 3) {
      throw new QueryPolicyContractError(
        "prefix_only_query_key",
        "qk.rulesRoot(projectId) 只允许 prefix invalidation"
      );
    }
    if (isRuleLinkKey(queryKey)) return 0;
    if (queryKey.length === 4 || isChapterRuleKey(queryKey)) return QUERY_STALE_TIME_MS.ruleList;
  }
  if (queryKey[0] === "chapters" && queryKey[1] === "detail") {
    if (queryKey.length === 3) {
      throw new QueryPolicyContractError(
        "prefix_only_query_key",
        "qk.chapterRoot(chapterId) 只允许 prefix invalidation"
      );
    }
    if (queryKey.length === 4) return QUERY_STALE_TIME_MS.chapterDetail;
  }
  if (queryKey.length === 3 && queryKey[0] === "chapters" && queryKey[1] === "list") {
    return QUERY_STALE_TIME_MS.chapterList;
  }
  if (queryKey.length === 3 && queryKey[0] === "chapters" && queryKey[1] === "draft") {
    return QUERY_STALE_TIME_MS.chapterDraft;
  }
  if (queryKey[0] === "chapters" && queryKey[1] === "versions") {
    if (queryKey.length === 3) return QUERY_STALE_TIME_MS.chapterVersions;
    if (queryKey.length === 4) return QUERY_STALE_TIME_MS.immutableVersionContent;
  }
  if (queryKey.length === 5 && queryKey[0] === "chapters" && queryKey[1] === "diff") {
    return QUERY_STALE_TIME_MS.chapterDiff;
  }
  throw new QueryPolicyContractError(
    "unknown_query_key",
    "查询 key 未在 M1 QueryClient policy 中登记；必须先更新 query-key 工厂与 policy"
  );
}

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  // 只消费 transport 在 fetch 边界生成的名义标记；裸 TypeError 无法证明 HTTP Response 尚未到达。
  return failureCount < QUERY_NETWORK_RETRY_LIMIT && error instanceof ApiPreResponseNetworkError;
}

export function queryGcTimeForRuntime(runtime: QueryClientRuntime): number {
  return runtime === "browser" ? QUERY_GC_TIME_MS : Number.POSITIVE_INFINITY;
}

function currentQueryClientRuntime(): QueryClientRuntime {
  return typeof window === "undefined" ? "server" : "browser";
}

class AppQueryClient extends QueryClient {
  private readonly invalidationGenerations = new WeakMap<object, number>();
  private readonly invalidationListeners = new Set<() => void>();

  invalidationGeneration(query: object): number {
    return this.invalidationGenerations.get(query) ?? 0;
  }

  subscribeInvalidations(listener: () => void): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  override invalidateQueries<TKey extends QueryKey = QueryKey>(
    filters?: InvalidateQueryFilters<TKey>,
    options?: InvalidateOptions
  ): Promise<void> {
    // Query 在读取失败时也会设 isInvalidated；即使该标记已为 true，仍须记录显式失效。
    const queries = this.getQueryCache().findAll(filters);
    for (const query of queries)
      this.invalidationGenerations.set(query, this.invalidationGeneration(query) + 1);
    const invalidation = super.invalidateQueries(filters, options);
    // Query 已因后续页错误而 invalidated 时，TanStack 不会再次通知；代次仍须送达列表消费者。
    if (queries.length > 0)
      this.invalidationListeners.forEach((listener) => {
        listener();
      });
    return invalidation;
  }

  override async cancelQueries<TKey extends QueryKey = QueryKey>(
    filters?: QueryFilters<TKey>,
    options?: CancelOptions
  ): Promise<void> {
    const cancelOptions = { revert: true, ...options };
    const cache = this.getQueryCache();
    const cancellations = notifyManager.batch(() =>
      cancelQueryBatch(cache, cache.findAll(filters), cancelOptions)
    );
    await Promise.allSettled(cancellations);
  }
}

export function queryInvalidationGeneration(client: QueryClient, query: object): number | undefined {
  return client instanceof AppQueryClient ? client.invalidationGeneration(query) : undefined;
}

export function subscribeQueryInvalidations(client: QueryClient, listener: () => void): () => void {
  return client instanceof AppQueryClient ? client.subscribeInvalidations(listener) : () => undefined;
}

export function createAppQueryClient(runtime = currentQueryClientRuntime()): QueryClient {
  const client = new AppQueryClient({
    defaultOptions: {
      queries: {
        staleTime: (query) => staleTimeForQueryKey(query.queryKey),
        // Client Component 也参与 SSR；服务端必须保留 Infinity，避免 request-local cache 注册五分钟 timer。
        gcTime: queryGcTimeForRuntime(runtime),
        retry: shouldRetryQuery
      },
      mutations: {
        retry: false,
        // 默认 online 会把离线 mutation 暂停并在重连后自动执行，越过 feature owner 的显式继续门禁。
        // always 只表示立即调用 mutationFn；失败仍由 retry:false 与 feature settlement 状态机收敛。
        networkMode: "always"
      }
    }
  });
  // 这些 DTO 含作者自定义的 JSON 键；默认结构共享会在重建普通对象时覆盖 __proto__ 自有属性。
  for (const prefix of [
    ["projects", "detail"],
    ["outline", "tree"],
    ["rules", "list"]
  ]) {
    client.setQueryDefaults(prefix, { structuralSharing: false });
  }
  return client;
}
