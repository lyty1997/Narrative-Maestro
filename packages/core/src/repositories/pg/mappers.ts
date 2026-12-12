/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 PostgreSQL 查询行映射为强类型领域记录。
 */

/**
 * 行 → domain record 映射。多数表 Drizzle `$inferSelect` 与 domain record 结构相容，Repository 直接返回行；
 * 仅以下「DB 列宽于 domain」需窄化：
 *   - event_store.actor_type（可空 text） / entity_ref（可空 jsonb）→ domain 要求非空 ActorType / EntityRef
 *   - idempotency_keys.operation_type（text）→ domain OperationType（联合）
 *   - llm_usage_events.task_kind（text）→ domain TaskKind（联合 + 模板字面量）
 *   - review_reports.issues / cross_chapter_signals（jsonb unknown）→ 严格 internal Reviewer schema
 *   - outlines.metadata（jsonb unknown）→ domain JSON object
 * 窄化用 zod parse / 类型守卫，不用 `as`。
 */
import { z } from "zod";

import { OperationTypeSchema, TaskKindSchema } from "@narrative-maestro/shared";

import type {
  eventStore,
  idempotencyKeys,
  llmUsageEvents,
  outlines,
  reviewReports
} from "../../db/schema.ts";
import { ReviewReportRecordSchema } from "../../domain/review-report.ts";
import type { ReviewReportRecord } from "../../domain/review-report.ts";
import type {
  ActorType,
  EventStoreRecord,
  IdempotencyRecord,
  LlmUsageEventRecord,
  OutlineRecord
} from "../../domain/records.ts";

// insert/update ... returning() 后取唯一行；拿不到说明写入异常。
export function requireRow<T>(rows: readonly T[], what: string): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`${what}：数据库未返回行`);
  }
  return row;
}

// ActorType 值集合（as const satisfies 防漏写/typo 漂移）。
const ACTOR_TYPE_VALUES = [
  "system",
  "user",
  "director",
  "writer",
  "reviewer",
  "graphbuilder",
  "stylist"
] as const satisfies readonly ActorType[];
const ACTOR_TYPES = new Set<string>(ACTOR_TYPE_VALUES);
function isActorType(value: string): value is ActorType {
  return ACTOR_TYPES.has(value);
}

// entity_ref 是 jsonb（DB 列宽于 domain）：只判空不够，须校验 { kind, id } 形状——
// 防非 repo 路径 / backfill 写入畸形 jsonb 后被当成合法 EntityRef（消费方读 entityRef.id 运行时 undefined）。
const EntityRefSchema = z.object({ kind: z.string().min(1), id: z.string().min(1) });

export function toEventStoreRecord(
  row: Pick<typeof eventStore.$inferSelect, keyof EventStoreRecord>
): EventStoreRecord {
  if (row.actorType === null || !isActorType(row.actorType)) {
    throw new Error(`event_store.actor_type 非法或为空：${String(row.actorType)}`);
  }
  // safeParse 返回判别联合 { success: true, data } | { success: false, error }；类型交给 zod 推断
  // （zod v4 移除了 v3 的具名类型 SafeParseReturnType，显式标注反而绑死内部类型名、不可移植）。
  const entityRef = EntityRefSchema.safeParse(row.entityRef);
  if (!entityRef.success) {
    throw new Error(`event_store.entity_ref 形状非法或为空：${JSON.stringify(row.entityRef)}`);
  }
  return { ...row, actorType: row.actorType, entityRef: entityRef.data };
}

export function toIdempotencyRecord(row: typeof idempotencyKeys.$inferSelect): IdempotencyRecord {
  return { ...row, operationType: OperationTypeSchema.parse(row.operationType) };
}

export function toLlmUsageEventRecord(row: typeof llmUsageEvents.$inferSelect): LlmUsageEventRecord {
  return { ...row, taskKind: TaskKindSchema.parse(row.taskKind) };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Reflect.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** 保留数据库 JSON 对象的全部键；不要用会重建对象并丢弃特殊键的解析器。 */
export function toOutlineRecord(row: typeof outlines.$inferSelect): OutlineRecord {
  if (!isPlainJsonObject(row.metadata)) throw new Error("outlines.metadata 必须为 JSON 对象");
  return { ...row, metadata: row.metadata };
}

/** 读取端与写入端共用同一严格 schema；畸形历史 JSON 响亮失败，不向上层伪装有效报告。 */
export function toReviewReportRecord(row: typeof reviewReports.$inferSelect): ReviewReportRecord {
  return ReviewReportRecordSchema.parse(row);
}
