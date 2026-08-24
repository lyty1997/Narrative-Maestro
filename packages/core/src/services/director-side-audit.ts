/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持久化 Director 旁路的脱敏 task、LLM、usage 关联与终态审计，不接触问答正文。
 */

import type {
  ContentSafetyBlockedTerm,
  ErrorCode,
  LlmStreamErrorCode,
  UUIDv7
} from "@narrative-maestro/shared";

import type { ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { TenantDb, WithTenantTransaction } from "../db/transaction.ts";
import type { LlmUsageEventRecord } from "../domain/records.ts";
import { ContextSourceContractError } from "./context-orchestrator.ts";
import { sha256Hex } from "./content-hash.ts";

const TASK_EVENT_LIMIT = 256;
const MAX_USAGE_EVENT_IDS = 64;

export interface DirectorSideTaskIdentity {
  readonly projectId: ProjectId;
  readonly sideThreadId: UUIDv7;
  readonly anchorMessageId: UUIDv7;
  readonly anchorSequence: number;
  readonly clientMessageId: UUIDv7;
  readonly taskId: UUIDv7;
  readonly attemptNo: number;
  readonly startedAt: Date;
}

export interface DirectorSideGatewayCompletionEvidence {
  readonly finalCallId: UUIDv7;
  readonly usageEventIds: readonly UUIDv7[];
  readonly totalChunks: number;
}

export interface DirectorSideGatewayFailureEvidence {
  readonly errorKind: LlmStreamErrorCode;
  readonly usageEventIds: readonly UUIDv7[];
  readonly callId?: UUIDv7;
  readonly attemptNo: number;
  readonly retryCount: number;
}

export interface DirectorSideAuditPort {
  taskStarted(
    ctx: TenantContext,
    requestContext: RequestContext,
    task: Readonly<DirectorSideTaskIdentity>
  ): Promise<void>;
  taskCompleted(
    ctx: TenantContext,
    requestContext: RequestContext,
    task: Readonly<DirectorSideTaskIdentity>,
    evidence: Readonly<DirectorSideGatewayCompletionEvidence>,
    durationMs: number
  ): Promise<void>;
  taskFailed(
    ctx: TenantContext,
    requestContext: RequestContext,
    task: Readonly<DirectorSideTaskIdentity>,
    input: Readonly<{
      errorCode: ErrorCode;
      retryable: boolean;
      durationMs: number;
      gatewayCompletion?: DirectorSideGatewayCompletionEvidence;
      gatewayFailure?: DirectorSideGatewayFailureEvidence;
      safetySource?: "chat_input" | "inspiration";
      blockedTerms?: readonly ContentSafetyBlockedTerm[];
    }>
  ): Promise<void>;
  abandonIfUnfinished(
    ctx: TenantContext,
    requestContext: RequestContext,
    task: Readonly<DirectorSideTaskIdentity>
  ): Promise<boolean>;
}

export interface DirectorSideAuditDeps {
  readonly withTenantTransaction: WithTenantTransaction;
}

function streamId(taskId: UUIDv7): string {
  return `agent_task:${taskId}`;
}

function validateUsage(
  rows: readonly LlmUsageEventRecord[],
  ctx: Readonly<TenantContext>,
  projectId: ProjectId,
  taskId: UUIDv7
): void {
  if (rows.length > MAX_USAGE_EVENT_IDS) {
    throw new ContextSourceContractError("Director side usage journal 超过事件引用上限");
  }
  for (const row of rows) {
    if (
      row.tenantId !== ctx.tenantId ||
      row.userId !== ctx.userId ||
      row.projectId !== projectId ||
      row.chapterId !== null ||
      row.taskId !== taskId ||
      row.taskKind !== "director_side_query"
    ) {
      throw new ContextSourceContractError("Director side usage journal 身份不一致");
    }
  }
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function appendCompletion(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  task: Readonly<DirectorSideTaskIdentity>,
  evidence: Readonly<DirectorSideGatewayCompletionEvidence>
): Promise<void> {
  const usage = await tx.usage.listProjectTaskUsage(task.taskId, task.projectId);
  validateUsage(usage, ctx, task.projectId, task.taskId);
  const usageIds = usage.map((row) => row.id);
  const finalUsage = usage.at(-1);
  if (
    finalUsage?.status !== "succeeded" ||
    finalUsage.callId !== evidence.finalCallId ||
    evidence.usageEventIds.length === 0 ||
    !sameIds(usageIds, evidence.usageEventIds) ||
    new Set(usage.map((row) => row.currency)).size !== 1
  ) {
    throw new ContextSourceContractError("Director side Gateway completion 与 usage journal 不一致");
  }
  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: task.projectId,
    streamId: streamId(task.taskId),
    kind: "llm.stream_completed",
    actorType: "director",
    actorId: ctx.userId,
    entityRef: { kind: "agent_task", id: task.taskId },
    payload: {
      task_id: task.taskId,
      final_call_id: evidence.finalCallId,
      usage_event_ids: usageIds,
      total_chunks: evidence.totalChunks,
      total_tokens: usage.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0),
      cost_microunits: usage.reduce((total, row) => total + row.costMicrounits, 0),
      currency: finalUsage.currency,
      completion_status: "succeeded"
    },
    traceId: requestContext.traceId
  });
}

function safetyPayload(
  source: "chat_input" | "inspiration",
  blockedTerms: readonly ContentSafetyBlockedTerm[]
): unknown {
  return {
    source,
    severity: blockedTerms.some((term) => term.severity === "critical") ? "critical" : "warning",
    blocked_terms_summary: blockedTerms.map((term) => ({
      term_hash: sha256Hex(term.term),
      category: term.category,
      severity: term.severity,
      occurrence_count: term.positions.length
    }))
  };
}

async function appendGatewayFailure(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  task: Readonly<DirectorSideTaskIdentity>,
  failure: Readonly<DirectorSideGatewayFailureEvidence>
): Promise<void> {
  const usage = await tx.usage.listProjectTaskUsage(task.taskId, task.projectId);
  validateUsage(usage, ctx, task.projectId, task.taskId);
  const usageIds = usage.map((row) => row.id);
  if (!failure.usageEventIds.every((id) => usageIds.includes(id))) {
    throw new ContextSourceContractError("Director side Gateway failure usage IDs 不一致");
  }
  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: task.projectId,
    streamId: streamId(task.taskId),
    kind: "llm.error_occurred",
    actorType: "director",
    actorId: ctx.userId,
    entityRef: { kind: "agent_task", id: task.taskId },
    payload: {
      task_id: task.taskId,
      ...(failure.callId === undefined ? {} : { call_id: failure.callId }),
      attempt_no: failure.attemptNo,
      usage_event_ids: usageIds,
      error_kind: failure.errorKind,
      retry_count: failure.retryCount,
      usage_available: usageIds.length > 0
    },
    traceId: requestContext.traceId
  });
}

export function createDirectorSideAuditPort(deps: Readonly<DirectorSideAuditDeps>): DirectorSideAuditPort {
  return {
    taskStarted(ctx, requestContext, task) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: task.projectId,
          streamId: streamId(task.taskId),
          kind: "agent.task_started",
          kindVersion: 2,
          actorType: "director",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: task.taskId },
          payload: {
            task_id: task.taskId,
            agent_type: "director",
            task_kind: "director_side_query",
            invocation: {
              side_thread_id: task.sideThreadId,
              anchor_message_id: task.anchorMessageId,
              anchor_sequence: task.anchorSequence,
              client_message_id: task.clientMessageId,
              attempt_no: task.attemptNo
            }
          },
          traceId: requestContext.traceId
        });
      });
    },

    taskCompleted(ctx, requestContext, task, evidence, durationMs) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await appendCompletion(tx, ctx, requestContext, task, evidence);
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: task.projectId,
          streamId: streamId(task.taskId),
          kind: "agent.task_completed",
          actorType: "director",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: task.taskId },
          payload: { task_id: task.taskId, duration_ms: durationMs },
          traceId: requestContext.traceId
        });
      });
    },

    taskFailed(ctx, requestContext, task, input) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        if (input.gatewayCompletion !== undefined) {
          await appendCompletion(tx, ctx, requestContext, task, input.gatewayCompletion);
        }
        if (input.gatewayFailure !== undefined) {
          await appendGatewayFailure(tx, ctx, requestContext, task, input.gatewayFailure);
        }
        if (input.safetySource !== undefined && input.blockedTerms !== undefined) {
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: task.projectId,
            kind: "content_safety.blocked",
            actorType: input.safetySource === "chat_input" ? "user" : "director",
            actorId: ctx.userId,
            entityRef: { kind: "agent_task", id: task.taskId },
            payload: safetyPayload(input.safetySource, input.blockedTerms),
            traceId: requestContext.traceId
          });
        }
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: task.projectId,
          streamId: streamId(task.taskId),
          kind: "agent.task_failed",
          actorType: "director",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: task.taskId },
          payload: {
            task_id: task.taskId,
            error_code: input.errorCode,
            retryable: input.retryable,
            duration_ms: input.durationMs
          },
          traceId: requestContext.traceId
        });
      });
    },

    abandonIfUnfinished(ctx, requestContext, task) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const events = await tx.eventStore.list({
          streamId: streamId(task.taskId),
          limit: TASK_EVENT_LIMIT
        });
        const started = events.filter((event) => event.kind === "agent.task_started");
        const terminal = events.filter((event) =>
          ["agent.task_completed", "agent.task_failed", "agent.task_abandoned"].includes(event.kind)
        );
        if (terminal.length > 1 || started.length > 1) {
          throw new ContextSourceContractError("Director side orphan task 事件基数损坏");
        }
        if (terminal.length === 1 || started.length === 0) return false;
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: task.projectId,
          streamId: streamId(task.taskId),
          kind: "agent.task_abandoned",
          actorType: "director",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: task.taskId },
          payload: { task_id: task.taskId, reason: "side_lease_expired" },
          traceId: requestContext.traceId
        });
        return true;
      });
    }
  };
}
