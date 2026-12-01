/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目缓存中保存尚未完成的权威阶段读取，避免把旧阶段显示为当前值。
 */

import type { QueryClient } from "@tanstack/react-query";

import { qk } from "./query-keys.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

export interface ProjectReconciliationIssue {
  readonly identity: symbol;
  readonly error: Error;
}

export function markProjectReconciliation(
  client: QueryClient,
  projectId: string,
  error: unknown
): ProjectReconciliationIssue | null {
  if (isRetiredSessionQueryClient(client)) return null;
  const issue = Object.freeze({
    identity: Symbol("project-reconciliation"),
    error: error instanceof Error ? error : new Error("项目刷新失败", { cause: error })
  });
  return client.setQueryData<ProjectReconciliationIssue>(qk.projectReconciliation(projectId), issue) ?? issue;
}

export function clearProjectReconciliation(
  client: QueryClient,
  projectId: string,
  expected: ProjectReconciliationIssue | null | undefined
): void {
  if (!expected || isRetiredSessionQueryClient(client)) return;
  const key = qk.projectReconciliation(projectId);
  if (client.getQueryData(key) === expected) client.setQueryData(key, null);
}
