/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以实际章节服务、Hono 和隔离 PostgreSQL 验证详情与草稿读写边界。
 */

import { createUnexpectedMaterialService } from "../helpers/chapter-service.ts";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createChapterService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  type ChapterService,
  type DbClient,
  type GitContentStore,
  type TenantContext,
  type WithSystemTransaction,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import { AuthMeResponseSchema, createUuidV7 } from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import {
  chapterRecordToResource,
  draftDiscardToResponse,
  toChapterConflictCurrent
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { createChapterRoutes } from "../../apps/api/src/routes/chapters.ts";
import { createProjectRoutes } from "../../apps/api/src/routes/projects.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { CHAPTER_LIST_PAGE_SIZE } from "../../apps/web/src/api/query-options.ts";
import { fetchChapterListPage } from "../../apps/web/src/features/chapters/api.ts";
import { submitChapterCreate } from "../../apps/web/src/features/chapters/create-api.ts";
import { fetchChapterDetail } from "../../apps/web/src/features/chapters/detail-api.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";

let client: DbClient;
let withSystemTransaction: WithSystemTransaction;
let withTenantTransaction: WithTenantTransaction;
let chapterService: ChapterService;
const gitRead = vi.fn<GitContentStore["getFile"]>(() =>
  Promise.resolve({ content: "隔离测试正文", blobSha: "b".repeat(40), lastCommitSha: "a".repeat(40) })
);
const unexpected = (): Promise<never> => Promise.reject(new Error("章节测试不应调用此端口"));
const unexpectedSync = (): never => {
  throw new Error("章节测试不应调用此映射");
};

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withSystemTransaction = transactions.withSystemTransaction;
  withTenantTransaction = transactions.withTenantTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction });
  chapterService = createChapterService({
    withTenantTransaction,
    withIdempotentUnitOfWork,
    gitContentStore: { getFile: gitRead, commitFile: unexpected },
    gitHistoryReader: { listCommits: unexpected },
    contentSafetyService: { check: unexpected },
    toChapterSnapshot: chapterRecordToResource,
    toDraftDiscardSnapshot: draftDiscardToResponse,
    toChapterReviewDecisionSnapshot: unexpectedSync,
    toChapterVersionSnapshot: unexpectedSync,
    toChapterConflictCurrent,
    toRuleConflictCurrent: unexpectedSync
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  await client.close();
});

describe("Chapter 详情与草稿 Hono + PG", () => {
  it("元数据零 Git 读取，正文模式访问指定 ref；不存在、软删除和跨租户均为 404", async () => {
    const userId = createUuidV7();
    const otherUserId = createUuidV7();
    const tenantId = createUuidV7();
    const otherTenantId = createUuidV7();
    const projectId = createUuidV7();
    const secondProjectId = createUuidV7();
    const volumeId = createUuidV7();
    const secondVolumeId = createUuidV7();
    const chapterId = createUuidV7();
    const noRefId = createUuidV7();
    const deletedId = createUuidV7();
    const otherProjectChapterId = createUuidV7();
    const ctx: TenantContext = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@chapter-detail.test`}), (${otherUserId}, ${`${otherUserId}@chapter-detail.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'chapters', ${userId}), (${otherTenantId}, 'other', ${otherUserId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner'), (${otherTenantId}, ${otherUserId}, 'owner')`;
    await withTenantTransaction(ctx, async (db) => {
      for (const [id, volume] of [
        [projectId, volumeId],
        [secondProjectId, secondVolumeId]
      ] as const) {
        await db.projects.insertProject({
          id,
          tenantId,
          title: `detail-${id}`,
          templateId: "xuanhuan",
          guidanceLevel: "balanced",
          autoAdvance: false,
          monthlyCostLimitMicrounits: 0,
          gitRepoPath: `repos/${id}`
        });
        await db.volumes.insertVolume({
          id: volume,
          tenantId,
          projectId: id,
          volumeNumber: 1,
          title: "第一卷",
          goal: "",
          conflict: "",
          climax: "",
          hook: "",
          chapterRange: "[1,100001)",
          relatedPlotlines: [],
          metadata: {}
        });
      }
      for (const [id, number] of [
        [chapterId, 1],
        [noRefId, 2],
        [deletedId, 3]
      ] as const) {
        await db.chapters.insertChapter({
          id,
          tenantId,
          projectId,
          volumeId,
          chapterNumber: number,
          title: `章节 ${number}`
        });
      }
      await db.chapters.insertChapter({
        id: otherProjectChapterId,
        tenantId,
        projectId: secondProjectId,
        volumeId: secondVolumeId,
        chapterNumber: 1,
        title: "另一项目"
      });
    });
    await client.system`update chapters set git_ref = ${"a".repeat(40)} where id = ${chapterId}`;
    await client.system`update chapters set deleted_at = now() where id = ${deletedId}`;
    let requestTenant = ctx;
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("tenantContext", requestTenant);
      c.set("requestContext", { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() });
      c.set("logger", rootLogger);
      await next();
    });
    // 本夹具仅调用 GET 详情；其它 feature service 不参与请求。
    app.route(
      "/api/v1/chapters",
      createChapterRoutes({ chapterService } as unknown as Parameters<typeof createChapterRoutes>[0])
    );
    app.onError(onError);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => app.request(input, init));
    const context = { signal: new AbortController().signal, traceId: createUuidV7() };
    try {
      const metadata = await fetchChapterDetail({ chapter_id: chapterId, include_content: "false" }, context);
      expect(metadata).toMatchObject({ id: chapterId, project_id: projectId, git_ref: "a".repeat(40) });
      expect(metadata.content_markdown).toBeUndefined();
      expect(gitRead).not.toHaveBeenCalled();
      const other = await fetchChapterDetail(
        { chapter_id: otherProjectChapterId, include_content: "false" },
        context
      );
      expect(other.project_id).toBe(secondProjectId);
      expect(gitRead).not.toHaveBeenCalled();
      const content = await fetchChapterDetail({ chapter_id: chapterId, include_content: "true" }, context);
      expect(content.content_markdown).toBe("隔离测试正文");
      expect(gitRead).toHaveBeenCalledOnce();
      expect(gitRead.mock.calls[0]?.[2]).toBe("a".repeat(40));
      await expect(
        fetchChapterDetail({ chapter_id: noRefId, include_content: "true" }, context)
      ).rejects.toMatchObject({ errorCode: "gitea.version_not_found", httpStatus: 404 });
      expect(gitRead).toHaveBeenCalledOnce();
      for (const missing of [deletedId, createUuidV7()]) {
        await expect(
          fetchChapterDetail({ chapter_id: missing, include_content: "false" }, context)
        ).rejects.toMatchObject({ errorCode: "chapter.not_found", httpStatus: 404 });
      }
      requestTenant = { tenantId: otherTenantId, userId: otherUserId };
      await expect(
        fetchChapterDetail({ chapter_id: chapterId, include_content: "false" }, context)
      ).rejects.toMatchObject({ errorCode: "chapter.not_found", httpStatus: 404 });
      expect(gitRead).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("空列表经创建和同键重放进入精确详情，数据库只出现一章", async () => {
    const userId = createUuidV7();
    const tenantId = createUuidV7();
    const projectId = createUuidV7();
    const volumeId = createUuidV7();
    const ctx: TenantContext = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@chapter-flow.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'flow', ${userId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner')`;
    await withTenantTransaction(ctx, async (db) => {
      await db.projects.insertProject({
        id: projectId,
        tenantId,
        title: `flow-${projectId}`,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false,
        monthlyCostLimitMicrounits: 0,
        gitRepoPath: `repos/${projectId}`
      });
      await db.volumes.insertVolume({
        id: volumeId,
        tenantId,
        projectId,
        volumeNumber: 1,
        title: "第一卷",
        goal: "",
        conflict: "",
        climax: "",
        hook: "",
        chapterRange: "[1,100001)",
        relatedPlotlines: [],
        metadata: {}
      });
    });
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("tenantContext", ctx);
      c.set("requestContext", { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() });
      c.set("logger", rootLogger);
      await next();
    });
    app.route(
      "/api/v1/projects",
      createProjectRoutes({
        chapterService,
        outlineService: createUnexpectedOutlineService(),
        projectService: {
          createProject: unexpected,
          listProjects: unexpected,
          getProject: unexpected,
          patchProject: unexpected,
          deleteProject: unexpected
        },
        ruleService: { createRule: unexpected, listRules: unexpected, patchRule: unexpected }
      })
    );
    app.route(
      "/api/v1/chapters",
      createChapterRoutes({ chapterService } as unknown as Parameters<typeof createChapterRoutes>[0])
    );
    app.onError(onError);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input === "/api/auth/csrf")
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: { csrf_token: "csrf-test" },
              meta: { request_id: createUuidV7(), trace_id: createUuidV7() }
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          )
        );
      return app.request(input, init);
    });
    const context = { signal: new AbortController().signal, traceId: createUuidV7() };
    const list = { project_id: projectId, limit: CHAPTER_LIST_PAGE_SIZE } as const;
    const body = { chapter_number: 1, title: "第一章", volume_id: null, rule_id: null } as const;
    const identity = { idempotencyKey: createIdempotencyKey("chapter.create"), traceId: createUuidV7() };
    gitRead.mockClear();
    try {
      expect((await fetchChapterListPage(list, context)).items).toEqual([]);
      const created = await submitChapterCreate(projectId, body, identity, () => undefined);
      const replay = await submitChapterCreate(projectId, body, identity, () => undefined);
      expect(replay.id).toBe(created.id);
      const rows = await fetchChapterListPage(list, context);
      expect(rows.items).toHaveLength(1);
      expect(rows.items[0]?.id).toBe(created.id);
      const detail = await fetchChapterDetail({ chapter_id: created.id, include_content: "false" }, context);
      expect(detail).toMatchObject({
        id: created.id,
        project_id: projectId,
        volume_id: volumeId,
        title: "第一章"
      });
      expect(detail.content_markdown).toBeUndefined();
      expect(gitRead).not.toHaveBeenCalled();
      const rowsInDatabase =
        await client.system`select count(*)::int as count from chapters where project_id = ${projectId} and deleted_at is null`;
      expect(rowsInDatabase[0]?.["count"]).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  async function authenticatedChapterProject() {
    const email = `chapter-flow-${createUuidV7()}@test.local`;
    const password = "chapter-flow-test-password";
    const config = loadAppConfig({
      NODE_ENV: "test",
      AUTH_DEV_CREDENTIALS_ENABLED: "true",
      DEV_AUTH_EMAIL: email,
      DEV_AUTH_PASSWORD: password,
      DEV_AUTH_NAME: "章节链路测试"
    });
    const authService = createAuthService({ withSystemTransaction, sessionTtlMs: config.session.ttlMs });
    const app = createApp({
      materialService: createUnexpectedMaterialService(),
      authService,
      chapterService,
      projectService: {
        createProject: unexpected,
        listProjects: unexpected,
        getProject: unexpected,
        patchProject: unexpected,
        deleteProject: unexpected
      },
      ruleService: { createRule: unexpected, listRules: unexpected, patchRule: unexpected },
      outlineService: createUnexpectedOutlineService(),
      directorService: {
        getWriting: unexpected,
        listMessages: unexpected,
        createMessage: unexpected,
        advanceStage: unexpected,
        close: () => Promise.resolve()
      },
      directorSideService: createUnexpectedDirectorSideService(),
      writerGenerationService: { startGeneration: unexpected, close: () => Promise.resolve() },
      reviewerService: createUnexpectedReviewerService(),
      config
    });
    expect((await app.request("/api/v1/auth/me")).status).toBe(401);
    const startSession = async () => {
      const login = await app.request("/api/auth/dev-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      expect(login.status).toBe(200);
      const cookie = (name: string): string => {
        const header = login.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
        const pair = header?.split(";")[0];
        if (pair === undefined || pair === `${name}=`) throw new Error("登录未设置所需 cookie");
        return pair;
      };
      const cookies = `${cookie(config.session.cookieName)}; ${cookie(config.session.csrfCookieName)}`;
      const csrf = cookie(config.session.csrfCookieName).slice(config.session.csrfCookieName.length + 1);
      return { cookies, csrf };
    };
    const { cookies, csrf } = await startSession();
    const meResponse = await app.request("/api/v1/auth/me", { headers: { cookie: cookies } });
    expect(meResponse.status).toBe(200);
    const envelope: unknown = await meResponse.json();
    if (typeof envelope !== "object" || envelope === null || !("data" in envelope))
      throw new Error("auth/me 响应缺少 data");
    const me = AuthMeResponseSchema.parse(envelope.data);
    const ctx: TenantContext = { tenantId: me.tenant.id, userId: me.user.id };
    const projectId = createUuidV7();
    const volumeId = createUuidV7();
    await withTenantTransaction(ctx, async (db) => {
      await db.projects.insertProject({
        id: projectId,
        tenantId: ctx.tenantId,
        title: `authenticated-flow-${projectId}`,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false,
        monthlyCostLimitMicrounits: 0,
        gitRepoPath: `repos/${projectId}`
      });
      await db.volumes.insertVolume({
        id: volumeId,
        tenantId: ctx.tenantId,
        projectId,
        volumeNumber: 1,
        title: "第一卷",
        goal: "",
        conflict: "",
        climax: "",
        hook: "",
        chapterRange: "[1,100001)",
        relatedPlotlines: [],
        metadata: {}
      });
    });
    return { app, cookies, csrf, ctx, projectId, volumeId, startSession };
  }

  it("#203 七种工作流状态均可读完整草稿，普通详情隐藏正文，读取无持久副作用", async () => {
    const { app, cookies, ctx, projectId, volumeId } = await authenticatedChapterProject();
    const chapterId = createUuidV7();
    const session = createUuidV7();
    const updatedAt = "2026-04-03T02:01:00.123Z";
    const text = "𠮷\r\n文".repeat(100_000);
    await withTenantTransaction(ctx, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId: ctx.tenantId,
        projectId,
        volumeId,
        chapterNumber: 1,
        title: "草稿读取"
      })
    );
    const base = `/api/v1/chapters/${chapterId}`;
    const path = base + "/draft";
    const headers = { cookie: cookies };
    const facts = async () => client.system`SELECT
      (SELECT count(*)::int FROM event_store WHERE tenant_id=${ctx.tenantId}) AS events,
      (SELECT count(*)::int FROM idempotency_keys WHERE tenant_id=${ctx.tenantId}) AS snapshots`;
    const draft = async () => {
      const rowVersion = () =>
        client.system`SELECT xmin::text AS version FROM chapters WHERE id=${chapterId}`;
      const beforeRead = await rowVersion();
      const res = await app.request(path, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await rowVersion()).toEqual(beforeRead);
      const envelope: unknown = await res.json();
      if (typeof envelope !== "object" || envelope === null || !("data" in envelope))
        throw new Error("草稿响应缺少 data");
      return envelope.data;
    };
    gitRead.mockClear();
    const before = await facts();
    expect((await app.request(path)).status).toBe(401);
    expect(await draft()).toEqual({
      chapter_id: chapterId,
      draft_content_temp: null,
      draft_base_chapter_revision: null,
      draft_base_git_ref: null,
      draft_revision: 1,
      draft_session_id: null,
      draft_updated_at: null,
      has_unpublished_draft: false
    });
    const states = [
      "BACKLOG",
      "DRAFTING",
      "REVIEWING",
      "USER_REVIEW",
      "APPROVED",
      "REVISING",
      "BLOCKED"
    ] as const;
    for (const [index, status] of states.entries()) {
      const content = index === 0 ? "" : text;
      await client.system`UPDATE chapters SET status=${status}, draft_substate=${status === "DRAFTING" ? "paused" : null},
        draft_content_temp=${content},draft_session_id=${session},draft_updated_at=${updatedAt},draft_revision=${index + 2}
        WHERE id=${chapterId}`;
      expect(await draft()).toEqual({
        chapter_id: chapterId,
        draft_content_temp: content,
        draft_base_chapter_revision: null,
        draft_base_git_ref: null,
        draft_revision: index + 2,
        draft_session_id: session,
        draft_updated_at: updatedAt,
        has_unpublished_draft: true
      });
    }
    const metadata = await app.request(base + "?include_content=false", { headers });
    expect(metadata.status).toBe(200);
    const serialized = await metadata.text();
    expect(serialized).toContain('"has_unpublished_draft":true');
    expect(serialized).not.toContain("draft_session_id");
    expect(serialized).not.toContain("draft_content_temp");
    expect(serialized).not.toContain("𠮷");
    expect(serialized.length).toBeLessThan(4096);
    expect(await facts()).toEqual(before);
    expect(gitRead).not.toHaveBeenCalled();
  });

  it("#203 无法看见的项目、章节、其它租户和随机 ID 都只返回 chapter.not_found", async () => {
    const owner = await authenticatedChapterProject();
    const other = await authenticatedChapterProject();
    const chapterId = createUuidV7();
    await withTenantTransaction(owner.ctx, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId: owner.ctx.tenantId,
        projectId: owner.projectId,
        volumeId: owner.volumeId,
        chapterNumber: 1,
        title: "仅本人"
      })
    );
    await client.system`UPDATE chapters SET draft_content_temp='不可外露',draft_session_id=${createUuidV7()},draft_updated_at=now() WHERE id=${chapterId}`;
    const missing = async (viewer: typeof owner, id: string) => {
      const res = await viewer.app.request(`/api/v1/chapters/${id}/draft`, {
        headers: { cookie: viewer.cookies }
      });
      expect(res.status).toBe(404);
      const error: unknown = await res.json();
      expect(error).toMatchObject({ error_code: "chapter.not_found", params: { chapter_id: id } });
      expect(JSON.stringify(error)).not.toContain("不可外露");
    };
    await missing(other, chapterId);
    await missing(owner, createUuidV7());
    await client.system`UPDATE projects SET deleted_at=now() WHERE id=${owner.projectId}`;
    await missing(owner, chapterId);
    await client.system`UPDATE projects SET deleted_at=null WHERE id=${owner.projectId}`;
    await client.system`UPDATE chapters SET deleted_at=now() WHERE id=${chapterId}`;
    await missing(owner, chapterId);
  });

  type Viewer = Awaited<ReturnType<typeof authenticatedChapterProject>>;

  async function prepareDraft(owner: Viewer, status: "APPROVED" | "USER_REVIEW") {
    const { ctx, projectId, volumeId } = owner;
    const chapterId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId: ctx.tenantId,
        projectId,
        volumeId,
        chapterNumber: 1,
        title: "待丢弃草稿"
      })
    );
    await client.system`UPDATE chapters SET status=${status}, git_ref=${"c".repeat(40)} WHERE id=${chapterId}`;
    const path = `/api/v1/chapters/${chapterId}/draft`;
    const headers = { cookie: owner.cookies, "content-type": "application/json", "X-CSRF-Token": owner.csrf };
    async function save(content: string, revision: number) {
      const session = createUuidV7();
      const res = await owner.app.request(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          chapter_revision: 1,
          base_git_ref: "c".repeat(40),
          draft_revision: revision,
          draft_content_temp: content,
          draft_session_id: session,
          client_updated_at: "2026-04-03T02:01:00.000Z"
        })
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: { draft_revision: revision + 1, sync_status: "saved_to_l2" }
      });
      const read = await owner.app.request(path, { headers });
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toBe("no-store");
      expect(await read.json()).toMatchObject({
        data: {
          chapter_id: chapterId,
          draft_revision: revision + 1,
          draft_content_temp: content,
          draft_session_id: session,
          has_unpublished_draft: true
        }
      });
      return session;
    }
    return { chapterId, save, row: () => chapterService.getChapter(ctx, chapterId) };
  }

  function discard(
    viewer: Viewer,
    chapterId: string,
    draftRevision: number,
    key = createIdempotencyKey("chapter.draft.discard"),
    trace = createUuidV7()
  ) {
    return viewer.app.request(`/api/v1/chapters/${chapterId}/draft/discard`, {
      method: "POST",
      headers: {
        cookie: viewer.cookies,
        "content-type": "application/json",
        "X-CSRF-Token": viewer.csrf,
        "Idempotency-Key": key,
        "X-Trace-Id": trace
      },
      body: JSON.stringify({ draft_revision: draftRevision })
    });
  }

  it.each([
    ["USER_REVIEW", "正文\n第二段"],
    ["APPROVED", ""]
  ] as const)(
    "#204 %s 保存、读取、丢弃与空状态 no-op 均可精确重放，不删除之后的新草稿",
    async (status, content) => {
      const owner = await authenticatedChapterProject();
      const { ctx, projectId } = owner;
      const { chapterId, save, row } = await prepareDraft(owner, status);
      const session = await save(content, 1);
      const before = await row();
      const key = createIdempotencyKey("chapter.draft.discard");
      const trace = createUuidV7();
      const cleared = {
        chapter_id: chapterId,
        draft_revision: 3,
        discarded: true,
        has_unpublished_draft: false
      };
      const empty = { ...cleared, discarded: false };
      const success = async (
        revision: number,
        identity: ReturnType<typeof createIdempotencyKey>,
        data: typeof cleared
      ) => {
        const res = await discard(owner, chapterId, revision, identity, trace);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ data });
      };
      await success(2, key, cleared);
      expect(await row()).toEqual({
        ...before,
        draftRevision: 3,
        draftContentTemp: null,
        draftSources: null,
        draftSessionId: null,
        draftBaseChapterRevision: null,
        draftBaseGitRef: null,
        draftUpdatedAt: null
      });
      const version = () => client.system`SELECT xmin::text AS version FROM chapters WHERE id=${chapterId}`;
      const clearedVersion = await version();
      const noOpKey = createIdempotencyKey("chapter.draft.discard");
      await success(3, noOpKey, empty);
      expect(await version()).toEqual(clearedVersion);
      const snapshots =
        () => client.system`SELECT idempotency_key, response_status, response_body, resource_type,
        resource_id, status FROM idempotency_keys WHERE tenant_id=${ctx.tenantId} AND user_id=${ctx.userId}
        AND operation_type='chapter.draft.discard' AND status='succeeded' ORDER BY idempotency_key`;
      const expected = [
        [key, cleared],
        [noOpKey, empty]
      ] as const;
      const frozen = await snapshots();
      expect(frozen).toHaveLength(2);
      for (const [identity, data] of expected) {
        expect(frozen).toContainEqual({
          idempotency_key: identity,
          response_status: 200,
          response_body: data,
          resource_type: "chapter",
          resource_id: chapterId,
          status: "succeeded"
        });
      }
      const staleKey = createIdempotencyKey("chapter.draft.discard");
      const stale = async () => {
        const res = await discard(owner, chapterId, 2, staleKey);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          error_code: "chapter.draft_revision_conflict",
          current: {
            chapter_id: chapterId,
            draft_revision: 3,
            draft_content_temp: null,
            draft_base_chapter_revision: null,
            draft_base_git_ref: null,
            draft_updated_at: null,
            draft_session_id: null
          }
        });
      };
      await stale();
      for (const [id, revision] of [
        [chapterId, 3],
        [createUuidV7(), 2]
      ] as const) {
        const mismatch = await discard(owner, id, revision, key);
        expect(mismatch.status).toBe(409);
        expect(await mismatch.json()).toMatchObject({ error_code: "request.idempotency_conflict" });
      }
      expect(await version()).toEqual(clearedVersion);
      await save("后续草稿", 3);
      const newer = await row();
      await success(2, key, cleared);
      await success(3, noOpKey, empty);
      await stale();
      expect(await row()).toEqual(newer);
      expect(await snapshots()).toEqual(frozen);
      await withTenantTransaction(ctx, async (db) => {
        const target = { projectId, materialId: chapterId, kind: "manuscript" as const };
        const page = await db.materials.listHistory(target, { limit: 20 });
        const kept = page.items.filter((item) => item.operation === "before_discard");
        expect(kept).toHaveLength(1);
        const snap = kept[0]?.snapshotId;
        if (!snap) throw new Error("缺少准确丢弃前副本");
        expect(await db.materials.readSnapshot(target, snap)).toMatchObject({
          original: { content, draftSessionId: session, revision: 2 },
          sourceRanges: before.draftSources
        });
      });
      const events = await withTenantTransaction(ctx, (db) =>
        db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, limit: 10 })
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tenantId: ctx.tenantId,
        projectId,
        kind: "chapter.draft_discarded",
        traceId: trace,
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: chapterId }
      });
      expect(events[0]?.payload).toEqual({
        chapter_id: chapterId,
        before_draft_revision: 2,
        after_draft_revision: 3,
        draft_session_id: session
      });
    }
  );

  it.each(["unknown", "changed"] as const)(
    "#329 两个登录会话重读 %s 来源，确认也不能越过新版本",
    async (reason) => {
      const owner = await authenticatedChapterProject();
      const other = await authenticatedChapterProject();
      const { chapterId, save, row } = await prepareDraft(owner, "USER_REVIEW");
      const path = `/api/v1/chapters/${chapterId}/draft`;
      const oldRef = "c".repeat(40);
      const newRef = "b".repeat(40);
      const session = await save("", 1);
      // 模拟升级前的历史空稿或已换版的已知草稿。另一个会话只凭正常 GET 做裁决。
      if (reason === "unknown")
        await client.system`UPDATE chapters SET draft_base_chapter_revision=NULL, draft_base_git_ref=NULL WHERE id=${chapterId}`;
      await client.system`UPDATE chapters SET revision=2,git_ref=${newRef} WHERE id=${chapterId}`;
      const before = await row();
      const second = await owner.startSession();
      expect(second.cookies !== owner.cookies).toBe(true);
      const read = async () => {
        const response = await owner.app.request(path, { headers: { cookie: second.cookies } });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const envelope: unknown = await response.json();
        return envelope;
      };
      const current = {
        chapter_id: chapterId,
        draft_content_temp: "",
        draft_session_id: session,
        draft_revision: 2,
        draft_base_chapter_revision: reason === "unknown" ? null : 1,
        draft_base_git_ref: reason === "unknown" ? null : oldRef,
        draft_updated_at: before.draftUpdatedAt?.toISOString()
      };
      const snapshot = { data: { ...current, has_unpublished_draft: true } };
      expect(await read()).toMatchObject(snapshot);
      const input = {
        draft_content_temp: "设备二选择的正文",
        draft_session_id: createUuidV7(),
        draft_revision: 2,
        client_updated_at: "2026-05-26T00:00:00.000Z"
      };
      const offered = { ...input, chapter_revision: 2, base_git_ref: newRef };
      const patch = (body: object, viewer = second) =>
        owner.app.request(path, {
          method: "PATCH",
          headers: {
            cookie: viewer.cookies,
            "X-CSRF-Token": viewer.csrf,
            "content-type": "application/json"
          },
          body: JSON.stringify(body)
        });
      for (const obsolete of [
        input,
        { ...input, chapter_revision: 2 },
        { ...input, base_git_ref: newRef },
        { ...offered, adopt_current_base: false }
      ]) {
        const rejected = await patch(obsolete);
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({ error_code: "request.validation_failed" });
      }
      const foreign = await patch({ ...offered, adopt_current_base: true }, other);
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).not.toHaveProperty("current");
      for (const [fields, code] of [
        [{ draft_revision: 1, chapter_revision: 1, base_git_ref: oldRef }, "chapter.draft_revision_conflict"],
        [{ chapter_revision: 1, base_git_ref: oldRef }, "chapter.revision_conflict"],
        [{ base_git_ref: oldRef }, "chapter.git_ref_conflict"],
        [{}, "chapter.draft_base_conflict"]
      ] as const) {
        const res = await patch({ ...offered, ...fields });
        expect(res.status).toBe(409);
        const error: unknown = await res.json();
        expect(error).toMatchObject({ error_code: code });
        if (code === "chapter.draft_base_conflict")
          expect(error).toMatchObject({ current, params: { chapter_id: chapterId, reason } });
        else if (code === "chapter.draft_revision_conflict") expect(error).toMatchObject({ current });
        else expect(error).not.toHaveProperty("current.draft_content_temp");
        expect(await read()).toMatchObject(snapshot);
        expect(await row()).toEqual(before);
        expect.soft(res.headers.get("cache-control")).toBe("no-store");
      }

      const adopt = { ...offered, adopt_current_base: true };
      const first = await patch(adopt);
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        data: { draft_base_chapter_revision: 2, draft_base_git_ref: newRef, draft_revision: 3 }
      });
      const confirmed = await row();
      // 客户端未接到回执时，不允许相同的确认重复写入，也不允许另一会话持过期确认改写。
      for (const response of [
        await patch(adopt),
        await patch({ ...adopt, draft_content_temp: "迟到的确认" }, owner)
      ]) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error_code: "chapter.draft_revision_conflict",
          current: {
            draft_base_chapter_revision: 2,
            draft_base_git_ref: newRef,
            draft_content_temp: offered.draft_content_temp
          }
        });
      }
      expect(await row()).toEqual(confirmed);
      const normal = await patch({ ...offered, draft_revision: 3, draft_content_temp: "普通保存" });
      expect(normal.status).toBe(200);
      expect(await read()).toMatchObject({
        data: {
          draft_revision: 4,
          draft_content_temp: "普通保存",
          draft_base_chapter_revision: 2,
          draft_base_git_ref: newRef
        }
      });
      // 再次只改引用，旧确认和普通新参数都不能通过，采用标记不粘连。
      await client.system`UPDATE chapters SET git_ref=NULL WHERE id=${chapterId}`;
      const after = await row();
      expect(await (await patch({ ...adopt, draft_revision: 4 })).json()).toMatchObject({
        error_code: "chapter.git_ref_conflict"
      });
      expect(await (await patch({ ...offered, draft_revision: 4, base_git_ref: null })).json()).toMatchObject(
        { error_code: "chapter.draft_base_conflict", params: { reason: "changed" } }
      );
      expect(await row()).toEqual(after);
    }
  );

  it("#329 升级前冻结的 409 重放不补来源，正常 GET 独立提供当前稿", async () => {
    const owner = await authenticatedChapterProject();
    const { chapterId, save, row } = await prepareDraft(owner, "APPROVED");
    await save("旧稿", 1);
    const key = createIdempotencyKey("chapter.draft.discard");
    expect((await discard(owner, chapterId, 1, key)).status).toBe(409);
    // 保留真实请求摘要、资源、终态及其余错误字段，仅去掉当时尚不存在的字段。
    const [frozen] = await client.system<{ body: unknown }[]>`UPDATE idempotency_keys
      SET response_body=response_body #- '{current,draft_base_chapter_revision}' #- '{current,draft_base_git_ref}'
      WHERE tenant_id=${owner.ctx.tenantId} AND user_id=${owner.ctx.userId} AND idempotency_key=${key} AND status='failed_final'
      RETURNING response_body AS body`;
    expect(frozen?.body).toMatchObject({ current: { draft_content_temp: "旧稿", draft_revision: 2 } });
    await save("新稿", 2);
    const before = await row();
    const replay = await discard(owner, chapterId, 1, key);
    expect(replay.status).toBe(409);
    const error: unknown = await replay.json();
    if (!frozen || typeof frozen.body !== "object" || frozen.body === null) throw new Error("旧幂等快照缺失");
    expect(error).toMatchObject(frozen.body);
    expect(error).not.toHaveProperty("current.draft_base_chapter_revision");
    expect(error).not.toHaveProperty("current.draft_base_git_ref");
    const fresh = await owner.app.request(`/api/v1/chapters/${chapterId}/draft`, {
      headers: { cookie: owner.cookies }
    });
    expect(await fresh.json()).toMatchObject({
      data: {
        draft_content_temp: "新稿",
        draft_revision: 3,
        draft_base_chapter_revision: 1,
        draft_base_git_ref: "c".repeat(40)
      }
    });
    expect(await row()).toEqual(before);
    expect(replay.headers.get("cache-control")).toBe("no-store");
  });

  it("#329 真实权限和 409 快照：发布先核实主版本、引用、草稿版本，采用只属于 PATCH", async () => {
    const owner = await authenticatedChapterProject();
    const { chapterId, save, row } = await prepareDraft(owner, "APPROVED");
    await save("待确认", 1);
    const ref = "a".repeat(40);
    await client.system`UPDATE chapters SET revision=2,git_ref=${ref} WHERE id=${chapterId}`;
    const before = await row();
    const input = {
      chapter_revision: 2,
      base_git_ref: ref,
      draft_revision: 2,
      commit_message: "发布",
      submit_for_review: false
    };
    const post = (change: object, key = createIdempotencyKey("chapter.publish")) =>
      owner.app.request(`/api/v1/chapters/${chapterId}/publish`, {
        method: "POST",
        headers: {
          cookie: owner.cookies,
          "X-CSRF-Token": owner.csrf,
          "content-type": "application/json",
          "Idempotency-Key": key
        },
        body: JSON.stringify({ ...input, ...change })
      });
    expect((await post({ adopt_current_base: true })).status).toBe(400);
    for (const [change, code] of [
      [{ chapter_revision: 1, base_git_ref: null, draft_revision: 1 }, "chapter.revision_conflict"],
      [{ base_git_ref: null, draft_revision: 1 }, "chapter.git_ref_conflict"],
      [{ draft_revision: 1 }, "chapter.draft_revision_conflict"],
      [{}, "chapter.draft_base_conflict"]
    ] as const) {
      const key = createIdempotencyKey("chapter.publish");
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await post(change, key);
        expect(res.status).toBe(409);
        expect(res.headers.get("cache-control")).toBe("no-store");
        const response: unknown = await res.json();
        expect(response).toMatchObject({ error_code: code });
        if (code.startsWith("chapter.draft_"))
          expect(response).toMatchObject({
            current: {
              draft_base_chapter_revision: 1,
              draft_base_git_ref: "c".repeat(40),
              draft_content_temp: "待确认"
            }
          });
        else expect(response).not.toHaveProperty("current.draft_content_temp");
      }
    }
    expect(await row()).toEqual(before);
  });

  it("#329 项目不可见时，新发布不能在可见性检查前返回草稿或章节", async () => {
    const owner = await authenticatedChapterProject();
    const { chapterId, save } = await prepareDraft(owner, "USER_REVIEW");
    await save("受项目访问限制的原稿", 1);
    await client.system`UPDATE chapters SET revision=2 WHERE id=${chapterId}`;
    await client.system`UPDATE projects SET deleted_at=now() WHERE id=${owner.projectId}`;
    const check = async (path: "publish" | "revert", change: object) => {
      const res = await owner.app.request(`/api/v1/chapters/${chapterId}/${path}`, {
        method: "POST",
        headers: {
          cookie: owner.cookies,
          "X-CSRF-Token": owner.csrf,
          "content-type": "application/json",
          "Idempotency-Key": createIdempotencyKey(`chapter.${path}`)
        },
        body: JSON.stringify({
          chapter_revision: 2,
          commit_message: "操作",
          submit_for_review: false,
          ...change
        })
      });
      expect.soft(res.status).toBe(404);
      const body: unknown = await res.json();
      expect.soft(body).toMatchObject({ error_code: "chapter.not_found" });
      expect.soft(body).not.toHaveProperty("current");
    };
    const original = { draft_revision: 2, base_git_ref: "c".repeat(40) };
    await check("publish", original);
    await check("publish", { ...original, draft_revision: 1 });
    await check("publish", { ...original, chapter_revision: 1 });
    await check("revert", { target_sha: "a".repeat(40), chapter_revision: 1 });
    const rows =
      await client.system`SELECT response_status AS status,error_code AS code FROM idempotency_keys WHERE tenant_id=${owner.ctx.tenantId}`;
    expect(rows).toEqual(Array.from({ length: 4 }, () => ({ status: 404, code: "chapter.not_found" })));
  });

  it("#329 失去项目或章节访问时不可凭旧冲突快照读取草稿，恢复访问仍重放原事实", async () => {
    const owner = await authenticatedChapterProject();
    const { chapterId, save, row } = await prepareDraft(owner, "USER_REVIEW");
    await save("版本一", 1);
    const key = createIdempotencyKey("chapter.draft.discard");
    const publishKey = createIdempotencyKey("chapter.publish");
    const replays = [
      () => discard(owner, chapterId, 1, key),
      () =>
        owner.app.request(`/api/v1/chapters/${chapterId}/publish`, {
          method: "POST",
          headers: {
            cookie: owner.cookies,
            "X-CSRF-Token": owner.csrf,
            "content-type": "application/json",
            "Idempotency-Key": publishKey
          },
          body: JSON.stringify({
            chapter_revision: 1,
            draft_revision: 1,
            base_git_ref: "c".repeat(40),
            commit_message: "发布",
            submit_for_review: false
          })
        })
    ];
    const verifyFrozen = async () => {
      for (const replay of replays) {
        const visible = await replay();
        expect(visible.status).toBe(409);
        expect(await visible.json()).toMatchObject({
          current: { draft_content_temp: "版本一", draft_revision: 2 }
        });
      }
    };
    await verifyFrozen();
    await save("版本二", 2);
    const before = await row();
    const snapshots = () =>
      client.system`SELECT status,response_status,response_body FROM idempotency_keys WHERE tenant_id=${owner.ctx.tenantId} ORDER BY idempotency_key`;
    const original = await snapshots();
    const checkHidden = async () => {
      for (const replay of replays) {
        const hidden = await replay();
        expect.soft(hidden.status).toBe(404);
        const error: unknown = await hidden.json();
        expect.soft(error).not.toHaveProperty("current");
        expect.soft(error).toMatchObject({ error_code: "chapter.not_found" });
        expect.soft(hidden.headers.get("cache-control")).toBe("no-store");
      }
    };
    await client.system`UPDATE projects SET deleted_at=now() WHERE id=${owner.projectId}`;
    await checkHidden();
    await client.system`UPDATE projects SET deleted_at=NULL WHERE id=${owner.projectId}`;
    await client.system`UPDATE chapters SET deleted_at=now() WHERE id=${chapterId}`;
    await checkHidden();
    await client.system`UPDATE chapters SET deleted_at=NULL WHERE id=${chapterId}`;
    await verifyFrozen();
    expect(await snapshots()).toEqual(original);
    expect(await row()).toEqual(before);
  });

  it("#204 可见性先于状态，状态先于版本，错误响应保留草稿", async () => {
    const owner = await authenticatedChapterProject();
    const other = await authenticatedChapterProject();
    const { chapterId, save, row } = await prepareDraft(owner, "APPROVED");
    const session = await save("不可外露", 1);
    const before = await row();
    const stale = await discard(owner, chapterId, 1);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error_code: "chapter.draft_revision_conflict",
      current: {
        chapter_id: chapterId,
        draft_session_id: session,
        draft_content_temp: "不可外露",
        draft_base_chapter_revision: 1,
        draft_base_git_ref: "c".repeat(40),
        draft_revision: 2,
        draft_updated_at: before.draftUpdatedAt?.toISOString()
      }
    });
    const reject = async (who: Viewer, status: number, code: string, revision = 2) => {
      const res = await discard(who, chapterId, revision);
      expect(res.status).toBe(status);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ error_code: code });
      expect(JSON.stringify(body)).not.toContain("不可外露");
    };
    await reject(other, 404, "chapter.not_found");
    expect(await row()).toEqual(before);
    // BACKLOG 仍带正式引用，或直写暂停缺证、尚未结束，不能丢弃。
    for (const [status, substate] of [
      ["BACKLOG", null],
      ["DRAFTING", "paused"],
      ["DRAFTING", "streaming"],
      ["DRAFTING", "done"]
    ] as const) {
      await client.system`UPDATE chapters SET status=${status}, draft_substate=${substate} WHERE id=${chapterId}`;
      const unchanged = await row();
      await reject(owner, 422, "chapter.edit_not_allowed");
      await reject(owner, 422, "chapter.edit_not_allowed", 1);
      expect(await row()).toEqual(unchanged);
    }
    await client.system`UPDATE projects SET deleted_at=now() WHERE id=${owner.projectId}`;
    await reject(owner, 404, "chapter.not_found");
    await client.system`UPDATE projects SET deleted_at=null WHERE id=${owner.projectId}`;
    await client.system`UPDATE chapters SET deleted_at=now() WHERE id=${chapterId}`;
    await reject(owner, 404, "chapter.not_found");
    expect(
      await client.system`SELECT draft_content_temp, draft_revision FROM chapters WHERE id=${chapterId}`
    ).toEqual([{ draft_content_temp: "不可外露", draft_revision: 2 }]);
    expect(
      await client.system`SELECT id FROM idempotency_keys WHERE tenant_id=${owner.ctx.tenantId} AND status='succeeded'`
    ).toHaveLength(0);
    expect(
      await client.system`SELECT event_id FROM event_store WHERE tenant_id=${owner.ctx.tenantId}`
    ).toHaveLength(0);
  });

  it("真实认证与 CSRF 管线经过列表、创建、同键重放和详情", async () => {
    const { app, cookies, projectId, volumeId } = await authenticatedChapterProject();
    const path = `/api/v1/projects/${projectId}/chapters`;
    expect((await app.request(`${path}?limit=50`)).status).toBe(401);
    const rejected = await app.request(path, {
      method: "POST",
      headers: {
        cookie: cookies,
        "content-type": "application/json",
        "idempotency-key": `chapter.create:${createUuidV7()}`
      },
      body: JSON.stringify({ chapter_number: 1, title: "第一章", volume_id: null, rule_id: null })
    });
    expect(rejected.status).toBe(403);
    await disposeDefaultAuthEpochCoordinator();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookies);
      return app.request(input, { ...init, headers });
    });
    const context = { signal: new AbortController().signal, traceId: createUuidV7() };
    const list = { project_id: projectId, limit: CHAPTER_LIST_PAGE_SIZE } as const;
    const body = { chapter_number: 1, title: "第一章", volume_id: null, rule_id: null } as const;
    const identity = { idempotencyKey: createIdempotencyKey("chapter.create"), traceId: createUuidV7() };
    gitRead.mockClear();
    try {
      expect((await fetchChapterListPage(list, context)).items).toEqual([]);
      const created = await submitChapterCreate(projectId, body, identity, () => undefined);
      const replay = await submitChapterCreate(projectId, body, identity, () => undefined);
      expect(replay.id).toBe(created.id);
      const rows = await fetchChapterListPage(list, context);
      expect(rows.items).toHaveLength(1);
      expect(rows.items[0]?.id).toBe(created.id);
      const detail = await fetchChapterDetail({ chapter_id: created.id, include_content: "false" }, context);
      expect(detail).toMatchObject({
        id: created.id,
        project_id: projectId,
        volume_id: volumeId,
        title: "第一章"
      });
      expect(detail.content_markdown).toBeUndefined();
      expect(gitRead).not.toHaveBeenCalled();
      const rowsInDatabase =
        await client.system`select count(*)::int as count from chapters where project_id = ${projectId} and deleted_at is null`;
      expect(rowsInDatabase[0]?.["count"]).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
