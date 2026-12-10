/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户 RLS 内读取章节最新自动审核事实及其幂等状态。
 */

import { and, desc, eq, isNull, notExists, or, sql } from "drizzle-orm";

import { chapters, eventStore, idempotencyKeys, legacyReviewUnresolved, projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterRecord, IdempotencyRecord } from "../../domain/records.ts";
import type { AutoReviewProjectionRepository } from "../auto-review-projection-repository.ts";
import type { AutoReviewEventRecord } from "../eventstore-repository.ts";
import { toIdempotencyRecord } from "./mappers.ts";
import { eventRecordFields } from "./auto-review-event-fields.ts";

function chapterRequests(tenantId: string, projectId: string, chapterId: string) {
  const id = chapterId.toLowerCase();
  return and(
    eq(eventStore.tenantId, tenantId),
    sql`${eventStore.kind} = 'review.auto_requested'`,
    or(
      eq(eventStore.reviewStreamKey, `chapter:${id}`),
      and(
        eq(eventStore.projectId, projectId),
        or(eq(eventStore.reviewEntityKey, id), eq(eventStore.reviewPayloadKey, id))
      )
    )
  );
}

export class PgAutoReviewProjectionRepository implements AutoReviewProjectionRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findLatestRequest(
    chapter: Pick<ChapterRecord, "tenantId" | "projectId" | "id">
  ): Promise<AutoReviewEventRecord | "ambiguous" | null> {
    // 不同物理流的 revision 不可比较；每条流先取最新请求，多个流必须 fail closed。
    const rows = await this.tx
      .selectDistinctOn([eventStore.projectId, eventStore.streamId], eventRecordFields)
      .from(eventStore)
      .where(chapterRequests(chapter.tenantId, chapter.projectId, chapter.id))
      .orderBy(eventStore.projectId, eventStore.streamId, desc(eventStore.streamRevision))
      .limit(2);
    if (rows.length > 1) return "ambiguous";
    return rows[0] ?? null;
  }

  async isLegacyUnresolved(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly chapterId: string;
    readonly chapterRevision: number;
    readonly gitRef: string | null;
  }): Promise<boolean> {
    // 同一 SQL 快照复核章节、标记与请求缺失，避免 READ COMMITTED 下分次查询掩盖新请求。
    const requests = this.tx
      .select({ eventId: eventStore.eventId })
      .from(eventStore)
      .where(chapterRequests(input.tenantId, input.projectId, input.chapterId));
    const rows = await this.tx
      .select({ chapterId: legacyReviewUnresolved.chapterId })
      .from(legacyReviewUnresolved)
      .innerJoin(
        chapters,
        and(
          eq(chapters.id, legacyReviewUnresolved.chapterId),
          eq(chapters.tenantId, legacyReviewUnresolved.tenantId),
          eq(chapters.projectId, legacyReviewUnresolved.projectId)
        )
      )
      .innerJoin(projects, and(eq(projects.id, chapters.projectId), eq(projects.tenantId, chapters.tenantId)))
      .where(
        and(
          eq(legacyReviewUnresolved.tenantId, input.tenantId),
          eq(legacyReviewUnresolved.projectId, input.projectId),
          eq(legacyReviewUnresolved.chapterId, input.chapterId),
          eq(legacyReviewUnresolved.chapterRevision, input.chapterRevision),
          sql`${legacyReviewUnresolved.gitRef} IS NOT DISTINCT FROM ${input.gitRef}`,
          eq(chapters.revision, legacyReviewUnresolved.chapterRevision),
          sql`${chapters.gitRef} IS NOT DISTINCT FROM ${legacyReviewUnresolved.gitRef}`,
          eq(chapters.status, "REVIEWING"),
          isNull(chapters.deletedAt),
          isNull(projects.deletedAt),
          notExists(requests)
        )
      )
      .limit(1);
    return rows.length === 1;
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
