/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合 PostgreSQL 冻结主锚点与 Valkey 已完成旁路 pair，提供只读 Context 来源。
 */

import { DomainError } from "../errors.ts";
import type { DirectorSideAnchorReader } from "./director-side-anchor-reader.ts";
import type { DirectorSideContextSourcePort } from "./context-orchestrator.ts";
import type { DirectorSideThreadStore } from "./director-side-thread-store.ts";

export interface DirectorSideContextSourceDeps {
  readonly anchorReader: DirectorSideAnchorReader;
  readonly store: DirectorSideThreadStore;
}

export function createDirectorSideContextSource(
  deps: Readonly<DirectorSideContextSourceDeps>
): DirectorSideContextSourcePort {
  return {
    async loadDirectorSideContext(ctx, input, options) {
      options?.executionSignal?.throwIfAborted();
      const anchor = await deps.anchorReader.loadAnchor(
        ctx,
        {
          projectId: input.projectId,
          conversationId: input.conversationId,
          anchorMessageId: input.anchorMessageId,
          requireInspiration: false
        },
        options
      );
      options?.executionSignal?.throwIfAborted();
      const stored = await deps.store.get({
        tenantId: ctx.tenantId,
        ownerUserId: ctx.userId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        sideThreadId: input.sideThreadId
      });
      if (stored.kind === "not_found") {
        throw new DomainError("director.side_thread_not_found");
      }
      options?.executionSignal?.throwIfAborted();
      return {
        project: anchor.project,
        conversation: anchor.conversation,
        mainMessages: anchor.messages,
        thread: stored.thread
      };
    }
  };
}
