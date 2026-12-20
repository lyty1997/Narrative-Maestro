/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原作者、完整交回和实时依据决定能否读取或采纳同一份写作结果。
 */

import { z } from "zod";
import { WriterStreamErrorCodeSchema, type WriterStreamErrorCode } from "@narrative-maestro/shared";
import type { TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { WritingTask } from "../repositories/writing-attempts.ts";
import type { WritingPlan } from "../domain/director-writing.ts";
import { DomainError } from "../errors.ts";
import { parseContentSafetyResult, type ContentSafetyService } from "./content-safety-service.ts";
import { storedWritingPlan } from "./director-planning.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import { completeWritingText } from "./writing-context.ts";
import { writingUse, type WritingSources } from "./writing-basis.ts";
import { settledWritingUsage, writingStreamReceipt } from "./writing-lifecycle.ts";

type WritingIdentity = Pick<WritingTask, "id" | "chapterId" | "action" | "basis">;
export type WritingView = WritingIdentity &
  (
    | { readonly usageMode: "none"; readonly status: "queued" | "running" | "outcome_unknown" | "superseded" }
    | { readonly usageMode: "none"; readonly status: "failed"; readonly errorCode: WriterStreamErrorCode }
    | ({ readonly text: string; readonly plan: WritingPlan } & (
        | { readonly usageMode: "apply"; readonly status: "ready" }
        | { readonly usageMode: "compare"; readonly status: "superseded" }
      ))
  );

const chunks = z.object({ total_chunks: z.number().int().positive() });
const completed = z.object({ task_id: z.string(), duration_ms: z.number().int().nonnegative() });

// 有结算记录时仍可能失权。交回必须在同一任务流留下匹配的完整事件，不能从已经扣费推断成功。
async function verifiedCompletion(tx: TenantDb, task: WritingTask): Promise<boolean> {
  const u = await settledWritingUsage(tx, task);
  if (!u) return false;
  const events = await tx.eventStore.list({
    entityRef: { kind: "agent_task", id: task.writerTaskId },
    kind: ["agent.task_started", "llm.stream_completed", "agent.task_completed", "agent.task_failed"],
    limit: 4
  });
  if (
    events.length !== 3 ||
    events.some(
      (e) =>
        e.tenantId !== task.tenantId ||
        e.projectId !== task.projectId ||
        e.traceId !== task.traceId ||
        e.actorType !== "writer" ||
        e.actorId !== task.userId ||
        e.entityRef.kind !== "agent_task" ||
        e.entityRef.id !== task.writerTaskId ||
        e.kindVersion !== 1
    )
  )
    return false;
  const [start, stream, end] = [...events].sort((a, b) => a.streamRevision - b.streamRevision);
  if (
    start?.kind !== "agent.task_started" ||
    stream?.kind !== "llm.stream_completed" ||
    end?.kind !== "agent.task_completed"
  )
    return false;
  const seen = chunks.safeParse(stream.payload);
  return (
    seen.success &&
    jsonValuesEqual(start.payload, {
      task_id: task.writerTaskId,
      agent_type: "writer",
      task_kind: "writer_proposal"
    }) &&
    jsonValuesEqual(stream.payload, writingStreamReceipt(u, seen.data.total_chunks)) &&
    completed.safeParse(end.payload).data?.task_id === task.writerTaskId
  );
}

export async function readWriting(
  tx: TenantDb,
  ctx: TenantContext,
  target: Readonly<{ id: string; projectId: string }>,
  deps: Readonly<{ writingSources?: WritingSources; contentSafetyService: ContentSafetyService }>,
  check: "snapshot" | "delivery"
): Promise<WritingView> {
  const task = await tx.writingAttempts.find(target);
  if (
    task?.tenantId !== ctx.tenantId ||
    task.userId !== ctx.userId ||
    task.chapterId !== task.basis.workspace.chapterId.toLowerCase() ||
    task.action !== task.basis.action ||
    !(await tx.tenantMembers.isCurrentTenantMember(ctx.userId))
  )
    throw new DomainError("director.writing_not_found");
  const { id, chapterId, action, basis, status, resultText, question, projectId } = task;
  const base = { id, chapterId, action, basis };
  const failed = (errorCode: WriterStreamErrorCode): WritingView => ({
    ...base,
    status: "failed",
    usageMode: "none",
    errorCode
  });
  if (status === "failed")
    return failed(WriterStreamErrorCodeSchema.safeParse(task.failureCode).data ?? "system.unknown");
  if (status !== "ready" && status !== "superseded") return { ...base, status, usageMode: "none" };
  const stale = { ...base, status: "superseded", usageMode: "none" } as const;
  if (status === "superseded" && resultText === null) return stale;
  const plan = storedWritingPlan.safeParse(task.plan);
  if (
    resultText === null ||
    task.failureCode !== null ||
    !completeWritingText(resultText) ||
    !plan.success ||
    !(await verifiedCompletion(tx, task))
  )
    return failed("llm.provider_protocol_error");
  if (!deps.writingSources) throw new DomainError("system.dependency_unavailable");
  const mode = await writingUse(tx, ctx, projectId, question, basis, deps.writingSources, check);
  if (mode === "none" || (mode === "apply" && status !== "ready")) return stale;
  const safety = deps.contentSafetyService;
  if (!parseContentSafetyResult(await safety.check(resultText, "commit")).ok)
    return failed("content_safety.generated_blocked");
  for (const value of [plan.data.outline, plan.data.chapterPlan]) {
    if (value !== undefined && !parseContentSafetyResult(await safety.check(value, "inspiration")).ok)
      return failed("content_safety.generated_blocked");
  }
  const visible = { ...base, text: resultText, plan: task.plan };
  return mode === "apply"
    ? { ...visible, status: "ready", usageMode: mode }
    : { ...visible, status: "superseded", usageMode: mode };
}
