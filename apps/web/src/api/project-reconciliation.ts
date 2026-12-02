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
  readonly recoveryRequested?: boolean;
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

/** 发起方被卸载时，只把自己的未确认读取交给仍挂载的项目观察者。 */
export function requestProjectReconciliationRecovery(
  client: QueryClient,
  projectId: string,
  expected: ProjectReconciliationIssue | null
): void {
  if (!expected || isRetiredSessionQueryClient(client)) return;
  const key = qk.projectReconciliation(projectId);
  if (client.getQueryData(key) === expected)
    client.setQueryData<ProjectReconciliationIssue>(
      key,
      Object.freeze({ ...expected, recoveryRequested: true })
    );
}

/** 只有标志产生之后启动、且由 Query 正式提交的读取才能恢复工作台。 */
export async function readProjectWithReconciliation<T>(
  client: QueryClient,
  projectId: string,
  signal: AbortSignal,
  read: () => Promise<T>
): Promise<T> {
  const issue = client.getQueryData<ProjectReconciliationIssue | null>(qk.projectReconciliation(projectId));
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey: qk.project(projectId), exact: true });
  const request = query?.promise;
  if (!issue || !query || !request) return read();

  let returned = false;
  let unsubscribe = (): void => undefined;
  const release = (): void => {
    signal.removeEventListener("abort", release);
    unsubscribe();
  };
  unsubscribe = cache.subscribe((event) => {
    if (event.query !== query) return;
    if (event.type === "removed") {
      release();
    } else if (returned && event.type === "updated") {
      if (event.action.type === "success" && !event.action.manual) {
        // 同步通知可重入并开启新请求或覆盖数据；新请求也可能收到旧请求的通知。
        const committed =
          query.promise === request && query.state.data === event.action.data && !signal.aborted;
        release();
        if (committed) clearProjectReconciliation(client, projectId, issue);
      } else if (event.action.type === "error") release();
    }
  });
  if (signal.aborted) release();
  else signal.addEventListener("abort", release, { once: true });
  try {
    const result = await read();
    returned = true;
    return result;
  } catch (error: unknown) {
    release();
    throw error;
  }
}
