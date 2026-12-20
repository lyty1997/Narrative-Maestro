/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * ChapterRepository 的 PG 实现（§6.3）。状态迁移合法性由 service 先校验，本层只做带乐观锁的原子写。
 * 保存、发布和无变化发布同条 UPDATE 校验三把锁和 L2 原始依据。显式丢弃只校验草稿版本。
 */
import { and, asc, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { ChapterId, ProjectId } from "../../context.ts";
import { chapters } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterRecord } from "../../domain/records.ts";
import type {
  ChapterInsert,
  ChapterListQuery,
  ChapterPublishInput,
  ChapterRecordPage,
  ChapterRepository,
  ChapterRevertInput,
  ChapterStatusTransition,
  ChapterStateTransition,
  ClearPublishedDraftIfCurrentInput,
  DraftDiscardInput,
  DraftSaveInput,
  DraftSaveResult,
  LockChapterRevisionInput
} from "../chapter-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage } from "./cursor.ts";
import { DraftRevisionConflictError, isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { inActiveVolume } from "./volume-repository.ts";
import { requireRow } from "./mappers.ts";

// 三个入口的 SQL 约束同源。必须区分合法的空引用和未知的原始版本。
function matchesDraftRequest(input: ClearPublishedDraftIfCurrentInput) {
  return and(
    eq(chapters.id, input.chapterId),
    eq(chapters.revision, input.expectedRevision),
    eq(chapters.draftRevision, input.expectedDraftRevision),
    sql`${chapters.gitRef} IS NOT DISTINCT FROM ${input.expectedBaseGitRef}`,
    isNull(chapters.deletedAt)
  );
}

function currentDraft() {
  return and(
    isNotNull(chapters.draftContentTemp),
    eq(chapters.draftBaseChapterRevision, chapters.revision),
    sql`${chapters.draftBaseGitRef} IS NOT DISTINCT FROM ${chapters.gitRef}`
  );
}

// 三条清理路径都在同一次 UPDATE 清除正文、会话、时间和依据，让在途的旧保存失效。
function clearedDraftColumns() {
  return {
    draftContentTemp: null,
    draftSources: null,
    draftSessionId: null,
    draftUpdatedAt: null,
    draftBaseChapterRevision: null,
    draftBaseGitRef: null,
    draftRevision: sql`${chapters.draftRevision} + 1`
  };
}

const PgPositiveIntegerSchema = z.number().int().positive().max(2_147_483_647);
// M1 固定 cursor ABI；id 是同 chapter_number 的稳定次级键。旧 shorthand {n} 一次性失效。
const ChapterCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("chapter_number_asc"),
    chapter_number: PgPositiveIntegerSchema,
    id: z.guid()
  })
  .strict();

export class PgChapterRepository implements ChapterRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listChapters(projectId: ProjectId, input: ChapterListQuery): Promise<ChapterRecordPage> {
    const conds = [eq(chapters.projectId, projectId), isNull(chapters.deletedAt), inActiveVolume(this.tx)];
    if (input.status !== undefined) conds.push(eq(chapters.status, input.status));
    if (input.volumeId !== undefined) conds.push(eq(chapters.volumeId, input.volumeId));
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, ChapterCursorSchema);
      conds.push(
        sql`(${chapters.chapterNumber}, ${chapters.id}) > (${cursor.chapter_number}, ${cursor.id}::uuid)`
      );
    }
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(and(...conds))
      .orderBy(asc(chapters.chapterNumber), asc(chapters.id))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "chapter_number_asc",
        chapter_number: row.chapterNumber,
        id: row.id
      })
    );
  }

  async findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null> {
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), inActiveVolume(this.tx)))
      .limit(1);
    return rows[0] ?? null;
  }

  async findRecentPublishedBefore(input: {
    projectId: ProjectId;
    volumeId: string;
    chapterNumber: number;
    limit: number;
  }): Promise<readonly ChapterRecord[]> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
      throw new Error(`findRecentPublishedBefore limit 非法：${String(input.limit)}`);
    }
    return this.tx
      .select()
      .from(chapters)
      .where(
        and(
          eq(chapters.projectId, input.projectId),
          eq(chapters.volumeId, input.volumeId),
          inActiveVolume(this.tx),
          lt(chapters.chapterNumber, input.chapterNumber),
          isNotNull(chapters.gitRef),
          isNull(chapters.deletedAt)
        )
      )
      .orderBy(desc(chapters.chapterNumber), asc(chapters.id))
      .limit(input.limit);
  }

  async insertChapter(input: ChapterInsert): Promise<ChapterRecord> {
    try {
      const rows = await this.tx
        .insert(chapters)
        .values({
          id: input.id,
          tenantId: input.tenantId,
          projectId: input.projectId,
          volumeId: input.volumeId,
          chapterNumber: input.chapterNumber,
          catalogPosition: input.chapterNumber,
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

  async lockChapterForReviewDecision(chapterId: ChapterId): Promise<ChapterRecord | null> {
    // 不把 expected revision 放进 SELECT：service 必须先锁住当前行，再稳定地按 revision → status → report 顺序拒绝。
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), isNull(chapters.deletedAt), inActiveVolume(this.tx)))
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  async lockChapterForDraftWrite(chapterId: ChapterId): Promise<ChapterRecord | null> {
    // 锁定最新可见行后才能按状态、请求版本和持久来源分类，不能在这里过滤掉过期请求。
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), isNull(chapters.deletedAt), inActiveVolume(this.tx)))
      .limit(1)
      .for("update");
    return rows[0] ?? null;
  }

  async saveDraft(input: DraftSaveInput): Promise<DraftSaveResult> {
    const now = new Date();
    const rows = await this.tx
      .update(chapters)
      .set({
        draftContentTemp: input.draftContentTemp,
        draftSources: input.draftSources ?? null,
        draftRevision: sql`${chapters.draftRevision} + 1`,
        draftSessionId: input.draftSessionId,
        draftUpdatedAt: now,
        draftBaseChapterRevision: sql`${chapters.revision}`,
        draftBaseGitRef: sql`${chapters.gitRef}`
      })
      .where(
        and(
          matchesDraftRequest(input),
          input.adoptCurrentBase === true ? undefined : or(isNull(chapters.draftContentTemp), currentDraft())
        )
      )
      .returning({
        chapterId: chapters.id,
        draftRevision: chapters.draftRevision,
        draftBaseChapterRevision: chapters.draftBaseChapterRevision,
        draftBaseGitRef: chapters.draftBaseGitRef,
        draftUpdatedAt: chapters.draftUpdatedAt
      });
    const row = rows[0];
    if (row === undefined) {
      // 保持仓储既有冲突信号。具体冲突由持有行锁的服务按协议分类。
      throw new DraftRevisionConflictError("草稿条件写入未命中");
    }
    if (row.draftUpdatedAt === null || row.draftBaseChapterRevision === null) {
      throw new Error("草稿条件写入未返回实际时间和来源");
    }
    return {
      ...row,
      draftBaseChapterRevision: row.draftBaseChapterRevision,
      draftUpdatedAt: row.draftUpdatedAt
    };
  }

  async discardDraftIfCurrent(input: DraftDiscardInput): Promise<ChapterRecord | null> {
    const rows = await this.tx
      .update(chapters)
      .set(clearedDraftColumns())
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

  async publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null> {
    // 最终事务重新核对请求和持久来源后，才允许发布及清理。
    const rows = await this.tx
      .update(chapters)
      .set({
        gitRef: input.gitRef,
        // 主行 revision 内部自增（与 updateChapterStatus 一致 + 对齐 eventstore-spec 发布流程的 revision++）：
        // 不接受 caller 传入，杜绝传错跳号 / 回写同版本 / 污染 EventStore before-after revision 证据链。
        revision: sql`${chapters.revision} + 1`,
        ...clearedDraftColumns(),
        updatedAt: new Date()
      })
      .where(and(matchesDraftRequest(input), currentDraft()))
      .returning();
    return rows[0] ?? null;
  }

  async clearPublishedDraftIfCurrent(
    input: ClearPublishedDraftIfCurrentInput
  ): Promise<ChapterRecord | null> {
    // #74：reused+existing 也必须在 tx2 重验与正常 publish 相同的三把锁。单条 UPDATE 既是最终校验，
    // 也是清草稿的线性化点；任一锁失配都不能先清草稿再报冲突。
    const rows = await this.tx
      .update(chapters)
      .set({
        ...clearedDraftColumns(),
        updatedAt: new Date()
      })
      .where(and(matchesDraftRequest(input), currentDraft()))
      .returning();
    return rows[0] ?? null;
  }

  async lockChapterRevision(input: LockChapterRevisionInput): Promise<ChapterRecord | null> {
    // #74：无变化 revert 不写主行，但仍需一个最终线性化点，防预校验后并发推进主线却返回旧版本成功。
    const rows = await this.tx
      .select()
      .from(chapters)
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.revision, input.expectedRevision),
          isNull(chapters.deletedAt)
        )
      )
      .limit(1)
      .for("update");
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

  async transitionChapterState(input: ChapterStateTransition): Promise<ChapterRecord | null> {
    const fromSubstate =
      input.fromDraftSubstate === null
        ? isNull(chapters.draftSubstate)
        : eq(chapters.draftSubstate, input.fromDraftSubstate);
    const expectedGitRef =
      input.expectedGitRef === null ? isNull(chapters.gitRef) : eq(chapters.gitRef, input.expectedGitRef);
    const rows = await this.tx
      .update(chapters)
      .set({
        status: input.toStatus,
        draftSubstate: input.toDraftSubstate,
        ...(input.gitRef === undefined ? {} : { gitRef: input.gitRef }),
        revision: sql`${chapters.revision} + 1`,
        updatedAt: new Date()
      })
      .where(
        and(
          eq(chapters.id, input.chapterId),
          eq(chapters.status, input.fromStatus),
          fromSubstate,
          // 手写不推进章节版本。在启动正式直写的条件更新中一并拦住已存空稿和非空稿。
          input.toStatus === "DRAFTING" && input.toDraftSubstate === "streaming"
            ? isNull(chapters.draftContentTemp)
            : undefined,
          eq(chapters.revision, input.expectedRevision),
          expectedGitRef,
          isNull(chapters.deletedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }
}
