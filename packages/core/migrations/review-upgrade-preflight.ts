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
  missingAllowed: boolean;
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

export function isReviewUpgrade(version: string): boolean {
  return [
    "0014_review_report_basis",
    "0017_review_upgrade_boundary",
    "0019_legacy_review_unresolved",
    "0020_review_request_streams"
  ].includes(version);
}

export async function checkReviewUpgrade(tx: postgres.TransactionSql, version?: string): Promise<void> {
  // SHARE 锁一直持有到迁移及账本一起提交，避免旧写入在预检通过后夹入。
  await tx`LOCK TABLE projects, chapters, rules, tenant_members, event_store, idempotency_keys IN SHARE MODE`;
  const markersExist = version === "0020_review_request_streams";
  if (markersExist) await tx`LOCK TABLE legacy_review_unresolved IN SHARE MODE`;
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
  // 流名是租户内的候选身份；损坏的流也可能在本项目的实体或载荷中指向章节。
  // 先归属请求，再在每条物理流内取最新版本；跨流的 revision 没有可比性。
  const reviewing = tx<ReviewingRow[]>`WITH events AS NOT MATERIALIZED (${events}), reviewing_chapters AS (
      SELECT c.id, c.tenant_id, c.project_id, c.revision, c.git_ref FROM chapters c JOIN projects p
        ON p.id=c.project_id AND p.tenant_id=c.tenant_id
      WHERE c.status='REVIEWING' AND c.deleted_at IS NULL AND p.deleted_at IS NULL
    ), latest_per_stream AS (
      SELECT DISTINCT ON (c.id, e.project_id, e.stream_id) c.id AS chapter_id, e.event_id
      FROM event_store e CROSS JOIN LATERAL (VALUES
        (lower(e.stream_id), NULL::uuid),
        ('chapter:' || lower(e.entity_ref->>'id'), e.project_id),
        ('chapter:' || lower(e.payload->>'chapter_id'), e.project_id)
      ) AS hint(stream, project_id)
      JOIN reviewing_chapters c ON c.tenant_id=e.tenant_id AND hint.stream='chapter:'||c.id::text
        AND (hint.project_id IS NULL OR hint.project_id=c.project_id)
      WHERE e.kind='review.auto_requested'
      ORDER BY c.id, e.project_id, e.stream_id, e.stream_revision DESC
    ), chapter_requests AS (
      SELECT DISTINCT ON (chapter_id) chapter_id, event_id, count(*) OVER (PARTITION BY chapter_id)>1 AS ambiguous
      FROM latest_per_stream
    )
    SELECT c.id, c.project_id, c.revision, c.git_ref, to_jsonb(r) AS request, cr.ambiguous, to_jsonb(o) AS origin,
      ${
        markersExist
          ? tx`EXISTS(SELECT FROM legacy_review_unresolved l WHERE l.tenant_id=c.tenant_id
        AND l.project_id=c.project_id AND l.chapter_id=c.id AND l.chapter_revision=c.revision
        AND l.git_ref IS NOT DISTINCT FROM c.git_ref)`
          : tx`true`
      } AS "missingAllowed",
      m.user_id IS NOT NULL AS member, to_jsonb(op) AS operation,
      COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT * FROM events s WHERE s."causeEventId"=r."eventId" AND s."tenantId"=c.tenant_id
        AND s.kind IN ('review.report_created','review.auto_failed') LIMIT 2) s), '[]'::jsonb) AS settlements
    FROM reviewing_chapters c LEFT JOIN chapter_requests cr ON cr.chapter_id=c.id
    LEFT JOIN events r ON r."eventId"=cr.event_id
    LEFT JOIN events o ON o."eventId"=r."causeEventId"
    LEFT JOIN tenant_members m ON m.tenant_id=c.tenant_id AND m.user_id::text=lower(r.payload->>'requested_by_user_id')
    LEFT JOIN LATERAL (
      SELECT i.status, i.request_hash AS "requestHash", i.operation_context AS "operationContext",
             i.response_status AS "responseStatus", i.response_body AS "responseBody", i.error_code AS "errorCode"
      FROM idempotency_keys i WHERE i.tenant_id=c.tenant_id AND i.user_id=m.user_id
        AND i.operation_type='chapter.review' AND i.idempotency_key='chapter.review:'||r."eventId"::text
    ) op ON true
    ORDER BY c.id`;
  for await (const rows of reviewing.cursor(8)) {
    // 旧版在审章节可能从未创建自动请求；0019 将在重新持锁预检后记录未解决状态。
    // 只允许请求完全缺失，已有请求的损坏仍须阻断升级。
    for (const row of rows)
      if (
        !Number.isInteger(row.revision) ||
        row.revision < 1 ||
        row.ambiguous === true ||
        (row.request === null ? !row.missingAllowed : !validRequest(row))
      )
        invalid("chapter", row.id);
  }
  if (counts.rule || counts.chapter)
    throw new Error(
      `审核升级预检失败，需显式修复 ${counts.rule} 条 Rule、${counts.chapter} 个章节（最多列出 20 条）：${examples.join(", ")}`
    );
  // 0020 还核对已有标记。旧版本的预检凭据不能用于本次迁移。
  await tx`SELECT set_config('nm.review_upgrade_checked',${markersExist ? version : "1"},true)`;
}
