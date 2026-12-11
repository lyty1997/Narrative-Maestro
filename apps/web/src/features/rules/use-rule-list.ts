"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整项目与筛选身份读取 Rule 无限分页，投影权威列表与精确章节选择。
 */

import { UuidSchema, type RuleResource } from "@narrative-maestro/shared";
import {
  InfiniteQueryObserver,
  useInfiniteQuery,
  type QueryClient,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type RefetchOptions
} from "@tanstack/react-query";
import { useCallback, useInsertionEffect, useMemo } from "react";

import { canonicalizeRuleListFilters, qk, type RuleQueryFilters } from "../../api/query-keys.ts";
import { readWithQuerySignal } from "../../api/query-cache.ts";
import { ApiClientContractError, ApiError } from "../../api/client.ts";
import { CursorPageContractError } from "../../api/cursor-page.ts";
import { createRuleListInfiniteQueryOptions } from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { fetchRuleListPage, RuleListIdentityError, type RuleListPage, type RuleListScope } from "./api.ts";

const EMPTY_RULES: readonly Readonly<RuleResource>[] = Object.freeze([]);

export class RuleListProjectionError extends Error {
  override readonly name = "RuleListProjectionError";
}

export function isInvalidRuleListAuthority(error: unknown): boolean {
  return (
    (error instanceof ApiError &&
      (error.httpStatus === 401 ||
        error.errorCode === "project.not_found" ||
        error.errorCode === "request.invalid_cursor")) ||
    error instanceof ApiClientContractError ||
    error instanceof CursorPageContractError ||
    error instanceof RuleListIdentityError ||
    error instanceof RuleListProjectionError
  );
}

type RulePages = InfiniteData<RuleListPage, string | null>;
type RuleRows = readonly Readonly<RuleResource>[];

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
    let chain = reads.get(context.signal);
    if (!chain) {
      chain = new RulePageChain(scope);
      // 翻页接续已提交的前缀。整链刷新则只接续同次 GET 序列，不能与旧缓存的游标或行混合。
      const prior = request.cursor === undefined ? undefined : client.getQueryData<RulePages>(key);
      if (prior) chain.restore(prior);
      reads.set(context.signal, chain);
    }
    const page = await fetchRuleListPage(request, context);
    context.signal.throwIfAborted();
    chain.append(page, request.cursor ?? null);
    return page;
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
  const data = await readWithQuerySignal(client, exact, signal, () =>
    client.infiniteQuery({ ...options, staleTime: 0 })
  );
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
  const query: RawRuleListQueryResult = useInfiniteQuery(options);
  const commands = useMemo(() => {
    let mounted = false;
    let loading: Promise<void> | undefined;
    // 数据 observer 会随 React 切换筛选。命令只绑定创建它的完整 key，
    // 即使在新视图的布局阶段调用，也不能借用相邻视图的 observer。
    const createReader = () => new InfiniteQueryObserver(client, options);
    let reader: ReturnType<typeof createReader> | undefined;
    const current = (): boolean => mounted && !isRetiredSessionQueryClient(client);
    const refetch = async (settings?: RefetchOptions) => {
      if (!current()) throw new DOMException("规则筛选已切换", "AbortError");
      reader ??= createReader();
      const result = await reader.refetch(settings);
      if (!current()) throw new DOMException("规则筛选已切换", "AbortError");
      return result;
    };
    const loadMore = (): Promise<void> => {
      if (!current()) return Promise.resolve();
      if (loading) return loading;
      const state = client.getQueryState<RulePages>(options.queryKey);
      if (
        !state?.data ||
        isInvalidRuleListAuthority(state.error) ||
        state.data.pages.at(-1)?.next_cursor == null
      )
        return Promise.resolve();
      if (options.select(state.data) instanceof RuleListProjectionError) return Promise.resolve();
      reader ??= createReader();
      const target = reader;
      const operation = (async () => {
        if (state.fetchStatus !== "idle" && state.fetchMeta?.fetchMore) {
          await target.fetchNextPage({ cancelRefetch: false });
          return;
        }
        if (state.fetchStatus !== "idle" || state.isInvalidated) {
          const refreshed = await target.refetch({ cancelRefetch: false });
          if (
            refreshed.isError ||
            refreshed.data instanceof RuleListProjectionError ||
            client.getQueryState(options.queryKey)?.isInvalidated !== false
          )
            return;
        }
        if (current()) await target.fetchNextPage({ cancelRefetch: true });
      })();
      loading = operation;
      const clear = (): void => {
        if (loading === operation) loading = undefined;
      };
      void operation.then(clear, clear);
      return operation;
    };
    return {
      current,
      refetch,
      loadMore,
      mount: () => {
        mounted = true;
        return () => {
          mounted = false;
          reader?.destroy();
          reader = undefined;
          loading = undefined;
        };
      }
    };
  }, [client, options]);
  useInsertionEffect(commands.mount, [commands]);
  const readCurrentRules = useCallback((): RuleRows | undefined => {
    if (!commands.current()) return undefined;
    const state = client.getQueryState<RulePages>(options.queryKey);
    if (state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated || !state.data)
      return undefined;
    const rows = options.select(state.data);
    return rows instanceof RuleListProjectionError ? undefined : rows;
  }, [client, options, commands]);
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
    refetch: commands.refetch,
    loadMore: commands.loadMore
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
