/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按材料分批回收过期阶段点，锁定原件后以新语句复查全部有效引用。
 */

import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
  sql
} from "drizzle-orm";
import {
  chapters,
  outlines,
  rules,
  materialSnapshots as snapshots,
  materialStages as stages,
  materialPoints as points,
  materialReferences as refs,
  materialHistory as history
} from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { MaterialReference, MaterialTarget, PrunedHistory } from "../material-history.ts";

const tenantId = sql`current_setting('app.tenant_id',true)::uuid`;
const userId = sql`current_setting('app.user_id',true)::uuid`;
const cutoff = (now: Date) => new Date(now.getTime() - 30 * 86400000);
export function material(
  t: typeof history | typeof snapshots | typeof stages | typeof refs,
  scope: MaterialTarget
) {
  return and(
    eq(t.tenantId, tenantId),
    eq(t.userId, userId),
    eq(t.projectId, scope.projectId),
    eq(t.kind, scope.kind),
    eq(t.materialId, scope.materialId)
  );
}
export function visibleHistory(scope: MaterialTarget, now: Date) {
  return and(
    material(history, scope),
    or(
      notInArray(history.operation, ["day_start", "day_end", "checkpoint"]),
      gte(history.createdAt, cutoff(now))
    )
  );
}
function sameReference(r: MaterialReference) {
  return and(
    material(refs, r),
    eq(refs.purpose, r.purpose),
    eq(refs.referenceId, r.referenceId),
    eq(refs.snapshotId, r.snapshotId)
  );
}
export async function readReference(tx: DbTransaction, r: MaterialReference) {
  const [row] = await tx
    .select({ original: snapshots.original, sourceRanges: snapshots.sourceRanges })
    .from(refs)
    .innerJoin(snapshots, eq(snapshots.id, refs.snapshotId))
    .where(and(sameReference(r), material(snapshots, r)));
  return row ?? null;
}
export async function protectSnapshot(tx: DbTransaction, r: MaterialReference) {
  const [source] = await tx
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(and(material(snapshots, r), eq(snapshots.id, r.snapshotId)))
    .for("key share");
  if (!source) return false;
  const { projectId, kind, materialId, snapshotId, purpose, referenceId } = r;
  const [added] = await tx
    .insert(refs)
    .values({ tenantId, userId, projectId, kind, materialId, snapshotId, purpose, referenceId })
    .onConflictDoNothing()
    .returning({ id: refs.snapshotId });
  if (added) return true;
  const [existing] = await tx.select({ id: refs.snapshotId }).from(refs).where(sameReference(r));
  return existing !== undefined;
}

function orphan(tx: DbTransaction) {
  return and(
    eq(snapshots.tenantId, tenantId),
    eq(snapshots.userId, userId),
    notExists(
      tx
        .select({ id: points.id })
        .from(points)
        .where(
          and(
            eq(points.tenantId, tenantId),
            eq(points.userId, userId),
            eq(points.projectId, snapshots.projectId),
            eq(points.snapshotId, snapshots.id)
          )
        )
    ),
    notExists(tx.select({ id: stages.id }).from(stages).where(eq(stages.snapshotId, snapshots.id))),
    notExists(tx.select({ id: refs.referenceId }).from(refs).where(eq(refs.snapshotId, snapshots.id))),
    notExists(
      tx
        .select({ id: outlines.id })
        .from(outlines)
        .where(
          and(
            eq(outlines.id, snapshots.outlineId),
            isNull(outlines.deletedAt),
            eq(outlines.revision, snapshots.revision)
          )
        )
    ),
    notExists(
      tx
        .select({ id: rules.id })
        .from(rules)
        .where(
          and(eq(rules.id, snapshots.ruleId), isNull(rules.deletedAt), eq(rules.revision, snapshots.revision))
        )
    ),
    notExists(
      tx
        .select({ id: chapters.id })
        .from(chapters)
        .where(
          and(
            eq(chapters.id, snapshots.chapterId),
            isNull(chapters.deletedAt),
            or(
              and(isNotNull(chapters.draftContentTemp), eq(chapters.draftRevision, snapshots.revision)),
              and(
                sql`${snapshots.original}->>'content' IS NULL`,
                eq(chapters.currentVersionId, snapshots.versionId)
              )
            )
          )
        )
    )
  );
}
// 先取得排他锁，再用新语句检查正在提交的引用。复合外键同时保护原件。
async function reclaimLocked(tx: DbTransaction, ids: string[]) {
  if (!ids.length) return 0;
  const gone = await tx
    .delete(snapshots)
    .where(and(inArray(snapshots.id, ids), orphan(tx)))
    .returning({ id: snapshots.id });
  return gone.length;
}
async function lockSnapshot(tx: DbTransaction, t: MaterialTarget, snapshotId: string) {
  const [row] = await tx
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(and(material(snapshots, t), eq(snapshots.id, snapshotId)))
    .for("update");
  return row;
}
export async function reclaimOne(tx: DbTransaction, t: MaterialTarget, snapshotId: string) {
  if (await lockSnapshot(tx, t, snapshotId)) await reclaimLocked(tx, [snapshotId]);
}
export async function releaseSnapshot(tx: DbTransaction, r: MaterialReference) {
  // 登记和解除都先取原件锁再写引用，避免持有引用行等待另一事务的 KEY SHARE。
  if (!(await lockSnapshot(tx, r, r.snapshotId))) return false;
  const [gone] = await tx.delete(refs).where(sameReference(r)).returning({ id: refs.snapshotId });
  if (!gone) return false;
  await reclaimLocked(tx, [gone.id]);
  return true;
}
export async function pruneHistory(
  tx: DbTransaction,
  t: MaterialTarget,
  now: Date,
  includeReleased = true
): Promise<PrunedHistory> {
  const due = and(material(stages, t), lt(stages.createdAt, cutoff(now)));
  // 不排队等正在新建引用的事务。跳过的原件连同阶段点交给下一批。
  const batch = await tx
    .select({ id: stages.id })
    .from(stages)
    .innerJoin(snapshots, eq(stages.snapshotId, snapshots.id))
    .where(and(due, material(snapshots, t)))
    .orderBy(asc(stages.createdAt), asc(stages.id))
    .limit(128)
    .for("update", { of: snapshots, skipLocked: true });
  const removed =
    batch.length === 0
      ? []
      : await tx
          .delete(stages)
          .where(
            and(
              due,
              inArray(
                stages.id,
                batch.map((p) => p.id)
              )
            )
          )
          .returning({ id: stages.snapshotId });
  // 活动版可先失去已到期的阶段点，随后被原样同步或正式发布。每天首笔编辑及独立清理再查一次。
  const released =
    includeReleased && batch.length < 128
      ? await tx
          .select({ id: snapshots.id })
          .from(snapshots)
          .where(and(material(snapshots, t), orphan(tx)))
          .orderBy(asc(snapshots.id))
          .limit(128 - batch.length)
          .for("update", { skipLocked: true })
      : [];
  const count = await reclaimLocked(tx, Array.from(new Set([...removed, ...released].map((p) => p.id))));
  return { points: removed.length, snapshots: count };
}
