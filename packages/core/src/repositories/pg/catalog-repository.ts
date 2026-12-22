/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一数据库快照内按作者、卷和目录位置读取原章，派生两种显示编号。
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { ProjectId } from "../../context.ts";
import { projects, chapters, volumes, tenants } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterCatalog, CatalogRepository } from "../catalog-repository.ts";

export class PgCatalogRepository implements CatalogRepository {
  constructor(private readonly tx: DbTransaction) {}
  async read(projectId: ProjectId): Promise<ChapterCatalog | null> {
    // 一条语句取版本和成员，避免读已提交模式下将重排前的版本配给重排后的章节。
    // LEFT JOIN 保留没有活动章的作品。只投影目录字段，正文和文件名不进入此读链。
    const rows = await this.tx
      .select({
        revision: projects.catalogRevision,
        storyOrderRevision: projects.storyOrderRevision,
        numbering: projects.chapterNumbering,
        volume: { id: volumes.id, number: volumes.volumeNumber, title: volumes.title },
        chapter: {
          id: chapters.id,
          title: chapters.title,
          volumeId: chapters.volumeId,
          inMainOrder: chapters.inMainOrder,
          inStory: chapters.inStory
        }
      })
      .from(projects)
      .innerJoin(
        tenants,
        and(
          eq(tenants.id, projects.tenantId),
          eq(tenants.ownerUserId, sql`current_setting('app.user_id', true)::uuid`)
        )
      )
      .leftJoin(
        volumes,
        and(
          eq(volumes.tenantId, projects.tenantId),
          eq(volumes.projectId, projects.id),
          isNull(volumes.deletedAt)
        )
      )
      .leftJoin(
        chapters,
        and(
          eq(chapters.tenantId, projects.tenantId),
          eq(chapters.projectId, projects.id),
          eq(chapters.volumeId, volumes.id),
          isNull(chapters.deletedAt)
        )
      )
      .where(
        and(
          eq(projects.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(projects.id, projectId),
          isNull(projects.deletedAt)
        )
      )
      .orderBy(asc(volumes.volumeNumber), asc(chapters.catalogPosition), asc(chapters.id));
    const head = rows[0];
    if (!head) return null;
    const { revision, storyOrderRevision, numbering } = head;
    const items: ChapterCatalog["chapters"][number][] = [];
    const sections: ChapterCatalog["volumes"][number][] = [];
    let displayNumber = 0;
    for (const { volume, chapter } of rows) {
      // 先记录卷，空卷也可有尚未关联原章的安排。
      if (volume && sections.at(-1)?.id !== volume.id) {
        sections.push(volume);
        if (numbering === "per_volume") displayNumber = 0;
      }
      if (!chapter) continue;
      items.push({ ...chapter, displayNumber: ++displayNumber, effectiveOrder: items.length + 1 });
    }
    return { revision, storyOrderRevision, numbering, volumes: sections, chapters: items };
  }
}
