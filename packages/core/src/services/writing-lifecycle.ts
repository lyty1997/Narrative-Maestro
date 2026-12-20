/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把候选结果、计量凭据与任务事件留在同一条任务流中。
 */

import type { LlmUsageEventRecord } from "../domain/records.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { WritingAttempt, WritingCompletion, WritingTask } from "../repositories/writing-attempts.ts";
import { WritingError, type WritingOutput } from "./writing-context.ts";

function event(task: WritingTask) {
  return {
    tenantId: task.tenantId,
    projectId: task.projectId,
    actorType: "writer",
    actorId: task.userId,
    streamId: `agent_task:${task.writerTaskId}`,
    entityRef: { kind: "agent_task", id: task.writerTaskId },
    traceId: task.traceId
  } as const;
}
export async function startWriting(tx: TenantDb, task: WritingTask): Promise<void> {
  await tx.eventStore.append({
    ...event(task),
    kind: "agent.task_started",
    payload: { task_id: task.writerTaskId, agent_type: "writer", task_kind: "writer_proposal" }
  });
}
export async function failWriting(tx: TenantDb, task: WritingTask, code: string): Promise<void> {
  await tx.eventStore.append({
    ...event(task),
    kind: "agent.task_failed",
    payload: {
      task_id: task.writerTaskId,
      error_code: code,
      retryable: false,
      duration_ms: Math.max(0, Date.now() - task.createdAt.getTime())
    }
  });
}
export async function recordFailure(
  tx: TenantDb,
  task: WritingTask,
  attempt: WritingAttempt | null,
  code: string,
  expired = false
): Promise<boolean> {
  const physical = attempt?.generation === task.generation ? attempt : null;
  const status =
    physical && !physical.usageId
      ? "outcome_unknown"
      : code === "director.turn_superseded"
        ? "superseded"
        : "failed";
  if (physical)
    await tx.eventStore.append({
      ...event(task),
      kind: "llm.error_occurred",
      payload: {
        task_id: task.writerTaskId,
        call_id: physical.callId,
        attempt_no: physical.attemptNo,
        usage_event_ids: physical.usageId ? [physical.usageId] : [],
        error_kind: code,
        retry_count: physical.attemptNo - 1,
        usage_available: physical.usageId !== null
      }
    });
  if (status !== "outcome_unknown") await failWriting(tx, task, code);
  if (!(await tx.writingAttempts.finish(task, { status, text: null, failureCode: code }, expired)))
    throw new WritingError("writer.lease_lost");
  return true;
}

export async function settledWritingUsage(
  tx: TenantDb,
  task: WritingTask
): Promise<LlmUsageEventRecord | null> {
  const a = await tx.writingAttempts.latest(task.writerTaskId);
  if (
    a?.generation !== task.generation ||
    a.writerTaskId !== task.writerTaskId ||
    !a.responseSeen ||
    a.unexecutedReceipt !== null ||
    !a.usageId ||
    a.finishReason !== "stop"
  )
    return null;
  const usage = await tx.usage.listTaskUsage(task.writerTaskId, task.chapterId);
  const [u] = usage;
  if (
    !u ||
    usage.length !== 1 ||
    u.id !== a.usageId ||
    u.callId !== a.callId ||
    u.status !== "succeeded" ||
    u.taskKind !== "writer_proposal" ||
    u.taskId !== task.writerTaskId ||
    u.userId !== task.userId ||
    u.projectId !== task.projectId ||
    u.chapterId !== task.chapterId ||
    u.tenantId !== task.tenantId ||
    u.traceId !== task.traceId
  )
    return null;
  return u;
}

export function writingStreamReceipt(u: LlmUsageEventRecord, chunks: number): Record<string, unknown> {
  return {
    task_id: u.taskId,
    final_call_id: u.callId,
    usage_event_ids: [u.id],
    total_chunks: chunks,
    total_tokens: u.inputTokens + u.outputTokens,
    cost_microunits: u.costMicrounits,
    currency: u.currency,
    completion_status: "succeeded"
  };
}

export async function completeWriting(
  tx: TenantDb,
  task: WritingTask,
  output: WritingOutput,
  mode: "apply" | "compare" | "none",
  assertLease: () => Promise<void>
): Promise<void> {
  const u = await settledWritingUsage(tx, task);
  if (
    u?.id !== output.usageId ||
    u.callId !== output.callId ||
    !Number.isSafeInteger(output.chunks) ||
    output.chunks < 1
  )
    throw new WritingError("llm.provider_protocol_error");
  await tx.eventStore.append({
    ...event(task),
    kind: "llm.stream_completed",
    payload: writingStreamReceipt(u, output.chunks)
  });
  const completion: WritingCompletion =
    mode === "none"
      ? { status: "superseded", text: null, failureCode: "director.turn_superseded" }
      : { status: mode === "apply" ? "ready" : "superseded", text: output.text, failureCode: null };
  if (completion.failureCode !== null) await failWriting(tx, task, completion.failureCode);
  else
    await tx.eventStore.append({
      ...event(task),
      kind: "agent.task_completed",
      payload: {
        task_id: task.writerTaskId,
        duration_ms: Math.max(0, Date.now() - task.createdAt.getTime())
      }
    });
  // 与正文同一事务，若追加事件期间失权连同事件一起回滚。
  await assertLease();
  if (!(await tx.writingAttempts.finish(task, completion))) throw new WritingError("writer.lease_lost");
}
