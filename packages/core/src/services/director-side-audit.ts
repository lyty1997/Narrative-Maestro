/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持久化 Director 旁路的脱敏 task、LLM、usage 关联与终态审计，不接触问答正文。
 */

import type {
  ContentSafetyBlockedSnapshot,
  ErrorCode,
  LlmStreamErrorCode,
  UUIDv7
} from "@narrative-maestro/shared";

import type { ConversationId, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { TenantDb, WithTenantTransaction } from "../db/transaction.ts";
import type { EventStoreRecord, LlmUsageEventRecord } from "../domain/records.ts";
import { ContextSourceContractError } from "./context-orchestrator.ts";
import { sha256Hex } from "./content-hash.ts";
import { jsonValuesEqual } from "./json-semantics.ts";

const TASK_EVENT_LIMIT = 256;
const MAX_USAGE_EVENT_IDS = 64;

class DirectorSideAuditReplayRollback extends Error {
  constructor(readonly result = false) {
    super("Director side audit 已由先行事务收敛");
    this.name = "DirectorSideAuditReplayRollback";
  }
}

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

export interface DirectorSideBlockedInputIdentity {
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly sideThreadId: UUIDv7;
  readonly clientMessageId: UUIDv7;
}

export interface DirectorSideAuditPort {
  inputBlocked(
    ctx: TenantContext,
    requestContext: RequestContext,
    identity: Readonly<DirectorSideBlockedInputIdentity>,
    blockedSnapshot: Readonly<ContentSafetyBlockedSnapshot>
  ): Promise<void>;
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
      blockedSnapshot?: Readonly<ContentSafetyBlockedSnapshot>;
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

function blockedInputStreamId(identity: Readonly<DirectorSideBlockedInputIdentity>): string {
  return `director_side_blocked:${identity.sideThreadId}:${identity.clientMessageId}`;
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
): Promise<EventStoreRecord> {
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
  return tx.eventStore.append({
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
  snapshot: Readonly<ContentSafetyBlockedSnapshot>
): unknown {
  return {
    source,
    severity: snapshot.severity,
    blocked_terms_count: snapshot.blocked_terms_count,
    blocked_terms_truncated: snapshot.blocked_terms_truncated,
    blocked_terms_summary: snapshot.blocked_terms.map((term) => ({
      term_hash: sha256Hex(term.term),
      category: term.category,
      severity: term.severity,
      retained_occurrence_count: term.positions.length
    }))
  };
}

async function appendGatewayFailure(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  task: Readonly<DirectorSideTaskIdentity>,
  failure: Readonly<DirectorSideGatewayFailureEvidence>
): Promise<EventStoreRecord> {
  const usage = await tx.usage.listProjectTaskUsage(task.taskId, task.projectId);
  validateUsage(usage, ctx, task.projectId, task.taskId);
  const usageIds = usage.map((row) => row.id);
  if (!failure.usageEventIds.every((id) => usageIds.includes(id))) {
    throw new ContextSourceContractError("Director side Gateway failure usage IDs 不一致");
  }
  return tx.eventStore.append({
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

function payloadRecord(event: Readonly<EventStoreRecord>): Readonly<Record<string, unknown>> {
  if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) {
    throw new ContextSourceContractError("Director side task event payload 不是对象");
  }
  return Object.fromEntries(Object.entries(event.payload));
}

function assertTaskEventIdentity(event: Readonly<EventStoreRecord>, taskId: UUIDv7): void {
  if (event.entityRef.kind !== "agent_task" || event.entityRef.id !== taskId) {
    throw new ContextSourceContractError("Director side task stream 包含错误 task_id");
  }
  if (
    (event.kind.startsWith("agent.task_") || event.kind.startsWith("llm.")) &&
    payloadRecord(event)["task_id"] !== taskId
  ) {
    throw new ContextSourceContractError("Director side task event payload 包含错误 task_id");
  }
}

async function listTaskEvents(tx: TenantDb, taskId: UUIDv7): Promise<readonly EventStoreRecord[]> {
  const events = await tx.eventStore.list({ streamId: streamId(taskId), limit: TASK_EVENT_LIMIT });
  if (events.length >= TASK_EVENT_LIMIT) {
    throw new ContextSourceContractError("Director side task stream 超过审计基数上限");
  }
  for (const event of events) assertTaskEventIdentity(event, taskId);
  return events;
}

function terminalEvents(events: readonly EventStoreRecord[]): readonly EventStoreRecord[] {
  return events.filter((event) =>
    ["agent.task_completed", "agent.task_failed", "agent.task_abandoned"].includes(event.kind)
  );
}

function assertSingleStarted(events: readonly EventStoreRecord[]): EventStoreRecord {
  const started = events.filter((event) => event.kind === "agent.task_started");
  if (started.length !== 1) {
    throw new ContextSourceContractError("Director side task_started 事件基数损坏");
  }
  const event = started[0];
  if (event === undefined) throw new ContextSourceContractError("Director side task_started 缺失");
  return event;
}

function assertMatchingStarted(
  event: Readonly<EventStoreRecord>,
  task: Readonly<DirectorSideTaskIdentity>
): void {
  const payload = payloadRecord(event);
  const invocationValue = payload["invocation"];
  const invocation =
    typeof invocationValue === "object" && invocationValue !== null && !Array.isArray(invocationValue)
      ? Object.fromEntries(Object.entries(invocationValue))
      : null;
  if (
    payload["agent_type"] !== "director" ||
    payload["task_kind"] !== "director_side_query" ||
    invocation?.["side_thread_id"] !== task.sideThreadId ||
    invocation["anchor_message_id"] !== task.anchorMessageId ||
    invocation["anchor_sequence"] !== task.anchorSequence ||
    invocation["client_message_id"] !== task.clientMessageId ||
    invocation["attempt_no"] !== task.attemptNo
  ) {
    throw new ContextSourceContractError("Director side task_started 重放身份不一致");
  }
}

function assertMatchingFailed(
  event: Readonly<EventStoreRecord>,
  input: Readonly<{ readonly errorCode: ErrorCode; readonly retryable: boolean }>
): void {
  const payload = payloadRecord(event);
  if (payload["error_code"] !== input.errorCode || payload["retryable"] !== input.retryable) {
    throw new ContextSourceContractError("Director side task_failed 重放结果不一致");
  }
}

async function swallowReplayRollback(operation: Promise<void>): Promise<void> {
  try {
    await operation;
  } catch (cause) {
    if (cause instanceof DirectorSideAuditReplayRollback) return;
    throw cause;
  }
}

export function createDirectorSideAuditPort(deps: Readonly<DirectorSideAuditDeps>): DirectorSideAuditPort {
  return {
    inputBlocked(ctx, requestContext, identity, blockedSnapshot) {
      return swallowReplayRollback(
        deps.withTenantTransaction(ctx, async (tx) => {
          const expectedPayload = safetyPayload("chat_input", blockedSnapshot);
          const candidate = await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: identity.projectId,
            streamId: blockedInputStreamId(identity),
            kind: "content_safety.blocked",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "conversation", id: identity.conversationId },
            payload: expectedPayload,
            traceId: requestContext.traceId
          });
          // 候选 append 先持有 logical side input 的独立 stream lock；若先前事务已提交，
          // 回滚候选事件并接受完全相同的脱敏证据，覆盖连接断开后的歧义重试与并发 replay。
          const events = await tx.eventStore.list({
            streamId: blockedInputStreamId(identity),
            limit: 3
          });
          const prior = events.filter((event) => event.eventId !== candidate.eventId);
          if (prior.length > 1) {
            throw new ContextSourceContractError("Director side input safety 审计事件基数损坏");
          }
          const existing = prior[0];
          if (existing === undefined) return;
          if (
            existing.kind !== "content_safety.blocked" ||
            existing.tenantId !== ctx.tenantId ||
            existing.projectId !== identity.projectId ||
            existing.actorType !== "user" ||
            existing.actorId !== ctx.userId ||
            existing.entityRef.kind !== "conversation" ||
            existing.entityRef.id !== identity.conversationId ||
            !jsonValuesEqual(existing.payload, expectedPayload)
          ) {
            throw new ContextSourceContractError("Director side input safety 审计重放身份或结果不一致");
          }
          throw new DirectorSideAuditReplayRollback();
        })
      );
    },

    taskStarted(ctx, requestContext, task) {
      return swallowReplayRollback(
        deps.withTenantTransaction(ctx, async (tx) => {
          // append 先拿到 task stream advisory lock；后续检查与本次候选事件在同一事务内串行。
          const candidate = await tx.eventStore.append({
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
          const events = await listTaskEvents(tx, task.taskId);
          const priorStarted = events.filter(
            (event) => event.kind === "agent.task_started" && event.eventId !== candidate.eventId
          );
          const terminal = terminalEvents(events);
          if (priorStarted.length > 1 || terminal.length > 1) {
            throw new ContextSourceContractError("Director side task_started 事件基数损坏");
          }
          const existing = priorStarted[0];
          if (existing !== undefined) {
            assertMatchingStarted(existing, task);
            // 通过回滚撤销本次候选 append，把歧义提交重试收敛为 exactly-once。
            throw new DirectorSideAuditReplayRollback();
          }
          if (terminal.length !== 0) {
            throw new ContextSourceContractError("Director side task 终态早于 task_started");
          }
        })
      );
    },

    taskCompleted(ctx, requestContext, task, evidence, durationMs) {
      return swallowReplayRollback(
        deps.withTenantTransaction(ctx, async (tx) => {
          // completion evidence 的 append 先锁住流；若先前事务已提交，本事务整体回滚。
          await appendCompletion(tx, ctx, requestContext, task, evidence);
          const events = await listTaskEvents(tx, task.taskId);
          assertSingleStarted(events);
          const terminal = terminalEvents(events);
          if (terminal.length > 1) {
            throw new ContextSourceContractError("Director side task terminal 事件基数损坏");
          }
          const existing = terminal[0];
          if (existing?.kind === "agent.task_completed") {
            throw new DirectorSideAuditReplayRollback();
          }
          if (existing !== undefined) {
            throw new ContextSourceContractError("Director side completed 与已有终态冲突");
          }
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
        })
      );
    },

    taskFailed(ctx, requestContext, task, input) {
      if (input.gatewayCompletion !== undefined && input.gatewayFailure !== undefined) {
        return Promise.reject(
          new ContextSourceContractError("Director side failed audit 不能同时携带 Gateway 成功与失败证据")
        );
      }
      if ((input.safetySource === undefined) !== (input.blockedSnapshot === undefined)) {
        return Promise.reject(
          new ContextSourceContractError(
            "Director side content safety audit 的 source 与 remediation snapshot 必须成对存在"
          )
        );
      }
      return swallowReplayRollback(
        deps.withTenantTransaction(ctx, async (tx) => {
          let candidateTerminal: EventStoreRecord | undefined;
          let safetyAppended = false;
          if (input.gatewayCompletion !== undefined) {
            await appendCompletion(tx, ctx, requestContext, task, input.gatewayCompletion);
          } else if (input.gatewayFailure !== undefined) {
            await appendGatewayFailure(tx, ctx, requestContext, task, input.gatewayFailure);
          } else if (input.safetySource !== undefined && input.blockedSnapshot !== undefined) {
            await tx.eventStore.append({
              tenantId: ctx.tenantId,
              projectId: task.projectId,
              streamId: streamId(task.taskId),
              kind: "content_safety.blocked",
              actorType: input.safetySource === "chat_input" ? "user" : "director",
              actorId: ctx.userId,
              entityRef: { kind: "agent_task", id: task.taskId },
              payload: safetyPayload(input.safetySource, input.blockedSnapshot),
              traceId: requestContext.traceId
            });
            safetyAppended = true;
          } else {
            candidateTerminal = await tx.eventStore.append({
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
          }

          const events = await listTaskEvents(tx, task.taskId);
          assertSingleStarted(events);
          const terminal = terminalEvents(events).filter(
            (event) => event.eventId !== candidateTerminal?.eventId
          );
          if (terminal.length > 1) {
            throw new ContextSourceContractError("Director side task terminal 事件基数损坏");
          }
          const existing = terminal[0];
          if (existing?.kind === "agent.task_failed") {
            assertMatchingFailed(existing, input);
            throw new DirectorSideAuditReplayRollback();
          }
          if (existing !== undefined) {
            throw new ContextSourceContractError("Director side failed 与已有终态冲突");
          }

          if (!safetyAppended && input.safetySource !== undefined && input.blockedSnapshot !== undefined) {
            await tx.eventStore.append({
              tenantId: ctx.tenantId,
              projectId: task.projectId,
              streamId: streamId(task.taskId),
              kind: "content_safety.blocked",
              actorType: input.safetySource === "chat_input" ? "user" : "director",
              actorId: ctx.userId,
              entityRef: { kind: "agent_task", id: task.taskId },
              payload: safetyPayload(input.safetySource, input.blockedSnapshot),
              traceId: requestContext.traceId
            });
          }
          if (candidateTerminal === undefined) {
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
          }
        })
      );
    },

    async abandonIfUnfinished(ctx, requestContext, task) {
      try {
        return await deps.withTenantTransaction(ctx, async (tx) => {
          // 候选 terminal append 先串行化同 task 的所有孤儿恢复者；无需转移时整个事务回滚。
          const candidate = await tx.eventStore.append({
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
          const events = await listTaskEvents(tx, task.taskId);
          const started = events.filter((event) => event.kind === "agent.task_started");
          const priorTerminal = terminalEvents(events).filter((event) => event.eventId !== candidate.eventId);
          if (priorTerminal.length > 1 || started.length > 1) {
            throw new ContextSourceContractError("Director side orphan task 事件基数损坏");
          }
          if (priorTerminal.length === 1 || started.length === 0) {
            throw new DirectorSideAuditReplayRollback(false);
          }
          return true;
        });
      } catch (cause) {
        if (cause instanceof DirectorSideAuditReplayRollback) return cause.result;
        throw cause;
      }
    }
  };
}
