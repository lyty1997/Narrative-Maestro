/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现幂等记录的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * IdempotencyRepository 的 PG 实现（§6.6）。begin 用 SELECT ... FOR UPDATE 锁住同 key 行，串行化并发判定；
 * 状态机：processing(未超时→in_progress / 超时→重入) / succeeded→replay / failed_final→replay / failed_retryable(同 hash)→重入 / hash 不同→conflict。
 */
import { and, eq, sql } from "drizzle-orm";

import { createUuidV7, stringifyJsonWithFallback } from "@narrative-maestro/shared";

import { idempotencyKeys } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { IdempotencyStateTransitionError } from "../../errors.ts";
import type {
  IdempotencyBeginInput,
  IdempotencyBeginResult,
  IdempotencyFailureInput,
  IdempotencyFailureTransitionResult,
  IdempotencyRepository,
  IdempotencySuccessInput
} from "../idempotency-repository.ts";
import { requireRow, toIdempotencyRecord } from "./mappers.ts";

type IdempotencyRow = typeof idempotencyKeys.$inferSelect;

// 常规值沿用原生 JSON 字节；合法深层 JSON 栈溢出时改用迭代序列化，避免终态快照停留在 processing。
function jsonbSnapshot(value: unknown): unknown {
  if (value === null) return null;
  const encoded = stringifyJsonWithFallback(value);
  return encoded === undefined ? value : sql`${encoded}::jsonb`;
}

export class PgIdempotencyRepository implements IdempotencyRepository {
  constructor(private readonly tx: DbTransaction) {}

  async hasOperation(
    input: Pick<IdempotencyBeginInput, "tenantId" | "userId" | "operationType" | "idempotencyKey">
  ): Promise<boolean> {
    const rows = await this.tx
      .select({ id: idempotencyKeys.id })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, input.tenantId),
          eq(idempotencyKeys.userId, input.userId),
          eq(idempotencyKeys.operationType, input.operationType),
          eq(idempotencyKeys.idempotencyKey, input.idempotencyKey)
        )
      )
      .limit(1);
    return rows.length !== 0;
  }

  async readLegacyVersionResponse(
    input: Pick<
      IdempotencyBeginInput,
      "tenantId" | "userId" | "operationType" | "idempotencyKey" | "requestHash"
    >
  ) {
    if (input.operationType !== "chapter.publish" && input.operationType !== "chapter.revert") return null;
    const [row] = await this.tx
      .select({ responseStatus: idempotencyKeys.responseStatus, responseBody: idempotencyKeys.responseBody })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, input.tenantId),
          eq(idempotencyKeys.userId, input.userId),
          eq(idempotencyKeys.operationType, input.operationType),
          eq(idempotencyKeys.idempotencyKey, input.idempotencyKey),
          eq(idempotencyKeys.requestHash, input.requestHash),
          sql`${idempotencyKeys.status} in ('succeeded','failed_final')`,
          sql`greatest(${idempotencyKeys.createdAt},${idempotencyKeys.updatedAt}) < (select cutoff from public.review_basis_upgrade_boundary)`
        )
      );
    return row?.responseStatus == null
      ? null
      : { responseStatus: row.responseStatus, responseBody: row.responseBody };
  }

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
        ...(input.operationContext === undefined
          ? {}
          : { operationContext: jsonbSnapshot(input.operationContext) }),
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
      responseBody: jsonbSnapshot(input.responseBody),
      updatedAt: new Date()
    };
    if (input.resourceType !== undefined) set.resourceType = input.resourceType;
    if (input.resourceId !== undefined) set.resourceId = input.resourceId;
    const rows = await this.tx
      .update(idempotencyKeys)
      .set(set)
      .where(and(eq(idempotencyKeys.id, input.id), eq(idempotencyKeys.status, "processing")))
      .returning({ id: idempotencyKeys.id });
    if (rows[0] !== undefined) return;

    // 迟到成功不得覆盖 succeeded / failed_final；也不能把「行缺失 / 非法非终态」静默当成功。
    // 重读放在同一事务并持锁，给诊断与 UoW 后续失败 CAS 一个确定状态。
    const current = await this.lockById(input.id);
    throw new IdempotencyStateTransitionError("processing -> succeeded", input.id, current?.status ?? null);
  }

  async markFailedRetryable(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult> {
    return this.markFailed(input, "failed_retryable");
  }

  async markFailedFinal(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult> {
    return this.markFailed(input, "failed_final");
  }

  private async markFailed(
    input: IdempotencyFailureInput,
    status: "failed_retryable" | "failed_final"
  ): Promise<IdempotencyFailureTransitionResult> {
    const rows = await this.tx
      .update(idempotencyKeys)
      .set({
        status,
        responseStatus: input.responseStatus,
        responseBody: jsonbSnapshot(input.responseBody),
        errorCode: input.errorCode,
        updatedAt: new Date()
      })
      .where(and(eq(idempotencyKeys.id, input.id), eq(idempotencyKeys.status, "processing")))
      .returning({ id: idempotencyKeys.id });
    if (rows[0] !== undefined) return { kind: "marked" };

    // commit/连接错误不等于服务端回滚。CAS 未命中时同事务重读：若 tx2 实际已提交 succeeded，或别的
    // 确定路径已写 failed_final，交给 UoW 直接 replay；任何其它状态都不是合法的迟到失败目标。
    const current = await this.lockById(input.id);
    if (current === null) {
      throw new IdempotencyStateTransitionError(`processing -> ${status}`, input.id, null);
    }
    if (current.status === "succeeded") {
      if (current.responseStatus === null) {
        throw new IdempotencyStateTransitionError(
          `processing -> ${status}（既有 succeeded 缺 response_status）`,
          input.id,
          current.status
        );
      }
      return {
        kind: "already_succeeded",
        responseStatus: current.responseStatus,
        responseBody: current.responseBody
      };
    }
    if (current.status === "failed_final") {
      if (current.responseStatus === null) {
        throw new IdempotencyStateTransitionError(
          `processing -> ${status}（既有 failed_final 缺 response_status）`,
          input.id,
          current.status
        );
      }
      return {
        kind: "already_failed_final",
        responseStatus: current.responseStatus,
        responseBody: current.responseBody
      };
    }
    throw new IdempotencyStateTransitionError(`processing -> ${status}`, input.id, current.status);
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

  private async lockById(id: string): Promise<IdempotencyRow | null> {
    const rows = await this.tx
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.id, id))
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  private async evaluate(row: IdempotencyRow, input: IdempotencyBeginInput): Promise<IdempotencyBeginResult> {
    const compatible = input.compatibleRequestHashes?.includes(row.requestHash) ?? false;
    if (
      row.requestHash !== input.requestHash &&
      !compatible &&
      !(await this.matchesLegacyRuleSnapshot(row, input))
    ) {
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

  private async matchesLegacyRuleSnapshot(
    row: IdempotencyRow,
    input: IdempotencyBeginInput
  ): Promise<boolean> {
    if (
      row.operationType !== "rule.create" ||
      (row.requestHash !== input.legacyRuleSnapshotHash && row.requestHash !== input.legacyRuleIntentHash) ||
      (row.status !== "succeeded" && row.status !== "failed_final")
    )
      return false;
    // 在数据库原生时间精度下判定；缺少升级证据或同一时刻均按普通 hash 冲突处理。
    const cutoff =
      row.requestHash === input.legacyRuleIntentHash
        ? sql`(select cutoff from public.review_basis_upgrade_boundary)`
        : sql`(select cutoff from public.rule_create_legacy_json_boundary)`;
    const old = await this.tx
      .select({ id: idempotencyKeys.id })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.id, row.id),
          sql`greatest(${idempotencyKeys.createdAt}, ${idempotencyKeys.updatedAt}) < ${cutoff}`
        )
      );
    return old.length === 1;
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
