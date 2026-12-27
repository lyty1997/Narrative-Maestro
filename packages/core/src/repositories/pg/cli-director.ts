/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以原授权和主会话版本为边界保存外部问题，只允许同一轮登记一次回答。
 */

import { desc, inArray, and, eq, isNull, or, sql } from "drizzle-orm";
import { CliExecutorSchema, createUuidV7 } from "@narrative-maestro/shared";
import { cliDirectorTurns as turns, cliGrants } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import type {
  CliGrantRecord,
  CliDirectorRepository,
  CliChatInput,
  CliReplyInput,
  CliQuestionRecord,
  CliAnswerRecord,
  CliTurnReceiptRecord
} from "../cli-repository.ts";
import { tenantId, userId, grantState } from "./cli-common.ts";
import { isInsufficientPrivilege, isUniqueViolation } from "./errors.ts";

type Row = typeof turns.$inferSelect;
function scope(g: CliGrantRecord) {
  return and(
    eq(turns.tenantId, tenantId),
    eq(turns.userId, userId),
    eq(turns.projectId, g.projectId),
    eq(turns.grantId, g.id),
    eq(turns.basisId, g.basisId)
  );
}
function base(row: Row) {
  return {
    id: row.id,
    projectId: row.projectId,
    basisId: row.basisId,
    clientMessageId: row.clientMessageId,
    expectedRevision: row.expectedRevision
  };
}
function chatReceipt(row: Row): CliQuestionRecord {
  return {
    ...base(row),
    operation: "cli.director.chat",
    operationId: row.operationId,
    content: row.question,
    createdAt: row.createdAt
  };
}
function replyReceipt(row: Row): CliAnswerRecord {
  const executor = CliExecutorSchema.nullable().safeParse(row.executor);
  if (!row.replyOperationId || !row.assistantMessageId || !row.answeredAt || !executor.success)
    throw new Error("主会话交回记录不完整");
  return {
    ...base(row),
    operation: "cli.director.reply",
    operationId: row.replyOperationId,
    assistantMessageId: row.assistantMessageId,
    executor: executor.data,
    createdAt: row.answeredAt
  };
}
export class PgCliDirectorRepository implements CliDirectorRepository {
  constructor(private readonly tx: DbTransaction) {}
  async latest(grantIds: readonly string[]) {
    const pending = new Map<string, CliQuestionRecord>();
    if (!grantIds.length) return pending;
    const rows = await this.tx
      .selectDistinctOn([turns.grantId])
      .from(turns)
      .where(
        and(eq(turns.tenantId, tenantId), eq(turns.userId, userId), inArray(turns.grantId, [...grantIds]))
      )
      .orderBy(turns.grantId, desc(turns.expectedRevision));
    for (const row of rows) if (row.replyOperationId === null) pending.set(row.grantId, chatReceipt(row));
    return pending;
  }
  async pending(g: CliGrantRecord, revision: number) {
    const [row] = await this.tx
      .select()
      .from(turns)
      .where(and(scope(g), eq(turns.expectedRevision, revision), isNull(turns.replyOperationId)));
    return row ? chatReceipt(row) : null;
  }
  async question(g: CliGrantRecord, turnId: string) {
    const [row] = await this.tx
      .select()
      .from(turns)
      .where(and(scope(g), eq(turns.id, turnId)));
    return row ? chatReceipt(row) : null;
  }
  async receipt(g: CliGrantRecord, operationId: string): Promise<CliTurnReceiptRecord | null> {
    const [row] = await this.tx
      .select()
      .from(turns)
      .where(and(scope(g), or(eq(turns.operationId, operationId), eq(turns.replyOperationId, operationId))));
    if (!row) return null;
    return row.operationId === operationId ? chatReceipt(row) : replyReceipt(row);
  }
  // 保存点使 RLS 拒绝后仍能在原事务内区分许可到期与意外权限错误。
  private async write(g: CliGrantRecord, run: (tx: DbTransaction) => Promise<Row[]>) {
    try {
      const [row] = await this.tx.transaction(run);
      if (!row) throw new DomainError("director.turn_superseded");
      return row;
    } catch (error) {
      if (isUniqueViolation(error, "cli_operation_ids_pkey"))
        throw new DomainError("request.idempotency_conflict");
      if (isUniqueViolation(error, "cli_director_client"))
        throw new DomainError("director.message_id_conflict");
      if (isUniqueViolation(error, "cli_director_version"))
        throw new DomainError("director.turn_in_progress", { idempotencyFinal: false });
      if (isInsufficientPrivilege(error)) {
        const [record] = await this.tx
          .select({ state: grantState(cliGrants) })
          .from(cliGrants)
          .where(eq(cliGrants.id, g.id));
        if (record?.state !== "active") throw new DomainError("cli.grant_invalid");
      }
      throw error;
    }
  }
  async ask(g: CliGrantRecord, conversationId: string, operationId: string, input: CliChatInput) {
    return chatReceipt(
      await this.write(g, async (tx) =>
        tx
          .insert(turns)
          .values({
            id: createUuidV7(),
            tenantId,
            userId,
            projectId: g.projectId,
            grantId: g.id,
            basisId: g.basisId,
            conversationId,
            operationId,
            clientMessageId: input.clientMessageId,
            question: input.content,
            expectedRevision: input.expectedRevision
          })
          .returning()
      )
    );
  }
  async answer(g: CliGrantRecord, operationId: string, input: CliReplyInput, assistantId: string) {
    return replyReceipt(
      await this.write(g, async (tx) =>
        tx
          .update(turns)
          .set({
            replyOperationId: operationId,
            userMessageId: turns.clientMessageId,
            assistantMessageId: assistantId,
            executor: input.executor,
            answeredAt: sql`clock_timestamp()`
          })
          .where(
            and(
              scope(g),
              eq(turns.id, input.turnId),
              eq(turns.expectedRevision, input.expectedRevision),
              isNull(turns.replyOperationId)
            )
          )
          .returning()
      )
    );
  }
}
