/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按主会话的真实回复关系筛选完整历史，用问题序号分页，游标不携带问题文本。
 */

import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { CliExecutorSchema } from "@narrative-maestro/shared";
import type { PageQuery, Page } from "../../context.ts";
import { cliDirectorTurns as turns, conversationMessages as q } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import type { CliHistoryRepository, CliGrantRecord, SourcedMessage } from "../cli-repository.ts";
import { tenantId, userId } from "./cli-common.ts";
import { decodeAndParseCursor, encodeCursor, toPage } from "./cursor.ts";

const a = alias(q, "answer");
const paired = and(
  eq(a.tenantId, q.tenantId),
  eq(a.projectId, q.projectId),
  eq(a.conversationId, q.conversationId),
  eq(a.role, "director"),
  eq(a.replyToMessageId, q.id),
  eq(a.taskId, q.taskId),
  sql`${a.sequence}=${q.sequence}+1`
);
const selected = (ids: readonly string[]) =>
  ids.length ? and(inArray(q.id, [...ids]), inArray(a.id, [...ids])) : sql`false`;
const Cursor = z.strictObject({
  v: z.literal(1),
  sort: z.literal("director_questions"),
  scope: z.string().length(64),
  sequence: z.int().positive().max(2147483647)
});

export class PgCliHistoryRepository implements CliHistoryRepository {
  constructor(private readonly tx: DbTransaction) {}
  async checkSelection(projectId: string, ids: readonly string[]) {
    if (!ids.length) return;
    const matches = await this.tx
      .select({ id: q.id })
      .from(q)
      .innerJoin(a, paired)
      .where(and(eq(q.tenantId, tenantId), eq(q.projectId, projectId), eq(q.role, "user"), selected(ids)));
    if (matches.length * 2 !== ids.length) throw new DomainError("cli.resource_not_found");
  }
  async messages(
    projectId: string,
    conversationId: string,
    query: PageQuery,
    grant: CliGrantRecord | null
  ): Promise<Page<SourcedMessage>> {
    const scope = createHash("sha256")
      .update(JSON.stringify([projectId, conversationId, grant?.id ?? null]))
      .digest("hex");
    const cursor = query.cursor === undefined ? null : decodeAndParseCursor(query.cursor, Cursor);
    if (cursor && cursor.scope !== scope) throw new DomainError("request.invalid_cursor");
    // 左连接仅供本人保留站内未答的消息。外部读取必须同时满足成对、获准，且过滤先于分页。
    const visible = grant
      ? and(
          isNotNull(a.id),
          or(
            selected(grant.historyMessageIds ?? []),
            grant.directorChat ? eq(turns.grantId, grant.id) : sql`false`
          )
        )
      : undefined;
    const rows = await this.tx
      .select({ question: q, answer: a, external: turns.id, executor: turns.executor })
      .from(q)
      .leftJoin(a, paired)
      .leftJoin(
        turns,
        and(
          eq(turns.tenantId, tenantId),
          eq(turns.userId, userId),
          eq(turns.projectId, q.projectId),
          eq(turns.conversationId, q.conversationId),
          eq(turns.id, q.taskId),
          eq(turns.userMessageId, q.id),
          eq(turns.assistantMessageId, a.id)
        )
      )
      .where(
        and(
          eq(q.tenantId, tenantId),
          eq(q.projectId, projectId),
          eq(q.conversationId, conversationId),
          eq(q.role, "user"),
          visible,
          cursor ? lt(q.sequence, cursor.sequence) : undefined
        )
      )
      .orderBy(desc(q.sequence))
      .limit(query.limit + 1);
    const before = (sequence: number) => encodeCursor({ v: 1, sort: "director_questions", scope, sequence });
    const page = toPage(rows, query.limit, (row) => before(row.question.sequence));
    const items: SourcedMessage[] = [];
    for (const { question, answer, external, executor: declaration } of page.items) {
      const executor =
        declaration === null
          ? external
            ? ("external_agent" as const)
            : null
          : CliExecutorSchema.parse(declaration);
      if (answer) items.push({ message: answer, executor });
      else if (grant) throw new Error("外部历史必须成对");
      items.push({ message: question, executor, ...(grant && { beforeCursor: before(question.sequence) }) });
    }
    return { items: grant ? items.reverse() : items, nextCursor: page.nextCursor };
  }
}
