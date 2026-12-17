/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一租户事务内存储不可变原件及留存点，按稳定材料身份翻页。
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { Page, PageQuery } from "../../context.ts";
import {
  materialHistory as history,
  materialSnapshots as snapshots,
  materialPoints as points,
  projects
} from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type {
  MaterialHistoryRepository,
  MaterialEntry,
  MaterialTarget,
  MaterialCopy,
  RetainInput
} from "../material-history.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";

const tenantId = sql`current_setting('app.tenant_id',true)::uuid`;
const userId = sql`current_setting('app.user_id',true)::uuid`;
function material(t: typeof history | typeof snapshots, scope: MaterialTarget) {
  return and(
    eq(t.tenantId, tenantId),
    eq(t.userId, userId),
    eq(t.projectId, scope.projectId),
    eq(t.kind, scope.kind),
    eq(t.materialId, scope.materialId)
  );
}
export class PgMaterialHistory implements MaterialHistoryRepository {
  constructor(protected readonly tx: DbTransaction) {}
  async retain(input: RetainInput): Promise<MaterialEntry> {
    const { original, operation, name, traceId, sourceRanges } = input;
    const { projectId, kind, id: materialId, revision } = original;
    const scope = { projectId, kind, materialId };
    const owner = { tenantId: input.tenantId, userId: input.userId, projectId };
    const chapterRevision = original.kind === "manuscript" ? original.chapterRevision : null;
    const [created] = await this.tx
      .insert(snapshots)
      .values({
        ...scope,
        ...owner,
        id: createUuidV7(),
        revision,
        chapterRevision,
        catalogRevision: sql`(select ${projects.catalogRevision} from ${projects} where ${projects.id}=${projectId} and ${projects.tenantId}=${tenantId} and ${projects.deletedAt} is null)`,
        original,
        sourceRanges
      })
      .onConflictDoNothing({
        target: [
          snapshots.tenantId,
          snapshots.userId,
          snapshots.projectId,
          snapshots.kind,
          snapshots.materialId,
          snapshots.revision,
          snapshots.chapterRevision
        ]
      })
      .returning({ id: snapshots.id });
    // 相同文字或摘要不足以复用。并发留稿需等到对方提交后，用独立语句核实完整内容及来源。
    const snapshot =
      created ??
      (
        await this.tx
          .select({ id: snapshots.id })
          .from(snapshots)
          .where(
            and(
              material(snapshots, scope),
              eq(snapshots.revision, revision),
              chapterRevision === null
                ? isNull(snapshots.chapterRevision)
                : eq(snapshots.chapterRevision, chapterRevision),
              eq(snapshots.original, original),
              eq(snapshots.sourceRanges, sourceRanges)
            )
          )
      )[0];
    if (!snapshot) throw new Error("同一材料版本的原件或来源不一致");
    const id = createUuidV7();
    await this.tx.insert(points).values({ ...owner, id, snapshotId: snapshot.id, operation, name, traceId });
    const saved = await this.findEntry(scope, id);
    if (saved?.snapshotId !== snapshot.id) throw new Error("未能核对本次留稿");
    return saved;
  }
  async listHistory(target: MaterialTarget, page: PageQuery): Promise<Page<MaterialEntry>> {
    const scope = {
      v: 2,
      sort: "created_at_desc",
      kind: target.kind,
      material_id: target.materialId,
      project_id: target.projectId
    };
    const cursor =
      page.cursor === undefined
        ? null
        : decodeAndParseCursor(
            page.cursor,
            z.strictObject({
              v: z.literal(2),
              sort: z.literal(scope.sort),
              kind: z.literal(target.kind),
              material_id: z.literal(target.materialId),
              project_id: z.literal(target.projectId),
              created_at: PostgresTimestamptzCursorSchema,
              id: z.guid()
            })
          );
    const rows = await this.tx
      .select()
      .from(history)
      .where(
        and(
          material(history, target),
          cursor
            ? sql`(${history.createdAt},${history.id}) < (${cursor.created_at}::timestamptz,${cursor.id}::uuid)`
            : undefined
        )
      )
      .orderBy(desc(history.createdAt), desc(history.id))
      .limit(page.limit + 1);
    return toPage(rows, page.limit, (item) =>
      encodeCursor({ ...scope, created_at: item.createdAt.toISOString(), id: item.id })
    );
  }
  async findEntry(target: MaterialTarget, id: string): Promise<MaterialEntry | null> {
    const [record] = await this.tx
      .select()
      .from(history)
      .where(and(material(history, target), eq(history.id, id)))
      .limit(1);
    return record ?? null;
  }
  async readSnapshot(target: MaterialTarget, snapshotId: string): Promise<MaterialCopy | null> {
    const [record] = await this.tx
      .select({ original: snapshots.original, sourceRanges: snapshots.sourceRanges })
      .from(snapshots)
      .where(and(material(snapshots, target), eq(snapshots.id, snapshotId)))
      .limit(1);
    return record ?? null;
  }
}
