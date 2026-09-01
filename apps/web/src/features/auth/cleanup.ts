/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 checkpoint-first 顺序隔离 Auth epoch，并提供可注销的 L1 与内存 consumer 契约。
 */

import type { SessionQueryClientOwner } from "../../api/session-query-client.ts";
import { resetWorkspaceUiStore } from "../../stores/workspace-ui-store.ts";

export interface AuthTransitionCheckpointConsumer {
  checkpointForAuthTransition(): void | Promise<void>;
}

export interface AuthTransitionMemoryConsumer {
  clearForAuthTransition(): void | Promise<void>;
}

export interface AuthTransitionCleanupPipeline {
  registerCheckpointConsumer(consumer: AuthTransitionCheckpointConsumer): () => void;
  registerMemoryConsumer(consumer: AuthTransitionMemoryConsumer): () => void;
  isolate(): Promise<void>;
}

export class AuthTransitionCleanupError extends Error {
  override readonly name = "AuthTransitionCleanupError";
  readonly failureCount: number;

  constructor(failureCount: number) {
    super(`Auth epoch cleanup 有 ${String(failureCount)} 个步骤失败`);
    this.failureCount = failureCount;
  }
}

function invokeStep(step: () => void | Promise<void>): Promise<void> {
  try {
    return Promise.resolve(step());
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error("Auth cleanup 以非 Error 原因失败"));
  }
}

export function createAuthTransitionCleanupPipeline(
  queryClientOwner: SessionQueryClientOwner,
  resetUiState: () => void = resetWorkspaceUiStore
): AuthTransitionCleanupPipeline {
  const checkpoints = new Set<AuthTransitionCheckpointConsumer>();
  const memoryConsumers = new Set<AuthTransitionMemoryConsumer>();

  return {
    registerCheckpointConsumer(consumer): () => void {
      checkpoints.add(consumer);
      return () => {
        checkpoints.delete(consumer);
      };
    },

    registerMemoryConsumer(consumer): () => void {
      memoryConsumers.add(consumer);
      return () => {
        memoryConsumers.delete(consumer);
      };
    },

    async isolate(): Promise<void> {
      // 先同步快照并调用 checkpoint；即使 React 随后因遮罩卸载 consumer，本轮仍持有其收敛 promise。
      const checkpointOperations = [...checkpoints].map((consumer) =>
        invokeStep(() => consumer.checkpointForAuthTransition())
      );
      const checkpointResults = await Promise.allSettled(checkpointOperations);

      const memoryOperations = [...memoryConsumers].map((consumer) =>
        invokeStep(() => consumer.clearForAuthTransition())
      );
      const memoryResults = await Promise.allSettled(memoryOperations);
      const failures: unknown[] = [
        ...checkpointResults.filter((result) => result.status === "rejected"),
        ...memoryResults.filter((result) => result.status === "rejected")
      ];

      try {
        resetUiState();
      } catch (error: unknown) {
        failures.push(error);
      }
      try {
        queryClientOwner.rotateSession();
      } catch (error: unknown) {
        failures.push(error);
      }

      // checkpoint 失败也必须完成内存隔离；错误只在全部清理动作结束后 fail loud。
      if (failures.length > 0) throw new AuthTransitionCleanupError(failures.length);
    }
  };
}
