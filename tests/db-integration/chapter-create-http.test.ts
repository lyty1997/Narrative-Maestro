/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实章节服务、Hono 路由和隔离 PostgreSQL 验证创建与幂等重放。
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
import { chapterRecordToResource } from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { createProjectRoutes } from "../../apps/api/src/routes/projects.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { submitChapterCreate } from "../../apps/web/src/features/chapters/create-api.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let chapterService: ChapterService;
const unexpected = (): Promise<never> => Promise.reject(new Error("章节创建不应调用此端口"));
const unexpectedSync = (): never => {
  throw new Error("章节创建不应调用此映射");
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
    toChapterSnapshot: chapterRecordToResource,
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

describe("Chapter 创建真实 HTTP + PG", () => {
  it("默认卷、两种 Rule 卷、same-key replay 和失败分支保持实际数据库结果", async () => {
    const userId = createUuidV7();
    const tenantId = createUuidV7();
    const projectId = createUuidV7();
    const defaultVolume = createUuidV7();
    const otherVolume = createUuidV7();
    const defaultRule = createUuidV7();
    const otherRule = createUuidV7();
    const ctx: TenantContext = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@chapter-create.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'chapters', ${userId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner')`;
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
      for (const [index, id] of [defaultVolume, otherVolume].entries()) {
        await db.volumes.insertVolume({
          id,
          tenantId,
          projectId,
          volumeNumber: index + 1,
          title: `卷 ${String(index + 1)}`,
          goal: "",
          conflict: "",
          climax: "",
          hook: "",
          chapterRange: "[1,100001)",
          relatedPlotlines: [],
          metadata: {}
        });
      }
      for (const entry of [
        { id: defaultRule, volumeId: defaultVolume, chapterNumber: 2 },
        { id: otherRule, volumeId: otherVolume, chapterNumber: 3 }
      ]) {
        await db.rules.insertRule({
          ...entry,
          tenantId,
          projectId,
          detailedOutline: "细纲",
          writingConstraints: {},
          hookDesign: {}
        });
      }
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
    app.onError(onError);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input === "/api/auth/csrf")
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: { csrf_token: "csrf-test" },
              meta: { request_id: createUuidV7(), trace_id: createUuidV7() }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      return app.request(input, init);
    });
    const identity = () => ({
      idempotencyKey: createIdempotencyKey("chapter.create"),
      traceId: createUuidV7()
    });
    const firstIdentity = identity();
    const firstBody = { chapter_number: 1, title: "第一章", volume_id: null, rule_id: null } as const;
    try {
      const first = await submitChapterCreate(projectId, firstBody, firstIdentity, () => undefined);
      const replay = await submitChapterCreate(projectId, firstBody, firstIdentity, () => undefined);
      expect(replay.id).toBe(first.id);
      expect(first.volume_id).toBe(defaultVolume);
      await expect(
        submitChapterCreate(projectId, { ...firstBody, title: "改变的请求" }, firstIdentity, () => undefined)
      ).rejects.toMatchObject({ errorCode: "request.idempotency_conflict", httpStatus: 409 });
      const second = await submitChapterCreate(
        projectId,
        { chapter_number: 2, title: "第二章", volume_id: defaultVolume, rule_id: defaultRule },
        identity(),
        () => undefined
      );
      const third = await submitChapterCreate(
        projectId,
        { chapter_number: 3, title: "第三章", volume_id: otherVolume, rule_id: otherRule },
        identity(),
        () => undefined
      );
      expect([second.volume_id, third.volume_id]).toEqual([defaultVolume, otherVolume]);
      await expect(
        submitChapterCreate(
          projectId,
          { chapter_number: 4, title: "错章规则", volume_id: defaultVolume, rule_id: defaultRule },
          identity(),
          () => undefined
        )
      ).rejects.toMatchObject({ errorCode: "rule.not_found", httpStatus: 404 });
      await expect(
        submitChapterCreate(
          projectId,
          { chapter_number: 4, title: "错卷", volume_id: createUuidV7(), rule_id: defaultRule },
          identity(),
          () => undefined
        )
      ).rejects.toMatchObject({ errorCode: "volume.not_found", httpStatus: 404 });
      await expect(
        submitChapterCreate(projectId, firstBody, identity(), () => undefined)
      ).rejects.toMatchObject({ errorCode: "chapter.number_conflict", httpStatus: 409 });
      const rows = await client.system<{ id: string; chapter_number: number }[]>`
        select id, chapter_number from chapters where project_id = ${projectId} order by chapter_number`;
      expect(rows.map((row) => row.chapter_number)).toEqual([1, 2, 3]);
      expect(rows.map((row) => row.id)).toEqual([first.id, second.id, third.id]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
