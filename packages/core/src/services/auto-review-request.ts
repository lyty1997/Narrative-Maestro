/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户边界解析自动审核事件并生成唯一的请求身份与冻结基线。
 */

import { z } from "zod";

import { PostgresTextSchema, UuidSchema } from "@narrative-maestro/shared";
import type { ErrorCode, ErrorParams } from "@narrative-maestro/shared";

import type { TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import {
  ChapterReviewResubmittedV1Schema,
  ReviewAutoRequestedV1Schema
} from "../domain/auto-review-events.ts";
import type { ReviewAutoRequestedV1 } from "../domain/auto-review-events.ts";
import {
  classifyReviewSettlement,
  isReviewChapterEvent,
  sameReviewId
} from "../domain/auto-review-settlement.ts";
import { DomainError } from "../errors.ts";
import type { AutoReviewEventRecord } from "../repositories/eventstore-repository.ts";
import type { AutoReviewWorkItem } from "../repositories/auto-review-scan-repository.ts";
import { computeRequestHash } from "./request-hash.ts";

const GitRefSchema = PostgresTextSchema.min(7).max(64);
const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
const BaseCauseSchema = {
  git_ref: GitRefSchema,
  content_hash: z.string().regex(/^[a-f0-9]{64}$/u),
  // 正文长度差可为负数；恢复复用时为 null。三种 source 共用同一事实语义。
  change_size: z.number().nullable()
};
const GeneratedCauseSchema = z
  .object({
    ...BaseCauseSchema,
    task_id: UuidSchema,
    rule_id: UuidSchema,
    rule_revision: RevisionSchema,
    base_git_ref: GitRefSchema.nullable()
  })
  .strict();
const PublishedCauseSchema = z
  .object({
    ...BaseCauseSchema,
    idempotency_key: PostgresTextSchema.min(1),
    commit_message: PostgresTextSchema.min(1)
  })
  .strict();
const RevertedCauseSchema = PublishedCauseSchema.extend({
  target_sha: GitRefSchema,
  from_git_ref: GitRefSchema.nullable()
}).strict();

const ResolveInputSchema = z
  .object({
    requestId: UuidSchema,
    chapterId: UuidSchema,
    chapterRevision: RevisionSchema,
    gitRef: GitRefSchema,
    round: z.literal("textual"),
    idempotencyKey: z.string().min(1)
  })
  .strict();

export type ResolveAutoReviewInput = z.infer<typeof ResolveInputSchema>;

export interface ResolvedAutoReviewRequest {
  readonly requestId: string;
  readonly projectId: string;
  readonly chapterId: string;
  readonly userId: string;
  readonly payload: Readonly<ReviewAutoRequestedV1>;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly settlement:
    | { readonly kind: "report"; readonly taskId: string; readonly reportId: string }
    | {
        readonly kind: "failed";
        readonly taskId: string;
        readonly errorCode: ErrorCode;
        readonly params: ErrorParams;
      }
    | null;
}

function notFound(): DomainError {
  return new DomainError("review.auto_request_not_found");
}

const sameId = sameReviewId;
const eventChapter = isReviewChapterEvent;

function freezeSnapshot(value: unknown): void {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || Object.isFrozen(current)) continue;
    for (const child of Object.values(current)) pending.push(child);
    Object.freeze(current);
  }
}

export function autoReviewIdempotencyKey(requestId: string): string {
  if (!UuidSchema.safeParse(requestId).success || requestId !== requestId.toLowerCase()) throw notFound();
  return `chapter.review:${requestId}`;
}

/** 将 system 扫描或按 ID 唤醒得到的同一工作项转为受控 Reviewer 调用；业务权限仍由 resolver 复核。 */
export function autoReviewWorkItemToDispatch(item: Readonly<AutoReviewWorkItem>): {
  readonly tenantContext: TenantContext;
  readonly command: {
    readonly autoReviewRequestId: string;
    readonly chapterId: string;
    readonly chapterRevision: number;
    readonly gitRef: string;
    readonly round: "textual";
  };
  readonly commandContext: { readonly operationType: "chapter.review"; readonly idempotencyKey: string };
} {
  const parsed = ReviewAutoRequestedV1Schema.safeParse(item.payload);
  if (
    !parsed.success ||
    !UuidSchema.safeParse(item.tenantId).success ||
    !UuidSchema.safeParse(item.projectId).success ||
    !sameId(item.chapterId, parsed.data.chapter_id) ||
    !sameId(item.userId, parsed.data.requested_by_user_id)
  )
    throw notFound();
  const payload = parsed.data;
  return {
    tenantContext: { tenantId: item.tenantId, userId: payload.requested_by_user_id },
    command: {
      autoReviewRequestId: item.requestId,
      chapterId: payload.chapter_id,
      chapterRevision: payload.chapter_revision,
      gitRef: payload.git_ref,
      round: payload.round
    },
    commandContext: {
      operationType: "chapter.review",
      idempotencyKey: autoReviewIdempotencyKey(item.requestId)
    }
  };
}

function validCause(
  request: Readonly<AutoReviewEventRecord>,
  cause: Readonly<AutoReviewEventRecord>,
  payload: Readonly<ReviewAutoRequestedV1>
): boolean {
  if (
    cause.kindVersion !== 1 ||
    !sameId(cause.tenantId, request.tenantId) ||
    !sameId(cause.projectId, request.projectId) ||
    !eventChapter(cause, payload.chapter_id) ||
    cause.streamRevision >= request.streamRevision ||
    cause.gitRef !== payload.git_ref ||
    !sameId(cause.actorId, payload.requested_by_user_id)
  )
    return false;
  if (payload.source === "writer_generated") {
    const parsed = GeneratedCauseSchema.safeParse(cause.payload);
    return (
      cause.kind === "chapter.generated" &&
      cause.actorType === "writer" &&
      parsed.success &&
      parsed.data.git_ref === payload.git_ref &&
      sameId(parsed.data.rule_id, payload.review_basis.rule_id) &&
      parsed.data.rule_revision === payload.review_basis.rule_revision
    );
  }
  if (cause.kind === "chapter.review_resubmitted") {
    const parsed = ChapterReviewResubmittedV1Schema.safeParse(cause.payload);
    return (
      cause.actorType === "user" &&
      parsed.success &&
      parsed.data.source === payload.source &&
      parsed.data.git_ref === payload.git_ref &&
      sameId(parsed.data.chapter_id, payload.chapter_id)
    );
  }
  const parsed =
    payload.source === "author_publish"
      ? PublishedCauseSchema.safeParse(cause.payload)
      : RevertedCauseSchema.safeParse(cause.payload);
  const operationPrefix = payload.source === "author_publish" ? "chapter.publish:" : "chapter.revert:";
  return (
    cause.kind === (payload.source === "author_publish" ? "chapter.published" : "chapter.reverted") &&
    cause.actorType === "user" &&
    parsed.success &&
    parsed.data.git_ref === payload.git_ref &&
    parsed.data.idempotency_key.startsWith(operationPrefix) &&
    UuidSchema.safeParse(parsed.data.idempotency_key.slice(operationPrefix.length)).success
  );
}

/** 请求、来源与成员都在同一 RLS 事务复核；不会读取 current Rule 来替代历史快照。 */
export async function resolveAutoReviewRequest(
  ctx: Readonly<TenantContext>,
  tx: TenantDb,
  input: Readonly<ResolveAutoReviewInput>
): Promise<ResolvedAutoReviewRequest> {
  const parsedInput = ResolveInputSchema.safeParse(input);
  if (!parsedInput.success) throw notFound();
  const requested = parsedInput.data;
  const event = await tx.eventStore.findAutoReviewEventById(requested.requestId);
  if (
    event?.kind !== "review.auto_requested" ||
    event.kindVersion !== 1 ||
    event.actorType !== "system" ||
    event.actorId !== null ||
    event.causeEventId === null ||
    !sameId(event.tenantId, ctx.tenantId) ||
    !eventChapter(event, requested.chapterId) ||
    requested.idempotencyKey !== autoReviewIdempotencyKey(event.eventId)
  )
    throw notFound();

  const payloadResult = ReviewAutoRequestedV1Schema.safeParse(event.payload);
  if (!payloadResult.success) throw notFound();
  const payload = payloadResult.data;
  if (
    !sameId(payload.requested_by_user_id, ctx.userId) ||
    !sameId(payload.chapter_id, requested.chapterId) ||
    payload.chapter_revision !== requested.chapterRevision ||
    payload.git_ref !== requested.gitRef ||
    event.gitRef !== payload.git_ref
  )
    throw notFound();

  const [member, project, chapter, cause, settlements] = await Promise.all([
    tx.tenantMembers.isCurrentTenantMember(ctx.userId),
    tx.projects.findProjectById(event.projectId),
    tx.chapters.findChapterById(requested.chapterId),
    tx.eventStore.findAutoReviewEventById(event.causeEventId),
    tx.eventStore.listAutoReviewSettlements(event.eventId)
  ]);
  if (
    !member ||
    project?.deletedAt !== null ||
    chapter?.deletedAt !== null ||
    !sameId(project.tenantId, ctx.tenantId) ||
    !sameId(chapter.tenantId, ctx.tenantId) ||
    !sameId(chapter.projectId, event.projectId) ||
    cause === null ||
    !validCause(event, cause, payload)
  )
    throw notFound();
  const settlement = classifyReviewSettlement(event, payload, settlements);
  if (settlement.kind === "invalid") throw notFound();
  // 只有未结算请求需要匹配当前待审核章节；合法终态仍须允许同 key 重放。
  if (
    settlement.kind === "none" &&
    (chapter.status !== "REVIEWING" ||
      chapter.revision !== payload.chapter_revision ||
      chapter.gitRef !== payload.git_ref)
  )
    throw notFound();
  const resolvedSettlement = settlement.kind === "none" ? null : settlement;
  freezeSnapshot(payload);
  if (resolvedSettlement?.kind === "failed") freezeSnapshot(resolvedSettlement.params);
  return Object.freeze({
    requestId: event.eventId,
    projectId: event.projectId,
    chapterId: payload.chapter_id,
    userId: payload.requested_by_user_id,
    payload,
    settlement: resolvedSettlement === null ? null : Object.freeze(resolvedSettlement),
    idempotencyKey: requested.idempotencyKey,
    requestHash: computeRequestHash("chapter.review", {
      auto_review_request_id: event.eventId,
      chapter_revision: payload.chapter_revision,
      git_ref: payload.git_ref,
      round: payload.round,
      review_basis: payload.review_basis
    })
  });
}
