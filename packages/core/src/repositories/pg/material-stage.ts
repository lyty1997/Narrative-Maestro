/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按作者时区在原写事务内固定阶段稿，在下次变化前始终保留已同步收尾。
 */

import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  notInArray,
  or,
  sql,
  type SQL,
  type SQLWrapper
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { TenantContext } from "../../context.ts";
import {
  materialStages as stages,
  materialHistory as history,
  materialSnapshots as snapshots,
  users
} from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { material, reclaimOne, pruneHistory } from "./material-retention.ts";
import type { MaterialCopy, MaterialTarget } from "../material-history.ts";

const interval = 15 * 60 * 1000;
type Mark = typeof stages.$inferSelect;

// 在 [上个收尾,本次保存) 内有取样时点才固定上一个收尾。恰好落在边界的写入属于新稿。
// 开写前的原件已有独立记录，首个边界从开写后 15 分钟算起。
function sampled(start: Date, previous: Date, next: Date): boolean {
  const tick = Math.max(1, Math.ceil((previous.getTime() - start.getTime()) / interval));
  return start.getTime() + tick * interval < next.getTime();
}

interface Version {
  original: SQLWrapper;
  sourceRanges: SQLWrapper;
}
// 采样和阶段清单采用同一语义。只忽略编辑版本计数和会话，原始依据、结构和来源都参与比较。
function unchanged(a: Version, b: Version) {
  return sql<boolean>`(${a.original} - 'revision' - 'draftSessionId',${a.sourceRanges}) IS NOT DISTINCT FROM
 (${b.original} - 'revision' - 'draftSessionId',${b.sourceRanges})`;
}

// 在翻页前只比较紧接着的一个阶段点，不能让后面折返的同文掩盖中间的修改。
// 收尾仍按原 ID 独立留存和到期，手留、操作前和关联记录也各自保留。
export function listedStage(tx: DbTransaction, target: MaterialTarget) {
  const current = alias(snapshots, "earlier");
  const next = tx
    .select({
      same: sql<boolean>`${stages.snapshotId}=${history.snapshotId} or ${unchanged(current, snapshots)}`
    })
    .from(stages)
    .innerJoin(snapshots, eq(snapshots.id, stages.snapshotId))
    .innerJoin(current, eq(current.id, history.snapshotId))
    .where(
      and(
        material(stages, target),
        gte(stages.createdAt, history.createdAt),
        sql`(${stages.createdAt},${snapshots.revision},${stages.id}) >
      (${history.createdAt},${history.revision},${history.id})`
      )
    )
    .orderBy(asc(stages.createdAt), asc(snapshots.revision), asc(stages.id))
    .limit(1);
  return or(
    notInArray(history.operation, ["day_start", "checkpoint", "day_end"]),
    sql`(${next}) is not true`
  );
}

async function changedSinceFixed(tx: DbTransaction, sameDay: SQL | undefined, previous: Mark) {
  const candidate = alias(snapshots, "candidate");
  const [row] = await tx
    .select({
      same: unchanged(candidate, snapshots)
    })
    .from(stages)
    .innerJoin(snapshots, eq(snapshots.id, stages.snapshotId))
    .innerJoin(candidate, eq(candidate.id, previous.snapshotId))
    .where(and(sameDay, inArray(stages.operation, ["day_start", "checkpoint"])))
    .orderBy(desc(stages.createdAt), desc(sql`${stages.operation}='checkpoint'`))
    .limit(1);
  if (!row) throw new Error("无法核对上次阶段稿");
  return !row.same;
}

async function removeTransient(tx: DbTransaction, previous: Mark) {
  const [removed] = await tx
    .delete(stages)
    .where(and(eq(stages.id, previous.id), eq(stages.operation, "day_end")))
    .returning({ id: stages.id });
  if (!removed) throw new Error("阶段稿收尾已变化");
  await reclaimOne(tx, previous, previous.snapshotId);
}

async function freeze(tx: DbTransaction, previous: Mark, operation: "day_start" | "checkpoint") {
  const [row] = await tx
    .update(stages)
    .set({ operation })
    .where(and(eq(stages.id, previous.id), eq(stages.operation, "day_end")))
    .returning({ id: stages.id });
  if (!row) throw new Error("未能固定原收尾");
}

// 调用方已经写入并锁定目标行。原写入与起点、收尾、阶段稿在同一事务中提交。
export async function recordStage(
  tx: DbTransaction,
  ctx: TenantContext,
  before: MaterialCopy | null,
  after: MaterialCopy,
  createdAt: Date,
  snapshot: (copy: MaterialCopy) => Promise<string>
) {
  const { tenantId, userId } = ctx;
  const { kind, id: materialId, projectId } = after.original;
  const [day] = await tx
    .select({
      editDay: sql<string>`(${createdAt.toISOString()}::timestamptz at time zone ${users.timezone})::date::text`
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!day) throw new Error("无法确定编辑日");
  const scope = { tenantId, userId, projectId, kind, materialId, editDay: day.editDay };
  const sameDay = and(
    eq(stages.tenantId, tenantId),
    eq(stages.userId, userId),
    eq(stages.projectId, projectId),
    eq(stages.kind, kind),
    eq(stages.materialId, materialId),
    eq(stages.editDay, scope.editDay)
  );
  const marks = await tx
    .select()
    .from(stages)
    .where(and(sameDay, inArray(stages.operation, ["day_start", "day_end"])));
  const start = marks.find((row) => row.operation === "day_start");
  const previous = marks.find((row) => row.operation === "day_end");

  if (previous) {
    if (!start) await freeze(tx, previous, "day_start");
    else if (
      sampled(start.createdAt, previous.createdAt, createdAt) &&
      (await changedSinceFixed(tx, sameDay, previous))
    )
      await freeze(tx, previous, "checkpoint");
    else await removeTransient(tx, previous);
  } else if (before && !start) {
    await tx.insert(stages).values({
      ...scope,
      createdAt,
      id: createUuidV7(),
      operation: "day_start",
      snapshotId: await snapshot(before)
    });
  }
  await tx.insert(stages).values({
    ...scope,
    id: createUuidV7(),
    createdAt,
    operation: "day_end",
    snapshotId: await snapshot(after)
  });
  await pruneHistory(tx, scope, createdAt, !previous);
}
