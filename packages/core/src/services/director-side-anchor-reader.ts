/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只读解析 Director 旁路线程的项目主会话、已提交锚点与确定性快照哈希。
 */

import type { ConversationId, ConversationMessageId, ProjectId, TenantContext } from "../context.ts";
import type { WithTenantTransaction } from "../db/transaction.ts";
import type { ConversationMessageRecord, ConversationRecord, ProjectRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { sha256Hex } from "./content-hash.ts";
import { canonicalJson } from "./json-semantics.ts";

export interface DirectorSideMainIdentity {
  readonly project: ProjectRecord;
  readonly conversation: ConversationRecord;
}

export interface DirectorSideAnchorSnapshot extends DirectorSideMainIdentity {
  readonly anchor: ConversationMessageRecord;
  readonly messages: readonly ConversationMessageRecord[];
  readonly anchorSnapshotHash: string;
}

export interface DirectorSideAnchorReader {
  loadMain(ctx: TenantContext, projectId: ProjectId): Promise<DirectorSideMainIdentity>;
  loadAnchor(
    ctx: TenantContext,
    input: Readonly<{
      projectId: ProjectId;
      conversationId?: ConversationId;
      anchorMessageId: ConversationMessageId;
      requireInspiration: boolean;
    }>,
    options?: Readonly<{ readonly executionSignal?: AbortSignal; readonly statementTimeoutMs?: number }>
  ): Promise<DirectorSideAnchorSnapshot>;
}

export interface DirectorSideAnchorReaderDeps {
  readonly withTenantTransaction: WithTenantTransaction;
}

export function directorAnchorSnapshotHash(messages: readonly ConversationMessageRecord[]): string {
  return sha256Hex(
    canonicalJson(
      messages.map((message) => ({
        id: message.id,
        tenant_id: message.tenantId,
        project_id: message.projectId,
        conversation_id: message.conversationId,
        sequence: message.sequence,
        role: message.role,
        content: message.content,
        task_id: message.taskId,
        reply_to_message_id: message.replyToMessageId,
        created_at: message.createdAt.toISOString()
      }))
    )
  );
}

function requireMain(
  project: ProjectRecord | null,
  conversation: ConversationRecord | null,
  projectId: ProjectId
): DirectorSideMainIdentity {
  if (project?.id !== projectId || project.deletedAt !== null) {
    throw new DomainError("project.not_found", { params: { project_id: projectId } });
  }
  if (
    conversation?.projectId !== projectId ||
    conversation.tenantId !== project.tenantId ||
    conversation.deletedAt !== null
  ) {
    throw new DomainError("system.unknown", {
      message: "Director 旁路无法解析项目唯一主 conversation"
    });
  }
  return { project, conversation };
}

function validateMessages(
  main: Readonly<DirectorSideMainIdentity>,
  anchorMessageId: ConversationMessageId,
  messages: readonly ConversationMessageRecord[]
): ConversationMessageRecord {
  const anchor = messages.at(-1);
  if (anchor?.id !== anchorMessageId) {
    throw new DomainError("director.side_thread_anchor_not_found");
  }
  let sequence = 0;
  for (const message of messages) {
    sequence += 1;
    if (
      message.tenantId !== main.project.tenantId ||
      message.projectId !== main.project.id ||
      message.conversationId !== main.conversation.id ||
      message.sequence !== sequence ||
      message.sequence > anchor.sequence
    ) {
      throw new DomainError("system.unknown", {
        message: "Director 旁路 anchor 快照包含越界、乱序或跨会话消息"
      });
    }
  }
  return anchor;
}

export function createDirectorSideAnchorReader(
  deps: Readonly<DirectorSideAnchorReaderDeps>
): DirectorSideAnchorReader {
  return {
    loadMain(ctx, projectId) {
      return deps.withTenantTransaction(ctx, async (tx) =>
        requireMain(
          await tx.projects.findProjectById(projectId),
          await tx.conversations.findMainByProject(projectId),
          projectId
        )
      );
    },
    loadAnchor(ctx, input, options) {
      options?.executionSignal?.throwIfAborted();
      return deps.withTenantTransaction(
        ctx,
        async (tx) => {
          options?.executionSignal?.throwIfAborted();
          const main = requireMain(
            await tx.projects.findProjectById(input.projectId),
            await tx.conversations.findMainByProject(input.projectId),
            input.projectId
          );
          if (input.conversationId !== undefined && main.conversation.id !== input.conversationId) {
            throw new DomainError("director.side_thread_not_found");
          }
          if (input.requireInspiration && main.project.status !== "INSPIRATION") {
            throw new DomainError("project.invalid_transition", {
              params: { from_status: main.project.status, to_status: "INSPIRATION" }
            });
          }
          const anchor = await tx.conversations.findMessageById(
            input.projectId,
            main.conversation.id,
            input.anchorMessageId
          );
          if (anchor === null) {
            throw new DomainError("director.side_thread_anchor_not_found");
          }
          const messages = await tx.conversations.listMessagesThroughAnchor({
            projectId: input.projectId,
            conversationId: main.conversation.id,
            anchorMessageId: input.anchorMessageId
          });
          options?.executionSignal?.throwIfAborted();
          const validatedAnchor = validateMessages(main, input.anchorMessageId, messages);
          return {
            ...main,
            anchor: validatedAnchor,
            messages,
            anchorSnapshotHash: directorAnchorSnapshotHash(messages)
          };
        },
        options?.statementTimeoutMs === undefined
          ? undefined
          : { statementTimeoutMs: options.statementTimeoutMs }
      );
    }
  };
}
