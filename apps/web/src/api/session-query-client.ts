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

/**
 * QueryClient 是 session-epoch resource，而不是可跨账号复用的 realm singleton。
 * 轮换先建立全新 identity，再清理并永久退休旧 client；迟到 callback 最多污染不可达的旧 client。
 */
export function createSessionQueryClientOwner(
  createQueryClient: () => QueryClient = createAppQueryClient
): SessionQueryClientOwner {
  let snapshot: SessionQueryClientSnapshot = {
    generation: 0,
    client: createQueryClient()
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
      const nextClient = createQueryClient();
      if (nextClient === retiredClient) {
        throw new SessionQueryClientContractError("session QueryClient factory 不得复用已退休 identity");
      }

      snapshot = {
        generation: snapshot.generation + 1,
        client: nextClient
      };

      // clear 只负责释放旧 cache/timer，不承担安全隔离；安全性来自新 identity 与 keyed provider remount。
      retiredClient.clear();
      for (const listener of listeners) {
        listener();
      }
      return snapshot;
    }
  };
}
