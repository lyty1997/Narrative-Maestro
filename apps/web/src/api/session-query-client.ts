/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以 session generation 为所有权边界轮换 QueryClient，隔离旧 observer 与迟到 mutation callback。
 */

import type { QueryClient } from "@tanstack/react-query";

import { createAppQueryClient } from "./query-policy.ts";

export interface SessionQueryClientSnapshot {
  readonly generation: number;
  readonly client: QueryClient;
}

export interface SessionQueryClientOwner {
  readonly getSnapshot: () => SessionQueryClientSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly rotateSession: () => SessionQueryClientSnapshot;
}

export class SessionQueryClientContractError extends Error {
  override readonly name = "SessionQueryClientContractError";
}

const retiredClients = new WeakSet<QueryClient>();
const retirementListeners = new WeakMap<QueryClient, Set<() => void>>();

export function isRetiredSessionQueryClient(client: QueryClient): boolean {
  return retiredClients.has(client);
}

/** 需要主动取消在途 IO 的 owner 必须在 clear 通知前得到 session 退休信号。 */
export function subscribeSessionQueryClientRetirement(client: QueryClient, listener: () => void): () => void {
  if (retiredClients.has(client)) {
    listener();
    return () => undefined;
  }
  let listeners = retirementListeners.get(client);
  if (!listeners) {
    listeners = new Set();
    retirementListeners.set(client, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) retirementListeners.delete(client);
  };
}

/**
 * QueryClient 是 session-epoch resource，而不是可跨账号复用的 realm singleton。
 * 轮换先建立全新 identity，再清理并永久退休旧 client；迟到 callback 最多污染不可达的旧 client。
 */
export function createSessionQueryClientOwner(
  createQueryClient: () => QueryClient = createAppQueryClient
): SessionQueryClientOwner {
  function createFreshClient(current?: QueryClient): QueryClient {
    const client = createQueryClient();
    if (client === current || isRetiredSessionQueryClient(client)) {
      throw new SessionQueryClientContractError("session QueryClient factory 必须返回新的 client identity");
    }
    return client;
  }
  let snapshot: SessionQueryClientSnapshot = {
    generation: 0,
    client: createFreshClient()
  };
  const listeners = new Set<() => void>();

  return {
    getSnapshot(): SessionQueryClientSnapshot {
      return snapshot;
    },

    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    rotateSession(): SessionQueryClientSnapshot {
      const retiredClient = snapshot.client;
      const next = createFreshClient(retiredClient);
      // clear 会同步通知仍挂载的视图，先终止旧 client 的命令权限。
      retiredClients.add(retiredClient);
      snapshot = {
        generation: snapshot.generation + 1,
        client: next
      };

      const retiring = retirementListeners.get(retiredClient);
      retirementListeners.delete(retiredClient);
      const retirementErrors: unknown[] = [];
      for (const listener of retiring ?? []) {
        try {
          listener();
        } catch (error: unknown) {
          retirementErrors.push(error);
        }
      }

      // clear 只负责释放旧 cache/timer，不承担安全隔离；安全性来自新 identity 与 keyed provider remount。
      retiredClient.clear();
      for (const listener of listeners) {
        listener();
      }
      if (retirementErrors.length) throw new AggregateError(retirementErrors, "session 退休通知失败");
      return snapshot;
    }
  };
}
