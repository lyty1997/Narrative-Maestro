/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 同步消息与显式阶段推进 API 的校验、映射、幂等和错误边界。
 */

import { describe, expect, it, vi } from "vitest";

import { DomainError } from "@narrative-maestro/core";
import type {
  AuthService,
  ChapterService,
  ConversationMessageRecord,
  DirectorService,
  ProjectRecord,
  ProjectService,
  RuleService,
  TenantRecord,
  UserRecord
} from "@narrative-maestro/core";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

const IDS = {
  tenant: "00000000-0000-7000-8000-000000000001",
  user: "00000000-0000-7000-8000-000000000002",
  project: "00000000-0000-7000-8000-000000000003",
  conversation: "00000000-0000-7000-8000-000000000004",
  userMessage: "00000000-0000-7000-8000-000000000005",
  directorMessage: "00000000-0000-7000-8000-000000000006",
  task: "00000000-0000-7000-8000-000000000007",
  idempotency: "00000000-0000-7000-8000-000000000008",
  decision: "00000000-0000-7000-8000-000000000009",
  trace: "00000000-0000-7000-8000-000000000010"
} as const;
const NOW = new Date("2026-08-23T00:00:00.000Z");

const user: UserRecord = {
  id: IDS.user,
  name: "Director 测试用户",
  email: "director@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: NOW,
  updatedAt: NOW
};
const tenant: TenantRecord = {
  id: IDS.tenant,
  name: "Director 测试工作区",
  ownerUserId: IDS.user,
  plan: "free",
  createdAt: NOW
};
const project: ProjectRecord = {
  id: IDS.project,
  tenantId: IDS.tenant,
  title: "流放皇子",
  templateId: "xuanhuan",
  status: "INSPIRATION",
  guidanceLevel: "balanced",
  autoAdvance: false,
  modelPreferences: {},
  styleConfig: {},
  monthlyCostLimitMicrounits: 30_000_000,
  currency: "CNY",
  gitRepoPath: `repos/${IDS.project}`,
  deletedAt: null,
  createdAt: NOW,
  updatedAt: NOW
};
const messages: readonly ConversationMessageRecord[] = [
  {
    id: IDS.userMessage,
    tenantId: IDS.tenant,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    sequence: 1,
    role: "user",
    content: "我想写一个被流放的皇子。",
    taskId: IDS.task,
    replyToMessageId: null,
    createdAt: NOW
  },
  {
    id: IDS.directorMessage,
    tenantId: IDS.tenant,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    sequence: 2,
    role: "director",
    content: "他最想夺回的是权力、尊严，还是某个人？",
    taskId: IDS.task,
    replyToMessageId: IDS.userMessage,
    createdAt: new Date(NOW.getTime() + 1_000)
  }
];

const reject = (): Promise<never> => Promise.reject(new Error("本测试不应调用该 service"));
const authService: AuthService = {
  ensureDefaultTenant: reject,
  startSession: reject,
  resolveSession: (token) => Promise.resolve(token === "good" ? { user, tenant } : null),
  endSession: () => Promise.resolve()
};
const projectService: ProjectService = {
  createProject: reject,
  listProjects: reject,
  getProject: reject,
  patchProject: reject,
  deleteProject: reject
};
const chapterService: ChapterService = {
  createChapter: reject,
  createReviewDecision: reject,
  saveDraft: reject,
  getChapter: reject,
  getChapterDetail: reject,
  getChapterWithContent: reject,
  listChapters: reject,
  publish: reject,
  revert: reject,
  listVersions: reject,
  getVersion: reject,
  diffVersions: reject
};
const ruleService: RuleService = {
  createRule: reject,
  listRules: reject,
  patchRule: reject
};

function buildApp(overrides: Partial<DirectorService> = {}) {
  const directorService: DirectorService = {
    listMessages: reject,
    createMessage: reject,
    advanceStage: reject,
    close: () => Promise.resolve(),
    ...overrides
  };
  return createApp({
    authService,
    projectService,
    chapterService,
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService,
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

function writeHeaders(operation: "director.message.create" | "project.stage.advance") {
  return {
    cookie: "nm.session=good; nm.csrf=csrf-token",
    "x-csrf-token": "csrf-token",
    "content-type": "application/json",
    "x-trace-id": IDS.trace,
    "idempotency-key": `${operation}:${IDS.idempotency}`
  };
}

describe("Director API", () => {
  it("GET 以 sequence cursor 分页返回可精确对账的消息 envelope", async () => {
    const listMessages = vi.fn<DirectorService["listMessages"]>(() =>
      Promise.resolve({ items: [...messages].reverse(), nextCursor: "next_cursor" })
    );
    const app = buildApp({ listMessages });
    const response = await app.request(
      `/api/v1/projects/${IDS.project}/director/messages?limit=999&cursor=abc`,
      { headers: { cookie: "nm.session=good" } }
    );
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(listMessages).toHaveBeenCalledWith(
      { tenantId: IDS.tenant, userId: IDS.user, userName: user.name },
      IDS.project,
      { limit: 100, cursor: "abc" }
    );
    expect(body).toMatchObject({
      data: [
        {
          id: IDS.directorMessage,
          role: "director",
          client_message_id: null,
          reply_to_message_id: IDS.userMessage,
          task_id: IDS.task
        },
        {
          id: IDS.userMessage,
          role: "user",
          client_message_id: IDS.userMessage,
          reply_to_message_id: null,
          task_id: IDS.task
        }
      ],
      page: {
        cursor: "abc",
        next_cursor: "next_cursor",
        limit: 100,
        has_more: true
      }
    });
  });

  it("POST sync 映射 client ID、正文、operation scope，并一次性返回持久化消息对", async () => {
    const userMessage = messages[0];
    const assistantMessage = messages[1];
    if (userMessage === undefined || assistantMessage === undefined) {
      throw new Error("fixture contract");
    }
    const createMessage = vi.fn<DirectorService["createMessage"]>(() =>
      Promise.resolve({
        replayed: false,
        result: { userMessage, assistantMessage, taskId: IDS.task }
      })
    );
    const app = buildApp({ createMessage });
    const response = await app.request(`/api/v1/projects/${IDS.project}/director/messages`, {
      method: "POST",
      headers: writeHeaders("director.message.create"),
      body: JSON.stringify({
        client_message_id: IDS.userMessage,
        content: "我想写一个被流放的皇子。",
        response_mode: "sync"
      })
    });
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage.mock.calls[0]?.[2]).toEqual({
      projectId: IDS.project,
      clientMessageId: IDS.userMessage,
      content: "我想写一个被流放的皇子。",
      responseMode: "sync"
    });
    expect(createMessage.mock.calls[0]?.[3]).toEqual({
      operationType: "director.message.create",
      idempotencyKey: `director.message.create:${IDS.idempotency}`
    });
    expect(body).toMatchObject({
      data: {
        mode: "sync",
        task_id: IDS.task,
        user_message: { id: IDS.userMessage, client_message_id: IDS.userMessage },
        assistant_message: {
          id: IDS.directorMessage,
          reply_to_message_id: IDS.userMessage
        }
      }
    });
  });

  it("stream 在 schema 边界拒绝，既不 claim 幂等也不调用 Director service", async () => {
    const createMessage = vi.fn<DirectorService["createMessage"]>(reject);
    const app = buildApp({ createMessage });
    const response = await app.request(`/api/v1/projects/${IDS.project}/director/messages`, {
      method: "POST",
      headers: writeHeaders("director.message.create"),
      body: JSON.stringify({
        client_message_id: IDS.userMessage,
        content: "测试",
        response_mode: "stream"
      })
    });
    const body: unknown = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error_code: "request.validation_failed" });
    expect(createMessage).not.toHaveBeenCalled();
  });

  it("仅 Director 已持久化最终失败的重放附带终态证明，冻结错误正文保持不变", async () => {
    const failure = {
      error_code: "llm.gateway_circuit_tripped",
      params: { input_budget_tokens: 10, required_tokens: 11 }
    };
    const replay = buildApp({
      createMessage: () =>
        Promise.resolve({
          replayed: true,
          replayStatus: "failed_final",
          responseStatus: 503,
          responseBody: failure
        })
    });
    const request = {
      method: "POST",
      headers: writeHeaders("director.message.create"),
      body: JSON.stringify({ client_message_id: IDS.userMessage, content: "测试", response_mode: "sync" })
    };
    const response = await replay.request(`/api/v1/projects/${IDS.project}/director/messages`, request);
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Director-Idempotency-Status")).toBe("failed_final");
    expect(await response.json()).toMatchObject(failure);

    const firstAttempt = buildApp({
      createMessage: () =>
        Promise.reject(new DomainError("llm.gateway_circuit_tripped", { params: failure.params }))
    });
    const first = await firstAttempt.request(`/api/v1/projects/${IDS.project}/director/messages`, request);
    expect(first.status).toBe(503);
    expect(first.headers.get("X-Director-Idempotency-Status")).toBeNull();

    const successfulReplay = buildApp({
      createMessage: () =>
        Promise.resolve({ replayed: true, replayStatus: "succeeded", responseStatus: 200, responseBody: {} })
    });
    const successResponse = await successfulReplay.request(
      `/api/v1/projects/${IDS.project}/director/messages`,
      request
    );
    expect(successResponse.status).toBe(200);
    expect(successResponse.headers.get("X-Director-Idempotency-Status")).toBeNull();

    const damagedSuccess = buildApp({
      createMessage: () =>
        Promise.resolve({
          replayed: true,
          replayStatus: "succeeded",
          responseStatus: 503,
          responseBody: failure
        })
    });
    const damaged = await damagedSuccess.request(
      `/api/v1/projects/${IDS.project}/director/messages`,
      request
    );
    expect(damaged.status).toBe(500);
    expect(damaged.headers.get("X-Director-Idempotency-Status")).toBeNull();
    expect(await damaged.json()).toMatchObject({ error_code: "system.unknown" });

    const damagedFailure = buildApp({
      createMessage: () =>
        Promise.resolve({
          replayed: true,
          replayStatus: "failed_final",
          responseStatus: 200,
          responseBody: failure
        })
    });
    const damagedFinal = await damagedFailure.request(
      `/api/v1/projects/${IDS.project}/director/messages`,
      request
    );
    expect(damagedFinal.status).toBe(500);
    expect(damagedFinal.headers.get("X-Director-Idempotency-Status")).toBeNull();

    const rejected = await replay.request(`/api/v1/projects/${IDS.project}/director/messages`, {
      ...request,
      headers: { ...request.headers, "x-csrf-token": "invalid" }
    });
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("X-Director-Idempotency-Status")).toBeNull();

    const stage = buildApp({
      advanceStage: () => Promise.resolve({ replayed: true, responseStatus: 503, responseBody: failure })
    });
    const stageResponse = await stage.request(`/api/v1/projects/${IDS.project}/stages/advance`, {
      method: "POST",
      headers: writeHeaders("project.stage.advance"),
      body: JSON.stringify({
        from_status: "INSPIRATION",
        to_status: "OUTLINE",
        user_decision_id: IDS.decision
      })
    });
    expect(stageResponse.headers.get("X-Director-Idempotency-Status")).toBeNull();
  });

  it("显式推进映射 user_decision_id；活跃 turn 冲突按稳定 409 ABI 返回", async () => {
    const advanceStage = vi.fn<DirectorService["advanceStage"]>(() =>
      Promise.resolve({ replayed: false, result: { ...project, status: "OUTLINE" } })
    );
    const app = buildApp({ advanceStage });
    const response = await app.request(`/api/v1/projects/${IDS.project}/stages/advance`, {
      method: "POST",
      headers: writeHeaders("project.stage.advance"),
      body: JSON.stringify({
        from_status: "INSPIRATION",
        to_status: "OUTLINE",
        user_decision_id: IDS.decision
      })
    });
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(advanceStage.mock.calls[0]?.[2]).toEqual({
      projectId: IDS.project,
      fromStatus: "INSPIRATION",
      toStatus: "OUTLINE",
      userDecisionId: IDS.decision
    });
    expect(body).toMatchObject({ data: { status: "OUTLINE" } });

    const blocked = buildApp({
      advanceStage: () =>
        Promise.reject(
          new DomainError("director.turn_in_progress", {
            params: { conversation_id: IDS.conversation }
          })
        )
    });
    const blockedResponse = await blocked.request(`/api/v1/projects/${IDS.project}/stages/advance`, {
      method: "POST",
      headers: writeHeaders("project.stage.advance"),
      body: JSON.stringify({
        from_status: "INSPIRATION",
        to_status: "OUTLINE",
        user_decision_id: IDS.decision
      })
    });
    const blockedBody: unknown = await blockedResponse.json();
    expect(blockedResponse.status).toBe(409);
    expect(blockedBody).toMatchObject({
      error_code: "director.turn_in_progress",
      params: { conversation_id: IDS.conversation }
    });
  });
});
