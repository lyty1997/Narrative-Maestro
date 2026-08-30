/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 PostgreSQL 验证 Director 主 turn 的 exactly-once、恢复、fencing 与显式推进。
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  ContentSafetyDomainError,
  DirectorGatewayError,
  DirectorMainTurnLeaseUnavailableError,
  STATIC_TOOL_REGISTRY,
  buildSystemDb,
  buildTenantDb,
  createContextOrchestrator,
  createDbClient,
  createDirectorContextSource,
  createDirectorService,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ContentSafetyService,
  ConversationMessageRecord,
  DirectorGatewayStreamEvent,
  DirectorLeaseRenewalOutcome,
  DirectorLeaseRenewalSupervisor,
  DirectorLlmGatewayPort,
  DirectorMainTurnLeaseService,
  DirectorService,
  ProjectId,
  RequestContext,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { ContentSafetyBlockedTerm, ContentSafetyResult, UUIDv7 } from "@narrative-maestro/shared";

import { directorTurnResultToResponse } from "../../apps/api/src/lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../../apps/api/src/lib/wire/project-mapper.ts";

const MODEL = "mock-director";

function blockedSafetyResult(terms: readonly ContentSafetyBlockedTerm[]): ContentSafetyResult {
  return {
    ok: false,
    severity: terms.some((term) => term.severity === "critical") ? "critical" : "warning",
    blocked_terms_count: terms.length,
    blocked_terms_truncated: false,
    blocked_terms: terms
  };
}

interface DirectorSeed {
  readonly ctx: TenantContext;
  readonly projectId: ProjectId;
  readonly conversationId: string;
}

interface TestBarrier {
  readonly entered: Promise<void>;
  wait(): Promise<void>;
  release(): void;
}

function createBarrier(): TestBarrier {
  let signalEntered: () => void = () => undefined;
  let signalReleased: () => void = () => undefined;
  let released = false;
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    signalReleased = resolve;
  });
  return {
    entered,
    wait: () => {
      signalEntered();
      return release;
    },
    release: () => {
      if (released) return;
      released = true;
      signalReleased();
    }
  };
}

interface FakeLease extends DirectorMainTurnLeaseService {
  readonly acquireCalls: number;
  readonly releaseCalls: number;
  reportOwnerLost(): void;
}

interface FakeLeaseOptions {
  readonly acquireFailure?: Error;
  readonly beforeRelease?: () => Promise<void>;
  readonly ownerProbeBarrier?: TestBarrier;
}

function createFakeLease(options: Readonly<FakeLeaseOptions> = {}): FakeLease {
  let acquireCalls = 0;
  let releaseCalls = 0;
  let locked = false;
  let currentOwner: string | null = null;
  let reportRenewalOutcome: ((outcome: DirectorLeaseRenewalOutcome) => void) | undefined;

  return {
    get acquireCalls() {
      return acquireCalls;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    acquire: (tenantId, conversationId) => {
      acquireCalls += 1;
      if (options.acquireFailure !== undefined) return Promise.reject(options.acquireFailure);
      if (locked) return Promise.resolve({ acquired: false });
      locked = true;
      const ownerToken = createUuidV7();
      currentOwner = ownerToken;
      return Promise.resolve({
        acquired: true,
        lease: {
          tenantId,
          conversationId,
          key: `test:director:${tenantId}:${conversationId}`,
          ownerToken,
          connectionEpoch: 1
        }
      });
    },
    renew: (lease) => Promise.resolve(locked && currentOwner === lease.ownerToken),
    isOwner: async (lease) => {
      // 先冻结 probe 观察值，精确模拟 EVAL 已读到 owner、响应尚未回到调用方时 renewal 判定失权。
      const owned = locked && currentOwner === lease.ownerToken;
      await options.ownerProbeBarrier?.wait();
      return owned;
    },
    release: async (lease) => {
      releaseCalls += 1;
      if (currentOwner !== lease.ownerToken) return false;
      await options.beforeRelease?.();
      locked = false;
      currentOwner = null;
      return true;
    },
    startRenewal: () => {
      let settled = false;
      let settle: (outcome: DirectorLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorLeaseRenewalOutcome>((resolve) => {
        settle = resolve;
      });
      reportRenewalOutcome = (renewalOutcome) => {
        if (settled) return;
        settled = true;
        settle(renewalOutcome);
      };
      const supervisor: DirectorLeaseRenewalSupervisor = {
        outcome,
        stop: () => {
          reportRenewalOutcome?.({ kind: "stopped" });
          return Promise.resolve();
        }
      };
      return supervisor;
    },
    reportOwnerLost: () => {
      if (reportRenewalOutcome === undefined) {
        throw new Error("续租监督器尚未启动");
      }
      reportRenewalOutcome({ kind: "owner_lost" });
    },
    close: () => Promise.resolve()
  };
}

type GatewayOutcome = "success" | "retryable_failure" | "final_failure";

interface FakeGateway extends DirectorLlmGatewayPort {
  readonly calls: number;
}

interface FakeGatewayOptions {
  readonly outcomes?: readonly GatewayOutcome[];
  readonly barrier?: TestBarrier;
  readonly afterUsage?: (taskId: UUIDv7) => Promise<void>;
  readonly content?: string;
  readonly successfulAttemptNo?: number;
  readonly successfulRetryCount?: number;
}

function createFakeGateway(
  seed: Readonly<DirectorSeed>,
  options: Readonly<FakeGatewayOptions> = {}
): FakeGateway {
  let calls = 0;
  const content = options.content ?? "先确定他真正想夺回的是什么，再让第一重冲突逼他为此付出代价。";
  return {
    get calls() {
      return calls;
    },
    planCall: () => ({
      model: MODEL,
      inputBudgetTokens: 16_000,
      maxOutputTokens: 4_000,
      contextWindowTokens: 32_000
    }),
    async callStream(meterContext, request, observer, callOptions) {
      calls += 1;
      callOptions.executionSignal.throwIfAborted();
      await options.barrier?.wait();
      const outcome = options.outcomes?.[calls - 1] ?? options.outcomes?.at(-1) ?? "success";
      if (outcome === "retryable_failure" || outcome === "final_failure") {
        const callId = createUuidV7();
        throw new DirectorGatewayError("llm.provider_timeout", outcome === "retryable_failure", {}, [], {
          callId,
          attemptNo: 1,
          retryCount: 0
        });
      }

      const successfulAttemptNo = options.successfulAttemptNo ?? 1;
      const successfulRetryCount = options.successfulRetryCount ?? 0;
      await observer.onEvent({
        type: "progress",
        stage: "streaming",
        attemptNo: successfulAttemptNo
      });
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });
      const callId = createUuidV7();
      const usage = await withTenantTransaction(seed.ctx, (db) =>
        db.usage.appendUsageEvent({
          tenantId: meterContext.tenantId,
          userId: meterContext.userId,
          projectId: meterContext.projectId,
          chapterId: null,
          callId,
          taskId: request.taskId,
          taskKind: request.taskKind,
          provider: "mock_director",
          modelRequested: request.model ?? MODEL,
          modelUsed: request.model ?? MODEL,
          status: "succeeded",
          isByok: false,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY",
          traceId: request.traceId,
          errorCode: null,
          periodMonth: "2026-08-01"
        })
      );
      const usageEvent: DirectorGatewayStreamEvent = {
        type: "usage",
        attempt: {
          callId,
          usageEventId: usage.id,
          attemptNo: successfulAttemptNo,
          attemptStatus: "succeeded",
          providerFamily: "mock",
          modelUsed: request.model ?? MODEL,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY"
        }
      };
      await observer.onEvent(usageEvent);
      await options.afterUsage?.(request.taskId);
      return {
        content,
        finalAttempt: { callId, attemptNo: successfulAttemptNo, retryCount: successfulRetryCount },
        usageEventIds: [usage.id]
      };
    }
  };
}

let client: Awaited<ReturnType<typeof createDbClient>>;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

async function seedDirector(): Promise<DirectorSeed> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@director.test`})`;
  await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `director-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  const ctx: TenantContext = { tenantId, userId, userName: "Director Tester" };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId,
      title: `director-project-${projectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${projectId}`
    });
    await db.conversations.insertMain({ id: conversationId, tenantId, projectId });
  });
  return { ctx, projectId, conversationId };
}

interface HarnessOptions extends FakeGatewayOptions {
  readonly safety?: ContentSafetyService;
  readonly leaseAcquireFailure?: Error;
  readonly beforeLeaseRelease?: () => Promise<void>;
  readonly ownerProbeBarrier?: TestBarrier;
}

function createHarness(
  seed: Readonly<DirectorSeed>,
  options: Readonly<HarnessOptions> = {}
): {
  readonly service: DirectorService;
  readonly lease: FakeLease;
  readonly gateway: FakeGateway;
  readonly safety: ContentSafetyService;
} {
  const lease = createFakeLease({
    ...(options.leaseAcquireFailure === undefined ? {} : { acquireFailure: options.leaseAcquireFailure }),
    ...(options.beforeLeaseRelease === undefined ? {} : { beforeRelease: options.beforeLeaseRelease }),
    ...(options.ownerProbeBarrier === undefined ? {} : { ownerProbeBarrier: options.ownerProbeBarrier })
  });
  const gateway = createFakeGateway(seed, options);
  const safety: ContentSafetyService =
    options.safety ?? ({ check: () => Promise.resolve({ ok: true, blocked_terms: [] }) } as const);
  const directorSource = createDirectorContextSource({ withTenantTransaction });
  const contextOrchestrator = createContextOrchestrator({
    source: { loadWriterContext: () => Promise.reject(new Error("Director 测试不应装配 Writer")) },
    directorSource,
    toRuleConflictCurrent: () => ({})
  });
  const service = createDirectorService({
    withTenantTransaction,
    contextOrchestrator,
    gateway,
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    leaseService: lease,
    contentSafetyService: safety,
    toolRegistry: STATIC_TOOL_REGISTRY,
    toDirectorSnapshot: directorTurnResultToResponse,
    toProjectSnapshot: projectRecordToResource
  });
  return { service, lease, gateway, safety };
}

function requestContext(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function messageCommand(
  seed: Readonly<DirectorSeed>,
  clientMessageId = createUuidV7(),
  content = "我想写一个失去王位的人。"
) {
  return {
    projectId: seed.projectId,
    clientMessageId,
    content,
    responseMode: "sync" as const
  };
}

function commandContext(operation: "director.message.create" | "project.stage.advance") {
  return { operationType: operation, idempotencyKey: `${operation}:${createUuidV7()}` };
}

function readMessages(seed: Readonly<DirectorSeed>): Promise<readonly ConversationMessageRecord[]> {
  return withTenantTransaction(seed.ctx, async (db) => {
    const page = await db.conversations.listMessages(seed.projectId, seed.conversationId, { limit: 100 });
    return page.items;
  });
}

async function readTaskEventKinds(seed: Readonly<DirectorSeed>, taskId: UUIDv7): Promise<readonly string[]> {
  const events = await withTenantTransaction(seed.ctx, (db) =>
    db.eventStore.list({ streamId: `agent_task:${taskId}`, limit: 100 })
  );
  return events.map((event) => event.kind);
}

describe("DirectorService（真 PG）", () => {
  it("成功 turn 只写一对消息与一份计量；显式推进后旧成功 key 仍按首次快照重放", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed);
    const command = messageCommand(seed);
    const messageKey = commandContext("director.message.create");

    const first = await harness.service.createMessage(seed.ctx, requestContext(), command, messageKey);
    if (first.replayed) throw new Error("首次 Director turn 不应 replay");
    expect(first.result.userMessage).toMatchObject({
      id: command.clientMessageId,
      sequence: 1,
      role: "user",
      taskId: first.result.taskId
    });
    expect(first.result.assistantMessage).toMatchObject({
      sequence: 2,
      role: "director",
      taskId: first.result.taskId,
      replyToMessageId: command.clientMessageId
    });
    expect(harness.gateway.calls).toBe(1);
    expect(await readTaskEventKinds(seed, first.result.taskId)).toEqual(
      expect.arrayContaining(["agent.task_started", "llm.stream_completed", "agent.task_completed"])
    );

    const decisionId = createUuidV7();
    const advanced = await harness.service.advanceStage(
      seed.ctx,
      requestContext(),
      {
        projectId: seed.projectId,
        fromStatus: "INSPIRATION",
        toStatus: "OUTLINE",
        userDecisionId: decisionId
      },
      commandContext("project.stage.advance")
    );
    if (advanced.replayed) throw new Error("首次阶段推进不应 replay");
    expect(advanced.result.status).toBe("OUTLINE");
    const stageEvents = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: seed.projectId }, limit: 20 })
    );
    expect(stageEvents.find((event) => event.kind === "project.stage_advanced")).toMatchObject({
      kindVersion: 2,
      payload: { user_decision_id: decisionId }
    });

    const replay = await harness.service.createMessage(seed.ctx, requestContext(), command, messageKey);
    expect(replay).toMatchObject({ replayed: true, responseStatus: 200 });
    expect(harness.gateway.calls).toBe(1);
    expect(await readMessages(seed)).toHaveLength(2);
    await harness.service.close();
  });

  it("provider 悬挂时阶段推进争用同一租约；turn 收敛后显式推进且迟到重放不双写", async () => {
    const seed = await seedDirector();
    const providerBarrier = createBarrier();
    const harness = createHarness(seed, { barrier: providerBarrier });
    const turnCommand = messageCommand(seed);
    const turnContext = commandContext("director.message.create");
    const pendingTurn = harness.service.createMessage(seed.ctx, requestContext(), turnCommand, turnContext);

    try {
      await providerBarrier.entered;

      await expect(
        harness.service.createMessage(seed.ctx, requestContext(), turnCommand, turnContext)
      ).rejects.toMatchObject({ code: "request.idempotency_in_progress", httpStatus: 409 });
      expect(harness.lease.acquireCalls).toBe(1);
      expect(harness.gateway.calls).toBe(1);
      expect((await readMessages(seed)).map((message) => message.id)).toEqual([turnCommand.clientMessageId]);

      const userDecisionId = createUuidV7();
      const stageCommand = {
        projectId: seed.projectId,
        fromStatus: "INSPIRATION" as const,
        toStatus: "OUTLINE" as const,
        userDecisionId
      };
      const stageContext = commandContext("project.stage.advance");

      await expect(
        harness.service.advanceStage(seed.ctx, requestContext(), stageCommand, stageContext)
      ).rejects.toMatchObject({ code: "director.turn_in_progress" });
      expect(harness.lease.acquireCalls).toBe(2);
      expect(harness.lease.releaseCalls).toBe(0);

      const whileProviderHangs = await withTenantTransaction(seed.ctx, async (db) => ({
        project: await db.projects.findProjectById(seed.projectId),
        messages: (await db.conversations.listMessages(seed.projectId, seed.conversationId, { limit: 10 }))
          .items,
        stageEvents: await db.eventStore.list({
          entityRef: { kind: "project", id: seed.projectId },
          kind: "project.stage_advanced",
          limit: 10
        })
      }));
      expect(whileProviderHangs.project?.status).toBe("INSPIRATION");
      expect(whileProviderHangs.messages).toMatchObject([{ id: turnCommand.clientMessageId, role: "user" }]);
      expect(whileProviderHangs.stageEvents).toEqual([]);

      providerBarrier.release();
      const completedTurn = await pendingTurn;
      if (completedTurn.replayed) throw new Error("悬挂 provider 释放后的首次 turn 不应 replay");
      expect(completedTurn.result.userMessage.id).toBe(turnCommand.clientMessageId);
      expect(completedTurn.result.assistantMessage).toMatchObject({
        role: "director",
        taskId: completedTurn.result.taskId,
        replyToMessageId: turnCommand.clientMessageId
      });

      const afterTurn = await withTenantTransaction(seed.ctx, async (db) => ({
        project: await db.projects.findProjectById(seed.projectId),
        messages: (await db.conversations.listMessages(seed.projectId, seed.conversationId, { limit: 10 }))
          .items,
        stageEvents: await db.eventStore.list({
          entityRef: { kind: "project", id: seed.projectId },
          kind: "project.stage_advanced",
          limit: 10
        })
      }));
      expect(afterTurn.project?.status).toBe("INSPIRATION");
      expect(
        afterTurn.messages
          .toSorted((left, right) => left.sequence - right.sequence)
          .map((message) => message.role)
      ).toEqual(["user", "director"]);
      expect(afterTurn.stageEvents).toEqual([]);

      const advanced = await harness.service.advanceStage(
        seed.ctx,
        requestContext(),
        stageCommand,
        stageContext
      );
      if (advanced.replayed) throw new Error("turn 收敛后的首次显式推进不应 replay");
      expect(advanced.result.status).toBe("OUTLINE");

      const lateTurnReplay = await harness.service.createMessage(
        seed.ctx,
        requestContext(),
        turnCommand,
        turnContext
      );
      expect(lateTurnReplay).toMatchObject({ replayed: true, responseStatus: 200 });

      const stageReplay = await harness.service.advanceStage(
        seed.ctx,
        requestContext(),
        stageCommand,
        stageContext
      );
      expect(stageReplay).toMatchObject({
        replayed: true,
        responseStatus: 200,
        responseBody: { status: "OUTLINE" }
      });

      await expect(
        harness.service.advanceStage(
          seed.ctx,
          requestContext(),
          stageCommand,
          commandContext("project.stage.advance")
        )
      ).rejects.toMatchObject({ code: "project.invalid_transition" });

      const finalEvidence = await withTenantTransaction(seed.ctx, async (db) => ({
        project: await db.projects.findProjectById(seed.projectId),
        messages: (await db.conversations.listMessages(seed.projectId, seed.conversationId, { limit: 10 }))
          .items,
        stageEvents: await db.eventStore.list({
          entityRef: { kind: "project", id: seed.projectId },
          kind: "project.stage_advanced",
          limit: 10
        }),
        usage: await db.usage.listProjectTaskUsage(completedTurn.result.taskId, seed.projectId)
      }));
      expect(finalEvidence.project?.status).toBe("OUTLINE");
      expect(finalEvidence.messages).toHaveLength(2);
      expect(finalEvidence.stageEvents).toHaveLength(1);
      expect(finalEvidence.stageEvents[0]).toMatchObject({
        kindVersion: 2,
        actorType: "user",
        actorId: seed.ctx.userId,
        payload: {
          from_status: "INSPIRATION",
          to_status: "OUTLINE",
          user_decision_id: userDecisionId
        }
      });
      expect(finalEvidence.usage).toHaveLength(1);
      expect(finalEvidence.usage[0]).toMatchObject({
        taskId: completedTurn.result.taskId,
        taskKind: "director_inspiration",
        status: "succeeded",
        projectId: seed.projectId,
        chapterId: null
      });
      const taskEvents = await readTaskEventKinds(seed, completedTurn.result.taskId);
      expect(taskEvents.filter((kind) => kind === "agent.task_started")).toHaveLength(1);
      expect(taskEvents.filter((kind) => kind === "llm.stream_completed")).toHaveLength(1);
      expect(taskEvents.filter((kind) => kind === "agent.task_completed")).toHaveLength(1);
      expect(harness.gateway.calls).toBe(1);
    } finally {
      providerBarrier.release();
      await pendingTurn.catch(() => undefined);
      await harness.service.close();
    }
  });

  it("不同 key 争用活租约返回 turn_in_progress，且竞争消息完全不落库", async () => {
    const seed = await seedDirector();
    const barrier = createBarrier();
    const harness = createHarness(seed, { barrier });
    const firstCommand = messageCommand(seed);
    const first = harness.service.createMessage(
      seed.ctx,
      requestContext(),
      firstCommand,
      commandContext("director.message.create")
    );
    await barrier.entered;

    const competing = messageCommand(seed, createUuidV7(), "并发的第二条意图");
    const competingKey = commandContext("director.message.create");
    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), competing, competingKey)
    ).rejects.toMatchObject({ code: "director.turn_in_progress" });
    expect((await readMessages(seed)).map((message) => message.id)).toEqual([firstCommand.clientMessageId]);

    barrier.release();
    await expect(first).resolves.toMatchObject({ replayed: false });
    expect((await readMessages(seed)).map((message) => message.id)).not.toContain(competing.clientMessageId);
    expect(await readMessages(seed)).toHaveLength(2);

    const explicitRetry = await harness.service.createMessage(
      seed.ctx,
      requestContext(),
      competing,
      competingKey
    );
    expect(explicitRetry).toMatchObject({ replayed: false });
    expect(await readMessages(seed)).toHaveLength(4);
    expect(harness.gateway.calls).toBe(2);
    await harness.service.close();
  });

  it("anchor 后移使迟到 Director 回复被 PG CAS fence，失败终态重放且不产生双写", async () => {
    const seed = await seedDirector();
    const laterMessageId = createUuidV7();
    const harness = createHarness(seed, {
      afterUsage: async () => {
        const appended = await withTenantTransaction(seed.ctx, (db) =>
          db.conversations.appendUserMessage({
            projectId: seed.projectId,
            conversationId: seed.conversationId,
            clientMessageId: laterMessageId,
            content: "新 holder 已接收的后到消息",
            taskId: createUuidV7()
          })
        );
        if (appended.kind !== "appended") throw new Error(`后到消息写入失败：${appended.kind}`);
      }
    });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({ code: "director.turn_superseded" });
    const messages = await readMessages(seed);
    expect(messages.map((message) => message.role)).toEqual(["user", "user"]);
    expect(messages.map((message) => message.id)).toContain(laterMessageId);
    expect(messages.some((message) => message.role === "director")).toBe(false);
    const originalAnchor = messages.find((message) => message.id === command.clientMessageId);
    if (originalAnchor === undefined) throw new Error("原始 anchor 应保留");
    expect(await readTaskEventKinds(seed, originalAnchor.taskId)).toEqual([
      "agent.task_failed",
      "llm.stream_completed",
      "agent.task_started"
    ]);

    const replay = await harness.service.createMessage(seed.ctx, requestContext(), command, key);
    expect(replay).toMatchObject({
      replayed: true,
      responseStatus: 409,
      responseBody: { error_code: "director.turn_superseded" }
    });
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });

  it("retryable provider 失败复用同一 task/anchor，user 与 task_started 保持 exactly-once", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed, { outcomes: ["retryable_failure", "success"] });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      httpStatus: 503,
      params: { gateway_error_code: "llm.provider_timeout" },
      idempotencyFinal: false
    });
    const afterFailure = await readMessages(seed);
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0]).toMatchObject({ id: command.clientMessageId, role: "user" });

    const retry = await harness.service.createMessage(seed.ctx, requestContext(), command, key);
    if (retry.replayed) throw new Error("retryable reclaim 应执行原 task，而不是快照 replay");
    expect(retry.result.userMessage.id).toBe(command.clientMessageId);
    expect(await readMessages(seed)).toHaveLength(2);
    expect(harness.gateway.calls).toBe(2);
    const taskKinds = await readTaskEventKinds(seed, retry.result.taskId);
    expect(taskKinds.filter((kind) => kind === "agent.task_started")).toHaveLength(1);
    expect(taskKinds).toContain("llm.error_occurred");
    expect(taskKinds.filter((kind) => kind === "agent.task_completed")).toHaveLength(1);
    await harness.service.close();
  });

  it("same-key reclaim 在 63 条 usage 时为 Gateway 最坏两次 attempt 预留容量", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed, { outcomes: ["retryable_failure"] });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      idempotencyFinal: false
    });
    const anchor = (await readMessages(seed))[0];
    if (anchor === undefined) throw new Error("retryable failure 后应保留 user anchor");

    await withTenantTransaction(seed.ctx, async (db) => {
      for (let attempt = 1; attempt <= 63; attempt += 1) {
        await db.usage.appendUsageEvent({
          tenantId: seed.ctx.tenantId,
          userId: seed.ctx.userId,
          projectId: seed.projectId,
          chapterId: null,
          callId: createUuidV7(),
          taskId: anchor.taskId,
          taskKind: "director_inspiration",
          provider: "mock_director",
          modelRequested: MODEL,
          modelUsed: MODEL,
          status: "failed",
          isByok: false,
          inputTokens: 1,
          outputTokens: 0,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY",
          traceId: createUuidV7(),
          errorCode: "llm.provider_timeout",
          periodMonth: "2026-08-01"
        });
      }
    });

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      httpStatus: 503,
      idempotencyFinal: true,
      params: {}
    });
    expect(harness.gateway.calls).toBe(1);
    expect(await readTaskEventKinds(seed, anchor.taskId)).toContain("agent.task_failed");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).resolves.toMatchObject({
      replayed: true,
      responseStatus: 503,
      responseBody: {
        error_code: "llm.gateway_circuit_tripped",
        params: {}
      }
    });
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });

  it("nonretryable provider 失败向首次请求返回冻结后的公开错误，并由同 key 原样重放", async () => {
    const seed = await seedDirector();
    let failureDurableAtRelease = false;
    const harness = createHarness(seed, {
      outcomes: ["final_failure"],
      beforeLeaseRelease: async () => {
        const messages = await readMessages(seed);
        const anchor = messages.find((message) => message.role === "user");
        if (anchor === undefined) throw new Error("释放租约前应已持久化 user anchor");
        const kinds = await readTaskEventKinds(seed, anchor.taskId);
        failureDurableAtRelease = kinds.includes("agent.task_failed");
      }
    });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      httpStatus: 503,
      params: { gateway_error_code: "llm.provider_timeout" },
      idempotencyFinal: true
    });
    const replay = await harness.service.createMessage(seed.ctx, requestContext(), command, key);
    expect(replay).toMatchObject({
      replayed: true,
      responseStatus: 503,
      responseBody: {
        error_code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.provider_timeout" }
      }
    });
    expect(harness.gateway.calls).toBe(1);
    expect(failureDurableAtRelease).toBe(true);
    expect(harness.lease.releaseCalls).toBe(1);
    await harness.service.close();
  });

  it("协调租约不可用向首次请求返回抽象 coordination 依赖错误", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed, {
      leaseAcquireFailure: new DirectorMainTurnLeaseUnavailableError("valkey socket reset")
    });

    await expect(
      harness.service.createMessage(
        seed.ctx,
        requestContext(),
        messageCommand(seed),
        commandContext("director.message.create")
      )
    ).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      httpStatus: 503,
      params: { dependency: "coordination" },
      idempotencyFinal: false
    });
    expect(await readMessages(seed)).toEqual([]);
    expect(harness.gateway.calls).toBe(0);
    await harness.service.close();
  });

  it("owner probe 等待期间 renewal 失权时，旧 probe 的 true 不能放行任何业务写", async () => {
    const seed = await seedDirector();
    const ownerProbeBarrier = createBarrier();
    const harness = createHarness(seed, { ownerProbeBarrier });
    const pending = harness.service.createMessage(
      seed.ctx,
      requestContext(),
      messageCommand(seed),
      commandContext("director.message.create")
    );
    await ownerProbeBarrier.entered;

    harness.lease.reportOwnerLost();
    ownerProbeBarrier.release();

    await expect(pending).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      httpStatus: 503,
      params: { dependency: "coordination" },
      idempotencyFinal: false
    });
    expect(await readMessages(seed)).toEqual([]);
    expect(harness.gateway.calls).toBe(0);
    await harness.service.close();
  });

  it("provider 成功后输出安全拒绝仍先记录 stream completion，再以 task failure 收敛", async () => {
    const seed = await seedDirector();
    const blockedTerms = [
      {
        term: "禁词",
        category: "test_policy",
        severity: "critical" as const,
        positions: [{ start: 0, end: 2 }]
      }
    ];
    const check = vi
      .fn<ContentSafetyService["check"]>()
      .mockResolvedValueOnce({ ok: true, blocked_terms: [] })
      .mockResolvedValueOnce(blockedSafetyResult(blockedTerms));
    const harness = createHarness(seed, { safety: { check } });
    const command = messageCommand(seed);

    await expect(
      harness.service.createMessage(
        seed.ctx,
        requestContext(),
        command,
        commandContext("director.message.create")
      )
    ).rejects.toBeInstanceOf(ContentSafetyDomainError);
    const messages = await readMessages(seed);
    expect(messages).toHaveLength(1);
    const anchor = messages[0];
    if (anchor === undefined) throw new Error("安全拒绝后 user anchor 应保留");
    expect(await readTaskEventKinds(seed, anchor.taskId)).toEqual([
      "agent.task_failed",
      "llm.stream_completed",
      "agent.task_started"
    ]);
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });

  it("provider 只返回空白时按协议失败冻结，不持久化空白 Director 回复", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed, { content: " \n\t " });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.provider_protocol_error" },
      idempotencyFinal: true
    });
    const messages = await readMessages(seed);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user", id: command.clientMessageId });
    if (messages[0] === undefined) throw new Error("空白输出失败后 user anchor 应保留");
    expect(await readTaskEventKinds(seed, messages[0].taskId)).toEqual([
      "agent.task_failed",
      "llm.error_occurred",
      "agent.task_started"
    ]);

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).resolves.toMatchObject({ replayed: true, responseStatus: 503 });
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });

  it("provider 输出含 NUL 时在 PG 边界前 final 拒绝，保留一次计量且同 key 不再调用 provider", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed, {
      content: "不可写入 PostgreSQL\u0000的输出",
      successfulAttemptNo: 2,
      successfulRetryCount: 1
    });
    const command = messageCommand(seed);
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.provider_protocol_error" },
      idempotencyFinal: true
    });
    const messages = await readMessages(seed);
    expect(messages).toHaveLength(1);
    const anchor = messages[0];
    if (anchor === undefined) throw new Error("provider 边界拒绝后 user anchor 应保留");
    expect(await readTaskEventKinds(seed, anchor.taskId)).toEqual([
      "agent.task_failed",
      "llm.error_occurred",
      "agent.task_started"
    ]);
    const taskEvents = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ streamId: `agent_task:${anchor.taskId}`, limit: 20 })
    );
    const llmError = taskEvents.find((event) => event.kind === "llm.error_occurred");
    expect(llmError?.payload).toMatchObject({
      attempt_no: 2,
      retry_count: 1
    });
    expect(llmError?.payload).toHaveProperty("call_id");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).resolves.toMatchObject({
      replayed: true,
      responseStatus: 503,
      responseBody: {
        error_code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.provider_protocol_error" }
      }
    });
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });

  it("L1 input 命中在租约与消息前冻结 failed-final；同 key 重放不重复扫描", async () => {
    const seed = await seedDirector();
    const check = vi.fn<ContentSafetyService["check"]>(() =>
      Promise.resolve(
        blockedSafetyResult([
          {
            term: "禁词",
            category: "test_policy",
            severity: "critical",
            positions: [{ start: 0, end: 2 }]
          }
        ])
      )
    );
    const harness = createHarness(seed, { safety: { check } });
    const command = messageCommand(seed, createUuidV7(), "包含禁词的请求");
    const key = commandContext("director.message.create");

    await expect(
      harness.service.createMessage(seed.ctx, requestContext(), command, key)
    ).rejects.toBeInstanceOf(ContentSafetyDomainError);
    expect(await readMessages(seed)).toEqual([]);
    expect(harness.lease.acquireCalls).toBe(0);
    expect(harness.gateway.calls).toBe(0);

    const replay = await harness.service.createMessage(seed.ctx, requestContext(), command, key);
    expect(replay).toMatchObject({
      replayed: true,
      responseStatus: 422,
      responseBody: { error_code: "content_safety.blocked" }
    });
    expect(check).toHaveBeenCalledTimes(1);
    await harness.service.close();
  });

  it("已占用 client_message_id 的不同 envelope 返回公开冲突，不覆盖原消息或降级为 500", async () => {
    const seed = await seedDirector();
    const harness = createHarness(seed);
    const clientMessageId = createUuidV7();
    const first = messageCommand(seed, clientMessageId, "原始意图");
    await harness.service.createMessage(
      seed.ctx,
      requestContext(),
      first,
      commandContext("director.message.create")
    );

    await expect(
      harness.service.createMessage(
        seed.ctx,
        requestContext(),
        messageCommand(seed, clientMessageId, "试图复用 ID 的另一条意图"),
        commandContext("director.message.create")
      )
    ).rejects.toMatchObject({
      code: "director.message_id_conflict",
      params: { client_message_id: clientMessageId }
    });
    expect(await readMessages(seed)).toHaveLength(2);
    expect(harness.gateway.calls).toBe(1);
    await harness.service.close();
  });
});
