"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 Project infinite query hook，并把合法 cursor chain 投影为唯一权威项目列表。
 */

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
  createProjectListInfiniteQueryOptions,
  CursorReadAuthorityError
} from "../../api/query-options.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import { useCursorList } from "../../api/use-cursor-list.ts";
import { fetchProjectListPage, type ProjectListItem, type ProjectListPage } from "./api.ts";

const EMPTY_PROJECTS: readonly ProjectListItem[] = Object.freeze([]);

type ProjectPages = InfiniteData<ProjectListPage, string | null>;
type ProjectQuery = Pick<Query<ProjectListPage, Error, ProjectPages>, "state">;
type ProjectPagePrefix = Readonly<{
  query: ProjectQuery;
  data: ProjectPages;
  generation: number | undefined;
}>;
const pagePrefixes = new WeakMap<object, ProjectPagePrefix>();

function matchesPrefix(
  client: QueryClient,
  query: ProjectQuery | undefined,
  prefix: ProjectPagePrefix
): boolean {
  return (
    prefix.query === query &&
    prefix.data === query.state.data &&
    prefix.generation === queryInvalidationGeneration(client, query)
  );
}

function hasVerifiedPages(client: QueryClient, query: ProjectQuery): boolean {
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

function projectListOptions(client: QueryClient) {
  const key = qk.projects();
  const cached = () =>
    client.getQueryCache().find<ProjectListPage, Error, ProjectPages>({ queryKey: key, exact: true });
  const reads = new WeakMap<AbortSignal, { prefix?: ProjectPagePrefix }>();
  const options = createProjectListInfiniteQueryOptions(async (request, context) => {
    let read = reads.get(context.signal);
    if (!read) {
      read = {};
      // 首次请求带 cursor 才接续旧前缀；整链重读后面的页仍属于同一次新读取。
      if (request.cursor !== undefined) {
        const query = cached();
        const prefix = query?.state.data && pagePrefixes.get(query.state.data);
        if (!prefix || !matchesPrefix(client, query, prefix))
          throw new CursorReadAuthorityError("项目列表已失效，请从首页重新读取");
        read.prefix = prefix;
      }
      reads.set(context.signal, read);
    }
    const { prefix } = read;
    try {
      const page = await fetchProjectListPage(request, context);
      context.signal.throwIfAborted();
      if (prefix) pagePrefixes.set(page, prefix);
      return page;
    } catch (error: unknown) {
      if (
        prefix?.generation !== undefined &&
        !context.signal.aborted &&
        error instanceof Error &&
        isTemporaryApiReadFailure(error)
      )
        pagePrefixes.set(error, prefix);
      throw error;
    }
  });
  return {
    ...options,
    structuralSharing(previous: unknown, next: unknown): unknown {
      assertCursorReadCommit(next);
      if (next && typeof next === "object" && "pages" in next && Array.isArray(next.pages)) {
        const last: unknown = next.pages.at(-1);
        if (last && typeof last === "object") {
          const prefix = pagePrefixes.get(last);
          if (prefix) {
            pagePrefixes.delete(last);
            if (
              previous !== prefix.data ||
              !matchesPrefix(client, cached(), prefix) ||
              !hasVerifiedPages(client, prefix.query)
            )
              throw new CursorReadAuthorityError("项目列表已失效，请从首页重新读取");
          }
        }
      }
      // 新一轮权威读取必须有新快照；复用旧对象会连同旧代次的前缀证明一起复活。
      return next;
    }
  };
}

export type ProjectListProjectionFailure = "invalid_page_chain" | "repeated_cursor" | "duplicate_project";

export class ProjectListProjectionError extends Error {
  override readonly name = "ProjectListProjectionError";
  readonly reason: ProjectListProjectionFailure;

  constructor(reason: ProjectListProjectionFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

function projectionError(reason: ProjectListProjectionFailure, message: string): ProjectListProjectionError {
  return new ProjectListProjectionError(reason, message);
}

/**
 * React Query 的 pages/pageParams 是同一条 cursor chain；任何断链、回环或重复实体都拒绝进入页面权威集合。
 */
export function projectAuthoritativeProjects(
  data: InfiniteData<ProjectListPage, string | null>
): readonly ProjectListItem[] {
  if (data.pages.length !== data.pageParams.length) {
    throw projectionError("invalid_page_chain", "Project list pages 与 pageParams 数量不一致");
  }

  const projects: ProjectListItem[] = [];
  const seenProjectIds = new Set<string>();
  const seenCursors = new Set<string>();
  let expectedCursor: string | null = null;

  data.pages.forEach((page, index) => {
    const pageParam: unknown = data.pageParams[index];
    if (pageParam !== null && typeof pageParam !== "string") {
      throw projectionError("invalid_page_chain", "Project list pageParam 必须是 string 或 null");
    }
    if (pageParam !== expectedCursor || page.cursor !== pageParam) {
      throw projectionError("invalid_page_chain", "Project list 当前页必须由上一页 next_cursor 精确推进");
    }
    if (pageParam !== null) {
      if (seenCursors.has(pageParam)) {
        throw projectionError("repeated_cursor", "Project list cursor chain 出现重复页");
      }
      seenCursors.add(pageParam);
    }
    if (page.next_cursor !== null && seenCursors.has(page.next_cursor)) {
      throw projectionError("repeated_cursor", "Project list next_cursor 回指已加载页面");
    }

    page.items.forEach((project) => {
      if (seenProjectIds.has(project.id)) {
        throw projectionError("duplicate_project", "Project list 不接受跨页或页内重复 project ID");
      }
      seenProjectIds.add(project.id);
      projects.push(project);
    });
    expectedCursor = page.next_cursor;
  });

  return Object.freeze(projects);
}

type RawProjectListQueryResult = UseInfiniteQueryResult<readonly ProjectListItem[]>;

export type ProjectListQueryResult = Pick<
  RawProjectListQueryResult,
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
  readonly projects: readonly ProjectListItem[];
  readonly loadMore: () => Promise<void>;
};

export function useProjectList(): ProjectListQueryResult {
  const client = useQueryClient();
  const options = useMemo(
    () => ({
      ...projectListOptions(client),
      select: projectAuthoritativeProjects
    }),
    [client]
  );
  const pageAccess = useCallback(
    (entry: ProjectQuery) => {
      const { data, error } = entry.state;
      if (
        !data ||
        (error && !(error instanceof CursorReadAuthorityError) && !isTemporaryApiReadFailure(error))
      )
        return "stop";
      if (!hasVerifiedPages(client, entry)) return "refresh";
      pagePrefixes.set(data, { query: entry, data, generation: queryInvalidationGeneration(client, entry) });
      return "next";
    },
    [client]
  );
  const { query, loadMore, refetch } = useCursorList(options, pageAccess);
  const entry = client.getQueryCache().find<ProjectListPage, Error, ProjectPages>({
    queryKey: options.queryKey,
    exact: true
  });
  const verified = entry !== undefined && hasVerifiedPages(client, entry);
  const unverified = query.isSuccess && !verified;
  const waiting = unverified && entry !== undefined && entry.state.fetchStatus !== "idle";
  const error =
    query.error ?? (unverified && !waiting ? new CursorReadAuthorityError("项目列表已失效，请刷新") : null);

  return {
    projects: verified ? (query.data ?? EMPTY_PROJECTS) : EMPTY_PROJECTS,
    error,
    status: unverified && !waiting ? "error" : waiting ? "pending" : query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending || waiting,
    isError: query.isError || (unverified && !waiting),
    isSuccess: query.isSuccess && verified,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    hasNextPage: verified && query.hasNextPage,
    refetch,
    loadMore
  };
}
