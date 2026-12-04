/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按微秒精度 keyset 扫描未结算的自动审核 durable request。
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { PageQuery } from "../../context.ts";
import { autoReviewScanWorkset, eventStore, projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { classifyAutoReviewFacts } from "../../domain/auto-review-settlement.ts";
import type { ReviewSettlementEvent } from "../../domain/auto-review-settlement.ts";
import type {
  AutoReviewScanPage,
  AutoReviewScanRepository,
  AutoReviewWorkItem,
  InvalidAutoReviewScanItem,
  SettledAutoReviewScanItem
} from "../auto-review-scan-repository.ts";
import { autoReviewEventFields as eventFields } from "./auto-review-event-fields.ts";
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
    // 先限制候选，再连接事件表。否则优化器可能先扫描全部历史事件，抵消工作集索引的作用。
    const candidates = this.tx
      .select({
        requestId: autoReviewScanWorkset.requestId,
        tenantId: autoReviewScanWorkset.tenantId,
        createdAt: autoReviewScanWorkset.createdAt,
        generation: autoReviewScanWorkset.generation,
        cursorTime:
          sql<string>`to_char(${autoReviewScanWorkset.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
            "cursor_time"
          )
      })
      .from(autoReviewScanWorkset)
      .where(
        and(
          requestId === undefined ? undefined : eq(autoReviewScanWorkset.requestId, requestId),
          cursor === undefined
            ? undefined
            : sql`(${autoReviewScanWorkset.createdAt}, ${autoReviewScanWorkset.requestId}) > (${cursor.created_at}::timestamptz, ${cursor.event_id}::uuid)`
        )
      )
      .orderBy(asc(autoReviewScanWorkset.createdAt), asc(autoReviewScanWorkset.requestId))
      .limit(input.limit + 1)
      .as("candidates");
    const rows = await this.tx
      .select({
        ...eventFields,
        generation: candidates.generation,
        ownerProjectId: projects.id,
        projectDeletedAt: projects.deletedAt,
        // JS Date 会截断 PG 微秒；游标必须使用数据库原始精度，否则相邻 request 会漏页。
        cursorTime: candidates.cursorTime
      })
      .from(candidates)
      .innerJoin(
        eventStore,
        and(eq(eventStore.eventId, candidates.requestId), eq(eventStore.tenantId, candidates.tenantId))
      )
      .leftJoin(
        projects,
        and(eq(projects.id, eventStore.projectId), eq(projects.tenantId, eventStore.tenantId))
      )
      .orderBy(asc(candidates.createdAt), asc(candidates.requestId));
    // 对原始行先分页：即使 lookahead 损坏，也不能阻断当前页或使 cursor 跳过它。
    const page = toPage(rows, input.limit, (row) =>
      encodeCursor({ v: 1, created_at: row.cursorTime, event_id: row.eventId })
    );
    const items: AutoReviewWorkItem[] = [];
    const invalid: InvalidAutoReviewScanItem[] = [];
    const settled: SettledAutoReviewScanItem[] = [];
    // 单页批量读取可能的结算，再复用 resolver 的完整事实校验；不能仅凭 kind/cause 排除损坏请求。
    const candidateIdentities = page.items.map((row) => sql`(${row.tenantId}::uuid, ${row.eventId}::uuid)`);
    const causeIdentities = page.items.flatMap((row) =>
      row.causeEventId === null ? [] : [sql`(${row.tenantId}::uuid, ${row.causeEventId}::uuid)`]
    );
    const causeLookup = this.tx
      .select(eventFields)
      .from(eventStore)
      .where(
        and(eq(eventStore.tenantId, sql`identities.tenant_id`), eq(eventStore.eventId, sql`identities.id`))
      )
      .limit(1)
      .as("cause");
    const causes =
      causeIdentities.length === 0
        ? []
        : await this.tx
            .select({
              eventId: causeLookup.eventId,
              tenantId: causeLookup.tenantId,
              projectId: causeLookup.projectId,
              streamId: causeLookup.streamId,
              streamRevision: causeLookup.streamRevision,
              kind: causeLookup.kind,
              kindVersion: causeLookup.kindVersion,
              actorType: causeLookup.actorType,
              actorId: causeLookup.actorId,
              entityRef: causeLookup.entityRef,
              payload: causeLookup.payload,
              causeEventId: causeLookup.causeEventId,
              gitRef: causeLookup.gitRef
            })
            .from(sql`(values ${sql.join(causeIdentities, sql`, `)}) as identities(tenant_id, id)`)
            .innerJoinLateral(causeLookup, sql`true`);
    const byCause = new Map(causes.map((cause) => [cause.eventId, cause]));
    const settlementLookup = this.tx
      .select(eventFields)
      .from(eventStore)
      .where(
        and(
          eq(eventStore.tenantId, sql`identities.tenant_id`),
          eq(eventStore.causeEventId, sql`identities.id`),
          inArray(eventStore.kind, ["review.report_created", "review.auto_failed"])
        )
      )
      .limit(2)
      .as("settlement");
    const settlements =
      candidateIdentities.length === 0
        ? []
        : await this.tx
            .select({
              eventId: settlementLookup.eventId,
              tenantId: settlementLookup.tenantId,
              projectId: settlementLookup.projectId,
              streamId: settlementLookup.streamId,
              streamRevision: settlementLookup.streamRevision,
              kind: settlementLookup.kind,
              kindVersion: settlementLookup.kindVersion,
              actorType: settlementLookup.actorType,
              actorId: settlementLookup.actorId,
              entityRef: settlementLookup.entityRef,
              payload: settlementLookup.payload,
              causeEventId: settlementLookup.causeEventId,
              gitRef: settlementLookup.gitRef
            })
            .from(sql`(values ${sql.join(candidateIdentities, sql`, `)}) as identities(tenant_id, id)`)
            .innerJoinLateral(settlementLookup, sql`true`);
    const byRequest = new Map<string, ReviewSettlementEvent[]>();
    for (const settlement of settlements) {
      if (settlement.causeEventId === null) continue;
      const key = `${settlement.tenantId}:${settlement.causeEventId}`;
      const group = byRequest.get(key) ?? [];
      group.push(settlement);
      byRequest.set(key, group);
    }
    for (const row of page.items) {
      const cause = row.causeEventId === null ? undefined : byCause.get(row.causeEventId);
      const facts = classifyAutoReviewFacts(
        row,
        cause,
        byRequest.get(`${row.tenantId}:${row.eventId}`) ?? [],
        row.ownerProjectId !== null
      );
      if (facts.kind === "invalid_request" || facts.kind === "invalid_settlement") {
        invalid.push({ requestId: row.eventId, tenantId: row.tenantId, reason: facts.kind });
        continue;
      }
      const { payload } = facts;
      if (facts.kind === "settled") {
        settled.push({
          requestId: row.eventId,
          tenantId: row.tenantId,
          userId: payload.requested_by_user_id,
          generation: row.generation
        });
        continue;
      }
      if (row.projectDeletedAt !== null) continue;
      items.push({
        requestId: row.eventId,
        tenantId: row.tenantId,
        projectId: row.projectId,
        chapterId: payload.chapter_id,
        userId: payload.requested_by_user_id,
        payload
      });
    }
    return { items, invalid, settled, nextCursor: page.nextCursor };
  }
}
