/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户 RLS 内读取章节最新自动审核事实及其幂等状态。
 */

import { and, desc, eq } from "drizzle-orm";

import { eventStore, idempotencyKeys } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { IdempotencyRecord } from "../../domain/records.ts";
import type { AutoReviewProjectionRepository } from "../auto-review-projection-repository.ts";
import type { AutoReviewEventRecord } from "../eventstore-repository.ts";
import { toIdempotencyRecord } from "./mappers.ts";

export class PgAutoReviewProjectionRepository implements AutoReviewProjectionRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findLatestRequest(chapterId: string): Promise<AutoReviewEventRecord | null> {
    const rows = await this.tx
      .select()
      .from(eventStore)
      .where(
        and(
          eq(eventStore.streamId, `chapter:${chapterId.toLowerCase()}`),
          eq(eventStore.kind, "review.auto_requested")
        )
      )
      .orderBy(desc(eventStore.streamRevision))
      .limit(1);
    return rows[0] ?? null;
  }

  async findOperation(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly idempotencyKey: string;
  }): Promise<IdempotencyRecord | null> {
    const rows = await this.tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, input.tenantId),
          eq(idempotencyKeys.userId, input.userId),
          eq(idempotencyKeys.operationType, "chapter.review"),
          eq(idempotencyKeys.idempotencyKey, input.idempotencyKey)
        )
      )
      .limit(1);
    const row = rows[0];
    return row === undefined ? null : toIdempotencyRecord(row);
  }
}
