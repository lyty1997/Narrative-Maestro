/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer generate HTTP/SSE 边界、短重放与客户端 detach 语义。
 */

import { describe, expect, it } from "vitest";

import type {
  AuthService,
  ChapterService,
  ProjectService,
  RuleService,
  TenantRecord,
  UserRecord,
  WriterGenerationObserver,
  WriterGenerationService
} from "@narrative-maestro/core";
import { WriterSseChunkSchema, type WriterSseChunk } from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

const USER_ID = "00000000-0000-7000-8000-000000000001";
const TENANT_ID = "00000000-0000-7000-8000-000000000002";
const CHAPTER_ID = "00000000-0000-7000-8000-000000000004";
const RULE_ID = "00000000-0000-7000-8000-000000000005";
const TASK_ID = "00000000-0000-7000-8000-000000000006";
const CALL_ID = "00000000-0000-7000-8000-000000000007";
const USAGE_ID = "00000000-0000-7000-8000-000000000008";
const EVENT_ID = "00000000-0000-7000-8000-000000000009";
const TRACE_ID = "00000000-0000-7000-8000-00000000000a";
const REQUEST_KEY_ID = "00000000-0000-7000-8000-00000000000b";

const now = new Date("2026-08-20T00:00:00.000Z");
const user: UserRecord = {
  id: USER_ID,
  name: "Writer Test",
  email: "writer@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: now,
  updatedAt: now
};
const tenant: TenantRecord = {
  id: TENANT_ID,
  name: "Writer Test Tenant",
  ownerUserId: USER_ID,
  plan: "free",
  createdAt: now
};

const reject = (): Promise<never> => Promise.reject(new Error("stub: unexpected service call"));
const authService: AuthService = {
  ensureDefaultTenant: () => Promise.resolve(tenant),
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
const config = loadAppConfig({ NODE_ENV: "test" });

function buildApp(writerGenerationService: WriterGenerationService) {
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
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService,
    reviewerService: createUnexpectedReviewerService(),
    config
  });
}

function requestHeaders(accept = "text/event-stream"): Record<string, string> {
  return {
    accept,
    cookie: "nm.session=good; nm.csrf=csrf-token",
    "content-type": "application/json",
    "idempotency-key": `chapter.generate:${REQUEST_KEY_ID}`,
    "x-csrf-token": "csrf-token",
    "x-trace-id": TRACE_ID
  };
}

function requestBody(): string {
  return JSON.stringify({
    chapter_revision: 1,
    rule_id: RULE_ID,
    rule_revision: 3,
    model_override: null
  });
}

async function readSseChunks(response: Response): Promise<readonly WriterSseChunk[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      const value: unknown = JSON.parse(line.slice("data: ".length));
      return WriterSseChunkSchema.parse(value);
    });
}

function successfulTerminal() {
  return {
    completionStatus: "succeeded" as const,
    taskId: TASK_ID,
    chapterId: CHAPTER_ID,
    gitRef: "abcdef1234567",
    chapterRevision: 4,
    eventId: EVENT_ID,
    usageEventIds: [USAGE_ID]
  };
}

describe("POST /api/v1/chapters/:chapterId/generate", () => {
  it.each([
    "application/json",
    "text/event-stream;q=0",
    "application/json, text/event-stream; charset=utf-8; q=0.000"
  ])("Accept=%s 不接受 SSE 时在调用 service 前返回稳定 400", async (accept) => {
    let calls = 0;
    const app = buildApp({
      startGeneration: () => {
        calls += 1;
        return reject();
      },
      close: () => Promise.resolve()
    });

    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/generate`, {
      method: "POST",
      headers: requestHeaders(accept),
      body: requestBody()
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.accept_header_required" });
    expect(calls).toBe(0);
  });

  it("要求 rule_id + rule_revision，并把完整命令与 chapter.generate key 交给 service", async () => {
    let calls = 0;
    const app = buildApp({
      startGeneration: () => {
        calls += 1;
        return reject();
      },
      close: () => Promise.resolve()
    });
    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/generate`, {
      method: "POST",
      headers: requestHeaders("application/json, text/event-stream; charset=utf-8; q=0.5"),
      body: JSON.stringify({ chapter_revision: 1 })
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(calls).toBe(0);
  });

  it("Response 构造后 acknowledge，再输出严格递增的完整成功 SSE", async () => {
    let acknowledged = false;
    let receivedCommand: unknown;
    let completionResolve: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });
    const service: WriterGenerationService = {
      startGeneration(_ctx, _requestContext, command, commandContext, observer) {
        receivedCommand = { command, commandContext };
        return Promise.resolve({
          kind: "started",
          taskId: TASK_ID,
          completion,
          acknowledge: () => {
            acknowledged = true;
            void (async () => {
              await observer.onEvent({ type: "progress", taskId: TASK_ID, stage: "queued" });
              await observer.onEvent({
                type: "content",
                taskId: TASK_ID,
                text: "正文",
                contentOffset: 2
              });
              await observer.onEvent({
                type: "usage",
                taskId: TASK_ID,
                attempt: {
                  callId: CALL_ID,
                  usageEventId: USAGE_ID,
                  attemptNo: 1,
                  attemptStatus: "succeeded",
                  providerFamily: "mock",
                  modelUsed: "mock-writer",
                  inputTokens: 20,
                  outputTokens: 2,
                  cacheHitTokens: 0,
                  cacheCreationTokens: 0,
                  costMicrounits: 0,
                  currency: "CNY"
                }
              });
              await observer.onEvent({ type: "progress", taskId: TASK_ID, stage: "completed" });
              await observer.onEvent({ type: "terminal", taskId: TASK_ID, outcome: successfulTerminal() });
              completionResolve?.();
            })();
          }
        });
      },
      close: () => Promise.resolve()
    };
    const app = buildApp(service);

    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/generate`, {
      method: "POST",
      headers: requestHeaders(),
      body: requestBody()
    });
    const chunks = await readSseChunks(response);

    expect(acknowledged).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-trace-id")).toBe(TRACE_ID);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["progress", "content", "usage", "progress", "done"]);
    expect(chunks.map((chunk) => chunk.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(chunks.at(-1)).toMatchObject({
      type: "done",
      payload: {
        completion_status: "succeeded",
        chapter_id: CHAPTER_ID,
        usage_event_ids: [USAGE_ID]
      }
    });
    expect(receivedCommand).toEqual({
      command: {
        chapterId: CHAPTER_ID,
        chapterRevision: 1,
        ruleId: RULE_ID,
        ruleRevision: 3,
        modelOverride: null
      },
      commandContext: {
        operationType: "chapter.generate",
        idempotencyKey: `chapter.generate:${REQUEST_KEY_ID}`
      }
    });
    await completion;
  });

  it("成功终态重放只发送 completed + done，不伪造正文或 usage chunk", async () => {
    const app = buildApp({
      startGeneration: () =>
        Promise.resolve({
          kind: "terminal_replay",
          taskId: TASK_ID,
          terminal: successfulTerminal()
        }),
      close: () => Promise.resolve()
    });

    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/generate`, {
      method: "POST",
      headers: requestHeaders(),
      body: requestBody()
    });
    const chunks = await readSseChunks(response);

    expect(chunks.map((chunk) => chunk.type)).toEqual(["progress", "done"]);
    expect(chunks[0]).toMatchObject({ type: "progress", payload: { stage: "completed" } });
    expect(chunks[1]).toMatchObject({
      type: "done",
      payload: { completion_status: "succeeded", usage_event_ids: [USAGE_ID] }
    });
  });

  it("浏览器取消 response body 只 detach；后台 observer 仍可运行至终态", async () => {
    let observer: WriterGenerationObserver | undefined;
    let acknowledged = false;
    let completionResolve: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });
    const app = buildApp({
      startGeneration: (_ctx, _requestContext, _command, _commandContext, nextObserver) => {
        observer = nextObserver;
        return Promise.resolve({
          kind: "started",
          taskId: TASK_ID,
          completion,
          acknowledge: () => {
            acknowledged = true;
          }
        });
      },
      close: () => Promise.resolve()
    });

    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/generate`, {
      method: "POST",
      headers: requestHeaders(),
      body: requestBody()
    });
    if (response.body === null) throw new Error("Writer SSE response 缺少 body");
    await response.body.cancel();
    await observer?.onEvent({ type: "progress", taskId: TASK_ID, stage: "completed" });
    await observer?.onEvent({
      type: "usage",
      taskId: TASK_ID,
      attempt: {
        callId: CALL_ID,
        usageEventId: USAGE_ID,
        attemptNo: 1,
        attemptStatus: "succeeded",
        providerFamily: "mock",
        modelUsed: "mock-writer",
        inputTokens: 1,
        outputTokens: 1,
        cacheHitTokens: 0,
        cacheCreationTokens: 0,
        costMicrounits: 0,
        currency: "CNY"
      }
    });
    await observer?.onEvent({ type: "terminal", taskId: TASK_ID, outcome: successfulTerminal() });
    completionResolve?.();

    expect(acknowledged).toBe(true);
    await completion;
  });
});
