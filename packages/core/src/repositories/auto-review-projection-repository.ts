/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义租户内自动审核请求与幂等状态的只读投影查询。
 */

import type { ChapterRecord, IdempotencyRecord } from "../domain/records.ts";
import type { AutoReviewEventRecord } from "./eventstore-repository.ts";

export interface AutoReviewProjectionRepository {
  findLatestRequest(
    chapter: Pick<ChapterRecord, "tenantId" | "projectId" | "id">
  ): Promise<AutoReviewEventRecord | "ambiguous" | null>;
  isLegacyUnresolved(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly chapterId: string;
    readonly chapterRevision: number;
    readonly gitRef: string | null;
  }): Promise<boolean>;
  findOperation(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly idempotencyKey: string;
  }): Promise<IdempotencyRecord | null>;
}
