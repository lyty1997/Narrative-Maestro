/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Director 隔离旁路线程的创建、只读问答、短期幂等、审计与关闭收敛。
 */

import {
  ContentSafetyBlockedFailureBodySchema,
  ERROR_HTTP_STATUS,
  PostgresTextSchema,
  createUuidV7,
  type ContentSafetyBlockedSnapshot,
  type ErrorParams,
  type UUIDv7
} from "@narrative-maestro/shared";

import type { ConversationMessageId, ProjectId, RequestContext, TenantContext } from "../context.ts";
import {
  ContentSafetyDomainError,
  ContentSafetyResultContractError,
  DomainError,
  IdempotencyInProgressError
} from "../errors.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import type { ContextOrchestrator } from "./context-orchestrator.ts";
import { BudgetExceededError, ContextSourceContractError } from "./context-orchestrator.ts";
import type {
  DirectorGatewayStreamEvent,
  DirectorGatewayStreamResult,
  DirectorLlmGatewayPort,
  DirectorQuotaPreflight
} from "./director-service.ts";
import { DirectorGatewayError } from "./director-service.ts";
import type {
  DirectorSideAuditPort,
  DirectorSideGatewayCompletionEvidence,
  DirectorSideTaskIdentity
} from "./director-side-audit.ts";
import type { DirectorSideAnchorReader } from "./director-side-anchor-reader.ts";
import type {
  DirectorSideFailureSnapshot,
  DirectorSideInspectStoreResult,
  DirectorSideMessageRecord,
  DirectorSideThreadSnapshot,
  DirectorSideThreadStore
} from "./director-side-thread-store.ts";
import {
  DirectorSideStoreContractError,
  DirectorSideStoreUnavailableError
} from "./director-side-thread-store.ts";
import type {
  DirectorSideLeaseRenewalSupervisor,
  DirectorSideTurnLease,
  DirectorSideTurnLeaseService
} from "./director-side-turn-lease.ts";
import {
  DirectorSideTurnLeaseClosedError,
  DirectorSideTurnLeaseContractError,
  DirectorSideTurnLeaseUnavailableError
} from "./director-side-turn-lease.ts";
import { computeScopedRequestHash } from "./request-hash.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import type { ToolRegistry } from "./tool-registry.ts";

const SIDE_TASK_KIND = "director_side_query" as const;
const SIDE_MESSAGE_SCOPE = "director.side_message.create";
const CONVERGENCE_RETRY_INITIAL_MS = 25;
const CONVERGENCE_RETRY_MAX_MS = 1_000;

export interface CreateDirectorSideThreadCommand {
  readonly projectId: ProjectId;
  readonly sideThreadId: UUIDv7;
  readonly anchorMessageId: ConversationMessageId;
}

export interface CreateDirectorSideMessageCommand {
  readonly projectId: ProjectId;
  readonly sideThreadId: UUIDv7;
  readonly clientMessageId: ConversationMessageId;
  readonly content: string;
  readonly responseMode: "sync";
}

export interface DirectorSideMessageResult {
  readonly sideThreadId: UUIDv7;
  readonly sideThreadRevision: number;
  readonly userMessage: DirectorSideMessageRecord;
  readonly assistantMessage: DirectorSideMessageRecord;
  readonly taskId: UUIDv7;
}

export interface DirectorSideService {
  createThread(
    ctx: TenantContext,
    command: Readonly<CreateDirectorSideThreadCommand>
  ): Promise<DirectorSideThreadSnapshot>;
  getThread(
    ctx: TenantContext,
    requestContext: RequestContext,
    projectId: ProjectId,
    sideThreadId: UUIDv7
  ): Promise<DirectorSideThreadSnapshot>;
  createMessage(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<CreateDirectorSideMessageCommand>
  ): Promise<DirectorSideMessageResult>;
  closeThread(
    ctx: TenantContext,
    requestContext: RequestContext,
    projectId: ProjectId,
    sideThreadId: UUIDv7
  ): Promise<void>;
  close(): Promise<void>;
}

export interface DirectorSideServiceDeps {
  readonly anchorReader: DirectorSideAnchorReader;
  readonly store: DirectorSideThreadStore;
  readonly leaseService: DirectorSideTurnLeaseService;
  readonly contextOrchestrator: ContextOrchestrator;
  readonly gateway: DirectorLlmGatewayPort;
  readonly quotaPreflight: DirectorQuotaPreflight;
  readonly contentSafetyService: ContentSafetyService;
  readonly toolRegistry: ToolRegistry;
  readonly audit: DirectorSideAuditPort;
  readonly createTaskId?: () => UUIDv7;
  readonly createMessageId?: () => UUIDv7;
  readonly createOwnerToken?: () => UUIDv7;
  readonly clock?: { readonly now: () => Date };
  readonly onBackgroundError?: (context: string, error: unknown) => void;
}

interface ClassifiedFailure {
  readonly final: boolean;
  readonly snapshot: DirectorSideFailureSnapshot;
}

class DirectorSideLeaseLostError extends Error {
  constructor(cause?: unknown) {
    super("Director side turn 租约已失效", cause === undefined ? undefined : { cause });
    this.name = "DirectorSideLeaseLostError";
  }
}

class DirectorSideClosedDuringTurnError extends DomainError {
  constructor() {
    super("director.side_thread_not_found", { message: "Director side thread 已关闭或过期" });
    this.name = "DirectorSideClosedDuringTurnError";
  }
}

class DirectorSideServiceShutdownError extends Error {
  constructor() {
    super("DirectorSideService 正在关闭");
    this.name = "DirectorSideServiceShutdownError";
  }
}

function sideExecutionKey(ctx: Readonly<TenantContext>, sideThreadId: UUIDv7): string {
  return `${ctx.tenantId}:${sideThreadId}`;
}

function now(deps: Readonly<DirectorSideServiceDeps>): Date {
  return deps.clock?.now() ?? new Date();
}

function durationMs(deps: Readonly<DirectorSideServiceDeps>, startedAt: Date): number {
  return Math.max(0, now(deps).getTime() - startedAt.getTime());
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sideRevisionForPair(
  userMessage: Readonly<DirectorSideMessageRecord>,
  assistantMessage: Readonly<DirectorSideMessageRecord>
): number {
  const revision = assistantMessage.sequence / 2;
  if (
    userMessage.sequence < 1 ||
    userMessage.sequence % 2 !== 1 ||
    assistantMessage.sequence !== userMessage.sequence + 1 ||
    !Number.isSafeInteger(revision)
  ) {
    throw new DirectorSideStoreContractError("Director side succeeded pair 的 sequence 无法还原 revision");
  }
  return revision;
}

function classifyFailure(error: unknown): ClassifiedFailure {
  if (error instanceof ContentSafetyDomainError) {
    return {
      final: true,
      snapshot: {
        errorCode: error.code,
        params: error.params,
        safetySource: error.source === "chat_input" ? "chat_input" : "inspiration",
        blockedTermsTruncated: error.blockedTermsTruncated,
        blockedTerms: error.blockedTerms
      }
    };
  }
  if (error instanceof DomainError) {
    return {
      final: error.idempotencyFinal,
      snapshot: { errorCode: error.code, params: error.params }
    };
  }
  if (error instanceof DirectorGatewayError || error instanceof BudgetExceededError) {
    const retryable = error instanceof DirectorGatewayError && error.retryable;
    const params: ErrorParams =
      error instanceof DirectorGatewayError
        ? { ...error.params, gateway_error_code: error.code }
        : {
            input_budget_tokens: error.inputBudgetTokens,
            required_tokens: error.requiredTokens
          };
    return {
      final: !retryable,
      snapshot: { errorCode: "llm.gateway_circuit_tripped", params }
    };
  }
  if (
    error instanceof DirectorSideLeaseLostError ||
    error instanceof DirectorSideTurnLeaseUnavailableError ||
    error instanceof DirectorSideTurnLeaseClosedError ||
    error instanceof DirectorSideStoreUnavailableError
  ) {
    return {
      final: false,
      snapshot: {
        errorCode: "system.dependency_unavailable",
        params: { dependency: "coordination" }
      }
    };
  }
  if (error instanceof DirectorSideServiceShutdownError) {
    return {
      final: false,
      snapshot: {
        errorCode: "system.dependency_unavailable",
        params: { dependency: "director_side_service" }
      }
    };
  }
  if (
    error instanceof ContentSafetyResultContractError ||
    error instanceof ContextSourceContractError ||
    error instanceof DirectorSideStoreContractError ||
    error instanceof DirectorSideTurnLeaseContractError
  ) {
    return { final: true, snapshot: { errorCode: "system.unknown", params: {} } };
  }
  return { final: false, snapshot: { errorCode: "system.unknown", params: {} } };
}

function parseFrozenContentSafetyFailure(failure: Readonly<DirectorSideFailureSnapshot>) {
  if (failure.errorCode === "content_safety.blocked") {
    const parsed = ContentSafetyBlockedFailureBodySchema.safeParse({
      error_code: failure.errorCode,
      params: failure.params,
      blocked_terms_truncated: failure.blockedTermsTruncated,
      blocked_terms: failure.blockedTerms
    });
    if (
      !parsed.success ||
      (parsed.data.params.source !== "chat_input" && parsed.data.params.source !== "inspiration") ||
      failure.safetySource !== parsed.data.params.source
    ) {
      throw new DirectorSideStoreContractError(
        "Director side content_safety.blocked 冻结错误体不完整或字段不一致",
        parsed.success ? undefined : parsed.error
      );
    }
    return parsed.data;
  }
  if (
    failure.errorCode === "content_safety.revert_blocked" ||
    failure.safetySource !== undefined ||
    failure.blockedTermsTruncated !== undefined ||
    failure.blockedTerms !== undefined
  ) {
    throw new DirectorSideStoreContractError("Director side 冻结错误体的内容安全判别字段不一致");
  }
  return null;
}

function throwFrozenFailure(failure: Readonly<DirectorSideFailureSnapshot>): never {
  const blocked = parseFrozenContentSafetyFailure(failure);
  if (blocked !== null) {
    throw new ContentSafetyDomainError(
      blocked.params.source,
      {
        severity: blocked.params.severity,
        blocked_terms_count: blocked.params.blocked_terms_count,
        blocked_terms_truncated: blocked.blocked_terms_truncated,
        blocked_terms: blocked.blocked_terms
      },
      blocked.error_code
    );
  }
  throw new DomainError(failure.errorCode, { params: failure.params });
}

function frozenInputBlockedSnapshot(
  failure: Readonly<DirectorSideFailureSnapshot>
): ContentSafetyBlockedSnapshot | null {
  const blocked = parseFrozenContentSafetyFailure(failure);
  return blocked?.params.source === "chat_input"
    ? {
        severity: blocked.params.severity,
        blocked_terms_count: blocked.params.blocked_terms_count,
        blocked_terms_truncated: blocked.blocked_terms_truncated,
        blocked_terms: blocked.blocked_terms
      }
    : null;
}

function surfaceFailure(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const classified = classifyFailure(error);
  return new DomainError(classified.snapshot.errorCode, {
    httpStatus: ERROR_HTTP_STATUS[classified.snapshot.errorCode],
    params: classified.snapshot.params,
    idempotencyFinal: classified.final,
    message: error instanceof Error ? error.message : classified.snapshot.errorCode,
    cause: error
  });
}

function businessErrorForBegin(kind: string): DomainError {
  switch (kind) {
    case "not_found":
      return new DomainError("director.side_thread_not_found");
    case "turn_in_progress":
      return new DomainError("director.side_thread_turn_in_progress", {
        idempotencyFinal: false
      });
    case "message_id_conflict":
      return new DomainError("director.side_thread_message_id_conflict");
    case "limit_reached":
      return new DomainError("director.side_thread_limit_reached");
    case "idempotency_in_progress":
      return new IdempotencyInProgressError();
    default:
      return new DomainError("system.unknown", {
        message: `Director side begin 出现不可恢复竞态：${kind}`
      });
  }
}

function inspectionReplay(
  inspected: Readonly<DirectorSideInspectStoreResult>
): DirectorSideMessageResult | null {
  switch (inspected.kind) {
    case "not_found":
      throw new DomainError("director.side_thread_not_found");
    case "in_progress":
      throw new IdempotencyInProgressError();
    case "message_id_conflict":
      throw new DomainError("director.side_thread_message_id_conflict");
    case "failed_final":
      return throwFrozenFailure(inspected.failure);
    case "succeeded":
      return {
        sideThreadId: inspected.thread.id,
        sideThreadRevision: sideRevisionForPair(inspected.userMessage, inspected.assistantMessage),
        userMessage: inspected.userMessage,
        assistantMessage: inspected.assistantMessage,
        taskId: inspected.userMessage.taskId
      };
    case "new":
    case "retryable":
      return null;
    case "orphaned":
      throw new DirectorSideStoreContractError("orphaned 结果未经恢复即进入 service");
    default: {
      const exhaustive: never = inspected;
      throw new Error(`Director side inspect 未处理结果：${JSON.stringify(exhaustive)}`);
    }
  }
}

function isNonRetryableConvergenceFailure(error: unknown): boolean {
  return (
    error instanceof ContextSourceContractError ||
    error instanceof DirectorSideStoreContractError ||
    error instanceof DirectorSideTurnLeaseContractError ||
    error instanceof DirectorSideLeaseLostError ||
    error instanceof DirectorSideTurnLeaseUnavailableError ||
    error instanceof DirectorSideTurnLeaseClosedError ||
    error instanceof DirectorSideClosedDuringTurnError ||
    error instanceof DirectorSideServiceShutdownError
  );
}

async function waitForRetry(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function retryConvergence<T>(
  deps: Readonly<DirectorSideServiceDeps>,
  hardExpiresAt: Date,
  context: string,
  operation: () => Promise<T>
): Promise<T> {
  const maximumElapsedMs = Math.max(0, hardExpiresAt.getTime() - now(deps).getTime());
  const startedAt = Date.now();
  let retryDelayMs = CONVERGENCE_RETRY_INITIAL_MS;
  for (;;) {
    try {
      return await operation();
    } catch (cause) {
      if (isNonRetryableConvergenceFailure(cause)) throw cause;
      deps.onBackgroundError?.(context, cause);
      const remainingMs = maximumElapsedMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new DirectorSideStoreUnavailableError("Director side 受管收敛在 hard TTL 内未完成", cause);
      }
      await waitForRetry(Math.min(retryDelayMs, remainingMs));
      retryDelayMs = Math.min(retryDelayMs * 2, CONVERGENCE_RETRY_MAX_MS);
    }
  }
}

interface SideExecution {
  readonly signal: AbortSignal;
  readonly assertActive: () => Promise<void>;
  readonly loss: () => Error | null;
}

async function withSideLease<T>(
  deps: Readonly<DirectorSideServiceDeps>,
  lease: Readonly<DirectorSideTurnLease>,
  controller: AbortController,
  fn: (execution: Readonly<SideExecution>) => Promise<T>,
  onFailure: (failure: unknown, execution: Readonly<SideExecution>) => Promise<T>
): Promise<T> {
  let supervisor: DirectorSideLeaseRenewalSupervisor | undefined;
  let watcher: Promise<void> | undefined;
  let loss: Error | null = null;
  const assertNotCancelled = (): void => {
    if (loss !== null) throw new DirectorSideLeaseLostError(loss);
    if (controller.signal.aborted) {
      const reason: unknown = controller.signal.reason;
      throw reason instanceof Error ? reason : new DirectorSideLeaseLostError();
    }
  };
  const execution: SideExecution = {
    signal: controller.signal,
    loss: () => loss,
    assertActive: async () => {
      assertNotCancelled();
      const owned = await deps.leaseService.isOwner(lease);
      // isOwner 本身有 await；关闭或续租失权可能在命令期间发生，返回后必须再查本机取消代次。
      assertNotCancelled();
      if (!owned) {
        loss = new DirectorSideLeaseLostError();
        controller.abort(loss);
        throw loss;
      }
    }
  };
  try {
    supervisor = deps.leaseService.startRenewal(lease);
    watcher = supervisor.outcome.then((outcome) => {
      if (outcome.kind === "stopped") return;
      loss = outcome.kind === "dependency_unavailable" ? outcome.error : new DirectorSideLeaseLostError();
      controller.abort(loss);
    });
    return await fn(execution);
  } catch (failure) {
    return await onFailure(failure, execution);
  } finally {
    if (supervisor !== undefined) await supervisor.stop();
    if (watcher !== undefined) await watcher;
  }
}

function taskIdentity(
  thread: Readonly<DirectorSideThreadSnapshot>,
  active: Readonly<NonNullable<DirectorSideThreadSnapshot["activeTurn"]>>
): DirectorSideTaskIdentity {
  return {
    projectId: thread.projectId,
    sideThreadId: thread.id,
    anchorMessageId: thread.anchorMessageId,
    anchorSequence: thread.anchorSequence,
    clientMessageId: active.clientMessageId,
    taskId: active.taskId,
    attemptNo: active.attemptNo,
    startedAt: active.startedAt
  };
}

export function createDirectorSideService(deps: Readonly<DirectorSideServiceDeps>): DirectorSideService {
  const createTaskId = deps.createTaskId ?? createUuidV7;
  const createMessageId = deps.createMessageId ?? createUuidV7;
  const createOwnerToken = deps.createOwnerToken ?? createUuidV7;
  const activeExecutions = new Map<
    string,
    { readonly taskId: UUIDv7; readonly controller: AbortController }
  >();
  const activeOperations = new Set<Promise<void>>();
  const shutdownController = new AbortController();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) throw surfaceFailure(new DirectorSideServiceShutdownError());
  };
  const track = <T>(operation: Promise<T>): Promise<T> => {
    const completion = operation
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => activeOperations.delete(completion));
    activeOperations.add(completion);
    return operation;
  };

  const identity = async (
    ctx: TenantContext,
    projectId: ProjectId,
    sideThreadId: UUIDv7,
    executionSignal?: AbortSignal
  ) => {
    executionSignal?.throwIfAborted();
    const main = await deps.anchorReader.loadMain(ctx, projectId);
    executionSignal?.throwIfAborted();
    return {
      tenantId: ctx.tenantId,
      ownerUserId: ctx.userId,
      projectId,
      conversationId: main.conversation.id,
      sideThreadId
    } as const;
  };

  const inspectWithOrphanRecovery = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    operationIdentity: Awaited<ReturnType<typeof identity>> & {
      readonly clientMessageId: ConversationMessageId;
      readonly requestHash: string;
    },
    executionSignal?: AbortSignal
  ) => {
    for (let pass = 0; pass < 2; pass += 1) {
      executionSignal?.throwIfAborted();
      const inspected = await deps.store.inspectOperation(operationIdentity);
      // Store terminal 是已经生效的 logical result。读到终态后必须先完成其持久证据并原样 replay，
      // 不能让恰在命令期间到达的 shutdown 把已冻结结果改写为 retryable 503。
      if (inspected.kind === "failed_final" || inspected.kind === "succeeded") return inspected;
      executionSignal?.throwIfAborted();
      if (inspected.kind !== "orphaned") return inspected;
      const abandoned = await abandonOrphanedAttempt(
        ctx,
        requestContext,
        operationIdentity,
        inspected.thread,
        inspected.activeTurn
      );
      executionSignal?.throwIfAborted();
      if (abandoned.kind === "not_found") {
        return { kind: "not_found" as const };
      }
      if (abandoned.kind === "fence_miss") continue;
    }
    throw new DomainError("director.side_thread_turn_in_progress", {
      idempotencyFinal: false
    });
  };

  const abandonOrphanedAttempt = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    input: Awaited<ReturnType<typeof identity>>,
    thread: Readonly<DirectorSideThreadSnapshot>,
    activeTurn: Readonly<NonNullable<DirectorSideThreadSnapshot["activeTurn"]>>
  ) => {
    const task = taskIdentity(thread, activeTurn);
    await deps.audit.abandonIfUnfinished(ctx, requestContext, task);
    // 一旦 durable abandon audit 已开始收敛，即使 shutdown 同时到达也必须完成 Store CAS，
    // 不能把 task terminal 与 Valkey active_turn 再次拆开。
    return deps.store.abandonAttempt({
      ...input,
      activeTurn,
      expiresAt: thread.expiresAt
    });
  };

  // 所有会消费或删除 thread state 的入口共用同一套 orphan 收敛，避免 POST/GET 修复后 DELETE 再漏掉终态。
  const loadThreadWithOrphanRecovery = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    input: Awaited<ReturnType<typeof identity>>,
    executionSignal?: AbortSignal
  ) => {
    for (let pass = 0; pass < 2; pass += 1) {
      executionSignal?.throwIfAborted();
      const result = await deps.store.get(input);
      executionSignal?.throwIfAborted();
      if (result.kind !== "orphaned") return result;
      const abandoned = await abandonOrphanedAttempt(
        ctx,
        requestContext,
        input,
        result.thread,
        result.activeTurn
      );
      executionSignal?.throwIfAborted();
      if (abandoned.kind === "not_found") return { kind: "not_found" as const };
      if (abandoned.kind === "fence_miss") continue;
    }
    throw new DomainError("director.side_thread_turn_in_progress", {
      idempotencyFinal: false
    });
  };

  const executeMessage = async (
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<CreateDirectorSideMessageCommand>
  ): Promise<DirectorSideMessageResult> => {
    const shutdownSignal = shutdownController.signal;
    shutdownSignal.throwIfAborted();
    const baseIdentity = await identity(ctx, command.projectId, command.sideThreadId, shutdownSignal);
    const requestHash = computeScopedRequestHash(SIDE_MESSAGE_SCOPE, {
      project_id: command.projectId,
      side_thread_id: command.sideThreadId,
      client_message_id: command.clientMessageId,
      content: command.content,
      response_mode: command.responseMode
    });
    const operationIdentity = {
      ...baseIdentity,
      clientMessageId: command.clientMessageId,
      requestHash
    };
    const replayInspection = async (
      candidate: Readonly<DirectorSideInspectStoreResult>
    ): Promise<DirectorSideMessageResult | null> => {
      if (candidate.kind === "failed_final") {
        const blockedSnapshot = frozenInputBlockedSnapshot(candidate.failure);
        if (blockedSnapshot !== null) {
          await retryConvergence(
            deps,
            candidate.thread.hardExpiresAt,
            "director_side.audit.input_blocked_retry",
            () =>
              deps.audit.inputBlocked(
                ctx,
                requestContext,
                {
                  projectId: command.projectId,
                  conversationId: baseIdentity.conversationId,
                  sideThreadId: command.sideThreadId,
                  clientMessageId: command.clientMessageId
                },
                blockedSnapshot
              )
          );
        }
      }
      return inspectionReplay(candidate);
    };
    let inspected = await inspectWithOrphanRecovery(ctx, requestContext, operationIdentity, shutdownSignal);
    const replay = await replayInspection(inspected);
    if (replay !== null) return replay;

    if (inspected.kind === "new") {
      const safety = parseContentSafetyResult(
        await deps.contentSafetyService.check(command.content, "chat_input", {
          executionSignal: shutdownSignal
        })
      );
      shutdownSignal.throwIfAborted();
      if (!safety.ok) {
        const blockedThread = inspected.thread;
        const blocked = new ContentSafetyDomainError("chat_input", safety);
        const failure = classifyFailure(blocked).snapshot;
        // 从第一次 EVAL 发出起进入不可取消的收敛段。同一 freeze 本身幂等：若提交后只丢失响应，
        // 重发会得到 operation_exists；比“失败后只 inspect 一次”更稳健，避免 probe 暂时失败或抢在提交可见前。
        const frozen = await retryConvergence(
          deps,
          blockedThread.hardExpiresAt,
          "director_side.store.blocked_freeze_retry",
          () =>
            deps.store.freezeBlocked({
              ...operationIdentity,
              failure,
              now: now(deps),
              hardExpiresAt: blockedThread.hardExpiresAt
            })
        );
        if (frozen.kind === "frozen") {
          // freeze 是 Valkey 终态提交点；从这里开始忽略 shutdown，先把脱敏审计持久化再返回冻结的 422。
          const frozenReplay = await replayInspection({
            kind: "failed_final",
            thread: blockedThread,
            failure
          });
          if (frozenReplay !== null) return frozenReplay;
          throw new DirectorSideStoreContractError("freeze 已提交，但合成终态未能恢复 frozen failure");
        }
        if (frozen.kind === "operation_exists") {
          inspected = await retryConvergence(
            deps,
            blockedThread.hardExpiresAt,
            "director_side.store.blocked_freeze_reconciliation",
            () => inspectWithOrphanRecovery(ctx, requestContext, operationIdentity)
          );
          const racedReplay = await replayInspection(inspected);
          if (racedReplay !== null) return racedReplay;
          if (inspected.kind === "new") {
            throw new DirectorSideStoreContractError("freeze 返回 operation_exists，但重读未找到 operation");
          }
        } else {
          throw businessErrorForBegin(frozen.kind);
        }
      }
    }

    const taskId = createTaskId();
    const directorMessageId = createMessageId();
    const ownerToken = createOwnerToken();
    if (inspected.kind !== "new" && inspected.kind !== "retryable") {
      throw new DirectorSideStoreContractError("Director side inspect 结果未收窄到可 claim 状态");
    }
    shutdownSignal.throwIfAborted();
    const sourceThread = inspected.thread;
    const begun = await deps.store.beginAttempt({
      ...operationIdentity,
      content: command.content,
      taskId,
      directorMessageId,
      ownerToken,
      expectedRevision: sourceThread.revision,
      now: now(deps),
      hardExpiresAt: sourceThread.hardExpiresAt
    });
    if (begun.kind !== "started") {
      shutdownSignal.throwIfAborted();
      if (begun.kind === "already_succeeded" || begun.kind === "already_failed_final") {
        const raced = await inspectWithOrphanRecovery(ctx, requestContext, operationIdentity, shutdownSignal);
        const racedReplay = await replayInspection(raced);
        if (racedReplay !== null) return racedReplay;
        throw new DirectorSideStoreContractError(`begin 返回 ${begun.kind}，但 inspect 未恢复终态`);
      }
      throw businessErrorForBegin(begun.kind);
    }
    const active = begun.thread.activeTurn;
    if (active === null) throw new DirectorSideStoreContractError("begin 后 active turn 缺失");
    const task = taskIdentity(begun.thread, active);
    const controller = new AbortController();
    if (shutdownSignal.aborted) {
      const reason: unknown = shutdownSignal.reason;
      controller.abort(reason instanceof Error ? reason : new DirectorSideServiceShutdownError());
    }
    const registryKey = sideExecutionKey(ctx, command.sideThreadId);
    // Valkey begin 是唯一 claim 真相；旧执行可能已 publish 却仍在本机 stop/release 尾声。
    // 新 claim 成功即证明 Map 条目过期，替换它并让旧 controller 尽快退出。
    const staleExecution = activeExecutions.get(registryKey);
    if (staleExecution !== undefined) {
      staleExecution.controller.abort(new DirectorSideLeaseLostError());
    }
    activeExecutions.set(registryKey, { taskId, controller });

    const lifecycle = { taskStarted: false, taskCompleted: false };
    let gatewayCompletion: DirectorSideGatewayCompletionEvidence | undefined;
    let gatewayError: DirectorGatewayError | undefined;
    let outputBlockedSnapshot: ContentSafetyBlockedSnapshot | undefined;
    const handleAttemptFailure = async (
      caught: unknown,
      execution: Readonly<SideExecution>
    ): Promise<DirectorSideMessageResult> => {
      let failure = caught;
      if (controller.signal.aborted && controller.signal.reason instanceof Error) {
        failure = controller.signal.reason;
      }
      const classified = classifyFailure(failure);
      let auditSettled = !lifecycle.taskStarted || lifecycle.taskCompleted;
      if (lifecycle.taskStarted && !lifecycle.taskCompleted) {
        try {
          await retryConvergence(
            deps,
            begun.thread.hardExpiresAt,
            "director_side.audit.task_failed_retry",
            () =>
              deps.audit.taskFailed(ctx, requestContext, task, {
                errorCode: classified.snapshot.errorCode,
                retryable: !classified.final,
                durationMs: durationMs(deps, task.startedAt),
                ...(gatewayCompletion === undefined ? {} : { gatewayCompletion }),
                ...(gatewayError === undefined
                  ? {}
                  : {
                      gatewayFailure: {
                        errorKind: gatewayError.code,
                        usageEventIds: gatewayError.usageEventIds,
                        ...(gatewayError.attempt?.callId === undefined
                          ? {}
                          : { callId: gatewayError.attempt.callId }),
                        attemptNo: gatewayError.attempt?.attemptNo ?? 0,
                        retryCount: gatewayError.attempt?.retryCount ?? 0
                      }
                    }),
                ...(outputBlockedSnapshot === undefined
                  ? {}
                  : {
                      safetySource: "inspiration" as const,
                      blockedSnapshot: outputBlockedSnapshot
                    })
              })
          );
          auditSettled = true;
        } catch (auditError) {
          deps.onBackgroundError?.("director_side.audit.failure_settlement", auditError);
          failure = new DirectorSideStoreUnavailableError(
            "Director side terminal audit 未能收敛",
            auditError
          );
        }
      }
      // taskCompleted 只表示 provider/task 审计完成，不表示临时 operation 已发布。通常成功审计后继续
      // publication/reconciliation；但 shutdown 在发布前取消时仍须把 operation 收敛为 retryable。
      const requiresStoreSettlement =
        !lifecycle.taskCompleted || failure instanceof DirectorSideServiceShutdownError;
      if (
        auditSettled &&
        requiresStoreSettlement &&
        !(failure instanceof DirectorSideClosedDuringTurnError)
      ) {
        const currentClassified = classifyFailure(failure);
        let settlementAttempted = false;
        const recoverSettledFailure = async (): Promise<boolean> => {
          const reconciled = await deps.store.inspectOperation(operationIdentity);
          if (currentClassified.final && reconciled.kind === "failed_final") {
            if (!jsonValuesEqual(reconciled.failure, currentClassified.snapshot)) {
              throw new DirectorSideStoreContractError(
                "Director side failure settlement 对账到不匹配的 failed_final"
              );
            }
            return true;
          }
          return !currentClassified.final && reconciled.kind === "retryable";
        };
        try {
          await retryConvergence(
            deps,
            begun.thread.hardExpiresAt,
            "director_side.store.failure_settlement_retry",
            async () => {
              // 上一次 EVAL 可能已提交但丢失响应；先按 logical operation 对账，再决定是否仍需持租约重试。
              if (settlementAttempted && (await recoverSettledFailure())) return;
              if (execution.loss() !== null) {
                throw new DirectorSideLeaseLostError(execution.loss());
              }
              settlementAttempted = true;
              const settled = await deps.store.settleAttempt({
                ...baseIdentity,
                lease: begun.lease,
                final: currentClassified.final,
                failure: currentClassified.snapshot
              });
              if (settled.kind === "settled") return;
              if (await recoverSettledFailure()) return;
              if (execution.loss() !== null) {
                throw new DirectorSideLeaseLostError(execution.loss());
              }
              throw new DirectorSideStoreContractError(
                `Director side failure settlement 未收敛：${settled.kind}`
              );
            }
          );
        } catch (settleError) {
          deps.onBackgroundError?.("director_side.store.failure_settlement", settleError);
          failure = settleError;
        }
      }
      throw surfaceFailure(failure);
    };
    const executeLeasedAttempt = (
      fn: (execution: Readonly<SideExecution>) => Promise<DirectorSideMessageResult>
    ): Promise<DirectorSideMessageResult> =>
      withSideLease(deps, begun.lease, controller, fn, handleAttemptFailure);
    try {
      return await executeLeasedAttempt(async (execution) => {
        await execution.assertActive();
        await retryConvergence(
          deps,
          begun.thread.hardExpiresAt,
          "director_side.audit.task_started_retry",
          () => deps.audit.taskStarted(ctx, requestContext, task)
        );
        lifecycle.taskStarted = true;
        await execution.assertActive();

        const toolbox = deps.toolRegistry.getToolbox({
          agent: "director",
          task_kind: SIDE_TASK_KIND,
          project_id: command.projectId,
          task_id: taskId
        });
        if (toolbox.agent_tools.length !== 0) {
          throw new ContextSourceContractError("director_side_query 被错误授予 Director L2 工具");
        }

        const plan = deps.gateway.planCall({ taskKind: SIDE_TASK_KIND });
        const assembled = await deps.contextOrchestrator.assemble(
          ctx,
          {
            projectId: command.projectId,
            agent: "director",
            taskKind: SIDE_TASK_KIND,
            conversationId: begun.thread.conversationId,
            anchorMessageId: begun.thread.anchorMessageId,
            sideThreadId: command.sideThreadId,
            sideThreadRevision: begun.thread.revision,
            sideClientMessageId: command.clientMessageId,
            inputBudgetTokens: plan.inputBudgetTokens,
            taskId
          },
          { executionSignal: execution.signal }
        );
        const snapshot = assembled.metadata.sourceSnapshot;
        if (
          snapshot.kind !== "director_side_query" ||
          snapshot.anchorSnapshotHash !== begun.thread.anchorSnapshotHash ||
          snapshot.sideThreadRevision !== begun.thread.revision ||
          snapshot.sideClientMessageId !== command.clientMessageId
        ) {
          throw new ContextSourceContractError("Director side Context source snapshot 与 claim 不一致");
        }
        await deps.quotaPreflight.assertAllowed(
          ctx,
          { projectId: command.projectId },
          { executionSignal: execution.signal }
        );

        const chunks: string[] = [];
        const usageEventIds: UUIDv7[] = [];
        let result: DirectorGatewayStreamResult;
        try {
          result = await deps.gateway.callStream(
            {
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              projectId: command.projectId,
              chapterId: null
            },
            {
              taskId,
              taskKind: SIDE_TASK_KIND,
              model: plan.model,
              messages: assembled.messages,
              inputTokensEstimate: assembled.metadata.totalTokensUsed,
              maxOutputTokens: plan.maxOutputTokens,
              traceId: requestContext.traceId
            },
            {
              onEvent: (event: DirectorGatewayStreamEvent) => {
                if (event.type === "content") chunks.push(event.text);
                if (event.type === "usage") usageEventIds.push(event.attempt.usageEventId);
              }
            },
            { executionSignal: execution.signal }
          );
        } catch (cause) {
          if (cause instanceof DirectorGatewayError) gatewayError = cause;
          if (execution.loss() !== null) throw new DirectorSideLeaseLostError(execution.loss());
          throw cause;
        }
        const completionEvidence: DirectorSideGatewayCompletionEvidence = {
          finalCallId: result.finalAttempt.callId,
          usageEventIds: result.usageEventIds,
          totalChunks: chunks.length
        };
        gatewayCompletion = completionEvidence;
        if (execution.loss() !== null) throw new DirectorSideLeaseLostError(execution.loss());
        const content = chunks.join("");
        if (
          content.trim().length === 0 ||
          content !== result.content ||
          result.usageEventIds.length === 0 ||
          !sameIds(usageEventIds, result.usageEventIds)
        ) {
          gatewayCompletion = undefined;
          gatewayError = new DirectorGatewayError(
            "llm.provider_protocol_error",
            false,
            {},
            result.usageEventIds,
            result.finalAttempt
          );
          throw gatewayError;
        }
        const providerText = PostgresTextSchema.safeParse(content);
        if (!providerText.success) {
          gatewayCompletion = undefined;
          gatewayError = new DirectorGatewayError(
            "llm.provider_protocol_error",
            false,
            {},
            result.usageEventIds,
            result.finalAttempt,
            providerText.error
          );
          throw gatewayError;
        }
        const outputSafety = parseContentSafetyResult(
          await deps.contentSafetyService.check(content, "inspiration", {
            executionSignal: execution.signal
          })
        );
        if (!outputSafety.ok) {
          outputBlockedSnapshot = outputSafety;
          throw new ContentSafetyDomainError("inspiration", outputSafety);
        }
        await execution.assertActive();

        await retryConvergence(
          deps,
          begun.thread.hardExpiresAt,
          "director_side.audit.task_completed_retry",
          () =>
            deps.audit.taskCompleted(
              ctx,
              requestContext,
              task,
              completionEvidence,
              durationMs(deps, task.startedAt)
            )
        );
        lifecycle.taskCompleted = true;
        const assistantCreatedAt = now(deps);
        const userMessage: DirectorSideMessageRecord = {
          id: command.clientMessageId,
          sequence: begun.thread.revision * 2 + 1,
          role: "user",
          content: command.content,
          clientMessageId: command.clientMessageId,
          taskId,
          replyToMessageId: null,
          createdAt: task.startedAt
        };
        const assistantMessage: DirectorSideMessageRecord = {
          id: directorMessageId,
          sequence: begun.thread.revision * 2 + 2,
          role: "director",
          content,
          clientMessageId: null,
          taskId,
          replyToMessageId: command.clientMessageId,
          createdAt: assistantCreatedAt
        };
        const publication = {
          ...baseIdentity,
          lease: begun.lease,
          userMessage,
          assistantMessage
        };
        let publicationAttempted = false;
        const recoverPublished = async () => {
          const reconciled = await deps.store.reconcilePublication(publication);
          if (reconciled.kind === "not_found") throw new DirectorSideClosedDuringTurnError();
          return reconciled.kind === "published" ? reconciled : null;
        };
        const published = await retryConvergence(
          deps,
          begun.thread.hardExpiresAt,
          "director_side.store.success_publication_retry",
          async () => {
            // 上一次 EVAL 可能已提交但丢失响应；Store 以精确 pair 做只读对账，只有确认尚未发布才重新 fencing。
            if (publicationAttempted) {
              const recovered = await recoverPublished();
              if (recovered !== null) return recovered;
            }
            await execution.assertActive();
            publicationAttempted = true;
            const result = await deps.store.publish({
              ...publication,
              // 只有真实的新发布才刷新 idle window；歧义重放由 Lua 只读返回，不使用该时间。
              now: now(deps)
            });
            if (result.kind === "published") return result;
            if (result.kind === "not_found") throw new DirectorSideClosedDuringTurnError();

            // publish 本身支持精确幂等重放；额外 probe 覆盖更早一条在途歧义命令刚刚提交的跨连接竞态。
            const recovered = await recoverPublished();
            if (recovered !== null) return recovered;
            if (execution.loss() !== null) {
              throw new DirectorSideLeaseLostError(execution.loss());
            }
            throw new DirectorSideStoreContractError("Director side publish fence_miss 后无法恢复");
          }
        );
        return {
          sideThreadId: command.sideThreadId,
          sideThreadRevision: sideRevisionForPair(published.userMessage, published.assistantMessage),
          userMessage: published.userMessage,
          assistantMessage: published.assistantMessage,
          taskId
        };
      });
    } finally {
      try {
        await deps.leaseService.release(begun.lease);
      } catch (cause) {
        deps.onBackgroundError?.("director_side.lease.release", cause);
      }
      const registered = activeExecutions.get(registryKey);
      if (registered?.taskId === taskId) activeExecutions.delete(registryKey);
    }
  };

  return {
    async createThread(ctx, command) {
      assertOpen();
      try {
        // 先以无 stage gate 的固定锚点读恢复已存在 PUT；Lua 只在当前阶段允许时创建新资源。
        const anchor = await deps.anchorReader.loadAnchor(ctx, {
          projectId: command.projectId,
          anchorMessageId: command.anchorMessageId,
          requireInspiration: false
        });
        const result = await deps.store.create({
          tenantId: ctx.tenantId,
          ownerUserId: ctx.userId,
          projectId: command.projectId,
          conversationId: anchor.conversation.id,
          sideThreadId: command.sideThreadId,
          anchorMessageId: anchor.anchor.id,
          anchorSequence: anchor.anchor.sequence,
          anchorSnapshotHash: anchor.anchorSnapshotHash,
          allowCreate: anchor.project.status === "INSPIRATION",
          now: now(deps)
        });
        switch (result.kind) {
          case "created":
          case "replayed":
            return result.thread;
          case "not_found":
            throw new DomainError("director.side_thread_not_found");
          case "already_open":
            throw new DomainError("director.side_thread_already_open");
          case "id_conflict":
            throw new DomainError("director.side_thread_id_conflict");
          case "creation_blocked":
            throw new DomainError("project.invalid_transition", {
              params: { from_status: anchor.project.status, to_status: "INSPIRATION" }
            });
          default: {
            const exhaustive: never = result;
            throw new Error(`Director side create 未处理结果：${JSON.stringify(exhaustive)}`);
          }
        }
      } catch (cause) {
        throw surfaceFailure(cause);
      }
    },

    getThread(ctx, requestContext, projectId, sideThreadId) {
      assertOpen();
      const executionSignal = shutdownController.signal;
      return track(
        (async () => {
          const input = await identity(ctx, projectId, sideThreadId, executionSignal);
          const result = await loadThreadWithOrphanRecovery(ctx, requestContext, input, executionSignal);
          if (result.kind === "not_found") {
            throw new DomainError("director.side_thread_not_found");
          }
          return result.thread;
        })().catch((cause: unknown) => {
          throw surfaceFailure(cause);
        })
      );
    },

    createMessage(ctx, requestContext, command) {
      assertOpen();
      return track(
        executeMessage(ctx, requestContext, command).catch((cause: unknown) => {
          throw surfaceFailure(cause);
        })
      );
    },

    closeThread(ctx, requestContext, projectId, sideThreadId) {
      assertOpen();
      return track(
        (async () => {
          const input = await identity(ctx, projectId, sideThreadId);
          // DELETE 是 thread state 的最后访问机会；先让已失租 task 获得 durable terminal，再清理 Valkey。
          await loadThreadWithOrphanRecovery(ctx, requestContext, input);
          const result = await deps.store.closeThread({ ...input, now: now(deps) });
          if (result.closedOwnedThread) {
            activeExecutions
              .get(sideExecutionKey(ctx, sideThreadId))
              ?.controller.abort(new DirectorSideClosedDuringTurnError());
          }
        })().catch((cause: unknown) => {
          throw surfaceFailure(cause);
        })
      );
    },

    close() {
      closePromise ??= (async () => {
        closed = true;
        const shutdownError = new DirectorSideServiceShutdownError();
        shutdownController.abort(shutdownError);
        for (const execution of activeExecutions.values()) {
          execution.controller.abort(shutdownError);
        }
        await Promise.all([...activeOperations]);
      })();
      return closePromise;
    }
  };
}
