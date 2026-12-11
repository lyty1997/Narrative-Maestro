/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现EventStore的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * EventStoreRepository 的 PG 实现（§6.5 / eventstore-spec §9.1）。
 * append 在同事务内：advisory_xact_lock 串行化同 (tenant, stream) 的 revision 分配 → MAX+1 → INSERT。
 * tenant 隔离由 RLS（事务已设 app.tenant_id）兜底，查询不再显式带 tenant_id 条件。
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { createUuidV7 } from "@narrative-maestro/shared";

import { eventStore } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { EventStoreRecord } from "../../domain/records.ts";
import type {
  AutoReviewEventRecord,
  EventStoreAppendInput,
  EventStoreFilter,
  EventStoreRepository
} from "../eventstore-repository.ts";
import { requireRow, toEventStoreRecord } from "./mappers.ts";
import { reconcileAutoReviewWorkset } from "./auto-review-workset.ts";
import { eventRecordFields } from "./auto-review-event-fields.ts";

export class PgEventStoreRepository implements EventStoreRepository {
  constructor(private readonly tx: DbTransaction) {}

  async append(event: EventStoreAppendInput): Promise<EventStoreRecord> {
    const streamId = event.streamId ?? `${event.entityRef.kind}:${event.entityRef.id}`;
    // advisory_xact_lock：串行化同 (tenant, stream) 并发 append 的 revision 分配，事务结束自动释放。
    await this.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${event.tenantId}:${streamId}`}))`);
    // 下一个 revision = 该 stream 当前 MAX + 1（无则 1）。
    const maxRows = await this.tx
      .select({ maxRev: sql<number>`coalesce(max(${eventStore.streamRevision}), 0)` })
      .from(eventStore)
      .where(and(eq(eventStore.tenantId, event.tenantId), eq(eventStore.streamId, streamId)));
    const nextRevision = (maxRows[0]?.maxRev ?? 0) + 1;

    const rows = await this.tx
      .insert(eventStore)
      .values({
        eventId: createUuidV7(),
        tenantId: event.tenantId,
        projectId: event.projectId,
        streamId,
        streamRevision: nextRevision,
        kind: event.kind,
        kindVersion: event.kindVersion ?? 1,
        actorType: event.actorType,
        actorId: event.actorId ?? null,
        entityRef: event.entityRef,
        payload: event.payload,
        causeEventId: event.causeEventId ?? null,
        gitRef: event.gitRef ?? null,
        traceId: event.traceId ?? null
      })
      .returning(eventRecordFields);
    const record = toEventStoreRecord(requireRow(rows, "eventStore.append"));
    if (
      event.causeEventId !== undefined &&
      (event.kind === "review.report_created" || event.kind === "review.auto_failed")
    )
      await reconcileAutoReviewWorkset(this.tx, event.causeEventId);
    return record;
  }

  async list(filter: EventStoreFilter): Promise<readonly EventStoreRecord[]> {
    const conds: SQL[] = [];
    // 显式 streamId 保留物理流精确读取；章节实体读取须同时覆盖名称仅大小写不同的历史流。
    if (filter.streamId !== undefined) {
      conds.push(eq(eventStore.streamId, filter.streamId));
    } else if (filter.entityRef !== undefined) {
      const streamId = `${filter.entityRef.kind}:${filter.entityRef.id}`;
      conds.push(
        filter.entityRef.kind === "chapter"
          ? eq(eventStore.chapterStreamKey, streamId.toLowerCase())
          : eq(eventStore.streamId, streamId)
      );
    }
    if (typeof filter.kind === "string") {
      conds.push(eq(eventStore.kind, filter.kind));
    } else if (filter.kind !== undefined) {
      conds.push(inArray(eventStore.kind, [...filter.kind]));
    }
    if (filter.actorId !== undefined) conds.push(eq(eventStore.actorId, filter.actorId));
    if (filter.kindVersion !== undefined) conds.push(eq(eventStore.kindVersion, filter.kindVersion));
    if (filter.taskId !== undefined) conds.push(sql`${eventStore.payload}->>'task_id' = ${filter.taskId}`);
    if (filter.traceId !== undefined) conds.push(eq(eventStore.traceId, filter.traceId));

    const rows = await this.tx
      .select(eventRecordFields)
      .from(eventStore)
      .where(conds.length > 0 ? and(...conds) : undefined)
      // 定序键含 stream_revision：同事务连续 append 的多条同 stream 事件共享同一 created_at
      // （PG now() 取事务开始时刻），event_id（UUIDv7）低位随机无法定序，必须用单调分配的
      // stream_revision 才能让单 stream 回放因果序确定、可复现（见契约 §6.5）。
      .orderBy(desc(eventStore.createdAt), desc(eventStore.streamRevision), desc(eventStore.eventId))
      .limit(filter.limit);
    return rows.map(toEventStoreRecord);
  }

  async findAutoReviewEventById(eventId: string): Promise<AutoReviewEventRecord | null> {
    const rows = await this.tx
      .select(eventRecordFields)
      .from(eventStore)
      .where(eq(eventStore.eventId, eventId))
      .limit(1);
    return rows[0] ?? null;
  }

  async listAutoReviewSettlements(requestId: string): Promise<readonly AutoReviewEventRecord[]> {
    return this.tx
      .select(eventRecordFields)
      .from(eventStore)
      .where(
        and(
          eq(eventStore.causeEventId, requestId),
          inArray(eventStore.kind, ["review.report_created", "review.auto_failed"])
        )
      )
      .limit(2);
  }

  async reconcileAutoReviewSettlement(requestId: string, generation: string): Promise<boolean> {
    return reconcileAutoReviewWorkset(this.tx, requestId, generation);
  }
}
