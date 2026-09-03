"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以 canonical Project query key 读取工作台权威项目资源，不发布旧项目占位数据。
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";

import type { ProjectResource } from "@narrative-maestro/shared";

import { createProjectDetailQueryOptions } from "../../api/query-options.ts";
import { fetchProjectDetail } from "./api.ts";

type RawProjectDetailQueryResult = UseQueryResult<Readonly<ProjectResource>>;

export type ProjectDetailQueryResult = Pick<
  RawProjectDetailQueryResult,
  | "error"
  | "status"
  | "fetchStatus"
  | "isPending"
  | "isError"
  | "isSuccess"
  | "isFetching"
  | "isRefetching"
  | "refetch"
> & {
  readonly project: Readonly<ProjectResource> | null;
};

export function useProjectDetail(canonicalProjectId: string): ProjectDetailQueryResult {
  const options = useMemo(
    () => createProjectDetailQueryOptions(canonicalProjectId, fetchProjectDetail),
    [canonicalProjectId]
  );
  const query: RawProjectDetailQueryResult = useQuery(options);

  return {
    project: query.isSuccess ? query.data : null,
    error: query.error,
    status: query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending,
    isError: query.isError,
    isSuccess: query.isSuccess,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    refetch: query.refetch
  };
}
