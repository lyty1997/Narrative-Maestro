/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一租户事务内存储不可变原件及留存点，按稳定材料身份翻页。
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { Page, PageQuery, TenantContext } from "../../context.ts";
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
  MaterialReference,
  MaterialTarget,
  MaterialCopy,
  RetainInput
} from "../material-history.ts";
import {
  material,
  visibleHistory,
  pruneHistory,
  readReference,
  releaseSnapshot,
  protectSnapshot
} from "./material-retention.ts";
import { listedStage, recordStage } from "./material-stage.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";

const tenantId = sql`current_setting('app.tenant_id',true)::uuid`;
export class PgMaterialHistory implements MaterialHistoryRepository {
  constructor(
    protected readonly tx: DbTransaction,
    private readonly clock: () => Date = () => new Date()
  ) {}
  async recordEdit(ctx: TenantContext, before: MaterialCopy | null, after: MaterialCopy) {
    const now = this.clock();
    await recordStage(this.tx, ctx, before, after, now, (copy) => this.snapshot({ ...ctx, ...copy }));
  }
  protectSnapshot(ref: MaterialReference) {
    return protectSnapshot(this.tx, ref);
  }
  readReference(ref: MaterialReference) {
    return readReference(this.tx, ref);
  }
  releaseSnapshot(ref: MaterialReference) {
    return releaseSnapshot(this.tx, ref);
  }
  pruneHistory(target: MaterialTarget) {
    return pruneHistory(this.tx, target, this.clock());
  }
  private async snapshot(input: TenantContext & MaterialCopy) {
    const { original, sourceRanges } = input;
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
              // 历史 PATCH 可能保留大写 UUID。只折叠该字段的大小写，不改写不可变原件。
              original.kind === "manuscript" && original.draftSessionId !== null
                ? sql`jsonb_set(${snapshots.original}, '{draftSessionId}',
                    to_jsonb(lower(${snapshots.original}->>'draftSessionId'))) =
                    ${JSON.stringify({ ...original, draftSessionId: original.draftSessionId.toLowerCase() })}::jsonb`
                : eq(snapshots.original, original),
              eq(snapshots.sourceRanges, sourceRanges)
            )
          )
      )[0];
    if (!snapshot) throw new Error("同一材料版本的原件或来源不一致");
    return snapshot.id;
  }
  async retain(input: RetainInput): Promise<MaterialEntry> {
    const {
      original: { projectId, kind, id: materialId },
      operation,
      name,
      traceId,
      tenantId,
      userId
    } = input;
    const owner = { tenantId, userId, projectId },
      scope = { projectId, kind, materialId };
    const snapshotId = await this.snapshot(input);
    const id = createUuidV7();
    await this.tx.insert(points).values({ ...owner, id, snapshotId, operation, name, traceId });
    const saved = await this.findEntry(scope, id);
    if (saved?.snapshotId !== snapshotId) throw new Error("未能核对本次留稿");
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
    // 首尾可同毫秒。用不变的编辑版本排并列稿，收尾转为阶段稿时游标仍指向同一位置。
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
              revision: z.number().int().positive().max(2147483647).optional(),
              id: z.guid()
            })
          );
    const rows = await this.tx
      .select()
      .from(history)
      .where(
        and(
          visibleHistory(target, this.clock()),
          listedStage(this.tx, target),
          cursor
            ? sql`(${history.createdAt},${history.revision},${history.id}) < (${cursor.created_at}::timestamptz,coalesce(${cursor.revision ?? null}::integer,${history.revision}),${cursor.id}::uuid)`
            : undefined
        )
      )
      .orderBy(desc(history.createdAt), desc(history.revision), desc(history.id))
      .limit(page.limit + 1);
    return toPage(rows, page.limit, (item) =>
      encodeCursor({
        ...scope,
        created_at: item.createdAt.toISOString(),
        revision: item.revision,
        id: item.id
      })
    );
  }
  async findEntry(target: MaterialTarget, id: string): Promise<MaterialEntry | null> {
    const [record] = await this.tx
      .select()
      .from(history)
      .where(and(visibleHistory(target, this.clock()), eq(history.id, id)))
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
