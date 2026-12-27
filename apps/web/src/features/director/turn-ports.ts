/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将 Director turn 接到真实同步 API 和项目历史缓存，并保护并发读写的所有权。
 */

import { UuidSchema } from "@narrative-maestro/shared";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { qk } from "../../api/query-keys.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import {
  DIRECTOR_HISTORY_PAGE_SIZE,
  fetchDirectorMessagesPage,
  sendDirectorMessage,
  type DirectorHistoryPage
} from "./api.ts";
import { DirectorHistory, DirectorHistoryIntegrityError, recordDirectorPageCursor } from "./history.ts";
import { releaseDirectorMessageEvidence, retainDirectorMessageEvidence } from "./history-evidence.ts";
import { shareProjectTurnOwner } from "./turn-owner.ts";
import {
  createDirectorTurnController,
  DirectorTurnControllerError,
  type DirectorTurnController,
  type DirectorTurnPorts
} from "./turn-controller.ts";
import { fetchProjectDetail } from "../workspace/api.ts";
import {
  assertProjectReconciliation,
  clearProjectReconciliation,
  markProjectReconciliation,
  requestProjectReconciliationRecovery
} from "../../api/project-reconciliation.ts";

type HistoryPages = InfiniteData<DirectorHistoryPage, string | null>;
const CACHE_READ_ATTEMPTS = 2;

function assertReadActive(context: {
  readonly signal: AbortSignal;
  readonly assertActive?: () => void;
}): void {
  context.assertActive?.();
  context.signal.throwIfAborted();
}

export class DirectorTurnCacheConflictError extends Error {
  override readonly name = "DirectorTurnCacheConflictError";

  constructor(readonly resource: "history" | "project") {
    super(`Director 对账期间 ${resource} 缓存持续变化，请重新读取`);
  }
}

/** 只等待共享请求，不取消其他 observer 的工作；自己的 signal 可随时结束等待。 */
function waitForSharedRequest(request: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = (): void => {
      signal.removeEventListener("abort", cancelled);
      resolve();
    };
    const cancelled = (): void => {
      signal.removeEventListener("abort", cancelled);
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("对账已取消", { cause: signal.reason })
      );
    };
    void request.then(done, done);
    if (signal.aborted) cancelled();
    else signal.addEventListener("abort", cancelled, { once: true });
  });
}

export function createDirectorTurnPorts(
  client: QueryClient,
  projectId: string,
  includeSource = false
): DirectorTurnPorts {
  const canonicalProjectId = UuidSchema.parse(projectId).toLowerCase();
  const plainKey = qk.directorMessages(canonicalProjectId);
  const workspaceKey = qk.directorWorkspaceMessages(canonicalProjectId);

  return {
    isActive: () => !isRetiredSessionQueryClient(client),
    subscribeRetirement: (listener) => subscribeSessionQueryClientRetirement(client, listener),
    subscribeHistory: (listener) => {
      const cache = client.getQueryCache();
      const plainHash = client.defaultQueryOptions({ queryKey: plainKey }).queryHash;
      const workspaceHash = client.defaultQueryOptions({ queryKey: workspaceKey }).queryHash;
      return cache.subscribe((event) => {
        const { queryHash } = event.query;
        if (
          isRetiredSessionQueryClient(client) ||
          event.type !== "updated" ||
          event.action.type !== "success" ||
          event.action.manual ||
          (queryHash !== plainHash && queryHash !== workspaceHash)
        )
          return;
        const query = cache.get<DirectorHistoryPage, Error, HistoryPages>(queryHash);
        if (!query || event.query !== query || event.action.data === undefined) return;
        // 同一 typed Query 的 success action 保存的是本次 GET；state 可能已被更早的监听器同步覆盖。
        const committed = event.action.data as HistoryPages;
        let history: DirectorHistory | DirectorHistoryIntegrityError;
        try {
          history = new DirectorHistory(committed, [], false, queryHash === workspaceHash);
        } catch (error: unknown) {
          if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
          history = error;
        }
        // 只接收项目查询实际提交的 GET；本地缓存写入不能冒充服务端证据。
        listener(history);
      });
    },
    shareOwner: (create) => shareProjectTurnOwner(client, canonicalProjectId, create),
    send: (body, identity, assertActive) =>
      sendDirectorMessage(canonicalProjectId, body, identity, assertActive),
    retainHistory: (messages) => {
      retainDirectorMessageEvidence(client, canonicalProjectId, messages);
    },
    async readHistory(context) {
      const workspace = context.includeWorkspace === true;
      const queryKey = workspace ? workspaceKey : plainKey;
      const timeout = (): void => {
        if (
          context.signal.reason instanceof DirectorTurnControllerError &&
          !isRetiredSessionQueryClient(client)
        )
          void client
            .invalidateQueries({ queryKey, exact: true, refetchType: "none" })
            .catch(() => undefined);
      };
      context.signal.addEventListener("abort", timeout, { once: true });
      try {
        for (let attempt = 0; attempt < CACHE_READ_ATTEMPTS; attempt++) {
          assertReadActive(context);
          if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
          const before = client.getQueryData<HistoryPages>(queryKey);
          const pageCount = Math.max(1, before?.pages.length ?? 0);
          const pages: DirectorHistoryPage[] = [];
          const pageParams: (string | null)[] = [];
          const seen = new Set<string | null>();
          let cursor: string | null = null;
          do {
            assertReadActive(context);
            const page = await fetchDirectorMessagesPage(
              {
                project_id: canonicalProjectId,
                limit: DIRECTOR_HISTORY_PAGE_SIZE,
                ...(cursor === null ? {} : { cursor })
              },
              { signal: context.signal, traceId: context.traceId },
              context.assertActive,
              // 对账可能早于页面首读，不能靠缓存中有没有来源来决定主会话的读取协议。
              !workspace && includeSource,
              workspace
            );
            assertReadActive(context);
            recordDirectorPageCursor(seen, page);
            pages.push(page);
            pageParams.push(cursor);
            cursor = page.next_cursor;
          } while (cursor !== null && pages.length < pageCount);

          const data: HistoryPages = { pages, pageParams };
          // 先验证整条新链；权威证据立即交给 reconciler，缓存写入仍须等待并发请求结束。
          const history = new DirectorHistory(data, [], false, workspace);
          context.observe?.(history);
          assertReadActive(context);
          if (isRetiredSessionQueryClient(client)) return history;
          const query = client.getQueryCache().find({ queryKey, exact: true });
          if (!query?.promise && client.getQueryData<HistoryPages>(queryKey) === before) {
            const committed = client.setQueryData<HistoryPages>(queryKey, data);
            assertReadActive(context);
            const current = client.getQueryCache().find({ queryKey, exact: true });
            if (committed !== undefined && current?.state.data === committed && !current.promise) {
              releaseDirectorMessageEvidence(client, canonicalProjectId, workspace);
              const otherKey = workspace ? plainKey : workspaceKey;
              if (client.getQueryCache().find({ queryKey: otherKey, exact: true }))
                void client
                  .invalidateQueries({ queryKey: otherKey, exact: true, refetchType: "none" })
                  .catch(() => undefined);
              return history;
            }
          }
          if (attempt + 1 === CACHE_READ_ATTEMPTS) break;
          // 较早的共享 GET 可能在我们的读取后才提交；等待它后重新读取，不能靠一次 invalidate 留下假新鲜缓存。
          const pending = client.getQueryCache().find({ queryKey, exact: true })?.promise;
          if (pending) await waitForSharedRequest(pending, context.signal);
        }
        assertReadActive(context);
        await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
        throw new DirectorTurnCacheConflictError("history");
      } catch (error: unknown) {
        if (
          !isRetiredSessionQueryClient(client) &&
          (!context.signal.aborted || context.signal.reason instanceof DirectorTurnControllerError)
        )
          await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
        throw error;
      } finally {
        context.signal.removeEventListener("abort", timeout);
      }
    },
    async readProject(context) {
      const key = qk.project(canonicalProjectId);
      const issueKey = qk.projectReconciliation(canonicalProjectId);
      if (isRetiredSessionQueryClient(client)) return;
      // 发起对账即已有旧阶段不可信的证据；标志先于任何异步等待和可重入的取消。
      let issueForRead = markProjectReconciliation(
        client,
        canonicalProjectId,
        new DirectorTurnControllerError("项目状态尚未确认")
      );
      const handoff = (): void => {
        requestProjectReconciliationRecovery(client, canonicalProjectId, issueForRead);
      };
      if (context.signal.aborted) handoff();
      else context.signal.addEventListener("abort", handoff, { once: true });
      if (!isRetiredSessionQueryClient(client))
        void client
          .invalidateQueries({ queryKey: key, exact: true, refetchType: "none" })
          .catch(() => undefined);
      try {
        for (let attempt = 0; attempt < CACHE_READ_ATTEMPTS; attempt++) {
          assertReadActive(context);
          if (isRetiredSessionQueryClient(client)) return;
          const before = client.getQueryData(key);
          const project = await fetchProjectDetail(
            { project_id: canonicalProjectId },
            { traceId: context.traceId, signal: context.signal },
            context.assertActive
          );
          assertReadActive(context);
          if (isRetiredSessionQueryClient(client)) return;
          assertProjectReconciliation(client, canonicalProjectId, project);
          const query = client.getQueryCache().find({ queryKey: key, exact: true });
          if (!query?.promise && client.getQueryData(key) === before) {
            const committed = client.setQueryData(key, project);
            assertReadActive(context);
            const current = client.getQueryCache().find({ queryKey: key, exact: true });
            if (committed !== undefined && current?.state.data === committed && !current.promise) {
              clearProjectReconciliation(client, canonicalProjectId, issueForRead);
              return;
            }
          }
          if (attempt + 1 === CACHE_READ_ATTEMPTS) break;
          const pending = client.getQueryCache().find({ queryKey: key, exact: true })?.promise;
          if (pending) await waitForSharedRequest(pending, context.signal);
        }
        assertReadActive(context);
        await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
        throw new DirectorTurnCacheConflictError("project");
      } catch (error: unknown) {
        if (!isRetiredSessionQueryClient(client) && client.getQueryData(issueKey) === issueForRead) {
          // 已取消的旧读不能重新标记已由新读确认的项目，也不能启动自己的恢复请求。
          if (!context.signal.aborted)
            issueForRead = markProjectReconciliation(client, canonicalProjectId, error);
          const existing = client.getQueryCache().find({ queryKey: key, exact: true })?.promise;
          if (client.getQueryData(issueKey) === issueForRead) {
            await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
            try {
              assertReadActive(context);
              // 旧共享读不能充当本次失败后的恢复读，也不能由本 turn 取消其他观察者。
              if (existing) await waitForSharedRequest(existing, context.signal);
              assertReadActive(context);
              if (client.getQueryData(issueKey) === issueForRead) {
                await client.invalidateQueries(
                  { queryKey: key, exact: true, refetchType: "active" },
                  { cancelRefetch: false, throwOnError: true }
                );
                if (client.getQueryData(issueKey) == null) return;
              }
            } catch {
              // 保留原失败与未确认标志，交由工作台显式刷新。
            }
          }
        }
        throw error;
      } finally {
        context.signal.removeEventListener("abort", handoff);
      }
    }
  };
}

/** 调用方必须在项目或 session 变更以及卸载时 dispose 旧 controller。 */
export function createProjectDirectorTurnController(
  client: QueryClient,
  projectId: string
): DirectorTurnController {
  return createDirectorTurnController({ ports: createDirectorTurnPorts(client, projectId, true) });
}
