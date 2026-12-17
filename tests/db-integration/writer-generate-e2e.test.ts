/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以生产组合根和真实 PostgreSQL、Valkey、Gitea 验证 M1 Agent 最短 mock 集成链。
 */

import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createPgTransactions,
  loadGiteaConfigFromEnv
} from "@narrative-maestro/core";
import type { TenantContext } from "@narrative-maestro/core";
import {
  AuthMeResponseSchema,
  ChapterResourceSchema,
  createUuidV7,
  DirectorMessageCreateResponseSchema,
  ProjectResourceSchema,
  ReviewReportSummarySchema,
  RuleResourceSchema,
  WriterSseChunkSchema
} from "@narrative-maestro/shared";
import type { WriterSseChunk } from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { buildContainer } from "../../apps/api/src/container.ts";
import type { Container } from "../../apps/api/src/container.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

const giteaToken = process.env["GITEA_ADMIN_TOKEN"] ?? "";
const giteaBaseUrl = (process.env["GITEA_BASE_URL"] ?? "").replace(/\/+$/, "");
const giteaConfigured = giteaToken.length > 0 && giteaBaseUrl.length > 0;
const DEV_EMAIL = `writer-e2e-${createUuidV7()}@test.local`;
const DEV_PASSWORD = "writer-e2e-password";
const config = loadAppConfig({
  NODE_ENV: "test",
  AUTH_DEV_CREDENTIALS_ENABLED: "true",
  DEV_AUTH_EMAIL: DEV_EMAIL,
  DEV_AUTH_PASSWORD: DEV_PASSWORD,
  DEV_AUTH_NAME: "Writer E2E"
});

interface LoginSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

let container: Container;
let app: Hono<AppEnv>;
let ready = false;
let giteaOrg = "";
const createdRepos: string[] = [];

function extractCookie(response: Response, name: string): { readonly pair: string; readonly value: string } {
  const header = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  const value = header?.slice(name.length + 1).split(";")[0];
  if (value === undefined || value.length === 0) throw new Error(`Writer e2e 登录缺少 ${name}`);
  return { pair: `${name}=${value}`, value };
}

async function login(): Promise<LoginSession> {
  const response = await app.request("/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASSWORD })
  });
  expect(response.status).toBe(200);
  const session = extractCookie(response, config.session.cookieName);
  const csrf = extractCookie(response, config.session.csrfCookieName);
  return { cookie: `${session.pair}; ${csrf.pair}`, csrfToken: csrf.value };
}

function writeHeaders(
  session: Readonly<LoginSession>,
  operationType: string,
  operationId = createUuidV7()
): Record<string, string> {
  return {
    cookie: session.cookie,
    "content-type": "application/json",
    "idempotency-key": `${operationType}:${operationId}`,
    "x-csrf-token": session.csrfToken
  };
}

interface RuntimeSchema<T> {
  parse(value: unknown): T;
}

async function readData<T>(response: Response, schema: RuntimeSchema<T>): Promise<T> {
  const envelope: unknown = await response.json();
  if (typeof envelope !== "object" || envelope === null || !("data" in envelope)) {
    throw new Error(`Writer e2e 收到非法成功封套：${JSON.stringify(envelope)}`);
  }
  return schema.parse(envelope.data);
}

function readSseChunks(text: string): readonly WriterSseChunk[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      const value: unknown = JSON.parse(line.slice("data: ".length));
      return WriterSseChunkSchema.parse(value);
    });
}

function payloadString(payload: unknown, key: string): string {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error(`事件 payload 非对象：${JSON.stringify(payload)}`);
  }
  const value: unknown = (payload as Record<string, unknown>)[key];
  if (typeof value !== "string") {
    throw new Error(`事件 payload 缺少字符串 ${key}：${JSON.stringify(payload)}`);
  }
  return value;
}

function statusTransition(payload: unknown): { readonly from: string; readonly to: string } {
  return {
    from: payloadString(payload, "from_status"),
    to: payloadString(payload, "to_status")
  };
}

async function deleteRepoBestEffort(repo: string): Promise<void> {
  try {
    await fetch(`${giteaBaseUrl}/api/v1/repos/${encodeURIComponent(giteaOrg)}/${encodeURIComponent(repo)}`, {
      method: "DELETE",
      headers: { authorization: `token ${giteaToken}` },
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    // UUID 仓名不会污染后续断言；清理失败不覆盖主测试结论。
  }
}

describe.skipIf(!giteaConfigured)("#127 Track B mock API 真依赖 e2e", () => {
  beforeAll(async () => {
    const probe = await fetch(`${giteaBaseUrl}/api/v1/version`, {
      headers: { authorization: `token ${giteaToken}` },
      signal: AbortSignal.timeout(3000)
    }).catch((cause: unknown) => {
      throw new Error(`Gitea 已配置但不可达 ${giteaBaseUrl}`, { cause });
    });
    if (!probe.ok) throw new Error(`Gitea 探测失败 status=${probe.status}`);
    await probe.body?.cancel().catch(() => undefined);

    giteaOrg = loadGiteaConfigFromEnv(process.env).org;
    container = await buildContainer(config, process.env);
    app = createApp({
      authService: container.authService,
      projectService: container.projectService,
      chapterService: container.chapterService,
      materialService: container.materialService,
      ruleService: container.ruleService,
      outlineService: container.outlineService,
      directorService: container.directorService,
      directorSideService: createUnexpectedDirectorSideService(),
      writerGenerationService: container.writerGenerationService,
      reviewerService: container.reviewerService,
      config
    });
    ready = true;
  });

  afterAll(async () => {
    for (const repo of createdRepos) await deleteRepoBestEffort(repo);
    if (ready) await container.close();
  });

  it("Director 多轮与显式推进 → Writer → Reviewer → USER_REVIEW → 显式 APPROVED", async () => {
    const session = await login();
    const meResponse = await app.request("/api/v1/auth/me", { headers: { cookie: session.cookie } });
    expect(meResponse.status).toBe(200);
    const me = await readData(meResponse, AuthMeResponseSchema);

    const projectResponse = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(session, "project.create"),
      body: JSON.stringify({
        title: `Track B E2E ${createUuidV7()}`,
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: true
      })
    });
    expect(projectResponse.status).toBe(201);
    const project = await readData(projectResponse, ProjectResourceSchema);
    createdRepos.push(project.id);

    const ctx: TenantContext = { tenantId: me.tenant.id, userId: me.user.id, userName: me.user.name };
    const tx = createPgTransactions({ client: container.dbClient, buildTenantDb, buildSystemDb });
    const firstClientMessageId = createUuidV7();
    const firstTurnOperationId = createUuidV7();
    const firstTurnTraceId = createUuidV7();
    const firstTurnBody = JSON.stringify({
      client_message_id: firstClientMessageId,
      content: "我想写一个被流放后仍坚持查清真相的继承人。",
      response_mode: "sync"
    });
    const firstTurnHeaders = {
      ...writeHeaders(session, "director.message.create", firstTurnOperationId),
      "x-trace-id": firstTurnTraceId
    };
    const firstTurnResponse = await app.request(`/api/v1/projects/${project.id}/director/messages`, {
      method: "POST",
      headers: firstTurnHeaders,
      body: firstTurnBody
    });
    expect(firstTurnResponse.status).toBe(200);
    const firstTurn = await readData(firstTurnResponse, DirectorMessageCreateResponseSchema);
    expect(firstTurn).toMatchObject({
      mode: "sync",
      user_message: { id: firstClientMessageId, sequence: 1, task_id: firstTurn.task_id },
      assistant_message: {
        sequence: 2,
        task_id: firstTurn.task_id,
        reply_to_message_id: firstClientMessageId
      }
    });

    const firstTurnReplayResponse = await app.request(`/api/v1/projects/${project.id}/director/messages`, {
      method: "POST",
      headers: firstTurnHeaders,
      body: firstTurnBody
    });
    expect(firstTurnReplayResponse.status).toBe(200);
    expect(await readData(firstTurnReplayResponse, DirectorMessageCreateResponseSchema)).toEqual(firstTurn);

    const secondClientMessageId = createUuidV7();
    const secondTurnTraceId = createUuidV7();
    const secondTurnResponse = await app.request(`/api/v1/projects/${project.id}/director/messages`, {
      method: "POST",
      headers: {
        ...writeHeaders(session, "director.message.create"),
        "x-trace-id": secondTurnTraceId
      },
      body: JSON.stringify({
        client_message_id: secondClientMessageId,
        content: "他最想夺回的不是王位，而是让被抹去的证词重新被看见。",
        response_mode: "sync"
      })
    });
    expect(secondTurnResponse.status).toBe(200);
    const secondTurn = await readData(secondTurnResponse, DirectorMessageCreateResponseSchema);
    expect(secondTurn).toMatchObject({
      user_message: { id: secondClientMessageId, sequence: 3, task_id: secondTurn.task_id },
      assistant_message: {
        sequence: 4,
        task_id: secondTurn.task_id,
        reply_to_message_id: secondClientMessageId
      }
    });
    expect(secondTurn.task_id).not.toBe(firstTurn.task_id);

    const beforeAdvance = await tx.withTenantTransaction(ctx, async (db) => {
      const currentProject = await db.projects.findProjectById(project.id);
      const conversation = await db.conversations.findMainByProject(project.id);
      if (conversation === null) throw new Error("Track B e2e 缺少主 conversation");
      const messages = await db.conversations.listMessages(project.id, conversation.id, { limit: 10 });
      return {
        currentProject,
        conversation,
        messages: messages.items.toSorted((a, b) => a.sequence - b.sequence)
      };
    });
    expect(beforeAdvance.currentProject).toMatchObject({ status: "INSPIRATION", autoAdvance: true });
    expect(beforeAdvance.messages).toHaveLength(4);
    expect(beforeAdvance.messages.map((message) => message.id)).toEqual([
      firstTurn.user_message.id,
      firstTurn.assistant_message.id,
      secondTurn.user_message.id,
      secondTurn.assistant_message.id
    ]);
    expect(beforeAdvance.messages.map((message) => message.taskId)).toEqual([
      firstTurn.task_id,
      firstTurn.task_id,
      secondTurn.task_id,
      secondTurn.task_id
    ]);

    const refetchResponse = await app.request(`/api/v1/projects/${project.id}/director/messages?limit=100`, {
      headers: { cookie: session.cookie }
    });
    expect(refetchResponse.status).toBe(200);
    expect(await refetchResponse.json()).toMatchObject({
      data: [
        {
          id: secondTurn.assistant_message.id,
          role: "director",
          task_id: secondTurn.task_id,
          reply_to_message_id: secondClientMessageId
        },
        {
          id: secondClientMessageId,
          role: "user",
          client_message_id: secondClientMessageId,
          task_id: secondTurn.task_id
        },
        {
          id: firstTurn.assistant_message.id,
          role: "director",
          task_id: firstTurn.task_id,
          reply_to_message_id: firstClientMessageId
        },
        {
          id: firstClientMessageId,
          role: "user",
          client_message_id: firstClientMessageId,
          task_id: firstTurn.task_id
        }
      ],
      page: { limit: 100, has_more: false }
    });

    const stageDecisionId = createUuidV7();
    const advanceTraceId = createUuidV7();
    const advanceResponse = await app.request(`/api/v1/projects/${project.id}/stages/advance`, {
      method: "POST",
      headers: {
        ...writeHeaders(session, "project.stage.advance"),
        "x-trace-id": advanceTraceId
      },
      body: JSON.stringify({
        from_status: "INSPIRATION",
        to_status: "OUTLINE",
        user_decision_id: stageDecisionId
      })
    });
    expect(advanceResponse.status).toBe(200);
    expect(await readData(advanceResponse, ProjectResourceSchema)).toMatchObject({
      id: project.id,
      status: "OUTLINE"
    });

    const chapterResponse = await app.request(`/api/v1/projects/${project.id}/chapters`, {
      method: "POST",
      headers: writeHeaders(session, "chapter.create"),
      body: JSON.stringify({ chapter_number: 1, title: "第一章" })
    });
    expect(chapterResponse.status).toBe(201);
    const chapter = await readData(chapterResponse, ChapterResourceSchema);

    const ruleResponse = await app.request(`/api/v1/projects/${project.id}/rules`, {
      method: "POST",
      headers: writeHeaders(session, "rule.create"),
      body: JSON.stringify({
        chapter_number: 1,
        detailed_outline: "主人公在城门外确认线索，并进入城中推进调查。",
        writing_constraints: { perspective: "third_person" },
        hook_design: { ending: "新的钟声响起" }
      })
    });
    expect(ruleResponse.status).toBe(201);
    let rule = await readData(ruleResponse, RuleResourceSchema);
    expect(rule.volume_id).toBe(chapter.volume_id);

    // 同一 HTTP 入口先验证合法大 Rule 的确定性拒绝，再恢复正常约束完成真实生成。
    let large: Record<string, unknown> = { values: Array<number>(13_500).fill(0) };
    for (let depth = 0; depth < 16; depth++) large = { layer: large };
    const patchConstraints = async (value: Record<string, unknown>) => {
      const patch = await app.request(`/api/v1/rules/${rule.id}`, {
        method: "PATCH",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "x-csrf-token": session.csrfToken
        },
        body: JSON.stringify({ revision: rule.revision, writing_constraints: value })
      });
      expect(patch.status).toBe(200);
      return readData(patch, RuleResourceSchema);
    };
    rule = await patchConstraints(large);
    const budgetHeaders = { ...writeHeaders(session, "chapter.generate"), accept: "text/event-stream" };
    for (let attempt = 0; attempt < 2; attempt++) {
      const rejected = await app.request(`/api/v1/chapters/${chapter.id}/generate`, {
        method: "POST",
        headers: budgetHeaders,
        body: JSON.stringify({
          chapter_revision: chapter.revision,
          rule_id: rule.id,
          rule_revision: rule.revision
        })
      });
      expect(rejected.status).toBe(503);
      expect(await rejected.json()).toMatchObject({
        error_code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.budget_exceeded", required_tokens: expect.any(Number) as unknown }
      });
    }
    rule = await patchConstraints({ perspective: "third_person" });
    const writerTraceId = createUuidV7();
    const generateResponse = await app.request(`/api/v1/chapters/${chapter.id}/generate`, {
      method: "POST",
      headers: {
        ...writeHeaders(session, "chapter.generate"),
        accept: "text/event-stream",
        "x-trace-id": writerTraceId
      },
      body: JSON.stringify({
        chapter_revision: chapter.revision,
        rule_id: rule.id,
        rule_revision: rule.revision,
        model_override: null
      })
    });
    expect(generateResponse.status).toBe(200);
    expect(generateResponse.headers.get("content-type")).toContain("text/event-stream");
    const chunks = readSseChunks(await generateResponse.text());
    expect(chunks.map((chunk) => chunk.sequence)).toEqual(chunks.map((_, index) => index + 1));
    expect(chunks.some((chunk) => chunk.type === "content")).toBe(true);
    expect(
      chunks.some((chunk) => chunk.type === "usage" && chunk.payload.attempt_status === "succeeded")
    ).toBe(true);
    expect(chunks.some((chunk) => chunk.type === "progress" && chunk.payload.stage === "completed")).toBe(
      true
    );
    const done = chunks.at(-1);
    if (done?.type !== "done" || done.payload.completion_status !== "succeeded") {
      throw new Error(`Writer e2e 缺少成功 done：${JSON.stringify(done)}`);
    }
    const writerChapterRevision = done.payload.chapter_revision;
    const writerGitRef = done.payload.git_ref;
    if (writerChapterRevision === undefined || writerGitRef === undefined) {
      throw new Error(`Writer 成功 done 缺少 revision/git_ref：${JSON.stringify(done)}`);
    }

    // 不手动触发审核：生产组合根必须在 Writer 提交后自动完成 request。
    const afterReview = await vi.waitFor(
      async () => {
        const response = await app.request(`/api/v1/chapters/${chapter.id}?include_content=true`, {
          headers: { cookie: session.cookie }
        });
        expect(response.status).toBe(200);
        const resource = await readData(response, ChapterResourceSchema);
        expect(resource.status).toBe("USER_REVIEW");
        return resource;
      },
      { timeout: 20_000, interval: 50 }
    );
    expect(afterReview).toMatchObject({
      status: "USER_REVIEW",
      revision: writerChapterRevision + 1,
      git_ref: writerGitRef
    });
    expect(afterReview.content_markdown).toContain("主人公停在门前");
    const autoEvents = await tx.withTenantTransaction(ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "chapter", id: chapter.id },
        limit: 100
      })
    );
    const requestEvent = autoEvents.find((event) => event.kind === "review.auto_requested");
    const reportEvent = autoEvents.find((event) => event.kind === "review.report_created");
    const reviewTraceId = reportEvent?.traceId;
    if (requestEvent === undefined || reviewTraceId === undefined || reviewTraceId === null) {
      throw new Error("自动审核缺少 request、report 或 trace");
    }
    expect(reportEvent?.causeEventId).toBe(requestEvent.eventId);
    const reviewOperationId = requestEvent.eventId;
    const reviewHeaders = writeHeaders(session, "chapter.review", reviewOperationId);
    const reviewBody = JSON.stringify({
      chapter_revision: writerChapterRevision,
      auto_review_request_id: reviewOperationId,
      git_ref: writerGitRef,
      round: "textual"
    });
    // 受控接口应能重放协调器已经完成的同一操作。
    const reviewResponse = await app.request(`/api/v1/chapters/${chapter.id}/review`, {
      method: "POST",
      headers: reviewHeaders,
      body: reviewBody
    });
    expect(reviewResponse.status).toBe(200);
    const review = await readData(reviewResponse, ReviewReportSummarySchema);
    expect(review).toMatchObject({
      chapter_id: chapter.id,
      reviewed_chapter_revision: writerChapterRevision,
      reviewed_git_ref: writerGitRef,
      round: "textual",
      conclusion: "needs_revision"
    });
    expect(review.issues.map((issue) => issue.dimension)).toEqual([
      "style",
      "character_behavior",
      "consistency_textual"
    ]);
    expect(afterReview.latest_review).toMatchObject({ id: review.id, conclusion: "needs_revision" });
    const reviewReplayResponse = await app.request(`/api/v1/chapters/${chapter.id}/review`, {
      method: "POST",
      headers: reviewHeaders,
      body: reviewBody
    });
    expect(reviewReplayResponse.status).toBe(200);
    expect(await readData(reviewReplayResponse, ReviewReportSummarySchema)).toEqual(review);

    const staleDecisionTraceId = createUuidV7();
    const staleDecisionResponse = await app.request(`/api/v1/chapters/${chapter.id}/review-decisions`, {
      method: "POST",
      headers: {
        ...writeHeaders(session, "chapter.review.decision.create"),
        "x-trace-id": staleDecisionTraceId
      },
      body: JSON.stringify({
        chapter_revision: review.reviewed_chapter_revision,
        review_report_id: review.id,
        decision: "APPROVED",
        reason: "故意使用报告生成前的旧 revision"
      })
    });
    expect(staleDecisionResponse.status).toBe(409);
    expect(await staleDecisionResponse.json()).toMatchObject({
      error_code: "chapter.revision_conflict"
    });

    const afterStaleResponse = await app.request(`/api/v1/chapters/${chapter.id}`, {
      headers: { cookie: session.cookie }
    });
    expect(afterStaleResponse.status).toBe(200);
    expect(await readData(afterStaleResponse, ChapterResourceSchema)).toMatchObject({
      status: "USER_REVIEW",
      revision: afterReview.revision,
      git_ref: afterReview.git_ref,
      latest_review: { id: review.id }
    });

    const decisionTraceId = createUuidV7();
    const decisionOperationId = createUuidV7();
    const decisionHeaders = {
      ...writeHeaders(session, "chapter.review.decision.create", decisionOperationId),
      "x-trace-id": decisionTraceId
    };
    const decisionBody = JSON.stringify({
      chapter_revision: afterReview.revision,
      review_report_id: review.id,
      decision: "APPROVED",
      reason: "用户已核对报告并明确接受当前正文"
    });
    const decisionResponse = await app.request(`/api/v1/chapters/${chapter.id}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders,
      body: decisionBody
    });
    expect(decisionResponse.status).toBe(200);
    const decided = await readData(decisionResponse, ChapterResourceSchema);
    expect(decided).toMatchObject({
      status: "APPROVED",
      revision: writerChapterRevision + 2,
      git_ref: writerGitRef,
      latest_review: { id: review.id, conclusion: "needs_revision" }
    });

    const decisionReplayResponse = await app.request(`/api/v1/chapters/${chapter.id}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders,
      body: decisionBody
    });
    expect(decisionReplayResponse.status).toBe(200);
    expect(await readData(decisionReplayResponse, ChapterResourceSchema)).toEqual(decided);

    const evidence = await tx.withTenantTransaction(ctx, async (db) => {
      const projectEvents = await db.eventStore.list({
        entityRef: { kind: "project", id: project.id },
        limit: 50
      });
      const chapterEvents = await db.eventStore.list({
        entityRef: { kind: "chapter", id: chapter.id },
        limit: 100
      });
      const firstDirectorTraceEvents = await db.eventStore.list({
        traceId: firstTurnTraceId,
        limit: 20
      });
      const secondDirectorTraceEvents = await db.eventStore.list({
        traceId: secondTurnTraceId,
        limit: 20
      });
      const writerTraceEvents = await db.eventStore.list({ traceId: writerTraceId, limit: 20 });
      const reviewTraceEvents = await db.eventStore.list({ traceId: reviewTraceId, limit: 20 });
      const decisionTraceEvents = await db.eventStore.list({ traceId: decisionTraceId, limit: 20 });
      const staleDecisionTraceEvents = await db.eventStore.list({
        traceId: staleDecisionTraceId,
        limit: 20
      });
      const reviewerStatusEvent = chapterEvents.find(
        (event) =>
          event.kind === "chapter.status_changed" && statusTransition(event.payload).from === "REVIEWING"
      );
      if (reviewerStatusEvent === undefined) throw new Error("缺少 Reviewer 状态事件");
      const reviewerTaskId = payloadString(reviewerStatusEvent.payload, "task_id");
      const reports = await db.reviewReports.listReportsByChapter(project.id, chapter.id, { limit: 10 });
      return {
        projectEvents,
        chapterEvents,
        firstDirectorTraceEvents,
        secondDirectorTraceEvents,
        writerTraceEvents,
        reviewTraceEvents,
        decisionTraceEvents,
        staleDecisionTraceEvents,
        reports: reports.items,
        registeredVersion: await db.chapterVersions.findByGitRef(chapter.id, writerGitRef),
        currentChapter: await db.chapters.findChapterById(chapter.id),
        firstDirectorUsage: await db.usage.listProjectTaskUsage(firstTurn.task_id, project.id),
        secondDirectorUsage: await db.usage.listProjectTaskUsage(secondTurn.task_id, project.id),
        writerUsage: await db.usage.listTaskUsage(done.task_id, chapter.id),
        reviewerTaskId,
        reviewerUsage: await db.usage.listTaskUsage(reviewerTaskId, chapter.id),
        firstDirectorEvents: await db.eventStore.list({
          streamId: `agent_task:${firstTurn.task_id}`,
          limit: 20
        }),
        secondDirectorEvents: await db.eventStore.list({
          streamId: `agent_task:${secondTurn.task_id}`,
          limit: 20
        })
      };
    });

    const stageEvents = evidence.projectEvents.filter((event) => event.kind === "project.stage_advanced");
    expect(stageEvents).toHaveLength(1);
    expect(stageEvents[0]).toMatchObject({
      actorType: "user",
      actorId: me.user.id,
      traceId: advanceTraceId,
      payload: { user_decision_id: stageDecisionId, from_status: "INSPIRATION", to_status: "OUTLINE" }
    });

    expect(evidence.firstDirectorUsage).toHaveLength(1);
    expect(evidence.secondDirectorUsage).toHaveLength(1);
    expect(evidence.writerUsage).toHaveLength(1);
    expect(evidence.reviewerUsage).toHaveLength(1);
    expect(evidence.firstDirectorUsage[0]).toMatchObject({
      status: "succeeded",
      taskId: firstTurn.task_id,
      taskKind: "director_inspiration",
      projectId: project.id,
      chapterId: null,
      traceId: firstTurnTraceId
    });
    expect(evidence.secondDirectorUsage[0]).toMatchObject({
      status: "succeeded",
      taskId: secondTurn.task_id,
      taskKind: "director_inspiration",
      projectId: project.id,
      chapterId: null,
      traceId: secondTurnTraceId
    });
    expect(evidence.writerUsage[0]).toMatchObject({
      status: "succeeded",
      taskId: done.task_id,
      taskKind: "writer_chapter_draft",
      projectId: project.id,
      chapterId: chapter.id,
      traceId: writerTraceId
    });
    expect(evidence.reviewerUsage[0]).toMatchObject({
      status: "succeeded",
      taskId: evidence.reviewerTaskId,
      taskKind: "chapter_review",
      projectId: project.id,
      chapterId: chapter.id,
      traceId: reviewTraceId
    });

    for (const directorEvents of [evidence.firstDirectorEvents, evidence.secondDirectorEvents]) {
      expect(directorEvents.map((event) => event.kind).toSorted()).toEqual(
        ["agent.task_completed", "agent.task_started", "llm.stream_completed"].toSorted()
      );
    }
    for (const turn of [
      { traceEvents: evidence.firstDirectorTraceEvents, result: firstTurn },
      { traceEvents: evidence.secondDirectorTraceEvents, result: secondTurn }
    ]) {
      const { traceEvents, result } = turn;
      expect(traceEvents.map((event) => event.kind).toSorted()).toEqual(
        [
          "agent.task_completed",
          "agent.task_started",
          "conversation.message_added",
          "conversation.message_added",
          "llm.stream_completed"
        ].toSorted()
      );
      for (const kind of ["agent.task_started", "llm.stream_completed", "agent.task_completed"] as const) {
        const event = traceEvents.find((candidate) => candidate.kind === kind);
        expect(event).toMatchObject({ actorType: "director", actorId: me.user.id });
        if (event === undefined) throw new Error(`Director trace 缺少 ${kind}`);
        expect(payloadString(event.payload, "task_id")).toBe(result.task_id);
      }
      const messageEvents = traceEvents.filter((event) => event.kind === "conversation.message_added");
      expect(messageEvents).toHaveLength(2);
      const userEvent = messageEvents.find((event) => event.actorType === "user");
      const directorEvent = messageEvents.find((event) => event.actorType === "director");
      expect(userEvent).toMatchObject({
        actorId: me.user.id,
        payload: {
          message_id: result.user_message.id,
          client_message_id: result.user_message.id,
          task_id: result.task_id
        }
      });
      expect(directorEvent).toMatchObject({
        actorId: me.user.id,
        payload: {
          message_id: result.assistant_message.id,
          reply_to_message_id: result.user_message.id,
          task_id: result.task_id
        }
      });
    }

    const writerGeneratedEvents = evidence.writerTraceEvents.filter(
      (event) => event.kind === "chapter.generated"
    );
    const writerCompletedEvents = evidence.writerTraceEvents.filter(
      (event) => event.kind === "llm.stream_completed"
    );
    expect(writerGeneratedEvents).toHaveLength(1);
    expect(writerCompletedEvents).toHaveLength(1);
    expect(writerGeneratedEvents[0]).toMatchObject({
      actorType: "writer",
      gitRef: writerGitRef,
      payload: {
        task_id: done.task_id,
        git_ref: writerGitRef,
        rule_id: rule.id,
        rule_revision: rule.revision
      }
    });
    expect(writerCompletedEvents[0]).toMatchObject({
      actorType: "writer",
      gitRef: writerGitRef,
      payload: {
        task_id: done.task_id,
        usage_event_ids: [evidence.writerUsage[0]?.id],
        completion_status: "succeeded"
      }
    });

    expect(evidence.reviewTraceEvents.map((event) => event.kind).toSorted()).toEqual(
      [
        "agent.task_completed",
        "agent.task_started",
        "chapter.status_changed",
        "llm.stream_completed",
        "review.report_created"
      ].toSorted()
    );
    for (const kind of ["agent.task_started", "llm.stream_completed", "agent.task_completed"] as const) {
      const event = evidence.reviewTraceEvents.find((candidate) => candidate.kind === kind);
      expect(event).toBeDefined();
      if (event === undefined) throw new Error(`Reviewer trace 缺少 ${kind}`);
      expect(payloadString(event.payload, "task_id")).toBe(evidence.reviewerTaskId);
    }
    const reviewerCompletedEvent = evidence.reviewTraceEvents.find(
      (event) => event.kind === "llm.stream_completed"
    );
    expect(reviewerCompletedEvent?.payload).toMatchObject({
      usage_event_ids: [evidence.reviewerUsage[0]?.id],
      completion_status: "succeeded"
    });
    expect(evidence.decisionTraceEvents.map((event) => event.kind).toSorted()).toEqual(
      ["chapter.approved", "chapter.status_changed", "review.user_decided"].toSorted()
    );
    expect(evidence.staleDecisionTraceEvents).toEqual([]);

    expect(evidence.reports).toHaveLength(1);
    expect(evidence.reports[0]).toMatchObject({
      id: review.id,
      chapterId: chapter.id,
      reviewedChapterRevision: writerChapterRevision,
      reviewedGitRef: writerGitRef,
      conclusion: "must_revise"
    });
    expect(evidence.registeredVersion?.id).toBeDefined();
    expect(evidence.currentChapter).toMatchObject({
      currentVersionId: evidence.registeredVersion?.id,
      id: chapter.id,
      status: "APPROVED",
      revision: writerChapterRevision + 2,
      gitRef: writerGitRef
    });

    const orderedChapterEvents = evidence.chapterEvents.toSorted(
      (left, right) => left.streamRevision - right.streamRevision
    );
    expect(
      orderedChapterEvents.filter((event) => event.kind.startsWith("review.")).map((event) => event.kind)
    ).toEqual(["review.auto_requested", "review.report_created", "review.user_decided"]);
    const transitions = orderedChapterEvents
      .filter((event) => event.kind === "chapter.status_changed")
      .map((event) => statusTransition(event.payload));
    expect(transitions).toEqual([
      { from: "BACKLOG", to: "DRAFTING" },
      { from: "DRAFTING", to: "DRAFTING" },
      { from: "DRAFTING", to: "REVIEWING" },
      { from: "REVIEWING", to: "USER_REVIEW" },
      { from: "USER_REVIEW", to: "APPROVED" }
    ]);

    const generatedIndex = orderedChapterEvents.findIndex((event) => event.kind === "chapter.generated");
    const reportCreatedIndex = orderedChapterEvents.findIndex(
      (event) => event.kind === "review.report_created"
    );
    const userDecidedIndex = orderedChapterEvents.findIndex((event) => event.kind === "review.user_decided");
    const approvedIndex = orderedChapterEvents.findIndex((event) => event.kind === "chapter.approved");
    expect(generatedIndex).toBeGreaterThanOrEqual(0);
    expect(reportCreatedIndex).toBeGreaterThan(generatedIndex);
    expect(userDecidedIndex).toBeGreaterThan(reportCreatedIndex);
    expect(approvedIndex).toBeGreaterThan(userDecidedIndex);

    const reportCreated = orderedChapterEvents[reportCreatedIndex];
    const userDecided = orderedChapterEvents[userDecidedIndex];
    const approved = orderedChapterEvents[approvedIndex];
    if (reportCreated === undefined || userDecided === undefined || approved === undefined) {
      throw new Error("Track B e2e 关键审核事件缺失");
    }
    expect(reportCreated).toMatchObject({
      actorType: "reviewer",
      payload: {
        report_id: review.id,
        chapter_id: chapter.id,
        reviewed_chapter_revision: writerChapterRevision,
        reviewed_git_ref: writerGitRef
      }
    });
    expect(userDecided).toMatchObject({
      actorType: "user",
      actorId: me.user.id,
      payload: {
        review_report_id: review.id,
        decision: "APPROVED",
        before_chapter_revision: writerChapterRevision + 1,
        after_chapter_revision: writerChapterRevision + 2
      }
    });
    expect(approved).toMatchObject({
      actorType: "user",
      actorId: me.user.id,
      causeEventId: userDecided.eventId,
      payload: { review_report_id: review.id }
    });
    const decidedStatusEvent = orderedChapterEvents.find(
      (event) =>
        event.kind === "chapter.status_changed" && statusTransition(event.payload).from === "USER_REVIEW"
    );
    expect(decidedStatusEvent).toMatchObject({
      actorType: "user",
      actorId: me.user.id,
      causeEventId: userDecided.eventId
    });

    const released = await container.chapterStreamLeaseService.acquire(me.tenant.id, chapter.id);
    expect(released.acquired).toBe(true);
    if (released.acquired) await container.chapterStreamLeaseService.release(released.lease);

    const directorReleased = await container.directorMainTurnLeaseService.acquire(
      me.tenant.id,
      beforeAdvance.conversation.id
    );
    expect(directorReleased.acquired).toBe(true);
    if (directorReleased.acquired) {
      await container.directorMainTurnLeaseService.release(directorReleased.lease);
    }
  });

  it("组合根启动失败回收数据库连接；关闭失败仍按顺序释放全部资源并上报", async () => {
    const countConnections = async (applicationName = "nm-system"): Promise<number> => {
      const rows = await container.dbClient.system<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where usename = current_user and application_name = ${applicationName}
      `;
      return rows[0]?.count ?? 0;
    };
    const before = await countConnections();
    await expect(buildContainer(config, { ...process.env, GITEA_BASE_URL: "invalid-url" })).rejects.toThrow();
    await vi.waitFor(async () => {
      expect(await countConnections()).toBe(before);
    });

    const beforeScanConnections = await countConnections("nm-auto-review");
    const local = await buildContainer(config, process.env);
    await vi.waitFor(async () => {
      expect(await countConnections("nm-auto-review")).toBe(beforeScanConnections + 1);
    });
    const order: string[] = [];
    const coordinatorClose = local.autoReviewCoordinator.close.bind(local.autoReviewCoordinator);
    const reviewerClose = local.reviewerService.close.bind(local.reviewerService);
    const writerClose = local.writerGenerationService.close.bind(local.writerGenerationService);
    const databaseClose = local.dbClient.close.bind(local.dbClient);
    vi.spyOn(local.autoReviewCoordinator, "close").mockImplementation(() => {
      order.push("coordinator");
      return coordinatorClose();
    });
    vi.spyOn(local.reviewerService, "close").mockImplementation(() => {
      order.push("reviewer");
      return reviewerClose();
    });
    vi.spyOn(local.writerGenerationService, "close").mockImplementation(async () => {
      await writerClose();
      throw new Error("injected writer close failure");
    });
    vi.spyOn(local.dbClient, "close").mockImplementation(() => {
      order.push("database");
      return databaseClose();
    });
    await expect(local.close()).rejects.toThrow("injected writer close failure");
    expect(order).toEqual(["coordinator", "reviewer", "database"]);
    await vi.waitFor(async () => {
      expect(await countConnections()).toBe(before);
      expect(await countConnections("nm-auto-review")).toBe(beforeScanConnections);
    });
  });
});
