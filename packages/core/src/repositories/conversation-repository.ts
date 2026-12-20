/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目唯一主会话、消息追加与持久化 fencing 仓储契约。
 */

import type { WritingBasis, WritingReference } from "../domain/director-writing.ts";
import type { ProjectStatus, UUIDv7 } from "@narrative-maestro/shared";

import type { ConversationId, ConversationMessageId, Cursor, Page, ProjectId, TenantId } from "../context.ts";
import type { ConversationMessageRecord, ConversationRecord, ProjectRecord } from "../domain/records.ts";

export type ConversationCursor = Cursor;
export type ConversationMessageRecordPage = Page<ConversationMessageRecord>;

export interface ConversationInsert {
  readonly id: ConversationId;
  readonly tenantId: TenantId;
  readonly projectId: ProjectId;
  readonly contextSnapshot?: Readonly<Record<string, unknown>>;
}

export interface ConversationUserMessageAppend {
  readonly workspaceContext?: WritingBasis;
  readonly externalRevision?: number;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly clientMessageId: ConversationMessageId;
  readonly content: string;
  readonly taskId: UUIDv7;
}

export interface ConversationDirectorMessageAppend {
  readonly proposal?: WritingReference;
  readonly workspaceContext?: WritingBasis;
  readonly externalRevision?: number;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly directorMessageId: ConversationMessageId;
  readonly content: string;
  readonly taskId: UUIDv7;
  readonly anchorMessageId: ConversationMessageId;
  readonly anchorSequence: number;
}

export type ConversationUserAppendResult =
  | {
      readonly kind: "appended" | "reused";
      readonly conversation: ConversationRecord;
      readonly message: ConversationMessageRecord;
    }
  | { readonly kind: "project_not_found" }
  | { readonly kind: "conversation_not_found" }
  | { readonly kind: "stage_mismatch"; readonly status: ProjectStatus }
  | { readonly kind: "message_id_conflict" };

export type ConversationDirectorAppendResult =
  | {
      readonly kind: "appended" | "reused";
      readonly conversation: ConversationRecord;
      readonly message: ConversationMessageRecord;
    }
  | { readonly kind: "project_not_found" }
  | { readonly kind: "conversation_not_found" }
  | { readonly kind: "fence_miss" }
  | { readonly kind: "message_id_conflict" };

export type ConversationStageAdvanceResult =
  | { readonly kind: "advanced"; readonly project: ProjectRecord }
  | { readonly kind: "project_not_found" }
  | { readonly kind: "conversation_not_found" }
  | { readonly kind: "invalid_transition"; readonly status: ProjectStatus }
  | { readonly kind: "minimum_structure_missing" };

export interface ConversationRepository {
  findMainByProject(projectId: ProjectId): Promise<ConversationRecord | null>;
  insertMain(input: ConversationInsert): Promise<ConversationRecord>;
  findMessageById(
    projectId: ProjectId,
    conversationId: ConversationId,
    messageId: ConversationMessageId
  ): Promise<ConversationMessageRecord | null>;
  listMessages(
    projectId: ProjectId,
    conversationId: ConversationId,
    input: Readonly<{ cursor?: ConversationCursor; limit: number }>
  ): Promise<ConversationMessageRecordPage>;
  listMessagesThroughAnchor(
    input: Readonly<{
      projectId: ProjectId;
      conversationId: ConversationId;
      anchorMessageId: ConversationMessageId;
    }>
  ): Promise<readonly ConversationMessageRecord[]>;
  appendUserMessage(input: ConversationUserMessageAppend): Promise<ConversationUserAppendResult>;
  appendDirectorMessageIfCurrent(
    input: ConversationDirectorMessageAppend
  ): Promise<ConversationDirectorAppendResult>;
  hasSuccessfulPair(projectId: ProjectId, conversationId: ConversationId): Promise<boolean>;
  /** 锁定 project/main conversation，复核成功消息对后只执行 INSPIRATION → OUTLINE。 */
  advanceProjectStage(input: {
    readonly projectId: ProjectId;
    readonly conversationId: ConversationId;
    readonly fromStatus: "INSPIRATION";
    readonly toStatus: "OUTLINE";
  }): Promise<ConversationStageAdvanceResult>;
}
