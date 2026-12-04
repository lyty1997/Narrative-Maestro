/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按微秒精度 keyset 扫描未结算的自动审核 durable request。
 */

import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { PageQuery } from "../../context.ts";
import { eventStore } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { ReviewAutoRequestedV1Schema } from "../../domain/auto-review-events.ts";
import { classifyReviewSettlement } from "../../domain/auto-review-settlement.ts";
import type { ReviewSettlementEvent } from "../../domain/auto-review-settlement.ts";
import type {
  AutoReviewScanPage,
  AutoReviewScanRepository,
  AutoReviewWorkItem,
  InvalidAutoReviewScanItem
} from "../auto-review-scan-repository.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";

const ScanCursorSchema = z
  .object({ v: z.literal(1), created_at: PostgresTimestamptzCursorSchema, event_id: z.guid() })
  .strict();

export class PgAutoReviewScanRepository implements AutoReviewScanRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listUnsettledAutoReviewRequests(input: Readonly<PageQuery>): Promise<AutoReviewScanPage> {
    return this.scan(input);
  }

  async findUnsettledAutoReviewRequest(requestId: string) {
    if (!z.guid().safeParse(requestId).success) return null;
    const page = await this.scan({ limit: 1 }, requestId);
    const item = page.items[0];
    if (item !== undefined) return { kind: "item" as const, item };
    const invalid = page.invalid[0];
    return invalid === undefined ? null : { kind: "invalid" as const, item: invalid };
  }

  private async scan(input: Readonly<PageQuery>, requestId?: string): Promise<AutoReviewScanPage> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw new RangeError("自动审核扫描 limit 必须为 1..100 的整数");
    const cursor =
      input.cursor === undefined ? undefined : decodeAndParseCursor(input.cursor, ScanCursorSchema);
    const rows = await this.tx
      .select({
        requestId: eventStore.eventId,
        tenantId: eventStore.tenantId,
        projectId: eventStore.projectId,
        kindVersion: eventStore.kindVersion,
        actorType: eventStore.actorType,
        actorId: eventStore.actorId,
        streamId: eventStore.streamId,
        streamRevision: eventStore.streamRevision,
        entityRef: eventStore.entityRef,
        gitRef: eventStore.gitRef,
        causeEventId: eventStore.causeEventId,
        payload: eventStore.payload,
        // JS Date 会截断 PG 微秒；游标必须使用数据库原始精度，否则相邻 request 会漏页。
        cursorTime: sql<string>`to_char(${eventStore.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
      })
      .from(eventStore)
      .where(
        and(
          eq(eventStore.kind, "review.auto_requested"),
          requestId === undefined ? undefined : eq(eventStore.eventId, requestId),
          cursor === undefined
            ? undefined
            : sql`(${eventStore.createdAt}, ${eventStore.eventId}) > (${cursor.created_at}::timestamptz, ${cursor.event_id}::uuid)`
        )
      )
      .orderBy(asc(eventStore.createdAt), asc(eventStore.eventId))
      .limit(input.limit + 1);
    // 对原始行先分页：即使 lookahead 损坏，也不能阻断当前页或使 cursor 跳过它。
    const page = toPage(rows, input.limit, (row) =>
      encodeCursor({ v: 1, created_at: row.cursorTime, event_id: row.requestId })
    );
    const items: AutoReviewWorkItem[] = [];
    const invalid: InvalidAutoReviewScanItem[] = [];
    // 单页批量读取可能的结算，再复用 resolver 的完整事实校验；不能仅凭 kind/cause 排除损坏请求。
    const candidateIdentities = page.items.map((row) =>
      and(eq(eventStore.tenantId, row.tenantId), eq(eventStore.causeEventId, row.requestId))
    );
    const settlements =
      candidateIdentities.length === 0
        ? []
        : await this.tx
            .select({
              eventId: eventStore.eventId,
              tenantId: eventStore.tenantId,
              projectId: eventStore.projectId,
              streamId: eventStore.streamId,
              streamRevision: eventStore.streamRevision,
              kind: eventStore.kind,
              kindVersion: eventStore.kindVersion,
              actorType: eventStore.actorType,
              actorId: eventStore.actorId,
              entityRef: eventStore.entityRef,
              payload: eventStore.payload,
              causeEventId: eventStore.causeEventId,
              gitRef: eventStore.gitRef
            })
            .from(eventStore)
            .where(
              and(
                or(...candidateIdentities),
                inArray(eventStore.kind, ["review.report_created", "review.auto_failed"])
              )
            );
    const byRequest = new Map<string, ReviewSettlementEvent[]>();
    for (const settlement of settlements) {
      if (settlement.causeEventId === null) continue;
      const key = `${settlement.tenantId}:${settlement.causeEventId}`;
      const group = byRequest.get(key) ?? [];
      group.push(settlement);
      byRequest.set(key, group);
    }
    for (const row of page.items) {
      const payload = ReviewAutoRequestedV1Schema.safeParse(row.payload);
      const entity = z
        .object({ kind: z.literal("chapter"), id: z.guid() })
        .strict()
        .safeParse(row.entityRef);
      if (
        !payload.success ||
        !entity.success ||
        row.kindVersion !== 1 ||
        row.actorType !== "system" ||
        row.actorId !== null ||
        row.causeEventId === null ||
        row.gitRef !== payload.data.git_ref ||
        row.streamId.toLowerCase() !== `chapter:${payload.data.chapter_id.toLowerCase()}` ||
        entity.data.id.toLowerCase() !== payload.data.chapter_id.toLowerCase()
      ) {
        invalid.push({ requestId: row.requestId, tenantId: row.tenantId, reason: "invalid_request" });
        continue;
      }
      const request: ReviewSettlementEvent = {
        ...row,
        eventId: row.requestId,
        kind: "review.auto_requested"
      };
      const settlement = classifyReviewSettlement(
        request,
        payload.data,
        byRequest.get(`${row.tenantId}:${row.requestId}`) ?? []
      );
      if (settlement.kind === "invalid") {
        invalid.push({ requestId: row.requestId, tenantId: row.tenantId, reason: "invalid_settlement" });
        continue;
      }
      if (settlement.kind !== "none") continue;
      items.push({
        requestId: row.requestId,
        tenantId: row.tenantId,
        projectId: row.projectId,
        chapterId: payload.data.chapter_id,
        userId: payload.data.requested_by_user_id,
        payload: payload.data
      });
    }
    return { items, invalid, nextCursor: page.nextCursor };
  }
}
