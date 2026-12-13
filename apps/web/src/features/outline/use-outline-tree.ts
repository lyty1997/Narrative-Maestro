"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取当前项目的权威大纲树，隔离项目与已轮换的会话缓存。
 */

import type { OutlineTreeResponse } from "@narrative-maestro/shared";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";

import { createOutlineTreeQueryOptions } from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useViewRefetch, type ViewRefetch } from "../../api/use-view-refetch.ts";
import { fetchOutlineTree } from "./api.ts";

export function useOutlineTree(
  canonicalProjectId: string
): Pick<
  UseQueryResult<OutlineTreeResponse>,
  "status" | "fetchStatus" | "isPending" | "isSuccess" | "isError" | "data" | "error" | "isFetching"
> & { readonly refetch: ViewRefetch } {
  const client = useQueryClient();
  const options = useMemo(
    () => ({
      ...createOutlineTreeQueryOptions(canonicalProjectId, (request, context) => {
        if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
        return fetchOutlineTree(request, context);
      }),
      enabled: () => !isRetiredSessionQueryClient(client)
    }),
    [canonicalProjectId, client]
  );
  const query = useQuery(options);
  const refetch = useViewRefetch(client, canonicalProjectId, options.queryKey, query.refetch);
  return {
    status: query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending,
    isSuccess: query.isSuccess,
    isError: query.isError,
    isFetching: query.isFetching,
    data: query.data,
    error: query.error,
    refetch
  };
}
