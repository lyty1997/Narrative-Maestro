/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 PostgreSQL + Valkey 验证 Director 主/旁路并发、固定锚点、写隔离与关闭审计收敛。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DirectorGatewayError,
  STATIC_TOOL_REGISTRY,
  buildSystemDb,
  buildTenantDb,
  createContextOrchestrator,
  createDbClient,
  createDirectorContextSource,
  createDirectorService,
  createDirectorSideAnchorReader,
  createDirectorSideAuditPort,
  createDirectorSideContextSource,
  createDirectorSideService,
  createDirectorSideThreadStore,
  createDirectorSideTurnLeaseService,
  createPgTransactions,
  createValkeyClient,
  loadDbPoolConfigFromEnv,
  loadValkeyConfigFromEnv,
  sha256Hex,
  type ContentSafetyService,
  type ConversationMessageRecord,
  type DirectorGatewayStreamEvent,
  type DirectorLeaseRenewalOutcome,
  type DirectorLeaseRenewalSupervisor,
  type DirectorLlmGatewayPort,
  type DirectorMainTurnLeaseService,
  type DirectorSideTaskIdentity,
  type DirectorService,
  type DirectorSideService,
  type ProjectId,
  type RequestContext,
  type TenantContext,
  type ValkeyClient,
  type ValkeyClientLogger,
  type WithSystemTransaction,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import {
  createUuidV7,
  type ContentSafetyBlockedTerm,
  type ContentSafetyResult,
  type LlmMessage,
  type UUIDv7
} from "@narrative-maestro/shared";

import { directorTurnResultToResponse } from "../../apps/api/src/lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../../apps/api/src/lib/wire/project-mapper.ts";

function blockedSafetyResult(terms: readonly ContentSafetyBlockedTerm[]): ContentSafetyResult {
  return {
    ok: false,
    severity: terms.some((term) => term.severity === "critical") ? "critical" : "warning",
    blocked_terms_count: terms.length,
    blocked_terms_truncated: false,
    blocked_terms: terms
  };
}

interface Seed {
  readonly ctx: TenantContext;
  readonly projectId: ProjectId;
  readonly conversationId: UUIDv7;
}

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
      if (signal.aborted) {
        const reason: unknown = signal.reason;
        throw reason instanceof Error ? reason : new Error("side barrier 已取消");
      }
      await Promise.race([
        released,
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const reason: unknown = signal.reason;
              reject(reason instanceof Error ? reason : new Error("side barrier 已取消"));
            },
            { once: true }
          );
        })
      ]);
    },
    release
  };
}

const allowSafety: ContentSafetyService = {
  check: () => Promise.resolve({ ok: true, blocked_terms: [] })
};
const silentValkeyLogger: ValkeyClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

let dbClient: Awaited<ReturnType<typeof createDbClient>>;
let valkeyClient: ValkeyClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  dbClient = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client: dbClient, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
  valkeyClient = await createValkeyClient(loadValkeyConfigFromEnv(process.env), {
    logger: silentValkeyLogger
  });
});

afterAll(async () => {
  await valkeyClient.close();
  await dbClient.close();
});

async function seedProject(): Promise<Seed> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  await dbClient.system`insert into users (id, email) values (${userId}, ${`${userId}@side.test`})`;
  await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `side-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  const ctx: TenantContext = { tenantId, userId, userName: "Side Tester" };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId,
      title: `side-project-${projectId}`,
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

function requestContext(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function fakeMainLease(): DirectorMainTurnLeaseService {
  let owner: UUIDv7 | null = null;
  return {
    acquire: (tenantId, conversationId) => {
      if (owner !== null) return Promise.resolve({ acquired: false });
      owner = createUuidV7();
      return Promise.resolve({
        acquired: true,
        lease: {
          tenantId,
          conversationId,
          key: `test:main:${tenantId}:${conversationId}`,
          ownerToken: owner,
          connectionEpoch: 0
        }
      });
    },
    renew: (lease) => Promise.resolve(owner === lease.ownerToken),
    isOwner: (lease) => Promise.resolve(owner === lease.ownerToken),
    release: (lease) => {
      if (owner !== lease.ownerToken) return Promise.resolve(false);
      owner = null;
      return Promise.resolve(true);
    },
    startRenewal: () => {
      let settle: (outcome: DirectorLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorLeaseRenewalOutcome>((resolve) => {
        settle = resolve;
      });
      const supervisor: DirectorLeaseRenewalSupervisor = {
        outcome,
        stop: () => {
          settle({ kind: "stopped" });
          return Promise.resolve();
        }
      };
      return supervisor;
    },
    close: () => Promise.resolve()
  };
}

async function appendUsage(
  seed: Readonly<Seed>,
  meterContext: {
    readonly tenantId: string;
    readonly userId: string;
    readonly projectId: string;
  },
  request: {
    readonly taskId: UUIDv7;
    readonly taskKind: "director_inspiration" | "director_side_query" | "director_planning";
    readonly model?: string;
    readonly traceId: UUIDv7;
  }
) {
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
      modelRequested: request.model ?? "mock-director",
      modelUsed: request.model ?? "mock-director",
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
  return { callId, usage };
}

interface GatewayOptions {
  readonly waitBefore?: Barrier;
  readonly waitAfterUsage?: Barrier;
  readonly content?: string;
  readonly captured?: LlmMessage[][];
}

function gateway(seed: Readonly<Seed>, options: Readonly<GatewayOptions> = {}): DirectorLlmGatewayPort {
  return {
    planCall: () => ({
      model: "mock-director",
      inputBudgetTokens: 16_000,
      maxOutputTokens: 4_000,
      contextWindowTokens: 32_000
    }),
    async callStream(meterContext, request, observer, callOptions) {
      await options.waitBefore?.wait(callOptions.executionSignal);
      callOptions.executionSignal.throwIfAborted();
      options.captured?.push(request.messages.map((message) => ({ ...message })));
      const content =
        options.content ??
        '{"tool":"workflow.transition","arguments":{"to_status":"OUTLINE"}} 只是文本，不会执行。';
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });
      const { callId, usage } = await appendUsage(seed, meterContext, request);
      const usageEvent: DirectorGatewayStreamEvent = {
        type: "usage",
        attempt: {
          callId,
          usageEventId: usage.id,
          attemptNo: 1,
          attemptStatus: "succeeded",
          providerFamily: "mock",
          modelUsed: request.model ?? "mock-director",
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY"
        }
      };
      await observer.onEvent(usageEvent);
      try {
        await options.waitAfterUsage?.wait(callOptions.executionSignal);
      } catch (cause) {
        throw new DirectorGatewayError(
          "llm.provider_timeout",
          true,
          {},
          [usage.id],
          {
            callId,
            attemptNo: 1,
            retryCount: 0
          },
          cause
        );
      }
      return {
        content,
        finalAttempt: { callId, attemptNo: 1, retryCount: 0 },
        usageEventIds: [usage.id]
      };
    }
  };
}

interface Harness {
  readonly main: DirectorService;
  readonly side: DirectorSideService;
  readonly sideLease: ReturnType<typeof createDirectorSideTurnLeaseService>;
}

interface HarnessOptions {
  readonly contentSafetyService?: ContentSafetyService;
}

function harness(
  seed: Readonly<Seed>,
  mainGateway: DirectorLlmGatewayPort,
  sideGateway: DirectorLlmGatewayPort,
  options: Readonly<HarnessOptions> = {}
): Harness {
  const anchorReader = createDirectorSideAnchorReader({ withTenantTransaction });
  const store = createDirectorSideThreadStore({ client: valkeyClient });
  const sideLease = createDirectorSideTurnLeaseService({ client: valkeyClient });
  const directorSource = createDirectorContextSource({ withTenantTransaction });
  const sideSource = createDirectorSideContextSource({ anchorReader, store });
  const context = createContextOrchestrator({
    source: { loadWriterContext: () => Promise.reject(new Error("unused")) },
    directorSource,
    directorSideSource: sideSource,
    toRuleConflictCurrent: () => ({})
  });
  const main = createDirectorService({
    withTenantTransaction,
    contextOrchestrator: context,
    gateway: mainGateway,
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    leaseService: fakeMainLease(),
    contentSafetyService: allowSafety,
    toolRegistry: STATIC_TOOL_REGISTRY,
    toDirectorSnapshot: directorTurnResultToResponse,
    toProjectSnapshot: projectRecordToResource
  });
  const side = createDirectorSideService({
    anchorReader,
    store,
    leaseService: sideLease,
    contextOrchestrator: context,
    gateway: sideGateway,
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    contentSafetyService: options.contentSafetyService ?? allowSafety,
    toolRegistry: STATIC_TOOL_REGISTRY,
    audit: createDirectorSideAuditPort({ withTenantTransaction })
  });
  return { main, side, sideLease };
}

async function mainMessages(seed: Readonly<Seed>): Promise<readonly ConversationMessageRecord[]> {
  return withTenantTransaction(seed.ctx, async (db) => {
    const page = await db.conversations.listMessages(seed.projectId, seed.conversationId, {
      limit: 100
    });
    return page.items.toReversed();
  });
}

async function taskEvents(seed: Readonly<Seed>, taskId: UUIDv7) {
  return withTenantTransaction(seed.ctx, (db) =>
    db.eventStore.list({ streamId: `agent_task:${taskId}`, limit: 100 })
  );
}

describe("DirectorSideService（真 PG + Valkey）", () => {
  it("task terminal 并发重试与孤儿恢复在同 stream 内 exactly-once", async () => {
    const seed = await seedProject();
    const auditPort = createDirectorSideAuditPort({ withTenantTransaction });
    const completedTask: DirectorSideTaskIdentity = {
      projectId: seed.projectId,
      sideThreadId: createUuidV7(),
      anchorMessageId: createUuidV7(),
      anchorSequence: 1,
      clientMessageId: createUuidV7(),
      taskId: createUuidV7(),
      attemptNo: 1,
      startedAt: new Date()
    };
    const completedRequest = requestContext();
    await auditPort.taskStarted(seed.ctx, completedRequest, completedTask);
    const { callId, usage } = await appendUsage(
      seed,
      {
        tenantId: seed.ctx.tenantId,
        userId: seed.ctx.userId,
        projectId: seed.projectId
      },
      {
        taskId: completedTask.taskId,
        taskKind: "director_side_query",
        traceId: completedRequest.traceId
      }
    );
    const completion = {
      finalCallId: callId,
      usageEventIds: [usage.id],
      totalChunks: 1
    } as const;

    await Promise.all([
      auditPort.taskCompleted(seed.ctx, completedRequest, completedTask, completion, 1),
      auditPort.taskCompleted(seed.ctx, completedRequest, completedTask, completion, 1)
    ]);
    const completedKinds = (await taskEvents(seed, completedTask.taskId)).map((event) => event.kind);
    expect(completedKinds.filter((kind) => kind === "llm.stream_completed")).toHaveLength(1);
    expect(completedKinds.filter((kind) => kind === "agent.task_completed")).toHaveLength(1);
    expect(completedKinds).not.toContain("agent.task_failed");

    const orphanTask: DirectorSideTaskIdentity = {
      ...completedTask,
      clientMessageId: createUuidV7(),
      taskId: createUuidV7()
    };
    const orphanRequest = requestContext();
    await auditPort.taskStarted(seed.ctx, orphanRequest, orphanTask);
    const abandoned = await Promise.all([
      auditPort.abandonIfUnfinished(seed.ctx, orphanRequest, orphanTask),
      auditPort.abandonIfUnfinished(seed.ctx, orphanRequest, orphanTask)
    ]);
    expect(abandoned.toSorted()).toEqual([false, true]);
    const orphanKinds = (await taskEvents(seed, orphanTask.taskId)).map((event) => event.kind);
    expect(orphanKinds.filter((kind) => kind === "agent.task_abandoned")).toHaveLength(1);
  });

  it("主 turn 未完成时旁路独立完成，主线不取消/插队，anchor 后追加不改变冻结参考", async () => {
    const seed = await seedProject();
    const mainBarrier = barrier();
    const captured: LlmMessage[][] = [];
    const h = harness(
      seed,
      gateway(seed, { waitBefore: mainBarrier, content: "主线完成回复" }),
      gateway(seed, { captured })
    );
    const mainClientMessageId = createUuidV7();
    let mainSettled = false;
    const pendingMain = h.main
      .createMessage(
        seed.ctx,
        requestContext(),
        {
          projectId: seed.projectId,
          clientMessageId: mainClientMessageId,
          content: "第一阶段目标是潜入王都。",
          responseMode: "sync"
        },
        {
          operationType: "director.message.create",
          idempotencyKey: `director.message.create:${createUuidV7()}`
        }
      )
      .finally(() => {
        mainSettled = true;
      });
    await mainBarrier.entered;
    expect(await mainMessages(seed)).toMatchObject([{ id: mainClientMessageId, sequence: 1, role: "user" }]);

    const sideThreadId = createUuidV7();
    const created = await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: mainClientMessageId
    });
    expect(created.anchorSequence).toBe(1);
    const first = await h.side.createMessage(seed.ctx, requestContext(), {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "第一阶段目标具体是什么意思？",
      responseMode: "sync"
    });
    expect(first.sideThreadRevision).toBe(1);
    const replay = await h.side.createMessage(seed.ctx, requestContext(), {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: first.userMessage.id,
      content: first.userMessage.content,
      responseMode: "sync"
    });
    expect(replay).toEqual(first);
    await expect(
      h.side.createMessage(seed.ctx, requestContext(), {
        projectId: seed.projectId,
        sideThreadId,
        clientMessageId: first.userMessage.id,
        content: "复用同一 ID 的不同问题",
        responseMode: "sync"
      })
    ).rejects.toMatchObject({ code: "director.side_thread_message_id_conflict" });
    expect(captured).toHaveLength(1);
    expect(mainSettled).toBe(false);
    expect(await mainMessages(seed)).toHaveLength(1);

    mainBarrier.release();
    await pendingMain;
    expect(await mainMessages(seed)).toMatchObject([
      { id: mainClientMessageId, sequence: 1, role: "user" },
      { sequence: 2, role: "director", replyToMessageId: mainClientMessageId }
    ]);
    expect(
      await withTenantTransaction(seed.ctx, (db) => db.projects.findProjectById(seed.projectId))
    ).toMatchObject({ status: "INSPIRATION" });
    const advanced = await h.main.advanceStage(
      seed.ctx,
      requestContext(),
      {
        projectId: seed.projectId,
        fromStatus: "INSPIRATION",
        toStatus: "OUTLINE",
        userDecisionId: createUuidV7()
      },
      {
        operationType: "project.stage.advance",
        idempotencyKey: `project.stage.advance:${createUuidV7()}`
      }
    );
    if (advanced.replayed) throw new Error("首次阶段推进不应 replay");
    expect(advanced.result.status).toBe("OUTLINE");
    const second = await h.side.createMessage(seed.ctx, requestContext(), {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "再解释一次边界。",
      responseMode: "sync"
    });
    expect(second.sideThreadRevision).toBe(2);
    expect(captured).toHaveLength(2);
    expect(captured[0]?.[1]).toEqual(captured[1]?.[1]);
    expect(captured[1]?.[1]?.content).not.toContain("主线完成回复");

    const durableMessages = await mainMessages(seed);
    expect(durableMessages).toHaveLength(2);
    expect(durableMessages.map((message) => message.id)).not.toContain(first.userMessage.id);
    const project = await withTenantTransaction(seed.ctx, (db) =>
      db.projects.findProjectById(seed.projectId)
    );
    expect(project?.status).toBe("OUTLINE");
    const events = await taskEvents(seed, first.taskId);
    expect(events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["agent.task_started", "llm.stream_completed", "agent.task_completed"])
    );
    expect(JSON.stringify(events.map((event) => event.payload))).not.toContain("第一阶段目标具体是什么意思");
    expect(JSON.stringify(events.map((event) => event.payload))).not.toContain("workflow.transition");

    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("第二旁路、side-of-side 与旁路内并发均稳定失败且不产生半成品", async () => {
    const seed = await seedProject();
    const anchorTask = createUuidV7();
    const anchorId = createUuidV7();
    const appended = await withTenantTransaction(seed.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: seed.projectId,
        conversationId: seed.conversationId,
        clientMessageId: anchorId,
        content: "锚点",
        taskId: anchorTask
      })
    );
    expect(appended.kind).toBe("appended");
    const sideBarrier = barrier();
    const h = harness(seed, gateway(seed), gateway(seed, { waitBefore: sideBarrier }));
    const sideThreadId = createUuidV7();
    await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: anchorId
    });
    await expect(
      h.side.createThread(seed.ctx, {
        projectId: seed.projectId,
        sideThreadId: createUuidV7(),
        anchorMessageId: anchorId
      })
    ).rejects.toMatchObject({ code: "director.side_thread_already_open" });

    const first = h.side.createMessage(seed.ctx, requestContext(), {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "在途问题",
      responseMode: "sync"
    });
    await sideBarrier.entered;
    await expect(
      h.side.createMessage(seed.ctx, requestContext(), {
        projectId: seed.projectId,
        sideThreadId,
        clientMessageId: createUuidV7(),
        content: "并发问题",
        responseMode: "sync"
      })
    ).rejects.toMatchObject({ code: "director.side_thread_turn_in_progress" });
    const active = await h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    expect(active.revision).toBe(0);
    expect(active.messages).toEqual([]);
    expect(active.activeTurn?.content).toBe("在途问题");
    sideBarrier.release();
    const completed = await first;
    expect(completed.sideThreadRevision).toBe(1);

    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await expect(
      h.side.createThread(seed.ctx, {
        projectId: seed.projectId,
        sideThreadId: createUuidV7(),
        anchorMessageId: completed.userMessage.id
      })
    ).rejects.toMatchObject({ code: "director.side_thread_anchor_not_found" });
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("未提交、跨 project/tenant 及别项目 Director reply 锚点统一按不存在拒绝", async () => {
    const seed = await seedProject();
    const h = harness(seed, gateway(seed), gateway(seed));
    await expect(
      h.side.createThread(seed.ctx, {
        projectId: seed.projectId,
        sideThreadId: createUuidV7(),
        anchorMessageId: createUuidV7()
      })
    ).rejects.toMatchObject({ code: "director.side_thread_anchor_not_found", params: {} });

    const otherProjectId = createUuidV7();
    const otherConversationId = createUuidV7();
    const otherUserMessageId = createUuidV7();
    const otherDirectorMessageId = createUuidV7();
    const otherTaskId = createUuidV7();
    await withTenantTransaction(seed.ctx, async (db) => {
      await db.projects.insertProject({
        id: otherProjectId,
        tenantId: seed.ctx.tenantId,
        title: `other-project-${otherProjectId}`,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false,
        monthlyCostLimitMicrounits: 30_000_000,
        gitRepoPath: `repos/${otherProjectId}`
      });
      await db.conversations.insertMain({
        id: otherConversationId,
        tenantId: seed.ctx.tenantId,
        projectId: otherProjectId
      });
      const user = await db.conversations.appendUserMessage({
        projectId: otherProjectId,
        conversationId: otherConversationId,
        clientMessageId: otherUserMessageId,
        content: "别项目用户消息",
        taskId: otherTaskId
      });
      if (user.kind !== "appended") throw new Error(`别项目 user 写入失败：${user.kind}`);
      const director = await db.conversations.appendDirectorMessageIfCurrent({
        projectId: otherProjectId,
        conversationId: otherConversationId,
        directorMessageId: otherDirectorMessageId,
        content: "别项目 Director 回复",
        taskId: otherTaskId,
        anchorMessageId: otherUserMessageId,
        anchorSequence: user.message.sequence
      });
      if (director.kind !== "appended") {
        throw new Error(`别项目 Director 写入失败：${director.kind}`);
      }
    });
    await expect(
      h.side.createThread(seed.ctx, {
        projectId: seed.projectId,
        sideThreadId: createUuidV7(),
        anchorMessageId: otherDirectorMessageId
      })
    ).rejects.toMatchObject({ code: "director.side_thread_anchor_not_found", params: {} });

    const otherTenant = await seedProject();
    const crossTenantAnchor = createUuidV7();
    await withTenantTransaction(otherTenant.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: otherTenant.projectId,
        conversationId: otherTenant.conversationId,
        clientMessageId: crossTenantAnchor,
        content: "跨租户锚点",
        taskId: createUuidV7()
      })
    );
    await expect(
      h.side.createThread(seed.ctx, {
        projectId: seed.projectId,
        sideThreadId: createUuidV7(),
        anchorMessageId: crossTenantAnchor
      })
    ).rejects.toMatchObject({ code: "director.side_thread_anchor_not_found", params: {} });
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("输入安全拒绝在 Valkey 冻结并精确重放，不启动 task/provider 或留下半成品", async () => {
    const seed = await seedProject();
    const anchorId = createUuidV7();
    await withTenantTransaction(seed.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: seed.projectId,
        conversationId: seed.conversationId,
        clientMessageId: anchorId,
        content: "安全锚点",
        taskId: createUuidV7()
      })
    );
    let safetyCalls = 0;
    const blockedSafety: ContentSafetyService = {
      check: (_text, source) => {
        safetyCalls += 1;
        return Promise.resolve(
          source === "chat_input"
            ? blockedSafetyResult([
                {
                  term: "禁用词",
                  category: "test",
                  severity: "warning" as const,
                  positions: [{ start: 0, end: 3 }]
                }
              ])
            : { ok: true as const, blocked_terms: [] }
        );
      }
    };
    const delegate = gateway(seed);
    let gatewayCalls = 0;
    const countedGateway: DirectorLlmGatewayPort = {
      planCall: (input) => delegate.planCall(input),
      callStream: (...args) => {
        gatewayCalls += 1;
        return delegate.callStream(...args);
      }
    };
    const h = harness(seed, gateway(seed), countedGateway, {
      contentSafetyService: blockedSafety
    });
    const sideThreadId = createUuidV7();
    await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: anchorId
    });
    const command = {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "含禁用词的问题",
      responseMode: "sync" as const
    };
    await expect(h.side.createMessage(seed.ctx, requestContext(), command)).rejects.toMatchObject({
      code: "content_safety.blocked",
      source: "chat_input"
    });
    await expect(h.side.createMessage(seed.ctx, requestContext(), command)).rejects.toMatchObject({
      code: "content_safety.blocked",
      source: "chat_input"
    });
    await expect(
      h.side.createMessage(seed.ctx, requestContext(), {
        ...command,
        content: "同 ID 的另一问题"
      })
    ).rejects.toMatchObject({ code: "director.side_thread_message_id_conflict" });
    expect(safetyCalls).toBe(1);
    expect(gatewayCalls).toBe(0);
    expect(await h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId)).toMatchObject({
      revision: 0,
      messages: [],
      activeTurn: null
    });
    const started = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ kind: "agent.task_started", actorId: seed.ctx.userId, limit: 10 })
    );
    expect(started).toEqual([]);
    const safetyStreamId = `director_side_blocked:${sideThreadId}:${command.clientMessageId}`;
    const safetyEvents = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ streamId: safetyStreamId, limit: 10 })
    );
    expect(safetyEvents).toHaveLength(1);
    expect(safetyEvents[0]).toMatchObject({
      kind: "content_safety.blocked",
      actorType: "user",
      actorId: seed.ctx.userId,
      entityRef: { kind: "conversation", id: seed.conversationId },
      payload: {
        source: "chat_input",
        severity: "warning",
        blocked_terms_count: 1,
        blocked_terms_truncated: false,
        blocked_terms_summary: [
          {
            term_hash: sha256Hex("禁用词"),
            category: "test",
            severity: "warning",
            retained_occurrence_count: 1
          }
        ]
      }
    });
    expect(JSON.stringify(safetyEvents)).not.toContain("禁用词");
    expect(JSON.stringify(safetyEvents)).not.toContain("positions");
    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await expect(
      withTenantTransaction(seed.ctx, (db) => db.eventStore.list({ streamId: safetyStreamId, limit: 10 }))
    ).resolves.toHaveLength(1);
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("retryable attempt 使用新 task 独立审计，L1 不重跑且最终只发布一组 pair", async () => {
    const seed = await seedProject();
    const anchorId = createUuidV7();
    await withTenantTransaction(seed.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: seed.projectId,
        conversationId: seed.conversationId,
        clientMessageId: anchorId,
        content: "重试锚点",
        taskId: createUuidV7()
      })
    );
    const safetySources: string[] = [];
    const countedSafety: ContentSafetyService = {
      check: (_text, source) => {
        safetySources.push(source);
        return Promise.resolve({ ok: true, blocked_terms: [] });
      }
    };
    const delegate = gateway(seed, { content: "重试后的唯一回答" });
    const attemptedTaskIds: UUIDv7[] = [];
    const flakyGateway: DirectorLlmGatewayPort = {
      planCall: (input) => delegate.planCall(input),
      callStream: (meterContext, request, observer, options) => {
        attemptedTaskIds.push(request.taskId);
        if (attemptedTaskIds.length === 1) {
          return Promise.reject(new DirectorGatewayError("llm.provider_timeout", true, {}, [], null));
        }
        return delegate.callStream(meterContext, request, observer, options);
      }
    };
    const h = harness(seed, gateway(seed), flakyGateway, {
      contentSafetyService: countedSafety
    });
    const sideThreadId = createUuidV7();
    await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: anchorId
    });
    const command = {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "需要重试的问题",
      responseMode: "sync" as const
    };
    await expect(h.side.createMessage(seed.ctx, requestContext(), command)).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.provider_timeout" }
    });
    expect(await h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId)).toMatchObject({
      revision: 0,
      messages: [],
      activeTurn: null
    });
    const completed = await h.side.createMessage(seed.ctx, requestContext(), command);
    expect(completed).toMatchObject({
      sideThreadRevision: 1,
      userMessage: { id: command.clientMessageId, taskId: attemptedTaskIds[1] },
      assistantMessage: { taskId: attemptedTaskIds[1], content: "重试后的唯一回答" }
    });
    expect(attemptedTaskIds).toHaveLength(2);
    expect(attemptedTaskIds[0]).not.toBe(attemptedTaskIds[1]);
    expect(safetySources).toEqual(["chat_input", "inspiration"]);
    const firstTaskId = attemptedTaskIds[0];
    const secondTaskId = attemptedTaskIds[1];
    if (firstTaskId === undefined || secondTaskId === undefined) {
      throw new Error("两个 attempt 均应冻结 task identity");
    }
    expect((await taskEvents(seed, firstTaskId)).map((event) => event.kind)).toEqual(
      expect.arrayContaining(["agent.task_started", "llm.error_occurred", "agent.task_failed"])
    );
    expect((await taskEvents(seed, firstTaskId)).map((event) => event.kind)).not.toContain(
      "agent.task_completed"
    );
    const secondEvents = await taskEvents(seed, secondTaskId);
    expect(secondEvents.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["agent.task_started", "llm.stream_completed", "agent.task_completed"])
    );
    expect(secondEvents.find((event) => event.kind === "agent.task_started")?.payload).toMatchObject({
      invocation: { attempt_no: 2 }
    });
    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("输出安全拒绝先闭合 usage/LLM/task 审计再冻结失败，重放不重复计量", async () => {
    const seed = await seedProject();
    const anchorId = createUuidV7();
    await withTenantTransaction(seed.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: seed.projectId,
        conversationId: seed.conversationId,
        clientMessageId: anchorId,
        content: "输出安全锚点",
        taskId: createUuidV7()
      })
    );
    let safetyCalls = 0;
    const outputSafety: ContentSafetyService = {
      check: (_text, source) => {
        safetyCalls += 1;
        return Promise.resolve(
          source === "inspiration"
            ? blockedSafetyResult([
                {
                  term: "敏感输出",
                  category: "test",
                  severity: "critical" as const,
                  positions: [{ start: 0, end: 4 }]
                }
              ])
            : { ok: true as const, blocked_terms: [] }
        );
      }
    };
    const delegate = gateway(seed, { content: "敏感输出" });
    let gatewayCalls = 0;
    let taskId: UUIDv7 | undefined;
    const countedGateway: DirectorLlmGatewayPort = {
      planCall: (input) => delegate.planCall(input),
      callStream: (meterContext, request, observer, options) => {
        gatewayCalls += 1;
        taskId = request.taskId;
        return delegate.callStream(meterContext, request, observer, options);
      }
    };
    const h = harness(seed, gateway(seed), countedGateway, {
      contentSafetyService: outputSafety
    });
    const sideThreadId = createUuidV7();
    await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: anchorId
    });
    const command = {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId: createUuidV7(),
      content: "触发输出扫描",
      responseMode: "sync" as const
    };
    await expect(h.side.createMessage(seed.ctx, requestContext(), command)).rejects.toMatchObject({
      code: "content_safety.blocked",
      source: "inspiration"
    });
    await expect(h.side.createMessage(seed.ctx, requestContext(), command)).rejects.toMatchObject({
      code: "content_safety.blocked",
      source: "inspiration"
    });
    expect(gatewayCalls).toBe(1);
    expect(safetyCalls).toBe(2);
    expect(await h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId)).toMatchObject({
      revision: 0,
      messages: [],
      activeTurn: null
    });
    if (taskId === undefined) throw new Error("Gateway 应接收 task identity");
    const capturedTaskId = taskId;
    const usage = await withTenantTransaction(seed.ctx, (db) =>
      db.usage.listProjectTaskUsage(capturedTaskId, seed.projectId)
    );
    expect(usage).toHaveLength(1);
    const events = await taskEvents(seed, capturedTaskId);
    expect(events.map((event) => event.kind)).toEqual(
      expect.arrayContaining([
        "agent.task_started",
        "llm.stream_completed",
        "content_safety.blocked",
        "agent.task_failed"
      ])
    );
    expect(events.map((event) => event.kind)).not.toContain("agent.task_completed");
    expect(JSON.stringify(events.map((event) => event.payload))).not.toContain("敏感输出");
    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });

  it("DELETE 活跃旁路立即清正文并取消 provider，usage/task 审计仍按 task 串联", async () => {
    const seed = await seedProject();
    const anchorId = createUuidV7();
    await withTenantTransaction(seed.ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: seed.projectId,
        conversationId: seed.conversationId,
        clientMessageId: anchorId,
        content: "关闭测试锚点",
        taskId: createUuidV7()
      })
    );
    const afterUsage = barrier();
    const h = harness(seed, gateway(seed), gateway(seed, { waitAfterUsage: afterUsage }));
    const sideThreadId = createUuidV7();
    await h.side.createThread(seed.ctx, {
      projectId: seed.projectId,
      sideThreadId,
      anchorMessageId: anchorId
    });
    const clientMessageId = createUuidV7();
    const pending = h.side.createMessage(seed.ctx, requestContext(), {
      projectId: seed.projectId,
      sideThreadId,
      clientMessageId,
      content: "关闭后必须消失的正文",
      responseMode: "sync"
    });
    await afterUsage.entered;
    const active = await h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    const taskId = active.activeTurn?.taskId;
    if (taskId === undefined) throw new Error("活跃 task 应可对账");
    await h.side.closeThread(seed.ctx, requestContext(), seed.projectId, sideThreadId);
    await expect(pending).rejects.toMatchObject({ code: "director.side_thread_not_found" });
    await expect(
      h.side.getThread(seed.ctx, requestContext(), seed.projectId, sideThreadId)
    ).rejects.toMatchObject({
      code: "director.side_thread_not_found"
    });
    const usage = await withTenantTransaction(seed.ctx, (db) =>
      db.usage.listProjectTaskUsage(taskId, seed.projectId)
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ taskId, taskKind: "director_side_query" });
    const events = await taskEvents(seed, taskId);
    expect(events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["agent.task_started", "llm.error_occurred", "agent.task_failed"])
    );
    expect(JSON.stringify(events.map((event) => event.payload))).not.toContain("关闭后必须消失的正文");
    expect((await mainMessages(seed)).map((message) => message.id)).not.toContain(clientMessageId);
    await h.side.close();
    await h.main.close();
    await h.sideLease.close();
  });
});
