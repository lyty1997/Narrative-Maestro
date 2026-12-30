/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 M1 查询的完整 key、pageParam 与 operation trace 重建为 typed feature API 请求。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import {
  infiniteQueryOptions,
  queryOptions,
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey,
  type UseInfiniteQueryOptions,
  type UseQueryOptions
} from "@tanstack/react-query";

import { trackChapterProjectRead } from "./chapter-project.ts";
import { isTemporaryApiReadFailure } from "./client.ts";
import { queryReadTrace, queryReadSignal } from "./query-cache.ts";
import {
  canonicalizeRuleListFilters,
  qk,
  type ChapterDetailQueryKey,
  type ChapterListQueryKey,
  type ChapterVersionListKey,
  type OutlineTreeQueryKey,
  type ProjectDetailQueryKey,
  type ProjectListQueryKey,
  type RuleListQueryKey,
  type RuleQueryFilters
} from "./query-keys.ts";
import { readProjectWithReconciliation } from "./project-reconciliation.ts";
import { queryInvalidationGeneration } from "./query-policy.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

export const PROJECT_LIST_PAGE_SIZE = 20 as const;
export const RULE_LIST_PAGE_SIZE = 20 as const;
export const CHAPTER_LIST_PAGE_SIZE = 50 as const;
export const VERSION_PAGE_SIZE = 20 as const;

export type QueryInputContractFailure = "malformed_query_key" | "invalid_page_param";

export class QueryInputContractError extends Error {
  override readonly name = "QueryInputContractError";
  readonly reason: QueryInputContractFailure;

  constructor(reason: QueryInputContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface CursorPage {
  readonly next_cursor: string | null;
}

export class CursorReadAuthorityError extends Error {
  override readonly name = "CursorReadAuthorityError";
}

interface CursorReadProof {
  readonly client: QueryClient;
  readonly query: Query;
  readonly generation: number;
  readonly prefix?: CursorCommit;
  lastPage?: CursorPage;
}

interface CursorCommit {
  readonly nextCursor: string | null;
  readonly data: unknown;
  readonly generation: number;
  readonly updateCount: number;
}

// 取消会回滚 Query.state（含 isInvalidated），不会撤销显式失效。每次提交都把
// 数据引用和代次绑定到实际 Query，首页、整链刷新和续页使用同一份证据。
const cursorCommits = new WeakMap<object, CursorCommit>();
const temporaryPageFailures = new WeakMap<Error, CursorCommit>();
const cursorReads = new WeakMap<AbortSignal, CursorReadProof>();
const cursorReadProofs = new WeakMap<object, CursorReadProof>();

export function hasVerifiedCursorPages(client: QueryClient, query: Pick<Query, "state">): boolean {
  const commit = cursorCommits.get(query);
  const { state } = query;
  if (
    !commit ||
    commit.data !== state.data ||
    commit.updateCount !== state.dataUpdateCount ||
    commit.generation !== queryInvalidationGeneration(client, query) ||
    isRetiredSessionQueryClient(client)
  )
    return false;
  if (state.status === "success") return !state.isInvalidated;
  // 只有沿这份快照续页的临时错误才可保留原行，刷新失败不能降级为续页失败。
  return (
    state.status === "error" &&
    state.fetchMeta?.fetchMore?.direction === "forward" &&
    state.error !== null &&
    temporaryPageFailures.get(state.error) === commit
  );
}

function assertCursorReadProof(proof: CursorReadProof): void {
  if (
    isRetiredSessionQueryClient(proof.client) ||
    proof.client.getQueryCache().get(proof.query.queryHash) !== proof.query ||
    queryInvalidationGeneration(proof.client, proof.query) !== proof.generation ||
    (proof.prefix !== undefined &&
      (cursorCommits.get(proof.query) !== proof.prefix || !hasVerifiedCursorPages(proof.client, proof.query)))
  )
    throw new CursorReadAuthorityError("列表读取期间已失效，请重新读取");
}

async function readCursorPage<TPage extends CursorPage>(
  {
    client,
    queryKey,
    signal,
    pageParam
  }: { client: QueryClient; queryKey: QueryKey; signal: AbortSignal; pageParam: string | null },
  fetchPage: () => Promise<TPage>
): Promise<TPage> {
  let proof = cursorReads.get(signal);
  if (proof === undefined) {
    const query = client.getQueryCache().find({ queryKey, exact: true });
    const generation = query && queryInvalidationGeneration(client, query);
    if (query === undefined || generation === undefined)
      throw new CursorReadAuthorityError("列表读取缺少可验证的查询身份");
    trackChapterProjectRead(client, query, generation, () => hasVerifiedCursorPages(client, query));
    // 仅首个请求已有 cursor 时才是续页。整链重读的后续页共用本轮的 signal。
    const prefix = pageParam === null ? undefined : cursorCommits.get(query);
    // 重建整链必须从首页开始。续页只有在追加到原前缀的操作中才有效，
    // 即使游标恰好相同，拿它充当 initialPageParam 也会丢掉之前的行。
    if (pageParam !== null && (!prefix || query.state.fetchMeta?.fetchMore?.direction !== "forward"))
      throw new CursorReadAuthorityError("列表缺少可追加的已验证前缀");
    proof = { client, query, generation, ...(prefix ? { prefix } : {}) };
    cursorReads.set(signal, proof);
  }
  assertCursorReadProof(proof);
  // 续页必须来自这条链的末页。只原样比较不透明游标，不能借另一列表的游标跳过中间版本。
  const expected = proof.lastPage ? proof.lastPage.next_cursor : (proof.prefix?.nextCursor ?? null);
  if (
    proof.client !== client ||
    client.getQueryCache().find({ queryKey, exact: true }) !== proof.query ||
    pageParam !== expected ||
    (pageParam === null && (proof.prefix !== undefined || proof.lastPage !== undefined))
  )
    throw new CursorReadAuthorityError("游标与本次列表读取不一致");
  try {
    const page = await fetchPage();
    signal.throwIfAborted();
    assertCursorReadProof(proof);
    // 整链重读只提交最后一页。中间页不能再被单独回填，冒充另一次成功。
    if (proof.lastPage) cursorReadProofs.delete(proof.lastPage);
    proof.lastPage = page;
    cursorReadProofs.set(page, proof);
    return page;
  } catch (error) {
    if (proof.prefix && !signal.aborted && error instanceof Error && isTemporaryApiReadFailure(error))
      temporaryPageFailures.set(error, proof.prefix);
    throw error;
  }
}

/** 在 Query 发布 success 前复核；select 产生的行数组和手工写入都不产生读取证明。 */
function commitCursorRead(_previous: unknown, next: unknown): unknown {
  if (!next || typeof next !== "object" || !("pages" in next) || !Array.isArray(next.pages)) return next;
  const last: unknown = next.pages.at(-1);
  if (!last || typeof last !== "object") return next;
  const proof = cursorReadProofs.get(last);
  if (proof === undefined) return next;
  cursorReadProofs.delete(last);
  assertCursorReadProof(proof);
  cursorCommits.set(proof.query, {
    nextCursor: proof.lastPage?.next_cursor ?? null,
    data: next,
    generation: proof.generation,
    updateCount: proof.query.state.dataUpdateCount + 1
  });
  return next;
}

export interface QueryOperationContext {
  readonly signal: AbortSignal;
  readonly traceId: string;
}

export type QueryTraceIdFactory = () => string;

export interface ProjectListPageRequest {
  readonly limit: typeof PROJECT_LIST_PAGE_SIZE;
  readonly cursor?: string;
}

export interface ProjectDetailRequest {
  readonly project_id: string;
}

export interface OutlineTreeRequest {
  readonly project_id: string;
}

export interface RuleListPageRequest {
  readonly project_id: string;
  readonly chapter_number?: number;
  readonly volume_id?: string;
  readonly limit: typeof RULE_LIST_PAGE_SIZE;
  readonly cursor?: string;
}

export interface ChapterListPageRequest {
  readonly project_id: string;
  readonly limit: typeof CHAPTER_LIST_PAGE_SIZE;
  readonly cursor?: string;
}

export interface ChapterVersionListRequest {
  readonly chapter_id: string;
  readonly limit: typeof VERSION_PAGE_SIZE;
  readonly cursor?: string;
}

export interface ChapterDetailRequest {
  readonly chapter_id: string;
  readonly include_content: "true" | "false";
}

interface CursorQueryContext<TQueryKey extends QueryKey> {
  readonly queryKey: TQueryKey;
  readonly pageParam: string | null;
}

type CursorInfiniteQueryOptions<
  TPage extends CursorPage,
  TQueryKey extends QueryKey
> = UseInfiniteQueryOptions<TPage, Error, InfiniteData<TPage, string | null>, TQueryKey, string | null>;

export type CursorPageFetcher<TRequest, TPage extends CursorPage> = (
  request: TRequest,
  context: QueryOperationContext
) => Promise<TPage>;

interface CursorChain<Page> {
  restore(data: InfiniteData<Page, string | null>): void;
  append(page: Page, param: string | null): void;
}

/** 在写入缓存前逐页校验。整链刷新从空链开始，只有独立续页才恢复已验证的前缀。 */
export function withCursorChain<Request extends { readonly cursor?: string }, Page extends CursorPage>(
  client: QueryClient,
  key: QueryKey,
  fetchPage: CursorPageFetcher<Request, Page>,
  createChain: () => CursorChain<Page>
): CursorPageFetcher<Request, Page> {
  const reads = new WeakMap<AbortSignal, CursorChain<Page>>();
  return async (request, context) => {
    let chain = reads.get(context.signal);
    if (!chain) {
      chain = createChain();
      if (request.cursor !== undefined) {
        const data = client.getQueryData<InfiniteData<Page, string | null>>(key);
        if (!data) throw new CursorReadAuthorityError("列表缺少已验证的首页");
        chain.restore(data);
      }
      reads.set(context.signal, chain);
    }
    const page = await fetchPage(request, context);
    context.signal.throwIfAborted();
    chain.append(page, request.cursor ?? null);
    return page;
  };
}

export type ResourceFetcher<TRequest, TData> = (
  request: TRequest,
  context: QueryOperationContext
) => Promise<TData>;

// 同一 Query.fetch 在重试前可能换用另一观察者的 queryFn。signal 才是这次读取的
// 共享身份，下一次独立读取（即使 key 相同）会得到新的 signal。
const contextBySignal = new WeakMap<AbortSignal, QueryOperationContext>();

export function createQueryOperationContextOwner(
  createTraceId: QueryTraceIdFactory = createUuidV7
): (signal: AbortSignal, traceId?: string) => QueryOperationContext {
  return (signal, traceId) => {
    let context = contextBySignal.get(signal);
    if (context === undefined) {
      context = Object.freeze({ signal, traceId: traceId ?? createTraceId() });
      contextBySignal.set(signal, context);
    }
    return context;
  };
}

function malformedQueryKey(message: string): QueryInputContractError {
  return new QueryInputContractError("malformed_query_key", message);
}

function assertStringDimension(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw malformedQueryKey(`${label} 必须是非空字符串`);
  }
}

function cursorField(pageParam: unknown): Readonly<{ cursor?: string }> {
  if (pageParam === null) {
    return {};
  }
  if (typeof pageParam !== "string") {
    throw new QueryInputContractError("invalid_page_param", "cursor pageParam 必须是 string 或 null");
  }
  return { cursor: pageParam };
}

function parseProjectListKey(queryKey: readonly unknown[]): void {
  if (queryKey.length !== 2 || queryKey[0] !== "projects" || queryKey[1] !== "list") {
    throw malformedQueryKey("Project list query key 必须来自 qk.projects() ");
  }
}

function parseProjectDetailKey(queryKey: readonly unknown[]): string {
  if (queryKey.length !== 3 || queryKey[0] !== "projects" || queryKey[1] !== "detail") {
    throw malformedQueryKey("Project detail query key 必须来自 qk.project(projectId)");
  }
  const projectId = queryKey[2];
  assertStringDimension(projectId, "Project detail projectId");
  return projectId;
}

function parseChapterListKey(queryKey: readonly unknown[]): string {
  if (queryKey.length !== 3 || queryKey[0] !== "chapters" || queryKey[1] !== "list") {
    throw malformedQueryKey("Chapter list query key 必须来自 qk.chapters(projectId)");
  }
  const projectId = queryKey[2];
  assertStringDimension(projectId, "Chapter list projectId");
  return projectId;
}

function parseRuleListKey(queryKey: readonly unknown[]): Readonly<{
  projectId: string;
  filters: ReturnType<typeof canonicalizeRuleListFilters>;
}> {
  if (queryKey.length !== 4 || queryKey[0] !== "rules" || queryKey[1] !== "list") {
    throw malformedQueryKey("Rule list query key 必须来自 qk.rules(projectId, filters)");
  }
  const projectId = queryKey[2];
  assertStringDimension(projectId, "Rule list projectId");

  const rawFilters = queryKey[3];
  if (typeof rawFilters !== "object" || rawFilters === null || Array.isArray(rawFilters)) {
    throw malformedQueryKey("Rule list query key 缺少 canonical filters");
  }
  const filterKeys = Object.keys(rawFilters).sort();
  if (filterKeys.length !== 2 || filterKeys[0] !== "chapter_number" || filterKeys[1] !== "volume_id") {
    throw malformedQueryKey("Rule list canonical filters 必须显式包含 chapter_number/volume_id");
  }

  const chapterNumber: unknown = Reflect.get(rawFilters, "chapter_number");
  const volumeId: unknown = Reflect.get(rawFilters, "volume_id");
  if (chapterNumber !== null && typeof chapterNumber !== "number") {
    throw malformedQueryKey("Rule list canonical chapter_number 必须是 number 或 null");
  }
  if (volumeId !== null && typeof volumeId !== "string") {
    throw malformedQueryKey("Rule list canonical volume_id 必须是 string 或 null");
  }

  const canonical = canonicalizeRuleListFilters({
    ...(chapterNumber === null ? {} : { chapter_number: chapterNumber }),
    ...(volumeId === null ? {} : { volume_id: volumeId })
  });
  if (canonical.chapter_number !== chapterNumber || canonical.volume_id !== volumeId) {
    throw malformedQueryKey("Rule list query key filters 尚未规范化");
  }
  return { projectId, filters: canonical };
}

export function projectListPageRequestFromContext(
  context: CursorQueryContext<ProjectListQueryKey>
): ProjectListPageRequest {
  parseProjectListKey(context.queryKey);
  return {
    limit: PROJECT_LIST_PAGE_SIZE,
    ...cursorField(context.pageParam)
  };
}

export function projectDetailRequestFromQueryKey(queryKey: QueryKey): ProjectDetailRequest {
  return { project_id: parseProjectDetailKey(queryKey) };
}

export function outlineTreeRequestFromQueryKey(queryKey: QueryKey): OutlineTreeRequest {
  if (queryKey.length !== 3 || queryKey[0] !== "outline" || queryKey[1] !== "tree") {
    throw malformedQueryKey("Outline tree query key 必须来自 qk.outlineTree(projectId)");
  }
  const projectId = queryKey[2];
  assertStringDimension(projectId, "Outline tree projectId");
  return { project_id: projectId };
}

export function ruleListPageRequestFromContext(
  context: CursorQueryContext<RuleListQueryKey>
): RuleListPageRequest {
  const { projectId, filters } = parseRuleListKey(context.queryKey);
  return {
    project_id: projectId,
    ...(filters.chapter_number === null ? {} : { chapter_number: filters.chapter_number }),
    ...(filters.volume_id === null ? {} : { volume_id: filters.volume_id }),
    limit: RULE_LIST_PAGE_SIZE,
    ...cursorField(context.pageParam)
  };
}

export function chapterListPageRequestFromContext(
  context: CursorQueryContext<ChapterListQueryKey>
): ChapterListPageRequest {
  return {
    project_id: parseChapterListKey(context.queryKey),
    limit: CHAPTER_LIST_PAGE_SIZE,
    ...cursorField(context.pageParam)
  };
}

export function chapterVersionListRequest(context: CursorQueryContext<QueryKey>): ChapterVersionListRequest {
  const key = context.queryKey;
  if (key.length !== 3 || key[0] !== "chapters" || key[1] !== "versions")
    throw malformedQueryKey("版本列表需要明确章节");
  assertStringDimension(key[2], "chapterId");
  return { chapter_id: key[2], limit: VERSION_PAGE_SIZE, ...cursorField(context.pageParam) };
}

export function chapterDetailRequestFromQueryKey(queryKey: QueryKey): ChapterDetailRequest {
  if (queryKey.length !== 4 || queryKey[0] !== "chapters" || queryKey[1] !== "detail") {
    throw malformedQueryKey("Chapter detail query key 必须来自 qk.chapter(chapterId, includeContent)");
  }
  const chapterId = queryKey[2];
  assertStringDimension(chapterId, "Chapter detail chapterId");
  const mode = queryKey[3];
  const includeContent: unknown =
    typeof mode === "object" && mode !== null ? Reflect.get(mode, "include_content") : undefined;
  if (
    typeof mode !== "object" ||
    mode === null ||
    Array.isArray(mode) ||
    Object.keys(mode).length !== 1 ||
    typeof includeContent !== "boolean"
  ) {
    throw malformedQueryKey("Chapter detail query key 缺少显式 include_content boolean");
  }
  return {
    chapter_id: chapterId,
    include_content: includeContent ? "true" : "false"
  };
}

export function createProjectListInfiniteQueryOptions<TPage extends CursorPage>(
  fetchPage: CursorPageFetcher<ProjectListPageRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, ProjectListQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return infiniteQueryOptions<
    TPage,
    Error,
    InfiniteData<TPage, string | null>,
    ProjectListQueryKey,
    string | null
  >({
    queryKey: qk.projects(),
    initialPageParam: null as string | null,
    queryFn: (context) =>
      readCursorPage(context, () =>
        fetchPage(projectListPageRequestFromContext(context), operationContext(queryReadSignal(context)))
      ),
    structuralSharing: commitCursorRead,
    getNextPageParam: (lastPage) => lastPage.next_cursor
  });
}

export function createProjectDetailQueryOptions<TData>(
  canonicalProjectId: string,
  fetchResource: ResourceFetcher<ProjectDetailRequest, TData>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): UseQueryOptions<TData, Error, TData, ProjectDetailQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return queryOptions<TData, Error, TData, ProjectDetailQueryKey>({
    queryKey: qk.project(canonicalProjectId),
    // projectId 只从完整 query key 重建；禁止闭包 ID 与 cache identity 漂移。
    queryFn: (context) => {
      const request = projectDetailRequestFromQueryKey(context.queryKey);
      const operation = operationContext(queryReadSignal(context));
      return readProjectWithReconciliation(context.client, request.project_id, operation.signal, () =>
        fetchResource(request, operation)
      );
    }
  });
}

export function createOutlineTreeQueryOptions<TData>(
  canonicalProjectId: string,
  fetchResource: ResourceFetcher<OutlineTreeRequest, TData>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): UseQueryOptions<TData, Error, TData, OutlineTreeQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return queryOptions<TData, Error, TData, OutlineTreeQueryKey>({
    queryKey: qk.outlineTree(canonicalProjectId),
    // 请求身份只从 query key 提取，不能使用可能与缓存身份不同的闭包值。
    queryFn: (context) =>
      fetchResource(
        outlineTreeRequestFromQueryKey(context.queryKey),
        operationContext(queryReadSignal(context))
      )
  });
}

export function createRuleListInfiniteQueryOptions<TPage extends CursorPage>(
  projectId: string,
  filters: RuleQueryFilters,
  fetchPage: CursorPageFetcher<RuleListPageRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, RuleListQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return infiniteQueryOptions<
    TPage,
    Error,
    InfiniteData<TPage, string | null>,
    RuleListQueryKey,
    string | null
  >({
    queryKey: qk.rules(projectId, filters),
    initialPageParam: null as string | null,
    // filters 只能来自 context.queryKey；fetcher 不会再收到一份可能漂移的闭包输入。
    queryFn: (context) =>
      readCursorPage(context, () =>
        fetchPage(ruleListPageRequestFromContext(context), operationContext(queryReadSignal(context)))
      ),
    structuralSharing: commitCursorRead,
    getNextPageParam: (lastPage) => lastPage.next_cursor
  });
}

export function createChapterListInfiniteQueryOptions<TPage extends CursorPage>(
  projectId: string,
  fetchPage: CursorPageFetcher<ChapterListPageRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, ChapterListQueryKey> {
  return chapterPages(qk.chapters(projectId), chapterListPageRequestFromContext, fetchPage, createTraceId);
}

export function createVersionListQueryOptions<TPage extends CursorPage>(
  chapterId: string,
  fetchPage: CursorPageFetcher<ChapterVersionListRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, ChapterVersionListKey> {
  return chapterPages(qk.chapterVersions(chapterId), chapterVersionListRequest, fetchPage, createTraceId);
}

function chapterPages<Key extends QueryKey, Request, TPage extends CursorPage>(
  queryKey: Key,
  request: (context: CursorQueryContext<Key>) => Request,
  fetchPage: CursorPageFetcher<Request, TPage>,
  createTraceId: QueryTraceIdFactory
): CursorInfiniteQueryOptions<TPage, Key> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return infiniteQueryOptions<TPage, Error, InfiniteData<TPage, string | null>, Key, string | null>({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: (context) =>
      readCursorPage(context, () =>
        fetchPage(
          request(context),
          operationContext(queryReadSignal(context), queryReadTrace(context.client, context.queryKey))
        )
      ),
    structuralSharing: commitCursorRead,
    getNextPageParam: (lastPage) => lastPage.next_cursor
  });
}

export function createChapterDetailQueryOptions<TData>(
  chapterId: string,
  includeContent: boolean,
  fetchResource: ResourceFetcher<ChapterDetailRequest, TData>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): UseQueryOptions<TData, Error, TData, ChapterDetailQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  return queryOptions<TData, Error, TData, ChapterDetailQueryKey>({
    queryKey: qk.chapter(chapterId, includeContent),
    // ID 和内容模式仅来自完整 key，不能从当前视图闭包重建请求。
    queryFn: (context) =>
      fetchResource(
        chapterDetailRequestFromQueryKey(context.queryKey),
        operationContext(queryReadSignal(context), queryReadTrace(context.client, context.queryKey))
      )
  });
}
