/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按作者时区在原写事务内固定阶段稿，在下次变化前始终保留已同步收尾。
 */

import { and, desc, eq, inArray, sql, notExists, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { TenantContext } from "../../context.ts";
import {
  materialStages as stages,
  materialSnapshots as snapshots,
  materialPoints as points,
  users
} from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { MaterialCopy } from "../material-history.ts";

const interval = 15 * 60 * 1000;
type Mark = typeof stages.$inferSelect;

// 在 [上个收尾,本次保存) 内有取样时点才固定上一个收尾。恰好落在边界的写入属于新稿。
// 开写前的原件已有独立记录，首个边界从开写后 15 分钟算起。
function sampled(start: Date, previous: Date, next: Date): boolean {
  const tick = Math.max(1, Math.ceil((previous.getTime() - start.getTime()) / interval));
  return start.getTime() + tick * interval < next.getTime();
}

// 期间来回编辑，采样时仅版本计数或编辑会话变化不重复留稿。原始依据、结构和来源都参与比较。
async function changedSinceFixed(tx: DbTransaction, sameDay: SQL | undefined, previous: Mark) {
  const candidate = alias(snapshots, "candidate");
  const [row] = await tx
    .select({
      changed: sql<boolean>`(${candidate.original} - 'revision' - 'draftSessionId',${candidate.sourceRanges})
    IS DISTINCT FROM (${snapshots.original} - 'revision' - 'draftSessionId',${snapshots.sourceRanges})`
    })
    .from(stages)
    .innerJoin(snapshots, eq(snapshots.id, stages.snapshotId))
    .innerJoin(candidate, eq(candidate.id, previous.snapshotId))
    .where(and(sameDay, inArray(stages.operation, ["day_start", "checkpoint"])))
    .orderBy(desc(stages.createdAt), desc(sql`${stages.operation}='checkpoint'`))
    .limit(1);
  if (!row) throw new Error("无法核对上次阶段稿");
  return row.changed;
}

async function removeTransient(tx: DbTransaction, previous: Mark) {
  const [removed] = await tx
    .delete(stages)
    .where(and(eq(stages.id, previous.id), eq(stages.operation, "day_end")))
    .returning({ id: stages.id });
  if (!removed) throw new Error("阶段稿收尾已变化");
  await tx.delete(snapshots).where(
    and(
      eq(snapshots.id, previous.snapshotId),
      notExists(
        tx
          .select({ id: points.id })
          .from(points)
          .where(
            and(
              eq(points.tenantId, previous.tenantId),
              eq(points.userId, previous.userId),
              eq(points.projectId, previous.projectId),
              eq(points.snapshotId, previous.snapshotId)
            )
          )
      ),
      notExists(tx.select({ id: stages.id }).from(stages).where(eq(stages.snapshotId, previous.snapshotId)))
    )
  );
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
}
