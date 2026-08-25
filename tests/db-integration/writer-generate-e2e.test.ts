/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以生产组合根和真实 PostgreSQL、Valkey、Gitea 验证 Writer mock 单章生成纵切。
 */

import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  ProjectResourceSchema,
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

function writeHeaders(session: Readonly<LoginSession>, operationType: string): Record<string, string> {
  return {
    cookie: session.cookie,
    "content-type": "application/json",
    "idempotency-key": `${operationType}:${createUuidV7()}`,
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

describe.skipIf(!giteaConfigured)("#101 Writer mock API 真依赖 e2e", () => {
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
      ruleService: container.ruleService,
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

  it("登录 → 建项目/章节/Rule → SSE 生成 → 计量/事件/Gitea/章节终态闭环", async () => {
    const session = await login();
    const meResponse = await app.request("/api/v1/auth/me", { headers: { cookie: session.cookie } });
    expect(meResponse.status).toBe(200);
    const me = await readData(meResponse, AuthMeResponseSchema);

    const projectResponse = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(session, "project.create"),
      body: JSON.stringify({
        title: `Writer E2E ${createUuidV7()}`,
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      })
    });
    expect(projectResponse.status).toBe(201);
    const project = await readData(projectResponse, ProjectResourceSchema);
    createdRepos.push(project.id);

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
    const rule = await readData(ruleResponse, RuleResourceSchema);
    expect(rule.volume_id).toBe(chapter.volume_id);

    const generateResponse = await app.request(`/api/v1/chapters/${chapter.id}/generate`, {
      method: "POST",
      headers: {
        ...writeHeaders(session, "chapter.generate"),
        accept: "text/event-stream",
        "x-trace-id": createUuidV7()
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

    const currentResponse = await app.request(`/api/v1/chapters/${chapter.id}?include_content=true`, {
      headers: { cookie: session.cookie }
    });
    expect(currentResponse.status).toBe(200);
    const current = await readData(currentResponse, ChapterResourceSchema);
    expect(current).toMatchObject({
      status: "REVIEWING",
      draft_substate: "done",
      git_ref: done.payload.git_ref,
      revision: done.payload.chapter_revision
    });
    expect(current.content_markdown).toContain("主人公停在门前");

    const ctx: TenantContext = { tenantId: me.tenant.id, userId: me.user.id, userName: me.user.name };
    const tx = createPgTransactions({ client: container.dbClient, buildTenantDb, buildSystemDb });
    const evidence = await tx.withTenantTransaction(ctx, async (db) => ({
      events: await db.eventStore.list({
        entityRef: { kind: "chapter", id: chapter.id },
        limit: 50
      }),
      usage: await db.usage.listTaskUsage(done.task_id, chapter.id)
    }));
    expect(evidence.events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["chapter.status_changed", "llm.stream_completed", "chapter.generated"])
    );
    expect(evidence.usage).toHaveLength(1);
    expect(evidence.usage[0]).toMatchObject({ status: "succeeded", taskId: done.task_id });

    const released = await container.chapterStreamLeaseService.acquire(me.tenant.id, chapter.id);
    expect(released.acquired).toBe(true);
    if (released.acquired) await container.chapterStreamLeaseService.release(released.lease);
  });
});
