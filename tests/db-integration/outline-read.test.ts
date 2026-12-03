/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实 PostgreSQL 上验证大纲读取、租户隔离和 HTTP 闭环。
 */

import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createOutlineService,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  PgOutlineRepository,
  setTenantSession
} from "@narrative-maestro/core";
import type {
  AuthService,
  DbClient,
  TenantContext,
  TenantRecord,
  UserRecord,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7, OutlineTreeResponseSchema } from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import * as schema from "../../packages/core/src/db/schema.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  withTenantTransaction = createPgTransactions({
    client,
    buildTenantDb,
    buildSystemDb
  }).withTenantTransaction;
});

afterAll(async () => {
  await client.close();
});

interface Fixture {
  readonly ctx: TenantContext;
  readonly projectId: string;
}

async function seedProject(): Promise<Fixture> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@outline-read.test`})`;
  await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, ${tenantId}, ${userId})`;
  await client.system`
    insert into projects (id, tenant_id, title, template_id, git_repo_path)
    values (${projectId}, ${tenantId}, ${projectId}, 'xuanhuan', ${`repos/${projectId}`})
  `;
  return { ctx: { userId, tenantId }, projectId };
}

async function seedNode(
  fixture: Fixture,
  parentId: string | null,
  order: number,
  title: string
): Promise<string> {
  const id = createUuidV7();
  await client.system`
    insert into outlines (id, tenant_id, project_id, parent_id, order_index, node_type, title, body, metadata)
    values (${id}, ${fixture.ctx.tenantId}, ${fixture.projectId}, ${parentId}, ${order}, 'act', ${title}, '内容',
            '{"__proto__":{"sentinel":1},"tone":"紧张"}'::jsonb)
  `;
  return id;
}

function makeApp(ctx: TenantContext) {
  const now = new Date("2026-01-01T00:00:00Z");
  const user: UserRecord = {
    id: ctx.userId,
    name: "测试",
    email: `${ctx.userId}@outline-read.test`,
    emailVerified: null,
    image: null,
    timezone: "Asia/Shanghai",
    createdAt: now,
    updatedAt: now
  };
  const tenant: TenantRecord = {
    id: ctx.tenantId,
    name: "测试",
    ownerUserId: ctx.userId,
    plan: "free",
    createdAt: now
  };
  const reject = (): Promise<never> => Promise.reject(new Error("本测试未使用该服务"));
  const authService: AuthService = {
    ensureDefaultTenant: reject,
    startSession: reject,
    resolveSession: (token) => Promise.resolve(token === "good" ? { user, tenant } : null),
    endSession: () => Promise.resolve()
  };
  return createApp({
    authService,
    outlineService: createOutlineService({ withTenantTransaction }),
    projectService: {
      createProject: reject,
      listProjects: reject,
      getProject: reject,
      patchProject: reject,
      deleteProject: reject
    },
    ruleService: { createRule: reject, listRules: reject, patchRule: reject },
    chapterService: {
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
    },
    directorService: {
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

const headers = { Cookie: "nm.session=good" };

async function eventCount(fixture: Fixture): Promise<number> {
  const rows = await client.system<{ count: number }[]>`
    select count(*)::int as count from event_store
    where tenant_id = ${fixture.ctx.tenantId} and project_id = ${fixture.projectId}
  `;
  return rows[0]?.count ?? -1;
}

describe("#195 Outline 真实 PG 与 HTTP", () => {
  it("空树、多根多层、软删过滤与稳定顺序贯通数据库和 HTTP，不产生事件", async () => {
    const fixture = await seedProject();
    const app = makeApp(fixture.ctx);
    const url = `/api/v1/projects/${fixture.projectId}/outline`;
    const before = await eventCount(fixture);
    const empty = await app.request(url, { headers });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ data: { project_id: fixture.projectId, nodes: [] } });

    const secondRoot = await seedNode(fixture, null, 9, "后根");
    const firstRoot = await seedNode(fixture, null, 1, "前根");
    const secondChild = await seedNode(fixture, firstRoot, 3, "后子");
    const firstChild = await seedNode(fixture, firstRoot, 1, "前子");
    const grandchild = await seedNode(fixture, firstChild, 0, "孙节点");
    const deletedRoot = await seedNode(fixture, null, 5, "已删根");
    const deletedChild = await seedNode(fixture, firstRoot, 2, "已删子");
    await client.system`update outlines set deleted_at = now() where id in (${deletedRoot}, ${deletedChild})`;

    const flat = await withTenantTransaction(fixture.ctx, (tx) =>
      tx.outlines.listActiveByProject(fixture.projectId)
    );
    expect(flat.map((row) => row.id)).toEqual([
      firstRoot,
      secondRoot,
      ...[firstRoot, firstChild]
        .sort()
        .flatMap((parent) => (parent === firstRoot ? [firstChild, secondChild] : [grandchild]))
    ]);
    const response = await app.request(url, { headers });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown };
    const tree = OutlineTreeResponseSchema.parse(body.data);
    expect(tree.nodes.map((node) => node.id)).toEqual([firstRoot, secondRoot]);
    expect(tree.nodes[0]?.children.map((node) => node.id)).toEqual([firstChild, secondChild]);
    expect(tree.nodes[0]?.children[0]?.children.map((node) => node.id)).toEqual([grandchild]);
    expect(tree.nodes[0]?.metadata).toEqual({ ["__proto__"]: { sentinel: 1 }, tone: "紧张" });
    const again = await app.request(url, { headers });
    expect((await again.json()) as { data: unknown }).toMatchObject({ data: tree });
    expect(await eventCount(fixture)).toBe(before);
  });

  it("不可见或已删除项目为 404，RLS 与显式租户条件均不泄漏行", async () => {
    const fixture = await seedProject();
    const other = await seedProject();
    await seedNode(fixture, null, 0, "保密");
    const foreignRows = await withTenantTransaction(other.ctx, (tx) =>
      tx.outlines.listActiveByProject(fixture.projectId)
    );
    expect(foreignRows).toEqual([]);
    // 系统池仅在测试中绕过 RLS，以独立验证 repository 本身也限制 tenant_id。
    const systemDb = drizzle(client.system, { schema });
    const bypassed = await systemDb.transaction(async (tx) => {
      await setTenantSession(tx, other.ctx);
      return new PgOutlineRepository(tx).listActiveByProject(fixture.projectId);
    });
    expect(bypassed).toEqual([]);
    const foreign = await makeApp(other.ctx).request(`/api/v1/projects/${fixture.projectId}/outline`, {
      headers
    });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error_code: "project.not_found" });
    const missing = await makeApp(fixture.ctx).request(`/api/v1/projects/${createUuidV7()}/outline`, {
      headers
    });
    expect(missing.status).toBe(404);
    await client.system`update projects set deleted_at = now() where id = ${fixture.projectId}`;
    const deleted = await makeApp(fixture.ctx).request(`/api/v1/projects/${fixture.projectId}/outline`, {
      headers
    });
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toMatchObject({ error_code: "project.not_found" });
  });

  it("活动子节点的父节点软删时返回内部错误，不截断为合法空树", async () => {
    const fixture = await seedProject();
    const root = await seedNode(fixture, null, 0, "父");
    await seedNode(fixture, root, 0, "孤儿");
    await client.system`update outlines set deleted_at = now() where id = ${root}`;
    const response = await makeApp(fixture.ctx).request(`/api/v1/projects/${fixture.projectId}/outline`, {
      headers
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it("不可达环与正常根共存时拒绝整棵树", async () => {
    const fixture = await seedProject();
    const first = await seedNode(fixture, null, 0, "环一");
    const second = await seedNode(fixture, first, 0, "环二");
    await seedNode(fixture, null, 1, "正常根");
    await client.system`update outlines set parent_id = ${second} where id = ${first}`;
    const response = await makeApp(fixture.ctx).request(`/api/v1/projects/${fixture.projectId}/outline`, {
      headers
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });
});
