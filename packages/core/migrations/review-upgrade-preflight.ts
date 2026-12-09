/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用 v1 运行时合同分批核验旧 Rule 与最新在审事实，错误只报告记录身份。
 */
import type postgres from "postgres";
import { HookDesignSnapshotSchema } from "@narrative-maestro/shared";
import {
  parseAutoReviewRequestEvent,
  sameReviewId,
  validAutoReviewCause,
  classifyReviewSettlement
} from "../src/domain/auto-review-settlement.ts";
import type { ReviewSettlementEvent } from "../src/domain/auto-review-settlement.ts";
import { autoReviewRequestHash } from "../src/services/auto-review-request.ts";
import {
  projectReviewingSummary,
  type ReviewProjectionOperation
} from "../src/services/auto-review-projection.ts";

interface ReviewingRow {
  id: string;
  project_id: string;
  revision: number;
  git_ref: string | null;
  request: ReviewSettlementEvent | null;
  ambiguous: boolean | null;
  origin: ReviewSettlementEvent | null;
  member: boolean;
  operation: ReviewProjectionOperation | null;
  settlements: ReviewSettlementEvent[];
}

function validRequest(row: ReviewingRow): boolean {
  const { request, origin } = row;
  if (!request || !origin || !row.member || request.projectId !== row.project_id) return false;
  const payload = parseAutoReviewRequestEvent(request);
  if (
    !payload ||
    !sameReviewId(payload.chapter_id, row.id) ||
    payload.chapter_revision !== row.revision ||
    payload.git_ref !== row.git_ref ||
    !validAutoReviewCause(request, origin, payload)
  )
    return false;
  const settlement = classifyReviewSettlement(request, payload, row.settlements);
  if (settlement.kind === "invalid") return false;
  return (
    projectReviewingSummary(
      {
        requestId: request.eventId,
        requestHash: autoReviewRequestHash(request.eventId, payload),
        payload,
        settlement: settlement.kind === "none" ? null : settlement
      },
      row.operation
    ) !== null
  );
}

export async function checkReviewUpgrade(tx: postgres.TransactionSql): Promise<void> {
  // SHARE 锁一直持有到迁移及账本一起提交，避免旧写入在预检通过后夹入。
  await tx`LOCK TABLE projects, chapters, rules, tenant_members, event_store, idempotency_keys IN SHARE MODE`;
  const examples: string[] = [];
  const counts = { rule: 0, chapter: 0 };
  function invalid(kind: keyof typeof counts, id: string): void {
    counts[kind] += 1;
    if (examples.length < 20) examples.push(`${kind}=${id}`);
  }
  for await (const rows of tx<
    { id: string; hook_design: unknown }[]
  >`SELECT id, hook_design FROM rules ORDER BY id`.cursor(32)) {
    for (const rule of rows)
      if (!HookDesignSnapshotSchema.safeParse(rule.hook_design).success) invalid("rule", rule.id);
  }
  const events = tx`SELECT event_id AS "eventId", tenant_id AS "tenantId", project_id AS "projectId",
    stream_id AS "streamId", stream_revision AS "streamRevision", kind, kind_version AS "kindVersion",
    actor_type AS "actorType", actor_id AS "actorId", entity_ref AS "entityRef", payload,
    cause_event_id AS "causeEventId", git_ref AS "gitRef" FROM event_store`;
  const reviewing = tx<ReviewingRow[]>`WITH events AS NOT MATERIALIZED (${events})
    SELECT c.id, c.project_id, c.revision, c.git_ref, to_jsonb(r) AS request, r.ambiguous, to_jsonb(o) AS origin,
      m.user_id IS NOT NULL AS member, to_jsonb(op) AS operation,
      COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT * FROM events s WHERE s."causeEventId"=r."eventId" AND s."tenantId"=c.tenant_id
        AND s.kind IN ('review.report_created','review.auto_failed') LIMIT 2) s), '[]'::jsonb) AS settlements
    FROM chapters c JOIN projects p ON p.id=c.project_id AND p.tenant_id=c.tenant_id AND p.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT e.*, EXISTS (
        SELECT FROM events other WHERE other."tenantId"=c.tenant_id
          AND lower(other."streamId")='chapter:'||c.id::text AND other.kind='review.auto_requested'
          AND (other."streamId"<>e."streamId" OR other."projectId"<>e."projectId")
      ) AS ambiguous
      FROM events e WHERE e."tenantId"=c.tenant_id AND lower(e."streamId")='chapter:'||c.id::text
        AND e.kind='review.auto_requested' ORDER BY e."streamRevision" DESC LIMIT 1
    ) r ON true
    LEFT JOIN events o ON o."eventId"=r."causeEventId"
    LEFT JOIN tenant_members m ON m.tenant_id=c.tenant_id AND m.user_id::text=lower(r.payload->>'requested_by_user_id')
    LEFT JOIN LATERAL (
      SELECT i.status, i.request_hash AS "requestHash", i.operation_context AS "operationContext",
             i.response_status AS "responseStatus", i.response_body AS "responseBody", i.error_code AS "errorCode"
      FROM idempotency_keys i WHERE i.tenant_id=c.tenant_id AND i.user_id=m.user_id
        AND i.operation_type='chapter.review' AND i.idempotency_key='chapter.review:'||r."eventId"::text
    ) op ON true
    WHERE c.status='REVIEWING' AND c.deleted_at IS NULL ORDER BY c.id`;
  for await (const rows of reviewing.cursor(8)) {
    // 旧版在审章节可能从未创建自动请求；0019 将在重新持锁预检后记录未解决状态。
    // 只允许请求完全缺失，已有请求的损坏仍须阻断升级。
    for (const row of rows)
      if (
        !Number.isInteger(row.revision) ||
        row.revision < 1 ||
        row.ambiguous === true ||
        (row.request !== null && !validRequest(row))
      )
        invalid("chapter", row.id);
  }
  if (counts.rule || counts.chapter)
    throw new Error(
      `审核升级预检失败，需显式修复 ${counts.rule} 条 Rule、${counts.chapter} 个章节（最多列出 20 条）：${examples.join(", ")}`
    );
  await tx`SELECT set_config('nm.review_upgrade_checked','1',true)`;
}
