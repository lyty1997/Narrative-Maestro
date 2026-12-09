/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把持久化自动审核请求和幂等终态映射为只读章节状态。
 */

import {
  AutoReviewSummarySchema,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  ErrorParamsSchema
} from "@narrative-maestro/shared";
import type { AutoReviewSummary } from "@narrative-maestro/shared";
import { z } from "zod";

import type { TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import { ReviewAutoRequestedV1Schema, ReviewOperationContextV2Schema } from "../domain/auto-review-events.ts";
import type { ChapterRecord, IdempotencyRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import {
  autoReviewIdempotencyKey,
  resolveAutoReviewRequest,
  type ResolvedAutoReviewRequest
} from "./auto-review-request.ts";
import { requireOwningProject } from "./chapter-service-support.ts";
import { canonicalJson } from "./json-semantics.ts";

function projectionInvariant(): DomainError {
  return new DomainError("system.unknown", { message: "自动审核状态证据不一致" });
}

async function failProjection(tx: TenantDb, chapter: Readonly<ChapterRecord>): Promise<never> {
  // READ COMMITTED 下项目可能在首次可见性检查后软删除；先按既有章节 404 语义复核。
  await requireOwningProject(tx, chapter.projectId, chapter.id);
  throw projectionInvariant();
}

/** 查询只投影持久化事实；不创建幂等行、唤醒任务或调用 provider。 */
export async function readAutoReviewSummary(
  ctx: Readonly<TenantContext>,
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>
): Promise<AutoReviewSummary | undefined> {
  if (chapter.status !== "REVIEWING") return undefined;
  const event = await tx.autoReviewProjection.findLatestRequest(chapter.id);
  if (event === "ambiguous") return failProjection(tx, chapter);
  if (event === null) {
    const legacy = await tx.autoReviewProjection.isLegacyUnresolved({
      tenantId: ctx.tenantId,
      projectId: chapter.projectId,
      chapterId: chapter.id,
      chapterRevision: chapter.revision,
      gitRef: chapter.gitRef
    });
    if (legacy) return AutoReviewSummarySchema.parse({ status: "legacy_unresolved" });
    return failProjection(tx, chapter);
  }
  const payload = ReviewAutoRequestedV1Schema.safeParse(event.payload);
  if (!payload.success) return failProjection(tx, chapter);
  const key = autoReviewIdempotencyKey(event.eventId);
  const requestContext = { ...ctx, userId: payload.data.requested_by_user_id };
  const input = {
    requestId: event.eventId,
    chapterId: chapter.id,
    chapterRevision: chapter.revision,
    gitRef: chapter.gitRef ?? "",
    round: "textual" as const,
    idempotencyKey: key
  };
  const resolve = async () => {
    try {
      return await resolveAutoReviewRequest(requestContext, tx, input);
    } catch (error) {
      if (error instanceof DomainError && error.code === "review.auto_request_not_found") {
        return failProjection(tx, chapter);
      }
      throw error;
    }
  };
  let resolved = await resolve();
  const operation = await tx.autoReviewProjection.findOperation({
    tenantId: ctx.tenantId,
    userId: requestContext.userId,
    idempotencyKey: key
  });
  if (operation?.status === "failed_final" && resolved.settlement === null) {
    // READ COMMITTED 下终态可能恰好在前一次事件查询后提交；复读同一 request 后再判定。
    resolved = await resolve();
  }
  const summary = projectReviewingSummary(resolved, operation);
  if (summary === null) return failProjection(tx, chapter);
  return summary;
}

export type ReviewProjectionOperation = Pick<
  IdempotencyRecord,
  "status" | "requestHash" | "operationContext" | "responseStatus" | "responseBody" | "errorCode"
>;

/** 只有可投影为当前 REVIEWING 摘要的证据组合才允许升级；调用方各自负责一致的读取边界。 */
export function projectReviewingSummary(
  resolved: Pick<ResolvedAutoReviewRequest, "requestId" | "requestHash" | "payload" | "settlement">,
  operation: Readonly<ReviewProjectionOperation> | null
): AutoReviewSummary | null {
  const base = { request_id: resolved.requestId, source: resolved.payload.source };
  if (operation === null) {
    if (resolved.settlement !== null) return null;
    return AutoReviewSummarySchema.parse({ ...base, status: "queued" });
  }
  const context = ReviewOperationContextV2Schema.safeParse(operation.operationContext);
  if (
    !context.success ||
    operation.requestHash !== resolved.requestHash ||
    context.data.auto_review_request_id.toLowerCase() !== resolved.requestId.toLowerCase() ||
    context.data.chapter_id.toLowerCase() !== resolved.payload.chapter_id.toLowerCase()
  )
    return null;
  if (operation.status === "processing" || operation.status === "failed_retryable") {
    if (resolved.settlement !== null) return null;
    return AutoReviewSummarySchema.parse({
      ...base,
      status: operation.status === "processing" ? "running" : "retrying",
      task_id: context.data.task_id
    });
  }
  if (operation.status === "failed_final" && resolved.settlement?.kind === "failed") {
    const failure = z
      .object({ error_code: ErrorCodeSchema, params: ErrorParamsSchema })
      .loose()
      .safeParse(operation.responseBody);
    if (
      !failure.success ||
      operation.responseStatus !== ERROR_HTTP_STATUS[resolved.settlement.errorCode] ||
      operation.errorCode !== resolved.settlement.errorCode ||
      failure.data.error_code !== resolved.settlement.errorCode ||
      canonicalJson(failure.data.params) !== canonicalJson(resolved.settlement.params) ||
      context.data.task_id.toLowerCase() !== resolved.settlement.taskId.toLowerCase()
    )
      return null;
    return AutoReviewSummarySchema.parse({
      ...base,
      status: "failed",
      task_id: context.data.task_id,
      error_code: resolved.settlement.errorCode,
      params: resolved.settlement.params
    });
  }
  return null;
}
