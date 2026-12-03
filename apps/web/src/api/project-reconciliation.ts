/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目缓存中保存尚未完成的权威阶段读取，避免把旧阶段显示为当前值。
 */

import type { QueryClient } from "@tanstack/react-query";

import { qk } from "./query-keys.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "./session-query-client.ts";

export interface ProjectReconciliationIssue {
  readonly identity: symbol;
  readonly error: Error;
  readonly recoveryRequested?: boolean;
}

interface ProjectConstraint {
  readonly accepts: (project: unknown) => boolean;
  readonly error: Error;
}

interface SessionConstraints {
  readonly projects: Map<string, ProjectConstraint>;
  readonly unwatch: () => void;
}

// 写入证明比 query cache 更长寿；会话轮换或匹配的新读取负责释放。
const sessionConstraints = new WeakMap<QueryClient, SessionConstraints>();

export function projectReconciliationConstraintError(client: QueryClient, projectId: string): Error | null {
  if (isRetiredSessionQueryClient(client)) return null;
  return sessionConstraints.get(client)?.projects.get(projectId)?.error ?? null;
}

export function markProjectReconciliation(
  client: QueryClient,
  projectId: string,
  error: unknown,
  accepts?: (project: unknown) => boolean
): ProjectReconciliationIssue | null {
  if (isRetiredSessionQueryClient(client)) return null;
  const normalizedError = error instanceof Error ? error : new Error("项目刷新失败", { cause: error });
  if (accepts) {
    let session = sessionConstraints.get(client);
    if (!session) {
      const projects = new Map<string, ProjectConstraint>();
      const unwatch = subscribeSessionQueryClientRetirement(client, () => {
        projects.clear();
        sessionConstraints.delete(client);
      });
      session = { projects, unwatch };
      sessionConstraints.set(client, session);
    }
    const prior = session.projects.get(projectId);
    session.projects.set(projectId, {
      accepts: prior ? (project: unknown): boolean => prior.accepts(project) && accepts(project) : accepts,
      error: normalizedError
    });
  }
  const issue = Object.freeze({
    identity: Symbol("project-reconciliation"),
    error: normalizedError
  });
  return client.setQueryData<ProjectReconciliationIssue>(qk.projectReconciliation(projectId), issue) ?? issue;
}

/** 在任何项目读取写入共享缓存之前核对当前约束，包括读取启动后的新标志。 */
export function assertProjectReconciliation(client: QueryClient, projectId: string, project: unknown): void {
  const constraint = sessionConstraints.get(client)?.projects.get(projectId);
  if (constraint && !constraint.accepts(project)) throw constraint.error;
}

export function clearProjectReconciliation(
  client: QueryClient,
  projectId: string,
  expected: ProjectReconciliationIssue | null | undefined
): void {
  if (!expected || isRetiredSessionQueryClient(client)) return;
  const key = qk.projectReconciliation(projectId);
  if (client.getQueryData(key) !== expected) return;
  const session = sessionConstraints.get(client);
  const constraint = session?.projects.get(projectId);
  if (constraint && !constraint.accepts(client.getQueryData(qk.project(projectId)))) return;
  if (session) {
    session.projects.delete(projectId);
    if (session.projects.size === 0) {
      session.unwatch();
      sessionConstraints.delete(client);
    }
  }
  client.setQueryData(key, null);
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
  let issue = client.getQueryData<ProjectReconciliationIssue | null>(qk.projectReconciliation(projectId));
  const constraintError = projectReconciliationConstraintError(client, projectId);
  if (!issue && constraintError) issue = markProjectReconciliation(client, projectId, constraintError);
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey: qk.project(projectId), exact: true });
  const request = query?.promise;
  if (!issue || !query || !request) {
    const result = await read();
    assertProjectReconciliation(client, projectId, result);
    return result;
  }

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
    assertProjectReconciliation(client, projectId, result);
    returned = true;
    return result;
  } catch (error: unknown) {
    release();
    throw error;
  }
}
