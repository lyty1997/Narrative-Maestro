/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer generate HTTP/SSE 边界、短重放与客户端 detach 语义。
 */

import { EventEmitter, once } from "node:events";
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
import {
  WriterSseChunkSchema,
  type WriterSseChunk,
  WEB_CSRF,
  WEB_LOGIN,
  WEB_LOGOUT,
  WEB_REF,
  createUuidV7
} from "@narrative-maestro/shared";
import { z } from "zod";

import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { openWebChannel } from "../../apps/api/src/cli/web-channel.ts";
import { authorRoute } from "../../apps/api/src/cli/web-adapter.ts";
import {
  createUnexpectedMaterialService,
  createUnexpectedChapterService
} from "../helpers/chapter-service.ts";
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
const chapterService: ChapterService = createUnexpectedChapterService();
const ruleService: RuleService = {
  createRule: reject,
  listRules: reject,
  patchRule: reject
};
const config = loadAppConfig({ NODE_ENV: "test" });

function buildApp(writerGenerationService: WriterGenerationService, overrides: Partial<AppDeps> = {}) {
  return createApp({
    materialService: createUnexpectedMaterialService(),
    authService,
    projectService,
    chapterService,
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      getWriting: reject,
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService,
    reviewerService: createUnexpectedReviewerService(),
    config,
    ...overrides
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

async function streamSuccess(observer: WriterGenerationObserver) {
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
}

// 真实登录路由、API 中间件和 Writer 映射器。只替代底层身份、稿件存储与模型。
async function authorDelivery(mode: string) {
  const identity = {
    instance: "fixture",
    generation: "one",
    device: "test",
    fingerprint: "one",
    account: user.id,
    tenant: tenant.id
  };
  const token = "wm." + createUuidV7();
  let allowed = true,
    registered = true,
    firstDelivered = false,
    ends = 0,
    starts = 0,
    drafts = 0;
  const gate = new EventEmitter();
  const timeout = AbortSignal.timeout(3000);
  const blocked = mode === "慢读" || mode === "背压中注销" || mode === "复核中注销";
  let interrupted = false;
  let generation: Promise<void> | undefined;
  const app = buildApp(
    {
      startGeneration: (_ctx, _req, _command, _id, observer) => {
        starts++;
        let acknowledge: (() => void) | undefined;
        const ready = new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
        generation = ready.then(() => streamSuccess(observer));
        return Promise.resolve({
          kind: "started",
          taskId: TASK_ID,
          completion: generation,
          acknowledge() {
            acknowledge?.();
          }
        });
      },
      close: () => Promise.resolve()
    },
    {
      authService: {
        ...authService,
        startWebSession: () =>
          Promise.resolve({ sessionToken: token, userId: user.id, expires: new Date(Date.now() + 60000) }),
        resolveSession: (t) => {
          if (t !== token || !allowed) return Promise.resolve(null);
          if (mode === "空间变化" && firstDelivered)
            return Promise.resolve({ user, tenant: { ...tenant, id: createUuidV7() } });
          if (mode === "作者变化" && firstDelivered)
            return Promise.resolve({ tenant, user: { ...user, id: createUuidV7() } });
          if (mode === "复核异常" && firstDelivered) return Promise.reject(Error("模拟读取异常"));
          if (mode === "复核中注销" && firstDelivered) {
            // 即使查询快照仍返回原作者，等待期间已确认的注销也必须优先。
            const resume = once(gate, "resume", { signal: timeout });
            gate.emit("blocked");
            return resume.then(() => ({ user, tenant, webSessionCurrent: () => true }));
          }
          return Promise.resolve({ user, tenant, webSessionCurrent: () => true });
        },
        endSession: (t) => {
          if (t !== token) return reject();
          ends++;
          allowed = false;
          return Promise.resolve();
        }
      },
      valkeyClient: { eval: () => Promise.resolve([1, 0]) },
      chapterService: {
        ...chapterService,
        getDraft: () => {
          drafts++;
          if (mode === "草稿过期") allowed = false;
          return Promise.resolve({
            id: CHAPTER_ID,
            draftRevision: 1,
            draftSessionId: TASK_ID,
            draftContentTemp: "样例",
            draftUpdatedAt: now,
            draftBaseChapterRevision: 1,
            draftBaseGitRef: null
          });
        }
      }
    }
  );
  const connection = new AbortController();
  const channel = await openWebChannel(
    { operation_id: createUuidV7(), origin_id: "c".repeat(32), local_port: 23456 },
    connection.signal,
    () => Promise.resolve(registered ? identity : undefined),
    (["GET", "POST"] as const).map((method) => authorRoute(method, (req) => app.fetch(req), config.session))
  );
  let ref = "",
    csrf = "";
  async function call(
    path: string,
    method = "GET",
    body = "",
    onData?: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
    respond?: (status: number) => void
  ) {
    let status = 0,
      text = "";
    await channel.deliver(
      channel.reply.channel_id,
      method,
      path,
      connection.signal,
      (part, signal) => {
        if (onData) return onData(part, signal);
        text += Buffer.from(part).toString();
        return Promise.resolve();
      },
      {
        trace: createUuidV7(),
        input: {
          channel,
          path,
          method,
          headers: {
            [WEB_REF]: ref,
            "x-csrf-token": csrf,
            ...(path.endsWith("/generate") && { "idempotency-key": "chapter.generate:" + createUuidV7() })
          },
          body: Buffer.from(body)
        },
        respond(code, headers) {
          respond?.(code);
          status = code;
          if (headers[WEB_REF]) ref = headers[WEB_REF];
        }
      }
    );
    if (path === WEB_CSRF)
      csrf = z.object({ data: z.object({ csrf_token: z.string() }) }).parse(JSON.parse(text)).data.csrf_token;
    return status;
  }
  try {
    expect(await call(WEB_CSRF)).toBe(200);
    expect(
      await call(WEB_LOGIN, "POST", JSON.stringify({ email: user.email, password: createUuidV7() }))
    ).toBe(200);
    expect(await call(WEB_CSRF)).toBe(200);
    const root = "/api/v1/chapters/" + CHAPTER_ID;
    const statuses: number[] = [],
      received: string[] = [];
    const draft = mode.startsWith("草稿");
    const entered = blocked ? once(gate, "blocked", { signal: timeout }) : undefined;
    const reading = call(
      root + (draft ? "/draft" : "/generate"),
      draft ? "GET" : "POST",
      draft ? "" : requestBody(),
      async (bytes, signal) => {
        if (draft) {
          received.push("draft");
          return;
        }
        const raw = Buffer.from(bytes).toString();
        const frame = WriterSseChunkSchema.parse(JSON.parse(raw.slice("data: ".length)));
        received.push(frame.type);
        if (mode === "结束前过期" && frame.type === "done") allowed = false;
        if (received.length !== 1) return;
        firstDelivered = true;
        // 让后续内容在上游已排队，再改变原登录或设备的状态。
        if (mode === "会话过期") allowed = false;
        if (mode === "设备移除") registered = false;
        if (mode === "并发注销") expect(await call(WEB_LOGOUT, "POST")).toBe(200);
        if (mode === "慢读" || mode === "背压中注销") {
          const resume = once(gate, "resume", { signal: AbortSignal.any([timeout, signal]) });
          gate.emit("blocked");
          try {
            await resume;
          } finally {
            interrupted = signal.aborted;
          }
        }
      },
      (status) => {
        statuses.push(status);
      }
    );
    const checked =
      mode === "正常" || mode === "草稿正常"
        ? expect(reading).resolves.toBe(200)
        : expect(reading).rejects.toThrow();
    if (entered) {
      await entered;
      expect(received).toEqual(["progress"]);
      if (mode === "慢读") allowed = false;
      else expect(await call(WEB_LOGOUT, "POST")).toBe(200);
      if (mode !== "背压中注销") gate.emit("resume");
    }
    await checked;
    expect(timeout.aborted).toBe(false);
    expect(interrupted).toBe(mode === "背压中注销");
    expect(statuses).toEqual(mode === "草稿过期" ? [] : [200]);
    const allFrames = ["progress", "content", "usage", "progress", "done"];
    if (draft) expect(received).toEqual(mode === "草稿正常" ? ["draft"] : []);
    else expect(received).toEqual(mode === "正常" || mode === "结束前过期" ? allFrames : ["progress"]);
    expect([starts, drafts, ends]).toEqual([draft ? 0 : 1, draft ? 1 : 0, mode.endsWith("注销") ? 1 : 0]);
  } finally {
    gate.emit("resume");
    connection.abort();
    channel.close();
    await generation;
  }
}
it.each([
  "正常",
  "草稿正常",
  "草稿过期",
  "会话过期",
  "空间变化",
  "作者变化",
  "复核异常",
  "慢读",
  "设备移除",
  "并发注销",
  "背压中注销",
  "复核中注销",
  "结束前过期"
])("工作台在实际交付前复核原作者登录 %s", authorDelivery);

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
              await streamSuccess(observer);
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
