/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 旁路线程 PUT/GET/POST/DELETE 的共享 DTO、无 PG 幂等头与稳定错误 ABI。
 */

import { describe, expect, it, vi } from "vitest";

import { DomainError } from "@narrative-maestro/core";
import type {
  AuthService,
  ChapterService,
  DirectorSideMessageRecord,
  DirectorSideService,
  DirectorSideThreadSnapshot,
  ProjectService,
  RuleService,
  TenantRecord,
  UserRecord
} from "@narrative-maestro/core";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

const IDS = {
  tenant: "018f0000-0000-7000-8000-000000000001",
  user: "018f0000-0000-7000-8000-000000000002",
  project: "018f0000-0000-7000-8000-000000000003",
  conversation: "018f0000-0000-7000-8000-000000000004",
  anchor: "018f0000-0000-7000-8000-000000000005",
  side: "018f0000-0000-7000-8000-000000000006",
  sideUser: "018f0000-0000-7000-8000-000000000007",
  sideDirector: "018f0000-0000-7000-8000-000000000008",
  task: "018f0000-0000-7000-8000-000000000009",
  owner: "018f0000-0000-7000-8000-00000000000a"
} as const;
const NOW = new Date("2026-08-24T00:00:00.000Z");

const user: UserRecord = {
  id: IDS.user,
  name: "旁路测试用户",
  email: "side@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: NOW,
  updatedAt: NOW
};
const tenant: TenantRecord = {
  id: IDS.tenant,
  name: "旁路测试工作区",
  ownerUserId: IDS.user,
  plan: "free",
  createdAt: NOW
};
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

const userMessage: DirectorSideMessageRecord = {
  id: IDS.sideUser,
  sequence: 1,
  role: "user",
  content: "第一阶段目标是什么？",
  clientMessageId: IDS.sideUser,
  taskId: IDS.task,
  replyToMessageId: null,
  createdAt: NOW
};
const assistantMessage: DirectorSideMessageRecord = {
  id: IDS.sideDirector,
  sequence: 2,
  role: "director",
  content: "是故事前段可验证的行动结果。",
  clientMessageId: null,
  taskId: IDS.task,
  replyToMessageId: IDS.sideUser,
  createdAt: new Date(NOW.getTime() + 1_000)
};

function thread(
  active = false,
  messages: readonly DirectorSideMessageRecord[] = []
): DirectorSideThreadSnapshot {
  return {
    id: IDS.side,
    tenantId: IDS.tenant,
    ownerUserId: IDS.user,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    anchorMessageId: IDS.anchor,
    anchorSequence: 2,
    anchorSnapshotHash: "a".repeat(64),
    revision: messages.length / 2,
    status: "open",
    messages,
    activeTurn: active
      ? {
          clientMessageId: IDS.sideUser,
          content: "第一阶段目标是什么？",
          taskId: IDS.task,
          directorMessageId: IDS.sideDirector,
          attemptNo: 1,
          ownerToken: IDS.owner,
          expectedRevision: messages.length / 2,
          startedAt: NOW
        }
      : null,
    createdAt: NOW,
    hardExpiresAt: new Date(NOW.getTime() + 2 * 60 * 60 * 1_000),
    lastActivityAt: NOW,
    expiresAt: new Date(NOW.getTime() + 30 * 60 * 1_000)
  };
}

function sideService(overrides: Partial<DirectorSideService> = {}): DirectorSideService {
  return {
    createThread: reject,
    getThread: reject,
    createMessage: reject,
    closeThread: reject,
    close: () => Promise.resolve(),
    ...overrides
  };
}

function app(service: DirectorSideService) {
  return createApp({
    authService,
    projectService,
    chapterService,
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: service,
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

const readHeaders = { cookie: "nm.session=good" };
const writeHeaders = {
  cookie: "nm.session=good; nm.csrf=csrf-token",
  "x-csrf-token": "csrf-token",
  "content-type": "application/json"
};

describe("Director side API", () => {
  it("PUT 由 path client ID 幂等创建，且不要求持久 Idempotency-Key", async () => {
    const createThread = vi.fn<DirectorSideService["createThread"]>(() => Promise.resolve(thread()));
    const response = await app(sideService({ createThread })).request(
      `/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}`,
      {
        method: "PUT",
        headers: writeHeaders,
        body: JSON.stringify({ anchor_message_id: IDS.anchor })
      }
    );
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expect(createThread).toHaveBeenCalledWith(
      { tenantId: IDS.tenant, userId: IDS.user, userName: user.name },
      { projectId: IDS.project, sideThreadId: IDS.side, anchorMessageId: IDS.anchor }
    );
    expect(body).toMatchObject({
      data: {
        id: IDS.side,
        project_id: IDS.project,
        anchor: { message_id: IDS.anchor, sequence: 2 },
        revision: 0,
        messages: [],
        active_turn: null
      }
    });
  });

  it("GET 返回可对账 active turn，且轮询不向 service 传刷新 TTL 指令", async () => {
    const getThread = vi.fn<DirectorSideService["getThread"]>(() => Promise.resolve(thread(true)));
    const response = await app(sideService({ getThread })).request(
      `/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}`,
      { headers: readHeaders }
    );
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expect(getThread).toHaveBeenCalledOnce();
    const call = getThread.mock.calls[0];
    if (call === undefined) throw new Error("GET 应调用 DirectorSideService.getThread");
    expect(call[0]).toEqual({ tenantId: IDS.tenant, userId: IDS.user, userName: user.name });
    expect(typeof call[1].requestId).toBe("string");
    expect(typeof call[1].traceId).toBe("string");
    expect(call[1].startedAt).toBeInstanceOf(Date);
    expect(call[2]).toBe(IDS.project);
    expect(call[3]).toBe(IDS.side);
    expect(body).toMatchObject({
      data: {
        status: "running",
        active_turn: {
          client_message_id: IDS.sideUser,
          task_id: IDS.task,
          attempt_no: 1,
          content: "第一阶段目标是什么？"
        }
      }
    });
  });

  it("POST 固定 sync 并返回精确 pair；stream 在共享 schema 边界拒绝", async () => {
    const createMessage = vi.fn<DirectorSideService["createMessage"]>(() =>
      Promise.resolve({
        sideThreadId: IDS.side,
        sideThreadRevision: 1,
        userMessage,
        assistantMessage,
        taskId: IDS.task
      })
    );
    const testApp = app(sideService({ createMessage }));
    const url = `/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}/messages`;
    const response = await testApp.request(url, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        client_message_id: IDS.sideUser,
        content: "第一阶段目标是什么？",
        response_mode: "sync"
      })
    });
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expect(createMessage.mock.calls[0]?.[2]).toEqual({
      projectId: IDS.project,
      sideThreadId: IDS.side,
      clientMessageId: IDS.sideUser,
      content: "第一阶段目标是什么？",
      responseMode: "sync"
    });
    expect(body).toMatchObject({
      data: {
        mode: "sync",
        side_thread_id: IDS.side,
        side_thread_revision: 1,
        task_id: IDS.task,
        user_message: { id: IDS.sideUser, sequence: 1 },
        assistant_message: { id: IDS.sideDirector, reply_to_message_id: IDS.sideUser }
      }
    });

    const invalid = await testApp.request(url, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        client_message_id: IDS.sideUser,
        content: "问题",
        response_mode: "stream"
      })
    });
    expect(invalid.status).toBe(400);
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it("DELETE 幂等返回空 204；跨所有权 not-found 使用统一 404 ABI", async () => {
    const closeThread = vi.fn<DirectorSideService["closeThread"]>(() => Promise.resolve());
    const closed = await app(sideService({ closeThread })).request(
      `/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}`,
      { method: "DELETE", headers: writeHeaders }
    );
    expect(closed.status).toBe(204);
    expect(await closed.text()).toBe("");

    const hidden = await app(
      sideService({
        getThread: () => Promise.reject(new DomainError("director.side_thread_not_found"))
      })
    ).request(`/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}`, {
      headers: readHeaders
    });
    expect(hidden.status).toBe(404);
    await expect(hidden.json()).resolves.toMatchObject({
      error_code: "director.side_thread_not_found",
      params: {}
    });
  });

  it("写路由继续要求 CSRF，但从不要求 Idempotency-Key", async () => {
    const response = await app(sideService()).request(
      `/api/v1/projects/${IDS.project}/director/side-threads/${IDS.side}`,
      {
        method: "PUT",
        headers: { cookie: "nm.session=good", "content-type": "application/json" },
        body: JSON.stringify({ anchor_message_id: IDS.anchor })
      }
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error_code: "auth.csrf_invalid" });
  });
});
