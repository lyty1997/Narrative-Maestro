/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Auth cleanup 的 L1-first 顺序、注销边界与失败后仍完成内存隔离。
 */

import { describe, expect, it, vi } from "vitest";

import type { QueryClient } from "@tanstack/react-query";

import type { SessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { createAuthTransitionCleanupPipeline } from "../../apps/web/src/features/auth/cleanup.ts";
import type { AuthTransitionCleanupError } from "../../apps/web/src/features/auth/cleanup.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

function fakeOwner(onRotate: () => void): SessionQueryClientOwner {
  return {
    getSnapshot: () => ({ generation: 0, client: {} as QueryClient }),
    subscribe: () => () => undefined,
    rotateSession: () => {
      onRotate();
      return { generation: 1, client: {} as QueryClient };
    }
  };
}

describe("Auth transition cleanup", () => {
  it("等待 L1 checkpoint 后才清 feature memory、Zustand 与 QueryClient identity", async () => {
    const order: string[] = [];
    const checkpointGate = deferred<undefined>();
    const pipeline = createAuthTransitionCleanupPipeline(
      fakeOwner(() => order.push("query")),
      () => order.push("zustand")
    );
    pipeline.registerCheckpointConsumer({
      checkpointForAuthTransition: () => {
        order.push("checkpoint:start");
        return checkpointGate.promise.then(() => {
          order.push("checkpoint:end");
        });
      }
    });
    pipeline.registerMemoryConsumer({
      clearForAuthTransition: () => {
        order.push("memory");
      }
    });

    const isolation = pipeline.isolate();
    expect(order).toEqual(["checkpoint:start"]);
    checkpointGate.resolve(undefined);
    await isolation;

    expect(order).toEqual(["checkpoint:start", "checkpoint:end", "memory", "zustand", "query"]);
  });

  it("L1 写失败仍清全部内存并轮换 identity，最后以稳定 cleanup error fail loud", async () => {
    const reset = vi.fn();
    const rotate = vi.fn();
    const clearMemory = vi.fn();
    const pipeline = createAuthTransitionCleanupPipeline(fakeOwner(rotate), reset);
    pipeline.registerCheckpointConsumer({
      checkpointForAuthTransition: () => {
        throw new DOMException("quota", "QuotaExceededError");
      }
    });
    pipeline.registerMemoryConsumer({ clearForAuthTransition: clearMemory });

    await expect(pipeline.isolate()).rejects.toMatchObject({
      name: "AuthTransitionCleanupError",
      failureCount: 1
    } satisfies Partial<AuthTransitionCleanupError>);
    expect(clearMemory).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it("已注销 consumer 不参与后续 transition", async () => {
    const checkpoint = vi.fn();
    const memory = vi.fn();
    const pipeline = createAuthTransitionCleanupPipeline(
      fakeOwner(() => undefined),
      () => undefined
    );
    const unregisterCheckpoint = pipeline.registerCheckpointConsumer({
      checkpointForAuthTransition: checkpoint
    });
    const unregisterMemory = pipeline.registerMemoryConsumer({ clearForAuthTransition: memory });
    unregisterCheckpoint();
    unregisterMemory();

    await pipeline.isolate();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
  });
});
