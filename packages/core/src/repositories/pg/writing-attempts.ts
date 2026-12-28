/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原主回复和执行代次限定每次认领、续租、物理尝试、核对与交回。
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbTransaction } from "../../db/transaction.ts";
import {
  directorWritings as w,
  conversationMessages as msg,
  conversations,
  writingAttempts as a
} from "../../db/schema.ts";
import type {
  WritingAttemptRepository,
  WritingCompletion,
  WritingOwner,
  WritingTarget
} from "../writing-attempts.ts";
import type { WritingReservation } from "../../domain/writing-attempt.ts";

const now = sql`clock_timestamp()`;
const until = sql`clock_timestamp()+interval '30 seconds'`;
const fence = (owner: WritingOwner) =>
  and(eq(w.writerTaskId, owner.writerTaskId), eq(w.generation, owner.generation), eq(w.status, "running"));

// 命令与结算使用同一行作持久栅栏。取锁以后再读时钟，不能用事务开始时间判断租约。
export class PgWritingAttemptRepository implements WritingAttemptRepository {
  constructor(private readonly tx: DbTransaction) {}
  async find(target: WritingTarget, lock = false) {
    const user = alias(msg, "question");
    const query = this.tx
      .select({
        task: w,
        question: user.content,
        live: sql<boolean>`coalesce(${w.leaseExpiresAt}>${now},false)`
      })
      .from(w)
      .innerJoin(conversations, and(eq(conversations.id, w.conversationId), isNull(conversations.deletedAt)))
      .innerJoin(msg, eq(msg.id, w.replyId))
      .innerJoin(user, and(eq(user.id, msg.replyToMessageId), eq(user.workspaceContext, w.basis)))
      .where(
        "writerTaskId" in target
          ? eq(w.writerTaskId, target.writerTaskId)
          : and(eq(w.id, target.id), eq(w.projectId, target.projectId))
      );
    const [r] = await (lock ? query.for("update", { of: w }) : query);
    return r ? { ...r.task, question: r.question, live: r.live } : null;
  }
  async latest(taskId: string) {
    const [r] = await this.tx
      .select({
        writerTaskId: a.writerTaskId,
        callId: a.callId,
        provider: a.provider,
        attemptNo: a.attemptNo,
        generation: a.generation,
        usageId: a.usageId,
        responseSeen: a.responseSeen,
        unexecutedReceipt: a.unexecutedReceipt,
        finishReason: a.finishReason,
        mayRetry: sql<boolean>`coalesce(${a.resolvedAt}<=${now}-interval '1 second',false)`
      })
      .from(a)
      .where(eq(a.writerTaskId, taskId))
      .orderBy(desc(a.attemptNo))
      .limit(1);
    return r ?? null;
  }
  async claim(owner: WritingOwner) {
    const rows = await this.tx
      .update(w)
      .set({ status: "running", generation: owner.generation + 1, leaseExpiresAt: until, failureCode: null })
      .where(
        and(
          eq(w.writerTaskId, owner.writerTaskId),
          eq(w.generation, owner.generation),
          sql`(${w.status}='queued' or (${w.status}='running' and ${w.leaseExpiresAt}<=${now}))`
        )
      )
      .returning({ id: w.id });
    return rows.length === 1;
  }
  async renew(owner: WritingOwner) {
    const rows = await this.tx
      .update(w)
      .set({ leaseExpiresAt: until })
      .where(and(fence(owner), sql`${w.leaseExpiresAt}>${now}`))
      .returning({ id: w.id });
    return rows.length === 1;
  }
  async register(owner: WritingOwner, r: WritingReservation) {
    const [row] = await this.tx
      .execute(sql`insert into ${a} (call_id,tenant_id,user_id,project_id,writer_task_id,generation,attempt_no,provider,model,period_month,max_input_tokens,max_output_tokens)
   values (${r.callId},${r.tenantId},${r.userId},${r.projectId},${owner.writerTaskId},${owner.generation},${r.attemptNo},${r.provider},${r.model},${r.periodMonth},${r.maxInputTokens},${r.maxOutputTokens})
   returning pricing->>'mode' as mode`);
    // 旧库会写入 mock 默认值。当前事务必须回滚，不能持错误计价发出请求。
    if (row?.["mode"] !== (r.provider === "local_openai" ? "local" : "mock"))
      throw new Error("候选稿计价快照与渠道不符，请核对写作机迁移版本");
  }
  async observe(owner: WritingOwner, callId: string) {
    const rows = await this.tx
      .update(a)
      .set({ responseSeen: true })
      .where(
        and(
          eq(a.writerTaskId, owner.writerTaskId),
          eq(a.generation, owner.generation),
          eq(a.callId, callId),
          eq(a.responseSeen, false),
          isNull(a.resolvedAt)
        )
      )
      .returning({ id: a.callId });
    return rows.length === 1;
  }
  async settle(owner: WritingOwner, callId: string, usageId: string, finishReason: string) {
    const rows = await this.tx
      .update(a)
      .set({ usageId, finishReason })
      .where(
        and(
          eq(a.writerTaskId, owner.writerTaskId),
          eq(a.generation, owner.generation),
          eq(a.callId, callId),
          isNull(a.resolvedAt)
        )
      )
      .returning({ id: a.callId });
    return rows.length === 1;
  }
  async confirmUnexecuted(owner: WritingOwner, callId: string, receiptId: string) {
    const [attempt] = await this.tx
      .update(a)
      .set({ unexecutedReceipt: receiptId })
      .where(
        and(
          eq(a.responseSeen, false),
          eq(a.writerTaskId, owner.writerTaskId),
          eq(a.generation, owner.generation),
          eq(a.callId, callId),
          isNull(a.resolvedAt)
        )
      )
      .returning({ n: a.attemptNo });
    if (!attempt) return false;
    const [task] = await this.tx
      .update(w)
      .set({
        status: attempt.n === 1 ? "queued" : "failed",
        failureCode: attempt.n === 1 ? null : "llm.provider_error"
      })
      .where(
        and(
          eq(w.writerTaskId, owner.writerTaskId),
          eq(w.generation, owner.generation),
          eq(w.status, "outcome_unknown")
        )
      )
      .returning({ id: w.id });
    if (!task) throw new Error("未受理回执与写作任务的代次不符");
    return true;
  }
  async finish(owner: WritingOwner, completion: WritingCompletion, expired = false) {
    const rows = await this.tx
      .update(w)
      .set({
        status: completion.status,
        resultText: completion.text,
        failureCode: completion.failureCode,
        leaseExpiresAt: null
      })
      .where(and(fence(owner), expired ? sql`${w.leaseExpiresAt}<=${now}` : sql`${w.leaseExpiresAt}>${now}`))
      .returning({ id: w.id });
    return rows.length === 1;
  }
}
