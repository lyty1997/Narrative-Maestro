/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Writer M1 的幂等准备、租约、流式模型调用、Gitea 提交与最终事务。
 */

import { z } from "zod";

import {
  createUuidV7,
  ERROR_HTTP_STATUS,
  FrozenReviewBasisV1Schema,
  UuidSchema,
  type ContentSafetyBlockedTerm,
  type ContentSafetySeverity,
  type CurrencyCode,
  type ErrorParams,
  type FrozenReviewBasisV1,
  type LlmCallStatus,
  type LlmProviderFamily,
  type LlmStreamErrorCode,
  type UUIDv7,
  type WriterProgressStage,
  type WriterStreamErrorCode
} from "@narrative-maestro/shared";

import type { ChapterId, CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type {
  IdempotentFinalFailureFn,
  TenantDb,
  TenantTransactionOptions,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { GenerateChapterCommand } from "../domain/commands.ts";
import type {
  ChapterRecord,
  EventStoreRecord,
  LlmUsageEventRecord,
  ProjectRecord,
  RuleRecord,
  VolumeRecord
} from "../domain/records.ts";
import { ConflictDomainError, DomainError, IdempotencyFailureSnapshotError } from "../errors.ts";
import type { ChapterConflictCurrentMapper } from "./chapter-conflict.ts";
import { makeChapterConflictError, chapterRevisionConflict } from "./chapter-conflict.ts";
import { linkStatus, selectChapterRule } from "./chapter-plan.ts";
import { buildCommitAuthor } from "./chapter-service-support.ts";
import type {
  ChapterStreamLease,
  ChapterStreamLeaseService,
  LeaseRenewalSupervisor
} from "./chapter-stream-lease.ts";
import type { AssembledContext, ContextOrchestrator } from "./context-orchestrator.ts";
import { assertWriterRequiredBudget, BudgetExceededError } from "./context-orchestrator.ts";
import {
  appendAutoReviewRequest,
  reviewSubmissionStream,
  wakeAutoReviewAfterCommit
} from "./auto-review-trigger.ts";
import type { AutoReviewWakeSink } from "./auto-review-trigger.ts";
import { sha256Hex } from "./content-hash.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import type { GetFileResult, GitContentStore } from "./git-content-store.ts";
import { GitContentConflictError } from "./git-content-store.ts";
import type { GitHistoryReader } from "./git-history-reader.ts";
import { computeRequestHash } from "./request-hash.ts";
import type { GatewayAttemptEvidence } from "./llm-gateway-evidence.ts";
import { freezeReviewBasis } from "./frozen-review-basis.ts";
import { canonicalJson } from "./json-semantics.ts";

const WRITER_IDEMPOTENCY_TTL_MS = 60 * 60 * 1_000;
const WRITER_BRANCH = "main";
const WRITER_TASK_KIND = "writer_chapter_draft" as const;
// M1 Gateway 单次最多 2 个物理 attempt；同 task 预留最坏容量，避免 retryable reclaim 无界累积计量证据。
const WRITER_TASK_METERED_ATTEMPT_LIMIT = 6;
const WRITER_GATEWAY_METERED_ATTEMPT_RESERVATION = 2;
// postgres.js/Drizzle Repository 端口不能直接 cancel 已发出的 SQL；用局部短上限为 shutdown 留出 pause/release 余量。
const WRITER_DB_STATEMENT_TIMEOUT_MS = 2_000;
const WRITER_TRANSACTION_OPTIONS: Readonly<TenantTransactionOptions> = {
  statementTimeoutMs: WRITER_DB_STATEMENT_TIMEOUT_MS
};

const ChapterGenerateOperationContextV1Schema = z
  .object({
    v: z.literal(1),
    task_id: UuidSchema,
    chapter_id: UuidSchema
  })
  .strict();

export interface ChapterGenerateOperationContextV1 {
  readonly v: 1;
  readonly task_id: UUIDv7;
  readonly chapter_id: ChapterId;
}

const WriterStartEventPayloadSchema = z.object({
  task_id: UuidSchema,
  request_chapter_revision: z.number().int().positive(),
  rule_id: UuidSchema,
  rule_revision: z.number().int().positive(),
  base_git_ref: z.string().nullable(),
  to_draft_substate: z.literal("streaming"),
  after_revision: z.number().int().positive()
});
const WriterStartEventPayloadV2Schema = WriterStartEventPayloadSchema.extend({
  review_basis: FrozenReviewBasisV1Schema
});

const WriterTaskEventPayloadSchema = z.object({ task_id: UuidSchema });
const WriterTrailerHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const WriterOutputPreparedPayloadSchema = z
  .object({
    task_id: UuidSchema,
    chapter_id: UuidSchema,
    base_git_ref: z.string().nullable(),
    content_hash: WriterTrailerHashSchema,
    final_call_id: UuidSchema,
    usage_event_ids: z.array(UuidSchema).min(1).max(64),
    total_chunks: z.number().int().positive()
  })
  .strict();

export interface WriterGatewayBudgetPlan {
  readonly model: string;
  readonly inputBudgetTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
}

export interface WriterGatewayUsageAttempt {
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

export type WriterGatewayStreamEvent =
  | { readonly type: "content"; readonly text: string; readonly contentOffset: number }
  | { readonly type: "thinking"; readonly text: string; readonly redacted: boolean }
  | {
      readonly type: "progress";
      readonly stage: "calling_provider" | "streaming";
      readonly attemptNo: number;
    }
  | { readonly type: "usage"; readonly attempt: WriterGatewayUsageAttempt };

export interface WriterGatewayStreamResult {
  readonly content: string;
  readonly finalCallId: UUIDv7;
  readonly usageEventIds: readonly UUIDv7[];
}

export type WriterGatewayFailureAttempt = GatewayAttemptEvidence;

/** core 只依赖这条窄端口；apps/api 组合根负责把 packages/llm 的具体 Gateway 适配进来。 */
export interface WriterLlmGatewayPort {
  planCall(input: {
    readonly taskKind: typeof WRITER_TASK_KIND;
    readonly modelOverride?: string;
  }): WriterGatewayBudgetPlan;
  callStream(
    meterContext: {
      readonly tenantId: string;
      readonly userId: string;
      readonly projectId: string;
      readonly chapterId: string;
    },
    request: {
      readonly taskId: UUIDv7;
      readonly taskKind: typeof WRITER_TASK_KIND;
      readonly model?: string;
      readonly messages: AssembledContext["messages"];
      readonly inputTokensEstimate: number;
      readonly maxOutputTokens: number;
      readonly traceId: UUIDv7;
    },
    observer: { readonly onEvent: (event: WriterGatewayStreamEvent) => void | Promise<void> },
    options: { readonly executionSignal: AbortSignal }
  ): Promise<WriterGatewayStreamResult>;
}

/** packages/llm adapter 把具体错误收敛成这条无循环依赖的 core 错误。 */
export class WriterGatewayError extends Error {
  constructor(
    readonly code: LlmStreamErrorCode,
    readonly retryable: boolean,
    readonly params: ErrorParams,
    readonly usageEventIds: readonly UUIDv7[],
    readonly attempt: WriterGatewayFailureAttempt | null,
    cause?: unknown
  ) {
    super(`Writer Gateway 调用失败：${code}`, cause === undefined ? undefined : { cause });
    this.name = "WriterGatewayError";
  }
}

export interface WriterQuotaPreflight {
  assertAllowed(
    ctx: TenantContext,
    input: { readonly projectId: ProjectId; readonly chapterId: ChapterId },
    options?: Readonly<{ readonly executionSignal?: AbortSignal }>
  ): Promise<void>;
}

export type WriterTerminalOutcome =
  | {
      readonly completionStatus: "succeeded";
      readonly taskId: UUIDv7;
      readonly chapterId: ChapterId;
      readonly gitRef: string;
      readonly chapterRevision: number;
      readonly eventId: UUIDv7;
      readonly usageEventIds: readonly UUIDv7[];
    }
  | {
      readonly completionStatus: "failed";
      readonly taskId: UUIDv7;
      readonly chapterId: ChapterId;
      readonly usageEventIds: readonly UUIDv7[];
      readonly error: {
        readonly errorCode: WriterStreamErrorCode;
        readonly params: ErrorParams;
        readonly retryable: boolean;
        readonly blockedTermsCount?: number;
        readonly blockedTermsSeverity?: ContentSafetySeverity;
        readonly blockedTermsTruncated?: boolean;
        readonly blockedTerms?: readonly ContentSafetyBlockedTerm[];
      };
    }
  | {
      readonly completionStatus: "cancelled";
      readonly taskId: UUIDv7;
      readonly chapterId: ChapterId;
      readonly usageEventIds: readonly UUIDv7[];
      readonly error?: {
        readonly errorCode: WriterStreamErrorCode;
        readonly params: ErrorParams;
        readonly retryable: boolean;
      };
    };

export type WriterGenerationEvent =
  | {
      readonly type: "progress";
      readonly taskId: UUIDv7;
      readonly stage: WriterProgressStage;
      readonly percent?: number;
      readonly messageKey?: string;
    }
  | {
      readonly type: "content";
      readonly taskId: UUIDv7;
      readonly text: string;
      readonly contentOffset: number;
    }
  | {
      readonly type: "thinking";
      readonly taskId: UUIDv7;
      readonly text: string;
      readonly redacted: boolean;
    }
  | { readonly type: "usage"; readonly taskId: UUIDv7; readonly attempt: WriterGatewayUsageAttempt }
  | { readonly type: "terminal"; readonly taskId: UUIDv7; readonly outcome: WriterTerminalOutcome };

export interface WriterGenerationObserver {
  onEvent(event: Readonly<WriterGenerationEvent>): void | Promise<void>;
}

export type StartWriterGenerationResult =
  | {
      readonly kind: "started";
      readonly taskId: UUIDv7;
      /** HTTP Response 构造完成后调用；此前 provider 不会启动。幂等。 */
      readonly acknowledge: () => void;
      /** 服务自身追踪该 Promise；调用方只作测试 / shutdown 观测，不得据客户端断线取消。 */
      readonly completion: Promise<void>;
    }
  | { readonly kind: "terminal_replay"; readonly taskId: UUIDv7; readonly terminal: WriterTerminalOutcome }
  | {
      readonly kind: "http_replay";
      readonly responseStatus: number;
      readonly responseBody: unknown;
    };

export interface WriterGenerationService {
  startGeneration(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<GenerateChapterCommand>,
    commandContext: Readonly<CommandContext>,
    observer: Readonly<WriterGenerationObserver>
  ): Promise<StartWriterGenerationResult>;
  close(): Promise<void>;
}

export interface WriterGenerationServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly contextOrchestrator: ContextOrchestrator;
  readonly gateway: WriterLlmGatewayPort;
  readonly quotaPreflight: WriterQuotaPreflight;
  readonly leaseService: ChapterStreamLeaseService;
  readonly gitContentStore: GitContentStore;
  readonly gitHistoryReader: GitHistoryReader;
  readonly contentSafetyService: ContentSafetyService;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
  readonly toTerminalSnapshot: (outcome: Readonly<WriterTerminalOutcome>) => unknown;
  readonly fromTerminalSnapshot: (value: unknown) => WriterTerminalOutcome;
  readonly createTaskId?: () => UUIDv7;
  readonly createVersionId?: () => UUIDv7;
  readonly onBackgroundError?: (context: string, error: unknown) => void;
  readonly autoReviewWakeSink?: AutoReviewWakeSink;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: () => boolean;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let isSettled = false;
  let resolvePromise: (value: T) => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    settled: () => isSettled,
    resolve: (value) => {
      if (isSettled) return;
      isSettled = true;
      resolvePromise(value);
    },
    reject: (error) => {
      if (isSettled) return;
      isSettled = true;
      rejectPromise(error);
    }
  };
}

interface WriterTaskStartEvidence {
  readonly taskId: UUIDv7;
  readonly requestChapterRevision: number;
  readonly ruleId: string;
  readonly ruleRevision: number;
  readonly baseGitRef: string | null;
  readonly afterRevision: number;
  readonly reviewBasis: FrozenReviewBasisV1;
}

type WriterResources = {
  readonly project: ProjectRecord;
  readonly chapter: ChapterRecord;
  readonly volume: VolumeRecord;
  readonly latestWriterTaskId: UUIDv7 | null;
} & (
  { readonly taskStart: null; readonly rule: RuleRecord } | { readonly taskStart: WriterTaskStartEvidence }
);

interface PreparedWriterState {
  readonly projectId: ProjectId;
  readonly gitRepoPath: string;
  readonly chapterNumber: number;
  readonly filePath: string;
  readonly expectedBaseGitRef: string | null;
  readonly streamingRevision: number;
  readonly reviewBasis: FrozenReviewBasisV1;
}

interface RecoveredCommit {
  readonly sha: string;
  readonly content: string;
  readonly contentHash: string;
  readonly usageEventIds: readonly UUIDv7[];
  readonly finalCallId: UUIDv7;
  readonly costMicrounits: number;
  readonly currency: CurrencyCode;
  readonly totalChunks: number;
}

interface PreparedOutputEvidence {
  readonly usageEventIds: readonly UUIDv7[];
  readonly finalCallId: UUIDv7;
  readonly costMicrounits: number;
  readonly currency: CurrencyCode;
  readonly totalChunks: number;
}

interface WriterGenerationEffect {
  readonly taskId: UUIDv7;
  readonly projectId: ProjectId;
  readonly chapterNumber: number;
  readonly expectedBaseGitRef: string | null;
  readonly streamingRevision: number;
  readonly reviewBasis: FrozenReviewBasisV1;
  readonly sha: string;
  readonly contentHash: string;
  readonly changeSize: number | null;
  readonly usageEventIds: readonly UUIDv7[];
  readonly finalCallId: UUIDv7;
  readonly costMicrounits: number;
  readonly currency: CurrencyCode;
  readonly totalChunks: number;
  readonly recovered: boolean;
}

interface WriterLlmCompletionEvidence {
  readonly finalCallId: UUIDv7;
  readonly totalChunks: number;
}

interface WriterLlmFailureEvidence {
  readonly callId: UUIDv7 | null;
  readonly attemptNo: number;
  readonly retryCount: number;
}

interface FailureRuntimeState {
  readonly taskId: UUIDv7;
  readonly projectId: ProjectId;
  readonly chapterId: ChapterId;
  readonly expectedBaseGitRef: string | null;
  readonly streamingRevision: number;
}

interface RuntimeLease {
  readonly lease: ChapterStreamLease;
  readonly renewal: LeaseRenewalSupervisor;
  readonly watcher: Promise<void>;
}

interface WriterTaskRuntimeState {
  lease: RuntimeLease | null;
  leaseFailure: WriterLeaseFailure | null;
  failureState: FailureRuntimeState | null;
  retryablePauseTerminal: Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }> | null;
  llmCompletion: WriterLlmCompletionEvidence | null;
  llmFailure: WriterLlmFailureEvidence | null;
  /** 当前 task 已提交的全部 usage，含同 key 前序 retry；异常兜底不能丢掉已经下发的计量引用。 */
  readonly usageEventIds: UUIDv7[];
}

interface PreparedStartup {
  readonly kind: "prepared";
  readonly taskId: UUIDv7;
}

type StartupSignal =
  | PreparedStartup
  | { readonly kind: "terminal_replay"; readonly terminal: WriterTerminalOutcome }
  | { readonly kind: "http_replay"; readonly responseStatus: number; readonly responseBody: unknown };

class WriterTerminalOperationError extends IdempotencyFailureSnapshotError {
  constructor(
    readonly terminal: Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }>,
    responseBody: unknown,
    cause?: unknown,
    readonly unregisteredGitRef?: string
  ) {
    super(true, 200, responseBody, terminal.error?.errorCode ?? "llm.cancelled", cause);
    this.name = "WriterTerminalOperationError";
  }
}

class WriterRetryableStreamError extends IdempotencyFailureSnapshotError {
  constructor(
    code:
      | "chapter.revision_conflict"
      | "chapter.git_ref_conflict"
      | "gitea.unavailable"
      | "system.dependency_unavailable"
      | "system.unknown"
      | "writer.lease_lost"
      | "llm.cancelled",
    readonly terminal: Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }>,
    responseBody: unknown,
    cause?: unknown
  ) {
    const responseStatus =
      code === "writer.lease_lost"
        ? ERROR_HTTP_STATUS["system.dependency_unavailable"]
        : code === "llm.cancelled"
          ? ERROR_HTTP_STATUS["system.unknown"]
          : ERROR_HTTP_STATUS[code];
    super(false, responseStatus, responseBody, terminal.error?.errorCode ?? "llm.cancelled", cause);
    this.name = "WriterRetryableStreamError";
  }
}

class WriterLeaseFailure extends Error {
  constructor(
    readonly kind: "owner_lost" | "dependency_unavailable",
    cause?: unknown
  ) {
    super(`Writer streaming 租约失败：${kind}`, cause === undefined ? undefined : { cause });
    this.name = "WriterLeaseFailure";
  }
}

function decodeOperationContext(value: unknown): ChapterGenerateOperationContextV1 {
  return ChapterGenerateOperationContextV1Schema.parse(value);
}

function normalizeText(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
}

function asUuid(value: string): UUIDv7 {
  return UuidSchema.parse(value);
}

function sameUsageEventIds(left: readonly UUIDv7[], right: readonly UUIDv7[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

// AbortSignal 可在任意 await 窗口异步翻转；通过函数重新读取，避免把较早分支的 false 收窄误带到后续 I/O catch。
function isExecutionAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function writerBudgetFailure(cause: unknown): unknown {
  return cause instanceof BudgetExceededError
    ? new DomainError("llm.gateway_circuit_tripped", {
        idempotencyFinal: true,
        params: {
          gateway_error_code: cause.code,
          input_budget_tokens: cause.inputBudgetTokens,
          required_tokens: cause.requiredTokens
        },
        cause
      })
    : cause;
}

async function readWriterTaskStart(
  tx: TenantDb,
  chapterId: ChapterId,
  taskId: UUIDv7,
  userId: UUIDv7
): Promise<WriterTaskStartEvidence | null> {
  const filter = {
    entityRef: { kind: "chapter" as const, id: chapterId },
    kind: "chapter.status_changed",
    taskId
  };
  const starts = await tx.eventStore.list({ ...filter, kindVersion: 2, limit: 2 });
  if (starts.length === 0) {
    if ((await tx.eventStore.list({ ...filter, limit: 1 })).length > 0)
      throw new DomainError("system.unknown", { message: "历史 Writer 任务缺少可证明的完整审核基线" });
    return null;
  }
  const [event] = starts;
  const parsed = WriterStartEventPayloadV2Schema.safeParse(event?.payload);
  if (
    !event ||
    starts.length !== 1 ||
    !parsed.success ||
    parsed.data.task_id !== taskId ||
    event.actorType !== "writer" ||
    event.actorId !== userId ||
    parsed.data.review_basis.rule_id.toLowerCase() !== parsed.data.rule_id.toLowerCase() ||
    parsed.data.review_basis.rule_revision !== parsed.data.rule_revision
  )
    throw new DomainError("system.unknown", { message: "Writer 任务起点快照损坏或不唯一" });
  const start = parsed.data;
  return {
    taskId: start.task_id,
    requestChapterRevision: start.request_chapter_revision,
    ruleId: start.rule_id.toLowerCase(),
    ruleRevision: start.rule_revision,
    baseGitRef: start.base_git_ref,
    afterRevision: start.after_revision,
    reviewBasis: start.review_basis
  };
}

function latestWriterTaskId(events: readonly EventStoreRecord[]): UUIDv7 | null {
  for (const event of events) {
    if (event.kind !== "chapter.status_changed") continue;
    const parsed = WriterTaskEventPayloadSchema.safeParse(event.payload);
    if (parsed.success) return parsed.data.task_id;
  }
  return null;
}

export interface WriterCommitTrailers {
  readonly taskId: UUIDv7;
  readonly contentHash: string;
}

/** trailer 必须各出现一次且位于独立行；重复 / 畸形一律拒绝，恢复不能猜。 */
export function parseWriterCommitTrailers(message: string): WriterCommitTrailers | null {
  const taskLines = message.match(/^NM-Task-Id: (.+)$/gm) ?? [];
  const hashLines = message.match(/^NM-Content-SHA256: (.+)$/gm) ?? [];
  if (taskLines.length !== 1 || hashLines.length !== 1) return null;
  const taskValue = taskLines[0].slice("NM-Task-Id: ".length);
  const hashValue = hashLines[0].slice("NM-Content-SHA256: ".length);
  const task = UuidSchema.safeParse(taskValue);
  const hash = WriterTrailerHashSchema.safeParse(hashValue);
  if (!task.success || !hash.success) return null;
  return { taskId: task.data, contentHash: hash.data };
}

function buildWriterCommitMessage(chapterNumber: number, taskId: UUIDv7, contentHash: string): string {
  return [
    `[writer] draft: chapter ${String(chapterNumber)}`,
    "",
    `NM-Task-Id: ${taskId}`,
    `NM-Content-SHA256: ${contentHash}`
  ].join("\n");
}

function contentSafetyAuditPayload(
  error: Extract<WriterTerminalOutcome, { completionStatus: "failed" }>["error"]
): unknown {
  if (
    error.blockedTermsCount === undefined ||
    error.blockedTermsSeverity === undefined ||
    error.blockedTermsTruncated === undefined ||
    error.blockedTerms === undefined
  ) {
    throw new Error("Writer 内容安全终态缺少 remediation 快照元数据");
  }
  return {
    source: "commit",
    severity: error.blockedTermsSeverity,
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

function terminalFailure(input: {
  taskId: UUIDv7;
  chapterId: ChapterId;
  usageEventIds: readonly UUIDv7[];
  errorCode: WriterStreamErrorCode;
  params?: ErrorParams;
  retryable: boolean;
  blockedTermsCount?: number;
  blockedTermsSeverity?: ContentSafetySeverity;
  blockedTermsTruncated?: boolean;
  blockedTerms?: readonly ContentSafetyBlockedTerm[];
}): Extract<WriterTerminalOutcome, { completionStatus: "failed" }> {
  return {
    completionStatus: "failed",
    taskId: input.taskId,
    chapterId: input.chapterId,
    usageEventIds: input.usageEventIds,
    error: {
      errorCode: input.errorCode,
      params: input.params ?? {},
      retryable: input.retryable,
      ...(input.blockedTermsCount === undefined ? {} : { blockedTermsCount: input.blockedTermsCount }),
      ...(input.blockedTermsSeverity === undefined
        ? {}
        : { blockedTermsSeverity: input.blockedTermsSeverity }),
      ...(input.blockedTermsTruncated === undefined
        ? {}
        : { blockedTermsTruncated: input.blockedTermsTruncated }),
      ...(input.blockedTerms === undefined ? {} : { blockedTerms: input.blockedTerms })
    }
  };
}

function terminalCancelled(
  taskId: UUIDv7,
  chapterId: ChapterId,
  usageEventIds: readonly UUIDv7[]
): Extract<WriterTerminalOutcome, { completionStatus: "cancelled" }> {
  return { completionStatus: "cancelled", taskId, chapterId, usageEventIds };
}

async function waitForAcknowledgement(acknowledged: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    throw signal.reason instanceof Error ? signal.reason : new Error("Writer task cancelled");
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Writer task cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void acknowledged.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("Writer acknowledgement 失败", { cause: error }));
      }
    );
  });
}

function requireRuleConflictCurrent(
  mapper: (rule: Readonly<RuleRecord>) => unknown,
  rule: Readonly<RuleRecord>,
  expectedRevision: number
): ConflictDomainError<"rule.revision_conflict"> {
  let current: unknown;
  try {
    current = mapper(rule);
  } catch (cause) {
    throw new DomainError("system.unknown", { message: "Rule conflict current 映射失败", cause });
  }
  return new ConflictDomainError("rule.revision_conflict", current, {
    params: {
      rule_id: rule.id,
      expected_revision: expectedRevision,
      actual_revision: rule.revision
    }
  });
}

function assertWriterUsageEvidence(
  rows: readonly LlmUsageEventRecord[],
  ctx: TenantContext,
  projectId: ProjectId,
  chapterId: ChapterId
): readonly LlmUsageEventRecord[] {
  if (rows.length === 0) throw new Error("Writer recovery 缺少 terminal usage");
  for (const row of rows) {
    if (
      row.tenantId !== ctx.tenantId ||
      row.userId !== ctx.userId ||
      row.projectId !== projectId ||
      row.chapterId !== chapterId ||
      row.taskKind !== WRITER_TASK_KIND
    ) {
      throw new Error("Writer recovery usage 归因不匹配");
    }
  }
  const terminal = rows.at(-1);
  if (terminal?.status !== "succeeded") {
    throw new Error("Writer recovery 最后一条 usage 不是 succeeded terminal attempt");
  }
  return rows;
}

function assertWriterProviderRetryBudget(meteredAttemptsUsed: number): void {
  if (meteredAttemptsUsed + WRITER_GATEWAY_METERED_ATTEMPT_RESERVATION <= WRITER_TASK_METERED_ATTEMPT_LIMIT) {
    return;
  }
  throw new DomainError("llm.gateway_circuit_tripped", {
    params: {
      scope: "task",
      metered_attempts_used: meteredAttemptsUsed,
      metered_attempt_limit: WRITER_TASK_METERED_ATTEMPT_LIMIT
    }
  });
}

function writerStatusPayload(
  before: Readonly<ChapterRecord>,
  after: Readonly<ChapterRecord>,
  taskId: UUIDv7,
  command: Readonly<GenerateChapterCommand>,
  baseGitRef: string | null,
  reason?: string
) {
  return {
    from_status: before.status,
    to_status: after.status,
    from_draft_substate: before.draftSubstate,
    to_draft_substate: after.draftSubstate,
    task_id: taskId,
    before_revision: before.revision,
    after_revision: after.revision,
    request_chapter_revision: command.chapterRevision,
    rule_id: command.ruleId,
    rule_revision: command.ruleRevision,
    base_git_ref: baseGitRef,
    ...(reason === undefined ? {} : { reason })
  };
}

async function appendWriterStatusEvent(
  tx: TenantDb,
  ctx: TenantContext,
  requestContext: RequestContext,
  before: Readonly<ChapterRecord>,
  after: Readonly<ChapterRecord>,
  taskId: UUIDv7,
  command: Readonly<GenerateChapterCommand>,
  baseGitRef: string | null,
  options: {
    readonly reason?: string;
    readonly reviewBasis?: Readonly<FrozenReviewBasisV1>;
    readonly streamId?: string;
  } = {}
): Promise<void> {
  const { reason, reviewBasis, ...stream } = options;
  await tx.eventStore.append({
    ...stream,
    tenantId: ctx.tenantId,
    projectId: before.projectId,
    kind: "chapter.status_changed",
    ...(reviewBasis === undefined ? {} : { kindVersion: 2 }),
    actorType: "writer",
    actorId: ctx.userId,
    entityRef: { kind: "chapter", id: before.id },
    payload: {
      ...writerStatusPayload(before, after, taskId, command, baseGitRef, reason),
      ...(reviewBasis === undefined ? {} : { review_basis: reviewBasis })
    },
    traceId: requestContext.traceId
  });
}

function invalidWriterStart(chapter: Readonly<ChapterRecord>): DomainError {
  return new DomainError("chapter.invalid_transition", {
    params: {
      from_status: chapter.status,
      from_draft_substate: chapter.draftSubstate,
      to_status: "DRAFTING",
      to_draft_substate: "streaming"
    }
  });
}

// 与确认安排、编辑手稿共用目录 → 原章的锁序。仅在短事务内使用，不跨模型或 Git 调用。
async function lockWriterChapter(tx: TenantDb, projectId: ProjectId, chapterId: ChapterId) {
  if ((await tx.materials.lockCatalog(projectId, "share")) === null)
    throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
  const current = await tx.chapters.lockChapterForDraftWrite(chapterId);
  if (current?.projectId !== projectId)
    throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
  return current;
}

export function createWriterGenerationService(
  deps: Readonly<WriterGenerationServiceDeps>
): WriterGenerationService {
  const createTaskId = deps.createTaskId ?? createUuidV7;
  const createVersionId = deps.createVersionId ?? createUuidV7;
  const activeTasks = new Set<{ readonly abort: AbortController; readonly completion: Promise<void> }>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const readResources = async (
    ctx: TenantContext,
    command: Readonly<GenerateChapterCommand>,
    taskId: UUIDv7,
    isReclaim: boolean,
    executionSignal: AbortSignal
  ): Promise<WriterResources> =>
    deps.withTenantTransaction(
      ctx,
      async (tx) => {
        executionSignal.throwIfAborted();
        const chapter = await tx.chapters.findChapterById(command.chapterId);
        executionSignal.throwIfAborted();
        if (chapter === null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
        }
        if (chapter.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
        }
        const project = await tx.projects.findProjectById(chapter.projectId);
        executionSignal.throwIfAborted();
        if (project === null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
        }
        if (project.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
        }
        const volume = await tx.volumes.findActiveById(chapter.volumeId);
        executionSignal.throwIfAborted();
        if (volume === null) {
          throw new DomainError("volume.not_found", {
            params: { project_id: chapter.projectId, volume_id: chapter.volumeId }
          });
        }
        if (volume.projectId !== chapter.projectId) {
          throw new DomainError("volume.not_found", {
            params: { project_id: chapter.projectId, volume_id: chapter.volumeId }
          });
        }

        // 新 key 接管 TTL 已过期的 orphan streaming 也必须识别旧 task_id；不能只在同 key reclaim 时读事件。
        const events = await tx.eventStore.list({
          entityRef: { kind: "chapter", id: chapter.id },
          kind: "chapter.status_changed",
          limit: 200
        });
        executionSignal.throwIfAborted();
        const taskStart = isReclaim ? await readWriterTaskStart(tx, chapter.id, taskId, ctx.userId) : null;
        const latestTaskId = latestWriterTaskId(events);
        const reclaimOwnsCurrentState =
          isReclaim &&
          taskStart !== null &&
          latestTaskId === taskId &&
          chapter.status === "DRAFTING" &&
          (chapter.draftSubstate === "streaming" || chapter.draftSubstate === "paused") &&
          chapter.gitRef === taskStart.baseGitRef &&
          chapter.revision >= taskStart.afterRevision &&
          taskStart.requestChapterRevision === command.chapterRevision &&
          taskStart.ruleId === command.ruleId &&
          taskStart.ruleRevision === command.ruleRevision;

        // 已开始的原任务按冻结依据恢复。当前关联只决定能否继续，不得先于 Git 归属核验截断失败审计。
        const common = { project, chapter, volume, latestWriterTaskId: latestTaskId };
        let resources: WriterResources;
        if (reclaimOwnsCurrentState) {
          resources = { ...common, taskStart };
        } else {
          const rule = await selectChapterRule(tx, chapter, command.ruleId);
          executionSignal.throwIfAborted();
          if (rule === null) throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
          if (chapter.revision !== command.chapterRevision) {
            throw await chapterRevisionConflict(
              deps.toChapterConflictCurrent,
              ctx,
              tx,
              chapter,
              command.chapterRevision
            );
          }
          if (rule.revision !== command.ruleRevision) {
            throw requireRuleConflictCurrent(deps.toRuleConflictCurrent, rule, command.ruleRevision);
          }
          if (taskStart !== null)
            throw new DomainError("system.unknown", { message: "Writer 原任务不再拥有当前章节" });
          resources = { ...common, taskStart: null, rule };
        }
        // 已知有工作稿就不申请租约或访问文件。空串同样是作者保存的手稿。
        if (chapter.draftContentTemp !== null) throw invalidWriterStart(chapter);
        if (resources.taskStart === null && normalizeText(resources.rule.detailedOutline).length === 0) {
          throw new DomainError("project.minimum_structure_missing", {
            params: { project_id: chapter.projectId, chapter_id: chapter.id }
          });
        }
        // Writer 成功时一定送审。已有历史流冲突时，在租约、模型调用和 Git 提交之前结束。
        await reviewSubmissionStream(tx, chapter);
        executionSignal.throwIfAborted();

        return resources;
      },
      WRITER_TRANSACTION_OPTIONS
    );

  const readCurrentGitFile = async (
    resources: Readonly<WriterResources>,
    executionSignal: AbortSignal
  ): Promise<GetFileResult | null> => {
    try {
      return await deps.gitContentStore.getFile(
        resources.project.gitRepoPath,
        resources.chapter.filePath,
        WRITER_BRANCH,
        { executionSignal }
      );
    } catch (cause) {
      if (executionSignal.aborted) throw cause;
      throw new DomainError("gitea.unavailable", {
        message: "Writer 建连前无法读取章节 Git 基线",
        idempotencyFinal: false,
        cause
      });
    }
  };

  const conflictForGit = (
    chapter: Readonly<ChapterRecord>,
    expectedGitRef: string | null,
    actualGitRef: string | null
  ): ConflictDomainError<"chapter.git_ref_conflict"> =>
    makeChapterConflictError(deps.toChapterConflictCurrent, {
      code: "chapter.git_ref_conflict",
      chapter,
      expectedGitRef,
      actualGitRef
    }) as ConflictDomainError<"chapter.git_ref_conflict">;

  const readPreparedOutputEvidence = async (
    ctx: TenantContext,
    command: Readonly<GenerateChapterCommand>,
    operation: Readonly<ChapterGenerateOperationContextV1>,
    resources: Readonly<WriterResources>,
    contentHash: string
  ): Promise<PreparedOutputEvidence | null> =>
    deps.withTenantTransaction(
      ctx,
      async (tx) => {
        const events = await tx.eventStore.list({
          entityRef: { kind: "chapter", id: command.chapterId },
          kind: "writer.output_prepared",
          taskId: operation.task_id,
          limit: 200
        });
        const checkpoints = events.map((event) => {
          const parsed = WriterOutputPreparedPayloadSchema.safeParse(event.payload);
          if (!parsed.success) throw new Error("Writer output_prepared payload 损坏");
          return parsed.data;
        });
        const taskCheckpoints = checkpoints.filter((checkpoint) => checkpoint.task_id === operation.task_id);
        if (taskCheckpoints.length === 0) return null;
        if (
          taskCheckpoints.some(
            (checkpoint) =>
              checkpoint.chapter_id !== command.chapterId ||
              checkpoint.base_git_ref !== resources.chapter.gitRef
          )
        ) {
          throw new Error("Writer output_prepared 的 chapter/base 归因不匹配");
        }
        const matching = taskCheckpoints.filter((checkpoint) => checkpoint.content_hash === contentHash);
        if (matching.length === 0) return null;
        if (matching.length !== 1) throw new Error("Writer output_prepared 恢复证据不唯一");

        const usageRows = assertWriterUsageEvidence(
          await tx.usage.listTaskUsage(operation.task_id, command.chapterId),
          ctx,
          resources.chapter.projectId,
          command.chapterId
        );
        const usageEventIds = usageRows.map((row) => row.id);
        const finalUsage = usageRows.at(-1);
        const checkpoint = matching[0];
        if (
          checkpoint === undefined ||
          finalUsage === undefined ||
          !sameUsageEventIds(checkpoint.usage_event_ids, usageEventIds) ||
          checkpoint.final_call_id !== finalUsage.callId
        ) {
          throw new Error("Writer output_prepared 与 terminal usage journal 不一致");
        }
        const currencies = new Set(usageRows.map((row) => row.currency));
        if (currencies.size !== 1) throw new Error("Writer output_prepared usage currency 不一致");
        return {
          usageEventIds,
          finalCallId: checkpoint.final_call_id,
          costMicrounits: usageRows.reduce((sum, row) => sum + row.costMicrounits, 0),
          currency: finalUsage.currency,
          totalChunks: checkpoint.total_chunks
        };
      },
      WRITER_TRANSACTION_OPTIONS
    );

  const recoverCommit = async (
    ctx: TenantContext,
    command: Readonly<GenerateChapterCommand>,
    operation: Readonly<ChapterGenerateOperationContextV1>,
    resources: Readonly<WriterResources>,
    currentFile: Readonly<GetFileResult>,
    executionSignal: AbortSignal
  ): Promise<RecoveredCommit> => {
    if (resources.taskStart?.taskId !== operation.task_id) {
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }

    let commits;
    try {
      commits = await deps.gitHistoryReader.listCommits(
        resources.project.gitRepoPath,
        resources.chapter.filePath,
        { ref: currentFile.lastCommitSha, limit: 1 },
        { executionSignal }
      );
    } catch (cause) {
      if (executionSignal.aborted) throw cause;
      throw new DomainError("gitea.unavailable", {
        message: "Writer recovery 无法读取 commit trailer",
        idempotencyFinal: false,
        cause
      });
    }
    const commit = commits[0];
    const trailers = commit === undefined ? null : parseWriterCommitTrailers(commit.message);
    const contentHash = sha256Hex(currentFile.content);
    if (
      commit?.sha !== currentFile.lastCommitSha ||
      trailers?.taskId !== operation.task_id ||
      trailers.contentHash !== contentHash
    ) {
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }

    let evidence: PreparedOutputEvidence | null;
    try {
      evidence = await readPreparedOutputEvidence(ctx, command, operation, resources, contentHash);
      executionSignal.throwIfAborted();
    } catch (cause) {
      if (executionSignal.aborted) throw cause;
      deps.onBackgroundError?.("writer.recovery.output_prepared", cause);
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }
    if (evidence === null) {
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }
    return {
      sha: currentFile.lastCommitSha,
      content: currentFile.content,
      contentHash,
      ...evidence
    };
  };

  const recoverPreparedOutput = async (
    ctx: TenantContext,
    command: Readonly<GenerateChapterCommand>,
    operation: Readonly<ChapterGenerateOperationContextV1>,
    resources: Readonly<WriterResources>,
    currentFile: Readonly<GetFileResult>,
    executionSignal: AbortSignal
  ): Promise<RecoveredCommit | null> => {
    if (resources.taskStart?.taskId !== operation.task_id) {
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }

    const contentHash = sha256Hex(currentFile.content);
    let evidence: PreparedOutputEvidence | null;
    try {
      evidence = await readPreparedOutputEvidence(ctx, command, operation, resources, contentHash);
      executionSignal.throwIfAborted();
    } catch (cause) {
      if (executionSignal.aborted) throw cause;
      deps.onBackgroundError?.("writer.recovery.output_prepared", cause);
      throw conflictForGit(resources.chapter, resources.chapter.gitRef, currentFile.lastCommitSha);
    }
    if (evidence === null) return null;
    return {
      sha: currentFile.lastCommitSha,
      content: currentFile.content,
      contentHash,
      ...evidence
    };
  };

  // 确认关联不会推进章节 revision。持有目录共享锁核对两端，只判断归属，不用后改的文本替换冻结依据。
  const requireWriterAssignment = async (
    tx: TenantDb,
    command: Readonly<GenerateChapterCommand>,
    output: Pick<WriterGenerationEffect, "projectId" | "taskId" | "usageEventIds"> & { readonly sha?: string }
  ): Promise<ChapterRecord> => {
    const current = await lockWriterChapter(tx, output.projectId, command.chapterId);
    if ((await linkStatus(tx, current, command.ruleId)) === "conflict") {
      const terminal = terminalFailure({
        taskId: output.taskId,
        chapterId: command.chapterId,
        usageEventIds: output.usageEventIds,
        errorCode: "rule.not_found",
        params: { rule_id: command.ruleId },
        retryable: false
      });
      // 归属已确定冲突，旧任务不可再送审。Git 已返回时只将 SHA 留在失败审计中供对账。
      throw new WriterTerminalOperationError(
        terminal,
        deps.toTerminalSnapshot(terminal),
        undefined,
        output.sha
      );
    }
    return current;
  };

  const persistOutputPrepared = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<GenerateChapterCommand>,
    taskId: UUIDv7,
    projectId: ProjectId,
    baseGitRef: string | null,
    contentHash: string,
    finalCallId: UUIDv7,
    expectedUsageEventIds: readonly UUIDv7[],
    totalChunks: number
  ): Promise<PreparedOutputEvidence> =>
    deps.withTenantTransaction(
      ctx,
      async (tx) => {
        // 已准备的输出会阻止手写。已知归属冲突时不留下可能外写的标记。
        await requireWriterAssignment(tx, command, {
          projectId,
          taskId,
          usageEventIds: expectedUsageEventIds
        });
        const usageRows = assertWriterUsageEvidence(
          await tx.usage.listTaskUsage(taskId, command.chapterId),
          ctx,
          projectId,
          command.chapterId
        );
        const usageEventIds = usageRows.map((row) => row.id);
        const finalUsage = usageRows.at(-1);
        if (
          finalUsage === undefined ||
          !sameUsageEventIds(expectedUsageEventIds, usageEventIds) ||
          finalUsage.callId !== finalCallId
        ) {
          throw new Error("Writer output_prepared 缺少精确 terminal usage 证据");
        }
        const currencies = new Set(usageRows.map((row) => row.currency));
        if (currencies.size !== 1) throw new Error("Writer output_prepared usage currency 不一致");

        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "writer.output_prepared",
          kindVersion: 1,
          actorType: "writer",
          actorId: ctx.userId,
          entityRef: { kind: "chapter", id: command.chapterId },
          payload: {
            task_id: taskId,
            chapter_id: command.chapterId,
            base_git_ref: baseGitRef,
            content_hash: contentHash,
            final_call_id: finalCallId,
            usage_event_ids: usageEventIds,
            total_chunks: totalChunks
          },
          traceId: requestContext.traceId
        });
        return {
          usageEventIds,
          finalCallId,
          costMicrounits: usageRows.reduce((sum, row) => sum + row.costMicrounits, 0),
          currency: finalUsage.currency,
          totalChunks
        };
      },
      WRITER_TRANSACTION_OPTIONS
    );

  const transitionToStreaming = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<GenerateChapterCommand>,
    taskId: UUIDv7,
    assembled: Readonly<AssembledContext> | null,
    resources: Readonly<WriterResources>,
    recoveredCommit: Readonly<RecoveredCommit> | null,
    usageEventIds: readonly UUIDv7[]
  ): Promise<PreparedWriterState> =>
    deps.withTenantTransaction(
      ctx,
      async (tx) => {
        // 上下文准备不持锁。回到短事务时按目录、原章、本章安排顺序锁定，
        // 与 PATCH 共用行锁并重读工作稿，不能依赖准备时的章节版本。
        let current = resources.taskStart
          ? await requireWriterAssignment(tx, command, {
              projectId: resources.project.id,
              taskId,
              usageEventIds,
              ...(recoveredCommit && { sha: recoveredCommit.sha })
            })
          : await lockWriterChapter(tx, resources.project.id, command.chapterId);
        if (current.draftContentTemp !== null) throw invalidWriterStart(current);
        const rule = await selectChapterRule(tx, current, command.ruleId, true);
        if (rule === null) {
          throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
        }

        if (assembled !== null) {
          const snapshot = assembled.metadata.sourceSnapshot;
          if (snapshot.kind !== "writer") {
            throw new Error("Writer 收到非 writer Context source snapshot");
          }
          if (current.revision !== snapshot.chapterRevision) {
            throw await chapterRevisionConflict(
              deps.toChapterConflictCurrent,
              ctx,
              tx,
              current,
              snapshot.chapterRevision
            );
          }
          if (current.gitRef !== snapshot.baseGitRef) {
            throw conflictForGit(current, snapshot.baseGitRef, current.gitRef);
          }
          if (resources.taskStart === null && rule.revision !== snapshot.ruleRevision) {
            throw requireRuleConflictCurrent(deps.toRuleConflictCurrent, rule, snapshot.ruleRevision);
          }
        } else {
          if (current.revision !== resources.chapter.revision) {
            throw await chapterRevisionConflict(
              deps.toChapterConflictCurrent,
              ctx,
              tx,
              current,
              resources.chapter.revision
            );
          }
          if (current.gitRef !== resources.chapter.gitRef) {
            throw conflictForGit(current, resources.chapter.gitRef, current.gitRef);
          }
        }

        const assembledSnapshot = assembled?.metadata.sourceSnapshot;
        if (assembledSnapshot !== undefined && assembledSnapshot.kind !== "writer") {
          throw new Error("Writer 收到非 writer Context source snapshot");
        }
        const reviewBasis = resources.taskStart?.reviewBasis ?? assembledSnapshot?.reviewBasis;
        if (reviewBasis === undefined) {
          throw new DomainError("system.unknown", { message: "Writer 任务缺少可证明的审核基线" });
        }
        if (
          reviewBasis.rule_id !== command.ruleId ||
          reviewBasis.rule_revision !== command.ruleRevision ||
          (assembledSnapshot !== undefined &&
            canonicalJson(assembledSnapshot.reviewBasis) !== canonicalJson(reviewBasis)) ||
          (resources.taskStart === null &&
            canonicalJson(freezeReviewBasis(rule)) !== canonicalJson(reviewBasis))
        ) {
          throw new DomainError("system.unknown", { message: "Writer 实际输入与任务冻结基线不一致" });
        }
        const baseGitRef = assembledSnapshot?.baseGitRef ?? resources.chapter.gitRef;
        if (
          recoveredCommit !== null &&
          current.status === "DRAFTING" &&
          current.draftSubstate === "streaming"
        ) {
          if (resources.latestWriterTaskId !== taskId) {
            throw conflictForGit(current, current.gitRef, recoveredCommit.sha);
          }
        } else {
          if (current.status === "DRAFTING" && current.draftSubstate === "streaming") {
            const oldTaskId = resources.latestWriterTaskId;
            if (oldTaskId === null) {
              throw new DomainError("system.unknown", {
                message: "DRAFTING.streaming 缺少可审计 task_id，禁止猜测 orphan 所有权"
              });
            }
            const paused = await tx.chapters.transitionChapterState({
              chapterId: current.id,
              fromStatus: "DRAFTING",
              fromDraftSubstate: "streaming",
              toStatus: "DRAFTING",
              toDraftSubstate: "paused",
              expectedRevision: current.revision,
              expectedGitRef: baseGitRef
            });
            if (paused === null) {
              const latest = await tx.chapters.findChapterById(current.id);
              if (latest === null) throw new DomainError("chapter.not_found");
              throw await chapterRevisionConflict(
                deps.toChapterConflictCurrent,
                ctx,
                tx,
                latest,
                current.revision
              );
            }
            await appendWriterStatusEvent(
              tx,
              ctx,
              requestContext,
              current,
              paused,
              oldTaskId,
              command,
              baseGitRef,
              { reason: "lease_expired" }
            );
            current = paused;
          }

          const startAllowed =
            (current.status === "BACKLOG" && current.draftSubstate === null) ||
            (current.status === "REVISING" && current.draftSubstate === null) ||
            (current.status === "DRAFTING" && current.draftSubstate === "paused");
          if (!startAllowed) throw invalidWriterStart(current);
          const streaming = await tx.chapters.transitionChapterState({
            chapterId: current.id,
            fromStatus: current.status,
            fromDraftSubstate: current.draftSubstate,
            toStatus: "DRAFTING",
            toDraftSubstate: "streaming",
            expectedRevision: current.revision,
            expectedGitRef: baseGitRef
          });
          if (streaming === null) {
            const latest = await tx.chapters.findChapterById(current.id);
            if (latest === null) throw new DomainError("chapter.not_found");
            if (latest.draftContentTemp !== null) throw invalidWriterStart(latest);
            throw await chapterRevisionConflict(
              deps.toChapterConflictCurrent,
              ctx,
              tx,
              latest,
              current.revision
            );
          }
          await appendWriterStatusEvent(
            tx,
            ctx,
            requestContext,
            current,
            streaming,
            taskId,
            command,
            baseGitRef,
            resources.taskStart === null ? { reviewBasis } : {}
          );
          current = streaming;
        }

        return {
          projectId: current.projectId,
          gitRepoPath: resources.project.gitRepoPath,
          chapterNumber: current.chapterNumber,
          filePath: current.filePath,
          expectedBaseGitRef: baseGitRef,
          streamingRevision: current.revision,
          reviewBasis
        };
      },
      WRITER_TRANSACTION_OPTIONS
    );

  const pauseWriter = async (
    tx: TenantDb,
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<GenerateChapterCommand>,
    state: Readonly<FailureRuntimeState>,
    terminal: Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }>,
    llmCompletion: Readonly<WriterLlmCompletionEvidence> | null,
    llmFailure: Readonly<WriterLlmFailureEvidence> | null,
    unregisteredGitRef?: string
  ): Promise<void> => {
    const current = await lockWriterChapter(tx, state.projectId, state.chapterId);
    const alreadyPaused = current.status === "DRAFTING" && current.draftSubstate === "paused";
    // 已暂停时只补首次核实的外写 SHA。没有新提交证据时沿用原暂停与唯一失败记录，
    // 否则手改校验无法确认暂停依据。重领本身的终态仍由幂等记录保存。
    if (alreadyPaused && unregisteredGitRef === undefined) return;
    const paused = alreadyPaused
      ? current.revision === state.streamingRevision && current.gitRef === state.expectedBaseGitRef
        ? current
        : null
      : await tx.chapters.transitionChapterState({
          chapterId: state.chapterId,
          fromStatus: "DRAFTING",
          fromDraftSubstate: "streaming",
          toStatus: "DRAFTING",
          toDraftSubstate: "paused",
          expectedRevision: state.streamingRevision,
          expectedGitRef: state.expectedBaseGitRef
        });
    if (paused === null) {
      throw await chapterRevisionConflict(
        deps.toChapterConflictCurrent,
        ctx,
        tx,
        current,
        state.streamingRevision
      );
    }
    if (!alreadyPaused)
      await appendWriterStatusEvent(
        tx,
        ctx,
        requestContext,
        current,
        paused,
        state.taskId,
        command,
        state.expectedBaseGitRef,
        { reason: terminal.completionStatus === "cancelled" ? "cancelled" : terminal.error.errorCode }
      );

    const usageEventIds = [...terminal.usageEventIds];
    if (
      terminal.completionStatus === "failed" &&
      terminal.error.errorCode === "content_safety.generated_blocked"
    ) {
      if (llmCompletion === null) {
        throw new Error("Writer 内容安全失败缺少 LLM completion 聚合证据");
      }
      const usageRows = assertWriterUsageEvidence(
        await tx.usage.listTaskUsage(state.taskId, state.chapterId),
        ctx,
        state.projectId,
        state.chapterId
      );
      const persistedUsageEventIds = usageRows.map((row) => row.id);
      const finalUsage = usageRows.at(-1);
      const currencies = new Set(usageRows.map((row) => row.currency));
      if (
        finalUsage === undefined ||
        currencies.size !== 1 ||
        !sameUsageEventIds(usageEventIds, persistedUsageEventIds) ||
        finalUsage.callId !== llmCompletion.finalCallId
      ) {
        throw new Error("Writer 内容安全失败的 LLM completion 与 usage journal 不一致");
      }
      await tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: state.projectId,
        kind: "llm.stream_completed",
        actorType: "writer",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: state.chapterId },
        payload: {
          task_id: state.taskId,
          final_call_id: llmCompletion.finalCallId,
          usage_event_ids: persistedUsageEventIds,
          total_chunks: llmCompletion.totalChunks,
          total_tokens: usageRows.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0),
          cost_microunits: usageRows.reduce((sum, row) => sum + row.costMicrounits, 0),
          currency: finalUsage.currency,
          completion_status: "succeeded"
        },
        traceId: requestContext.traceId
      });
      await tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: state.projectId,
        kind: "content_safety.blocked",
        actorType: "writer",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: state.chapterId },
        payload: contentSafetyAuditPayload(terminal.error),
        traceId: requestContext.traceId
      });
    } else if (terminal.completionStatus === "failed" && terminal.error.errorCode.startsWith("llm.")) {
      if (llmFailure === null) throw new Error("Writer LLM 失败缺少 attempt 聚合证据");
      await tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: state.projectId,
        kind: "llm.error_occurred",
        actorType: "writer",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: state.chapterId },
        payload: {
          task_id: state.taskId,
          ...(llmFailure.callId === null ? {} : { call_id: llmFailure.callId }),
          attempt_no: llmFailure.attemptNo,
          usage_event_ids: usageEventIds,
          error_kind: terminal.error.errorCode,
          retry_count: llmFailure.retryCount,
          usage_available: usageEventIds.length > 0
        },
        traceId: requestContext.traceId
      });
    }
    await tx.eventStore.append({
      tenantId: ctx.tenantId,
      projectId: state.projectId,
      kind: "agent.task_failed",
      ...(unregisteredGitRef === undefined ? {} : { gitRef: unregisteredGitRef }),
      actorType: "writer",
      actorId: ctx.userId,
      entityRef: { kind: "chapter", id: state.chapterId },
      payload: {
        task_id: state.taskId,
        completion_status: terminal.completionStatus,
        error_code: terminal.error?.errorCode ?? "llm.cancelled",
        retryable: terminal.completionStatus === "cancelled" ? true : terminal.error.retryable,
        duration_ms: Math.max(0, Date.now() - requestContext.startedAt.getTime())
      },
      traceId: requestContext.traceId
    });
  };

  const finalizeWriter = async (
    tx: TenantDb,
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<GenerateChapterCommand>,
    effect: Readonly<WriterGenerationEffect>,
    assertActive: () => void,
    onRequest: (requestId: UUIDv7) => void
  ): Promise<Extract<WriterTerminalOutcome, { completionStatus: "succeeded" }>> => {
    const current = await requireWriterAssignment(tx, command, effect);
    // 等目录或章节锁期间续租可能失败。事务内只检查本地失权信号，不持锁访问 Valkey。
    assertActive();
    const done = await tx.chapters.transitionChapterState({
      chapterId: command.chapterId,
      fromStatus: "DRAFTING",
      fromDraftSubstate: "streaming",
      toStatus: "DRAFTING",
      toDraftSubstate: "done",
      expectedRevision: effect.streamingRevision,
      expectedGitRef: effect.expectedBaseGitRef,
      gitRef: effect.sha
    });
    if (done === null) {
      const latest = await tx.chapters.findChapterById(command.chapterId);
      if (latest === null) throw new DomainError("chapter.not_found");
      if (latest.gitRef !== effect.expectedBaseGitRef) {
        throw conflictForGit(latest, effect.expectedBaseGitRef, latest.gitRef);
      }
      throw await chapterRevisionConflict(
        deps.toChapterConflictCurrent,
        ctx,
        tx,
        latest,
        effect.streamingRevision
      );
    }
    // 章节写锁内选定物理流。同一事务的事件时间相同，只有流内 revision 能保证回放顺序。
    const streamId = await reviewSubmissionStream(tx, done);
    await appendWriterStatusEvent(
      tx,
      ctx,
      requestContext,
      current,
      done,
      effect.taskId,
      command,
      effect.expectedBaseGitRef,
      { streamId }
    );

    const existingVersion = await tx.chapterVersions.findByGitRef(command.chapterId, effect.sha);
    const registered =
      existingVersion ??
      (await tx.chapterVersions.insertVersion({
        id: createVersionId(),
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        chapterId: command.chapterId,
        gitRef: effect.sha,
        source: "writer",
        note: null,
        createdByUserId: ctx.userId
      }));

    const usageRows = assertWriterUsageEvidence(
      await tx.usage.listTaskUsage(effect.taskId, command.chapterId),
      ctx,
      effect.projectId,
      command.chapterId
    );
    const usageEventIds = usageRows.map((row) => row.id);
    const usageIds = new Set(usageEventIds);
    if (effect.usageEventIds.length === 0 || effect.usageEventIds.some((id) => !usageIds.has(id))) {
      throw new Error("Writer final transaction 缺少 effect 引用的 terminal usage 证据");
    }
    const currencies = new Set(usageRows.map((row) => row.currency));
    const finalUsage = usageRows.at(-1);
    if (currencies.size !== 1 || finalUsage === undefined) {
      throw new Error("Writer final transaction 的 task usage currency 无法聚合");
    }
    const costMicrounits = usageRows.reduce((sum, row) => sum + row.costMicrounits, 0);

    await tx.eventStore.append({
      streamId,
      tenantId: ctx.tenantId,
      projectId: effect.projectId,
      kind: "llm.stream_completed",
      actorType: "writer",
      actorId: ctx.userId,
      entityRef: { kind: "chapter", id: command.chapterId },
      payload: {
        task_id: effect.taskId,
        final_call_id: effect.finalCallId,
        usage_event_ids: usageEventIds,
        total_chunks: effect.totalChunks,
        total_tokens: usageRows.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0),
        completion_status: "succeeded",
        cost_microunits: costMicrounits,
        currency: finalUsage.currency,
        recovered: effect.recovered
      },
      gitRef: effect.sha,
      traceId: requestContext.traceId
    });
    const generated = await tx.eventStore.append({
      streamId,
      tenantId: ctx.tenantId,
      projectId: effect.projectId,
      kind: "chapter.generated",
      actorType: "writer",
      actorId: ctx.userId,
      entityRef: { kind: "chapter", id: command.chapterId },
      payload: {
        git_ref: effect.sha,
        task_id: effect.taskId,
        rule_id: command.ruleId,
        rule_revision: command.ruleRevision,
        base_git_ref: effect.expectedBaseGitRef,
        content_hash: effect.contentHash,
        change_size: effect.changeSize
      },
      gitRef: effect.sha,
      traceId: requestContext.traceId
    });

    const reviewing = await tx.chapters.transitionChapterState({
      chapterId: command.chapterId,
      fromStatus: "DRAFTING",
      fromDraftSubstate: "done",
      toStatus: "REVIEWING",
      toDraftSubstate: "done",
      expectedRevision: done.revision,
      expectedGitRef: effect.sha
    });
    if (reviewing === null) throw new Error("Writer done → REVIEWING 同事务 CAS 未命中");
    if (reviewing.currentVersionId !== registered.id) throw new Error("Writer 正式版本与原章登记不一致");
    await appendWriterStatusEvent(
      tx,
      ctx,
      requestContext,
      done,
      reviewing,
      effect.taskId,
      command,
      effect.expectedBaseGitRef,
      { streamId: generated.streamId }
    );

    const autoRequest = await appendAutoReviewRequest({
      tx,
      ctx,
      requestContext,
      chapter: reviewing,
      source: "writer_generated",
      basis: effect.reviewBasis,
      cause: generated
    });
    assertActive();
    onRequest(autoRequest.eventId);

    return {
      completionStatus: "succeeded",
      taskId: effect.taskId,
      chapterId: command.chapterId,
      gitRef: effect.sha,
      chapterRevision: reviewing.revision,
      eventId: generated.eventId,
      usageEventIds
    };
  };

  return {
    async startGeneration(ctx, requestContext, wireCommand, commandContext, observer) {
      if (closed) throw new Error("WriterGenerationService 已关闭");
      if (commandContext.operationType !== "chapter.generate") {
        throw new DomainError("request.invalid_idempotency_key");
      }

      const command = {
        ...wireCommand,
        chapterId: wireCommand.chapterId.toLowerCase(),
        ruleId: wireCommand.ruleId.toLowerCase()
      };
      const candidateTaskId = createTaskId();
      let wakeRequestId: UUIDv7 | undefined;
      const operationContext: ChapterGenerateOperationContextV1 = {
        v: 1,
        task_id: candidateTaskId,
        chapter_id: command.chapterId
      };
      const requestHash = computeRequestHash(commandContext.operationType, wireCommand);
      const startup = createDeferred<StartupSignal>();
      const acknowledged = createDeferred<undefined>();
      const taskAbort = new AbortController();
      const runtime: WriterTaskRuntimeState = {
        lease: null,
        leaseFailure: null,
        failureState: null,
        retryablePauseTerminal: null,
        llmCompletion: null,
        llmFailure: null,
        usageEventIds: []
      };
      let activeTaskId: UUIDv7 = candidateTaskId;
      let observerAttached = true;

      const emit = async (event: Readonly<WriterGenerationEvent>): Promise<void> => {
        if (!observerAttached) return;
        try {
          await observer.onEvent(event);
        } catch (error) {
          observerAttached = false;
          deps.onBackgroundError?.("writer.observer_detached", error);
        }
      };

      const rememberUsageEventIds = (usageEventIds: readonly UUIDv7[]): void => {
        const known = new Set(runtime.usageEventIds);
        for (const usageEventId of usageEventIds) {
          if (known.has(usageEventId)) continue;
          runtime.usageEventIds.push(usageEventId);
          known.add(usageEventId);
        }
      };

      const toTerminalError = (
        terminal: Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }>,
        cause?: unknown
      ): WriterTerminalOperationError =>
        new WriterTerminalOperationError(terminal, deps.toTerminalSnapshot(terminal), cause);

      const registerLeaseFailure = (failure: WriterLeaseFailure): WriterLeaseFailure => {
        runtime.leaseFailure ??= failure;
        if (!taskAbort.signal.aborted) taskAbort.abort(runtime.leaseFailure);
        return runtime.leaseFailure;
      };

      const executionAbortTerminal = (
        usageEventIds: readonly UUIDv7[]
      ): Extract<WriterTerminalOutcome, { completionStatus: "failed" | "cancelled" }> => {
        const leaseError = runtime.leaseFailure;
        if (leaseError === null) {
          return terminalCancelled(activeTaskId, command.chapterId, usageEventIds);
        }
        return terminalFailure({
          taskId: activeTaskId,
          chapterId: command.chapterId,
          usageEventIds,
          errorCode: leaseError.kind === "owner_lost" ? "writer.lease_lost" : "system.dependency_unavailable",
          params: leaseError.kind === "owner_lost" ? {} : { dependency: "coordination" },
          retryable: true
        });
      };

      const throwExecutionAuthorityFailure = (
        phase: "preconnect" | "streaming" | "post_git",
        usageEventIds: readonly UUIDv7[],
        cause: unknown
      ): never => {
        const leaseError = runtime.leaseFailure;
        if (phase === "preconnect") {
          if (leaseError?.kind === "dependency_unavailable") {
            throw new DomainError("system.dependency_unavailable", {
              params: { dependency: "coordination" },
              idempotencyFinal: false,
              cause
            });
          }
          if (leaseError?.kind === "owner_lost") {
            throw new DomainError("chapter.streaming_locked", {
              params: { chapter_id: command.chapterId },
              idempotencyFinal: false,
              cause
            });
          }
          if (cause instanceof Error) throw cause;
          throw new Error("Writer 在建连前被取消");
        }

        const terminal = executionAbortTerminal(usageEventIds);
        if (phase === "post_git") {
          const retryableCode =
            terminal.completionStatus === "cancelled"
              ? "llm.cancelled"
              : terminal.error.errorCode === "writer.lease_lost"
                ? "writer.lease_lost"
                : "system.dependency_unavailable";
          throw new WriterRetryableStreamError(
            retryableCode,
            terminal,
            deps.toTerminalSnapshot(terminal),
            cause
          );
        }
        throw toTerminalError(terminal, cause);
      };

      /**
       * 不可逆写与状态推进共用的执行权裁决：先观察本地 abort，再实时读取 owner token，最后再次观察 await
       * 窗口内可能到达的续租失败。post_git 表示 Git 已可能成功，失败必须保留同 key 恢复能力。
       */
      const assertExecutionAuthority = async (
        phase: "preconnect" | "streaming" | "post_git",
        usageEventIds: readonly UUIDv7[] = runtime.usageEventIds
      ): Promise<void> => {
        if (taskAbort.signal.aborted) {
          throwExecutionAuthorityFailure(phase, usageEventIds, taskAbort.signal.reason);
        }
        const held = runtime.lease;
        if (held === null) throw new Error("Writer 执行权检查缺少已持有租约");

        let ownsLease = false;
        try {
          ownsLease = await deps.leaseService.isOwner(held.lease);
        } catch (cause) {
          if (!taskAbort.signal.aborted) {
            registerLeaseFailure(new WriterLeaseFailure("dependency_unavailable", cause));
          }
          throwExecutionAuthorityFailure(phase, usageEventIds, cause);
        }
        if (!ownsLease && !taskAbort.signal.aborted) {
          registerLeaseFailure(new WriterLeaseFailure("owner_lost"));
        }
        if (!ownsLease || taskAbort.signal.aborted) {
          throwExecutionAuthorityFailure(phase, usageEventIds, taskAbort.signal.reason);
        }
      };

      const onFinalFailure: IdempotentFinalFailureFn = async (tx, error) => {
        if (!(error instanceof WriterTerminalOperationError) || runtime.failureState === null) {
          return;
        }
        await pauseWriter(
          tx,
          ctx,
          requestContext,
          command,
          runtime.failureState,
          error.terminal,
          runtime.llmCompletion,
          runtime.llmFailure,
          error.unregisteredGitRef
        );
      };

      const cleanupLease = async (): Promise<void> => {
        const held = runtime.lease;
        runtime.lease = null;
        if (held === null) return;
        // stop 会同步冻结续租状态；compare-and-release 与等待已在途 renew 可安全并行，最坏只耗一个
        // Valkey command timeout，避免 shutdown 串行吃掉两个 5s 窗口。
        await Promise.all([
          (async (): Promise<void> => {
            try {
              await held.renewal.stop();
              await held.watcher;
            } catch (error) {
              deps.onBackgroundError?.("writer.lease.stop", error);
            }
          })(),
          (async (): Promise<void> => {
            try {
              await deps.leaseService.release(held.lease);
            } catch (error) {
              deps.onBackgroundError?.("writer.lease.release", error);
            }
          })()
        ]);
      };

      const operation = (async (): Promise<void> => {
        let terminalToEmit: WriterTerminalOutcome | null = null;
        let preconnectError: unknown;
        let httpReplay: Extract<StartupSignal, { kind: "http_replay" }> | undefined;
        try {
          const outcome = await deps.withIdempotentUnitOfWork<
            Extract<WriterTerminalOutcome, { completionStatus: "succeeded" }>,
            WriterGenerationEffect,
            ChapterGenerateOperationContextV1
          >(
            ctx,
            {
              operationType: commandContext.operationType,
              idempotencyKey: commandContext.idempotencyKey,
              requestHash,
              transactionOptions: WRITER_TRANSACTION_OPTIONS,
              processingTtlMs: WRITER_IDEMPOTENCY_TTL_MS,
              successStatus: 200,
              resourceType: "chapter",
              resourceIdOf: (result) => result.chapterId,
              toSnapshot: deps.toTerminalSnapshot,
              operationContext: { initialValue: operationContext, decode: decodeOperationContext },
              onFinalFailure,
              externalEffect: async (effectCtx, persistedOperation) => {
                activeTaskId = persistedOperation.task_id;
                if (persistedOperation.chapter_id.toLowerCase() !== command.chapterId) {
                  throw new Error("chapter.generate operation_context.chapter_id 与命令不匹配");
                }
                const isReclaim = persistedOperation.task_id !== candidateTaskId;
                const resources = await readResources(
                  effectCtx,
                  command,
                  persistedOperation.task_id,
                  isReclaim,
                  taskAbort.signal
                );
                await deps.quotaPreflight.assertAllowed(
                  effectCtx,
                  {
                    projectId: resources.chapter.projectId,
                    chapterId: resources.chapter.id
                  },
                  { executionSignal: taskAbort.signal }
                );
                taskAbort.signal.throwIfAborted();

                let acquired;
                try {
                  acquired = await deps.leaseService.acquire(effectCtx.tenantId, command.chapterId);
                } catch (cause) {
                  throw new DomainError("system.dependency_unavailable", {
                    params: { dependency: "coordination" },
                    idempotencyFinal: false,
                    cause
                  });
                }
                if (!acquired.acquired) {
                  throw new DomainError("chapter.streaming_locked", {
                    params: { chapter_id: command.chapterId },
                    idempotencyFinal: !isReclaim
                  });
                }
                let renewal: LeaseRenewalSupervisor;
                try {
                  renewal = deps.leaseService.startRenewal(acquired.lease);
                } catch (cause) {
                  // acquire 已经成功，但 renewal supervisor 尚未登记进 runtime；此时统一 cleanup 看不到该租约。
                  // 必须在这里直接 compare-and-release，避免同步启动失败把章节锁泄漏到 TTL 到期。
                  try {
                    await deps.leaseService.release(acquired.lease);
                  } catch (releaseError) {
                    deps.onBackgroundError?.("writer.lease.start_release", releaseError);
                  }
                  throw new DomainError("system.dependency_unavailable", {
                    params: { dependency: "coordination" },
                    idempotencyFinal: false,
                    cause
                  });
                }
                const watcher = renewal.outcome.then((renewalOutcome) => {
                  if (renewalOutcome.kind === "stopped") return;
                  const failure =
                    renewalOutcome.kind === "owner_lost"
                      ? new WriterLeaseFailure("owner_lost")
                      : new WriterLeaseFailure("dependency_unavailable", renewalOutcome.error);
                  registerLeaseFailure(failure);
                });
                runtime.lease = { lease: acquired.lease, renewal, watcher };

                const planWriterCall = (): WriterGatewayBudgetPlan => {
                  try {
                    return deps.gateway.planCall({
                      taskKind: WRITER_TASK_KIND,
                      ...(command.modelOverride === null ? {} : { modelOverride: command.modelOverride })
                    });
                  } catch (cause) {
                    if (cause instanceof WriterGatewayError && cause.code === "llm.gateway_circuit_tripped") {
                      throw new DomainError("llm.gateway_circuit_tripped", {
                        idempotencyFinal: false,
                        cause
                      });
                    }
                    if (
                      cause instanceof WriterGatewayError &&
                      cause.code === "llm.provider_unsupported" &&
                      command.modelOverride !== null
                    ) {
                      throw new DomainError("request.validation_failed", {
                        params: { field: "model_override" },
                        cause
                      });
                    }
                    throw cause;
                  }
                };
                // 首次任务尚无可能已提交的输出，先用与装配器共用的渲染检查必需预算，避免无意义的 Git 读取。
                // 已有 task 起点则先做严格 Git 恢复；已提交结果不依赖当前 provider 的预算。
                let plan: WriterGatewayBudgetPlan | null = null;
                if (resources.taskStart === null) {
                  plan = planWriterCall();
                  try {
                    assertWriterRequiredBudget(resources.rule, plan.inputBudgetTokens);
                  } catch (cause) {
                    throw writerBudgetFailure(cause);
                  }
                }

                let currentFile: GetFileResult | null;
                try {
                  currentFile = await readCurrentGitFile(resources, taskAbort.signal);
                } catch (cause) {
                  if (taskAbort.signal.aborted) {
                    throwExecutionAuthorityFailure("preconnect", runtime.usageEventIds, cause);
                  }
                  throw cause;
                }
                const actualGitRef = currentFile?.lastCommitSha ?? null;
                let recoveredCommit: RecoveredCommit | null = null;
                try {
                  if (actualGitRef !== resources.chapter.gitRef) {
                    if (!isReclaim || currentFile === null) {
                      throw conflictForGit(resources.chapter, resources.chapter.gitRef, actualGitRef);
                    }
                    recoveredCommit = await recoverCommit(
                      effectCtx,
                      command,
                      persistedOperation,
                      resources,
                      currentFile,
                      taskAbort.signal
                    );
                  } else if (currentFile !== null && resources.taskStart !== null) {
                    recoveredCommit = await recoverPreparedOutput(
                      effectCtx,
                      command,
                      persistedOperation,
                      resources,
                      currentFile,
                      taskAbort.signal
                    );
                  }
                } catch (cause) {
                  if (taskAbort.signal.aborted) {
                    throwExecutionAuthorityFailure("preconnect", runtime.usageEventIds, cause);
                  }
                  throw cause;
                }
                if (recoveredCommit !== null) {
                  rememberUsageEventIds(recoveredCommit.usageEventIds);
                }

                let priorUsageRows: readonly LlmUsageEventRecord[] = [];
                if (recoveredCommit === null) {
                  priorUsageRows = await deps.withTenantTransaction(
                    effectCtx,
                    (tx) => tx.usage.listTaskUsage(persistedOperation.task_id, command.chapterId),
                    WRITER_TRANSACTION_OPTIONS
                  );
                  if (priorUsageRows.length > 0) {
                    priorUsageRows = assertWriterUsageEvidence(
                      priorUsageRows,
                      effectCtx,
                      resources.chapter.projectId,
                      command.chapterId
                    );
                    if (new Set(priorUsageRows.map((row) => row.currency)).size !== 1) {
                      throw new Error("Writer 同 key 前序 usage currency 不一致");
                    }
                    rememberUsageEventIds(priorUsageRows.map((row) => row.id));
                  }
                }

                if (resources.taskStart) {
                  // 原章可能还在 streaming。重领在再次进入 streaming 之前也必须能按原版本暂停。
                  runtime.failureState = {
                    taskId: persistedOperation.task_id,
                    projectId: resources.project.id,
                    chapterId: command.chapterId,
                    expectedBaseGitRef: resources.chapter.gitRef,
                    streamingRevision: resources.chapter.revision
                  };
                }
                const checkReclaimedAssignment = () =>
                  deps.withTenantTransaction(
                    effectCtx,
                    (tx) =>
                      requireWriterAssignment(tx, command, {
                        projectId: resources.project.id,
                        taskId: persistedOperation.task_id,
                        usageEventIds: runtime.usageEventIds
                      }),
                    WRITER_TRANSACTION_OPTIONS
                  );
                let assembled: AssembledContext | null = null;
                if (recoveredCommit === null) {
                  if (resources.taskStart) await checkReclaimedAssignment();
                  // Git / checkpoint 严格恢复已经优先尝试；只有确实要重跑 provider 时才消耗 task 预算。
                  assertWriterProviderRetryBudget(priorUsageRows.length);
                  plan ??= planWriterCall();
                  try {
                    assembled = await deps.contextOrchestrator.assemble(
                      effectCtx,
                      {
                        projectId: resources.chapter.projectId,
                        agent: "writer",
                        taskKind: WRITER_TASK_KIND,
                        chapterId: command.chapterId,
                        ruleId: command.ruleId,
                        ruleRevision: command.ruleRevision,
                        ...(resources.taskStart === null
                          ? {}
                          : { writerBasis: resources.taskStart.reviewBasis }),
                        inputBudgetTokens: plan.inputBudgetTokens,
                        taskId: persistedOperation.task_id
                      },
                      {
                        executionSignal: taskAbort.signal,
                        statementTimeoutMs: WRITER_DB_STATEMENT_TIMEOUT_MS
                      }
                    );
                  } catch (cause) {
                    if (taskAbort.signal.aborted) {
                      throwExecutionAuthorityFailure("preconnect", runtime.usageEventIds, cause);
                    }
                    if (
                      resources.taskStart &&
                      cause instanceof DomainError &&
                      cause.code === "rule.not_found"
                    )
                      await checkReclaimedAssignment();
                    throw writerBudgetFailure(cause);
                  }
                }

                await assertExecutionAuthority("preconnect");
                const prepared = await transitionToStreaming(
                  effectCtx,
                  requestContext,
                  command,
                  persistedOperation.task_id,
                  assembled,
                  resources,
                  recoveredCommit,
                  runtime.usageEventIds
                );
                runtime.failureState = {
                  taskId: persistedOperation.task_id,
                  projectId: prepared.projectId,
                  chapterId: command.chapterId,
                  expectedBaseGitRef: prepared.expectedBaseGitRef,
                  streamingRevision: prepared.streamingRevision
                };

                // 已有 commit 的严格恢复不调用 provider，也不需要先提交一个长连接 200；直接补完最终事务后，
                // 由 startGeneration 返回 terminal_replay，HTTP 层发送 completed + done 的短 SSE。
                if (recoveredCommit !== null) {
                  // recovery 复用了早先已经发生的 Git 副作用；transition 事务期间若失去执行权，仍必须在最终
                  // PG 前停止，并让同 key 保持可恢复，不能把“无需 provider”误当成“无需观察取消”。
                  try {
                    await assertExecutionAuthority("post_git", recoveredCommit.usageEventIds);
                  } catch (cause) {
                    if (cause instanceof WriterRetryableStreamError) {
                      // recovery 尚未向 HTTP 层提交 200，但 transitionToStreaming 已可能把 paused 改回 streaming。
                      // 先登记流内暂停终态，再把执行权失败翻译为建连前稳定 DomainError；这样 UoW 与调用方
                      // 都看到 423/503，而外层 finally 仍会把已经发生的状态迁移收敛回 paused。
                      runtime.retryablePauseTerminal = cause.terminal;
                      throwExecutionAuthorityFailure("preconnect", recoveredCommit.usageEventIds, cause);
                    }
                    throw cause;
                  }
                  return {
                    taskId: persistedOperation.task_id,
                    projectId: prepared.projectId,
                    chapterNumber: prepared.chapterNumber,
                    expectedBaseGitRef: prepared.expectedBaseGitRef,
                    streamingRevision: prepared.streamingRevision,
                    reviewBasis: prepared.reviewBasis,
                    sha: recoveredCommit.sha,
                    contentHash: recoveredCommit.contentHash,
                    changeSize: null,
                    usageEventIds: recoveredCommit.usageEventIds,
                    finalCallId: recoveredCommit.finalCallId,
                    costMicrounits: recoveredCommit.costMicrounits,
                    currency: recoveredCommit.currency,
                    totalChunks: recoveredCommit.totalChunks,
                    recovered: true
                  };
                }

                startup.resolve({ kind: "prepared", taskId: persistedOperation.task_id });
                try {
                  await waitForAcknowledgement(acknowledged.promise, taskAbort.signal);
                } catch (cause) {
                  if (taskAbort.signal.aborted) {
                    throw toTerminalError(executionAbortTerminal(runtime.usageEventIds), cause);
                  }
                  throw cause;
                }
                await emit({ type: "progress", taskId: persistedOperation.task_id, stage: "queued" });
                await emit({
                  type: "progress",
                  taskId: persistedOperation.task_id,
                  stage: "assembling_context"
                });

                if (plan === null || assembled === null) throw new Error("Writer Gateway/Context 计划缺失");
                // transition、HTTP acknowledge 与 progress observer 都可能跨过 lease TTL；provider 会产生不可撤销
                // 计量，因此必须在 callStream 的最后一刻重新确认 owner，而不能复用建连前检查结果。
                await assertExecutionAuthority("streaming");
                let gatewayResult: WriterGatewayStreamResult;
                let gatewayContentChunks = 0;
                let latestGatewayAttemptNo = 1;
                try {
                  gatewayResult = await deps.gateway.callStream(
                    {
                      tenantId: effectCtx.tenantId,
                      userId: effectCtx.userId,
                      projectId: prepared.projectId,
                      chapterId: command.chapterId
                    },
                    {
                      taskId: persistedOperation.task_id,
                      taskKind: WRITER_TASK_KIND,
                      ...(command.modelOverride === null ? {} : { model: command.modelOverride }),
                      messages: assembled.messages,
                      inputTokensEstimate: assembled.metadata.totalTokensUsed,
                      maxOutputTokens: plan.maxOutputTokens,
                      traceId: asUuid(requestContext.traceId)
                    },
                    {
                      onEvent: async (gatewayEvent) => {
                        switch (gatewayEvent.type) {
                          case "content":
                            gatewayContentChunks += 1;
                            await emit({
                              type: "content",
                              taskId: persistedOperation.task_id,
                              text: gatewayEvent.text,
                              contentOffset: gatewayEvent.contentOffset
                            });
                            break;
                          case "thinking":
                            await emit({
                              type: "thinking",
                              taskId: persistedOperation.task_id,
                              text: gatewayEvent.text,
                              redacted: gatewayEvent.redacted
                            });
                            break;
                          case "progress":
                            latestGatewayAttemptNo = gatewayEvent.attemptNo;
                            await emit({
                              type: "progress",
                              taskId: persistedOperation.task_id,
                              stage: gatewayEvent.stage
                            });
                            break;
                          case "usage":
                            rememberUsageEventIds([gatewayEvent.attempt.usageEventId]);
                            await emit({
                              type: "usage",
                              taskId: persistedOperation.task_id,
                              attempt: gatewayEvent.attempt
                            });
                            break;
                        }
                      }
                    },
                    { executionSignal: taskAbort.signal }
                  );
                } catch (cause) {
                  const gatewayError = cause instanceof WriterGatewayError ? cause : null;
                  runtime.llmFailure = {
                    callId: gatewayError?.attempt?.callId ?? null,
                    attemptNo: gatewayError?.attempt?.attemptNo ?? latestGatewayAttemptNo,
                    retryCount: gatewayError?.attempt?.retryCount ?? Math.max(0, latestGatewayAttemptNo - 1)
                  };
                  rememberUsageEventIds(gatewayError?.usageEventIds ?? []);
                  const usageEventIds = [...runtime.usageEventIds];
                  const leaseError = runtime.leaseFailure;
                  if (leaseError !== null) {
                    const terminal = terminalFailure({
                      taskId: persistedOperation.task_id,
                      chapterId: command.chapterId,
                      usageEventIds,
                      errorCode:
                        leaseError.kind === "owner_lost"
                          ? "writer.lease_lost"
                          : "system.dependency_unavailable",
                      params: leaseError.kind === "owner_lost" ? {} : { dependency: "coordination" },
                      retryable: true
                    });
                    throw toTerminalError(terminal, cause);
                  }
                  if (gatewayError?.code === "llm.cancelled") {
                    throw toTerminalError(
                      terminalCancelled(persistedOperation.task_id, command.chapterId, usageEventIds),
                      cause
                    );
                  }
                  const terminal = terminalFailure({
                    taskId: persistedOperation.task_id,
                    chapterId: command.chapterId,
                    usageEventIds,
                    errorCode: gatewayError?.code ?? "system.unknown",
                    retryable: gatewayError?.retryable ?? false,
                    ...(gatewayError?.params === undefined ? {} : { params: gatewayError.params })
                  });
                  throw toTerminalError(terminal, cause);
                }

                if (gatewayContentChunks < 1) {
                  throw new Error("Writer Gateway 成功但未产生正文 content chunk");
                }
                runtime.llmCompletion = {
                  finalCallId: gatewayResult.finalCallId,
                  totalChunks: gatewayContentChunks
                };
                rememberUsageEventIds(gatewayResult.usageEventIds);
                const taskUsageEventIds = [...runtime.usageEventIds];
                await assertExecutionAuthority("streaming", taskUsageEventIds);

                const safety = await deps.contentSafetyService
                  .check(gatewayResult.content, "commit", { executionSignal: taskAbort.signal })
                  .then((result) => parseContentSafetyResult(result))
                  .catch((cause: unknown) => {
                    if (taskAbort.signal.aborted) {
                      throw toTerminalError(executionAbortTerminal(taskUsageEventIds), cause);
                    }
                    throw cause;
                  });
                if (taskAbort.signal.aborted) {
                  throw toTerminalError(executionAbortTerminal(taskUsageEventIds), taskAbort.signal.reason);
                }
                if (!safety.ok) {
                  throw toTerminalError(
                    terminalFailure({
                      taskId: persistedOperation.task_id,
                      chapterId: command.chapterId,
                      usageEventIds: taskUsageEventIds,
                      errorCode: "content_safety.generated_blocked",
                      params: {
                        source: "commit",
                        severity: safety.severity,
                        blocked_terms_count: safety.blocked_terms_count
                      },
                      retryable: false,
                      blockedTermsCount: safety.blocked_terms_count,
                      blockedTermsSeverity: safety.severity,
                      blockedTermsTruncated: safety.blocked_terms_truncated,
                      blockedTerms: safety.blocked_terms
                    })
                  );
                }

                await emit({
                  type: "progress",
                  taskId: persistedOperation.task_id,
                  stage: "committing_git"
                });
                await assertExecutionAuthority("streaming", taskUsageEventIds);
                const contentHash = sha256Hex(gatewayResult.content);
                const outputEvidence = await persistOutputPrepared(
                  effectCtx,
                  requestContext,
                  command,
                  persistedOperation.task_id,
                  prepared.projectId,
                  prepared.expectedBaseGitRef,
                  contentHash,
                  gatewayResult.finalCallId,
                  taskUsageEventIds,
                  gatewayContentChunks
                );
                // 等待章节锁、核对归属和落检查点都可能耗时。Git 调用前必须重新读 owner token。
                await assertExecutionAuthority("streaming", taskUsageEventIds);
                let commit;
                try {
                  commit = await deps.gitContentStore.commitFile(
                    {
                      gitRepoPath: prepared.gitRepoPath,
                      filePath: prepared.filePath,
                      content: gatewayResult.content,
                      contentHash,
                      message: buildWriterCommitMessage(
                        prepared.chapterNumber,
                        persistedOperation.task_id,
                        contentHash
                      ),
                      author: buildCommitAuthor(effectCtx),
                      expectedBaseGitRef: prepared.expectedBaseGitRef,
                      branch: WRITER_BRANCH
                    },
                    { executionSignal: taskAbort.signal }
                  );
                } catch (cause) {
                  if (isExecutionAborted(taskAbort.signal)) {
                    throwExecutionAuthorityFailure("post_git", taskUsageEventIds, cause);
                  }
                  if (cause instanceof GitContentConflictError) {
                    throw toTerminalError(
                      terminalFailure({
                        taskId: persistedOperation.task_id,
                        chapterId: command.chapterId,
                        usageEventIds: taskUsageEventIds,
                        errorCode: "chapter.git_ref_conflict",
                        params: {
                          chapter_id: command.chapterId,
                          expected_git_ref: cause.expectedBaseGitRef,
                          actual_git_ref: cause.actualBaseGitRef
                        },
                        retryable: false
                      }),
                      cause
                    );
                  }
                  const terminal = terminalFailure({
                    taskId: persistedOperation.task_id,
                    chapterId: command.chapterId,
                    usageEventIds: taskUsageEventIds,
                    errorCode: "gitea.unavailable",
                    retryable: true
                  });
                  throw new WriterRetryableStreamError(
                    "gitea.unavailable",
                    terminal,
                    deps.toTerminalSnapshot(terminal),
                    cause
                  );
                }
                await emit({
                  type: "progress",
                  taskId: persistedOperation.task_id,
                  stage: "updating_chapter"
                });
                // Git 返回只说明外部写成功；续租可能在请求 in-flight 或 observer await 期间失败。
                // 最终 PG 事务前再做一次实时 owner 裁决，失败时保留 failed_retryable 供同 task 恢复。
                await assertExecutionAuthority("post_git", taskUsageEventIds);
                const priorLength = commit.previousContentLength ?? 0;
                return {
                  taskId: persistedOperation.task_id,
                  projectId: prepared.projectId,
                  chapterNumber: prepared.chapterNumber,
                  expectedBaseGitRef: prepared.expectedBaseGitRef,
                  streamingRevision: prepared.streamingRevision,
                  reviewBasis: prepared.reviewBasis,
                  sha: commit.sha,
                  contentHash,
                  changeSize: commit.reused ? null : gatewayResult.content.length - priorLength,
                  usageEventIds: outputEvidence.usageEventIds,
                  finalCallId: outputEvidence.finalCallId,
                  costMicrounits: outputEvidence.costMicrounits,
                  currency: outputEvidence.currency,
                  totalChunks: outputEvidence.totalChunks,
                  recovered: false
                };
              }
            },
            async (tx, effect) => {
              try {
                const assertActive = () => {
                  if (taskAbort.signal.aborted)
                    throwExecutionAuthorityFailure("post_git", effect.usageEventIds, taskAbort.signal.reason);
                };
                assertActive();
                return await finalizeWriter(
                  tx,
                  ctx,
                  requestContext,
                  command,
                  effect,
                  assertActive,
                  (requestId) => {
                    wakeRequestId = requestId;
                  }
                );
              } catch (error) {
                if (error instanceof ConflictDomainError) {
                  const errorCode: WriterStreamErrorCode =
                    error.code === "chapter.git_ref_conflict"
                      ? "chapter.git_ref_conflict"
                      : "chapter.revision_conflict";
                  // Gitea commit 已在 externalEffect 成功；最终 PG CAS 冲突仍可能通过同 task 的
                  // trailer/hash/usage/base 证据精确恢复，绝不能把幂等行冻结成 failed_final。
                  const terminal = terminalFailure({
                    taskId: effect.taskId,
                    chapterId: command.chapterId,
                    usageEventIds: effect.usageEventIds,
                    errorCode,
                    params: error.params,
                    retryable: false
                  });
                  throw new WriterRetryableStreamError(
                    errorCode,
                    terminal,
                    deps.toTerminalSnapshot(terminal),
                    error
                  );
                }
                throw error;
              }
            }
          );

          if (outcome.replayed) {
            if (outcome.responseStatus === 200) {
              terminalToEmit = deps.fromTerminalSnapshot(outcome.responseBody);
            } else if (!startup.settled()) {
              httpReplay = {
                kind: "http_replay",
                responseStatus: outcome.responseStatus,
                responseBody: outcome.responseBody
              };
            } else {
              terminalToEmit = terminalFailure({
                taskId: activeTaskId,
                chapterId: command.chapterId,
                usageEventIds: [...runtime.usageEventIds],
                errorCode: "system.unknown",
                retryable: false
              });
            }
          } else {
            if (wakeRequestId === undefined) {
              throw new Error("Writer 成功事务缺少自动审核请求身份");
            }
            await wakeAutoReviewAfterCommit(deps.autoReviewWakeSink, wakeRequestId, deps.onBackgroundError);
            terminalToEmit = outcome.result;
          }
        } catch (error) {
          if (error instanceof WriterRetryableStreamError) {
            // recovery 短路径可能在 HTTP 200 前已经 transition 到 streaming。owner / coordination 失败已在
            // externalEffect 内翻译为稳定 423/503；仅 shutdown cancellation 保留 retryable snapshot，并以
            // terminal_replay 返回 done.cancelled，不能在状态已正确暂停后又把调用方误导成 system.unknown。
            runtime.retryablePauseTerminal = error.terminal;
            terminalToEmit = error.terminal;
          } else if (!startup.settled()) {
            if (error instanceof WriterTerminalOperationError) terminalToEmit = error.terminal;
            else preconnectError = error;
          } else if (error instanceof WriterTerminalOperationError) {
            terminalToEmit = error.terminal;
          } else {
            const terminal = terminalFailure({
              taskId: activeTaskId,
              chapterId: command.chapterId,
              usageEventIds: [...runtime.usageEventIds],
              errorCode:
                error instanceof DomainError && error.code === "gitea.unavailable"
                  ? "gitea.unavailable"
                  : "system.unknown",
              params: error instanceof DomainError ? error.params : {},
              retryable: true
            });
            runtime.retryablePauseTerminal = terminal;
            terminalToEmit = terminal;
            deps.onBackgroundError?.("writer.operation", error);
          }
        }

        const retryableTerminal = runtime.retryablePauseTerminal;
        const stateToPause = runtime.failureState;
        if (retryableTerminal !== null && stateToPause !== null) {
          try {
            await deps.withTenantTransaction(
              ctx,
              (tx) =>
                pauseWriter(
                  tx,
                  ctx,
                  requestContext,
                  command,
                  stateToPause,
                  retryableTerminal,
                  runtime.llmCompletion,
                  runtime.llmFailure
                ),
              WRITER_TRANSACTION_OPTIONS
            );
          } catch (error) {
            deps.onBackgroundError?.("writer.retryable_pause", error);
          }
        }
        await cleanupLease();

        if (httpReplay !== undefined) {
          startup.resolve(httpReplay);
          return;
        }
        if (preconnectError !== undefined) {
          startup.reject(preconnectError);
          return;
        }
        if (terminalToEmit === null) {
          const terminal = terminalFailure({
            taskId: activeTaskId,
            chapterId: command.chapterId,
            usageEventIds: [...runtime.usageEventIds],
            errorCode: "system.unknown",
            retryable: false
          });
          if (!startup.settled()) startup.resolve({ kind: "terminal_replay", terminal });
          else await emit({ type: "terminal", taskId: activeTaskId, outcome: terminal });
          return;
        }
        if (!startup.settled()) {
          startup.resolve({ kind: "terminal_replay", terminal: terminalToEmit });
          return;
        }
        await emit({ type: "progress", taskId: activeTaskId, stage: "completed" });
        await emit({ type: "terminal", taskId: activeTaskId, outcome: terminalToEmit });
      })();

      const tracked = { abort: taskAbort, completion: operation };
      activeTasks.add(tracked);
      void operation.then(
        () => activeTasks.delete(tracked),
        () => activeTasks.delete(tracked)
      );

      let signal: StartupSignal;
      try {
        signal = await startup.promise;
      } catch (error) {
        await operation;
        throw error;
      }
      if (signal.kind === "http_replay") return signal;
      if (signal.kind === "terminal_replay") {
        return { kind: "terminal_replay", taskId: signal.terminal.taskId, terminal: signal.terminal };
      }
      let acknowledgedOnce = false;
      return {
        kind: "started",
        taskId: signal.taskId,
        acknowledge: () => {
          if (acknowledgedOnce) return;
          acknowledgedOnce = true;
          acknowledged.resolve(undefined);
        },
        completion: operation
      };
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        const tasks = [...activeTasks];
        for (const task of tasks) task.abort.abort(new Error("WriterGenerationService 正在关闭"));
        await Promise.all(tasks.map(async (task) => task.completion));
      })();
      return closePromise;
    }
  };
}
