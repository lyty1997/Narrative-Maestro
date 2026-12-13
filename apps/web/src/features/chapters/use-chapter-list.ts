"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按项目读取章节无限分页，只投影同一游标链中的权威章节。
 */

import { UuidSchema } from "@narrative-maestro/shared";
import {
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
  type UseInfiniteQueryResult
} from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { qk } from "../../api/query-keys.ts";
import {
  assertCursorReadCommit,
  createChapterListInfiniteQueryOptions,
  CursorReadAuthorityError
} from "../../api/query-options.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useCursorList } from "../../api/use-cursor-list.ts";
import {
  fetchChapterListPage,
  ChapterListIdentityError,
  type ChapterListItem,
  type ChapterListPage
} from "./api.ts";

const EMPTY_CHAPTERS: readonly ChapterListItem[] = Object.freeze([]);

export class ChapterListProjectionError extends Error {
  override readonly name = "ChapterListProjectionError";
}

export class ChapterListAuthorityError extends Error {
  override readonly name = "ChapterListAuthorityError";
}

type ChapterPages = InfiniteData<ChapterListPage, string | null>;
type ChapterRows = readonly ChapterListItem[];
type ChapterQuery = Pick<Query<ChapterListPage, Error, ChapterPages>, "state">;
type ChapterPagePrefix = Readonly<{
  query: ChapterQuery;
  data: ChapterPages;
  generation: number | undefined;
}>;
// 前缀证据归属于实际 Query 和数据快照，而不是某次 React render。
const pagePrefixes = new WeakMap<object, ChapterPagePrefix>();

function matchesPrefix(
  client: QueryClient,
  query: ChapterQuery | undefined,
  prefix: ChapterPagePrefix
): boolean {
  return (
    prefix.query === query &&
    prefix.data === query.state.data &&
    prefix.generation === queryInvalidationGeneration(client, query)
  );
}

function hasVerifiedPages(client: QueryClient, query: ChapterQuery): boolean {
  const state = query.state;
  if (state.status === "success" && state.data) {
    const prefix = pagePrefixes.get(state.data);
    return !state.isInvalidated && (!prefix || matchesPrefix(client, query, prefix));
  }
  if (state.status !== "error" || state.fetchMeta?.fetchMore?.direction !== "forward" || !state.error)
    return false;
  const prefix = pagePrefixes.get(state.error);
  return prefix !== undefined && matchesPrefix(client, query, prefix);
}

class ChapterPageChain {
  readonly rows: ChapterListItem[] = [];
  private readonly cursors = new Set<string | null>();
  private readonly ids = new Set<string>();
  private next: string | null = null;

  constructor(private readonly projectId: string) {}

  append(page: ChapterListPage, pageParam: string | null | undefined): void {
    if (
      pageParam === undefined ||
      pageParam !== this.next ||
      page.cursor !== pageParam ||
      page.projectId !== this.projectId
    ) {
      throw new ChapterListProjectionError("Chapter 页的项目或游标身份不一致");
    }
    if (this.cursors.has(pageParam)) throw new ChapterListProjectionError("Chapter cursor 重复");
    this.cursors.add(pageParam);
    if (
      page.next_cursor !== null &&
      (page.next_cursor.length === 0 ||
        page.next_cursor === page.cursor ||
        page.items.length === 0 ||
        this.cursors.has(page.next_cursor))
    ) {
      throw new ChapterListProjectionError("Chapter cursor 无法推进或发生回环");
    }
    for (const chapter of page.items) {
      const id = chapter.id.toLowerCase();
      const previous = this.rows.at(-1);
      if (
        this.ids.has(id) ||
        chapter.project_id.toLowerCase() !== this.projectId ||
        (previous !== undefined &&
          (chapter.chapter_number < previous.chapter_number ||
            (chapter.chapter_number === previous.chapter_number && id <= previous.id.toLowerCase())))
      ) {
        throw new ChapterListProjectionError("Chapter 行重复、乱序或不属于当前项目");
      }
      this.ids.add(id);
      this.rows.push(chapter);
    }
    this.next = page.next_cursor;
  }

  restore(data: ChapterPages): void {
    if (data.pages.length !== data.pageParams.length)
      throw new ChapterListProjectionError("Chapter 页与游标数量不一致");
    for (const [index, page] of data.pages.entries()) this.append(page, data.pageParams[index]);
  }
}

export function projectAuthoritativeChapters(data: ChapterPages, projectId: string): ChapterRows {
  const chain = new ChapterPageChain(projectId);
  chain.restore(data);
  return Object.freeze(chain.rows);
}

function chapterListOptions(client: QueryClient, projectId: string) {
  const key = qk.chapters(projectId);
  const cached = () =>
    client.getQueryCache().find<ChapterListPage, Error, ChapterPages>({ queryKey: key, exact: true });
  const reads = new WeakMap<AbortSignal, { chain: ChapterPageChain; prefix?: ChapterPagePrefix }>();
  const options = createChapterListInfiniteQueryOptions(projectId, async (request, context) => {
    if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
    let read = reads.get(context.signal);
    if (!read) {
      read = { chain: new ChapterPageChain(projectId) };
      if (request.cursor !== undefined) {
        const query = cached();
        const prefix = query?.state.data && pagePrefixes.get(query.state.data);
        if (!prefix || !matchesPrefix(client, query, prefix))
          throw new ChapterListAuthorityError("章节列表已失效，请从首页重新读取");
        read.prefix = prefix;
        read.chain.restore(prefix.data);
      }
      reads.set(context.signal, read);
    }
    const { chain, prefix } = read;
    try {
      const page = await fetchChapterListPage(request, context);
      context.signal.throwIfAborted();
      chain.append(page, request.cursor ?? null);
      if (prefix) pagePrefixes.set(page, prefix);
      return page;
    } catch (error: unknown) {
      if (
        prefix?.generation !== undefined &&
        !context.signal.aborted &&
        error instanceof Error &&
        isTemporaryApiReadFailure(error)
      ) {
        pagePrefixes.set(error, prefix);
      }
      throw error;
    }
  });
  return {
    ...options,
    structuralSharing(previous: unknown, next: unknown): unknown {
      assertCursorReadCommit(next);
      if (!next || typeof next !== "object" || !("pages" in next) || !Array.isArray(next.pages)) return next;
      const last: unknown = next.pages.at(-1);
      if (!last || typeof last !== "object") return next;
      const prefix = pagePrefixes.get(last);
      if (!prefix) return next;
      pagePrefixes.delete(last);
      // 页在 queryFn 之后才提交；提交时再次验证前缀，避免失效或替换期间拼接旧结果。
      if (
        previous !== prefix.data ||
        !matchesPrefix(client, cached(), prefix) ||
        !hasVerifiedPages(client, prefix.query)
      ) {
        throw new ChapterListAuthorityError("章节列表已失效，请从首页重新读取");
      }
      return next;
    }
  };
}

type RawChapterListQueryResult = UseInfiniteQueryResult<ChapterRows | ChapterListProjectionError>;

export type ChapterListQueryResult = Pick<
  RawChapterListQueryResult,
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
> & { readonly chapters: ChapterRows; readonly loadMore: () => Promise<void> };

export function useChapterList(projectId: string): ChapterListQueryResult {
  const client = useQueryClient();
  const canonicalProjectId = UuidSchema.parse(projectId);
  if (canonicalProjectId !== canonicalProjectId.toLowerCase())
    throw new ChapterListIdentityError("projectId 必须为规范 UUID");
  const options = useMemo(
    () => ({
      ...chapterListOptions(client, canonicalProjectId),
      enabled: () => !isRetiredSessionQueryClient(client),
      select(data: ChapterPages): ChapterRows | ChapterListProjectionError {
        try {
          return projectAuthoritativeChapters(data, canonicalProjectId);
        } catch (error: unknown) {
          if (error instanceof ChapterListProjectionError) return error;
          throw error;
        }
      }
    }),
    [client, canonicalProjectId]
  );
  const pageAccess = useCallback(
    (entry: ChapterQuery) => {
      const { data, error } = entry.state;
      if (
        !data ||
        (error &&
          !(error instanceof ChapterListAuthorityError) &&
          !(error instanceof CursorReadAuthorityError) &&
          !isTemporaryApiReadFailure(error)) ||
        options.select(data) instanceof ChapterListProjectionError
      )
        return "stop";
      if (!hasVerifiedPages(client, entry)) return "refresh";
      pagePrefixes.set(data, { query: entry, data, generation: queryInvalidationGeneration(client, entry) });
      return "next";
    },
    [client, options]
  );
  const { query, refetch, loadMore } = useCursorList(options, pageAccess);
  const projection = query.data;
  const damaged = projection instanceof ChapterListProjectionError;
  const queryError = query.error ?? (damaged ? projection : null);
  const entry = client
    .getQueryCache()
    .find<ChapterListPage, Error, ChapterPages>({ queryKey: options.queryKey, exact: true });
  const verified = entry !== undefined && hasVerifiedPages(client, entry);
  const usable = !damaged && verified && (!queryError || isTemporaryApiReadFailure(queryError));
  const unverified = query.isSuccess && !damaged && !verified;
  const waitingForAuthority = unverified && entry !== undefined && entry.state.fetchStatus !== "idle";
  const error =
    queryError ??
    (unverified && !waitingForAuthority ? new ChapterListAuthorityError("章节列表已失效，请刷新") : null);
  return {
    chapters: usable ? (projection ?? EMPTY_CHAPTERS) : EMPTY_CHAPTERS,
    error,
    status:
      damaged || (unverified && !waitingForAuthority)
        ? "error"
        : waitingForAuthority
          ? "pending"
          : query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending || waitingForAuthority,
    isError: query.isError || damaged || (unverified && !waitingForAuthority),
    isSuccess: query.isSuccess && !damaged && verified,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    hasNextPage: usable && query.hasNextPage,
    refetch,
    loadMore
  };
}
