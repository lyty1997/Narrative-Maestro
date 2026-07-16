/**
 * ChapterRepository 的 PG 实现（§6.3）。状态迁移合法性由 service 先校验，本层只做带乐观锁的原子写。
 * 三类乐观锁：updateChapterStatus 用主行 revision；saveDraft 用 draft_revision；publishGitRef 同条 UPDATE 校验三把锁。
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { ChapterId, PageQuery, ProjectId } from "../../context.ts";
import { chapters } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterRecord } from "../../domain/records.ts";
import type {
  ChapterInsert,
  ChapterPublishInput,
  ChapterRecordPage,
  ChapterRepository,
  ChapterRevertInput,
  ChapterStatusTransition,
  ClearPublishedDraftInput,
  DraftSaveInput,
  DraftSaveResult
} from "../chapter-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage } from "./cursor.ts";
import { DraftRevisionConflictError, isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow } from "./mappers.ts";

// 游标形状：chapter_number（章节列表按章号升序）。值域须与 PG int4 正整数一致；否则扩展查询协议会把
// 1.5 / 越界数按 integer 参数解析并抛 22P02 / 22003，错误会越过 invalid_cursor 边界变成 500（#68）。
const ChapterCursorSchema = z.object({ n: z.number().int().positive().max(2_147_483_647) });

export class PgChapterRepository implements ChapterRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listChapters(projectId: ProjectId, input: PageQuery): Promise<ChapterRecordPage> {
    const conds = [eq(chapters.projectId, projectId), isNull(chapters.deletedAt)];
    if (input.cursor !== undefined) {
      const { n } = decodeAndParseCursor(input.cursor, ChapterCursorSchema);
      conds.push(sql`${chapters.chapterNumber} > ${n}`);
    }
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(and(...conds))
      .orderBy(asc(chapters.chapterNumber))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (r): string => encodeCursor({ n: r.chapterNumber }));
  }

  async findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null> {
    const rows = await this.tx.select().from(chapters).where(eq(chapters.id, chapterId)).limit(1);
    return rows[0] ?? null;
  }

  async insertChapter(input: ChapterInsert): Promise<ChapterRecord> {
    try {
      const rows = await this.tx
        .insert(chapters)
        .values({
          id: input.id,
          tenantId: input.tenantId,
          projectId: input.projectId,
          volumeId: input.volumeId ?? null,
          chapterNumber: input.chapterNumber,
          title: input.title
        })
        .returning();
      return requireRow(rows, "insertChapter");
    } catch (err) {
      // 同租户同项目 chapter_number 全局唯一（含软删行，chapters_tenant_project_number_idx，code review #2）——
      // 号永不复用（保文件路径 + rules↔number 关联不串台）；命中 → 稳定冲突码，service 转 DomainError("chapter.number_conflict")。
      if (isUniqueViolation(err, "chapters_tenant_project_number_idx")) {
        throw new RepositoryConflictError(
          "chapter.number_conflict",
          "章节号在同项目下已存在（含已软删，号永不复用）"
        );
      }
      throw err;
    }
  }

  async updateChapterStatus(input: ChapterStatusTransition): Promise<ChapterRecord | null> {
    // 乐观锁：from_status + expectedRevision 同时匹配才更新，revision +1；不匹配返回 null（service 映射冲突）。
    const rows = await this.tx
      .update(chapters)
      .set({ status: input.toStatus, revision: sql`${chapters.revision} + 1`, updatedAt: new Date() })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.status, input.fromStatus),
          eq(chapters.revision, input.expectedRevision),
          isNull(chapters.deletedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }

  async saveDraft(input: DraftSaveInput): Promise<DraftSaveResult> {
    const now = new Date();
    const rows = await this.tx
      .update(chapters)
      .set({
        draftContentTemp: input.draftContentTemp,
        draftRevision: sql`${chapters.draftRevision} + 1`,
        draftSessionId: input.draftSessionId,
        draftUpdatedAt: now
      })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.draftRevision, input.expectedDraftRevision),
          isNull(chapters.deletedAt)
        )
      )
      .returning({
        chapterId: chapters.id,
        draftRevision: chapters.draftRevision,
        draftUpdatedAt: chapters.draftUpdatedAt
      });
    const row = rows[0];
    if (row === undefined) {
      // 接口无 null 档，草稿锁冲突只能抛错（service 映射 chapter.draft_revision_conflict）。
      throw new DraftRevisionConflictError();
    }
    return {
      chapterId: row.chapterId,
      draftRevision: row.draftRevision,
      draftUpdatedAt: row.draftUpdatedAt ?? now
    };
  }

  async publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null> {
    // 三锁原子 UPDATE：revision + draft_revision + base git_ref 同时匹配才发布；同条 UPDATE 清空草稿。
    // 任一不匹配返回 null，service 再读现状区分 revision_conflict / draft_revision_conflict / git_ref_conflict。
    const baseGitRefCond =
      input.expectedBaseGitRef === null
        ? isNull(chapters.gitRef)
        : eq(chapters.gitRef, input.expectedBaseGitRef);
    const rows = await this.tx
      .update(chapters)
      .set({
        gitRef: input.gitRef,
        // 主行 revision 内部自增（与 updateChapterStatus 一致 + 对齐 eventstore-spec 发布流程的 revision++）：
        // 不接受 caller 传入，杜绝传错跳号 / 回写同版本 / 污染 EventStore before-after revision 证据链。
        revision: sql`${chapters.revision} + 1`,
        draftContentTemp: null,
        // 推进草稿锁：发布成功须使所有在途 saveDraft（持发布前 draft_revision）的乐观锁失效，
        // 否则在途自动保存会把发布前旧草稿写回 draft_content_temp（草稿"诈尸"，lost update）。见契约 §6.3。
        draftRevision: sql`${chapters.draftRevision} + 1`,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.revision, input.expectedRevision),
          eq(chapters.draftRevision, input.expectedDraftRevision),
          baseGitRefCond,
          isNull(chapters.deletedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }

  async clearPublishedDraft(input: ClearPublishedDraftInput): Promise<ChapterRecord | null> {
    // 无变化发布收口（§6.3 / chapter-publish-spec §4.2 step0）：草稿内容 == 当前已发布版本时无新版本可登记，
    // 但草稿须清空 + 推进 draft_revision（否则前端 has_unpublished_draft 永真）。
    // 仅校验 draft_revision 一把锁；**不动主行 revision / git_ref**（与 publishGitRef 区分：不推进发布主线）。
    // 不匹配返回 null，service 映射 chapter.draft_revision_conflict。
    const rows = await this.tx
      .update(chapters)
      .set({
        draftContentTemp: null,
        draftRevision: sql`${chapters.draftRevision} + 1`,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.draftRevision, input.expectedDraftRevision),
          isNull(chapters.deletedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }

  async revertGitRef(input: ChapterRevertInput): Promise<ChapterRecord | null> {
    // 回退（§6.3 / chapter-publish-spec §6）：仅主行 revision 一把锁——匹配才更新，设新 git_ref + revision+1。
    // 与 publishGitRef 的本质区别：**不碰草稿列**（draft_content_temp / draft_revision 原样保留）——revert 操作
    // 「已发布正文线」，用户未发布草稿与之正交，绝不能被 revert 误清（chapter-publish-spec §6.1 / repo-contract §6.3）。
    // 不匹配返回 null，service 映射 chapter.revision_conflict（revert 错误面只有这一种冲突）。
    const rows = await this.tx
      .update(chapters)
      .set({
        gitRef: input.gitRef,
        // 主行 revision 内部自增（与 publishGitRef / updateChapterStatus 一致 + 对齐 eventstore-spec revision++）：
        // 不接受 caller 传入，杜绝跳号 / 回写同版本 / 污染 EventStore before-after revision 证据链。
        revision: sql`${chapters.revision} + 1`,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.revision, input.expectedRevision),
          isNull(chapters.deletedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }
}
