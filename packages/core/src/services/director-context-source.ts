/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 tenant-scoped 主会话与 anchor 历史读取适配为 Director Context Orchestrator 来源端口。
 */

import type { WithTenantTransaction } from "../db/transaction.ts";
import type { DirectorContextSourcePort } from "./context-orchestrator.ts";

export interface DirectorContextSourceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
}

/** 每次读取均建立独立 RLS transaction；anchor 上界由 ConversationRepository 强制。 */
export function createDirectorContextSource(
  deps: Readonly<DirectorContextSourceDeps>
): DirectorContextSourcePort {
  return {
    loadDirectorContext(ctx, input, options) {
      options?.executionSignal?.throwIfAborted();
      return deps.withTenantTransaction(
        ctx,
        async (tx) => {
          options?.executionSignal?.throwIfAborted();
          const project = await tx.projects.findProjectById(input.projectId);
          const conversation = await tx.conversations.findMainByProject(input.projectId);
          if (conversation?.id !== input.conversationId) {
            return { project, conversation, messages: [] };
          }
          const messages = await tx.conversations.listMessagesThroughAnchor({
            projectId: input.projectId,
            conversationId: input.conversationId,
            anchorMessageId: input.anchorMessageId
          });
          options?.executionSignal?.throwIfAborted();
          return { project, conversation, messages };
        },
        options?.statementTimeoutMs === undefined
          ? undefined
          : { statementTimeoutMs: options.statementTimeoutMs }
      );
    }
  };
}
