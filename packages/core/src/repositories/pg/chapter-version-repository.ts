/**
 * ChapterVersionRepository 的 PG 实现（§6.3 / chapter-publish-spec §4.2）。
 *
 * chapter_versions 是 append-only（migration 0001：BEFORE UPDATE/DELETE 触发器硬拒 + 仅授 SELECT/INSERT），
 * 故本类只 insert + select。Drizzle 行结构（camelCase）与 ChapterVersionRecord 同形，直接返回（同 PgChapterRepository）。
 */
import { and, eq } from "drizzle-orm";

import type { ChapterId } from "../../context.ts";
import { chapterVersions } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterVersionRecord } from "../../domain/records.ts";
import type { ChapterVersionInsert, ChapterVersionRepository } from "../chapter-version-repository.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow } from "./mappers.ts";

export class PgChapterVersionRepository implements ChapterVersionRepository {
  constructor(private readonly tx: DbTransaction) {}

  async insertVersion(input: ChapterVersionInsert): Promise<ChapterVersionRecord> {
    try {
      const rows = await this.tx
        .insert(chapterVersions)
        .values({
          id: input.id,
          tenantId: input.tenantId,
          projectId: input.projectId,
          chapterId: input.chapterId,
          gitRef: input.gitRef,
          source: input.source,
          note: input.note ?? null,
          createdByUserId: input.createdByUserId
        })
        .returning();
      return requireRow(rows, "insertVersion");
    } catch (err) {
      // 唯一约束 (tenant_id, project_id, chapter_id, git_ref)：正常流程下被 service 的 findByGitRef（无变化短路）
      // + publishGitRef 乐观锁串行化到近乎不可达——同 SHA 要么短路（不插）、要么并发被主行 revision 锁挡在 tx2
      // 之外。真撞上＝两次发布之间的极窄并发自愈竞态：当作 final 冲突拒（git_ref 线已被占），交对账兜底，
      // 而非冒泡成未分类 500（chapter-publish-spec §3.5-④）。
      if (isUniqueViolation(err, "chapter_versions_git_ref_idx")) {
        throw new RepositoryConflictError(
          "chapter.git_ref_conflict",
          "版本 git_ref 已登记（并发自愈竞态，交对账兜底）"
        );
      }
      throw err;
    }
  }

  async findByGitRef(chapterId: ChapterId, gitRef: string): Promise<ChapterVersionRecord | null> {
    // RLS 已限本租户（事务已设 app.tenant_id），故只按 (chapter_id, git_ref) 查。
    const rows = await this.tx
      .select()
      .from(chapterVersions)
      .where(and(eq(chapterVersions.chapterId, chapterId), eq(chapterVersions.gitRef, gitRef)))
      .limit(1);
    return rows[0] ?? null;
  }
}
