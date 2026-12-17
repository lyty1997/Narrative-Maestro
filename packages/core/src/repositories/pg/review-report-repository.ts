/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现审核报告的 PostgreSQL 严格写入、租户可见读取与稳定历史分页。
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { ChapterId, PageQuery, ProjectId, ReviewReportId } from "../../context.ts";
import { reviewReports } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { ReviewReportFactSchema } from "../../domain/review-report.ts";
import type { ReviewReportRecord } from "../../domain/review-report.ts";
import type {
  ReviewReportInsert,
  ReviewReportRecordPage,
  ReviewReportRepository
} from "../review-report-repository.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";
import { requireRow, toReviewReportRecord } from "./mappers.ts";

const ReviewReportCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("created_at_desc"),
    created_at: PostgresTimestamptzCursorSchema,
    id: z.guid()
  })
  .strict();

export class PgReviewReportRepository implements ReviewReportRepository {
  constructor(private readonly tx: DbTransaction) {}

  async insertReport(input: ReviewReportInsert): Promise<ReviewReportRecord> {
    // Repository 是 provider 输出进入持久化的最后边界：即使上层 TypeScript 声称已收窄，
    // 仍在 SQL 前重做运行时严格校验，防止 unknown 字段被静默剥离或畸形证据入库。
    const parsed = ReviewReportFactSchema.parse(input);
    const rows = await this.tx
      .insert(reviewReports)
      .values({
        id: parsed.id,
        tenantId: parsed.tenantId,
        projectId: parsed.projectId,
        chapterId: parsed.chapterId,
        reviewedChapterRevision: parsed.reviewedChapterRevision,
        reviewedGitRef: parsed.reviewedGitRef,
        reviewedRuleId: parsed.reviewedRuleId,
        reviewedRuleRevision: parsed.reviewedRuleRevision,
        reviewedAuthorIntentIds: parsed.reviewedAuthorIntentIds,
        conclusion: parsed.conclusion,
        overallRecommendation: parsed.overallRecommendation,
        issues: parsed.issues,
        crossChapterSignals: parsed.crossChapterSignals
      })
      .returning();
    return toReviewReportRecord(requireRow(rows, "insertReviewReport"));
  }

  async findReportById(reportId: ReviewReportId): Promise<ReviewReportRecord | null> {
    const rows = await this.tx
      .select()
      .from(reviewReports)
      .where(and(eq(reviewReports.id, reportId), isNull(reviewReports.deletedAt)))
      .limit(1);
    const row = rows[0];
    return row === undefined ? null : toReviewReportRecord(row);
  }

  async lockReportForReviewDecision(reportId: ReviewReportId): Promise<ReviewReportRecord | null> {
    const rows = await this.tx
      .select()
      .from(reviewReports)
      .where(and(eq(reviewReports.id, reportId), isNull(reviewReports.deletedAt)))
      .limit(1)
      .for("share");
    const row = rows[0];
    return row === undefined ? null : toReviewReportRecord(row);
  }

  async findLatestByChapter(
    projectId: ProjectId,
    chapterId: ChapterId,
    reviewedGitRef?: string
  ): Promise<ReviewReportRecord | null> {
    const rows = await this.tx
      .select()
      .from(reviewReports)
      .where(
        and(
          eq(reviewReports.projectId, projectId),
          eq(reviewReports.chapterId, chapterId),
          reviewedGitRef === undefined ? undefined : eq(reviewReports.reviewedGitRef, reviewedGitRef),
          isNull(reviewReports.deletedAt)
        )
      )
      .orderBy(desc(reviewReports.createdAt), desc(reviewReports.id))
      .limit(1);
    const row = rows[0];
    return row === undefined ? null : toReviewReportRecord(row);
  }

  async listReportsByChapter(
    projectId: ProjectId,
    chapterId: ChapterId,
    input: PageQuery
  ): Promise<ReviewReportRecordPage> {
    const conds = [
      eq(reviewReports.projectId, projectId),
      eq(reviewReports.chapterId, chapterId),
      isNull(reviewReports.deletedAt)
    ];
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, ReviewReportCursorSchema);
      // created_at 列以 timestamptz(3) 存储，与 Date.toISOString() 毫秒精度对齐；因此可直接
      // 使用原列行值比较并命中复合索引，无需 date_trunc 表达式排序。
      conds.push(
        sql`(${reviewReports.createdAt}, ${reviewReports.id}) < (${cursor.created_at}::timestamptz, ${cursor.id}::uuid)`
      );
    }
    const rows = await this.tx
      .select()
      .from(reviewReports)
      .where(and(...conds))
      .orderBy(desc(reviewReports.createdAt), desc(reviewReports.id))
      .limit(input.limit + 1);
    return toPage(rows.map(toReviewReportRecord), input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "created_at_desc",
        created_at: row.createdAt.toISOString(),
        id: row.id
      })
    );
  }
}
