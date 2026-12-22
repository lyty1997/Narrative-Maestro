/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 session 与项目共享 Director turn，并在最后一个视图离开时交接未结算证据。
 */

import type { QueryClient } from "@tanstack/react-query";

import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import {
  EMPTY_DIRECTOR_TURN_SNAPSHOT,
  type DirectorTurnController,
  type DirectorTurnOwner,
  type DirectorTurnSnapshot
} from "./turn-controller.ts";
import { reduceDirectorTurn } from "./turn-reconciler.ts";

interface ProjectOwner {
  readonly controller: DirectorTurnOwner;
  leases: number;
  retiring: boolean;
  handoff: DirectorTurnSnapshot | undefined;
  unwatch: () => void;
}

const owners = new WeakMap<QueryClient, Map<string, ProjectOwner>>();

function isUnsettled(snapshot: DirectorTurnSnapshot): boolean {
  const turn = snapshot.turn;
  return (
    turn !== null &&
    turn.status !== "failed_final" &&
    (turn.status !== "succeeded" || turn.settlement === null)
  );
}

function hasUnsettledRetained(snapshot: DirectorTurnSnapshot): boolean {
  return snapshot.retainedTurns.some(
    ({ turn }) => turn.status !== "failed_final" && (turn.status !== "succeeded" || turn.settlement === null)
  );
}

function handoffSnapshot(snapshot: DirectorTurnSnapshot): DirectorTurnSnapshot | undefined {
  if (
    !isUnsettled(snapshot) &&
    !hasUnsettledRetained(snapshot) &&
    !snapshot.historyError &&
    !snapshot.projectRefreshError
  )
    return undefined;
  const turn = snapshot.turn;
  const needsUnknown = isUnsettled(snapshot) && (turn?.status !== "retryable" || snapshot.busy);
  return Object.freeze({
    ...snapshot,
    turn: turn && needsUnknown ? reduceDirectorTurn(turn, { type: "outcome_unknown" }).state : turn,
    busy: false,
    reconciling: false,
    activeRequest: null
  });
}

function invalidateHistoryOnHandoff(client: QueryClient, key: readonly string[]): void {
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey: key, exact: true });
  const pending = query?.promise;
  const invalidate = (): void => {
    if (!isRetiredSessionQueryClient(client) && query && cache.get(query.queryHash) === query)
      void client
        .invalidateQueries({ queryKey: key, exact: true, refetchType: "none" })
        .catch(() => undefined);
  };
  invalidate();
  if (query && pending) {
    // 不取消其他视图正在使用的旧 GET；它提交后仍需失效，除非已有后继请求接手。
    const afterPreviousRead = (): void => {
      if (!query.promise || query.promise === pending) invalidate();
    };
    void pending.then(afterPreviousRead, afterPreviousRead);
  }
}

/** 同项目同时存在的视图共享 owner；每个视图只释放自己的订阅和租约。 */
export function shareProjectTurnOwner(
  client: QueryClient,
  projectId: string,
  create: (restored?: DirectorTurnSnapshot) => DirectorTurnOwner
): DirectorTurnController {
  if (isRetiredSessionQueryClient(client)) return create();
  let projects = owners.get(client);
  if (!projects) {
    projects = new Map();
    owners.set(client, projects);
  }
  const registry = projects;
  const pendingKey = qk.directorPendingTurn(projectId);
  let owner = registry.get(projectId);
  if (!owner || owner.retiring) {
    const restored = owner ? owner.handoff : client.getQueryData<DirectorTurnSnapshot>(pendingKey);
    owner = {
      controller: create(restored),
      leases: 0,
      retiring: false,
      handoff: undefined,
      unwatch: () => undefined
    };
    registry.set(projectId, owner);
    const created = owner;
    created.unwatch = created.controller.subscribe(() => {
      if (
        !isRetiredSessionQueryClient(client) &&
        registry.get(projectId) === created &&
        !handoffSnapshot(created.controller.getSnapshot()) &&
        client.getQueryCache().find({ queryKey: pendingKey, exact: true })
      )
        client.removeQueries({ queryKey: pendingKey, exact: true });
    });
  }
  const shared = owner;
  shared.leases++;
  let released = false;
  let releasedSnapshot: DirectorTurnSnapshot | undefined;
  let completion: Promise<void> | undefined;
  const subscriptions = new Set<() => void>();

  return {
    getSnapshot: () => {
      if (isRetiredSessionQueryClient(client)) {
        releasedSnapshot = undefined;
        return EMPTY_DIRECTOR_TURN_SNAPSHOT;
      }
      return releasedSnapshot ?? shared.controller.getSnapshot();
    },
    subscribe(listener) {
      if (released) return () => undefined;
      const unsubscribe = shared.controller.subscribe(listener);
      let listening = true;
      const release = (): void => {
        if (!listening) return;
        listening = false;
        subscriptions.delete(release);
        unsubscribe();
      };
      subscriptions.add(release);
      return release;
    },
    send: (content, chapter) => (released ? Promise.resolve() : shared.controller.send(content, chapter)),
    startNewTurn: (content, chapter) =>
      released ? Promise.resolve() : shared.controller.startNewTurn(content, chapter),
    retry: () => (released ? Promise.resolve() : shared.controller.retry()),
    continueReconciliation: (key) =>
      released ? Promise.resolve() : shared.controller.continueReconciliation(key),
    refreshResources: () => (released ? Promise.resolve() : shared.controller.refreshResources()),
    detach: () => {
      if (!released) shared.controller.detach();
    },
    dispose() {
      if (completion) return completion;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      completion = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      released = true;
      releasedSnapshot = shared.controller.getSnapshot();
      for (const unsubscribe of [...subscriptions]) unsubscribe();
      shared.leases--;
      if (shared.leases > 0) {
        resolve();
        return completion;
      }

      // 先固定可交接快照；abort 和缓存通知可同步挂载新视图并接手它。
      shared.retiring = true;
      shared.handoff = handoffSnapshot(shared.controller.getReleaseSnapshot());
      shared.unwatch();
      const cleanup = shared.controller.dispose();
      try {
        if (!isRetiredSessionQueryClient(client) && registry.get(projectId) === shared) {
          if (shared.handoff) {
            // 未结算身份只保存在该 session 的内存；不能由普通缓存 GC 提前抹掉。
            const cache = client.getQueryCache();
            const query = cache.build<DirectorTurnSnapshot>(client, {
              queryKey: pendingKey,
              gcTime: Infinity
            });
            if (
              !isRetiredSessionQueryClient(client) &&
              registry.get(projectId) === shared &&
              cache.get(query.queryHash) === query
            )
              query.setData(shared.handoff, { manual: true });
          } else client.removeQueries({ queryKey: pendingKey, exact: true });
        }
        if (
          !isRetiredSessionQueryClient(client) &&
          (isUnsettled(releasedSnapshot) ||
            hasUnsettledRetained(releasedSnapshot) ||
            releasedSnapshot.busy ||
            releasedSnapshot.reconciling)
        ) {
          invalidateHistoryOnHandoff(client, qk.directorMessages(projectId));
          invalidateHistoryOnHandoff(client, qk.directorWorkspaceMessages(projectId));
        }
        if (registry.get(projectId) === shared) registry.delete(projectId);
        void cleanup.then(resolve, reject);
      } catch (error: unknown) {
        if (registry.get(projectId) === shared) registry.delete(projectId);
        void cleanup.then(() => {
          reject(error);
        }, reject);
      }
      return completion;
    }
  };
}
