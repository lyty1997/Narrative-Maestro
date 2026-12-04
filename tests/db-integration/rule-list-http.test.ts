/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 Hono GET 与 PostgreSQL 验证 Rule 列表客户端的筛选和分页。
 */

import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createRuleService,
  loadDbPoolConfigFromEnv,
  type DbClient,
  type RuleService,
  type TenantContext,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

import { createProjectRoutes } from "../../apps/api/src/routes/projects.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import { ruleRecordToResource } from "../../apps/api/src/lib/wire/rule-mapper.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { fetchRuleListPage } from "../../apps/web/src/features/rules/api.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let ruleService: RuleService;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction });
  ruleService = createRuleService({
    withTenantTransaction,
    withIdempotentUnitOfWork,
    toRuleSnapshot: ruleRecordToResource
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  await client.close();
});

describe("Rule 列表真实 HTTP + PG", () => {
  it("客户端四种筛选和跨页 cursor 与真实服务端结果一致", async () => {
    const userId = createUuidV7();
    const tenantId = createUuidV7();
    const projectId = createUuidV7();
    const volumeId = createUuidV7();
    const secondVolume = createUuidV7();
    const intentId = createUuidV7();
    const ctx: TenantContext = { tenantId, userId };
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@rule-list.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'rule-list', ${userId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner')`;
    await withTenantTransaction(ctx, async (db) => {
      await db.projects.insertProject({
        id: projectId,
        tenantId,
        title: `rule-${projectId}`,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false,
        monthlyCostLimitMicrounits: 0,
        gitRepoPath: `repos/${projectId}`
      });
      for (const [index, id] of [volumeId, secondVolume].entries()) {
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
      for (let chapterNumber = 1; chapterNumber <= 25; chapterNumber += 1) {
        await db.rules.insertRule({
          id: createUuidV7(),
          tenantId,
          projectId,
          volumeId: chapterNumber <= 20 ? volumeId : secondVolume,
          chapterNumber,
          detailedOutline: `细纲 ${String(chapterNumber)}`,
          writingConstraints: {},
          hookDesign: { author_intents: [{ id: intentId, kind: "suspense", summary: "埋下悬念" }] }
        });
      }
    });
    const unexpected = (): Promise<never> => Promise.reject(new Error("未预期调用"));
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
        ruleService,
        outlineService: createUnexpectedOutlineService(),
        projectService: {
          createProject: unexpected,
          listProjects: unexpected,
          getProject: unexpected,
          patchProject: unexpected,
          deleteProject: unexpected
        },
        chapterService: {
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
        }
      })
    );
    app.onError(onError);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => app.request(input, init));
    const context = { signal: new AbortController().signal, traceId: createUuidV7() };
    try {
      const first = await fetchRuleListPage({ project_id: projectId, limit: 20 }, context);
      expect(first.items.map((entry) => entry.chapter_number)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1)
      );
      if (first.next_cursor === null) throw new Error("缺少第二页 cursor");
      const second = await fetchRuleListPage(
        { project_id: projectId, limit: 20, cursor: first.next_cursor },
        context
      );
      expect(second.items.map((entry) => entry.chapter_number)).toEqual([21, 22, 23, 24, 25]);
      expect(second.next_cursor).toBeNull();
      const byChapter = await fetchRuleListPage(
        { project_id: projectId, limit: 20, chapter_number: 23 },
        context
      );
      const byVolume = await fetchRuleListPage(
        { project_id: projectId, limit: 20, volume_id: secondVolume },
        context
      );
      const both = await fetchRuleListPage(
        { project_id: projectId, limit: 20, chapter_number: 23, volume_id: secondVolume },
        context
      );
      const empty = await fetchRuleListPage(
        { project_id: projectId, limit: 20, chapter_number: 3, volume_id: secondVolume },
        context
      );
      expect(byChapter.items.map((entry) => entry.chapter_number)).toEqual([23]);
      expect(byVolume.items.map((entry) => entry.chapter_number)).toEqual([21, 22, 23, 24, 25]);
      expect(both.items).toEqual(byChapter.items);
      expect(empty.items).toEqual([]);
      expect(empty.next_cursor).toBeNull();
      expect(both.items[0]?.hook_design).toMatchObject({
        author_intents: [{ id: intentId, kind: "suspense" }]
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
