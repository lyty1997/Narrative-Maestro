"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 Project infinite query hook，并把合法 cursor chain 投影为唯一权威项目列表。
 */

import { useInfiniteQuery, type InfiniteData, type UseInfiniteQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { createProjectListInfiniteQueryOptions } from "../../api/query-options.ts";
import { fetchProjectListPage, type ProjectListItem, type ProjectListPage } from "./api.ts";

const EMPTY_PROJECTS: readonly ProjectListItem[] = Object.freeze([]);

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
  const query: RawProjectListQueryResult = useInfiniteQuery({
    ...createProjectListInfiniteQueryOptions(fetchProjectListPage),
    select: projectAuthoritativeProjects
  });
  const activeLoadMoreRef = useRef<Promise<void> | null>(null);
  // TanStack 默认会吞掉 observer cancel；generation fence 负责让已卸载 owner 的排队 continuation 自主收敛。
  const lifecycleRef = useRef({ mounted: false, generation: 0 });
  useEffect(() => {
    const generation = lifecycleRef.current.generation + 1;
    lifecycleRef.current = { mounted: true, generation };
    return () => {
      if (lifecycleRef.current.generation === generation) {
        lifecycleRef.current = { mounted: false, generation: generation + 1 };
      }
      activeLoadMoreRef.current = null;
    };
  }, []);

  const loadMore = useCallback((): Promise<void> => {
    const generation = lifecycleRef.current.generation;
    if (!lifecycleRef.current.mounted) return Promise.resolve();
    const activeLoadMore = activeLoadMoreRef.current;
    if (activeLoadMore !== null) return activeLoadMore;
    if (!query.hasNextPage) return Promise.resolve();

    const operation = (async (): Promise<void> => {
      if (query.isFetchingNextPage) {
        await query.fetchNextPage({ cancelRefetch: false });
        return;
      }
      if (query.isFetching) {
        // 同一 Query 同时只能有一个 fetch；先加入后台 refetch，再推进 forward cursor。
        await query.refetch({ cancelRefetch: false });
      }
      if (!lifecycleRef.current.mounted || lifecycleRef.current.generation !== generation) return;
      // loadMore owner 已在 ref 中去重；true 关闭“检查 idle 后又插入 refetch”的竞态窗口。
      await query.fetchNextPage({ cancelRefetch: true });
    })();

    activeLoadMoreRef.current = operation;
    const releaseOperation = (): void => {
      if (activeLoadMoreRef.current === operation) activeLoadMoreRef.current = null;
    };
    void operation.then(releaseOperation, releaseOperation);
    return operation;
  }, [query.fetchNextPage, query.hasNextPage, query.isFetching, query.isFetchingNextPage, query.refetch]);

  return {
    projects: query.data ?? EMPTY_PROJECTS,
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
    hasNextPage: query.hasNextPage,
    refetch: query.refetch,
    loadMore
  };
}
