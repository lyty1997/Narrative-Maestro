/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Director 主会话消息、分段幂等、内部流式计量、持久化 fencing 与显式阶段推进。
 */

import { z } from "zod";

import {
  createUuidV7,
  ERROR_HTTP_STATUS,
  PostgresTextSchema,
  UuidSchema,
  type CurrencyCode,
  type ErrorCode,
  type ErrorParams,
  type LlmCallStatus,
  type LlmProviderFamily,
  type LlmStreamErrorCode,
  type UUIDv7
} from "@narrative-maestro/shared";

import type {
  CommandContext,
  ConversationId,
  ConversationMessageId,
  Page,
  PageQuery,
  ProjectId,
  RequestContext,
  TenantContext
} from "../context.ts";
import type { TenantDb, WithTenantTransaction } from "../db/transaction.ts";
import type { AdvanceProjectStageCommand, CreateDirectorMessageCommand } from "../domain/commands.ts";
import type {
  ConversationMessageRecord,
  ConversationRecord,
  EventStoreRecord,
  LlmUsageEventRecord,
  ProjectRecord
} from "../domain/records.ts";
import {
  ConflictDomainError,
  ContentSafetyDomainError,
  ContentSafetyResultContractError,
  DomainError,
  IdempotencyCommittedResultMismatchError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyOperationContextError,
  IdempotencyResultProjectionError,
  IdempotencyStateTransitionError,
  SnapshotSerializationError
} from "../errors.ts";
import type { IdempotencyBeginResult } from "../repositories/idempotency-repository.ts";
import type { IdempotentOutcome } from "../db/transaction.ts";
import type { AssembledContext, ContextOrchestrator } from "./context-orchestrator.ts";
import { BudgetExceededError, ContextSourceContractError, planningHistory } from "./context-orchestrator.ts";
import {
  appendMessageEvent,
  DirectorLeaseLostError,
  mainTurnGuard,
  type LeaseExecution
} from "./director-turn.ts";
import { sha256Hex } from "./content-hash.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import type { DirectorMainTurnLeaseService } from "./director-main-turn-lease.ts";
import {
  DirectorMainTurnLeaseServiceClosedError,
  DirectorMainTurnLeaseUnavailableError
} from "./director-main-turn-lease.ts";
import { computeRequestHash } from "./request-hash.ts";
import type { GatewayAttemptEvidence } from "./llm-gateway-evidence.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import { readWriting, type WritingView } from "./writing-query.ts";
import { planningInput, planningOutput } from "./director-planning.ts";
import {
  resolveWritingBasis,
  recheckWritingBasis,
  loadWritingMaterials,
  requireWritingTarget,
  type WritingSources
} from "./writing-basis.ts";
import type { WritingBasis, WritingPlan } from "../domain/director-writing.ts";
import type { ToolRegistry } from "./tool-registry.ts";

const mainKinds = ["director_inspiration", "director_planning"] as const;
type MainTaskKind = (typeof mainKinds)[number];
function mainKind(command: Readonly<CreateDirectorMessageCommand>): MainTaskKind {
  return command.workspace ? "director_planning" : "director_inspiration";
}
export type DirectorGatewayTaskKind = MainTaskKind | "director_side_query";
const DIRECTOR_IDEMPOTENCY_TTL_MS = 15 * 60 * 1_000;
const DIRECTOR_EVENT_READ_LIMIT = 10_000;
const DIRECTOR_TASK_EVENT_READ_LIMIT = 256;
const MAX_USAGE_EVENT_IDS = 64;
// M1 Gateway 单次最多产生 2 条物理 attempt；在共享 64 项证据护栏内预留最坏容量。
const DIRECTOR_GATEWAY_METERED_ATTEMPT_RESERVATION = 2;
const DIRECTOR_SETTLEMENT_RETRY_INITIAL_MS = 25;
const DIRECTOR_SETTLEMENT_RETRY_MAX_MS = 1_000;

const DirectorMessageOperationContextV1Schema = z
  .object({
    v: z.literal(1),
    conversation_id: UuidSchema,
    user_message_id: UuidSchema,
    director_message_id: UuidSchema,
    task_id: UuidSchema
  })
  .strict();

export interface DirectorMessageOperationContextV1 {
  readonly v: 1;
  readonly conversation_id: ConversationId;
  readonly user_message_id: ConversationMessageId;
  readonly director_message_id: ConversationMessageId;
  readonly task_id: UUIDv7;
}

const UserMessageEventPayloadSchema = z
  .object({
    conversation_id: UuidSchema,
    message_id: UuidSchema,
    sequence: z.number().int().positive(),
    role: z.literal("user"),
    client_message_id: UuidSchema,
    task_id: UuidSchema,
    content_hash: z.string().regex(/^[0-9a-f]{64}$/),
    char_count: z.number().int().nonnegative()
  })
  .strict();

const DirectorMessageEventPayloadSchema = z
  .object({
    conversation_id: UuidSchema,
    message_id: UuidSchema,
    sequence: z.number().int().positive(),
    role: z.literal("director"),
    task_id: UuidSchema,
    reply_to_message_id: UuidSchema,
    content_hash: z.string().regex(/^[0-9a-f]{64}$/),
    char_count: z.number().int().nonnegative()
  })
  .strict();

const AgentTaskStartedPayloadSchema = z
  .object({
    task_id: UuidSchema,
    agent_type: z.literal("director"),
    task_kind: z.enum(mainKinds)
  })
  .strict();

const AgentTaskCompletedPayloadSchema = z
  .object({ task_id: UuidSchema, duration_ms: z.number().int().nonnegative() })
  .strict();

const AgentTaskFailedPayloadSchema = z
  .object({
    task_id: UuidSchema,
    error_code: z.string().min(1),
    retryable: z.boolean(),
    duration_ms: z.number().int().nonnegative()
  })
  .strict();

const LlmStreamCompletedPayloadSchema = z
  .object({
    task_id: UuidSchema,
    final_call_id: UuidSchema,
    usage_event_ids: z.array(UuidSchema).min(1).max(MAX_USAGE_EVENT_IDS),
    total_chunks: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    cost_microunits: z.number().int().nonnegative(),
    currency: z.string().min(1),
    completion_status: z.literal("succeeded")
  })
  .strict();

export interface DirectorGatewayBudgetPlan {
  readonly model: string;
  readonly inputBudgetTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
}

export interface DirectorGatewayUsageAttempt {
  readonly callId: UUIDv7;
  readonly usageEventId: UUIDv7;
  readonly attemptNo: number;
  readonly attemptStatus: LlmCallStatus;
  readonly providerFamily: LlmProviderFamily;
  readonly modelUsed: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheCreationTokens: number;
  readonly costMicrounits: number;
  readonly currency: CurrencyCode;
}

export type DirectorGatewayStreamEvent =
  | { readonly type: "content"; readonly text: string; readonly contentOffset: number }
  | { readonly type: "thinking"; readonly text: string; readonly redacted: boolean }
  | {
      readonly type: "progress";
      readonly stage: "calling_provider" | "streaming";
      readonly attemptNo: number;
    }
  | { readonly type: "usage"; readonly attempt: DirectorGatewayUsageAttempt };

export interface DirectorGatewayStreamResult {
  readonly content: string;
  readonly finalAttempt: GatewayAttemptEvidence;
  readonly usageEventIds: readonly UUIDv7[];
}

export type DirectorGatewayFailureAttempt = GatewayAttemptEvidence;

export interface DirectorLlmGatewayPort {
  planCall(input: { readonly taskKind: DirectorGatewayTaskKind }): DirectorGatewayBudgetPlan;
  callStream(
    meterContext: {
      readonly tenantId: string;
      readonly userId: string;
      readonly projectId: string;
      readonly chapterId: null;
    },
    request: {
      readonly taskId: UUIDv7;
      readonly taskKind: DirectorGatewayTaskKind;
      readonly model?: string;
      readonly messages: AssembledContext["messages"];
      readonly inputTokensEstimate: number;
      readonly maxOutputTokens: number;
      readonly traceId: UUIDv7;
    },
    observer: { readonly onEvent: (event: DirectorGatewayStreamEvent) => void | Promise<void> },
    options: { readonly executionSignal: AbortSignal }
  ): Promise<DirectorGatewayStreamResult>;
}

export class DirectorGatewayError extends Error {
  constructor(
    readonly code: LlmStreamErrorCode,
    readonly retryable: boolean,
    readonly params: ErrorParams,
    readonly usageEventIds: readonly UUIDv7[],
    readonly attempt: DirectorGatewayFailureAttempt | null,
    cause?: unknown
  ) {
    super(`Director Gateway 调用失败：${code}`, cause === undefined ? undefined : { cause });
    this.name = "DirectorGatewayError";
  }
}

export interface DirectorQuotaPreflight {
  assertAllowed(
    ctx: TenantContext,
    input: { readonly projectId: ProjectId },
    options?: Readonly<{ readonly executionSignal?: AbortSignal }>
  ): Promise<void>;
}

export interface DirectorTurnResult {
  readonly userMessage: ConversationMessageRecord;
  readonly assistantMessage: ConversationMessageRecord;
  readonly taskId: UUIDv7;
}

interface DirectorReplayOutcome {
  readonly replayed: true;
  /** 直接来自幂等记录/CAS，不能从 HTTP 状态码推断。 */
  readonly replayStatus: "succeeded" | "failed_final";
  readonly responseStatus: number;
  readonly responseBody: unknown;
}
export type DirectorMessageOutcome =
  { readonly replayed: false; readonly result: DirectorTurnResult } | DirectorReplayOutcome;

export interface DirectorService {
  getWriting(ctx: TenantContext, projectId: ProjectId, writingId: string): Promise<WritingView>;
  listMessages(
    ctx: TenantContext,
    projectId: ProjectId,
    query: PageQuery
  ): Promise<Page<ConversationMessageRecord>>;
  createMessage(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<CreateDirectorMessageCommand>,
    commandContext: Readonly<CommandContext>
  ): Promise<DirectorMessageOutcome>;
  advanceStage(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<AdvanceProjectStageCommand>,
    commandContext: Readonly<CommandContext>
  ): Promise<IdempotentOutcome<ProjectRecord>>;
  close(): Promise<void>;
}

export interface DirectorServiceDeps {
  readonly writingSources?: WritingSources;
  readonly onWritingQueued?: () => void;
  readonly withTenantTransaction: WithTenantTransaction;
  readonly contextOrchestrator: ContextOrchestrator;
  readonly gateway: DirectorLlmGatewayPort;
  readonly quotaPreflight: DirectorQuotaPreflight;
  readonly leaseService: DirectorMainTurnLeaseService;
  readonly contentSafetyService: ContentSafetyService;
  readonly toolRegistry: ToolRegistry;
  readonly toDirectorSnapshot: (result: Readonly<DirectorTurnResult>) => unknown;
  readonly toProjectSnapshot: (project: Readonly<ProjectRecord>) => unknown;
  readonly createTaskId?: () => UUIDv7;
  readonly createMessageId?: () => UUIDv7;
  readonly clock?: { readonly now: () => Date };
  readonly onBackgroundError?: (context: string, error: unknown) => void;
}

interface MainConversationSnapshot {
  readonly project: ProjectRecord;
  readonly conversation: ConversationRecord;
}

type TurnRecoveryState =
  | { readonly kind: "fresh" }
  | { readonly kind: "anchor"; readonly userMessage: ConversationMessageRecord }
  | { readonly kind: "success"; readonly result: DirectorTurnResult }
  | { readonly kind: "superseded" };

interface FrozenFailure {
  readonly final: boolean;
  readonly errorCode: ErrorCode;
  readonly httpStatus: number;
  readonly params: ErrorParams;
  readonly responseBody: unknown;
}

interface DirectorGatewayCompletionEvidence {
  readonly finalCallId: UUIDv7;
  readonly usageEventIds: readonly UUIDv7[];
  readonly totalChunks: number;
}

interface FailureSettlementContext {
  readonly taskKind?: MainTaskKind;
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly recordId: string;
  readonly taskId?: UUIDv7;
  readonly gatewayCompletion?: DirectorGatewayCompletionEvidence;
  readonly taskStartedAt: Date;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function taskStreamId(taskId: UUIDv7): string {
  return `agent_task:${taskId}`;
}

function contentSafetyAuditPayload(
  source: "chat_input" | "inspiration",
  error: Readonly<ContentSafetyDomainError>
): unknown {
  return {
    source,
    severity: error.severity,
    blocked_terms_count: error.blockedTermsCount,
    blocked_terms_truncated: error.blockedTermsTruncated,
    blocked_terms_summary: error.blockedTerms.map((term) => ({
      term_hash: sha256Hex(term.term),
      category: term.category,
      severity: term.severity,
      retained_occurrence_count: term.positions.length
    }))
  };
}

function exactUserMessage(
  message: Readonly<ConversationMessageRecord>,
  ctx: Readonly<TenantContext>,
  command: Readonly<CreateDirectorMessageCommand>,
  operation: Readonly<DirectorMessageOperationContextV1>
): boolean {
  return (
    message.id === operation.user_message_id &&
    message.tenantId === ctx.tenantId &&
    message.projectId === command.projectId &&
    message.conversationId === operation.conversation_id &&
    message.role === "user" &&
    message.content === command.content &&
    jsonValuesEqual(message.workspaceContext?.workspace ?? null, command.workspace ?? null) &&
    message.taskId === operation.task_id &&
    message.replyToMessageId === null
  );
}

function exactDirectorMessage(
  message: Readonly<ConversationMessageRecord>,
  ctx: Readonly<TenantContext>,
  command: Readonly<CreateDirectorMessageCommand>,
  operation: Readonly<DirectorMessageOperationContextV1>
): boolean {
  return (
    message.id === operation.director_message_id &&
    message.tenantId === ctx.tenantId &&
    message.projectId === command.projectId &&
    message.conversationId === operation.conversation_id &&
    message.role === "director" &&
    message.taskId === operation.task_id &&
    message.replyToMessageId === operation.user_message_id
  );
}

function matchingEvent<T>(
  events: readonly EventStoreRecord[],
  kind: string,
  schema: z.ZodType<T>,
  predicate: (payload: T) => boolean
): readonly EventStoreRecord[] {
  return events.filter((event) => {
    if (event.kind !== kind) return false;
    const parsed = schema.safeParse(event.payload);
    return parsed.success && predicate(parsed.data);
  });
}

function requireMainConversation(
  project: ProjectRecord | null,
  conversation: ConversationRecord | null,
  projectId: ProjectId
): MainConversationSnapshot {
  if (project?.deletedAt !== null) {
    throw new DomainError("project.not_found", { params: { project_id: projectId } });
  }
  if (
    conversation?.deletedAt !== null ||
    conversation.projectId !== projectId ||
    conversation.tenantId !== project.tenantId
  ) {
    throw new DomainError("system.unknown", {
      message: `项目 ${projectId} 缺少唯一 active 主 conversation`
    });
  }
  return { project, conversation };
}

function decodeOperationContext(value: unknown): DirectorMessageOperationContextV1 {
  const parsed = DirectorMessageOperationContextV1Schema.safeParse(value);
  if (!parsed.success) throw new IdempotencyOperationContextError(parsed.error);
  return parsed.data;
}

function freezeSnapshot(mapper: () => unknown): unknown {
  try {
    return mapper();
  } catch (error) {
    throw new SnapshotSerializationError(error);
  }
}

function classifyFailure(error: unknown): FrozenFailure {
  if (error instanceof ContentSafetyDomainError) {
    return {
      final: true,
      errorCode: error.code,
      httpStatus: error.httpStatus,
      params: error.params,
      responseBody: {
        error_code: error.code,
        params: error.params,
        blocked_terms_truncated: error.blockedTermsTruncated,
        blocked_terms: error.blockedTerms
      }
    };
  }
  if (error instanceof DomainError) {
    return {
      final: error.idempotencyFinal,
      errorCode: error.code,
      httpStatus: error.httpStatus,
      params: error.params,
      responseBody: {
        error_code: error.code,
        params: error.params,
        ...(error instanceof ConflictDomainError ? { current: error.current } : {})
      }
    };
  }
  if (error instanceof DirectorGatewayError || error instanceof BudgetExceededError) {
    const retryable = error instanceof DirectorGatewayError && error.retryable;
    const params =
      error instanceof DirectorGatewayError
        ? { ...error.params, gateway_error_code: error.code }
        : {
            input_budget_tokens: error.inputBudgetTokens,
            required_tokens: error.requiredTokens
          };
    return {
      final: !retryable,
      errorCode: "llm.gateway_circuit_tripped",
      httpStatus: ERROR_HTTP_STATUS["llm.gateway_circuit_tripped"],
      params,
      responseBody: { error_code: "llm.gateway_circuit_tripped", params }
    };
  }
  if (
    error instanceof IdempotencyResultProjectionError ||
    error instanceof IdempotencyOperationContextError ||
    error instanceof IdempotencyCommittedResultMismatchError ||
    error instanceof ContentSafetyResultContractError ||
    error instanceof ContextSourceContractError
  ) {
    return {
      final: true,
      errorCode: "system.unknown",
      httpStatus: ERROR_HTTP_STATUS["system.unknown"],
      params: {},
      responseBody: { error_code: "system.unknown", params: {} }
    };
  }
  if (
    error instanceof DirectorLeaseLostError ||
    error instanceof DirectorMainTurnLeaseUnavailableError ||
    error instanceof DirectorMainTurnLeaseServiceClosedError
  ) {
    return {
      final: false,
      errorCode: "system.dependency_unavailable",
      httpStatus: ERROR_HTTP_STATUS["system.dependency_unavailable"],
      params: { dependency: "coordination" },
      responseBody: {
        error_code: "system.dependency_unavailable",
        params: { dependency: "coordination" }
      }
    };
  }
  return {
    final: false,
    errorCode: "system.unknown",
    httpStatus: ERROR_HTTP_STATUS["system.unknown"],
    params: {},
    responseBody: { error_code: "system.unknown", params: {} }
  };
}

function surfaceClassifiedFailure(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const failure = classifyFailure(error);
  return new DomainError(failure.errorCode, {
    httpStatus: failure.httpStatus,
    params: failure.params,
    idempotencyFinal: failure.final,
    message: error instanceof Error ? error.message : failure.errorCode,
    cause: error
  });
}

function validateUsageRows(
  rows: readonly LlmUsageEventRecord[],
  ctx: Readonly<TenantContext>,
  projectId: ProjectId,
  taskId: UUIDv7,
  taskKind: MainTaskKind
): void {
  if (
    rows.some(
      (row) =>
        row.tenantId !== ctx.tenantId ||
        row.userId !== ctx.userId ||
        row.projectId !== projectId ||
        row.chapterId !== null ||
        row.taskId !== taskId ||
        row.taskKind !== taskKind
    )
  ) {
    throw new IdempotencyCommittedResultMismatchError(
      "director.message.create",
      taskId,
      "usage_journal_identity"
    );
  }
}

function assertDirectorGatewayUsageCapacity(meteredAttemptsUsed: number): void {
  if (meteredAttemptsUsed + DIRECTOR_GATEWAY_METERED_ATTEMPT_RESERVATION <= MAX_USAGE_EVENT_IDS) {
    return;
  }
  throw new DomainError("llm.gateway_circuit_tripped", {
    message: "Director task usage journal 无法为下一次 Gateway 调用预留容量"
  });
}

function validateCompletionEvidence(
  taskEvents: readonly EventStoreRecord[],
  usageRows: readonly LlmUsageEventRecord[],
  taskId: UUIDv7
): void {
  if (usageRows.length === 0 || usageRows.length > MAX_USAGE_EVENT_IDS) {
    throw new IdempotencyCommittedResultMismatchError(
      "director.message.create",
      taskId,
      "terminal_usage_count"
    );
  }
  const completions = matchingEvent(
    taskEvents,
    "llm.stream_completed",
    LlmStreamCompletedPayloadSchema,
    (payload) => payload.task_id === taskId
  );
  const completion = completions[0];
  const parsed =
    completion === undefined ? null : LlmStreamCompletedPayloadSchema.safeParse(completion.payload);
  const payload = parsed?.success === true ? parsed.data : null;
  const usageIds = usageRows.map((row) => row.id);
  const finalUsage = usageRows.at(-1);
  const currencies = new Set(usageRows.map((row) => row.currency));
  if (
    completions.length !== 1 ||
    payload === null ||
    finalUsage?.status !== "succeeded" ||
    currencies.size !== 1 ||
    !sameIds(payload.usage_event_ids, usageIds) ||
    payload.final_call_id !== finalUsage.callId ||
    payload.total_tokens !==
      usageRows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0) ||
    payload.cost_microunits !== usageRows.reduce((total, row) => total + row.costMicrounits, 0) ||
    payload.currency !== finalUsage.currency
  ) {
    throw new IdempotencyCommittedResultMismatchError(
      "director.message.create",
      taskId,
      "llm_completion_evidence"
    );
  }
}

function messageEventMatches(payload: unknown, message: Readonly<ConversationMessageRecord>): boolean {
  if (message.role === "user") {
    const parsed = UserMessageEventPayloadSchema.safeParse(payload);
    return (
      parsed.success &&
      parsed.data.conversation_id === message.conversationId &&
      parsed.data.message_id === message.id &&
      parsed.data.sequence === message.sequence &&
      parsed.data.client_message_id === message.id &&
      parsed.data.task_id === message.taskId &&
      parsed.data.content_hash === sha256Hex(message.content) &&
      parsed.data.char_count === message.content.length
    );
  }
  const parsed = DirectorMessageEventPayloadSchema.safeParse(payload);
  return (
    parsed.success &&
    parsed.data.conversation_id === message.conversationId &&
    parsed.data.message_id === message.id &&
    parsed.data.sequence === message.sequence &&
    parsed.data.task_id === message.taskId &&
    parsed.data.reply_to_message_id === message.replyToMessageId &&
    parsed.data.content_hash === sha256Hex(message.content) &&
    parsed.data.char_count === message.content.length
  );
}

function mismatch(operation: Readonly<DirectorMessageOperationContextV1>, reason: string): never {
  throw new IdempotencyCommittedResultMismatchError("director.message.create", operation.task_id, reason);
}

async function recoverTurnState(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  command: Readonly<CreateDirectorMessageCommand>,
  operation: Readonly<DirectorMessageOperationContextV1>
): Promise<TurnRecoveryState> {
  const project = await tx.projects.findProjectById(command.projectId);
  const conversation = await tx.conversations.findMainByProject(command.projectId);
  const main = requireMainConversation(project, conversation, command.projectId);
  if (main.conversation.id !== operation.conversation_id) {
    return mismatch(operation, "main_conversation_identity");
  }

  const [userMessage, assistantMessage, conversationEvents, taskEvents, usageRows] = await Promise.all([
    tx.conversations.findMessageById(command.projectId, operation.conversation_id, operation.user_message_id),
    tx.conversations.findMessageById(
      command.projectId,
      operation.conversation_id,
      operation.director_message_id
    ),
    tx.eventStore.list({
      streamId: `conversation:${operation.conversation_id}`,
      kind: "conversation.message_added",
      limit: DIRECTOR_EVENT_READ_LIMIT
    }),
    tx.eventStore.list({
      streamId: taskStreamId(operation.task_id),
      limit: DIRECTOR_TASK_EVENT_READ_LIMIT
    }),
    tx.usage.listProjectTaskUsage(operation.task_id, command.projectId)
  ]);
  validateUsageRows(usageRows, ctx, command.projectId, operation.task_id, mainKind(command));

  const userEvents = conversationEvents.filter(
    (event) =>
      event.kindVersion === 2 && userMessage !== null && messageEventMatches(event.payload, userMessage)
  );
  const assistantEvents = conversationEvents.filter(
    (event) =>
      event.kindVersion === 2 &&
      assistantMessage !== null &&
      messageEventMatches(event.payload, assistantMessage)
  );
  const startedEvents = matchingEvent(
    taskEvents,
    "agent.task_started",
    AgentTaskStartedPayloadSchema,
    (payload) => payload.task_id === operation.task_id && payload.task_kind === mainKind(command)
  );
  const completedEvents = matchingEvent(
    taskEvents,
    "agent.task_completed",
    AgentTaskCompletedPayloadSchema,
    (payload) => payload.task_id === operation.task_id
  );
  const failedEvents = matchingEvent(
    taskEvents,
    "agent.task_failed",
    AgentTaskFailedPayloadSchema,
    (payload) => payload.task_id === operation.task_id
  );
  const llmCompletions = matchingEvent(
    taskEvents,
    "llm.stream_completed",
    LlmStreamCompletedPayloadSchema,
    (payload) => payload.task_id === operation.task_id
  );

  if (userMessage === null && assistantMessage === null) {
    if (
      userEvents.length !== 0 ||
      assistantEvents.length !== 0 ||
      taskEvents.length !== 0 ||
      usageRows.length !== 0
    ) {
      return mismatch(operation, "evidence_without_messages");
    }
    return { kind: "fresh" };
  }
  if (userMessage === null) {
    return mismatch(operation, "user_message_identity");
  }
  if (!exactUserMessage(userMessage, ctx, command, operation)) {
    throw new DomainError("director.message_id_conflict", {
      params: { client_message_id: command.clientMessageId }
    });
  }

  if (assistantMessage === null) {
    if (
      userEvents.length !== 1 ||
      assistantEvents.length !== 0 ||
      startedEvents.length !== 1 ||
      completedEvents.length !== 0 ||
      failedEvents.length !== 0 ||
      llmCompletions.length !== 0
    ) {
      return mismatch(operation, "anchor_partial_evidence");
    }
    if (
      main.project.status !== (userMessage.workspaceContext?.stage ?? "INSPIRATION") ||
      main.conversation.revision !== userMessage.sequence ||
      main.conversation.lastMessageId !== userMessage.id
    ) {
      return { kind: "superseded" };
    }
    return { kind: "anchor", userMessage };
  }

  if (!exactDirectorMessage(assistantMessage, ctx, command, operation)) {
    return mismatch(operation, "director_message_identity");
  }
  if (
    userEvents.length !== 1 ||
    assistantEvents.length !== 1 ||
    startedEvents.length !== 1 ||
    completedEvents.length !== 1 ||
    failedEvents.length !== 0
  ) {
    return mismatch(operation, "successful_turn_event_cardinality");
  }
  if (
    Boolean(userMessage.workspaceContext?.action) !== Boolean(assistantMessage.proposal) ||
    (assistantMessage.proposal &&
      !(await tx.writings.matchesReply(
        command.projectId,
        assistantMessage.id,
        assistantMessage.proposal.writingId
      )))
  )
    return mismatch(operation, "writing_pair");
  validateCompletionEvidence(taskEvents, usageRows, operation.task_id);
  return {
    kind: "success",
    result: { userMessage, assistantMessage, taskId: operation.task_id }
  };
}

async function appendTaskStarted(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  projectId: ProjectId,
  taskId: UUIDv7,
  taskKind: MainTaskKind
): Promise<void> {
  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId,
    streamId: taskStreamId(taskId),
    kind: "agent.task_started",
    actorType: "director",
    actorId: ctx.userId,
    entityRef: { kind: "agent_task", id: taskId },
    payload: { task_id: taskId, agent_type: "director", task_kind: taskKind },
    traceId: requestContext.traceId
  });
}

async function appendGatewayCompletion(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  projectId: ProjectId,
  taskId: UUIDv7,
  taskKind: MainTaskKind,
  evidence: Readonly<DirectorGatewayCompletionEvidence>
): Promise<void> {
  const usageRows = await tx.usage.listProjectTaskUsage(taskId, projectId);
  validateUsageRows(usageRows, ctx, projectId, taskId, taskKind);
  const usageEventIds = usageRows.map((row) => row.id);
  const finalUsage = usageRows.at(-1);
  if (
    finalUsage?.status !== "succeeded" ||
    finalUsage.callId !== evidence.finalCallId ||
    evidence.usageEventIds.length === 0 ||
    evidence.usageEventIds.some((id) => !usageEventIds.includes(id)) ||
    new Set(usageRows.map((row) => row.currency)).size !== 1 ||
    usageEventIds.length > MAX_USAGE_EVENT_IDS
  ) {
    throw new ContextSourceContractError("Director Gateway 终态与 usage journal 不一致");
  }

  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId,
    streamId: taskStreamId(taskId),
    kind: "llm.stream_completed",
    actorType: "director",
    actorId: ctx.userId,
    entityRef: { kind: "agent_task", id: taskId },
    payload: {
      task_id: taskId,
      final_call_id: evidence.finalCallId,
      usage_event_ids: usageEventIds,
      total_chunks: evidence.totalChunks,
      total_tokens: usageRows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0),
      cost_microunits: usageRows.reduce((total, row) => total + row.costMicrounits, 0),
      currency: finalUsage.currency,
      completion_status: "succeeded"
    },
    traceId: requestContext.traceId
  });
}

async function appendFailureEvidence(
  tx: TenantDb,
  deps: Readonly<DirectorServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  failure: Readonly<FrozenFailure>,
  originalError: unknown
): Promise<void> {
  if (failure.final && settlement.taskId !== undefined && settlement.gatewayCompletion !== undefined) {
    await appendGatewayCompletion(
      tx,
      settlement.ctx,
      settlement.requestContext,
      settlement.projectId,
      settlement.taskId,
      settlement.taskKind ?? "director_inspiration",
      settlement.gatewayCompletion
    );
  }

  if (originalError instanceof ContentSafetyDomainError) {
    await tx.eventStore.append({
      tenantId: settlement.ctx.tenantId,
      projectId: settlement.projectId,
      kind: "content_safety.blocked",
      actorType: originalError.source === "chat_input" ? "user" : "director",
      actorId: settlement.ctx.userId,
      entityRef: { kind: "conversation", id: settlement.conversationId },
      payload: contentSafetyAuditPayload(
        originalError.source === "chat_input" ? "chat_input" : "inspiration",
        originalError
      ),
      traceId: settlement.requestContext.traceId
    });
  }

  if (
    originalError instanceof DirectorGatewayError &&
    settlement.taskId !== undefined &&
    settlement.gatewayCompletion === undefined
  ) {
    const usageRows = await tx.usage.listProjectTaskUsage(settlement.taskId, settlement.projectId);
    validateUsageRows(
      usageRows,
      settlement.ctx,
      settlement.projectId,
      settlement.taskId,
      settlement.taskKind ?? "director_inspiration"
    );
    const usageEventIds = usageRows.map((row) => row.id);
    if (originalError.usageEventIds.some((id) => !usageEventIds.includes(id))) {
      throw new IdempotencyCommittedResultMismatchError(
        "director.message.create",
        settlement.taskId,
        "gateway_failure_usage_ids"
      );
    }
    await tx.eventStore.append({
      tenantId: settlement.ctx.tenantId,
      projectId: settlement.projectId,
      streamId: taskStreamId(settlement.taskId),
      kind: "llm.error_occurred",
      actorType: "director",
      actorId: settlement.ctx.userId,
      entityRef: { kind: "agent_task", id: settlement.taskId },
      payload: {
        task_id: settlement.taskId,
        ...(originalError.attempt === null ? {} : { call_id: originalError.attempt.callId }),
        attempt_no: originalError.attempt?.attemptNo ?? 0,
        usage_event_ids: usageEventIds,
        error_kind: originalError.code,
        retry_count: originalError.attempt?.retryCount ?? 0,
        usage_available: usageEventIds.length > 0
      },
      traceId: settlement.requestContext.traceId
    });
  }

  if (!failure.final || settlement.taskId === undefined) return;
  const taskEvents = await tx.eventStore.list({
    streamId: taskStreamId(settlement.taskId),
    limit: DIRECTOR_TASK_EVENT_READ_LIMIT
  });
  const started = matchingEvent(
    taskEvents,
    "agent.task_started",
    AgentTaskStartedPayloadSchema,
    (payload) => payload.task_id === settlement.taskId && payload.task_kind === settlement.taskKind
  );
  const completed = matchingEvent(
    taskEvents,
    "agent.task_completed",
    AgentTaskCompletedPayloadSchema,
    (payload) => payload.task_id === settlement.taskId
  );
  const failed = matchingEvent(
    taskEvents,
    "agent.task_failed",
    AgentTaskFailedPayloadSchema,
    (payload) => payload.task_id === settlement.taskId
  );
  if (started.length === 0) return;
  if (started.length !== 1 || completed.length !== 0 || failed.length !== 0) {
    throw new IdempotencyCommittedResultMismatchError(
      "director.message.create",
      settlement.taskId,
      "task_terminal_cardinality"
    );
  }
  await tx.eventStore.append({
    tenantId: settlement.ctx.tenantId,
    projectId: settlement.projectId,
    streamId: taskStreamId(settlement.taskId),
    kind: "agent.task_failed",
    actorType: "director",
    actorId: settlement.ctx.userId,
    entityRef: { kind: "agent_task", id: settlement.taskId },
    payload: {
      task_id: settlement.taskId,
      error_code: failure.errorCode,
      retryable: false,
      duration_ms: durationMs(deps, settlement.taskStartedAt)
    },
    traceId: settlement.requestContext.traceId
  });
}

async function settleFailure(
  deps: Readonly<DirectorServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  originalError: unknown
): Promise<DirectorReplayOutcome | null> {
  const failure = classifyFailure(originalError);
  const transition = await deps.withTenantTransaction(settlement.ctx, async (tx) => {
    const input = {
      id: settlement.recordId,
      responseStatus: failure.httpStatus,
      responseBody: failure.responseBody,
      errorCode: failure.errorCode
    };
    const result = failure.final
      ? await tx.idempotency.markFailedFinal(input)
      : await tx.idempotency.markFailedRetryable(input);
    if (result.kind === "marked") {
      await appendFailureEvidence(tx, deps, settlement, failure, originalError);
    }
    return result;
  });
  if (transition.kind === "already_succeeded" || transition.kind === "already_failed_final") {
    return {
      replayed: true,
      replayStatus: transition.kind === "already_failed_final" ? "failed_final" : "succeeded",
      responseStatus: transition.responseStatus,
      responseBody: transition.responseBody
    };
  }
  return null;
}

async function settleFailureUntilDurable(
  deps: Readonly<DirectorServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  originalError: unknown,
  expiresAt: Date
): ReturnType<typeof settleFailure> {
  const maximumElapsedMs = Math.max(0, expiresAt.getTime() - (deps.clock?.now() ?? new Date()).getTime());
  const startedAt = Date.now();
  let retryDelayMs = DIRECTOR_SETTLEMENT_RETRY_INITIAL_MS;
  for (;;) {
    try {
      return await settleFailure(deps, settlement, originalError);
    } catch (markError) {
      // tx 已提交 failed_retryable 但连接在返回前中断时，重试 CAS 会看到该状态；它已经是本次
      // processing 之后的持久终态，且失败审计与 CAS 位于同一事务，无需继续占有租约等待过期。
      if (
        markError instanceof IdempotencyStateTransitionError &&
        markError.currentStatus === "failed_retryable"
      ) {
        return null;
      }
      if (
        markError instanceof IdempotencyStateTransitionError ||
        markError instanceof IdempotencyCommittedResultMismatchError ||
        markError instanceof ContextSourceContractError
      ) {
        throw markError;
      }
      deps.onBackgroundError?.("director.idempotency.mark_failure", markError);
      const remainingMs = maximumElapsedMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new DomainError("system.dependency_unavailable", {
          params: { dependency: "postgresql" },
          idempotencyFinal: false,
          message: "Director 失败终态在幂等窗口内未能持久化",
          cause: markError
        });
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(retryDelayMs, remainingMs));
      });
      retryDelayMs = Math.min(retryDelayMs * 2, DIRECTOR_SETTLEMENT_RETRY_MAX_MS);
    }
  }
}

async function withMainTurnLease<T>(
  deps: Readonly<DirectorServiceDeps>,
  ctx: Readonly<TenantContext>,
  conversationId: ConversationId,
  fn: (execution: Readonly<LeaseExecution>) => Promise<T>,
  onFailure: (failure: unknown) => Promise<T>
): Promise<T> {
  const guard = mainTurnGuard(deps, ctx, conversationId);
  try {
    return await fn(await guard.acquire());
  } catch (failure) {
    return await onFailure(failure);
  } finally {
    await guard.close();
  }
}

function beginReplay(result: IdempotencyBeginResult): DirectorReplayOutcome | null {
  switch (result.kind) {
    case "in_progress":
      throw new IdempotencyInProgressError();
    case "conflict":
      throw new IdempotencyConflictError();
    case "replay_success":
    case "replay_failure":
      return {
        replayed: true,
        replayStatus: result.kind === "replay_failure" ? "failed_final" : "succeeded",
        responseStatus: result.responseStatus,
        responseBody: result.responseBody
      };
    case "started":
      return null;
    default: {
      const exhaustive: never = result;
      throw new Error(`Director 未处理 idempotency begin 结果：${JSON.stringify(exhaustive)}`);
    }
  }
}

function durationMs(deps: Readonly<DirectorServiceDeps>, startedAt: Date): number {
  return Math.max(0, (deps.clock?.now() ?? new Date()).getTime() - startedAt.getTime());
}

export function createDirectorService(deps: Readonly<DirectorServiceDeps>): DirectorService {
  const createTaskId = deps.createTaskId ?? createUuidV7;
  const createMessageId = deps.createMessageId ?? createUuidV7;
  const activeOperations = new Set<Promise<void>>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) {
      throw new DomainError("system.dependency_unavailable", {
        params: { dependency: "director_service" },
        idempotencyFinal: false,
        message: "DirectorService 已停止接收新任务"
      });
    }
  };

  const track = <T>(operation: Promise<T>): Promise<T> => {
    const completion = operation
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        activeOperations.delete(completion);
      });
    activeOperations.add(completion);
    return operation;
  };

  const loadMain = (ctx: TenantContext, projectId: ProjectId): Promise<MainConversationSnapshot> =>
    deps.withTenantTransaction(ctx, async (tx) =>
      requireMainConversation(
        await tx.projects.findProjectById(projectId),
        await tx.conversations.findMainByProject(projectId),
        projectId
      )
    );

  const executeCreateMessage = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<CreateDirectorMessageCommand>,
    commandContext: Readonly<CommandContext>
  ): Promise<DirectorMessageOutcome> => {
    if (commandContext.operationType !== "director.message.create") {
      throw new DomainError("request.validation_failed", {
        params: { field: "operation_type" }
      });
    }
    const main = await loadMain(ctx, command.projectId);
    const taskKind = mainKind(command);
    const workspace = command.workspace;
    const sources = deps.writingSources;
    if (workspace) {
      if (!sources) throw new ContextSourceContractError("工作区缺少正文读取端口");
      await deps.withTenantTransaction(ctx, (tx) =>
        requireWritingTarget(tx, command.projectId, workspace.chapterId, "share")
      );
    }
    const candidate: DirectorMessageOperationContextV1 = {
      v: 1,
      conversation_id: main.conversation.id,
      user_message_id: command.clientMessageId,
      director_message_id: createMessageId(),
      task_id: createTaskId()
    };
    const requestHash = computeRequestHash(commandContext.operationType, command);
    const begun = await deps.withTenantTransaction(ctx, (tx) =>
      tx.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: commandContext.operationType,
        idempotencyKey: commandContext.idempotencyKey,
        requestHash,
        operationContext: candidate,
        expiresAt: new Date((deps.clock?.now() ?? new Date()).getTime() + DIRECTOR_IDEMPOTENCY_TTL_MS)
      })
    );
    const immediateReplay = beginReplay(begun);
    if (immediateReplay !== null) return immediateReplay;
    if (begun.kind !== "started") throw new Error("Director begin started 收窄失败");

    const recordId = begun.record.id;
    let operation: DirectorMessageOperationContextV1 | undefined;
    let failureTaskId: UUIDv7 | undefined;
    let gatewayCompletion: DirectorGatewayCompletionEvidence | undefined;
    const taskStartedAt = begun.record.createdAt;
    const handleFailure = async (caught: unknown): Promise<DirectorMessageOutcome> => {
      let failure: unknown = caught;
      const failedOperation = operation;
      if (caught instanceof DirectorLeaseLostError && failedOperation !== undefined) {
        try {
          const state = await deps.withTenantTransaction(ctx, (tx) =>
            recoverTurnState(tx, ctx, command, failedOperation)
          );
          if (state.kind === "superseded" || state.kind === "success") {
            failure = new DomainError("director.turn_superseded", {
              params: {
                conversation_id: failedOperation.conversation_id,
                anchor_message_id: failedOperation.user_message_id
              }
            });
          }
        } catch (recoveryError) {
          deps.onBackgroundError?.("director.lease_loss.recovery", recoveryError);
        }
      }
      const replay = await settleFailureUntilDurable(
        deps,
        {
          ctx,
          requestContext,
          projectId: command.projectId,
          taskKind,
          conversationId: operation?.conversation_id ?? main.conversation.id,
          recordId,
          ...(failureTaskId === undefined ? {} : { taskId: failureTaskId }),
          ...(gatewayCompletion === undefined ? {} : { gatewayCompletion }),
          taskStartedAt
        },
        failure,
        begun.record.expiresAt
      );
      if (replay !== null) return replay;
      throw surfaceClassifiedFailure(failure);
    };
    let leasedOperation: Promise<DirectorMessageOutcome>;
    try {
      const decodedOperation = decodeOperationContext(begun.record.operationContext);
      operation = decodedOperation;
      {
        const operation = decodedOperation;
        if (
          operation.conversation_id !== main.conversation.id ||
          operation.user_message_id !== command.clientMessageId
        ) {
          throw new IdempotencyCommittedResultMismatchError(
            commandContext.operationType,
            operation.task_id,
            "operation_context_request_identity"
          );
        }
        failureTaskId = operation.task_id;

        const recovery = await deps.withTenantTransaction(ctx, async (tx) => {
          const state = await recoverTurnState(tx, ctx, command, operation);
          if (state.kind !== "success") return { state, snapshot: null } as const;
          const snapshot = freezeSnapshot(() => deps.toDirectorSnapshot(state.result));
          await tx.idempotency.markSucceeded({
            id: recordId,
            responseStatus: 200,
            responseBody: snapshot,
            resourceType: "conversation_message",
            resourceId: state.result.assistantMessage.id
          });
          return { state, snapshot } as const;
        });
        if (recovery.state.kind === "success") {
          return {
            replayed: true,
            replayStatus: "succeeded",
            responseStatus: 200,
            responseBody: recovery.snapshot
          };
        }
        if (recovery.state.kind === "superseded") {
          throw new DomainError("director.turn_superseded", {
            params: {
              conversation_id: operation.conversation_id,
              anchor_message_id: operation.user_message_id
            }
          });
        }

        if (recovery.state.kind === "fresh") {
          const safety = parseContentSafetyResult(
            await deps.contentSafetyService.check(command.content, "chat_input")
          );
          if (!safety.ok) throw new ContentSafetyDomainError("chat_input", safety);
        }

        const executeLeasedTurn = (
          fn: (execution: Readonly<LeaseExecution>) => Promise<DirectorMessageOutcome>
        ): Promise<DirectorMessageOutcome> =>
          withMainTurnLease(deps, ctx, operation.conversation_id, fn, handleFailure);
        leasedOperation = executeLeasedTurn(async (execution) => {
          await execution.assertActive();
          const superseded = () =>
            new DomainError("director.turn_superseded", {
              params: {
                conversation_id: operation.conversation_id,
                anchor_message_id: operation.user_message_id
              }
            });
          const expected =
            recovery.state.kind === "anchor" ? recovery.state.userMessage.workspaceContext : null;
          const verify = async (tx: TenantDb, basis: WritingBasis) => {
            if (!sources) throw new ContextSourceContractError("工作区缺少依据");
            const current = await recheckWritingBasis(
              tx,
              ctx,
              command.projectId,
              command.content,
              basis,
              sources
            );
            if (!current) throw superseded();
            return current;
          };
          const frozen =
            workspace && sources
              ? await deps.withTenantTransaction(ctx, (tx) =>
                  expected
                    ? verify(tx, expected)
                    : resolveWritingBasis(tx, ctx, command.projectId, workspace, command.content, sources)
                )
              : null;
          const materials =
            frozen && sources ? await loadWritingMaterials(ctx, sources, frozen, execution.signal) : null;
          if (frozen) await execution.assertActive();
          const prepared = await deps.withTenantTransaction(ctx, async (tx) => {
            const currentState = await recoverTurnState(tx, ctx, command, operation);
            if (currentState.kind === "success") {
              const snapshot = freezeSnapshot(() => deps.toDirectorSnapshot(currentState.result));
              await tx.idempotency.markSucceeded({
                id: recordId,
                responseStatus: 200,
                responseBody: snapshot,
                resourceType: "conversation_message",
                resourceId: currentState.result.assistantMessage.id
              });
              return { kind: "success" as const, snapshot };
            }
            if (currentState.kind === "superseded") {
              throw new DomainError("director.turn_superseded", {
                params: {
                  conversation_id: operation.conversation_id,
                  anchor_message_id: operation.user_message_id
                }
              });
            }
            if (frozen && workspace && sources) {
              if (currentState.kind === "anchor") {
                if (!jsonValuesEqual(currentState.userMessage.workspaceContext, frozen.basis))
                  throw superseded();
                await verify(tx, frozen.basis);
              } else {
                const latest = await resolveWritingBasis(
                  tx,
                  ctx,
                  command.projectId,
                  workspace,
                  command.content,
                  sources
                );
                if (!jsonValuesEqual(latest.basis, frozen.basis)) throw superseded();
              }
            }
            if (currentState.kind === "anchor") {
              return { kind: "anchor" as const, message: currentState.userMessage };
            }

            const appended = await tx.conversations.appendUserMessage({
              projectId: command.projectId,
              conversationId: operation.conversation_id,
              clientMessageId: operation.user_message_id,
              ...(frozen ? { workspaceContext: frozen.basis } : {}),
              content: command.content,
              taskId: operation.task_id
            });
            switch (appended.kind) {
              case "appended":
                await appendMessageEvent(tx, ctx, requestContext, appended.message);
                await appendTaskStarted(
                  tx,
                  ctx,
                  requestContext,
                  command.projectId,
                  operation.task_id,
                  taskKind
                );
                return { kind: "anchor" as const, message: appended.message };
              case "reused": {
                const reread = await recoverTurnState(tx, ctx, command, operation);
                if (reread.kind === "anchor") {
                  return { kind: "anchor" as const, message: reread.userMessage };
                }
                throw new IdempotencyCommittedResultMismatchError(
                  commandContext.operationType,
                  operation.task_id,
                  `concurrent_reuse_${reread.kind}`
                );
              }
              case "project_not_found":
                throw new DomainError("project.not_found", {
                  params: { project_id: command.projectId }
                });
              case "conversation_not_found":
                throw new DomainError("system.unknown", {
                  message: "Director operation context 指向的主 conversation 不存在"
                });
              case "stage_mismatch":
                throw new DomainError("project.invalid_transition", {
                  params: { from_status: appended.status, to_status: "OUTLINE" }
                });
              case "message_id_conflict":
                throw new DomainError("director.message_id_conflict", {
                  params: { client_message_id: command.clientMessageId }
                });
              default: {
                const exhaustive: never = appended;
                throw new Error(`Director 未处理 append user 结果：${JSON.stringify(exhaustive)}`);
              }
            }
          });
          if (prepared.kind === "success") {
            return {
              replayed: true,
              replayStatus: "succeeded",
              responseStatus: 200,
              responseBody: prepared.snapshot
            };
          }
          const anchor = prepared.message;

          const toolbox = deps.toolRegistry.getToolbox({
            agent: "director",
            task_kind: taskKind,
            project_id: command.projectId,
            task_id: operation.task_id
          });
          if (toolbox.agent_tools.length !== 0) {
            throw new ContextSourceContractError("director_inspiration 被错误授予 Director L2 工具");
          }

          const existingUsageRows = await deps.withTenantTransaction(ctx, (tx) =>
            tx.usage.listProjectTaskUsage(operation.task_id, command.projectId)
          );
          validateUsageRows(existingUsageRows, ctx, command.projectId, operation.task_id, taskKind);
          assertDirectorGatewayUsageCapacity(existingUsageRows.length);

          const plan = deps.gateway.planCall({ taskKind });
          const assembleLegacy = async () => {
            const context = await deps.contextOrchestrator.assemble(
              ctx,
              {
                projectId: command.projectId,
                agent: "director",
                taskKind: "director_inspiration",
                conversationId: operation.conversation_id,
                anchorMessageId: anchor.id,
                inputBudgetTokens: plan.inputBudgetTokens,
                taskId: operation.task_id
              },
              { executionSignal: execution.signal }
            );
            if (
              context.metadata.sourceSnapshot.kind !== "director_inspiration" ||
              context.metadata.sourceSnapshot.anchorMessageId !== anchor.id ||
              context.metadata.sourceSnapshot.anchorSequence !== anchor.sequence
            ) {
              throw new ContextSourceContractError("Director Context source snapshot 与 user anchor 不一致");
            }
            return context;
          };
          // 已有锚点不足以证明上次规划未执行，不能用超时或空流水当成零费用许可。
          if (frozen && (expected || existingUsageRows.length !== 0))
            throw new DomainError("system.dependency_unavailable", {
              params: { dependency: "director_planning" },
              idempotencyFinal: false
            });
          const prior =
            frozen?.basis.workspace.scope === "book"
              ? planningHistory(
                  await deps.withTenantTransaction(ctx, (tx) =>
                    tx.conversations.listMessagesThroughAnchor({
                      projectId: command.projectId,
                      conversationId: operation.conversation_id,
                      anchorMessageId: anchor.id
                    })
                  ),
                  anchor
                )
              : [];
          const assembled = frozen
            ? planningInput(frozen.basis, command.content, materials, plan.inputBudgetTokens, prior)
            : await assembleLegacy();
          await deps.quotaPreflight.assertAllowed(
            ctx,
            { projectId: command.projectId },
            { executionSignal: execution.signal }
          );

          if (frozen) {
            await deps.withTenantTransaction(ctx, (tx) => verify(tx, frozen.basis));
            await execution.assertActive();
          }
          const contentChunks: string[] = [];
          const usageAttempts: DirectorGatewayUsageAttempt[] = [];
          let gatewayResult: DirectorGatewayStreamResult;
          try {
            gatewayResult = await deps.gateway.callStream(
              {
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                projectId: command.projectId,
                chapterId: null
              },
              {
                taskId: operation.task_id,
                taskKind,
                model: plan.model,
                messages: assembled.messages,
                inputTokensEstimate: assembled.metadata.totalTokensUsed,
                maxOutputTokens: plan.maxOutputTokens,
                traceId: requestContext.traceId
              },
              {
                onEvent: (event) => {
                  if (event.type === "content") contentChunks.push(event.text);
                  if (event.type === "usage") usageAttempts.push(event.attempt);
                }
              },
              { executionSignal: execution.signal }
            );
          } catch (gatewayError) {
            if (execution.loss() !== null) throw new DirectorLeaseLostError(execution.loss());
            throw gatewayError;
          }
          if (execution.loss() !== null) throw new DirectorLeaseLostError(execution.loss());
          const aggregatedContent = contentChunks.join("");
          if (
            aggregatedContent.trim().length === 0 ||
            aggregatedContent !== gatewayResult.content ||
            gatewayResult.usageEventIds.length === 0 ||
            !sameIds(
              usageAttempts.map((attempt) => attempt.usageEventId),
              gatewayResult.usageEventIds
            )
          ) {
            throw new DirectorGatewayError(
              "llm.provider_protocol_error",
              false,
              {},
              gatewayResult.usageEventIds,
              gatewayResult.finalAttempt
            );
          }
          const postgresContent = PostgresTextSchema.safeParse(aggregatedContent);
          if (!postgresContent.success) {
            throw new DirectorGatewayError(
              "llm.provider_protocol_error",
              false,
              {},
              gatewayResult.usageEventIds,
              gatewayResult.finalAttempt,
              postgresContent.error
            );
          }
          const completionEvidence: DirectorGatewayCompletionEvidence = {
            finalCallId: gatewayResult.finalAttempt.callId,
            usageEventIds: gatewayResult.usageEventIds,
            totalChunks: contentChunks.length
          };
          const parsed: { reply: string; plan: WritingPlan } | null = frozen
            ? planningOutput(aggregatedContent, frozen.basis)
            : { reply: aggregatedContent, plan: {} };
          if (!parsed)
            throw new DirectorGatewayError(
              "llm.schema_validation_failed",
              false,
              {},
              gatewayResult.usageEventIds,
              gatewayResult.finalAttempt
            );
          gatewayCompletion = completionEvidence;
          for (const text of [parsed.plan.outline, parsed.plan.chapterPlan]) {
            if (text === undefined) continue;
            const safe = parseContentSafetyResult(
              await deps.contentSafetyService.check(text, "inspiration", {
                executionSignal: execution.signal
              })
            );
            if (!safe.ok) throw new ContentSafetyDomainError("inspiration", safe);
          }

          const outputSafety = parseContentSafetyResult(
            await deps.contentSafetyService.check(parsed.reply, "inspiration", {
              executionSignal: execution.signal
            })
          );
          if (!outputSafety.ok) {
            throw new ContentSafetyDomainError("inspiration", outputSafety);
          }
          await execution.assertActive();

          const result = await deps.withTenantTransaction(ctx, async (tx) => {
            if (frozen) await verify(tx, frozen.basis);
            const proposal = frozen?.basis.action
              ? ({ v: 1, kind: "writing", writingId: createUuidV7() } as const)
              : null;
            const appended = await tx.conversations.appendDirectorMessageIfCurrent({
              ...(frozen ? { workspaceContext: frozen.basis } : {}),
              ...(proposal ? { proposal } : {}),
              projectId: command.projectId,
              conversationId: operation.conversation_id,
              directorMessageId: operation.director_message_id,
              content: parsed.reply,
              taskId: operation.task_id,
              anchorMessageId: anchor.id,
              anchorSequence: anchor.sequence
            });
            if (appended.kind === "fence_miss") {
              throw new DomainError("director.turn_superseded", {
                params: {
                  conversation_id: operation.conversation_id,
                  anchor_message_id: anchor.id
                }
              });
            }
            if (appended.kind === "message_id_conflict") {
              throw new DomainError("director.message_id_conflict", {
                params: { client_message_id: command.clientMessageId }
              });
            }
            if (appended.kind === "project_not_found") {
              throw new DomainError("project.not_found", {
                params: { project_id: command.projectId }
              });
            }
            if (appended.kind === "conversation_not_found") {
              throw new DomainError("system.unknown", {
                message: "Director 最终事务找不到 operation context 主 conversation"
              });
            }
            if (appended.kind === "reused") {
              throw new IdempotencyCommittedResultMismatchError(
                commandContext.operationType,
                operation.task_id,
                "concurrent_director_reply_reuse"
              );
            }

            if (proposal && frozen?.basis.action) {
              await tx.writings.enqueue({
                id: proposal.writingId,
                writerTaskId: createUuidV7(),
                traceId: requestContext.traceId,
                userId: ctx.userId,
                tenantId: ctx.tenantId,
                projectId: command.projectId,
                chapterId: frozen.basis.workspace.chapterId,
                conversationId: operation.conversation_id,
                replyId: appended.message.id,
                action: frozen.basis.action,
                basis: frozen.basis,
                plan: parsed.plan
              });
            }
            await appendMessageEvent(tx, ctx, requestContext, appended.message);
            await appendGatewayCompletion(
              tx,
              ctx,
              requestContext,
              command.projectId,
              operation.task_id,
              taskKind,
              completionEvidence
            );
            await tx.eventStore.append({
              tenantId: ctx.tenantId,
              projectId: command.projectId,
              streamId: taskStreamId(operation.task_id),
              kind: "agent.task_completed",
              actorType: "director",
              actorId: ctx.userId,
              entityRef: { kind: "agent_task", id: operation.task_id },
              payload: {
                task_id: operation.task_id,
                duration_ms: durationMs(deps, taskStartedAt)
              },
              traceId: requestContext.traceId
            });
            const turn: DirectorTurnResult = {
              userMessage: anchor,
              assistantMessage: appended.message,
              taskId: operation.task_id
            };
            const snapshot = freezeSnapshot(() => deps.toDirectorSnapshot(turn));
            await tx.idempotency.markSucceeded({
              id: recordId,
              responseStatus: 200,
              responseBody: snapshot,
              resourceType: "conversation_message",
              resourceId: appended.message.id
            });
            return turn;
          });
          return { replayed: false, result };
        });
      }
    } catch (caught) {
      return handleFailure(caught);
    }
    // 租约内异常已由 withMainTurnLease 在 release 前收敛；此处位于租约前 catch 之外。
    return leasedOperation;
  };

  const executeAdvanceStage = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<AdvanceProjectStageCommand>,
    commandContext: Readonly<CommandContext>
  ): Promise<IdempotentOutcome<ProjectRecord>> => {
    if (commandContext.operationType !== "project.stage.advance") {
      throw new DomainError("request.validation_failed", {
        params: { field: "operation_type" }
      });
    }
    const main = await loadMain(ctx, command.projectId);
    const requestHash = computeRequestHash(commandContext.operationType, command);
    const begun = await deps.withTenantTransaction(ctx, (tx) =>
      tx.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: commandContext.operationType,
        idempotencyKey: commandContext.idempotencyKey,
        requestHash,
        expiresAt: new Date((deps.clock?.now() ?? new Date()).getTime() + DIRECTOR_IDEMPOTENCY_TTL_MS)
      })
    );
    const immediateReplay = beginReplay(begun);
    if (immediateReplay !== null) return immediateReplay;
    if (begun.kind !== "started") throw new Error("Stage begin started 收窄失败");
    const recordId = begun.record.id;
    const handleFailure = async (failure: unknown): Promise<IdempotentOutcome<ProjectRecord>> => {
      const replay = await settleFailureUntilDurable(
        deps,
        {
          ctx,
          requestContext,
          projectId: command.projectId,
          conversationId: main.conversation.id,
          recordId,
          taskStartedAt: begun.record.createdAt
        },
        failure,
        begun.record.expiresAt
      );
      if (replay !== null) return replay;
      throw surfaceClassifiedFailure(failure);
    };
    const executeLeasedAdvance = (
      fn: (execution: Readonly<LeaseExecution>) => Promise<IdempotentOutcome<ProjectRecord>>
    ): Promise<IdempotentOutcome<ProjectRecord>> =>
      withMainTurnLease(deps, ctx, main.conversation.id, fn, handleFailure);
    let leasedOperation: Promise<IdempotentOutcome<ProjectRecord>>;
    try {
      leasedOperation = executeLeasedAdvance(async (execution) => {
        await execution.assertActive();
        const project = await deps.withTenantTransaction(ctx, async (tx) => {
          const advanced = await tx.conversations.advanceProjectStage({
            projectId: command.projectId,
            conversationId: main.conversation.id,
            fromStatus: command.fromStatus,
            toStatus: command.toStatus
          });
          switch (advanced.kind) {
            case "project_not_found":
              throw new DomainError("project.not_found", {
                params: { project_id: command.projectId }
              });
            case "conversation_not_found":
              throw new DomainError("system.unknown", {
                message: "阶段推进找不到项目唯一主 conversation"
              });
            case "invalid_transition":
              throw new DomainError("project.invalid_transition", {
                params: { from_status: advanced.status, to_status: command.toStatus }
              });
            case "minimum_structure_missing":
              throw new DomainError("project.minimum_structure_missing", {
                params: { project_id: command.projectId }
              });
            case "advanced":
              break;
            default: {
              const exhaustive: never = advanced;
              throw new Error(`Stage 未处理 Repository 结果：${JSON.stringify(exhaustive)}`);
            }
          }
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: command.projectId,
            kind: "project.stage_advanced",
            kindVersion: 2,
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "project", id: command.projectId },
            payload: {
              from_status: command.fromStatus,
              to_status: command.toStatus,
              user_decision_id: command.userDecisionId
            },
            traceId: requestContext.traceId
          });
          const snapshot = freezeSnapshot(() => deps.toProjectSnapshot(advanced.project));
          await tx.idempotency.markSucceeded({
            id: recordId,
            responseStatus: 200,
            responseBody: snapshot,
            resourceType: "project",
            resourceId: advanced.project.id
          });
          return advanced.project;
        });
        return { replayed: false, result: project };
      });
    } catch (failure) {
      return handleFailure(failure);
    }
    // 与 createMessage 相同：租约内失败由 withMainTurnLease 在 release 前完成 settlement。
    return leasedOperation;
  };

  return {
    getWriting(ctx, projectId, writingId) {
      assertOpen();
      return deps.withTenantTransaction(
        ctx,
        (tx) => readWriting(tx, ctx, { projectId, id: writingId }, deps, "snapshot"),
        { readSnapshot: true }
      );
    },
    listMessages(ctx, projectId, query) {
      assertOpen();
      return deps.withTenantTransaction(ctx, async (tx) => {
        const main = requireMainConversation(
          await tx.projects.findProjectById(projectId),
          await tx.conversations.findMainByProject(projectId),
          projectId
        );
        return tx.conversations.listMessages(projectId, main.conversation.id, query);
      });
    },
    createMessage(ctx, requestContext, command, commandContext) {
      assertOpen();
      return track(
        executeCreateMessage(ctx, requestContext, command, commandContext).then((outcome) => {
          // 回复、引用和回执均已提交，主会话租约已经释放。通知失败只影响唤醒，后台按持久请求恢复。
          if (!outcome.replayed && outcome.result.assistantMessage.proposal) {
            try {
              deps.onWritingQueued?.();
            } catch (error) {
              deps.onBackgroundError?.("director.writing.wake", error);
            }
          }
          return outcome;
        })
      );
    },
    advanceStage(ctx, requestContext, command, commandContext) {
      assertOpen();
      return track(executeAdvanceStage(ctx, requestContext, command, commandContext));
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        await Promise.all([...activeOperations]);
      })();
      return closePromise;
    }
  };
}
