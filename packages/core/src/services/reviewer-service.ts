/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Reviewer textual 的快照门禁、Gateway 调用、严格报告校验与原子审核终态。
 */

import { z } from "zod";

import {
  createUuidV7,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  ErrorParamsSchema,
  InternalReviewConclusionSchema,
  InternalReviewSeveritySchema,
  PostgresTextSchema,
  ReviewReportSummarySchema,
  UuidSchema,
  type ConflictErrorCode,
  type ErrorCode,
  type ErrorParams,
  type FrozenReviewBasisV1,
  type LlmStreamErrorCode,
  type UUIDv7
} from "@narrative-maestro/shared";

import type { ChapterId, CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome, TenantDb, WithTenantTransaction } from "../db/transaction.ts";
import type { ReviewChapterCommand } from "../domain/commands.ts";
import { ReviewerTaskStartedV3Schema, ReviewOperationContextV2Schema } from "../domain/auto-review-events.ts";
import type { ReviewOperationContextV2 } from "../domain/auto-review-events.ts";
import { sameReviewId } from "../domain/auto-review-settlement.ts";
import {
  refineReviewReportSemantics,
  ReviewOverallRecommendationSchema,
  ReviewReportFactSchema,
  type ReviewReportRecord
} from "../domain/review-report.ts";
import type { ChapterRecord, EventStoreRecord, LlmUsageEventRecord } from "../domain/records.ts";
import {
  ConflictDomainError,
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
import { chapterRevisionConflict } from "./chapter-conflict.ts";
import { requireOwningProject } from "./chapter-service-support.ts";
import type { ChapterConflictCurrentMapper } from "./chapter-conflict.ts";
import type {
  AssembledContext,
  ContextOrchestrator,
  ReviewerRecentChapterRef,
  ReviewerTextualCursor
} from "./context-orchestrator.ts";
import { BudgetExceededError, ContextSourceContractError } from "./context-orchestrator.ts";
import { resolveAutoReviewRequest } from "./auto-review-request.ts";
import type { ResolvedAutoReviewRequest } from "./auto-review-request.ts";
import { sha256Hex } from "./content-hash.ts";
import { canonicalJson } from "./json-semantics.ts";
import type { GatewayAttemptEvidence } from "./llm-gateway-evidence.ts";

const REVIEWER_TASK_KIND = "chapter_review" as const;
// 公开正文上限 500k 字符约需 5 个串行切片；每个 Gateway 调用最坏含两次 120s attempt。
// 60 分钟同时覆盖 Gitea/PG/配额开销，避免仍在执行的任务被 processing 超时错误 reclaim。
const REVIEWER_IDEMPOTENCY_TTL_MS = 60 * 60 * 1_000;
const REVIEWER_RECENT_CHAPTER_LIMIT = 3;
const REVIEWER_TASK_LIFECYCLE_KINDS = [
  "agent.task_started",
  "agent.task_completed",
  "agent.task_failed"
] as const;
const REVIEWER_TASK_LIFECYCLE_CARDINALITY_PROBE_LIMIT = 3;
const MAX_USAGE_EVENT_IDS = 64;
const REVIEWER_GATEWAY_METERED_ATTEMPT_RESERVATION = 2;
const REVIEWER_SETTLEMENT_SHUTDOWN_MS = 2_000;
const REVIEWER_SETTLEMENT_RETRY_INITIAL_MS = 25;
const REVIEWER_SETTLEMENT_RETRY_MAX_MS = 1_000;

const PositivePgIntegerSchema = z.number().int().positive().max(2_147_483_647);
const ReviewerParagraphEvidenceSchema = z
  .object({
    kind: z.literal("chapter_paragraph"),
    chapter_id: UuidSchema,
    paragraph_range: z
      .tuple([PositivePgIntegerSchema, PositivePgIntegerSchema])
      .refine(([start, end]) => start <= end, {
        error: "paragraph_range 起点不得大于终点"
      })
  })
  .strict();

export const ReviewerTextualIssueOutputSchema = z
  .object({
    dimension: z.enum(["style", "character_behavior", "consistency_textual"]),
    severity: InternalReviewSeveritySchema,
    summary: PostgresTextSchema.min(1).max(1_000),
    evidence_refs: z.array(ReviewerParagraphEvidenceSchema).min(1),
    reasoning_summary: PostgresTextSchema.min(1),
    suggestion: PostgresTextSchema.min(1),
    blocks_next_chapter: z.boolean()
  })
  .strict();

export const ReviewerTextualOutputSchema = z
  .object({
    conclusion: InternalReviewConclusionSchema,
    overall_recommendation: ReviewOverallRecommendationSchema,
    issues: z.array(ReviewerTextualIssueOutputSchema)
  })
  .strict()
  .superRefine(refineReviewReportSemantics);

export type ReviewerTextualOutput = z.infer<typeof ReviewerTextualOutputSchema>;

const ReviewerRecentChapterRefSchema = z
  .object({
    chapter_id: UuidSchema,
    git_ref: PostgresTextSchema.min(7).max(64)
  })
  .strict();
const ReviewerTaskSourceSnapshotSchema = z
  .object({
    chapter_id: UuidSchema,
    chapter_revision: PositivePgIntegerSchema,
    git_ref: PostgresTextSchema.min(7).max(64),
    recent_chapters: z.array(ReviewerRecentChapterRefSchema).max(REVIEWER_RECENT_CHAPTER_LIMIT)
  })
  .strict();
const AgentTaskStartedV1PayloadSchema = z
  .object({
    task_id: UuidSchema,
    agent_type: z.literal("reviewer"),
    task_kind: z.literal(REVIEWER_TASK_KIND)
  })
  .strict();
const AgentTaskStartedV2PayloadSchema = AgentTaskStartedV1PayloadSchema.extend({
  source_snapshot: ReviewerTaskSourceSnapshotSchema
}).strict();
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

export interface ReviewerGatewayBudgetPlan {
  readonly model: string;
  readonly inputBudgetTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
}

export type ReviewerGatewayStreamEvent =
  | { readonly type: "content"; readonly text: string; readonly contentOffset: number }
  | { readonly type: "thinking"; readonly text: string; readonly redacted: boolean }
  | {
      readonly type: "progress";
      readonly stage: "calling_provider" | "streaming";
      readonly attemptNo: number;
    }
  | {
      readonly type: "usage";
      readonly attempt: { readonly callId: UUIDv7; readonly usageEventId: UUIDv7 };
    };

export interface ReviewerGatewayStreamResult {
  readonly content: string;
  readonly finalAttempt: ReviewerGatewayAttemptEvidence;
  readonly usageEventIds: readonly UUIDv7[];
}

export type ReviewerGatewayAttemptEvidence = GatewayAttemptEvidence;

export interface ReviewerLlmGatewayPort {
  planCall(input: { readonly taskKind: typeof REVIEWER_TASK_KIND }): ReviewerGatewayBudgetPlan;
  callStream(
    meterContext: {
      readonly tenantId: string;
      readonly userId: string;
      readonly projectId: string;
      readonly chapterId: string;
    },
    request: {
      readonly taskId: UUIDv7;
      readonly taskKind: typeof REVIEWER_TASK_KIND;
      readonly model?: string;
      readonly messages: AssembledContext["messages"];
      readonly inputTokensEstimate: number;
      readonly maxOutputTokens: number;
      readonly traceId: UUIDv7;
    },
    observer: { readonly onEvent: (event: ReviewerGatewayStreamEvent) => void | Promise<void> },
    options: { readonly executionSignal: AbortSignal }
  ): Promise<ReviewerGatewayStreamResult>;
}

export class ReviewerGatewayError extends Error {
  constructor(
    readonly code: LlmStreamErrorCode,
    readonly retryable: boolean,
    readonly params: ErrorParams,
    readonly usageEventIds: readonly UUIDv7[],
    readonly attempt: ReviewerGatewayAttemptEvidence | null,
    cause?: unknown
  ) {
    super(`Reviewer Gateway 调用失败：${code}`, cause === undefined ? undefined : { cause });
    this.name = "ReviewerGatewayError";
  }
}

export interface ReviewerQuotaPreflight {
  assertAllowed(
    ctx: TenantContext,
    input: { readonly projectId: ProjectId; readonly chapterId: ChapterId },
    options?: Readonly<{ readonly executionSignal?: AbortSignal }>
  ): Promise<void>;
}

export interface ReviewerService {
  review(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<ReviewChapterCommand>,
    commandContext: Readonly<CommandContext>
  ): Promise<IdempotentOutcome<ReviewReportRecord>>;
  close(): Promise<void>;
}

export interface ReviewerServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly contextOrchestrator: ContextOrchestrator;
  readonly gateway: ReviewerLlmGatewayPort;
  readonly quotaPreflight: ReviewerQuotaPreflight;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toReviewSnapshot: (report: Readonly<ReviewReportRecord>) => unknown;
  readonly createTaskId?: () => UUIDv7;
  readonly createReportId?: () => UUIDv7;
  readonly createIssueId?: () => UUIDv7;
  readonly clock?: { readonly now: () => Date };
  readonly onBackgroundError?: (context: string, error: unknown) => void;
}

interface GatewayCompletionEvidence {
  readonly finalAttempt: ReviewerGatewayAttemptEvidence;
  readonly usageEventIds: readonly UUIDv7[];
  readonly totalChunks: number;
}

interface FrozenFailure {
  readonly final: boolean;
  readonly errorCode: ErrorCode;
  readonly taskErrorCode: string;
  readonly httpStatus: number;
  readonly params: ErrorParams;
  readonly responseBody: unknown;
}

interface FailureSettlementContext {
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly projectId?: ProjectId;
  readonly chapterId: ChapterId;
  readonly autoReviewRequestId: UUIDv7;
  readonly requestStreamId: string;
  readonly gitRef: string;
  readonly recordId: string;
  readonly taskId: UUIDv7;
  readonly taskStartedAt: Date;
  readonly gatewayCompletion?: GatewayCompletionEvidence;
}

class ReviewerOutputValidationError extends Error {
  constructor(cause: unknown) {
    super("Reviewer provider 输出不符合 textual 报告 schema", { cause });
    this.name = "ReviewerOutputValidationError";
  }
}

class ReviewerServiceClosedError extends Error {
  constructor(cause?: unknown) {
    super("Reviewer service 已停止接单", cause === undefined ? undefined : { cause });
    this.name = "ReviewerServiceClosedError";
  }
}

function taskStreamId(taskId: UUIDv7): string {
  return `agent_task:${taskId}`;
}

function decodeOperationContext(value: unknown): ReviewOperationContextV2 {
  const parsed = ReviewOperationContextV2Schema.safeParse(value);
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

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id.toLowerCase() === right[index]?.toLowerCase())
  );
}

function sameRecentChapterRefs(
  left: readonly Readonly<ReviewerRecentChapterRef>[],
  right: readonly Readonly<ReviewerRecentChapterRef>[]
): boolean {
  return (
    left.length === right.length &&
    left.every((recent, index) => {
      const compared = right.at(index);
      return recent.chapterId === compared?.chapterId && recent.gitRef === compared.gitRef;
    })
  );
}

// AbortSignal 可在任意 await 窗口异步翻转；函数读取避免较早的 false 被控制流错误沿用。
function isExecutionAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function validateLifecycleEvent<T extends { readonly task_id: string }>(
  event: Readonly<EventStoreRecord>,
  kind: string,
  schema: z.ZodType<T>,
  taskId: UUIDv7
): void {
  const parsed = schema.safeParse(event.payload);
  if (event.kind !== kind || !parsed.success || parsed.data.task_id !== taskId) {
    throw new IdempotencyCommittedResultMismatchError("chapter.review", taskId, "task_lifecycle_payload");
  }
}

function validateTaskStartedEvent(event: Readonly<EventStoreRecord>, taskId: UUIDv7): void {
  const parsed =
    event.kindVersion === 1
      ? AgentTaskStartedV1PayloadSchema.safeParse(event.payload)
      : event.kindVersion === 2
        ? AgentTaskStartedV2PayloadSchema.safeParse(event.payload)
        : event.kindVersion === 3
          ? ReviewerTaskStartedV3Schema.safeParse(event.payload)
          : null;
  if (
    event.kind !== "agent.task_started" ||
    parsed === null ||
    !parsed.success ||
    parsed.data.task_id !== taskId
  ) {
    throw new IdempotencyCommittedResultMismatchError("chapter.review", taskId, "task_lifecycle_payload");
  }
}

async function readTaskLifecycle(
  tx: TenantDb,
  taskId: UUIDv7
): Promise<{
  readonly started: readonly EventStoreRecord[];
  readonly completed: readonly EventStoreRecord[];
  readonly failed: readonly EventStoreRecord[];
}> {
  const streamId = taskStreamId(taskId);
  // LLM attempt 事件可随 retry 无界增长；只读取 lifecycle kinds，避免固定窗口把唯一 start 挤出。
  // 合法流最多是 start + 一个 terminal；limit=3 既能一次性取得一致视图，也能探测额外事件。
  const events = await tx.eventStore.list({
    streamId,
    kind: REVIEWER_TASK_LIFECYCLE_KINDS,
    limit: REVIEWER_TASK_LIFECYCLE_CARDINALITY_PROBE_LIMIT
  });
  if (events.length >= REVIEWER_TASK_LIFECYCLE_CARDINALITY_PROBE_LIMIT) {
    throw new IdempotencyCommittedResultMismatchError("chapter.review", taskId, "task_lifecycle_cardinality");
  }
  const started: EventStoreRecord[] = [];
  const completed: EventStoreRecord[] = [];
  const failed: EventStoreRecord[] = [];
  for (const event of events) {
    switch (event.kind) {
      case "agent.task_started":
        validateTaskStartedEvent(event, taskId);
        started.push(event);
        break;
      case "agent.task_completed":
        validateLifecycleEvent(event, "agent.task_completed", AgentTaskCompletedPayloadSchema, taskId);
        completed.push(event);
        break;
      case "agent.task_failed":
        validateLifecycleEvent(event, "agent.task_failed", AgentTaskFailedPayloadSchema, taskId);
        failed.push(event);
        break;
      default:
        throw new IdempotencyCommittedResultMismatchError("chapter.review", taskId, "task_lifecycle_kind");
    }
  }
  return { started, completed, failed };
}

async function validateChapterSnapshot(
  ctx: TenantContext,
  tx: TenantDb,
  deps: Readonly<ReviewerServiceDeps>,
  chapter: ChapterRecord | null,
  command: Readonly<ReviewChapterCommand>
): Promise<ChapterRecord> {
  if (chapter?.deletedAt !== null) {
    throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
  }
  if (chapter.revision !== command.chapterRevision) {
    throw await chapterRevisionConflict(
      deps.toChapterConflictCurrent,
      ctx,
      tx,
      chapter,
      command.chapterRevision
    );
  }
  if (chapter.status !== "REVIEWING") {
    throw new DomainError("chapter.invalid_transition", {
      params: { from_status: chapter.status, to_status: "USER_REVIEW" }
    });
  }
  if (chapter.gitRef !== command.gitRef) {
    throw new DomainError("review.git_ref_mismatch", {
      params: {
        chapter_id: command.chapterId,
        expected_git_ref: command.gitRef,
        actual_git_ref: chapter.gitRef
      }
    });
  }
  return chapter;
}

function validateUsageRows(
  rows: readonly LlmUsageEventRecord[],
  ctx: Readonly<TenantContext>,
  projectId: ProjectId,
  chapterId: ChapterId,
  taskId: UUIDv7
): void {
  if (
    rows.some(
      (row) =>
        row.tenantId !== ctx.tenantId ||
        row.userId !== ctx.userId ||
        row.projectId !== projectId ||
        row.chapterId !== chapterId ||
        row.taskId !== taskId ||
        row.taskKind !== REVIEWER_TASK_KIND
    )
  ) {
    throw new IdempotencyCommittedResultMismatchError("chapter.review", taskId, "usage_journal_identity");
  }
}

function assertGatewayUsageCapacity(meteredAttemptsUsed: number): void {
  if (meteredAttemptsUsed + REVIEWER_GATEWAY_METERED_ATTEMPT_RESERVATION <= MAX_USAGE_EVENT_IDS) return;
  throw new DomainError("llm.gateway_circuit_tripped", {
    message: "Reviewer task usage journal 无法为下一次 Gateway 调用预留容量"
  });
}

function beginReplay(
  result: IdempotencyBeginResult
): { readonly replayed: true; readonly responseStatus: number; readonly responseBody: unknown } | null {
  switch (result.kind) {
    case "in_progress":
      throw new IdempotencyInProgressError();
    case "conflict":
      throw new IdempotencyConflictError();
    case "replay_success":
    case "replay_failure":
      return { replayed: true, responseStatus: result.responseStatus, responseBody: result.responseBody };
    case "started":
      return null;
    default: {
      const exhaustive: never = result;
      throw new Error(`Reviewer 未处理 idempotency begin 结果：${JSON.stringify(exhaustive)}`);
    }
  }
}

async function validateSettlementReplay(
  result: Readonly<IdempotencyBeginResult>,
  resolved: Readonly<ResolvedAutoReviewRequest>,
  tx: TenantDb,
  ctx: Readonly<TenantContext>
): Promise<void> {
  const settlement = resolved.settlement;
  if (settlement === null) {
    if (result.kind === "replay_success" || result.kind === "replay_failure") {
      throw new IdempotencyCommittedResultMismatchError(
        "chapter.review",
        resolved.requestId,
        "missing_settlement"
      );
    }
    return;
  }
  const stored = await tx.autoReviewProjection.findOperation({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    idempotencyKey: resolved.idempotencyKey
  });
  const operation = ReviewOperationContextV2Schema.safeParse(stored?.operationContext);
  if (
    stored?.requestHash !== resolved.requestHash ||
    !operation.success ||
    operation.data.auto_review_request_id.toLowerCase() !== resolved.requestId.toLowerCase() ||
    operation.data.chapter_id.toLowerCase() !== resolved.chapterId.toLowerCase() ||
    operation.data.task_id.toLowerCase() !== settlement.taskId.toLowerCase()
  ) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      resolved.requestId,
      "settlement_operation"
    );
  }
  if (settlement.kind === "report" && result.kind === "replay_success") {
    const snapshot = ReviewReportSummarySchema.safeParse(result.responseBody);
    const basis = resolved.payload.review_basis;
    if (
      result.responseStatus === 200 &&
      stored.status === "succeeded" &&
      stored.resourceId?.toLowerCase() === settlement.reportId.toLowerCase() &&
      operation.data.report_id.toLowerCase() === settlement.reportId.toLowerCase() &&
      snapshot.success &&
      snapshot.data.id.toLowerCase() === settlement.reportId.toLowerCase() &&
      snapshot.data.chapter_id.toLowerCase() === resolved.chapterId.toLowerCase() &&
      snapshot.data.reviewed_chapter_revision === resolved.payload.chapter_revision &&
      snapshot.data.reviewed_git_ref === resolved.payload.git_ref &&
      snapshot.data.reviewed_rule_id?.toLowerCase() === basis.rule_id.toLowerCase() &&
      snapshot.data.reviewed_rule_revision === basis.rule_revision &&
      snapshot.data.reviewed_author_intent_ids !== undefined &&
      sameIds(snapshot.data.reviewed_author_intent_ids, basis.author_intent_ids)
    )
      return;
  }
  if (settlement.kind === "failed" && result.kind === "replay_failure") {
    const failure = z
      .object({ error_code: ErrorCodeSchema, params: ErrorParamsSchema })
      .loose()
      .safeParse(result.responseBody);
    if (
      failure.success &&
      stored.status === "failed_final" &&
      stored.errorCode === settlement.errorCode &&
      result.responseStatus === ERROR_HTTP_STATUS[settlement.errorCode] &&
      failure.data.error_code === settlement.errorCode &&
      canonicalJson(failure.data.params) === canonicalJson(settlement.params)
    )
      return;
  }
  throw new IdempotencyCommittedResultMismatchError(
    "chapter.review",
    resolved.requestId,
    "settlement_replay"
  );
}

function classifyFailure(error: unknown): FrozenFailure {
  if (error instanceof ConflictDomainError) {
    // 泛型 class 经 instanceof 收窄会退化为 any；恢复构造器约束的错误码上界。
    const conflict = error as ConflictDomainError<ConflictErrorCode>;
    return {
      final: true,
      errorCode: conflict.code,
      taskErrorCode: conflict.code,
      httpStatus: conflict.httpStatus,
      params: conflict.params,
      responseBody: {
        error_code: conflict.code,
        params: conflict.params,
        current: conflict.current
      }
    };
  }
  if (error instanceof DomainError) {
    return {
      final: error.idempotencyFinal,
      errorCode: error.code,
      taskErrorCode: error.code,
      httpStatus: error.httpStatus,
      params: error.params,
      responseBody: { error_code: error.code, params: error.params }
    };
  }
  if (
    error instanceof ReviewerGatewayError ||
    error instanceof ReviewerOutputValidationError ||
    error instanceof BudgetExceededError
  ) {
    const gatewayCode =
      error instanceof ReviewerGatewayError
        ? error.code
        : error instanceof ReviewerOutputValidationError
          ? "llm.schema_validation_failed"
          : "llm.budget_exceeded";
    const retryable = error instanceof ReviewerGatewayError && error.retryable;
    const params: ErrorParams =
      error instanceof BudgetExceededError
        ? {
            gateway_error_code: gatewayCode,
            input_budget_tokens: error.inputBudgetTokens,
            required_tokens: error.requiredTokens
          }
        : { gateway_error_code: gatewayCode };
    return {
      final: !retryable,
      errorCode: "llm.gateway_circuit_tripped",
      taskErrorCode: gatewayCode,
      httpStatus: ERROR_HTTP_STATUS["llm.gateway_circuit_tripped"],
      params,
      responseBody: { error_code: "llm.gateway_circuit_tripped", params }
    };
  }
  if (error instanceof ReviewerServiceClosedError) {
    const params = { dependency: "reviewer_shutdown" } as const;
    return {
      final: false,
      errorCode: "system.dependency_unavailable",
      taskErrorCode: "system.dependency_unavailable",
      httpStatus: ERROR_HTTP_STATUS["system.dependency_unavailable"],
      params,
      responseBody: { error_code: "system.dependency_unavailable", params }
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
      taskErrorCode: "system.unknown",
      httpStatus: ERROR_HTTP_STATUS["system.unknown"],
      params: {},
      responseBody: { error_code: "system.unknown", params: {} }
    };
  }
  return {
    final: false,
    errorCode: "system.unknown",
    taskErrorCode: "system.unknown",
    httpStatus: ERROR_HTTP_STATUS["system.unknown"],
    params: {},
    responseBody: { error_code: "system.unknown", params: {} }
  };
}

function surfaceFailure(error: unknown): DomainError {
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

function durationMs(deps: Readonly<ReviewerServiceDeps>, startedAt: Date): number {
  return Math.max(0, (deps.clock?.now() ?? new Date()).getTime() - startedAt.getTime());
}

async function ensureTaskStarted(input: {
  readonly tx: TenantDb;
  readonly ctx: Readonly<TenantContext>;
  readonly requestContext: Readonly<RequestContext>;
  readonly projectId: ProjectId;
  readonly taskId: UUIDv7;
  readonly chapter: Readonly<ChapterRecord>;
  readonly command: Readonly<ReviewChapterCommand>;
  readonly basis: Readonly<FrozenReviewBasisV1>;
}): Promise<readonly ReviewerRecentChapterRef[]> {
  const { started, completed, failed } = await readTaskLifecycle(input.tx, input.taskId);
  if (started.length > 1 || completed.length !== 0 || failed.length !== 0) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      input.taskId,
      "task_lifecycle_cardinality"
    );
  }
  if (started.length === 1) {
    const event = started[0];
    const parsed = ReviewerTaskStartedV3Schema.safeParse(event?.payload);
    if (
      event?.kindVersion !== 3 ||
      !parsed.success ||
      event.tenantId !== input.ctx.tenantId ||
      event.projectId !== input.projectId ||
      event.actorType !== "reviewer" ||
      event.actorId !== input.ctx.userId ||
      event.entityRef.kind !== "agent_task" ||
      event.entityRef.id !== input.taskId ||
      event.causeEventId !== input.command.autoReviewRequestId ||
      parsed.data.source_snapshot.auto_review_request_id !== input.command.autoReviewRequestId ||
      !sameReviewId(parsed.data.source_snapshot.chapter_id, input.command.chapterId) ||
      parsed.data.source_snapshot.chapter_revision !== input.command.chapterRevision ||
      parsed.data.source_snapshot.git_ref !== input.command.gitRef ||
      parsed.data.source_snapshot.rule_id !== input.basis.rule_id ||
      parsed.data.source_snapshot.rule_revision !== input.basis.rule_revision ||
      !sameIds(parsed.data.source_snapshot.author_intent_ids, input.basis.author_intent_ids)
    ) {
      throw new IdempotencyCommittedResultMismatchError(
        "chapter.review",
        input.taskId,
        "reviewer_source_snapshot"
      );
    }
    return parsed.data.source_snapshot.recent_chapters.map((recent) => ({
      chapterId: recent.chapter_id,
      gitRef: recent.git_ref
    }));
  }

  const recentChapters = await input.tx.chapters.findRecentPublishedBefore({
    projectId: input.chapter.projectId,
    volumeId: input.chapter.volumeId,
    chapterNumber: input.chapter.chapterNumber,
    limit: REVIEWER_RECENT_CHAPTER_LIMIT
  });
  const recentChapterRefs = recentChapters.map((recent): ReviewerRecentChapterRef => {
    if (recent.gitRef === null) {
      throw new ContextSourceContractError("Reviewer 最近章节查询返回 git_ref=null");
    }
    return { chapterId: recent.id, gitRef: recent.gitRef };
  });
  await input.tx.eventStore.append({
    tenantId: input.ctx.tenantId,
    projectId: input.projectId,
    streamId: taskStreamId(input.taskId),
    kind: "agent.task_started",
    kindVersion: 3,
    actorType: "reviewer",
    actorId: input.ctx.userId,
    entityRef: { kind: "agent_task", id: input.taskId },
    causeEventId: input.command.autoReviewRequestId,
    payload: {
      task_id: input.taskId,
      agent_type: "reviewer",
      task_kind: REVIEWER_TASK_KIND,
      source_snapshot: {
        auto_review_request_id: input.command.autoReviewRequestId,
        chapter_id: input.command.chapterId,
        chapter_revision: input.command.chapterRevision,
        git_ref: input.command.gitRef,
        rule_id: input.basis.rule_id,
        rule_revision: input.basis.rule_revision,
        author_intent_ids: input.basis.author_intent_ids,
        recent_chapters: recentChapterRefs.map((recent) => ({
          chapter_id: recent.chapterId,
          git_ref: recent.gitRef
        }))
      }
    },
    traceId: input.requestContext.traceId
  });
  return recentChapterRefs;
}

function parseTextualOutput(
  content: string,
  paragraphRanges: Readonly<Record<string, readonly (readonly [number, number])[]>>,
  emptyCurrentChapter: boolean
): ReviewerTextualOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch (error) {
    throw new ReviewerOutputValidationError(error);
  }
  const parsed = ReviewerTextualOutputSchema.safeParse(raw);
  if (!parsed.success) throw new ReviewerOutputValidationError(parsed.error);
  if (
    emptyCurrentChapter &&
    (parsed.data.conclusion !== "must_revise" ||
      parsed.data.overall_recommendation !== "rewrite_chapter" ||
      parsed.data.issues.length !== 0)
  ) {
    throw new ReviewerOutputValidationError(
      new Error("Reviewer 空正文结论必须为 must_revise/rewrite_chapter 且 issues 为空")
    );
  }
  for (const issue of parsed.data.issues) {
    for (const evidence of issue.evidence_refs) {
      const visibleRanges = paragraphRanges[evidence.chapter_id];
      const [evidenceStart, evidenceEnd] = evidence.paragraph_range;
      if (
        !visibleRanges?.some(([visibleStart, visibleEnd]) => {
          return evidenceStart >= visibleStart && evidenceEnd <= visibleEnd;
        })
      ) {
        throw new ReviewerOutputValidationError(
          new Error(`本次切片不可寻址 paragraph evidence：${evidence.chapter_id}`)
        );
      }
    }
  }
  return parsed.data;
}

function buildReport(input: {
  readonly ctx: Readonly<TenantContext>;
  readonly projectId: ProjectId;
  readonly command: Readonly<ReviewChapterCommand>;
  readonly operation: Readonly<ReviewOperationContextV2>;
  readonly basis: Readonly<FrozenReviewBasisV1>;
  readonly output: Readonly<ReviewerTextualOutput>;
  readonly createIssueId: () => UUIDv7;
}) {
  return ReviewReportFactSchema.parse({
    id: input.operation.report_id,
    tenantId: input.ctx.tenantId,
    projectId: input.projectId,
    chapterId: input.command.chapterId,
    reviewedChapterRevision: input.command.chapterRevision,
    reviewedGitRef: input.command.gitRef,
    reviewedRuleId: input.basis.rule_id,
    reviewedRuleRevision: input.basis.rule_revision,
    reviewedAuthorIntentIds: input.basis.author_intent_ids,
    conclusion: input.output.conclusion,
    overallRecommendation: input.output.overall_recommendation,
    issues: input.output.issues.map((issue) => ({
      issue_id: input.createIssueId(),
      dimension: issue.dimension,
      severity: issue.severity,
      layer: "textual" as const,
      round: "textual" as const,
      summary: issue.summary,
      evidence_refs: issue.evidence_refs,
      reasoning_summary: issue.reasoning_summary,
      suggestion: issue.suggestion,
      blocks_next_chapter: issue.blocks_next_chapter
    })),
    crossChapterSignals: []
  });
}

function mergeTextualSliceOutputs(
  outputs: readonly Readonly<ReviewerTextualOutput>[]
): ReviewerTextualOutput {
  const first = outputs[0];
  if (first === undefined) {
    throw new ContextSourceContractError("Reviewer textual 任务没有任何切片输出");
  }
  if (outputs.length === 1) return first;

  const conclusionOrder: readonly ReviewerTextualOutput["conclusion"][] = [
    "pass",
    "proceed_with_issues",
    "must_revise",
    "must_rollback"
  ];
  const recommendationOrder: readonly ReviewerTextualOutput["overall_recommendation"][] = [
    "continue",
    "local_revise",
    "rewrite_chapter",
    "rollback_outline"
  ];
  const strongest = <T extends string>(values: readonly T[], order: readonly T[]): T =>
    values.reduce((selected, value) => (order.indexOf(value) > order.indexOf(selected) ? value : selected));
  const issues = outputs.flatMap((output) => output.issues);
  const hasBlocking = issues.some((issue) => issue.severity === "blocking");
  const importantCount = issues.filter((issue) => issue.severity === "important").length;
  const providerConclusion = strongest(
    outputs.map((output) => output.conclusion),
    conclusionOrder
  );
  const conclusion =
    !hasBlocking && importantCount >= 2 ? ("proceed_with_issues" as const) : providerConclusion;

  return ReviewerTextualOutputSchema.parse({
    conclusion,
    overall_recommendation: strongest(
      outputs.map((output) => output.overall_recommendation),
      recommendationOrder
    ),
    issues
  });
}

async function appendLlmFailureEvidence(
  tx: TenantDb,
  settlement: Readonly<FailureSettlementContext>,
  failure: Readonly<FrozenFailure>,
  originalError: unknown
): Promise<void> {
  const gatewayError = originalError instanceof ReviewerGatewayError ? originalError : null;
  const schemaError = originalError instanceof ReviewerOutputValidationError;
  if (gatewayError === null && !schemaError && settlement.gatewayCompletion === undefined) return;
  const projectId = settlement.projectId;
  if (projectId === undefined) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      settlement.taskId,
      "missing_project_for_llm_failure"
    );
  }
  const usageRows = await tx.usage.listTaskUsage(settlement.taskId, settlement.chapterId);
  validateUsageRows(usageRows, settlement.ctx, projectId, settlement.chapterId, settlement.taskId);
  const usageEventIds = usageRows.map((row) => row.id);
  const referenced = gatewayError?.usageEventIds ?? settlement.gatewayCompletion?.usageEventIds ?? [];
  if (referenced.some((id) => !usageEventIds.includes(id))) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      settlement.taskId,
      "gateway_failure_usage_ids"
    );
  }
  const finalAttempt = gatewayError?.attempt ?? settlement.gatewayCompletion?.finalAttempt;
  if (gatewayError === null && !schemaError && failure.final && settlement.gatewayCompletion !== undefined) {
    const finalUsage = usageRows.at(-1);
    if (
      finalUsage?.status !== "succeeded" ||
      finalUsage.callId !== settlement.gatewayCompletion.finalAttempt.callId ||
      new Set(usageRows.map((row) => row.currency)).size !== 1
    ) {
      throw new IdempotencyCommittedResultMismatchError(
        "chapter.review",
        settlement.taskId,
        "post_call_completion_evidence"
      );
    }
    await tx.eventStore.append({
      tenantId: settlement.ctx.tenantId,
      projectId,
      streamId: taskStreamId(settlement.taskId),
      kind: "llm.stream_completed",
      actorType: "reviewer",
      actorId: settlement.ctx.userId,
      entityRef: { kind: "agent_task", id: settlement.taskId },
      payload: {
        task_id: settlement.taskId,
        final_call_id: settlement.gatewayCompletion.finalAttempt.callId,
        usage_event_ids: usageEventIds,
        total_chunks: settlement.gatewayCompletion.totalChunks,
        total_tokens: usageRows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0),
        cost_microunits: usageRows.reduce((total, row) => total + row.costMicrounits, 0),
        currency: finalUsage.currency,
        completion_status: "succeeded"
      },
      traceId: settlement.requestContext.traceId
    });
    return;
  }
  await tx.eventStore.append({
    tenantId: settlement.ctx.tenantId,
    projectId,
    streamId: taskStreamId(settlement.taskId),
    kind: "llm.error_occurred",
    actorType: "reviewer",
    actorId: settlement.ctx.userId,
    entityRef: { kind: "agent_task", id: settlement.taskId },
    payload: {
      task_id: settlement.taskId,
      ...(finalAttempt === undefined ? {} : { call_id: finalAttempt.callId }),
      attempt_no: finalAttempt?.attemptNo ?? 0,
      usage_event_ids: usageEventIds,
      error_kind: schemaError
        ? "llm.schema_validation_failed"
        : (gatewayError?.code ?? failure.taskErrorCode),
      retry_count: finalAttempt?.retryCount ?? 0,
      usage_available: usageEventIds.length > 0
    },
    traceId: settlement.requestContext.traceId
  });
}

async function appendFailureEvidence(
  tx: TenantDb,
  deps: Readonly<ReviewerServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  failure: Readonly<FrozenFailure>,
  originalError: unknown
): Promise<void> {
  const recoveredProjectId =
    settlement.projectId ?? (await tx.chapters.findChapterById(settlement.chapterId))?.projectId;
  const effectiveSettlement: FailureSettlementContext = {
    ...settlement,
    ...(recoveredProjectId === undefined ? {} : { projectId: recoveredProjectId })
  };
  const { started, completed, failed } = await readTaskLifecycle(tx, effectiveSettlement.taskId);
  if (started.length === 0) {
    if (completed.length !== 0 || failed.length !== 0) {
      throw new IdempotencyCommittedResultMismatchError(
        "chapter.review",
        effectiveSettlement.taskId,
        "task_terminal_without_start"
      );
    }
    return;
  }
  if (started.length !== 1 || completed.length !== 0 || failed.length !== 0) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      effectiveSettlement.taskId,
      "task_terminal_cardinality"
    );
  }
  if (effectiveSettlement.projectId === undefined) {
    throw new IdempotencyCommittedResultMismatchError(
      "chapter.review",
      effectiveSettlement.taskId,
      "missing_project_for_started_task"
    );
  }
  await appendLlmFailureEvidence(tx, effectiveSettlement, failure, originalError);
  // failed_retryable 会复用同一 task_id；提前写 task_failed 会制造 completed/failed 双终态。
  if (!failure.final) return;
  await tx.eventStore.append({
    tenantId: effectiveSettlement.ctx.tenantId,
    projectId: effectiveSettlement.projectId,
    streamId: taskStreamId(effectiveSettlement.taskId),
    kind: "agent.task_failed",
    actorType: "reviewer",
    actorId: effectiveSettlement.ctx.userId,
    entityRef: { kind: "agent_task", id: effectiveSettlement.taskId },
    payload: {
      task_id: effectiveSettlement.taskId,
      error_code: failure.taskErrorCode,
      retryable: false,
      duration_ms: durationMs(deps, effectiveSettlement.taskStartedAt)
    },
    traceId: effectiveSettlement.requestContext.traceId
  });
}

async function settleFailure(
  deps: Readonly<ReviewerServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  originalError: unknown
): Promise<{
  readonly replayed: true;
  readonly responseStatus: number;
  readonly responseBody: unknown;
} | null> {
  const failure = classifyFailure(originalError);
  const transition = await deps.withTenantTransaction(
    settlement.ctx,
    async (tx) => {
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
        if (failure.final) {
          if (settlement.projectId === undefined) {
            throw new IdempotencyCommittedResultMismatchError(
              "chapter.review",
              settlement.taskId,
              "missing_project_for_auto_failure"
            );
          }
          await tx.eventStore.append({
            tenantId: settlement.ctx.tenantId,
            projectId: settlement.projectId,
            streamId: settlement.requestStreamId,
            kind: "review.auto_failed",
            kindVersion: 1,
            actorType: "reviewer",
            actorId: settlement.ctx.userId,
            entityRef: { kind: "chapter", id: settlement.chapterId },
            causeEventId: settlement.autoReviewRequestId,
            gitRef: settlement.gitRef,
            payload: {
              auto_review_request_id: settlement.autoReviewRequestId,
              task_id: settlement.taskId,
              chapter_id: settlement.chapterId,
              error_code: failure.errorCode,
              params: failure.params
            },
            traceId: settlement.requestContext.traceId
          });
        }
      }
      return result;
    },
    { statementTimeoutMs: REVIEWER_SETTLEMENT_SHUTDOWN_MS }
  );
  if (transition.kind === "already_succeeded" || transition.kind === "already_failed_final") {
    return {
      replayed: true,
      responseStatus: transition.responseStatus,
      responseBody: transition.responseBody
    };
  }
  return null;
}

async function settleFailureUntilDurable(
  deps: Readonly<ReviewerServiceDeps>,
  settlement: Readonly<FailureSettlementContext>,
  originalError: unknown,
  expiresAt: Date,
  shutdownDeadline: () => number
): ReturnType<typeof settleFailure> {
  const maximumElapsedMs = Math.max(0, expiresAt.getTime() - (deps.clock?.now() ?? new Date()).getTime());
  const startedAt = Date.now();
  let retryDelayMs = REVIEWER_SETTLEMENT_RETRY_INITIAL_MS;
  for (;;) {
    try {
      return await settleFailure(deps, settlement, originalError);
    } catch (markError) {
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
      deps.onBackgroundError?.("reviewer.idempotency.mark_failure", markError);
      const remaining = () => Math.min(startedAt + maximumElapsedMs, shutdownDeadline()) - Date.now();
      const delay = Math.min(retryDelayMs, remaining());
      if (delay > 0)
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
        });
      if (remaining() <= 0) {
        throw new DomainError("system.dependency_unavailable", {
          params: { dependency: "postgresql" },
          idempotencyFinal: false,
          message: "Reviewer 失败终态在结算期限内未能持久化",
          cause: markError
        });
      }

      retryDelayMs = Math.min(retryDelayMs * 2, REVIEWER_SETTLEMENT_RETRY_MAX_MS);
    }
  }
}

/** 只查重放时遇到需要实际执行的 claim，回滚当前事务，等执行位空闲后重新取得它。 */
class RequiresReviewerSlot extends Error {}

export function createReviewerService(deps: Readonly<ReviewerServiceDeps>): ReviewerService {
  const createTaskId = deps.createTaskId ?? createUuidV7;
  const createReportId = deps.createReportId ?? createUuidV7;
  const createIssueId = deps.createIssueId ?? createUuidV7;
  const shutdown = new AbortController();
  let settlementDeadline = Infinity;
  const activeOperations = new Set<Promise<void>>();
  let executionTail: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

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

  const execute = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    rawCommand: Readonly<ReviewChapterCommand>,
    commandContext: Readonly<CommandContext>,
    replayOnly: boolean
  ): Promise<IdempotentOutcome<ReviewReportRecord>> => {
    if (commandContext.operationType !== "chapter.review") {
      throw new DomainError("request.validation_failed", { params: { field: "operation_type" } });
    }
    if (shutdown.signal.aborted) {
      throw new DomainError("system.dependency_unavailable", {
        params: { dependency: "reviewer_shutdown" },
        idempotencyFinal: false
      });
    }

    const { begun, resolved, operation } = await deps.withTenantTransaction(ctx, async (tx) => {
      // 与成功事务使用相同锁顺序，使章节状态和 settlement 在读取期间不会跨越提交边界。
      await tx.chapters.lockChapterForReviewDecision(rawCommand.chapterId);
      const resolve = () =>
        resolveAutoReviewRequest(ctx, tx, {
          requestId: rawCommand.autoReviewRequestId,
          chapterId: rawCommand.chapterId,
          chapterRevision: rawCommand.chapterRevision,
          gitRef: rawCommand.gitRef,
          round: rawCommand.round,
          idempotencyKey: commandContext.idempotencyKey
        });
      let resolved = await resolve();
      const candidate: ReviewOperationContextV2 = {
        v: 2,
        auto_review_request_id: resolved.requestId,
        task_id: createTaskId(),
        report_id: createReportId(),
        chapter_id: resolved.chapterId
      };
      const begun = await tx.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: commandContext.operationType,
        idempotencyKey: commandContext.idempotencyKey,
        requestHash: resolved.requestHash,
        operationContext: candidate,
        expiresAt: new Date((deps.clock?.now() ?? new Date()).getTime() + REVIEWER_IDEMPOTENCY_TTL_MS)
      });
      // 失败事务无需章节锁；begin 看见终态后复读同一请求，再判断证据是否缺失。
      if (begun.kind === "replay_failure" && resolved.settlement === null) resolved = await resolve();
      await validateSettlementReplay(begun, resolved, tx, ctx);
      if (replayOnly && begun.kind === "started") throw new RequiresReviewerSlot();
      const operation =
        begun.kind === "started" ? decodeOperationContext(begun.record.operationContext) : null;
      if (
        operation !== null &&
        (operation.chapter_id.toLowerCase() !== resolved.chapterId.toLowerCase() ||
          operation.auto_review_request_id.toLowerCase() !== resolved.requestId.toLowerCase())
      ) {
        throw new IdempotencyCommittedResultMismatchError(
          commandContext.operationType,
          operation.task_id,
          "operation_context_request_identity"
        );
      }
      return { begun, resolved, operation };
    });
    const immediateReplay = beginReplay(begun);
    if (immediateReplay !== null) return immediateReplay;
    if (begun.kind !== "started" || operation === null) throw new Error("Reviewer begin started 收窄失败");

    const command = { ...rawCommand, autoReviewRequestId: resolved.requestId, chapterId: resolved.chapterId };
    let projectId: ProjectId = resolved.projectId;
    let gatewayCompletion: GatewayCompletionEvidence | undefined;
    try {
      const prepared = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await validateChapterSnapshot(
          ctx,
          tx,
          deps,
          await tx.chapters.findChapterById(command.chapterId),
          command
        );
        const project = await tx.projects.findProjectById(chapter.projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", {
            params: { chapter_id: command.chapterId }
          });
        }
        const usageRows = await tx.usage.listTaskUsage(operation.task_id, command.chapterId);
        validateUsageRows(usageRows, ctx, project.id, command.chapterId, operation.task_id);
        assertGatewayUsageCapacity(usageRows.length);
        const recentChapterRefs = await ensureTaskStarted({
          tx,
          ctx,
          requestContext,
          projectId: project.id,
          taskId: operation.task_id,
          chapter,
          command,
          basis: resolved.payload.review_basis
        });
        return { projectId: project.id, meteredAttemptsUsed: usageRows.length, recentChapterRefs };
      });
      projectId = prepared.projectId;
      const reviewProjectId = prepared.projectId;
      shutdown.signal.throwIfAborted();

      await deps.quotaPreflight.assertAllowed(
        ctx,
        { projectId: reviewProjectId, chapterId: command.chapterId },
        { executionSignal: shutdown.signal }
      );
      shutdown.signal.throwIfAborted();

      const plan = deps.gateway.planCall({ taskKind: REVIEWER_TASK_KIND });
      const sliceOutputs: ReviewerTextualOutput[] = [];
      const allGatewayUsageEventIds: UUIDv7[] = [];
      let reviewerCursor: ReviewerTextualCursor | undefined;
      let gatewayResult: ReviewerGatewayStreamResult | undefined;
      let totalChunks = 0;
      let meteredAttemptsUsed = prepared.meteredAttemptsUsed;
      for (;;) {
        assertGatewayUsageCapacity(meteredAttemptsUsed);
        if (sliceOutputs.length > 0) {
          await deps.quotaPreflight.assertAllowed(
            ctx,
            { projectId: reviewProjectId, chapterId: command.chapterId },
            { executionSignal: shutdown.signal }
          );
          shutdown.signal.throwIfAborted();
        }
        let assembled: AssembledContext;
        try {
          assembled = await deps.contextOrchestrator.assemble(
            ctx,
            {
              projectId: reviewProjectId,
              agent: "reviewer",
              taskKind: REVIEWER_TASK_KIND,
              assemblyTemplate: "reviewer_textual",
              chapterId: command.chapterId,
              chapterRevision: command.chapterRevision,
              gitRef: command.gitRef,
              autoReviewRequestId: command.autoReviewRequestId,
              reviewerRecentChapterRefs: prepared.recentChapterRefs,
              reviewerBasis: resolved.payload.review_basis,
              inputBudgetTokens: plan.inputBudgetTokens,
              taskId: operation.task_id,
              ...(reviewerCursor === undefined ? {} : { reviewerTextualCursor: reviewerCursor })
            },
            { executionSignal: shutdown.signal }
          );
        } catch (error) {
          if (isExecutionAborted(shutdown.signal)) throw new ReviewerServiceClosedError(error);
          throw error;
        }
        const sourceSnapshot = assembled.metadata.sourceSnapshot;
        if (
          sourceSnapshot.kind !== "reviewer_textual" ||
          sourceSnapshot.autoReviewRequestId !== command.autoReviewRequestId ||
          sourceSnapshot.chapterRevision !== command.chapterRevision ||
          sourceSnapshot.gitRef !== command.gitRef ||
          sourceSnapshot.ruleId !== resolved.payload.review_basis.rule_id ||
          sourceSnapshot.ruleRevision !== resolved.payload.review_basis.rule_revision ||
          canonicalJson(sourceSnapshot.authorIntentIds) !==
            canonicalJson(resolved.payload.review_basis.author_intent_ids) ||
          sourceSnapshot.reviewBasisHash !== sha256Hex(canonicalJson(resolved.payload.review_basis)) ||
          !sameRecentChapterRefs(sourceSnapshot.recentChapterRefs, prepared.recentChapterRefs) ||
          assembled.metadata.taskId !== operation.task_id
        ) {
          throw new ContextSourceContractError("Reviewer Context snapshot 与审核命令不一致");
        }

        const contentChunks: string[] = [];
        const observedUsageIds: UUIDv7[] = [];
        let sliceGatewayResult: ReviewerGatewayStreamResult;
        try {
          sliceGatewayResult = await deps.gateway.callStream(
            {
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              projectId: reviewProjectId,
              chapterId: command.chapterId
            },
            {
              taskId: operation.task_id,
              taskKind: REVIEWER_TASK_KIND,
              model: plan.model,
              messages: assembled.messages,
              inputTokensEstimate: assembled.metadata.totalTokensUsed,
              maxOutputTokens: plan.maxOutputTokens,
              traceId: requestContext.traceId
            },
            {
              onEvent: (event) => {
                if (event.type === "content") contentChunks.push(event.text);
                if (event.type === "usage") observedUsageIds.push(event.attempt.usageEventId);
              }
            },
            { executionSignal: shutdown.signal }
          );
        } catch (error) {
          if (isExecutionAborted(shutdown.signal)) throw new ReviewerServiceClosedError(error);
          throw error;
        }
        const aggregate = contentChunks.join("");
        totalChunks += contentChunks.length;
        allGatewayUsageEventIds.push(...sliceGatewayResult.usageEventIds);
        // Gateway 已返回即先冻结全部已发生的物理调用证据；后续切片协议/schema 失败仍可精确审计。
        gatewayCompletion = {
          finalAttempt: sliceGatewayResult.finalAttempt,
          usageEventIds: [...allGatewayUsageEventIds],
          totalChunks
        };
        if (
          aggregate.length === 0 ||
          aggregate !== sliceGatewayResult.content ||
          sliceGatewayResult.usageEventIds.length === 0 ||
          new Set(allGatewayUsageEventIds).size !== allGatewayUsageEventIds.length ||
          !sameIds(observedUsageIds, sliceGatewayResult.usageEventIds)
        ) {
          throw new ReviewerGatewayError(
            "llm.provider_protocol_error",
            false,
            {},
            sliceGatewayResult.usageEventIds,
            sliceGatewayResult.finalAttempt
          );
        }
        sliceOutputs.push(
          parseTextualOutput(
            aggregate,
            sourceSnapshot.evidenceParagraphRanges,
            sourceSnapshot.currentChapterSlice.totalParagraphs === 0
          )
        );
        meteredAttemptsUsed += sliceGatewayResult.usageEventIds.length;
        gatewayResult = sliceGatewayResult;
        const nextCursor = sourceSnapshot.currentChapterSlice.nextCursor;
        if (
          nextCursor !== null &&
          reviewerCursor?.paragraphNo === nextCursor.paragraphNo &&
          reviewerCursor.charOffset === nextCursor.charOffset
        ) {
          throw new ContextSourceContractError("Reviewer textual 切片 cursor 未向前推进");
        }
        reviewerCursor = nextCursor ?? undefined;
        if (nextCursor === null) break;
      }
      const finalGatewayResult = gatewayResult;
      const output = mergeTextualSliceOutputs(sliceOutputs);
      const reportFact = buildReport({
        ctx,
        projectId: reviewProjectId,
        command,
        operation,
        basis: resolved.payload.review_basis,
        output,
        createIssueId
      });
      shutdown.signal.throwIfAborted();

      const result = await deps.withTenantTransaction(ctx, async (tx) => {
        // 报告和事件都引用作品，须在更新章节前取得作品锁，避免与确认安排互等。
        await requireOwningProject(tx, reviewProjectId, command.chapterId, "share");
        const before = await validateChapterSnapshot(
          ctx,
          tx,
          deps,
          await tx.chapters.findChapterById(command.chapterId),
          command
        );
        const after = await tx.chapters.updateChapterStatus({
          chapterId: command.chapterId,
          fromStatus: "REVIEWING",
          toStatus: "USER_REVIEW",
          expectedRevision: command.chapterRevision
        });
        if (after === null) {
          await validateChapterSnapshot(
            ctx,
            tx,
            deps,
            await tx.chapters.findChapterById(command.chapterId),
            command
          );
          throw new IdempotencyCommittedResultMismatchError(
            commandContext.operationType,
            operation.task_id,
            "chapter_transition_cas_without_visible_change"
          );
        }
        const report = await tx.reviewReports.insertReport(reportFact);
        const usageRows = await tx.usage.listTaskUsage(operation.task_id, command.chapterId);
        validateUsageRows(usageRows, ctx, reviewProjectId, command.chapterId, operation.task_id);
        const usageEventIds = usageRows.map((row) => row.id);
        const finalUsage = usageRows.at(-1);
        if (
          usageRows.length === 0 ||
          usageRows.length > MAX_USAGE_EVENT_IDS ||
          finalUsage?.status !== "succeeded" ||
          finalUsage.callId !== finalGatewayResult.finalAttempt.callId ||
          allGatewayUsageEventIds.some((id) => !usageEventIds.includes(id)) ||
          new Set(usageRows.map((row) => row.currency)).size !== 1
        ) {
          throw new IdempotencyCommittedResultMismatchError(
            commandContext.operationType,
            operation.task_id,
            "llm_completion_evidence"
          );
        }
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: reviewProjectId,
          streamId: taskStreamId(operation.task_id),
          kind: "llm.stream_completed",
          actorType: "reviewer",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: operation.task_id },
          payload: {
            task_id: operation.task_id,
            final_call_id: finalGatewayResult.finalAttempt.callId,
            usage_event_ids: usageEventIds,
            total_chunks: totalChunks,
            total_tokens: usageRows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0),
            cost_microunits: usageRows.reduce((total, row) => total + row.costMicrounits, 0),
            currency: finalUsage.currency,
            completion_status: "succeeded"
          },
          gitRef: command.gitRef,
          traceId: requestContext.traceId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: reviewProjectId,
          streamId: resolved.streamId,
          kind: "review.report_created",
          kindVersion: 3,
          actorType: "reviewer",
          actorId: ctx.userId,
          entityRef: { kind: "chapter", id: command.chapterId },
          causeEventId: command.autoReviewRequestId,
          payload: {
            auto_review_request_id: command.autoReviewRequestId,
            task_id: operation.task_id,
            report_id: report.id,
            chapter_id: command.chapterId,
            reviewed_chapter_revision: command.chapterRevision,
            reviewed_git_ref: command.gitRef,
            reviewed_rule_id: resolved.payload.review_basis.rule_id,
            reviewed_rule_revision: resolved.payload.review_basis.rule_revision,
            reviewed_author_intent_ids: resolved.payload.review_basis.author_intent_ids,
            round: "textual",
            textual_issue_count: report.issues.length,
            structural_issue_count: 0,
            blocking_issue_count: report.issues.filter((issue) => issue.severity === "blocking").length,
            conclusion: report.conclusion
          },
          gitRef: command.gitRef,
          traceId: requestContext.traceId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: reviewProjectId,
          streamId: resolved.streamId,
          kind: "chapter.status_changed",
          actorType: "reviewer",
          actorId: ctx.userId,
          entityRef: { kind: "chapter", id: command.chapterId },
          payload: {
            from_status: before.status,
            to_status: after.status,
            task_id: operation.task_id,
            before_revision: before.revision,
            after_revision: after.revision
          },
          gitRef: command.gitRef,
          traceId: requestContext.traceId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: reviewProjectId,
          streamId: taskStreamId(operation.task_id),
          kind: "agent.task_completed",
          actorType: "reviewer",
          actorId: ctx.userId,
          entityRef: { kind: "agent_task", id: operation.task_id },
          payload: {
            task_id: operation.task_id,
            duration_ms: durationMs(deps, begun.record.createdAt)
          },
          traceId: requestContext.traceId
        });
        const snapshot = freezeSnapshot(() => deps.toReviewSnapshot(report));
        await tx.idempotency.markSucceeded({
          id: begun.record.id,
          responseStatus: 200,
          responseBody: snapshot,
          resourceType: "review_report",
          resourceId: report.id
        });
        return report;
      });
      return { replayed: false, result };
    } catch (caught) {
      const failure =
        isExecutionAborted(shutdown.signal) && !(caught instanceof ReviewerServiceClosedError)
          ? new ReviewerServiceClosedError(caught)
          : caught;
      const settled = await settleFailureUntilDurable(
        deps,
        {
          ctx,
          requestContext,
          projectId,
          chapterId: command.chapterId,
          autoReviewRequestId: command.autoReviewRequestId,
          requestStreamId: resolved.streamId,
          gitRef: command.gitRef,
          recordId: begun.record.id,
          taskId: operation.task_id,
          taskStartedAt: begun.record.createdAt,
          ...(gatewayCompletion === undefined ? {} : { gatewayCompletion })
        },
        failure,
        begun.record.expiresAt,
        () => settlementDeadline
      );
      if (settled !== null) return settled;
      throw surfaceFailure(failure);
    }
  };

  const review: ReviewerService["review"] = async (ctx, requestContext, command, commandContext) => {
    if (executionTail !== undefined) {
      try {
        return await execute(ctx, requestContext, command, commandContext, true);
      } catch (error) {
        if (!(error instanceof RequiresReviewerSlot)) throw error;
      }
    }
    // 等待期间既不持有数据库连接，也不消耗幂等 claim 的有效期。所有入口共享此执行位。
    const run = (executionTail ?? Promise.resolve()).then(() =>
      execute(ctx, requestContext, command, commandContext, false)
    );
    const completion = run.then(
      () => undefined,
      () => undefined
    );
    executionTail = completion;
    try {
      return await run;
    } finally {
      if (executionTail === completion) executionTail = undefined;
    }
  };
  return {
    review(ctx, requestContext, command, commandContext) {
      return track(review(ctx, requestContext, command, commandContext));
    },
    close() {
      closePromise ??= (async () => {
        settlementDeadline = Date.now() + REVIEWER_SETTLEMENT_SHUTDOWN_MS;
        shutdown.abort(new ReviewerServiceClosedError());
        await Promise.all(activeOperations);
      })();
      return closePromise;
    }
  };
}
