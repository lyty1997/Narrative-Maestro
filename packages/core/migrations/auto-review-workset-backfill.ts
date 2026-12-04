/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用运行时校验分批构建自动审核扫描工作集。
 */
import type postgres from "postgres";
import { classifyAutoReviewFacts } from "../src/domain/auto-review-settlement.ts";
import type { ReviewSettlementEvent } from "../src/domain/auto-review-settlement.ts";

interface BackfillRow {
  request: ReviewSettlementEvent;
  cause: ReviewSettlementEvent | null;
  settlements: ReviewSettlementEvent[];
  project_exists: boolean;
}

export async function backfillAutoReviewWorkset(tx: postgres.TransactionSql): Promise<void> {
  const events = tx`SELECT event_id AS "eventId", tenant_id AS "tenantId", project_id AS "projectId",
    stream_id AS "streamId", stream_revision AS "streamRevision", kind, kind_version AS "kindVersion",
    actor_type AS "actorType", actor_id AS "actorId", entity_ref AS "entityRef", payload,
    cause_event_id AS "causeEventId", git_ref AS "gitRef" FROM event_store`;
  let after: string | null = null;
  for (;;) {
    const rows: BackfillRow[] = await tx<BackfillRow[]>`WITH events AS NOT MATERIALIZED (${events})
      SELECT to_jsonb(request) AS request, to_jsonb(cause) AS cause,
        project.id IS NOT NULL AS project_exists,
        COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM (
          SELECT * FROM events s WHERE s."tenantId"=request."tenantId"
            AND s."causeEventId"=request."eventId"
            AND s.kind IN ('review.report_created', 'review.auto_failed') LIMIT 2
        ) s), '[]'::jsonb) AS settlements
      FROM events request
      LEFT JOIN events cause ON cause."eventId"=request."causeEventId"
        AND cause."tenantId"=request."tenantId"
      LEFT JOIN projects project ON project.id=request."projectId" AND project.tenant_id=request."tenantId"
      WHERE request.kind='review.auto_requested' AND (${after}::uuid IS NULL OR request."eventId">${after}::uuid)
      ORDER BY request."eventId" LIMIT 64`;
    if (rows.length === 0) return;
    const keep = rows
      .filter(
        (row) =>
          classifyAutoReviewFacts(row.request, row.cause, row.settlements, row.project_exists).kind !==
          "settled"
      )
      .map((row) => row.request.eventId);
    if (keep.length > 0)
      await tx`INSERT INTO auto_review_scan_workset(request_id, tenant_id, created_at)
        SELECT event_id, tenant_id, created_at FROM event_store WHERE event_id = ANY(${tx.array(keep)}::uuid[])`;
    after = rows[rows.length - 1]?.request.eventId ?? null;
  }
}
