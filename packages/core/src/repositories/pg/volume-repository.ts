/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现卷的 PostgreSQL 查询、写入与映射行为。
 */

/** VolumeRepository 的 PG 实现。所有查询运行于已注入 RLS 上下文的 tenant transaction。 */
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { ProjectId, VolumeId } from "../../context.ts";
import { chapters, volumes } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { VolumeRecord } from "../../domain/records.ts";
import type { VolumeInsert, VolumeRepository } from "../volume-repository.ts";
import { requireRow } from "./mappers.ts";

// 章节与卷的复合外键保证同一作品。目录、工作台、原稿和写入前的行锁都只认仍可见的卷。
export function inActiveVolume(tx: DbTransaction) {
  return inArray(
    chapters.volumeId,
    tx.select({ id: volumes.id }).from(volumes).where(isNull(volumes.deletedAt))
  );
}

export class PgVolumeRepository implements VolumeRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findActiveById(volumeId: VolumeId): Promise<VolumeRecord | null> {
    const rows = await this.tx
      .select()
      .from(volumes)
      .where(and(eq(volumes.id, volumeId), isNull(volumes.deletedAt)))
      .limit(1);
    return rows[0] ?? null;
  }

  async findDefaultByProject(projectId: ProjectId): Promise<VolumeRecord | null> {
    const rows = await this.tx
      .select()
      .from(volumes)
      .where(and(eq(volumes.projectId, projectId), eq(volumes.volumeNumber, 1), isNull(volumes.deletedAt)))
      .limit(1);
    return rows[0] ?? null;
  }

  async insertVolume(input: VolumeInsert): Promise<VolumeRecord> {
    const rows = await this.tx
      .insert(volumes)
      .values({
        id: input.id,
        tenantId: input.tenantId,
        projectId: input.projectId,
        volumeNumber: input.volumeNumber,
        title: input.title,
        goal: input.goal,
        conflict: input.conflict,
        climax: input.climax,
        hook: input.hook,
        chapterRange: input.chapterRange,
        relatedPlotlines: [...input.relatedPlotlines],
        metadata: { ...input.metadata }
      })
      .returning();
    return requireRow(rows, "insertVolume");
  }
}
