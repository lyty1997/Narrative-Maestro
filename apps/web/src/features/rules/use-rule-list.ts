"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整项目与筛选身份读取 Rule 无限分页，投影权威列表与精确章节选择。
 */

import { UuidSchema, type RuleResource } from "@narrative-maestro/shared";
import {
  type Query,
  type QueryClient,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult
} from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { canonicalizeRuleListFilters, qk, type RuleQueryFilters } from "../../api/query-keys.ts";
import { readCommittedQuery, readWithQuerySignal } from "../../api/query-cache.ts";
import { isTemporaryApiReadFailure, ApiClientContractError, ApiError } from "../../api/client.ts";
import { CursorPageContractError } from "../../api/cursor-page.ts";
import { createRuleListInfiniteQueryOptions } from "../../api/query-options.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useCursorList } from "../../api/use-cursor-list.ts";
import { fetchRuleListPage, RuleListIdentityError, type RuleListPage, type RuleListScope } from "./api.ts";

const EMPTY_RULES: readonly Readonly<RuleResource>[] = Object.freeze([]);

export class RuleListProjectionError extends Error {
  override readonly name = "RuleListProjectionError";
}

export function isInvalidRuleListAuthority(error: unknown): boolean {
  return (
    (error instanceof ApiError &&
      (error.httpStatus === 401 ||
        error.httpStatus === 403 ||
        error.errorCode === "project.not_found" ||
        error.errorCode === "request.invalid_cursor")) ||
    (error instanceof ApiClientContractError && !isTemporaryApiReadFailure(error)) ||
    error instanceof CursorPageContractError ||
    error instanceof RuleListIdentityError ||
    error instanceof RuleListProjectionError
  );
}

type RulePages = InfiniteData<RuleListPage, string | null>;
type RuleRows = readonly Readonly<RuleResource>[];
type RuleQuery = Pick<Query<RuleListPage, Error, RulePages>, "state">;
const failedPagePrefixes = new WeakMap<Error, { query: RuleQuery; data: RulePages; generation: number }>();

function hasVerifiedRulePages(client: QueryClient, query: RuleQuery): boolean {
  const state = query.state;
  if (state.status === "success") return !state.isInvalidated;
  if (state.status !== "error" || state.fetchMeta?.fetchMore?.direction !== "forward" || !state.error) {
    return false;
  }
  const prefix = failedPagePrefixes.get(state.error);
  return (
    prefix?.query === query &&
    prefix.data === state.data &&
    prefix.generation === queryInvalidationGeneration(client, query)
  );
}

class RulePageChain {
  readonly rows: Readonly<RuleResource>[] = [];
  private readonly cursors = new Set<string | null>();
  private readonly ids = new Set<string>();
  private next: string | null = null;

  constructor(private readonly scope: Readonly<RuleListScope>) {}

  append(page: RuleListPage, pageParam: string | null | undefined): void {
    const scope = this.scope;
    if (
      pageParam === undefined ||
      pageParam !== this.next ||
      page.cursor !== pageParam ||
      page.scope.projectId !== scope.projectId ||
      page.scope.chapterNumber !== scope.chapterNumber ||
      page.scope.volumeId !== scope.volumeId
    )
      throw new RuleListProjectionError("Rule 页的游标或筛选身份不一致");
    if (this.cursors.has(pageParam)) throw new RuleListProjectionError("Rule cursor 重复");
    this.cursors.add(pageParam);
    if (
      page.next_cursor !== null &&
      (page.next_cursor.length === 0 ||
        page.next_cursor === page.cursor ||
        page.items.length === 0 ||
        this.cursors.has(page.next_cursor))
    ) {
      throw new RuleListProjectionError("Rule cursor 无法推进或发生回环");
    }
    if (scope.chapterNumber !== null && (page.items.length > 1 || page.next_cursor !== null))
      throw new RuleListProjectionError("唯一章节的 Rule 查询返回多行或额外页");
    for (const rule of page.items) {
      const id = rule.id.toLowerCase();
      const previous = this.rows.at(-1);
      if (
        this.ids.has(id) ||
        rule.project_id.toLowerCase() !== scope.projectId.toLowerCase() ||
        (scope.chapterNumber !== null && rule.chapter_number !== scope.chapterNumber) ||
        (scope.volumeId !== null && rule.volume_id.toLowerCase() !== scope.volumeId.toLowerCase()) ||
        (previous !== undefined &&
          (rule.chapter_number < previous.chapter_number ||
            (rule.chapter_number === previous.chapter_number && id <= previous.id.toLowerCase())))
      )
        throw new RuleListProjectionError("Rule 行重复、乱序或不属于当前筛选");
      this.ids.add(id);
      this.rows.push(rule);
    }
    this.next = page.next_cursor;
  }

  restore(data: RulePages): void {
    if (data.pages.length !== data.pageParams.length)
      throw new RuleListProjectionError("Rule 页与游标数量不一致");
    for (const [index, page] of data.pages.entries()) this.append(page, data.pageParams[index]);
  }
}

export function projectAuthoritativeRules(data: RulePages, scope: Readonly<RuleListScope>): RuleRows {
  const chain = new RulePageChain(scope);
  chain.restore(data);
  return Object.freeze(chain.rows);
}

function ruleListOptions(client: QueryClient, scope: Readonly<RuleListScope>) {
  const filters = { chapter_number: scope.chapterNumber, volume_id: scope.volumeId };
  const key = qk.rules(scope.projectId, filters);
  const reads = new WeakMap<AbortSignal, RulePageChain>();
  return createRuleListInfiniteQueryOptions(scope.projectId, filters, async (request, context) => {
    if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
    const query =
      request.cursor === undefined
        ? undefined
        : client.getQueryCache().find<RuleListPage, Error, RulePages>({ queryKey: key, exact: true });
    const prior = query?.state.data;
    let chain = reads.get(context.signal);
    if (!chain) {
      chain = new RulePageChain(scope);
      // 翻页接续已提交的前缀。整链刷新则只接续同次 GET 序列，不能与旧缓存的游标或行混合。
      if (prior) chain.restore(prior);
      reads.set(context.signal, chain);
    }
    // 固定本次游标所接续的前缀。读取期间的失效或数据替换会使这份证据自动过期。
    const generation =
      query &&
      prior &&
      query.state.fetchMeta?.fetchMore?.direction === "forward" &&
      hasVerifiedRulePages(client, query)
        ? queryInvalidationGeneration(client, query)
        : undefined;
    try {
      const page = await fetchRuleListPage(request, context);
      context.signal.throwIfAborted();
      chain.append(page, request.cursor ?? null);
      return page;
    } catch (error: unknown) {
      if (
        query &&
        prior &&
        generation !== undefined &&
        !context.signal.aborted &&
        error instanceof Error &&
        isTemporaryApiReadFailure(error) &&
        !isInvalidRuleListAuthority(error)
      )
        failedPagePrefixes.set(error, { query, data: prior, generation });
      throw error;
    }
  });
}

/** 创建冲突和 PATCH 对账都要求重读唯一章节。离线暂停也归查询 owner 管理。 */
export async function readFreshRuleChapter(
  client: QueryClient,
  scope: Readonly<RuleListScope> & { chapterNumber: number },
  signal: AbortSignal
): Promise<Readonly<RuleResource> | null> {
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const options = ruleListOptions(client, scope);
  const exact = { queryKey: options.queryKey, exact: true };
  await client.cancelQueries(exact);
  signal.throwIfAborted();
  await client.invalidateQueries({ ...exact, refetchType: "none" });
  const data = await readCommittedQuery(client, options.queryKey, () =>
    readWithQuerySignal(client, exact, signal, () => client.infiniteQuery({ ...options, staleTime: 0 }))
  );
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const rows = projectAuthoritativeRules(data, scope);
  return rows[0] ?? null;
}

type RawRuleListQueryResult = UseInfiniteQueryResult<RuleRows | RuleListProjectionError>;

export type RuleListQueryResult = Pick<
  RawRuleListQueryResult,
  | "error"
  | "status"
  | "fetchStatus"
  | "isPending"
  | "isError"
  | "isSuccess"
  | "isFetching"
  | "isRefetching"
  | "isFetchingNextPage"
  | "isFetchNextPageError"
  | "hasNextPage"
  | "refetch"
> & {
  readonly rules: readonly Readonly<RuleResource>[];
  readonly readCurrentRules: () => readonly Readonly<RuleResource>[] | undefined;
  readonly loadMore: () => Promise<void>;
};

export function useRuleList(projectId: string, filters: RuleQueryFilters = {}): RuleListQueryResult {
  const client = useQueryClient();
  const canonical = canonicalizeRuleListFilters(filters);
  const normalizedProjectId = UuidSchema.parse(projectId);
  if (normalizedProjectId !== normalizedProjectId.toLowerCase()) {
    throw new RuleListIdentityError("projectId 必须为规范 UUID");
  }
  const scope = useMemo<RuleListScope>(
    () => ({
      projectId: normalizedProjectId,
      chapterNumber: canonical.chapter_number,
      volumeId: canonical.volume_id
    }),
    [normalizedProjectId, canonical.chapter_number, canonical.volume_id]
  );
  const options = useMemo(
    () => ({
      ...ruleListOptions(client, scope),
      enabled: () => !isRetiredSessionQueryClient(client),
      select(data: RulePages): RuleRows | RuleListProjectionError {
        try {
          return projectAuthoritativeRules(data, scope);
        } catch (error: unknown) {
          if (error instanceof RuleListProjectionError) return error;
          throw error;
        }
      }
    }),
    [client, scope]
  );
  const pageAccess = useCallback(
    (query: RuleQuery) => {
      const { data, error } = query.state;
      if (
        !data ||
        isInvalidRuleListAuthority(error) ||
        options.select(data) instanceof RuleListProjectionError
      )
        return "stop";
      return hasVerifiedRulePages(client, query) ? "next" : "refresh";
    },
    [client, options]
  );
  const { query, current, refetch, loadMore } = useCursorList(options, pageAccess);
  const readCurrentRules = useCallback((): RuleRows | undefined => {
    if (!current()) return undefined;
    const query = client
      .getQueryCache()
      .find<RuleListPage, Error, RulePages>({ queryKey: options.queryKey, exact: true });
    if (!query?.state.data || query.state.fetchStatus !== "idle" || !hasVerifiedRulePages(client, query))
      return undefined;
    const rows = options.select(query.state.data);
    return rows instanceof RuleListProjectionError ? undefined : rows;
  }, [client, options, current]);
  const projection = query.data;
  const damaged = projection instanceof RuleListProjectionError;
  const error = query.error ?? (damaged ? projection : null);
  const invalidAuthority = isInvalidRuleListAuthority(error);

  return {
    rules: damaged || invalidAuthority ? EMPTY_RULES : (projection ?? EMPTY_RULES),
    readCurrentRules,
    error,
    status: damaged ? "error" : query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending,
    isError: query.isError || damaged,
    isSuccess: query.isSuccess && !damaged,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    hasNextPage: !damaged && !invalidAuthority && query.hasNextPage,
    refetch,
    loadMore
  };
}

/** 供 Writer 与作者意图功能复用的精确 chapter + volume 选择，状态仍来自权威 list query。 */
export function useExactRule(
  projectId: string,
  chapterNumber: number,
  volumeId: string
): RuleListQueryResult & {
  readonly rule: Readonly<RuleResource> | null;
} {
  const query = useRuleList(projectId, { chapter_number: chapterNumber, volume_id: volumeId });
  return { ...query, rule: query.rules[0] ?? null };
}
