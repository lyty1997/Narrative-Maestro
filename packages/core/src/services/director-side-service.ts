/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Director 隔离旁路线程的创建、只读问答、短期幂等、审计与关闭收敛。
 */

import {
  ERROR_HTTP_STATUS,
  PostgresTextSchema,
  createUuidV7,
  type ContentSafetyBlockedTerm,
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
import type { ToolRegistry } from "./tool-registry.ts";

const SIDE_TASK_KIND = "director_side_query" as const;
const SIDE_MESSAGE_SCOPE = "director.side_message.create";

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
    projectId: ProjectId,
    sideThreadId: UUIDv7
  ): Promise<DirectorSideThreadSnapshot>;
  createMessage(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: Readonly<CreateDirectorSideMessageCommand>
  ): Promise<DirectorSideMessageResult>;
  closeThread(ctx: TenantContext, projectId: ProjectId, sideThreadId: UUIDv7): Promise<void>;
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

function classifyFailure(error: unknown): ClassifiedFailure {
  if (error instanceof ContentSafetyDomainError) {
    return {
      final: true,
      snapshot: {
        errorCode: error.code,
        params: error.params,
        safetySource: error.source === "chat_input" ? "chat_input" : "inspiration",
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

function throwFrozenFailure(failure: Readonly<DirectorSideFailureSnapshot>): never {
  if (failure.errorCode === "content_safety.blocked" && failure.blockedTerms !== undefined) {
    throw new ContentSafetyDomainError(failure.safetySource ?? "chat_input", failure.blockedTerms);
  }
  throw new DomainError(failure.errorCode, { params: failure.params });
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

interface SideExecution {
  readonly signal: AbortSignal;
  readonly assertActive: () => Promise<void>;
  readonly loss: () => Error | null;
}

async function withSideLease<T>(
  deps: Readonly<DirectorSideServiceDeps>,
  lease: Readonly<DirectorSideTurnLease>,
  controller: AbortController,
  fn: (execution: Readonly<SideExecution>) => Promise<T>
): Promise<T> {
  let supervisor: DirectorSideLeaseRenewalSupervisor | undefined;
  let watcher: Promise<void> | undefined;
  let loss: Error | null = null;
  try {
    supervisor = deps.leaseService.startRenewal(lease);
    watcher = supervisor.outcome.then((outcome) => {
      if (outcome.kind === "stopped") return;
      loss = outcome.kind === "dependency_unavailable" ? outcome.error : new DirectorSideLeaseLostError();
      controller.abort(loss);
    });
    return await fn({
      signal: controller.signal,
      loss: () => loss,
      assertActive: async () => {
        if (loss !== null) throw new DirectorSideLeaseLostError(loss);
        if (controller.signal.aborted) {
          const reason: unknown = controller.signal.reason;
          throw reason instanceof Error ? reason : new DirectorSideLeaseLostError();
        }
        const owned = await deps.leaseService.isOwner(lease);
        if (!owned) {
          loss = new DirectorSideLeaseLostError();
          controller.abort(loss);
          throw loss;
        }
      }
    });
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

  const identity = async (ctx: TenantContext, projectId: ProjectId, sideThreadId: UUIDv7) => {
    const main = await deps.anchorReader.loadMain(ctx, projectId);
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
    }
  ) => {
    for (let pass = 0; pass < 2; pass += 1) {
      const inspected = await deps.store.inspectOperation(operationIdentity);
      if (inspected.kind !== "orphaned") return inspected;
      const task = taskIdentity(inspected.thread, inspected.activeTurn);
      await deps.audit.abandonIfUnfinished(ctx, requestContext, task);
      const abandoned = await deps.store.abandonAttempt({
        ...operationIdentity,
        activeTurn: inspected.activeTurn,
        expiresAt: inspected.thread.expiresAt
      });
      if (abandoned.kind === "not_found") {
        return { kind: "not_found" as const };
      }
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
    const baseIdentity = await identity(ctx, command.projectId, command.sideThreadId);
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
    let inspected = await inspectWithOrphanRecovery(ctx, requestContext, operationIdentity);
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
          sideThreadRevision: inspected.thread.revision,
          userMessage: inspected.userMessage,
          assistantMessage: inspected.assistantMessage,
          taskId: inspected.userMessage.taskId
        };
      case "new":
      case "retryable":
        break;
      default: {
        const exhaustive: never = inspected;
        throw new Error(`Director side inspect 未处理结果：${JSON.stringify(exhaustive)}`);
      }
    }

    if (inspected.kind === "new") {
      const safety = parseContentSafetyResult(
        await deps.contentSafetyService.check(command.content, "chat_input")
      );
      if (!safety.ok) {
        const blocked = new ContentSafetyDomainError("chat_input", safety.blocked_terms);
        const frozen = await deps.store.freezeBlocked({
          ...operationIdentity,
          failure: classifyFailure(blocked).snapshot,
          now: now(deps),
          hardExpiresAt: inspected.thread.hardExpiresAt
        });
        if (frozen.kind === "frozen") throw blocked;
        if (frozen.kind === "operation_exists") {
          inspected = await inspectWithOrphanRecovery(ctx, requestContext, operationIdentity);
          if (inspected.kind === "failed_final") return throwFrozenFailure(inspected.failure);
        }
        throw businessErrorForBegin(frozen.kind);
      }
    }

    const taskId = createTaskId();
    const directorMessageId = createMessageId();
    const ownerToken = createOwnerToken();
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
    if (begun.kind !== "started") throw businessErrorForBegin(begun.kind);
    const active = begun.thread.activeTurn;
    if (active === null) throw new DirectorSideStoreContractError("begin 后 active turn 缺失");
    const task = taskIdentity(begun.thread, active);
    const controller = new AbortController();
    const registryKey = sideExecutionKey(ctx, command.sideThreadId);
    if (activeExecutions.has(registryKey)) {
      throw new DirectorSideStoreContractError("同一 side thread 出现两个本机 active execution");
    }
    activeExecutions.set(registryKey, { taskId, controller });

    const lifecycle = { taskStarted: false, taskCompleted: false };
    let gatewayCompletion: DirectorSideGatewayCompletionEvidence | undefined;
    let gatewayError: DirectorGatewayError | undefined;
    let outputBlockedTerms: readonly ContentSafetyBlockedTerm[] | undefined;
    try {
      return await withSideLease(deps, begun.lease, controller, async (execution) => {
        await execution.assertActive();
        await deps.audit.taskStarted(ctx, requestContext, task);
        lifecycle.taskStarted = true;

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
          if (execution.loss() !== null) throw new DirectorSideLeaseLostError(execution.loss());
          if (cause instanceof DirectorGatewayError) gatewayError = cause;
          throw cause;
        }
        if (execution.loss() !== null) throw new DirectorSideLeaseLostError(execution.loss());
        const content = chunks.join("");
        if (
          content.length === 0 ||
          content !== result.content ||
          result.usageEventIds.length === 0 ||
          !sameIds(usageEventIds, result.usageEventIds)
        ) {
          throw new DirectorGatewayError(
            "llm.provider_protocol_error",
            false,
            {},
            result.usageEventIds,
            null
          );
        }
        gatewayCompletion = {
          finalCallId: result.finalCallId,
          usageEventIds: result.usageEventIds,
          totalChunks: chunks.length
        };
        const providerText = PostgresTextSchema.safeParse(content);
        if (!providerText.success) {
          throw new DirectorGatewayError(
            "llm.provider_protocol_error",
            false,
            {},
            result.usageEventIds,
            null,
            providerText.error
          );
        }
        const outputSafety = parseContentSafetyResult(
          await deps.contentSafetyService.check(content, "inspiration", {
            executionSignal: execution.signal
          })
        );
        if (!outputSafety.ok) {
          outputBlockedTerms = outputSafety.blocked_terms;
          throw new ContentSafetyDomainError("inspiration", outputSafety.blocked_terms);
        }
        await execution.assertActive();

        await deps.audit.taskCompleted(
          ctx,
          requestContext,
          task,
          gatewayCompletion,
          durationMs(deps, task.startedAt)
        );
        lifecycle.taskCompleted = true;
        const publishTime = now(deps);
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
          createdAt: publishTime
        };
        const published = await deps.store.publish({
          ...baseIdentity,
          lease: begun.lease,
          userMessage,
          assistantMessage,
          now: publishTime
        });
        if (published.kind !== "published") throw new DirectorSideClosedDuringTurnError();
        return {
          sideThreadId: command.sideThreadId,
          sideThreadRevision: published.thread.revision,
          userMessage: published.userMessage,
          assistantMessage: published.assistantMessage,
          taskId
        };
      });
    } catch (caught) {
      let failure = caught;
      if (controller.signal.aborted && controller.signal.reason instanceof Error) {
        failure = controller.signal.reason;
      }
      const classified = classifyFailure(failure);
      let auditSettled = !lifecycle.taskStarted || lifecycle.taskCompleted;
      if (lifecycle.taskStarted && !lifecycle.taskCompleted) {
        try {
          await deps.audit.taskFailed(ctx, requestContext, task, {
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
            ...(outputBlockedTerms === undefined
              ? {}
              : { safetySource: "inspiration" as const, blockedTerms: outputBlockedTerms })
          });
          auditSettled = true;
        } catch (auditError) {
          deps.onBackgroundError?.("director_side.audit.failure_settlement", auditError);
          failure = new DirectorSideStoreUnavailableError(
            "Director side terminal audit 未能收敛",
            auditError
          );
        }
      }
      if (auditSettled) {
        const currentClassified = classifyFailure(failure);
        try {
          await deps.store.settleAttempt({
            ...baseIdentity,
            lease: begun.lease,
            final: currentClassified.final,
            failure: currentClassified.snapshot
          });
        } catch (settleError) {
          deps.onBackgroundError?.("director_side.store.failure_settlement", settleError);
          if (!(failure instanceof DirectorSideClosedDuringTurnError)) {
            failure = settleError;
          }
        }
      }
      throw surfaceFailure(failure);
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
      const anchor = await deps.anchorReader.loadAnchor(ctx, {
        projectId: command.projectId,
        anchorMessageId: command.anchorMessageId,
        requireInspiration: true
      });
      try {
        const result = await deps.store.create({
          tenantId: ctx.tenantId,
          ownerUserId: ctx.userId,
          projectId: command.projectId,
          conversationId: anchor.conversation.id,
          sideThreadId: command.sideThreadId,
          anchorMessageId: anchor.anchor.id,
          anchorSequence: anchor.anchor.sequence,
          anchorSnapshotHash: anchor.anchorSnapshotHash,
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
          default: {
            const exhaustive: never = result;
            throw new Error(`Director side create 未处理结果：${JSON.stringify(exhaustive)}`);
          }
        }
      } catch (cause) {
        throw surfaceFailure(cause);
      }
    },

    async getThread(ctx, projectId, sideThreadId) {
      assertOpen();
      const input = await identity(ctx, projectId, sideThreadId);
      try {
        const result = await deps.store.get(input);
        if (result.kind === "not_found") throw new DomainError("director.side_thread_not_found");
        return result.thread;
      } catch (cause) {
        throw surfaceFailure(cause);
      }
    },

    createMessage(ctx, requestContext, command) {
      assertOpen();
      return track(executeMessage(ctx, requestContext, command));
    },

    async closeThread(ctx, projectId, sideThreadId) {
      assertOpen();
      const input = await identity(ctx, projectId, sideThreadId);
      try {
        const result = await deps.store.closeThread({ ...input, now: now(deps) });
        if (result.closedOwnedThread) {
          activeExecutions
            .get(sideExecutionKey(ctx, sideThreadId))
            ?.controller.abort(new DirectorSideClosedDuringTurnError());
        }
      } catch (cause) {
        throw surfaceFailure(cause);
      }
    },

    close() {
      closePromise ??= (async () => {
        closed = true;
        for (const execution of activeExecutions.values()) {
          execution.controller.abort(new DirectorSideServiceShutdownError());
        }
        await Promise.all([...activeOperations]);
      })();
      return closePromise;
    }
  };
}
