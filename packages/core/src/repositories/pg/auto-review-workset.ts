/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户事务内复核终态并回收扫描工作集。
 */
import { and, eq, inArray } from "drizzle-orm";
import { autoReviewScanWorkset, eventStore, projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { classifyAutoReviewFacts } from "../../domain/auto-review-settlement.ts";
import { autoReviewEventFields } from "./auto-review-event-fields.ts";

export async function reconcileAutoReviewWorkset(
  tx: DbTransaction,
  requestId: string,
  expectedGeneration?: string,
  assertActive: () => void = () => undefined
): Promise<boolean> {
  assertActive();
  const [candidate] = await tx
    .select()
    .from(autoReviewScanWorkset)
    .where(eq(autoReviewScanWorkset.requestId, requestId))
    .limit(1);
  assertActive();
  if (
    candidate === undefined ||
    (expectedGeneration !== undefined && candidate.generation !== expectedGeneration)
  )
    return false;
  const [request] = await tx
    .select(autoReviewEventFields)
    .from(eventStore)
    .where(and(eq(eventStore.eventId, requestId), eq(eventStore.tenantId, candidate.tenantId)))
    .limit(1);
  assertActive();
  if (request === undefined) return false;
  const [cause, settlements, owners] = await Promise.all([
    request.causeEventId === null
      ? Promise.resolve([])
      : tx
          .select(autoReviewEventFields)
          .from(eventStore)
          .where(
            and(eq(eventStore.eventId, request.causeEventId), eq(eventStore.tenantId, candidate.tenantId))
          )
          .limit(1),
    tx
      .select(autoReviewEventFields)
      .from(eventStore)
      .where(
        and(
          eq(eventStore.tenantId, candidate.tenantId),
          eq(eventStore.causeEventId, requestId),
          inArray(eventStore.kind, ["review.report_created", "review.auto_failed"])
        )
      )
      .limit(2),
    tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, request.projectId), eq(projects.tenantId, candidate.tenantId)))
      .limit(1)
  ]);
  assertActive();
  if (classifyAutoReviewFacts(request, cause[0], settlements, owners.length > 0).kind !== "settled")
    return false;
  const removed = await tx
    .delete(autoReviewScanWorkset)
    .where(
      and(
        eq(autoReviewScanWorkset.requestId, requestId),
        eq(autoReviewScanWorkset.tenantId, candidate.tenantId),
        eq(autoReviewScanWorkset.generation, candidate.generation)
      )
    )
    .returning({ requestId: autoReviewScanWorkset.requestId });
  assertActive();
  return removed.length === 1;
}
