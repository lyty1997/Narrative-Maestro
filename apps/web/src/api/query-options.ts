/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 M1 查询的完整 key、pageParam 与 operation trace 重建为 typed feature API 请求。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import {
  infiniteQueryOptions,
  queryOptions,
  replaceEqualDeep,
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey,
  type UseInfiniteQueryOptions,
  type UseQueryOptions
} from "@tanstack/react-query";

import {
  canonicalizeRuleListFilters,
  qk,
  type ChapterDetailQueryKey,
  type ChapterListQueryKey,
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
}

// 不同 observer 可以替换 query options；页的读取证明必须随页共享，不能归某个 render 所有。
const cursorReadProofs = new WeakMap<object, CursorReadProof>();

function assertCursorReadProof(proof: CursorReadProof): void {
  if (
    isRetiredSessionQueryClient(proof.client) ||
    proof.client.getQueryCache().get(proof.query.queryHash) !== proof.query ||
    queryInvalidationGeneration(proof.client, proof.query) !== proof.generation
  )
    throw new CursorReadAuthorityError("列表读取期间已失效，请重新读取");
}

function createCursorReadFence() {
  const reads = new WeakMap<AbortSignal, CursorReadProof>();
  return async <TPage extends CursorPage>(
    client: QueryClient,
    key: QueryKey,
    signal: AbortSignal,
    fetchPage: () => Promise<TPage>
  ): Promise<TPage> => {
    let proof = reads.get(signal);
    if (proof === undefined) {
      const query = client.getQueryCache().find({ queryKey: key, exact: true });
      const generation = query && queryInvalidationGeneration(client, query);
      if (query === undefined || generation === undefined)
        throw new CursorReadAuthorityError("列表读取缺少可验证的查询身份");
      proof = { client, query, generation };
      reads.set(signal, proof);
    }
    assertCursorReadProof(proof);
    const page = await fetchPage();
    signal.throwIfAborted();
    assertCursorReadProof(proof);
    cursorReadProofs.set(page, proof);
    return page;
  };
}

/** Query 在 queryFn 后才提交；同一检查还必须覆盖这两步之间的同步失效。 */
export function assertCursorReadCommit(next: unknown): void {
  if (!next || typeof next !== "object" || !("pages" in next) || !Array.isArray(next.pages)) return;
  const last: unknown = next.pages.at(-1);
  if (!last || typeof last !== "object") return;
  const proof = cursorReadProofs.get(last);
  if (proof === undefined) return;
  cursorReadProofs.delete(last);
  assertCursorReadProof(proof);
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

export type ResourceFetcher<TRequest, TData> = (
  request: TRequest,
  context: QueryOperationContext
) => Promise<TData>;

export function createQueryOperationContextOwner(
  createTraceId: QueryTraceIdFactory = createUuidV7
): (signal: AbortSignal) => QueryOperationContext {
  // TanStack 同一 Query.fetch 的 retry 与 infinite 多页共用 signal；新 fetch 以新 signal 隔离 trace。
  const contextBySignal = new WeakMap<AbortSignal, QueryOperationContext>();
  return (signal) => {
    let context = contextBySignal.get(signal);
    if (context === undefined) {
      context = Object.freeze({ signal, traceId: createTraceId() });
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
  const read = createCursorReadFence();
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
      read(context.client, context.queryKey, context.signal, () =>
        fetchPage(projectListPageRequestFromContext(context), operationContext(context.signal))
      ),
    structuralSharing: (previous, next) => {
      assertCursorReadCommit(next);
      return replaceEqualDeep(previous, next);
    },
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
      const operation = operationContext(context.signal);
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
      fetchResource(outlineTreeRequestFromQueryKey(context.queryKey), operationContext(context.signal))
  });
}

export function createRuleListInfiniteQueryOptions<TPage extends CursorPage>(
  projectId: string,
  filters: RuleQueryFilters,
  fetchPage: CursorPageFetcher<RuleListPageRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, RuleListQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  const read = createCursorReadFence();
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
      read(context.client, context.queryKey, context.signal, () =>
        fetchPage(ruleListPageRequestFromContext(context), operationContext(context.signal))
      ),
    structuralSharing: (_previous, next) => {
      assertCursorReadCommit(next);
      return next;
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor
  });
}

export function createChapterListInfiniteQueryOptions<TPage extends CursorPage>(
  projectId: string,
  fetchPage: CursorPageFetcher<ChapterListPageRequest, TPage>,
  createTraceId: QueryTraceIdFactory = createUuidV7
): CursorInfiniteQueryOptions<TPage, ChapterListQueryKey> {
  const operationContext = createQueryOperationContextOwner(createTraceId);
  const read = createCursorReadFence();
  return infiniteQueryOptions<
    TPage,
    Error,
    InfiniteData<TPage, string | null>,
    ChapterListQueryKey,
    string | null
  >({
    queryKey: qk.chapters(projectId),
    initialPageParam: null as string | null,
    queryFn: (context) =>
      read(context.client, context.queryKey, context.signal, () =>
        fetchPage(chapterListPageRequestFromContext(context), operationContext(context.signal))
      ),
    structuralSharing: (previous, next) => {
      assertCursorReadCommit(next);
      return replaceEqualDeep(previous, next);
    },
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
      fetchResource(chapterDetailRequestFromQueryKey(context.queryKey), operationContext(context.signal))
  });
}
