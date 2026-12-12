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
import { ReviewAutoRequestedV1Schema } from "../domain/auto-review-events.ts";
import type { ReviewAutoRequestedV1 } from "../domain/auto-review-events.ts";
import {
  classifyReviewSettlement,
  parseAutoReviewRequestEvent,
  validAutoReviewCause,
  sameReviewId
} from "../domain/auto-review-settlement.ts";
import { DomainError } from "../errors.ts";
import type { AutoReviewWorkItem } from "../repositories/auto-review-scan-repository.ts";
import { computeRequestHash } from "./request-hash.ts";

export { validAutoReviewCause } from "../domain/auto-review-settlement.ts";

const GitRefSchema = PostgresTextSchema.min(7).max(64);
const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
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
  readonly streamId: string;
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

export function autoReviewRequestHash(requestId: string, payload: Readonly<ReviewAutoRequestedV1>): string {
  return computeRequestHash("chapter.review", {
    auto_review_request_id: requestId,
    chapter_revision: payload.chapter_revision,
    git_ref: payload.git_ref,
    round: payload.round,
    review_basis: payload.review_basis
  });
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
    tenantContext: {
      tenantId: item.tenantId.toLowerCase(),
      userId: payload.requested_by_user_id.toLowerCase()
    },
    command: {
      autoReviewRequestId: item.requestId,
      chapterId: payload.chapter_id.toLowerCase(),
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
  if (event?.causeEventId == null) throw notFound();
  const payload = parseAutoReviewRequestEvent(event);
  if (
    payload === null ||
    !sameId(event.tenantId, ctx.tenantId) ||
    requested.idempotencyKey !== autoReviewIdempotencyKey(event.eventId) ||
    !sameId(payload.requested_by_user_id, ctx.userId) ||
    !sameId(payload.chapter_id, requested.chapterId) ||
    payload.chapter_revision !== requested.chapterRevision ||
    payload.git_ref !== requested.gitRef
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
    !validAutoReviewCause(event, cause, payload)
  )
    throw notFound();
  const settlement = classifyReviewSettlement(event, payload, settlements);
  if (settlement.kind === "invalid") throw notFound();
  if (settlement.kind === "none") {
    if (
      chapter.status !== "REVIEWING" ||
      chapter.revision !== payload.chapter_revision ||
      chapter.gitRef !== payload.git_ref
    )
      throw notFound();
    // 领取时已持章节锁。与详情使用同一归属查询，避免按 ID 单查绕过跨物理流冲突。
    const latest = await tx.autoReviewProjection.findLatestRequest(chapter);
    if (latest === "ambiguous" || latest?.streamId !== event.streamId || latest.projectId !== event.projectId)
      throw notFound();
  }
  const resolvedSettlement = settlement.kind === "none" ? null : settlement;
  // UUID 用于业务查询；物理流名及用于幂等校验的冻结载荷保留事件原值。
  freezeSnapshot(payload);
  if (resolvedSettlement?.kind === "failed") freezeSnapshot(resolvedSettlement.params);
  return Object.freeze({
    requestId: event.eventId,
    streamId: event.streamId,
    projectId: event.projectId,
    chapterId: payload.chapter_id.toLowerCase(),
    userId: payload.requested_by_user_id.toLowerCase(),
    payload,
    settlement: resolvedSettlement === null ? null : Object.freeze(resolvedSettlement),
    idempotencyKey: requested.idempotencyKey,
    requestHash: autoReviewRequestHash(event.eventId, payload)
  });
}
