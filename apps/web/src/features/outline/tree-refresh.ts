/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在大纲写入或对账后有界读取当前项目的完整权威树。
 */

import type { OutlineTreeNodeResource, OutlineTreeResponse } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { invalidateOutlineTree, readCommittedQuery, readWithQuerySignal } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { createOutlineTreeQueryOptions } from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { fetchOutlineTree } from "./api.ts";

export function cachedOutlineTree(
  queryClient: QueryClient,
  projectId: string
): OutlineTreeResponse | undefined {
  const query = queryClient.getQueryCache().find({ queryKey: qk.outlineTree(projectId), exact: true });
  const tree = query?.state.data as OutlineTreeResponse | undefined;
  return query?.state.status === "success" &&
    !query.state.isInvalidated &&
    query.state.fetchStatus === "idle" &&
    tree?.project_id === projectId
    ? tree
    : undefined;
}

export function findOutlineTreeNode(
  tree: OutlineTreeResponse,
  outlineId: string
): OutlineTreeNodeResource | undefined {
  const target = outlineId.toLowerCase();
  const pending = [...tree.nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    if (node.id.toLowerCase() === target) return node;
    for (const child of node.children) pending.push(child);
  }
  return undefined;
}

export async function readFreshOutlineTree(
  queryClient: QueryClient,
  projectId: string,
  signal: AbortSignal
): Promise<OutlineTreeResponse> {
  const options = createOutlineTreeQueryOptions(projectId, fetchOutlineTree);
  const tree = await readCommittedQuery(queryClient, options.queryKey, async () => {
    // 有订阅时由失效触发 GET。无订阅时由 query 发起，两条路径都要核验提交。
    await invalidateOutlineTree(queryClient, projectId, signal);
    return readWithQuerySignal(queryClient, { queryKey: options.queryKey, exact: true }, signal, () =>
      queryClient.query(options)
    );
  });
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(queryClient)) throw new DOMException("Session 已轮换", "AbortError");
  return tree;
}

export async function refreshOutlineTree(
  queryClient: QueryClient,
  projectId: string,
  signal: AbortSignal
): Promise<void> {
  await readFreshOutlineTree(queryClient, projectId, signal);
}
