/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供由 query-key 工厂驱动的精确 cache invalidation 与 draft remove 基元。
 */

import { isRequestTimeout, requestTimeout } from "./request-timeout.ts";
import {
  CancelledError,
  QueryObserver,
  matchQuery,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey
} from "@tanstack/react-query";

import { waitForOperation } from "./operation-utils.ts";
import { chapterReadPrefixes, isChapterRuleKey, isRuleLinkKey, qk } from "./query-keys.ts";
import { queryInvalidationGeneration } from "./query-policy.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

interface RefreshOwner {
  readonly owner: object;
  readonly signal: AbortSignal | undefined;
  readonly generation: number | undefined;
}
const refreshOwners = new WeakMap<Promise<unknown>, RefreshOwner>();
// TanStack 取消会新建 AbortError。保留同次物理读取的信号身份和重试上下文，
// 只有当前 owner 真正取消这次读取时才传递它的截止原因，旧 owner 不得跨次传播。
const physicalReads = new WeakMap<AbortSignal, AbortSignal>();
export function queryReadSignal({
  client,
  queryKey,
  signal
}: {
  client: QueryClient;
  queryKey: QueryKey;
  signal: AbortSignal;
}): AbortSignal {
  const existing = physicalReads.get(signal);
  if (existing) return existing;
  const pending = client.getQueryCache().find({ queryKey, exact: true })?.promise;
  if (!pending || signal.aborted) return signal;
  const relay = new AbortController();
  signal.addEventListener(
    "abort",
    () => {
      const owner = refreshOwners.get(pending)?.signal;
      relay.abort(owner?.aborted && isRequestTimeout(owner.reason) ? owner.reason : signal.reason);
    },
    { once: true }
  );
  physicalReads.set(signal, relay.signal);
  return relay.signal;
}

const readTraces = new WeakMap<Promise<unknown>, string>();

/** 只关联本次启动的物理读取。绑定到 queryFn 配置会令后续独立的焦点刷新也继承旧 trace。 */
export function queryReadTrace(client: QueryClient, queryKey: QueryKey): string | undefined {
  const pending = client.getQueryCache().find({ queryKey, exact: true })?.promise;
  return pending && readTraces.get(pending);
}

function startRead<T>(
  client: QueryClient,
  filters: QueryFilters,
  read: () => Promise<T>,
  traceId: string | undefined
): Promise<T> {
  if (!traceId) return read();
  // Query.fetch 在首个 queryFn 前同步发布 fetch，离线时也先登记。后续重试沿用同一 promise。
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "fetch") return;
    const { query } = event;
    if (query.promise && matchQuery(filters, query)) readTraces.set(query.promise, traceId);
  });
  try {
    return read();
  } finally {
    stop();
  }
}

/** 读取被取消或替换时，不可用回滚数据确认结果。持续观察者可等下一轮正式读取。 */
export class UncommittedQueryError extends Error {
  override readonly name = "UncommittedQueryError";
}

export class QueryReadTimeoutError extends Error {
  override readonly name = "QueryReadTimeoutError";
}

/** 单次刷新不属于轮询窗口。截止只传给这次读取，由 readWithQuerySignal 按实际请求归属回滚。 */
export async function withQueryReadTimeout<T>(
  owner: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  owner.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([owner, deadline.signal]);
  const timer = setTimeout(() => {
    deadline.abort(requestTimeout(new QueryReadTimeoutError("刷新等待超时")));
  }, 30_000);
  try {
    return await read(signal);
  } finally {
    clearTimeout(timer);
  }
}

/** 仅在取消同步回滚时核验实际在途的读取。外部失效、接管或会话结束均不构成超时证明。 */
export function isTimedOutRefresh(client: QueryClient, query: Pick<Query, "promise">): boolean {
  const read = query.promise && refreshOwners.get(query.promise);
  return (
    read?.signal?.reason instanceof QueryReadTimeoutError &&
    read.generation !== undefined &&
    read.generation === queryInvalidationGeneration(client, query)
  );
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
  read: () => Promise<T>,
  traceId?: string
): Promise<T> {
  signal?.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const pending = startRead(client, filters, read, traceId);
  // 同一事件循环发起的刷新可能共享 TanStack 的 promise；后发 owner 接管其取消权。
  const owner = {};
  const subscriptions: (() => void)[] = [];
  for (const query of client.getQueryCache().findAll(filters)) {
    if (query.promise)
      refreshOwners.set(query.promise, {
        owner,
        signal,
        generation: queryInvalidationGeneration(client, query)
      });
    // 元数据先返回时可令原正文视图卸载。最后一个观察者退出会取消在途请求，
    // 因此有独立取消信号的读取各自保留已有的订阅，直到本轮结束。被接手时
    // 新读取有自己的订阅，旧清理不会连带取消它。禁用自动读取，避免改变请求次数。
    if (signal && query.state.fetchStatus !== "idle" && query.getObserversCount() > 0)
      subscriptions.push(
        new QueryObserver(client, { ...query.options, queryKey: query.queryKey, enabled: false }).subscribe(
          () => undefined
        )
      );
  }
  let cancellation: Promise<void> | undefined;
  const cancelOwnedReads = (): Promise<void> =>
    (cancellation ??= client.cancelQueries({
      ...filters,
      predicate: (query) => query.promise !== undefined && refreshOwners.get(query.promise)?.owner === owner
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
    for (const release of subscriptions) release();
  }
}

type ReadFailurePolicy = "cancel-siblings" | "settle-all";

async function invalidateAndConfirmReads(
  client: QueryClient,
  filters: QueryFilters,
  failurePolicy: ReadFailurePolicy,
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
  const pending = [invalidation, ...reads.filter((read) => read !== undefined)];
  if (failurePolicy === "settle-all") {
    const results = await Promise.allSettled(pending);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  } else await Promise.all(pending);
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
  signal?: AbortSignal,
  traceId?: string,
  failurePolicy: ReadFailurePolicy = "cancel-siblings"
): Promise<void> {
  signal?.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  await client.cancelQueries(filters);
  await readWithQuerySignal(
    client,
    filters,
    signal,
    () => invalidateAndConfirmReads(client, filters, failurePolicy, signal),
    traceId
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

export async function invalidateChapterPlans(client: QueryClient, projectId: string): Promise<void> {
  // 关联同时改变新原章和原先按位置匹配的章。不能只撤下本次选择的目标章。
  const filters: QueryFilters = {
    queryKey: qk.rulesRoot(projectId),
    predicate: (query) => isChapterRuleKey(query.queryKey) || isRuleLinkKey(query.queryKey)
  };
  await client.cancelQueries(filters);
  // 共享视图的刷新由各自查询呈现。不能用它的成败推翻已确认的关联，或让其阻塞确认页。
  if (!isRetiredSessionQueryClient(client)) void client.invalidateQueries(filters);
}

export async function invalidateChapterList(
  queryClient: QueryClient,
  projectId: string,
  signal?: AbortSignal,
  traceId?: string
): Promise<void> {
  await replaceActiveReads(queryClient, { queryKey: qk.chapters(projectId), exact: true }, signal, traceId);
}

export async function invalidateChapterDetails(
  queryClient: QueryClient,
  chapterId: string,
  signal?: AbortSignal,
  traceId?: string
): Promise<void> {
  // 两种详情一起失效，但各自提交。正文暂时不可用时，取消元数据会使整页失去挂载依据，
  // 连带销毁尚未备份的编辑内容。仍由同一 signal 限制等待，任一失败都不能确认写入。
  await replaceActiveReads(
    queryClient,
    { queryKey: qk.chapterRoot(chapterId) },
    signal,
    traceId,
    "settle-all"
  );
}

export async function invalidateChapterVersionList(
  queryClient: QueryClient,
  chapterId: string,
  signal?: AbortSignal,
  traceId?: string
): Promise<void> {
  // exact 防止 list refresh 把 immutable sha content 一并标 stale。
  await replaceActiveReads(
    queryClient,
    { queryKey: qk.chapterVersions(chapterId), exact: true },
    signal,
    traceId
  );
}

export function removeChapterDraft(queryClient: QueryClient, chapterId: string): void {
  queryClient.removeQueries({ queryKey: qk.chapterDraft(chapterId), exact: true });
}

export async function invalidateChapterDraft(
  queryClient: QueryClient,
  chapterId: string,
  signal?: AbortSignal,
  traceId?: string
): Promise<void> {
  // 审核决定和回退都保留服务端草稿。让活动读取越过写入边界，非活动条目只标记失效。
  await replaceActiveReads(
    queryClient,
    { queryKey: qk.chapterDraft(chapterId), exact: true },
    signal,
    traceId
  );
}

/** 仅撤下已失去访问权的这一章。不得失效后自动重读，也不改变本机副本。 */
export function removeRevokedChapter(client: QueryClient, chapterId: string): void {
  for (const queryKey of chapterReadPrefixes(chapterId)) client.removeQueries({ queryKey });
  client.removeQueries({ predicate: (query) => isChapterRuleKey(query.queryKey, chapterId) });
}
