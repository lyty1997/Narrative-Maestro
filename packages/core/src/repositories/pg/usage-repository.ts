/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现LLM 用量的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * UsageRepository 的 PG 实现（§6.4）。llm_usage_events 是 append-only（触发器 + 无 UPDATE/DELETE 授权双兜底）；
 * quota_monthly_buckets 用 INSERT ... ON CONFLICT DO UPDATE 累加（唯一索引含 coalesce 表达式，故 target 用 sql 表达）。
 * event/bucket 的行 id 由本层用 createUuidV7 生成（接口入参不带 id）。
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { createUuidV7 } from "@narrative-maestro/shared";

import { llmUsageEvents, quotaMonthlyBuckets } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { LlmUsageEventRecord, QuotaMonthlyBucketRecord } from "../../domain/records.ts";
import type { LlmUsageEventInput, UsageDelta, UsageRepository } from "../usage-repository.ts";
import { requireRow, toLlmUsageEventRecord } from "./mappers.ts";

// 零 UUID：与 migration 唯一索引 coalesce(project_id, '00..0'::uuid) 对齐，user-scope 桶 project_id 为 NULL 时的占位。
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export class PgUsageRepository implements UsageRepository {
  constructor(private readonly tx: DbTransaction) {}

  async appendUsageEvent(input: LlmUsageEventInput): Promise<LlmUsageEventRecord> {
    const rows = await this.tx
      .insert(llmUsageEvents)
      .values({
        id: createUuidV7(),
        tenantId: input.tenantId,
        userId: input.userId,
        projectId: input.projectId ?? null,
        chapterId: input.chapterId ?? null,
        callId: input.callId,
        taskId: input.taskId,
        taskKind: input.taskKind,
        provider: input.provider,
        modelRequested: input.modelRequested,
        modelUsed: input.modelUsed,
        status: input.status,
        isByok: input.isByok,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheHitTokens: input.cacheHitTokens,
        cacheCreationTokens: input.cacheCreationTokens,
        costMicrounits: input.costMicrounits,
        currency: input.currency,
        traceId: input.traceId,
        errorCode: input.errorCode ?? null,
        periodMonth: input.periodMonth
      })
      .returning();
    return toLlmUsageEventRecord(requireRow(rows, "appendUsageEvent"));
  }

  async upsertMonthlyBucket(delta: UsageDelta): Promise<QuotaMonthlyBucketRecord> {
    // Drizzle 的 onConflict target 表达不了 coalesce 表达式索引，故 upsert 用受控原始 sql（参数化，§9 仓库白名单内的并发原语）。
    // 累加在 DB 内原子完成；写完再用 Drizzle typed SELECT 取回该桶（避免 RETURNING 的 snake_case 行手动映射）。
    await this.tx.execute(sql`
      insert into quota_monthly_buckets
        (id, tenant_id, user_id, project_id, scope, period_month,
         input_tokens_consumed, output_tokens_consumed, cache_hit_tokens_consumed,
         cache_creation_tokens_consumed, cost_consumed_microunits, currency)
      values
        (${createUuidV7()}, ${delta.tenantId}, ${delta.userId}, ${delta.projectId}, ${delta.scope}, ${delta.periodMonth},
         ${delta.inputTokens}, ${delta.outputTokens}, ${delta.cacheHitTokens},
         ${delta.cacheCreationTokens}, ${delta.costMicrounits}, ${delta.currency})
      on conflict (tenant_id, user_id, scope, period_month, coalesce(project_id, ${ZERO_UUID}::uuid))
      do update set
        input_tokens_consumed = quota_monthly_buckets.input_tokens_consumed + ${delta.inputTokens},
        output_tokens_consumed = quota_monthly_buckets.output_tokens_consumed + ${delta.outputTokens},
        cache_hit_tokens_consumed = quota_monthly_buckets.cache_hit_tokens_consumed + ${delta.cacheHitTokens},
        cache_creation_tokens_consumed = quota_monthly_buckets.cache_creation_tokens_consumed + ${delta.cacheCreationTokens},
        cost_consumed_microunits = quota_monthly_buckets.cost_consumed_microunits + ${delta.costMicrounits},
        updated_at = now()
    `);
    const rows = await this.tx
      .select()
      .from(quotaMonthlyBuckets)
      .where(
        and(
          eq(quotaMonthlyBuckets.tenantId, delta.tenantId),
          eq(quotaMonthlyBuckets.userId, delta.userId),
          eq(quotaMonthlyBuckets.scope, delta.scope),
          eq(quotaMonthlyBuckets.periodMonth, delta.periodMonth),
          // project_id 可空：user-scope 桶为 NULL，用 IS NOT DISTINCT FROM 处理 NULL 相等。
          sql`${quotaMonthlyBuckets.projectId} is not distinct from ${delta.projectId}`
        )
      )
      .limit(1);
    return requireRow(rows, "upsertMonthlyBucket");
  }

  async listTaskUsage(taskId: string, chapterId: string): Promise<readonly LlmUsageEventRecord[]> {
    const rows = await this.tx
      .select()
      .from(llmUsageEvents)
      .where(and(eq(llmUsageEvents.taskId, taskId), eq(llmUsageEvents.chapterId, chapterId)))
      .orderBy(asc(llmUsageEvents.occurredAt), asc(llmUsageEvents.id));
    return rows.map(toLlmUsageEventRecord);
  }

  async listProjectTaskUsage(taskId: string, projectId: string): Promise<readonly LlmUsageEventRecord[]> {
    const rows = await this.tx
      .select()
      .from(llmUsageEvents)
      .where(
        and(
          eq(llmUsageEvents.taskId, taskId),
          eq(llmUsageEvents.projectId, projectId),
          isNull(llmUsageEvents.chapterId)
        )
      )
      .orderBy(asc(llmUsageEvents.occurredAt), asc(llmUsageEvents.id));
    return rows.map(toLlmUsageEventRecord);
  }
}
