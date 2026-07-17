/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现幂等记录的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * IdempotencyRepository 的 PG 实现（§6.6）。begin 用 SELECT ... FOR UPDATE 锁住同 key 行，串行化并发判定；
 * 状态机：processing(未超时→in_progress / 超时→重入) / succeeded→replay / failed_final→replay / failed_retryable(同 hash)→重入 / hash 不同→conflict。
 */
import { and, eq } from "drizzle-orm";

import { createUuidV7 } from "@narrative-maestro/shared";

import { idempotencyKeys } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type {
  IdempotencyBeginInput,
  IdempotencyBeginResult,
  IdempotencyFailureInput,
  IdempotencyRepository,
  IdempotencySuccessInput
} from "../idempotency-repository.ts";
import { requireRow, toIdempotencyRecord } from "./mappers.ts";

type IdempotencyRow = typeof idempotencyKeys.$inferSelect;

export class PgIdempotencyRepository implements IdempotencyRepository {
  constructor(private readonly tx: DbTransaction) {}

  async begin(input: IdempotencyBeginInput): Promise<IdempotencyBeginResult> {
    const existing = await this.lockByKey(input);
    if (existing !== null) {
      return this.evaluate(existing, input);
    }
    // 不存在 → 插入 processing；并发下 onConflictDoNothing 兜底，未插入则重读评估。
    const inserted = await this.tx
      .insert(idempotencyKeys)
      .values({
        id: createUuidV7(),
        tenantId: input.tenantId,
        userId: input.userId,
        operationType: input.operationType,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        ...(input.operationContext === undefined ? {} : { operationContext: input.operationContext }),
        status: "processing",
        expiresAt: input.expiresAt
      })
      .onConflictDoNothing()
      .returning();
    const ins = inserted[0];
    if (ins !== undefined) {
      return { kind: "started", record: toIdempotencyRecord(ins) };
    }
    const reread = await this.lockByKey(input);
    if (reread === null) {
      throw new Error("idempotency.begin：插入冲突后重读为空（不应发生）");
    }
    return this.evaluate(reread, input);
  }

  async markSucceeded(input: IdempotencySuccessInput): Promise<void> {
    const set: Partial<typeof idempotencyKeys.$inferInsert> = {
      status: "succeeded",
      responseStatus: input.responseStatus,
      responseBody: input.responseBody,
      updatedAt: new Date()
    };
    if (input.resourceType !== undefined) set.resourceType = input.resourceType;
    if (input.resourceId !== undefined) set.resourceId = input.resourceId;
    await this.tx.update(idempotencyKeys).set(set).where(eq(idempotencyKeys.id, input.id));
  }

  async markFailedRetryable(input: IdempotencyFailureInput): Promise<void> {
    await this.markFailed(input, "failed_retryable");
  }

  async markFailedFinal(input: IdempotencyFailureInput): Promise<void> {
    await this.markFailed(input, "failed_final");
  }

  private async markFailed(
    input: IdempotencyFailureInput,
    status: "failed_retryable" | "failed_final"
  ): Promise<void> {
    await this.tx
      .update(idempotencyKeys)
      .set({
        status,
        responseStatus: input.responseStatus,
        responseBody: input.responseBody,
        errorCode: input.errorCode,
        updatedAt: new Date()
      })
      .where(eq(idempotencyKeys.id, input.id));
  }

  // SELECT ... FOR UPDATE：锁住同 key 行，使并发 begin 串行化（第二个阻塞到第一个事务提交）。
  private async lockByKey(input: IdempotencyBeginInput): Promise<IdempotencyRow | null> {
    const rows = await this.tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, input.tenantId),
          eq(idempotencyKeys.userId, input.userId),
          eq(idempotencyKeys.operationType, input.operationType),
          eq(idempotencyKeys.idempotencyKey, input.idempotencyKey)
        )
      )
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  private async evaluate(row: IdempotencyRow, input: IdempotencyBeginInput): Promise<IdempotencyBeginResult> {
    const compatible = input.compatibleRequestHashes?.includes(row.requestHash) ?? false;
    if (row.requestHash !== input.requestHash && !compatible) {
      return { kind: "conflict" };
    }
    switch (row.status) {
      case "succeeded":
        return {
          kind: "replay_success",
          responseStatus: row.responseStatus ?? 200,
          responseBody: row.responseBody
        };
      case "failed_final":
        return {
          kind: "replay_failure",
          responseStatus: row.responseStatus ?? 500,
          responseBody: row.responseBody
        };
      case "processing":
        // 未超时 → 仍在执行；超时 → 视为前次崩溃，允许重入。
        if (row.expiresAt.getTime() > Date.now()) {
          return { kind: "in_progress" };
        }
        return this.reclaim(row, input);
      case "failed_retryable":
        // hash 已在上面确认相同 → 允许重新进入 processing。
        return this.reclaim(row, input);
      default: {
        const exhaustive: never = row.status;
        throw new Error(`idempotency：未处理状态 ${String(exhaustive)}`);
      }
    }
  }

  // 重入 processing：清空上次响应、刷新 expiresAt（持锁中，安全）。按主键 row.id 更新——
  // evaluate 已持 FOR UPDATE 锁定的 row，直接用其 PK，与 markSucceeded/markFailed 一致，省去重拼 4 列复合条件。
  private async reclaim(row: IdempotencyRow, input: IdempotencyBeginInput): Promise<IdempotencyBeginResult> {
    const rows = await this.tx
      .update(idempotencyKeys)
      .set({
        status: "processing",
        requestHash: input.requestHash,
        expiresAt: input.expiresAt,
        responseStatus: null,
        responseBody: null,
        errorCode: null,
        updatedAt: new Date()
      })
      .where(eq(idempotencyKeys.id, row.id))
      .returning();
    return { kind: "started", record: toIdempotencyRecord(requireRow(rows, "idempotency.reclaim")) };
  }
}
