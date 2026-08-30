/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 旁路 service 在竞态、审计歧义、租约收敛与错误边界下的失败安全性。
 */

import { describe, expect, it, vi } from "vitest";

import {
  DirectorGatewayError,
  DirectorSideStoreUnavailableError,
  STATIC_TOOL_REGISTRY,
  createDirectorSideService,
  type AssembledContext,
  type ContentSafetyService,
  type ConversationMessageRecord,
  type ConversationRecord,
  type DirectorLlmGatewayPort,
  type DirectorSideAuditPort,
  type DirectorSideFailureSnapshot,
  type DirectorSideMessageRecord,
  type DirectorSideServiceDeps,
  type DirectorSideThreadSnapshot,
  type DirectorSideThreadStore,
  type DirectorSideTurnLease,
  type DirectorSideTurnLeaseService,
  type ProjectRecord,
  type RequestContext,
  type TenantContext
} from "@narrative-maestro/core";
import {
  createUuidV7,
  type ContentSafetyBlockedTerm,
  type ContentSafetyResult,
  type UUIDv7
} from "@narrative-maestro/shared";

interface Barrier {
  readonly entered: Promise<void>;
  wait(signal?: AbortSignal): Promise<void>;
  release(): void;
}

function barrier(): Barrier {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    wait: async (signal) => {
      enter();
      if (signal === undefined) return released;
      if (signal.aborted) throw signal.reason;
      await Promise.race([
        released,
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const reason: unknown = signal.reason;
              reject(reason instanceof Error ? reason : new Error("测试操作已取消"));
            },
            { once: true }
          );
        })
      ]);
    },
    release
  };
}

interface Fixture {
  readonly ctx: TenantContext;
  readonly project: ProjectRecord;
  readonly conversation: ConversationRecord;
  readonly anchor: ConversationMessageRecord;
  readonly thread: DirectorSideThreadSnapshot;
}

function fixture(status: ProjectRecord["status"] = "INSPIRATION"): Fixture {
  const tenantId = createUuidV7();
  const userId = createUuidV7();
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  const anchorId = createUuidV7();
  const mainTaskId = createUuidV7();
  const sideThreadId = createUuidV7();
  const createdAt = new Date();
  const project: ProjectRecord = {
    id: projectId,
    tenantId,
    title: "side-service-race",
    templateId: "xuanhuan",
    status,
    guidanceLevel: "balanced",
    autoAdvance: false,
    modelPreferences: {},
    styleConfig: {},
    monthlyCostLimitMicrounits: 0,
    currency: "CNY",
    gitRepoPath: `repos/${projectId}`,
    deletedAt: null,
    createdAt,
    updatedAt: createdAt
  };
  const conversation: ConversationRecord = {
    id: conversationId,
    tenantId,
    projectId,
    revision: 1,
    lastMessageId: anchorId,
    contextSnapshot: {},
    deletedAt: null,
    createdAt,
    updatedAt: createdAt
  };
  const anchor: ConversationMessageRecord = {
    id: anchorId,
    tenantId,
    projectId,
    conversationId,
    sequence: 1,
    role: "user",
    content: "固定主线锚点",
    taskId: mainTaskId,
    replyToMessageId: null,
    createdAt
  };
  return {
    ctx: { tenantId, userId },
    project,
    conversation,
    anchor,
    thread: {
      id: sideThreadId,
      tenantId,
      ownerUserId: userId,
      projectId,
      conversationId,
      anchorMessageId: anchorId,
      anchorSequence: 1,
      anchorSnapshotHash: "a".repeat(64),
      revision: 0,
      status: "open",
      messages: [],
      activeTurn: null,
      createdAt,
      hardExpiresAt: new Date(createdAt.getTime() + 60_000),
      lastActivityAt: createdAt,
      expiresAt: new Date(createdAt.getTime() + 60_000)
    }
  };
}

function requestContext(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function leaseFor(thread: Readonly<DirectorSideThreadSnapshot>, taskId: UUIDv7): DirectorSideTurnLease {
  const active = thread.activeTurn;
  if (active === null) throw new Error("测试 lease 需要 active turn");
  return {
    tenantId: thread.tenantId,
    sideThreadId: thread.id,
    projectId: thread.projectId,
    conversationId: thread.conversationId,
    taskId,
    ownerToken: active.ownerToken,
    expectedRevision: active.expectedRevision,
    hardExpiresAt: thread.hardExpiresAt,
    stateExpiresAt: thread.expiresAt,
    metaKey: `meta:${thread.id}`,
    stateKey: `state:${thread.id}`,
    leaseKey: `lease:${thread.id}`,
    connectionEpoch: 1
  };
}

interface MemoryStore {
  readonly store: DirectorSideThreadStore;
  readonly snapshot: () => DirectorSideThreadSnapshot;
  readonly publishCalls: () => number;
  readonly settleCalls: () => number;
}

function sameSideMessage(
  left: Readonly<DirectorSideMessageRecord>,
  right: Readonly<DirectorSideMessageRecord>
): boolean {
  return (
    left.id === right.id &&
    left.sequence === right.sequence &&
    left.role === right.role &&
    left.content === right.content &&
    left.clientMessageId === right.clientMessageId &&
    left.taskId === right.taskId &&
    left.replyToMessageId === right.replyToMessageId &&
    left.createdAt.getTime() === right.createdAt.getTime()
  );
}

function memoryStore(f: Readonly<Fixture>): MemoryStore {
  let current = f.thread;
  let closed = false;
  let publishCalls = 0;
  let settleCalls = 0;
  const operations = new Map<
    UUIDv7,
    {
      readonly requestHash: string;
      readonly taskId?: UUIDv7;
      status: "processing" | "succeeded" | "failed_final" | "failed_retryable";
      failure?: DirectorSideFailureSnapshot;
      publication?: {
        readonly userMessage: DirectorSideMessageRecord;
        readonly assistantMessage: DirectorSideMessageRecord;
      };
    }
  >();
  const store: DirectorSideThreadStore = {
    create: () => Promise.resolve({ kind: "replayed", thread: current }),
    get: () => Promise.resolve(closed ? { kind: "not_found" } : { kind: "found", thread: current }),
    inspectOperation: (input) => {
      if (closed) return Promise.resolve({ kind: "not_found" });
      const operation = operations.get(input.clientMessageId);
      if (operation === undefined) return Promise.resolve({ kind: "new", thread: current });
      if (operation.requestHash !== input.requestHash) {
        return Promise.resolve({ kind: "message_id_conflict" });
      }
      if (operation.status === "processing") return Promise.resolve({ kind: "in_progress" });
      if (operation.status === "failed_final") {
        if (operation.failure === undefined) throw new Error("测试 failed_final 缺少 failure");
        return Promise.resolve({ kind: "failed_final", thread: current, failure: operation.failure });
      }
      if (operation.status === "failed_retryable") {
        return Promise.resolve({ kind: "retryable", thread: current });
      }
      const userMessage = current.messages.find((message) => message.id === input.clientMessageId);
      const assistantMessage = current.messages.find(
        (message) => message.replyToMessageId === input.clientMessageId
      );
      if (userMessage === undefined || assistantMessage === undefined) {
        throw new Error("测试 succeeded operation 缺少 pair");
      }
      return Promise.resolve({ kind: "succeeded", thread: current, userMessage, assistantMessage });
    },
    freezeBlocked: (input) => {
      if (closed) return Promise.resolve({ kind: "not_found" });
      if (current.activeTurn !== null) return Promise.resolve({ kind: "turn_in_progress" });
      const operation = operations.get(input.clientMessageId);
      if (operation !== undefined) {
        return Promise.resolve(
          operation.requestHash === input.requestHash
            ? { kind: "operation_exists" }
            : { kind: "message_id_conflict" }
        );
      }
      operations.set(input.clientMessageId, {
        requestHash: input.requestHash,
        status: "failed_final",
        failure: input.failure
      });
      return Promise.resolve({ kind: "frozen" });
    },
    beginAttempt: (input) => {
      if (closed) return Promise.resolve({ kind: "not_found" });
      if (current.activeTurn !== null) return Promise.resolve({ kind: "turn_in_progress" });
      const activeTurn = {
        clientMessageId: input.clientMessageId,
        content: input.content,
        taskId: input.taskId,
        directorMessageId: input.directorMessageId,
        attemptNo: 1,
        ownerToken: input.ownerToken,
        expectedRevision: input.expectedRevision,
        startedAt: input.now
      } as const;
      current = { ...current, activeTurn };
      operations.set(input.clientMessageId, {
        requestHash: input.requestHash,
        taskId: input.taskId,
        status: "processing"
      });
      return Promise.resolve({ kind: "started", thread: current, lease: leaseFor(current, input.taskId) });
    },
    reconcilePublication: (input) => {
      if (closed) return Promise.resolve({ kind: "not_found" });
      const operation = operations.get(input.userMessage.id);
      if (operation?.status !== "succeeded" || operation.taskId !== input.lease.taskId) {
        return Promise.resolve({ kind: "not_published" });
      }
      const publication = operation.publication;
      if (
        publication === undefined ||
        !sameSideMessage(publication.userMessage, input.userMessage) ||
        !sameSideMessage(publication.assistantMessage, input.assistantMessage)
      ) {
        throw new Error("测试 Store 命中 succeeded task，但 publication pair 不一致");
      }
      return Promise.resolve({ kind: "published", thread: current, ...publication });
    },
    publish: (input) => {
      publishCalls += 1;
      if (closed) return Promise.resolve({ kind: "not_found" });
      const prior = operations.get(input.userMessage.id);
      if (prior?.status === "succeeded" && prior.taskId === input.lease.taskId) {
        const publication = prior.publication;
        if (
          publication === undefined ||
          !sameSideMessage(publication.userMessage, input.userMessage) ||
          !sameSideMessage(publication.assistantMessage, input.assistantMessage)
        ) {
          throw new Error("测试 Store publish 重放 pair 不一致");
        }
        return Promise.resolve({ kind: "published", thread: current, ...publication });
      }
      const active = current.activeTurn;
      if (active?.taskId !== input.lease.taskId) return Promise.resolve({ kind: "fence_miss" });
      const operation = operations.get(active.clientMessageId);
      if (operation === undefined) throw new Error("测试 publish 缺少 operation");
      operation.status = "succeeded";
      operation.publication = {
        userMessage: input.userMessage,
        assistantMessage: input.assistantMessage
      };
      current = {
        ...current,
        revision: current.revision + 1,
        messages: [...current.messages, input.userMessage, input.assistantMessage],
        activeTurn: null
      };
      return Promise.resolve({
        kind: "published",
        thread: current,
        userMessage: input.userMessage,
        assistantMessage: input.assistantMessage
      });
    },
    settleAttempt: (input) => {
      settleCalls += 1;
      if (closed) return Promise.resolve({ kind: "not_found" });
      const active = current.activeTurn;
      if (active?.taskId !== input.lease.taskId) return Promise.resolve({ kind: "fence_miss" });
      const operation = operations.get(active.clientMessageId);
      if (operation === undefined) throw new Error("测试 settle 缺少 operation");
      operation.status = input.final ? "failed_final" : "failed_retryable";
      operation.failure = input.failure;
      current = { ...current, activeTurn: null };
      return Promise.resolve({ kind: "settled" });
    },
    abandonAttempt: () => Promise.resolve({ kind: "abandoned" }),
    closeThread: () => {
      const wasOpen = !closed;
      closed = true;
      current = { ...current, activeTurn: null };
      return Promise.resolve({ closedOwnedThread: wasOpen });
    }
  };
  return {
    store,
    snapshot: () => current,
    publishCalls: () => publishCalls,
    settleCalls: () => settleCalls
  };
}

interface LeaseHarness {
  readonly service: DirectorSideTurnLeaseService;
  readonly releaseCalls: () => number;
  readonly stopCalls: () => number;
}

function leaseHarness(firstStopBarrier?: Barrier): LeaseHarness {
  let releaseCalls = 0;
  let stopCalls = 0;
  let supervisorNo = 0;
  return {
    releaseCalls: () => releaseCalls,
    stopCalls: () => stopCalls,
    service: {
      renew: () => Promise.resolve(true),
      isOwner: () => Promise.resolve(true),
      release: () => {
        releaseCalls += 1;
        return Promise.resolve(true);
      },
      startRenewal: () => {
        supervisorNo += 1;
        const currentNo = supervisorNo;
        let resolveOutcome: (value: { readonly kind: "stopped" }) => void = () => undefined;
        const outcome = new Promise<{ readonly kind: "stopped" }>((resolve) => {
          resolveOutcome = resolve;
        });
        return {
          outcome,
          stop: async () => {
            stopCalls += 1;
            if (currentNo === 1) await firstStopBarrier?.wait();
            resolveOutcome({ kind: "stopped" });
          }
        };
      },
      close: () => Promise.resolve()
    }
  };
}

function assembled(request: {
  readonly conversationId?: UUIDv7;
  readonly anchorMessageId?: UUIDv7;
  readonly sideThreadId?: UUIDv7;
  readonly sideThreadRevision?: number;
  readonly sideClientMessageId?: UUIDv7;
  readonly taskId?: UUIDv7;
  readonly inputBudgetTokens: number;
}): AssembledContext {
  if (
    request.conversationId === undefined ||
    request.anchorMessageId === undefined ||
    request.sideThreadId === undefined ||
    request.sideThreadRevision === undefined ||
    request.sideClientMessageId === undefined ||
    request.taskId === undefined
  ) {
    throw new Error("测试 Context 缺少 side identity");
  }
  return {
    messages: [{ role: "user", content: "side query" }],
    baseline: { items: [] },
    extensions: { items: [] },
    metadata: {
      taskId: request.taskId,
      inputBudgetTokens: request.inputBudgetTokens,
      sourceSnapshot: {
        kind: "director_side_query",
        conversationId: request.conversationId,
        anchorMessageId: request.anchorMessageId,
        anchorSequence: 1,
        anchorSnapshotHash: "a".repeat(64),
        sideThreadId: request.sideThreadId,
        sideThreadRevision: request.sideThreadRevision,
        sideClientMessageId: request.sideClientMessageId
      },
      totalTokensUsed: 1,
      itemsIncluded: [],
      itemsDropped: [],
      itemsUnavailable: [],
      degradationLevel: 0,
      assemblyFingerprint: "a".repeat(64),
      stablePrefixHash: "b".repeat(64),
      dynamicSuffixHash: "c".repeat(64),
      cacheEligibleTokensEstimate: 0
    }
  };
}

function successfulGateway(content = "旁路回答"): DirectorLlmGatewayPort {
  return {
    planCall: () => ({
      model: "mock-side",
      inputBudgetTokens: 4_000,
      maxOutputTokens: 1_000,
      contextWindowTokens: 8_000
    }),
    async callStream(_meter, _request, observer) {
      const callId = createUuidV7();
      const usageEventId = createUuidV7();
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });
      await observer.onEvent({
        type: "usage",
        attempt: {
          callId,
          usageEventId,
          attemptNo: 1,
          attemptStatus: "succeeded",
          providerFamily: "mock",
          modelUsed: "mock-side",
          inputTokens: 1,
          outputTokens: 1,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY"
        }
      });
      return {
        content,
        finalAttempt: { callId, attemptNo: 1, retryCount: 0 },
        usageEventIds: [usageEventId]
      };
    }
  };
}

function audit(overrides: Partial<DirectorSideAuditPort> = {}): DirectorSideAuditPort {
  return {
    inputBlocked: () => Promise.resolve(),
    taskStarted: () => Promise.resolve(),
    taskCompleted: () => Promise.resolve(),
    taskFailed: () => Promise.resolve(),
    abandonIfUnfinished: () => Promise.resolve(false),
    ...overrides
  };
}

function dependencies(
  f: Readonly<Fixture>,
  store: DirectorSideThreadStore,
  leaseService: DirectorSideTurnLeaseService,
  overrides: Partial<DirectorSideServiceDeps> = {}
): DirectorSideServiceDeps {
  const safety: ContentSafetyService = {
    check: () => Promise.resolve({ ok: true, blocked_terms: [] })
  };
  return {
    anchorReader: {
      loadMain: () => Promise.resolve({ project: f.project, conversation: f.conversation }),
      loadAnchor: () =>
        Promise.resolve({
          project: f.project,
          conversation: f.conversation,
          anchor: f.anchor,
          messages: [f.anchor],
          anchorSnapshotHash: f.thread.anchorSnapshotHash
        })
    },
    store,
    leaseService,
    contextOrchestrator: { assemble: (_ctx, request) => Promise.resolve(assembled(request)) },
    gateway: successfulGateway(),
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    contentSafetyService: safety,
    toolRegistry: STATIC_TOOL_REGISTRY,
    audit: audit(),
    ...overrides
  };
}

function messageCommand(f: Readonly<Fixture>, clientMessageId = createUuidV7()) {
  return {
    projectId: f.project.id,
    sideThreadId: f.thread.id,
    clientMessageId,
    content: "当前旁路问题",
    responseMode: "sync" as const
  };
}

function safetyTerms(): readonly ContentSafetyBlockedTerm[] {
  return [
    {
      term: "blocked",
      category: "test",
      severity: "warning",
      positions: [{ start: 0, end: 7 }]
    }
  ];
}

function blockedSafetyResult(terms: readonly ContentSafetyBlockedTerm[]): ContentSafetyResult {
  return {
    ok: false,
    severity: terms.some((term) => term.severity === "critical") ? "critical" : "warning",
    blocked_terms_count: terms.length,
    blocked_terms_truncated: false,
    blocked_terms: terms
  };
}

describe("DirectorSideService 收敛边界", () => {
  it("把 claim 前 Store 断线翻译为可重试 503", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const store: DirectorSideThreadStore = {
      ...state.store,
      inspectOperation: () => Promise.reject(new DirectorSideStoreUnavailableError("Valkey inspect 断线"))
    };
    const service = createDirectorSideService(dependencies(f, store, leases.service));

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      httpStatus: 503,
      params: { dependency: "coordination" },
      idempotencyFinal: false
    });
    await service.close();
  });

  it("freeze-blocked 竞态后按重读结果返回 message ID conflict", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let inspectCalls = 0;
    const store: DirectorSideThreadStore = {
      ...state.store,
      inspectOperation: () => {
        inspectCalls += 1;
        return Promise.resolve(
          inspectCalls === 1
            ? { kind: "new" as const, thread: state.snapshot() }
            : { kind: "message_id_conflict" as const }
        );
      },
      freezeBlocked: () => Promise.resolve({ kind: "operation_exists" })
    };
    const blockedSafety: ContentSafetyService = {
      check: () =>
        Promise.resolve(
          blockedSafetyResult([
            {
              term: "blocked",
              category: "test",
              severity: "warning",
              positions: [{ start: 0, end: 7 }]
            }
          ])
        )
    };
    const service = createDirectorSideService(
      dependencies(f, store, leases.service, { contentSafetyService: blockedSafety })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
      code: "director.side_thread_message_id_conflict"
    });
    expect(inspectCalls).toBe(2);
    await service.close();
  });

  it("freeze-blocked 已提交但响应丢失时对账终态、补齐审计并返回同一 422", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const terms = safetyTerms();
    const blockedSafety: ContentSafetyService = {
      check: () => Promise.resolve(blockedSafetyResult(terms))
    };
    let freezeCalls = 0;
    const freezeBlocked = vi.fn<DirectorSideThreadStore["freezeBlocked"]>(async (input) => {
      freezeCalls += 1;
      const result = await state.store.freezeBlocked(input);
      if (freezeCalls === 1) {
        expect(result).toEqual({ kind: "frozen" });
        throw new DirectorSideStoreUnavailableError("freeze EVAL 已提交但响应丢失");
      }
      return result;
    });
    const inputBlocked = vi.fn<DirectorSideAuditPort["inputBlocked"]>(() => Promise.resolve());
    const taskStarted = vi.fn<DirectorSideAuditPort["taskStarted"]>(() => Promise.resolve());
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, freezeBlocked }, leases.service, {
        contentSafetyService: blockedSafety,
        gateway,
        audit: audit({ inputBlocked, taskStarted }),
        onBackgroundError: () => undefined
      })
    );
    const command = messageCommand(f);
    const expectedFailure = {
      code: "content_safety.blocked",
      httpStatus: 422,
      source: "chat_input",
      blockedTerms: terms
    };

    await expect(service.createMessage(f.ctx, requestContext(), command)).rejects.toMatchObject(
      expectedFailure
    );
    await expect(service.createMessage(f.ctx, requestContext(), command)).rejects.toMatchObject(
      expectedFailure
    );
    expect(freezeBlocked).toHaveBeenCalledTimes(2);
    expect(inputBlocked).toHaveBeenCalledTimes(2);
    expect(taskStarted).not.toHaveBeenCalled();
    expect(gatewayCall).not.toHaveBeenCalled();
    await service.close();
  });

  it("freeze-blocked 提交后的 shutdown 不覆盖终态，等待审计后仍返回冻结 422", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const freezeBarrier = barrier();
    const terms = safetyTerms();
    const blockedSafety: ContentSafetyService = {
      check: () => Promise.resolve(blockedSafetyResult(terms))
    };
    const freezeBlocked = vi.fn<DirectorSideThreadStore["freezeBlocked"]>(async (input) => {
      const result = await state.store.freezeBlocked(input);
      await freezeBarrier.wait();
      return result;
    });
    const inputBlocked = vi.fn<DirectorSideAuditPort["inputBlocked"]>(() => Promise.resolve());
    const taskStarted = vi.fn<DirectorSideAuditPort["taskStarted"]>(() => Promise.resolve());
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, freezeBlocked }, leases.service, {
        contentSafetyService: blockedSafety,
        gateway,
        audit: audit({ inputBlocked, taskStarted })
      })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await freezeBarrier.entered;

    const closing = service.close();
    freezeBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "content_safety.blocked",
      httpStatus: 422,
      source: "chat_input",
      blockedTerms: terms
    });
    await closing;
    expect(inputBlocked).toHaveBeenCalledTimes(1);
    expect(taskStarted).not.toHaveBeenCalled();
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("损坏或不一致的 frozen content-safety body 一律 fail closed 为 500", async () => {
    const terms = safetyTerms();
    const corruptFailures: readonly DirectorSideFailureSnapshot[] = [
      {
        errorCode: "content_safety.blocked",
        params: { source: "inspiration", severity: "warning", blocked_terms_count: 1 },
        safetySource: "inspiration"
      },
      {
        errorCode: "content_safety.blocked",
        params: { source: "inspiration", severity: "critical", blocked_terms_count: 2 },
        safetySource: "inspiration",
        blockedTerms: terms
      },
      {
        errorCode: "content_safety.blocked",
        params: { source: "inspiration", severity: "warning", blocked_terms_count: 1 },
        safetySource: "chat_input",
        blockedTerms: terms
      }
    ];

    for (const failure of corruptFailures) {
      const f = fixture();
      const state = memoryStore(f);
      const leases = leaseHarness();
      const beginAttempt = vi.fn<DirectorSideThreadStore["beginAttempt"]>((input) =>
        state.store.beginAttempt(input)
      );
      const gateway = successfulGateway();
      const gatewayCall = vi.spyOn(gateway, "callStream");
      const service = createDirectorSideService(
        dependencies(
          f,
          {
            ...state.store,
            inspectOperation: () => Promise.resolve({ kind: "failed_final", thread: f.thread, failure }),
            beginAttempt
          },
          leases.service,
          { gateway }
        )
      );

      await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
        code: "system.unknown",
        httpStatus: 500,
        params: {}
      });
      expect(beginAttempt).not.toHaveBeenCalled();
      expect(gatewayCall).not.toHaveBeenCalled();
      await service.close();
    }
  });

  it("项目推进后仍恢复同一 PUT，但拒绝新建旁路", async () => {
    const f = fixture("OUTLINE");
    const state = memoryStore(f);
    const leases = leaseHarness();
    const replayCreate = vi.fn<DirectorSideThreadStore["create"]>((input) => {
      expect(input.allowCreate).toBe(false);
      return Promise.resolve({ kind: "replayed", thread: f.thread });
    });
    const replayService = createDirectorSideService(
      dependencies(f, { ...state.store, create: replayCreate }, leases.service)
    );
    await expect(
      replayService.createThread(f.ctx, {
        projectId: f.project.id,
        sideThreadId: f.thread.id,
        anchorMessageId: f.anchor.id
      })
    ).resolves.toEqual(f.thread);

    const blockedService = createDirectorSideService(
      dependencies(
        f,
        {
          ...state.store,
          create: () => Promise.resolve({ kind: "creation_blocked" })
        },
        leases.service
      )
    );
    await expect(
      blockedService.createThread(f.ctx, {
        projectId: f.project.id,
        sideThreadId: createUuidV7(),
        anchorMessageId: f.anchor.id
      })
    ).rejects.toMatchObject({
      code: "project.invalid_transition",
      params: { from_status: "OUTLINE", to_status: "INSPIRATION" }
    });
    await replayService.close();
    await blockedService.close();
  });

  it("成功 claim 替换已 publish 但仍在 stop 尾声的本机条目", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const firstStop = barrier();
    const leases = leaseHarness(firstStop);
    const service = createDirectorSideService(dependencies(f, state.store, leases.service));
    const first = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await firstStop.entered;

    const second = await service.createMessage(f.ctx, requestContext(), messageCommand(f));
    expect(second.sideThreadRevision).toBe(2);
    expect(state.publishCalls()).toBe(2);
    firstStop.release();
    await expect(first).resolves.toMatchObject({ sideThreadRevision: 1 });
    await service.close();
  });

  it("shutdown 取消仍在 identity lookup 的消息，且不再 claim 或调用 provider", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const identityBarrier = barrier();
    const beginAttempt = vi.fn<DirectorSideThreadStore["beginAttempt"]>((input) =>
      state.store.beginAttempt(input)
    );
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const baseDeps = dependencies(f, { ...state.store, beginAttempt }, leases.service, { gateway });
    const service = createDirectorSideService({
      ...baseDeps,
      anchorReader: {
        ...baseDeps.anchorReader,
        loadMain: async () => {
          await identityBarrier.wait();
          return { project: f.project, conversation: f.conversation };
        }
      }
    });
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await identityBarrier.entered;

    const closing = service.close();
    identityBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      params: { dependency: "director_side_service" }
    });
    await closing;
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(gatewayCall).not.toHaveBeenCalled();
    expect(state.snapshot().activeTurn).toBeNull();
  });

  it("shutdown 到达 orphan terminal audit 后仍先完成 Store abandon", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const auditBarrier = barrier();
    const activeTurn = {
      clientMessageId: createUuidV7(),
      content: "孤儿旁路问题",
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      attemptNo: 1,
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      startedAt: new Date()
    } as const;
    const orphanedThread = { ...f.thread, activeTurn };
    const abandonAttempt = vi.fn<DirectorSideThreadStore["abandonAttempt"]>(() =>
      Promise.resolve({ kind: "abandoned" })
    );
    const beginAttempt = vi.fn<DirectorSideThreadStore["beginAttempt"]>((input) =>
      state.store.beginAttempt(input)
    );
    const service = createDirectorSideService(
      dependencies(
        f,
        {
          ...state.store,
          inspectOperation: () => Promise.resolve({ kind: "orphaned", thread: orphanedThread, activeTurn }),
          abandonAttempt,
          beginAttempt
        },
        leases.service,
        {
          audit: audit({ abandonIfUnfinished: () => auditBarrier.wait().then(() => true) })
        }
      )
    );
    const pending = service.createMessage(
      f.ctx,
      requestContext(),
      messageCommand(f, activeTurn.clientMessageId)
    );
    await auditBarrier.entered;

    const closing = service.close();
    auditBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      params: { dependency: "director_side_service" }
    });
    await closing;
    expect(abandonAttempt).toHaveBeenCalledTimes(1);
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  it("GET 发现失租 active turn 时先落 durable abandon audit，再清理 Store 并返回可重试线程", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const activeTurn = {
      clientMessageId: createUuidV7(),
      content: "崩溃前已 claim 的旁路问题",
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      attemptNo: 1,
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      startedAt: new Date()
    } as const;
    const orphanedThread = { ...f.thread, activeTurn };
    const recoveredThread = { ...f.thread, activeTurn: null };
    const get = vi
      .fn<DirectorSideThreadStore["get"]>()
      .mockResolvedValueOnce({ kind: "orphaned", thread: orphanedThread, activeTurn })
      .mockResolvedValueOnce({ kind: "found", thread: recoveredThread });
    const abandonIfUnfinished = vi.fn<DirectorSideAuditPort["abandonIfUnfinished"]>(() =>
      Promise.resolve(true)
    );
    const abandonAttempt = vi.fn<DirectorSideThreadStore["abandonAttempt"]>(() =>
      Promise.resolve({ kind: "abandoned" })
    );
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, get, abandonAttempt }, leases.service, {
        audit: audit({ abandonIfUnfinished })
      })
    );
    const context = requestContext();

    await expect(service.getThread(f.ctx, context, f.project.id, f.thread.id)).resolves.toEqual(
      recoveredThread
    );
    expect(abandonIfUnfinished).toHaveBeenCalledWith(
      f.ctx,
      context,
      expect.objectContaining({
        projectId: f.project.id,
        sideThreadId: f.thread.id,
        clientMessageId: activeTurn.clientMessageId,
        taskId: activeTurn.taskId
      })
    );
    expect(abandonAttempt).toHaveBeenCalledWith({
      tenantId: f.ctx.tenantId,
      ownerUserId: f.ctx.userId,
      projectId: f.project.id,
      conversationId: f.conversation.id,
      sideThreadId: f.thread.id,
      activeTurn,
      expiresAt: orphanedThread.expiresAt
    });
    expect(abandonIfUnfinished.mock.invocationCallOrder[0]).toBeLessThan(
      abandonAttempt.mock.invocationCallOrder[0] ?? 0
    );
    await service.close();
  });

  it("DELETE 发现失租 active turn 时复用 orphan 收敛，并在 durable terminal 之后才删除 state", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const activeTurn = {
      clientMessageId: createUuidV7(),
      content: "DELETE 前遗留的孤儿问题",
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      attemptNo: 1,
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      startedAt: new Date()
    } as const;
    const orphanedThread = { ...f.thread, activeTurn };
    const get = vi
      .fn<DirectorSideThreadStore["get"]>()
      .mockResolvedValueOnce({ kind: "orphaned", thread: orphanedThread, activeTurn })
      .mockResolvedValueOnce({ kind: "found", thread: { ...f.thread, activeTurn: null } });
    const abandonIfUnfinished = vi.fn<DirectorSideAuditPort["abandonIfUnfinished"]>(() =>
      Promise.resolve(true)
    );
    const abandonAttempt = vi.fn<DirectorSideThreadStore["abandonAttempt"]>(() =>
      Promise.resolve({ kind: "abandoned" })
    );
    const closeThread = vi.fn<DirectorSideThreadStore["closeThread"]>(() =>
      Promise.resolve({ closedOwnedThread: true })
    );
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, get, abandonAttempt, closeThread }, leases.service, {
        audit: audit({ abandonIfUnfinished })
      })
    );
    const context = requestContext();

    await service.closeThread(f.ctx, context, f.project.id, f.thread.id);

    expect(abandonIfUnfinished).toHaveBeenCalledWith(
      f.ctx,
      context,
      expect.objectContaining({ taskId: activeTurn.taskId })
    );
    expect(abandonIfUnfinished.mock.invocationCallOrder[0]).toBeLessThan(
      abandonAttempt.mock.invocationCallOrder[0] ?? 0
    );
    expect(abandonAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      closeThread.mock.invocationCallOrder[0] ?? 0
    );
    await service.close();
  });

  it("shutdown 与 beginAttempt 返回竞态时，收敛已赢得的 claim 且不调用 provider", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const beginBarrier = barrier();
    const beginAttempt = vi.fn<DirectorSideThreadStore["beginAttempt"]>(async (input) => {
      const begun = await state.store.beginAttempt(input);
      await beginBarrier.wait();
      return begun;
    });
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, beginAttempt }, leases.service, { gateway })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await beginBarrier.entered;
    expect(state.snapshot().activeTurn).not.toBeNull();

    const closing = service.close();
    beginBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      params: { dependency: "director_side_service" }
    });
    await closing;
    expect(gatewayCall).not.toHaveBeenCalled();
    expect(state.settleCalls()).toBe(1);
    expect(state.snapshot().activeTurn).toBeNull();
    expect(leases.releaseCalls()).toBe(1);
  });

  it("线程继续推进后重放较早的成功 operation，revision 仍来自原始消息对", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const service = createDirectorSideService(dependencies(f, state.store, leases.service));
    const firstCommand = messageCommand(f);

    const first = await service.createMessage(f.ctx, requestContext(), firstCommand);
    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).resolves.toMatchObject({
      sideThreadRevision: 2
    });
    const replayed = await service.createMessage(f.ctx, requestContext(), firstCommand);

    expect(replayed).toMatchObject({
      sideThreadRevision: 1,
      taskId: first.taskId,
      userMessage: { sequence: 1 },
      assistantMessage: { sequence: 2 }
    });
    expect(state.publishCalls()).toBe(2);
    await service.close();
  });

  it("在 terminal audit 与 Store settlement 完成前保持旁路租约", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const auditBarrier = barrier();
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => auditBarrier.wait());
    const failingGateway: DirectorLlmGatewayPort = {
      ...successfulGateway(),
      callStream: () => Promise.reject(new DirectorGatewayError("llm.provider_timeout", true, {}, [], null))
    };
    const service = createDirectorSideService(
      dependencies(f, state.store, leases.service, {
        gateway: failingGateway,
        audit: audit({ taskFailed })
      })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await auditBarrier.entered;

    expect(leases.stopCalls()).toBe(0);
    expect(leases.releaseCalls()).toBe(0);
    expect(state.snapshot().activeTurn).not.toBeNull();
    auditBarrier.release();
    await expect(pending).rejects.toMatchObject({ code: "llm.gateway_circuit_tripped" });
    expect(state.settleCalls()).toBe(1);
    expect(leases.stopCalls()).toBe(1);
    expect(leases.releaseCalls()).toBe(1);
    await service.close();
  });

  it("failure settlement 已提交但响应丢失时先对账，并原样重放 frozen safety error", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const terms = safetyTerms();
    let safetyCalls = 0;
    const outputBlockedSafety: ContentSafetyService = {
      check: () => {
        safetyCalls += 1;
        return Promise.resolve(
          safetyCalls === 1 ? { ok: true, blocked_terms: [] } : blockedSafetyResult(terms)
        );
      }
    };
    let settlementCalls = 0;
    const settleAttempt = vi.fn<DirectorSideThreadStore["settleAttempt"]>(async (input) => {
      settlementCalls += 1;
      const settled = await state.store.settleAttempt(input);
      if (settlementCalls === 1) {
        if (settled.kind !== "settled") throw new Error("测试首次 failure settlement 应已提交");
        throw new DirectorSideStoreUnavailableError("settle EVAL 已提交但响应丢失");
      }
      return settled;
    });
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => Promise.resolve());
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, settleAttempt }, leases.service, {
        contentSafetyService: outputBlockedSafety,
        gateway,
        audit: audit({ taskFailed }),
        onBackgroundError: () => undefined
      })
    );
    const command = messageCommand(f);
    const expectedFailure = {
      code: "content_safety.blocked",
      httpStatus: 422,
      params: { source: "inspiration", severity: "warning", blocked_terms_count: 1 },
      source: "inspiration",
      severity: "warning",
      blockedTerms: terms
    };

    await expect(service.createMessage(f.ctx, requestContext(), command)).rejects.toMatchObject(
      expectedFailure
    );
    await expect(service.createMessage(f.ctx, requestContext(), command)).rejects.toMatchObject(
      expectedFailure
    );
    expect(settleAttempt).toHaveBeenCalledTimes(1);
    expect(state.settleCalls()).toBe(1);
    expect(state.snapshot().activeTurn).toBeNull();
    expect(taskFailed).toHaveBeenCalledTimes(1);
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    expect(safetyCalls).toBe(2);
    await service.close();
  });

  it("重试歧义 taskCompleted，不改写 taskFailed 或重复调用 provider", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let completionCalls = 0;
    const taskCompleted = vi.fn<DirectorSideAuditPort["taskCompleted"]>(() => {
      completionCalls += 1;
      return completionCalls === 1 ? Promise.reject(new Error("事务已提交但连接断开")) : Promise.resolve();
    });
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => Promise.resolve());
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, state.store, leases.service, {
        gateway,
        audit: audit({ taskCompleted, taskFailed })
      })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).resolves.toMatchObject({
      sideThreadRevision: 1
    });
    expect(taskCompleted).toHaveBeenCalledTimes(2);
    expect(taskFailed).not.toHaveBeenCalled();
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    expect(state.publishCalls()).toBe(1);
    await service.close();
  });

  it("对账已提交但响应丢失且线程已推进的 Store 发布，以原始 pair 恢复 revision", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let publishResponses = 0;
    const reconcilePublication = vi.fn<DirectorSideThreadStore["reconcilePublication"]>((input) =>
      state.store.reconcilePublication(input)
    );
    const store: DirectorSideThreadStore = {
      ...state.store,
      reconcilePublication,
      async publish(input) {
        publishResponses += 1;
        const result = await state.store.publish(input);
        if (publishResponses === 1) {
          const nextClientMessageId = createUuidV7();
          const nextTaskId = createUuidV7();
          const nextDirectorMessageId = createUuidV7();
          const advanced = await state.store.beginAttempt({
            tenantId: f.ctx.tenantId,
            ownerUserId: f.ctx.userId,
            projectId: f.project.id,
            conversationId: f.conversation.id,
            sideThreadId: f.thread.id,
            clientMessageId: nextClientMessageId,
            requestHash: "f".repeat(64),
            content: "并发推进的后一条旁路问题",
            taskId: nextTaskId,
            directorMessageId: nextDirectorMessageId,
            ownerToken: createUuidV7(),
            expectedRevision: 1,
            now: new Date(),
            hardExpiresAt: f.thread.hardExpiresAt
          });
          if (advanced.kind !== "started") throw new Error("测试后一 turn 应 claim 成功");
          await state.store.publish({
            tenantId: f.ctx.tenantId,
            ownerUserId: f.ctx.userId,
            projectId: f.project.id,
            conversationId: f.conversation.id,
            sideThreadId: f.thread.id,
            lease: advanced.lease,
            userMessage: {
              id: nextClientMessageId,
              sequence: 3,
              role: "user",
              content: "并发推进的后一条旁路问题",
              clientMessageId: nextClientMessageId,
              taskId: nextTaskId,
              replyToMessageId: null,
              createdAt: new Date()
            },
            assistantMessage: {
              id: nextDirectorMessageId,
              sequence: 4,
              role: "director",
              content: "后一条旁路回答",
              clientMessageId: null,
              taskId: nextTaskId,
              replyToMessageId: nextClientMessageId,
              createdAt: new Date()
            },
            now: new Date()
          });
          throw new DirectorSideStoreUnavailableError("发布已提交但响应丢失");
        }
        return result;
      }
    };
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => Promise.resolve());
    const gateway = successfulGateway();
    const gatewayCall = vi.spyOn(gateway, "callStream");
    const service = createDirectorSideService(
      dependencies(f, store, leases.service, { gateway, audit: audit({ taskFailed }) })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).resolves.toMatchObject({
      sideThreadRevision: 1
    });
    expect(publishResponses).toBe(1);
    expect(reconcilePublication).toHaveBeenCalledTimes(1);
    expect(state.snapshot().revision).toBe(2);
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    expect(taskFailed).not.toHaveBeenCalled();
    expect(state.settleCalls()).toBe(0);
    await service.close();
  });

  it("publish 已提交后才收到 shutdown 时，以精确 Store 终态收敛成功而不倒写 retryable", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let signalCommitted: () => void = () => undefined;
    const committed = new Promise<void>((resolve) => {
      signalCommitted = resolve;
    });
    const reconcilePublication = vi.fn<DirectorSideThreadStore["reconcilePublication"]>((input) =>
      state.store.reconcilePublication(input)
    );
    const publish = vi.fn<DirectorSideThreadStore["publish"]>(async (input) => {
      const result = await state.store.publish(input);
      if (result.kind !== "published") throw new Error("测试 publish 应先提交成功");
      signalCommitted();
      throw new DirectorSideStoreUnavailableError("publish 已提交但响应丢失");
    });
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => Promise.resolve());
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, reconcilePublication, publish }, leases.service, {
        audit: audit({ taskFailed }),
        onBackgroundError: () => undefined
      })
    );

    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await committed;
    const closing = service.close();

    await expect(pending).resolves.toMatchObject({ sideThreadRevision: 1 });
    await closing;
    expect(publish).toHaveBeenCalledTimes(1);
    expect(reconcilePublication).toHaveBeenCalledTimes(1);
    expect(taskFailed).not.toHaveBeenCalled();
    expect(state.settleCalls()).toBe(0);
    expect(state.snapshot()).toMatchObject({ revision: 1, activeTurn: null });
  });

  it("发布重试前重新检查 close 取消与 owner，不再发起第二次 EVAL", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let signalFirstPublish: () => void = () => undefined;
    const firstPublish = new Promise<void>((resolve) => {
      signalFirstPublish = resolve;
    });
    const publish = vi.fn<DirectorSideThreadStore["publish"]>(() => {
      signalFirstPublish();
      return Promise.reject(new DirectorSideStoreUnavailableError("publish EVAL 响应未知"));
    });
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, publish }, leases.service, {
        onBackgroundError: () => undefined
      })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await firstPublish;
    await service.closeThread(f.ctx, requestContext(), f.project.id, f.thread.id);

    await expect(pending).rejects.toMatchObject({ code: "director.side_thread_not_found" });
    expect(publish).toHaveBeenCalledTimes(1);
    await service.close();
  });

  it("owner-check 在途期间发生 close 时，返回后再次检查取消状态且不发布", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const ownerCheckBarrier = barrier();
    let ownerChecks = 0;
    const leaseService: DirectorSideTurnLeaseService = {
      ...leases.service,
      isOwner: async () => {
        ownerChecks += 1;
        if (ownerChecks === 4) await ownerCheckBarrier.wait();
        return true;
      }
    };
    const publish = vi.fn<DirectorSideThreadStore["publish"]>((input) => state.store.publish(input));
    const service = createDirectorSideService(dependencies(f, { ...state.store, publish }, leaseService));
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await ownerCheckBarrier.entered;
    await service.closeThread(f.ctx, requestContext(), f.project.id, f.thread.id);
    ownerCheckBarrier.release();

    await expect(pending).rejects.toMatchObject({ code: "director.side_thread_not_found" });
    expect(publish).not.toHaveBeenCalled();
    await service.close();
  });

  it("taskCompleted 后 shutdown 取消发布时，保留完成审计并把 Store 收敛为 retryable", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const ownerCheckBarrier = barrier();
    let ownerChecks = 0;
    const leaseService: DirectorSideTurnLeaseService = {
      ...leases.service,
      isOwner: async () => {
        ownerChecks += 1;
        if (ownerChecks === 4) await ownerCheckBarrier.wait();
        return true;
      }
    };
    const publish = vi.fn<DirectorSideThreadStore["publish"]>((input) => state.store.publish(input));
    const taskCompleted = vi.fn<DirectorSideAuditPort["taskCompleted"]>(() => Promise.resolve());
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => Promise.resolve());
    const service = createDirectorSideService(
      dependencies(f, { ...state.store, publish }, leaseService, {
        audit: audit({ taskCompleted, taskFailed })
      })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await ownerCheckBarrier.entered;
    expect(taskCompleted).toHaveBeenCalledTimes(1);

    const closing = service.close();
    ownerCheckBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      params: { dependency: "director_side_service" }
    });
    await closing;
    expect(taskFailed).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(state.settleCalls()).toBe(1);
    expect(state.snapshot().activeTurn).toBeNull();
    expect(leases.releaseCalls()).toBe(1);
  });

  it("显式关闭清除正文后，受管 finalizer 重试 terminal audit 至收敛", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const providerBarrier = barrier();
    let failedCalls = 0;
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>(() => {
      failedCalls += 1;
      return failedCalls === 1 ? Promise.reject(new Error("PostgreSQL 瞬时断线")) : Promise.resolve();
    });
    const blockedGateway: DirectorLlmGatewayPort = {
      ...successfulGateway(),
      async callStream(_meter, _request, _observer, options) {
        await providerBarrier.wait(options.executionSignal);
        throw new Error("取消后不应继续 provider");
      }
    };
    const service = createDirectorSideService(
      dependencies(f, state.store, leases.service, {
        gateway: blockedGateway,
        audit: audit({ taskFailed }),
        onBackgroundError: () => undefined
      })
    );
    const pending = service.createMessage(f.ctx, requestContext(), messageCommand(f));
    await providerBarrier.entered;
    await service.closeThread(f.ctx, requestContext(), f.project.id, f.thread.id);

    await expect(pending).rejects.toMatchObject({ code: "director.side_thread_not_found" });
    expect(taskFailed).toHaveBeenCalledTimes(2);
    expect(state.snapshot().activeTurn).toBeNull();
    await service.close();
  });

  it("旁路 provider 只返回空白时按协议失败且不发布消息对", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    let capturedFailure: Parameters<DirectorSideAuditPort["taskFailed"]>[3] | undefined;
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>((_ctx, _request, _task, input) => {
      capturedFailure = input;
      return Promise.resolve();
    });
    const service = createDirectorSideService(
      dependencies(f, state.store, leases.service, {
        gateway: successfulGateway(" \n\t "),
        audit: audit({ taskFailed })
      })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.provider_protocol_error" }
    });
    expect(state.publishCalls()).toBe(0);
    expect(capturedFailure?.gatewayCompletion).toBeUndefined();
    expect(capturedFailure?.gatewayFailure).toMatchObject({
      errorKind: "llm.provider_protocol_error"
    });
    await service.close();
  });

  it("对 post-call provider protocol 失败保留 llm.error_occurred 所需 Gateway 证据", async () => {
    const f = fixture();
    const state = memoryStore(f);
    const leases = leaseHarness();
    const usageEventId = createUuidV7();
    const callId = createUuidV7();
    const protocolGateway: DirectorLlmGatewayPort = {
      ...successfulGateway(),
      async callStream(_meter, _request, observer) {
        await observer.onEvent({ type: "content", text: "observed", contentOffset: 8 });
        await observer.onEvent({
          type: "usage",
          attempt: {
            callId,
            usageEventId,
            attemptNo: 2,
            attemptStatus: "succeeded",
            providerFamily: "mock",
            modelUsed: "mock-side",
            inputTokens: 1,
            outputTokens: 1,
            cacheHitTokens: 0,
            cacheCreationTokens: 0,
            costMicrounits: 0,
            currency: "CNY"
          }
        });
        return {
          content: "different",
          finalAttempt: { callId, attemptNo: 2, retryCount: 1 },
          usageEventIds: [usageEventId]
        };
      }
    };
    let capturedFailure: Parameters<DirectorSideAuditPort["taskFailed"]>[3] | undefined;
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>((_ctx, _request, _task, input) => {
      capturedFailure = input;
      return Promise.resolve();
    });
    const service = createDirectorSideService(
      dependencies(f, state.store, leases.service, {
        gateway: protocolGateway,
        audit: audit({ taskFailed })
      })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.provider_protocol_error" }
    });
    expect(capturedFailure?.gatewayCompletion).toBeUndefined();
    expect(capturedFailure?.gatewayFailure).toMatchObject({
      errorKind: "llm.provider_protocol_error",
      usageEventIds: [usageEventId],
      callId,
      attemptNo: 2,
      retryCount: 1
    });
    await service.close();
  });

  it("Gateway 返回后租约丢失仍保留 llm.stream_completed 证据", async () => {
    const f = fixture();
    const state = memoryStore(f);
    let loseLease: () => void = () => undefined;
    let settled = false;
    const leaseService: DirectorSideTurnLeaseService = {
      renew: () => Promise.resolve(true),
      isOwner: () => Promise.resolve(true),
      release: () => Promise.resolve(false),
      startRenewal: () => {
        let resolveOutcome: (
          value: { readonly kind: "owner_lost" } | { readonly kind: "stopped" }
        ) => void = () => undefined;
        const outcome = new Promise<{ readonly kind: "owner_lost" } | { readonly kind: "stopped" }>(
          (resolve) => {
            resolveOutcome = resolve;
          }
        );
        loseLease = () => {
          if (settled) return;
          settled = true;
          resolveOutcome({ kind: "owner_lost" });
        };
        return {
          outcome,
          stop: () => {
            if (!settled) {
              settled = true;
              resolveOutcome({ kind: "stopped" });
            }
            return Promise.resolve();
          }
        };
      },
      close: () => Promise.resolve()
    };
    const delegate = successfulGateway();
    let expectedUsageIds: readonly UUIDv7[] = [];
    const losingGateway: DirectorLlmGatewayPort = {
      planCall: (input) => delegate.planCall(input),
      async callStream(...args) {
        const result = await delegate.callStream(...args);
        expectedUsageIds = result.usageEventIds;
        loseLease();
        await Promise.resolve();
        return result;
      }
    };
    let capturedFailure: Parameters<DirectorSideAuditPort["taskFailed"]>[3] | undefined;
    const taskFailed = vi.fn<DirectorSideAuditPort["taskFailed"]>((_ctx, _request, _task, input) => {
      capturedFailure = input;
      return Promise.resolve();
    });
    const service = createDirectorSideService(
      dependencies(f, state.store, leaseService, {
        gateway: losingGateway,
        audit: audit({ taskFailed })
      })
    );

    await expect(service.createMessage(f.ctx, requestContext(), messageCommand(f))).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      params: { dependency: "coordination" }
    });
    expect(capturedFailure?.gatewayCompletion).toMatchObject({ usageEventIds: expectedUsageIds });
    expect(capturedFailure?.gatewayFailure).toBeUndefined();
    expect(state.settleCalls()).toBe(0);
    await service.close();
  });
});
