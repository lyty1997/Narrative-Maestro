/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实章节服务、Hono GET 和隔离 PostgreSQL 验证客户端游标列表。
 */

import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createChapterService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  type ChapterService,
  type DbClient,
  type TenantContext,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { createProjectRoutes } from "../../apps/api/src/routes/projects.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { CHAPTER_LIST_PAGE_SIZE } from "../../apps/web/src/api/query-options.ts";
import { fetchChapterListPage } from "../../apps/web/src/features/chapters/api.ts";
import { projectAuthoritativeChapters } from "../../apps/web/src/features/chapters/use-chapter-list.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let chapterService: ChapterService;

const unexpected = (): Promise<never> => Promise.reject(new Error("章节列表不应调用此端口"));
const unexpectedSync = (): never => {
  throw new Error("章节列表不应调用此映射");
};

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction });
  chapterService = createChapterService({
    withTenantTransaction,
    withIdempotentUnitOfWork,
    gitContentStore: { getFile: unexpected, commitFile: unexpected },
    gitHistoryReader: { listCommits: unexpected },
    contentSafetyService: { check: unexpected },
    toChapterSnapshot: unexpectedSync,
    toDraftDiscardSnapshot: unexpectedSync,
    toChapterReviewDecisionSnapshot: unexpectedSync,
    toChapterVersionSnapshot: unexpectedSync,
    toChapterConflictCurrent: unexpectedSync,
    toRuleConflictCurrent: unexpectedSync
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  await client.close();
});

describe("Chapter 列表真实 HTTP + PG", () => {
  it("空列表、50 条首页、次页、软删除与跨租户错误均通过客户端和实际服务读取", async () => {
    const userId = createUuidV7();
    const otherUserId = createUuidV7();
    const tenantId = createUuidV7();
    const otherTenantId = createUuidV7();
    const projectId = createUuidV7();
    const volumeId = createUuidV7();
    const ctx: TenantContext = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@chapter-list.test`}), (${otherUserId}, ${`${otherUserId}@chapter-list.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'chapters', ${userId}), (${otherTenantId}, 'other', ${otherUserId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner'), (${otherTenantId}, ${otherUserId}, 'owner')`;
    await withTenantTransaction(ctx, async (db) => {
      await db.projects.insertProject({
        id: projectId,
        tenantId,
        title: `chapters-${projectId}`,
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

    let requestTenant = ctx;
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("tenantContext", requestTenant);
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
    app.onError(onError);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => app.request(input, init));
    const context = { signal: new AbortController().signal, traceId: createUuidV7() };
    const request = { project_id: projectId, limit: CHAPTER_LIST_PAGE_SIZE } as const;
    try {
      expect((await fetchChapterListPage(request, context)).items).toEqual([]);
      const ids = new Map<number, string>();
      await withTenantTransaction(ctx, async (db) => {
        for (let number = 56; number >= 1; number -= 1) {
          const id = createUuidV7();
          ids.set(number, id);
          await db.chapters.insertChapter({
            id,
            tenantId,
            projectId,
            volumeId,
            chapterNumber: number,
            title: `章节 ${String(57 - number)}`
          });
        }
      });
      const deletedId = ids.get(17);
      if (!deletedId) throw new Error("缺少软删除夹具");
      await client.system`update chapters set deleted_at = now() where id = ${deletedId}`;
      const first = await fetchChapterListPage(request, context);
      expect(first.items).toHaveLength(50);
      if (first.next_cursor === null) throw new Error("缺少第二页游标");
      const second = await fetchChapterListPage({ ...request, cursor: first.next_cursor }, context);
      const rows = projectAuthoritativeChapters(
        { pages: [first, second], pageParams: [null, first.next_cursor] },
        projectId
      );
      expect(rows.map((row) => row.chapter_number)).toEqual(
        Array.from({ length: 56 }, (_, index) => index + 1).filter((number) => number !== 17)
      );
      expect(rows.map((row) => row.id)).not.toContain(deletedId);
      expect(second.items).toHaveLength(5);
      expect(second.next_cursor).toBeNull();
      await expect(fetchChapterListPage({ ...request, cursor: "YmFk" }, context)).rejects.toMatchObject({
        errorCode: "request.invalid_cursor",
        httpStatus: 400
      });
      requestTenant = { tenantId: otherTenantId, userId: otherUserId };
      await expect(fetchChapterListPage(request, context)).rejects.toMatchObject({
        errorCode: "project.not_found",
        httpStatus: 404
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
