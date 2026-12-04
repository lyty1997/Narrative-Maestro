/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 DirectorService + PostgreSQL 验证 Hono Request abort 不会取消主会话 turn。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  STATIC_TOOL_REGISTRY,
  DirectorGatewayError,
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
  AuthService,
  ChapterService,
  DirectorLeaseRenewalOutcome,
  DirectorLlmGatewayPort,
  DirectorMainTurnLeaseService,
  DirectorService,
  ProjectId,
  ProjectService,
  RuleService,
  TenantContext,
  TenantRecord,
  UserRecord,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import {
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  createUuidV7
} from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { directorTurnResultToResponse } from "../../apps/api/src/lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../../apps/api/src/lib/wire/project-mapper.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";

const MODEL = "mock-director-http-abort";
const DIRECTOR_CONTENT = "先确认他最怕失去什么，再让第一重冲突迫使他付出代价。";

interface DirectorSeed {
  readonly ctx: TenantContext;
  readonly projectId: ProjectId;
  readonly conversationId: string;
  readonly user: UserRecord;
  readonly tenant: TenantRecord;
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

interface ControlledGateway {
  readonly port: DirectorLlmGatewayPort;
  readonly entered: Promise<void>;
  readonly calls: number;
  executionSignal(): AbortSignal;
  release(): void;
}

function createControlledGateway(seed: Readonly<DirectorSeed>): ControlledGateway {
  const barrier = createBarrier();
  let calls = 0;
  let capturedExecutionSignal: AbortSignal | null = null;
  const port: DirectorLlmGatewayPort = {
    planCall: () => ({
      model: MODEL,
      inputBudgetTokens: 16_000,
      maxOutputTokens: 4_000,
      contextWindowTokens: 32_000
    }),
    async callStream(meterContext, request, observer, options) {
      calls += 1;
      capturedExecutionSignal = options.executionSignal;
      options.executionSignal.throwIfAborted();
      await barrier.wait();
      // 若 HTTP Request.signal 被错误接进 provider，此处会在客户端 abort 后稳定失败。
      options.executionSignal.throwIfAborted();

      await observer.onEvent({ type: "progress", stage: "streaming", attemptNo: 1 });
      await observer.onEvent({
        type: "content",
        text: DIRECTOR_CONTENT,
        contentOffset: DIRECTOR_CONTENT.length
      });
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
      await observer.onEvent({
        type: "usage",
        attempt: {
          callId,
          usageEventId: usage.id,
          attemptNo: 1,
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
      });
      return {
        content: DIRECTOR_CONTENT,
        finalAttempt: { callId, attemptNo: 1, retryCount: 0 },
        usageEventIds: [usage.id]
      };
    }
  };
  return {
    port,
    entered: barrier.entered,
    get calls() {
      return calls;
    },
    executionSignal: () => {
      if (capturedExecutionSignal === null) throw new Error("provider 尚未收到 executionSignal");
      return capturedExecutionSignal;
    },
    release: () => {
      barrier.release();
    }
  };
}

function createFakeLease(): DirectorMainTurnLeaseService {
  return {
    acquire: (tenantId, conversationId) =>
      Promise.resolve({
        acquired: true,
        lease: {
          tenantId,
          conversationId,
          key: `test:director:${tenantId}:${conversationId}`,
          ownerToken: createUuidV7(),
          connectionEpoch: 1
        }
      }),
    renew: () => Promise.resolve(true),
    isOwner: () => Promise.resolve(true),
    release: () => Promise.resolve(true),
    startRenewal: () => {
      let stopped = false;
      let settle: (outcome: DirectorLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorLeaseRenewalOutcome>((resolve) => {
        settle = resolve;
      });
      return {
        outcome,
        stop: () => {
          if (!stopped) {
            stopped = true;
            settle({ kind: "stopped" });
          }
          return Promise.resolve();
        }
      };
    },
    close: () => Promise.resolve()
  };
}

let client: Awaited<ReturnType<typeof createDbClient>> | null = null;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  const dbClient = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  client = dbClient;
  const transactions = createPgTransactions({ client: dbClient, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
});

afterAll(async () => {
  await client?.close();
});

async function seedDirector(): Promise<DirectorSeed> {
  if (client === null) throw new Error("测试数据库尚未初始化");
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  const email = `${userId}@director-http-abort.test`;
  const userName = "Director HTTP Abort Tester";
  await client.system`insert into users (id, name, email) values (${userId}, ${userName}, ${email})`;
  const { tenant } = await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `director-http-abort-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  const ctx: TenantContext = { tenantId, userId, userName };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId,
      title: `director-http-abort-project-${projectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${projectId}`
    });
    await db.conversations.insertMain({ id: conversationId, tenantId, projectId });
  });
  const now = new Date();
  return {
    ctx,
    projectId,
    conversationId,
    user: {
      id: userId,
      name: userName,
      email,
      emailVerified: null,
      image: null,
      timezone: "Asia/Shanghai",
      createdAt: now,
      updatedAt: now
    },
    tenant
  };
}

function createService(seed: Readonly<DirectorSeed>, gateway: DirectorLlmGatewayPort): DirectorService {
  const directorSource = createDirectorContextSource({ withTenantTransaction });
  const contextOrchestrator = createContextOrchestrator({
    source: { loadWriterContext: () => Promise.reject(new Error("本测试不应装配 Writer context")) },
    directorSource,
    toRuleConflictCurrent: () => ({})
  });
  return createDirectorService({
    withTenantTransaction,
    contextOrchestrator,
    gateway,
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    leaseService: createFakeLease(),
    contentSafetyService: {
      check: () => Promise.resolve({ ok: true, blocked_terms: [] })
    },
    toolRegistry: STATIC_TOOL_REGISTRY,
    toDirectorSnapshot: directorTurnResultToResponse,
    toProjectSnapshot: projectRecordToResource
  });
}

const unexpected = (): Promise<never> => Promise.reject(new Error("本测试不应调用该 service"));

function buildApp(seed: Readonly<DirectorSeed>, directorService: DirectorService) {
  const authService: AuthService = {
    ensureDefaultTenant: unexpected,
    startSession: unexpected,
    resolveSession: (token) =>
      Promise.resolve(token === "good" ? { user: seed.user, tenant: seed.tenant } : null),
    endSession: () => Promise.resolve()
  };
  const projectService: ProjectService = {
    createProject: unexpected,
    listProjects: unexpected,
    getProject: unexpected,
    patchProject: unexpected,
    deleteProject: unexpected
  };
  const chapterService: ChapterService = {
    createChapter: unexpected,
    createReviewDecision: unexpected,
    saveDraft: unexpected,
    getChapter: unexpected,
    getChapterDetail: unexpected,
    getChapterWithContent: unexpected,
    listChapters: unexpected,
    publish: unexpected,
    revert: unexpected,
    listVersions: unexpected,
    getVersion: unexpected,
    diffVersions: unexpected
  };
  const ruleService: RuleService = {
    createRule: unexpected,
    listRules: unexpected,
    patchRule: unexpected
  };
  return createApp({
    authService,
    projectService,
    chapterService,
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService,
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: unexpected, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

function responseData(body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("data" in body)) {
    throw new Error("成功响应缺少 data envelope");
  }
  return body.data;
}

function writeHeaders(idempotencyKey: string, traceId: string) {
  return {
    cookie: "nm.session=good; nm.csrf=csrf-token",
    "x-csrf-token": "csrf-token",
    "content-type": "application/json",
    "x-trace-id": traceId,
    "idempotency-key": idempotencyKey
  };
}

async function waitForItemCount<T>(
  read: () => Promise<readonly T[]>,
  expectedCount: number
): Promise<readonly T[]> {
  const deadline = Date.now() + 5_000;
  let latest: readonly T[] = [];
  while (Date.now() < deadline) {
    latest = await read();
    if (latest.length === expectedCount) return latest;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Director GET 在 5s 内未收敛到 ${String(expectedCount)} 条消息，最后看到 ${String(latest.length)} 条`
  );
}

describe("Director HTTP abort（真 PG）", () => {
  it.each([true, false])("相同 Gateway 错误按持久状态区分重放证明（retryable=%s）", async (retryable) => {
    const seed = await seedDirector();
    let calls = 0;
    const gateway: DirectorLlmGatewayPort = {
      planCall: () => ({
        model: MODEL,
        inputBudgetTokens: 16_000,
        maxOutputTokens: 4_000,
        contextWindowTokens: 32_000
      }),
      callStream: () => {
        calls++;
        return Promise.reject(new DirectorGatewayError("llm.provider_timeout", retryable, {}, [], null));
      }
    };
    const service = createService(seed, gateway);
    const app = buildApp(seed, service);
    const key = `director.message.create:${createUuidV7()}`;
    const path = `/api/v1/projects/${seed.projectId}/director/messages`;
    const body = JSON.stringify({
      client_message_id: createUuidV7(),
      content: "比较失败状态",
      response_mode: "sync"
    });
    const request = () =>
      app.request(path, { method: "POST", headers: writeHeaders(key, createUuidV7()), body });
    try {
      const first = await request();
      expect(first.status).toBe(503);
      expect(first.headers.get("X-Director-Idempotency-Status")).toBeNull();
      expect(await first.json()).toMatchObject({
        error_code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.provider_timeout" }
      });
      if (client === null) throw new Error("测试数据库尚未初始化");
      const records = await client.system`
        select status, response_body from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${key}
      `;
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ status: retryable ? "failed_retryable" : "failed_final" });
      const replay = await request();
      expect(replay.status).toBe(503);
      expect(replay.headers.get("X-Director-Idempotency-Status")).toBe(retryable ? null : "failed_final");
      expect(await replay.json()).toMatchObject({
        error_code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.provider_timeout" }
      });
      expect(calls).toBe(retryable ? 2 : 1);
    } finally {
      await service.close();
    }
  });

  it("真实 context 预算不足会冻结最终失败，原 key 重放给出终态证明", async () => {
    const seed = await seedDirector();
    const callStream = () => Promise.reject(new Error("预算不足时不应调用 Gateway"));
    const gateway: DirectorLlmGatewayPort = {
      planCall: () => ({
        model: MODEL,
        inputBudgetTokens: 1,
        maxOutputTokens: 4_000,
        contextWindowTokens: 32_000
      }),
      callStream
    };
    const service = createService(seed, gateway);
    const app = buildApp(seed, service);
    const key = `director.message.create:${createUuidV7()}`;
    const path = `/api/v1/projects/${seed.projectId}/director/messages`;
    const body = JSON.stringify({
      client_message_id: createUuidV7(),
      content: "超出预算",
      response_mode: "sync"
    });
    const request = () =>
      app.request(path, { method: "POST", headers: writeHeaders(key, createUuidV7()), body });
    try {
      const first = await request();
      expect(first.status).toBe(503);
      expect(first.headers.get("X-Director-Idempotency-Status")).toBeNull();
      const firstBody: unknown = await first.json();
      expect(firstBody).toMatchObject({
        error_code: "llm.gateway_circuit_tripped",
        params: { input_budget_tokens: 1 }
      });
      if (
        typeof firstBody !== "object" ||
        firstBody === null ||
        !("params" in firstBody) ||
        typeof firstBody.params !== "object" ||
        firstBody.params === null ||
        !("required_tokens" in firstBody.params) ||
        typeof firstBody.params.required_tokens !== "number"
      )
        throw new Error("预算错误缺少 required_tokens");
      expect(firstBody.params.required_tokens).toBeGreaterThan(1);
      if (client === null) throw new Error("测试数据库尚未初始化");
      const records = await client.system`
        select status from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${key}
      `;
      expect(records[0]).toMatchObject({ status: "failed_final" });
      const replay = await request();
      expect(replay.status).toBe(503);
      expect(replay.headers.get("X-Director-Idempotency-Status")).toBe("failed_final");
      expect(await replay.json()).toMatchObject({
        error_code: "llm.gateway_circuit_tripped",
        params: firstBody.params
      });
    } finally {
      await service.close();
    }
  });

  it("Request abort 不传播到 provider；后台完成后 GET/replay 消息、usage 与事件精确一次", async () => {
    const seed = await seedDirector();
    const controlledGateway = createControlledGateway(seed);
    const service = createService(seed, controlledGateway.port);
    const app = buildApp(seed, service);
    const clientMessageId = createUuidV7();
    const idempotencyKey = `director.message.create:${createUuidV7()}`;
    const firstTraceId = createUuidV7();
    const path = `/api/v1/projects/${seed.projectId}/director/messages`;
    const requestBody = JSON.stringify({
      client_message_id: clientMessageId,
      content: "我想写一个被流放后试图夺回王位的人。",
      response_mode: "sync"
    });
    const clientAbort = new AbortController();
    const request = new Request(`http://localhost${path}`, {
      method: "POST",
      headers: writeHeaders(idempotencyKey, firstTraceId),
      body: requestBody,
      signal: clientAbort.signal
    });
    const initialRequestSettled = Promise.resolve(app.request(request)).then(
      () => undefined,
      () => undefined
    );
    const readHttpMessages = async () => {
      const response = await app.request(path, {
        headers: { cookie: "nm.session=good" }
      });
      if (response.status !== 200) {
        throw new Error(`Director GET 返回非 200：${String(response.status)}`);
      }
      return DirectorMessageResourceSchema.array().parse(responseData(await response.json()));
    };

    try {
      await controlledGateway.entered;
      const providerSignal = controlledGateway.executionSignal();
      expect(request.signal.aborted).toBe(false);
      expect(providerSignal).not.toBe(request.signal);

      clientAbort.abort(new Error("客户端已断开"));
      expect(request.signal.aborted).toBe(true);
      expect(providerSignal.aborted).toBe(false);

      const pendingMessages = await readHttpMessages();
      expect(pendingMessages).toMatchObject([
        { id: clientMessageId, sequence: 1, role: "user", client_message_id: clientMessageId }
      ]);
      expect(pendingMessages).toHaveLength(1);

      controlledGateway.release();
      const completedMessages = await waitForItemCount(readHttpMessages, 2);
      const completedAssistant = completedMessages.find((message) => message.role === "director");
      const completedUser = completedMessages.find((message) => message.role === "user");
      if (completedAssistant === undefined || completedUser === undefined) {
        throw new Error("Director GET 完成态缺少 user/director 消息对");
      }
      const completedTurn = DirectorMessageCreateResponseSchema.parse({
        mode: "sync",
        task_id: completedUser.task_id,
        user_message: completedUser,
        assistant_message: completedAssistant
      });
      expect(completedTurn).toMatchObject({
        mode: "sync",
        task_id: completedTurn.user_message.task_id,
        user_message: {
          id: clientMessageId,
          sequence: 1,
          role: "user",
          client_message_id: clientMessageId,
          reply_to_message_id: null
        },
        assistant_message: {
          sequence: 2,
          role: "director",
          content: DIRECTOR_CONTENT,
          task_id: completedTurn.task_id,
          reply_to_message_id: clientMessageId
        }
      });
      expect(completedMessages).toEqual([completedTurn.assistant_message, completedTurn.user_message]);

      const replayResponse = await app.request(path, {
        method: "POST",
        headers: writeHeaders(idempotencyKey, createUuidV7()),
        body: requestBody
      });
      const replayTurn = DirectorMessageCreateResponseSchema.parse(responseData(await replayResponse.json()));
      expect(replayResponse.status).toBe(200);
      expect(replayTurn).toEqual(completedTurn);
      expect(controlledGateway.calls).toBe(1);

      const evidence = await withTenantTransaction(seed.ctx, async (db) => ({
        messages: (await db.conversations.listMessages(seed.projectId, seed.conversationId, { limit: 10 }))
          .items,
        usage: await db.usage.listProjectTaskUsage(completedTurn.task_id, seed.projectId),
        taskEvents: await db.eventStore.list({
          streamId: `agent_task:${completedTurn.task_id}`,
          limit: 10
        }),
        conversationEvents: await db.eventStore.list({
          streamId: `conversation:${seed.conversationId}`,
          limit: 10
        })
      }));
      expect(evidence.messages).toMatchObject([
        {
          id: completedTurn.assistant_message.id,
          sequence: 2,
          role: "director",
          taskId: completedTurn.task_id,
          replyToMessageId: clientMessageId
        },
        {
          id: clientMessageId,
          sequence: 1,
          role: "user",
          taskId: completedTurn.task_id,
          replyToMessageId: null
        }
      ]);
      expect(evidence.messages).toHaveLength(2);
      expect(evidence.usage).toMatchObject([
        {
          taskId: completedTurn.task_id,
          taskKind: "director_inspiration",
          status: "succeeded",
          projectId: seed.projectId,
          chapterId: null,
          inputTokens: 20,
          outputTokens: 12,
          traceId: firstTraceId
        }
      ]);
      expect(evidence.usage).toHaveLength(1);

      const taskEventKinds = evidence.taskEvents.map((event) => event.kind);
      expect(evidence.taskEvents).toHaveLength(3);
      expect(taskEventKinds.filter((kind) => kind === "agent.task_started")).toHaveLength(1);
      expect(taskEventKinds.filter((kind) => kind === "llm.stream_completed")).toHaveLength(1);
      expect(taskEventKinds.filter((kind) => kind === "agent.task_completed")).toHaveLength(1);
      expect(taskEventKinds).not.toContain("agent.task_failed");
      expect(evidence.conversationEvents).toMatchObject([
        {
          kind: "conversation.message_added",
          streamRevision: 2,
          payload: {
            message_id: completedTurn.assistant_message.id,
            task_id: completedTurn.task_id
          }
        },
        {
          kind: "conversation.message_added",
          streamRevision: 1,
          payload: { message_id: clientMessageId, task_id: completedTurn.task_id }
        }
      ]);
      expect(evidence.conversationEvents).toHaveLength(2);
    } finally {
      controlledGateway.release();
      await initialRequestSettled;
      await service.close();
    }
  });
});
