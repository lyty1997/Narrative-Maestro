/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义审核报告写入、按 ID 读取与章节历史分页的仓储契约。
 */

import type { ChapterId, Page, PageQuery, ProjectId, ReviewReportId } from "../context.ts";
import type { ReviewReportFactInput, ReviewReportRecord } from "../domain/review-report.ts";

export type ReviewReportRecordPage = Page<ReviewReportRecord>;
export type ReviewReportInsert = ReviewReportFactInput;

export interface ReviewReportRepository {
  insertReport(input: ReviewReportInsert): Promise<ReviewReportRecord>;
  findReportById(reportId: ReviewReportId): Promise<ReviewReportRecord | null>;
  findLatestByChapter(projectId: ProjectId, chapterId: ChapterId): Promise<ReviewReportRecord | null>;
  listReportsByChapter(
    projectId: ProjectId,
    chapterId: ChapterId,
    input: PageQuery
  ): Promise<ReviewReportRecordPage>;
}
