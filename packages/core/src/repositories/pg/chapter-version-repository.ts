/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节版本的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * ChapterVersionRepository 的 PG 实现（§6.3 / chapter-publish-spec §4.2）。
 *
 * chapter_versions 是 append-only（migration 0001：BEFORE UPDATE/DELETE 触发器硬拒 + 仅授 SELECT/INSERT），
 * 故本类只 insert + select。Drizzle 行结构（camelCase）与 ChapterVersionRecord 同形，直接返回（同 PgChapterRepository）。
 */
import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, sql, ne, isNull } from "drizzle-orm";
import { z } from "zod";

import type { ChapterId, PageQuery } from "../../context.ts";
import {
  chapterVersions,
  chapterDecisions as decisions,
  chapters,
  tenants,
  projects
} from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ChapterVersionRecord } from "../../domain/records.ts";
import type {
  CurrentChapterApproval,
  ChapterVersionInsert,
  ChapterVersionRecordPage,
  ChapterVersionRepository
} from "../chapter-version-repository.ts";
import {
  decodeAndParseCursor,
  encodeCursor,
  PostgresTextCursorSchema,
  PostgresTimestamptzCursorSchema,
  toPage
} from "./cursor.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { inActiveVolume } from "./volume-repository.ts";
import { requireRow } from "./mappers.ts";

// 游标形状：(created_at ISO, git_ref)。对应 ORDER BY created_at DESC, git_ref DESC 的 keyset。
// git_ref 作 tiebreaker（同事务批量插入时 created_at 可能全等，git_ref 是 commit sha 唯一）。
// 值级校验（#27/#68 复核）：c 须是 PG timestamptz 可接受的 ISO 时间戳，g 须是 PG text 可接受的字符串；
// z.iso.datetime() 仍放行 year 0000，z.string() 仍放行 NUL，二者都会在扩展查询参数路径抛 SQLSTATE、冒泡成 500。
const ChapterVersionCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("created_at_desc"),
    created_at: PostgresTimestamptzCursorSchema,
    sha: PostgresTextCursorSchema
  })
  .strict();

// 关联外层原章，每章至多取一个决定。工作台保留失效原因，前文取材仅接收尚有效的行。
export function currentChapterDecision(tx: DbTransaction) {
  const invalidations = alias(decisions, "invalidations");
  return tx
    .select({
      id: decisions.id,
      mode: decisions.mode,
      versionId: decisions.versionId,
      gitRef: decisions.gitRef,
      reviewReportId: decisions.reviewReportId,
      createdAt: decisions.createdAt,
      invalidatedBy: sql<string | null>`${invalidations.id}`.as("invalidated_by")
    })
    .from(decisions)
    .leftJoin(
      invalidations,
      and(eq(invalidations.invalidatesId, decisions.id), eq(invalidations.versionId, decisions.versionId))
    )
    .where(
      and(
        eq(decisions.versionId, chapters.currentVersionId),
        eq(decisions.tenantId, chapters.tenantId),
        eq(decisions.projectId, chapters.projectId),
        eq(decisions.chapterId, chapters.id),
        eq(decisions.gitRef, chapters.gitRef),
        eq(decisions.userId, sql`current_setting('app.user_id',true)::uuid`),
        ne(decisions.mode, "invalidated")
      )
    )
    .orderBy(desc(isNull(invalidations.id)), desc(decisions.createdAt), desc(decisions.id))
    .limit(1)
    .as("current_decision");
}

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

  // 只认命中原章当前登记版本的有效决定。授权、顺序资格和剧情归属另判。
  async readCurrentApproval(chapterId: ChapterId): Promise<CurrentChapterApproval | null> {
    const fact = currentChapterDecision(this.tx);
    const [row] = await this.tx
      .select({
        chapter: chapters,
        catalogRevision: projects.catalogRevision,
        storyOrderRevision: projects.storyOrderRevision,
        decision: {
          id: fact.id,
          mode: fact.mode,
          versionId: fact.versionId,
          reviewReportId: fact.reviewReportId,
          createdAt: fact.createdAt
        },
        invalidatedBy: fact.invalidatedBy
      })
      .from(chapters)
      .innerJoin(
        projects,
        and(
          eq(projects.id, chapters.projectId),
          eq(projects.tenantId, chapters.tenantId),
          isNull(projects.deletedAt)
        )
      )
      .innerJoin(
        tenants,
        and(
          eq(tenants.id, projects.tenantId),
          eq(tenants.ownerUserId, sql`current_setting('app.user_id',true)::uuid`)
        )
      )
      .leftJoinLateral(fact, sql`true`)
      .where(
        and(
          eq(chapters.id, chapterId),
          inActiveVolume(this.tx),
          eq(chapters.tenantId, sql`current_setting('app.tenant_id',true)::uuid`),
          isNull(chapters.deletedAt)
        )
      )
      .limit(1);
    if (!row) return null;
    const { chapter, decision, invalidatedBy, catalogRevision, storyOrderRevision } = row;
    const base = { chapter, catalogRevision, storyOrderRevision };
    if (!decision || decision.mode === "invalidated" || invalidatedBy !== null) {
      const pendingReason =
        chapter.gitRef === null
          ? "no_version"
          : chapter.currentVersionId === null
            ? "version_unverified"
            : invalidatedBy === null
              ? "not_approved"
              : "invalidated";
      return { ...base, approval: null, pendingReason };
    }
    const { id, mode, versionId, reviewReportId, createdAt } = decision;
    return { ...base, approval: { id, mode, versionId, reviewReportId, createdAt }, pendingReason: null };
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

  async listVersions(chapterId: ChapterId, input: PageQuery): Promise<ChapterVersionRecordPage> {
    // RLS 已限本租户；按 chapter_id 过滤本章节版本。append-only 表无 deleted_at，不需软删过滤。
    const conds = [eq(chapterVersions.chapterId, chapterId)];
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, ChapterVersionCursorSchema);
      // 行值比较实现 keyset：(created_at, git_ref) < (上一页末行)。git_ref 作 tiebreaker 防同时刻批量插入跳行。
      // 关键：游标里的 created_at 来自 JS Date（毫秒精度，PG 的微秒已被截断），故 keyset 两侧都按**毫秒粒度**比较
      //（date_trunc 到 ms）——否则同事务批量插入的同一时刻行（PG 存微秒，µs > 游标 ms）会被整组判「不小于游标」漏翻（跳页）。
      conds.push(
        sql`(date_trunc('milliseconds', ${chapterVersions.createdAt}), ${chapterVersions.gitRef}) < (${cursor.created_at}::timestamptz, ${cursor.sha})`
      );
    }
    const rows = await this.tx
      .select()
      .from(chapterVersions)
      .where(and(...conds))
      // ORDER BY 与 keyset 同用毫秒粒度表达式：同毫秒行的次序完全由 git_ref 次级键决定（与游标一致，防跳页/重复）。
      .orderBy(
        sql`date_trunc('milliseconds', ${chapterVersions.createdAt}) desc`,
        desc(chapterVersions.gitRef)
      )
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "created_at_desc",
        created_at: row.createdAt.toISOString(),
        sha: row.gitRef
      })
    );
  }
}
