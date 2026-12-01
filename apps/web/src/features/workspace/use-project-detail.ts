"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以 canonical Project query key 读取工作台权威项目资源，不发布旧项目占位数据。
 */

import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import type { ProjectResource } from "@narrative-maestro/shared";

import { createProjectDetailQueryOptions } from "../../api/query-options.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useLocalQueryValue } from "../../api/use-local-query-value.ts";
import { fetchProjectDetail } from "./api.ts";
import {
  clearProjectReconciliation,
  type ProjectReconciliationIssue
} from "../../api/project-reconciliation.ts";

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
  const client = useQueryClient();
  const options = useMemo(
    () => ({
      ...createProjectDetailQueryOptions(canonicalProjectId, (request, context) => {
        if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
        return fetchProjectDetail(request, context);
      }),
      enabled: () => !isRetiredSessionQueryClient(client)
    }),
    [canonicalProjectId, client]
  );
  const query: RawProjectDetailQueryResult = useQuery(options);
  const issueKey = useMemo(() => qk.projectReconciliation(canonicalProjectId), [canonicalProjectId]);
  const issue = useLocalQueryValue<ProjectReconciliationIssue | null>(issueKey, null);
  const queryRefetch = query.refetch;
  const refetch = useCallback<RawProjectDetailQueryResult["refetch"]>(
    async (refetchOptions) => {
      if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
      const prior = client.getQueryData<ProjectReconciliationIssue | null>(
        qk.projectReconciliation(canonicalProjectId)
      );
      // 显式不取消旧请求时，必须在旧结果之后发新读，不能拿它清除较新的未确认标志。
      if (prior && refetchOptions?.cancelRefetch === false) {
        const active = client.getQueryCache().find({ queryKey: qk.project(canonicalProjectId), exact: true });
        if (active?.promise) await active.promise.catch(() => undefined);
      }
      if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
      const result = await queryRefetch(refetchOptions);
      if (result.isSuccess) clearProjectReconciliation(client, canonicalProjectId, prior);
      return result;
    },
    [canonicalProjectId, client, queryRefetch]
  );
  const unresolved = issue != null;

  return {
    project: !unresolved && query.isSuccess ? query.data : null,
    error: issue?.error ?? query.error,
    status: unresolved ? "error" : query.status,
    fetchStatus: query.fetchStatus,
    isPending: !unresolved && query.isPending,
    isError: unresolved || query.isError,
    isSuccess: !unresolved && query.isSuccess,
    isFetching: query.isFetching,
    isRefetching: query.isRefetching,
    refetch
  };
}
