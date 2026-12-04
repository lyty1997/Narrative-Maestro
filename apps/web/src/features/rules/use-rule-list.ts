"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整项目与筛选身份读取 Rule 无限分页，投影权威列表与精确章节选择。
 */

import { UuidSchema, type RuleResource } from "@narrative-maestro/shared";
import {
  useInfiniteQuery,
  type QueryClient,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";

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

/** cursor 页必须属于同一 query 身份并按服务端顺序衔接，禁止旧筛选集合混入。 */
export function projectAuthoritativeRules(
  data: InfiniteData<RuleListPage, string | null>,
  scope: Readonly<RuleListScope>
): readonly Readonly<RuleResource>[] {
  if (data.pages.length !== data.pageParams.length)
    throw new RuleListProjectionError("Rule 页与游标数量不一致");
  const rules: Readonly<RuleResource>[] = [];
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  let expectedCursor: string | null = null;
  let previous: Readonly<RuleResource> | undefined;
  for (const [index, page] of data.pages.entries()) {
    const pageParam = data.pageParams[index];
    if (
      pageParam === undefined ||
      pageParam !== expectedCursor ||
      page.cursor !== pageParam ||
      page.scope.projectId !== scope.projectId ||
      page.scope.chapterNumber !== scope.chapterNumber ||
      page.scope.volumeId !== scope.volumeId
    )
      throw new RuleListProjectionError("Rule 页的游标或筛选身份不一致");
    if (pageParam !== null) {
      if (seenCursors.has(pageParam)) throw new RuleListProjectionError("Rule cursor 重复");
      seenCursors.add(pageParam);
    }
    if (
      page.next_cursor !== null &&
      (page.next_cursor.length === 0 ||
        page.next_cursor === page.cursor ||
        page.items.length === 0 ||
        seenCursors.has(page.next_cursor))
    ) {
      throw new RuleListProjectionError("Rule cursor 无法推进或发生回环");
    }
    for (const rule of page.items) {
      const id = rule.id.toLowerCase();
      if (
        seenIds.has(id) ||
        rule.project_id.toLowerCase() !== scope.projectId.toLowerCase() ||
        (scope.chapterNumber !== null && rule.chapter_number !== scope.chapterNumber) ||
        (scope.volumeId !== null && rule.volume_id.toLowerCase() !== scope.volumeId.toLowerCase()) ||
        (previous !== undefined &&
          (rule.chapter_number < previous.chapter_number ||
            (rule.chapter_number === previous.chapter_number && id <= previous.id.toLowerCase())))
      )
        throw new RuleListProjectionError("Rule 行重复、乱序或不属于当前筛选");
      seenIds.add(id);
      rules.push(rule);
      previous = rule;
    }
    expectedCursor = page.next_cursor;
  }
  return Object.freeze(rules);
}

/** 创建冲突和 PATCH 对账都要求重读唯一章节。离线暂停也归查询 owner 管理。 */
export async function readFreshRuleChapter(
  client: QueryClient,
  scope: Readonly<RuleListScope> & { chapterNumber: number },
  signal: AbortSignal
): Promise<Readonly<RuleResource> | null> {
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const filters = { chapter_number: scope.chapterNumber, volume_id: scope.volumeId };
  const options = createRuleListInfiniteQueryOptions(scope.projectId, filters, fetchRuleListPage);
  const exact = { queryKey: options.queryKey, exact: true };
  await client.cancelQueries(exact);
  signal.throwIfAborted();
  await client.invalidateQueries({ ...exact, refetchType: "none" });
  const data = await readWithQuerySignal(client, exact, signal, () =>
    client.infiniteQuery({ ...options, staleTime: 0 })
  );
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const rows = projectAuthoritativeRules(data, scope);
  if (rows.length > 1 || data.pages.some((page) => page.next_cursor !== null))
    throw new RuleListProjectionError("唯一章节的 Rule 查询返回多行或额外页");
  return rows[0] ?? null;
}

type RawRuleListQueryResult = UseInfiniteQueryResult<readonly Readonly<RuleResource>[]>;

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
      ...createRuleListInfiniteQueryOptions(
        normalizedProjectId,
        {
          chapter_number: scope.chapterNumber,
          volume_id: scope.volumeId
        },
        (request, context) => {
          if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
          return fetchRuleListPage(request, context);
        }
      ),
      enabled: () => !isRetiredSessionQueryClient(client),
      select: (data: InfiniteData<RuleListPage, string | null>) => projectAuthoritativeRules(data, scope)
    }),
    [client, normalizedProjectId, scope]
  );
  const query: RawRuleListQueryResult = useInfiniteQuery(options);
  const invalidAuthority = isInvalidRuleListAuthority(query.error);
  const activeLoad = useRef<Promise<void> | null>(null);
  const lifecycle = useRef({ mounted: false, generation: 0 });
  const scopeKey = JSON.stringify(
    qk.rules(normalizedProjectId, {
      chapter_number: scope.chapterNumber,
      volume_id: scope.volumeId
    })
  );
  const readCurrentRules = useCallback((): readonly Readonly<RuleResource>[] | undefined => {
    if (isRetiredSessionQueryClient(client)) return undefined;
    const state = client.getQueryState<InfiniteData<RuleListPage, string | null>>(
      qk.rules(normalizedProjectId, { chapter_number: scope.chapterNumber, volume_id: scope.volumeId })
    );
    if (
      state?.status !== "success" ||
      state.fetchStatus !== "idle" ||
      state.isInvalidated ||
      state.error !== null ||
      state.data === undefined
    )
      return undefined;
    try {
      return projectAuthoritativeRules(state.data, scope);
    } catch {
      return undefined;
    }
  }, [client, normalizedProjectId, scope]);
  useEffect(() => {
    const generation = lifecycle.current.generation + 1;
    lifecycle.current = { mounted: true, generation };
    return () => {
      if (lifecycle.current.generation === generation) {
        lifecycle.current = { mounted: false, generation: generation + 1 };
      }
      activeLoad.current = null;
    };
  }, [scopeKey]);

  const loadMore = useCallback((): Promise<void> => {
    const generation = lifecycle.current.generation;
    if (!lifecycle.current.mounted || isRetiredSessionQueryClient(client) || invalidAuthority)
      return Promise.resolve();
    if (activeLoad.current !== null) return activeLoad.current;
    if (!query.hasNextPage) return Promise.resolve();
    // React 尚未重绘时，observer 的 isFetching 可能比缓存真实状态滞后一整个事件循环。
    const state = client.getQueryState(
      qk.rules(normalizedProjectId, { chapter_number: scope.chapterNumber, volume_id: scope.volumeId })
    );
    if (isInvalidRuleListAuthority(state?.error)) return Promise.resolve();
    const operation = (async (): Promise<void> => {
      if (state?.fetchStatus !== undefined && state.fetchStatus !== "idle" && state.fetchMeta?.fetchMore) {
        await query.fetchNextPage({ cancelRefetch: false });
        return;
      }
      if (state?.fetchStatus !== undefined && state.fetchStatus !== "idle") {
        const refreshed = await query.refetch({ cancelRefetch: false });
        // 刷新失败时旧 cursor 已不具备权威性，不能靠下一页成功清掉错误并复活旧页。
        if (refreshed.isError) return;
      }
      if (
        !lifecycle.current.mounted ||
        lifecycle.current.generation !== generation ||
        isRetiredSessionQueryClient(client)
      )
        return;
      await query.fetchNextPage({ cancelRefetch: true });
    })();
    activeLoad.current = operation;
    const clear = (): void => {
      if (activeLoad.current === operation) activeLoad.current = null;
    };
    void operation.then(clear, clear);
    return operation;
  }, [
    client,
    invalidAuthority,
    normalizedProjectId,
    query.fetchNextPage,
    query.hasNextPage,
    query.refetch,
    scope.chapterNumber,
    scope.volumeId
  ]);

  return {
    rules: invalidAuthority ? EMPTY_RULES : (query.data ?? EMPTY_RULES),
    readCurrentRules,
    error: query.error,
    status: query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending,
    isError: query.isError,
    isSuccess: query.isSuccess,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    hasNextPage: !invalidAuthority && query.hasNextPage,
    refetch: query.refetch,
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
  if (query.rules.length > 1) throw new RuleListProjectionError("单章节出现多条 Rule");
  return { ...query, rule: query.rules[0] ?? null };
}
