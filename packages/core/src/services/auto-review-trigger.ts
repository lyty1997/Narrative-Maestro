/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在业务事务内追加审核请求，并在提交后尽力唤醒协调器。
 */

import type { AutoReviewSource, FrozenReviewBasisV1, UUIDv7 } from "@narrative-maestro/shared";

import type { RequestContext, TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import { ReviewAutoRequestedV1Schema } from "../domain/auto-review-events.ts";
import { isReviewChapterEvent, parseAutoReviewRequestEvent } from "../domain/auto-review-settlement.ts";
import { DomainError } from "../errors.ts";
import type { ChapterRecord, EventStoreRecord } from "../domain/records.ts";

export interface AutoReviewWakeSink {
  wake(requestId: UUIDv7): Promise<void> | void;
}

/** Git 写入前核验历史归属，最终写事务锁住章节后再次调用，以该次结果追加整条送审事件链。 */
export async function reviewSubmissionStream(
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>
): Promise<string> {
  const previous = await tx.autoReviewProjection.findLatestRequest(chapter);
  if (previous === null) return `chapter:${chapter.id.toLowerCase()}`;
  if (
    previous === "ambiguous" ||
    previous.projectId !== chapter.projectId ||
    !isReviewChapterEvent(previous, chapter.id) ||
    !parseAutoReviewRequestEvent(previous)
  )
    throw new DomainError("system.unknown", { message: "自动审核请求的章节流身份不一致" });
  return previous.streamId;
}

export async function appendAutoReviewRequest(args: {
  readonly tx: TenantDb;
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly chapter: Readonly<ChapterRecord>;
  readonly source: AutoReviewSource;
  readonly basis: Readonly<FrozenReviewBasisV1>;
  readonly cause: Pick<EventStoreRecord, "eventId" | "streamId">;
}): Promise<EventStoreRecord> {
  const { tx, ctx, requestContext, chapter, source, basis, cause } = args;
  if (chapter.status !== "REVIEWING" || chapter.gitRef === null) {
    throw new Error("自动审核请求必须绑定 REVIEWING 章节与已提交的 git ref");
  }
  const payload = ReviewAutoRequestedV1Schema.parse({
    chapter_id: chapter.id,
    chapter_revision: chapter.revision,
    git_ref: chapter.gitRef,
    round: "textual",
    source,
    requested_by_user_id: ctx.userId,
    review_basis: basis
  });
  return tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: chapter.projectId,
    kind: "review.auto_requested",
    kindVersion: 1,
    actorType: "system",
    entityRef: { kind: "chapter", id: chapter.id },
    payload,
    causeEventId: cause.eventId,
    streamId: cause.streamId,
    gitRef: chapter.gitRef,
    traceId: requestContext.traceId
  });
}

/** 通知只是延迟优化；事务已提交后任何通知或日志异常都不能篡改成功结果。 */
export async function wakeAutoReviewAfterCommit(
  sink: Readonly<AutoReviewWakeSink> | undefined,
  requestId: UUIDv7,
  onBackgroundError?: (context: string, error: unknown) => void
): Promise<void> {
  if (sink === undefined) return;
  try {
    await sink.wake(requestId);
  } catch (error) {
    try {
      onBackgroundError?.("auto_review.wake", error);
    } catch {
      // 业务事实已经提交；即使错误观察器异常也不能覆盖成功结果。
    }
  }
}
