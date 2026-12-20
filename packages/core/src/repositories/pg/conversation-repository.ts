/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现项目唯一主会话、规范化消息与持久化 fencing 的 PostgreSQL 仓储。
 */

import { jsonValuesEqual } from "../../services/json-semantics.ts";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { ConversationId, ConversationMessageId, ProjectId } from "../../context.ts";
import { conversationMessages, conversations, projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ConversationMessageRecord, ConversationRecord, ProjectRecord } from "../../domain/records.ts";
import type {
  ConversationDirectorAppendResult,
  ConversationDirectorMessageAppend,
  ConversationInsert,
  ConversationMessageRecordPage,
  ConversationRepository,
  ConversationStageAdvanceResult,
  ConversationUserAppendResult,
  ConversationUserMessageAppend
} from "../conversation-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage } from "./cursor.ts";
import { requireRow } from "./mappers.ts";

const PgPositiveIntegerSchema = z.number().int().positive().max(2_147_483_647);
const ConversationCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("message_sequence_desc"),
    sequence: PgPositiveIntegerSchema,
    id: z.guid()
  })
  .strict();

// 站内旧协议保留灵感阶段限制。外部问答两次追加均绑定原版，且必须同事务完成。
function stageAllows(
  project: ProjectRecord,
  { externalRevision, workspaceContext }: ConversationUserMessageAppend | ConversationDirectorMessageAppend
): boolean {
  if (workspaceContext) return externalRevision === undefined && project.status === workspaceContext.stage;
  return project.status === "INSPIRATION" || (externalRevision !== undefined && project.status === "OUTLINE");
}
function isExactUserMessage(
  message: ConversationMessageRecord,
  conversation: ConversationRecord,
  input: Readonly<ConversationUserMessageAppend>
): boolean {
  return (
    message.id === input.clientMessageId &&
    message.tenantId === conversation.tenantId &&
    message.projectId === input.projectId &&
    message.conversationId === input.conversationId &&
    message.role === "user" &&
    message.content === input.content &&
    message.taskId === input.taskId &&
    jsonValuesEqual(message.workspaceContext ?? null, input.workspaceContext ?? null) &&
    message.replyToMessageId === null
  );
}

function isExactDirectorMessage(
  message: ConversationMessageRecord,
  conversation: ConversationRecord,
  input: Readonly<ConversationDirectorMessageAppend>
): boolean {
  return (
    message.id === input.directorMessageId &&
    message.tenantId === conversation.tenantId &&
    message.projectId === input.projectId &&
    message.conversationId === input.conversationId &&
    message.role === "director" &&
    message.content === input.content &&
    message.taskId === input.taskId &&
    jsonValuesEqual(message.proposal ?? null, input.proposal ?? null) &&
    message.replyToMessageId === input.anchorMessageId
  );
}

export class PgConversationRepository implements ConversationRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findMainByProject(projectId: ProjectId): Promise<ConversationRecord | null> {
    const rows = await this.tx
      .select()
      .from(conversations)
      .where(eq(conversations.projectId, projectId))
      .limit(1);
    return rows[0] ?? null;
  }

  async insertMain(input: ConversationInsert): Promise<ConversationRecord> {
    const rows = await this.tx
      .insert(conversations)
      .values({
        id: input.id,
        tenantId: input.tenantId,
        projectId: input.projectId,
        ...(input.contextSnapshot === undefined ? {} : { contextSnapshot: { ...input.contextSnapshot } })
      })
      .returning();
    return requireRow(rows, "conversation.insertMain");
  }

  async findMessageById(
    projectId: ProjectId,
    conversationId: ConversationId,
    messageId: ConversationMessageId
  ): Promise<ConversationMessageRecord | null> {
    const rows = await this.tx
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.projectId, projectId),
          eq(conversationMessages.conversationId, conversationId),
          eq(conversationMessages.id, messageId)
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async listMessages(
    projectId: ProjectId,
    conversationId: ConversationId,
    input: Readonly<{ cursor?: string; limit: number }>
  ): Promise<ConversationMessageRecordPage> {
    const conditions = [
      eq(conversationMessages.projectId, projectId),
      eq(conversationMessages.conversationId, conversationId)
    ];
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, ConversationCursorSchema);
      conditions.push(
        sql`(${conversationMessages.sequence}, ${conversationMessages.id}) < (${cursor.sequence}, ${cursor.id}::uuid)`
      );
    }
    // 只保留历史对话原文。重新核实原章和候选可见性，删除后不再暴露可操作引用。
    const visible = await this.tx
      .select({
        message: conversationMessages,
        target: sql<boolean>`workspace_context IS NULL OR EXISTS (
          SELECT FROM public.chapters c JOIN public.volumes v ON v.id=c.volume_id
          WHERE c.id=(conversation_messages.workspace_context#>>'{workspace,chapterId}')::uuid
            AND c.project_id=conversation_messages.project_id AND c.deleted_at IS NULL AND v.deleted_at IS NULL
        )`,
        task: sql<boolean>`proposal IS NULL OR EXISTS (
          SELECT FROM public.director_writings w WHERE w.reply_id=conversation_messages.id
        )`
      })
      .from(conversationMessages)
      .where(and(...conditions))
      .orderBy(desc(conversationMessages.sequence), desc(conversationMessages.id))
      .limit(input.limit + 1);
    const rows = visible.map(({ message, target, task }) => ({
      ...message,
      workspaceContext: target ? message.workspaceContext : null,
      proposal: task ? message.proposal : null
    }));
    return toPage(rows, input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "message_sequence_desc",
        sequence: row.sequence,
        id: row.id
      })
    );
  }

  async listMessagesThroughAnchor(
    input: Readonly<{
      projectId: ProjectId;
      conversationId: ConversationId;
      anchorMessageId: ConversationMessageId;
    }>
  ): Promise<readonly ConversationMessageRecord[]> {
    const anchor = await this.findMessageById(input.projectId, input.conversationId, input.anchorMessageId);
    if (anchor === null) {
      throw new Error(
        `conversation anchor 不属于指定主会话：${input.conversationId}/${input.anchorMessageId}`
      );
    }
    return this.tx
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.projectId, input.projectId),
          eq(conversationMessages.conversationId, input.conversationId),
          sql`${conversationMessages.sequence} <= ${anchor.sequence}`
        )
      )
      .orderBy(asc(conversationMessages.sequence), asc(conversationMessages.id));
  }

  async appendUserMessage(input: ConversationUserMessageAppend): Promise<ConversationUserAppendResult> {
    const project = await this.lockProject(input.projectId);
    if (project === null) return { kind: "project_not_found" };
    const conversation = await this.lockConversation(input.projectId, input.conversationId);
    if (conversation === null) return { kind: "conversation_not_found" };

    const existing = await this.findVisibleMessageByGlobalId(input.clientMessageId);
    if (existing !== null) {
      return isExactUserMessage(existing, conversation, input)
        ? { kind: "reused", conversation, message: existing }
        : { kind: "message_id_conflict" };
    }
    if (
      !stageAllows(project, input) ||
      (input.externalRevision !== undefined && conversation.revision !== input.externalRevision)
    ) {
      return { kind: "stage_mismatch", status: project.status };
    }

    const nextRevision = conversation.revision + 1;
    const inserted = await this.tx
      .insert(conversationMessages)
      .values({
        id: input.clientMessageId,
        tenantId: conversation.tenantId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        sequence: nextRevision,
        role: "user",
        workspaceContext: input.workspaceContext ?? null,
        content: input.content,
        taskId: input.taskId,
        replyToMessageId: null
      })
      // 全局 message PK 可能被另一租户占用且因 RLS 不可见；DO NOTHING 保证冲突不打坏当前事务。
      .onConflictDoNothing()
      .returning();
    const message = inserted[0];
    if (message === undefined) return { kind: "message_id_conflict" };

    const updated = await this.tx
      .update(conversations)
      .set({
        revision: nextRevision,
        lastMessageId: message.id,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.projectId, input.projectId),
          eq(conversations.revision, conversation.revision),
          conversation.lastMessageId === null
            ? isNull(conversations.lastMessageId)
            : eq(conversations.lastMessageId, conversation.lastMessageId)
        )
      )
      .returning();
    return {
      kind: "appended",
      conversation: requireRow(updated, "conversation.appendUserMessage tail CAS"),
      message
    };
  }

  async appendDirectorMessageIfCurrent(
    input: ConversationDirectorMessageAppend
  ): Promise<ConversationDirectorAppendResult> {
    const project = await this.lockProject(input.projectId);
    if (project === null) return { kind: "project_not_found" };
    const conversation = await this.lockConversation(input.projectId, input.conversationId);
    if (conversation === null) return { kind: "conversation_not_found" };

    const existing = await this.findVisibleMessageByGlobalId(input.directorMessageId);
    if (existing !== null) {
      return isExactDirectorMessage(existing, conversation, input)
        ? { kind: "reused", conversation, message: existing }
        : { kind: "message_id_conflict" };
    }

    if (
      !stageAllows(project, input) ||
      (input.externalRevision !== undefined && conversation.revision !== input.externalRevision + 1) ||
      conversation.revision !== input.anchorSequence ||
      conversation.lastMessageId !== input.anchorMessageId
    ) {
      return { kind: "fence_miss" };
    }

    const anchorRows = await this.tx
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.id, input.anchorMessageId),
          eq(conversationMessages.conversationId, input.conversationId),
          eq(conversationMessages.sequence, input.anchorSequence),
          eq(conversationMessages.role, "user"),
          eq(conversationMessages.taskId, input.taskId)
        )
      )
      .limit(1);
    if (
      anchorRows[0] === undefined ||
      !jsonValuesEqual(anchorRows[0].workspaceContext ?? null, input.workspaceContext ?? null)
    )
      return { kind: "fence_miss" };

    const existingTaskReply = await this.tx
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.conversationId, input.conversationId),
          eq(conversationMessages.taskId, input.taskId),
          eq(conversationMessages.role, "director")
        )
      )
      .limit(1);
    if (existingTaskReply[0] !== undefined) return { kind: "fence_miss" };

    const nextRevision = conversation.revision + 1;
    const inserted = await this.tx
      .insert(conversationMessages)
      .values({
        id: input.directorMessageId,
        tenantId: conversation.tenantId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        sequence: nextRevision,
        role: "director",
        proposal: input.proposal ?? null,
        content: input.content,
        taskId: input.taskId,
        replyToMessageId: input.anchorMessageId
      })
      .onConflictDoNothing()
      .returning();
    const message = inserted[0];
    if (message === undefined) return { kind: "message_id_conflict" };

    const updated = await this.tx
      .update(conversations)
      .set({
        revision: nextRevision,
        lastMessageId: message.id,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.projectId, input.projectId),
          eq(conversations.revision, input.anchorSequence),
          eq(conversations.lastMessageId, input.anchorMessageId)
        )
      )
      .returning();
    return {
      kind: "appended",
      conversation: requireRow(updated, "conversation.appendDirectorMessage tail CAS"),
      message
    };
  }

  async hasSuccessfulPair(projectId: ProjectId, conversationId: ConversationId): Promise<boolean> {
    const userMessages = alias(conversationMessages, "paired_user_messages");
    const rows = await this.tx
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .innerJoin(
        userMessages,
        and(
          eq(userMessages.id, conversationMessages.replyToMessageId),
          eq(userMessages.tenantId, conversationMessages.tenantId),
          eq(userMessages.projectId, conversationMessages.projectId),
          eq(userMessages.conversationId, conversationMessages.conversationId),
          eq(userMessages.taskId, conversationMessages.taskId),
          eq(userMessages.role, "user")
        )
      )
      .where(
        and(
          eq(conversationMessages.projectId, projectId),
          eq(conversationMessages.conversationId, conversationId),
          eq(conversationMessages.role, "director")
        )
      )
      .limit(1);
    return rows[0] !== undefined;
  }

  async advanceProjectStage(input: {
    readonly projectId: ProjectId;
    readonly conversationId: ConversationId;
    readonly fromStatus: "INSPIRATION";
    readonly toStatus: "OUTLINE";
  }): Promise<ConversationStageAdvanceResult> {
    const project = await this.lockProject(input.projectId);
    if (project === null) return { kind: "project_not_found" };
    const conversation = await this.lockConversation(input.projectId, input.conversationId);
    if (conversation === null) return { kind: "conversation_not_found" };
    if (project.status !== input.fromStatus) {
      return { kind: "invalid_transition", status: project.status };
    }
    if (!(await this.hasSuccessfulPair(input.projectId, input.conversationId))) {
      return { kind: "minimum_structure_missing" };
    }
    const rows = await this.tx
      .update(projects)
      .set({ status: input.toStatus, updatedAt: new Date() })
      .where(
        and(
          eq(projects.id, input.projectId),
          eq(projects.status, input.fromStatus),
          isNull(projects.deletedAt)
        )
      )
      .returning();
    return { kind: "advanced", project: requireRow(rows, "conversation.advanceProjectStage") };
  }

  private async lockProject(projectId: ProjectId): Promise<ProjectRecord | null> {
    const rows = await this.tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  private async lockConversation(
    projectId: ProjectId,
    conversationId: ConversationId
  ): Promise<ConversationRecord | null> {
    const rows = await this.tx
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.projectId, projectId),
          isNull(conversations.deletedAt)
        )
      )
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  private async findVisibleMessageByGlobalId(
    messageId: ConversationMessageId
  ): Promise<ConversationMessageRecord | null> {
    const rows = await this.tx
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.id, messageId))
      .limit(1);
    return rows[0] ?? null;
  }
}
