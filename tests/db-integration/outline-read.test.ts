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
  createIdempotentUnitOfWork,
  createOutlineService,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  PgOutlineRepository,
  setTenantSession
} from "@narrative-maestro/core";
import type {
  AuthService,
  CommandContext,
  CreateOutlineCommand,
  DbClient,
  OutlineRecord,
  OutlineService,
  RequestContext,
  TenantDb,
  TenantContext,
  TenantRecord,
  UserRecord,
  WithTenantTransaction
} from "@narrative-maestro/core";
import {
  createUuidV7,
  OutlineNodeResourceSchema,
  OutlineTreeResponseSchema
} from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { outlineRecordToResource } from "../../apps/api/src/lib/wire/outline-mapper.ts";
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

function makeApp(ctx: TenantContext, override?: OutlineService) {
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
    outlineService:
      override ??
      createOutlineService({
        withTenantTransaction,
        withIdempotentUnitOfWork: createIdempotentUnitOfWork({ withTenantTransaction })
          .withIdempotentUnitOfWork,
        toOutlineSnapshot: outlineRecordToResource
      }),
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

function createService(
  transaction: WithTenantTransaction = withTenantTransaction,
  snapshot: (outline: OutlineRecord) => unknown = outlineRecordToResource
): OutlineService {
  return createOutlineService({
    withTenantTransaction: transaction,
    withIdempotentUnitOfWork: createIdempotentUnitOfWork({ withTenantTransaction: transaction })
      .withIdempotentUnitOfWork,
    toOutlineSnapshot: snapshot
  });
}

async function postNode(
  app: ReturnType<typeof makeApp>,
  projectId: string,
  key: string,
  body: unknown
): Promise<Response> {
  return app.request(`/api/v1/projects/${projectId}/outlines`, {
    method: "POST",
    headers: {
      Cookie: "nm.session=good; nm.csrf=csrf1",
      "X-CSRF-Token": "csrf1",
      "Idempotency-Key": key,
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

async function createdNode(response: Response) {
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: unknown };
  return OutlineNodeResourceSchema.parse(body.data);
}

function newKey(): string {
  return `outline.create:${createUuidV7()}`;
}

function makeBarrier(): { arrive: () => Promise<void>; readonly count: () => number } {
  let count = 0;
  let resolveGate: () => void = () => undefined;
  let rejectGate: (error: Error) => void = () => undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const gate = new Promise<void>((resolve, reject) => {
    resolveGate = resolve;
    rejectGate = reject;
  });
  return {
    count: () => count,
    async arrive() {
      count += 1;
      if (count === 1)
        timeout = setTimeout(() => {
          rejectGate(new Error("并发屏障未汇合"));
        }, 3000);
      if (count === 2) {
        clearTimeout(timeout);
        resolveGate();
      }
      await gate;
    }
  };
}

function instrumentTransactions(hooks: {
  readonly beforeProjectLock?: () => Promise<void>;
  readonly beforeParentLock?: () => Promise<void>;
  readonly failEvent?: boolean;
  readonly failSuccessWrite?: boolean;
}): WithTenantTransaction {
  return (ctx, fn, options) =>
    withTenantTransaction(
      ctx,
      (tx) => {
        const projects: TenantDb["projects"] = {
          listProjects: (input) => tx.projects.listProjects(input),
          findProjectById: (id) => tx.projects.findProjectById(id),
          async lockActiveProjectById(id, mode) {
            await hooks.beforeProjectLock?.();
            return tx.projects.lockActiveProjectById(id, mode);
          },
          insertProject: (input) => tx.projects.insertProject(input),
          updateProjectMetadata: (id, input) => tx.projects.updateProjectMetadata(id, input),
          softDeleteProject: (id) => tx.projects.softDeleteProject(id)
        };
        const outlines: TenantDb["outlines"] = {
          listActiveByProject: (id) => tx.outlines.listActiveByProject(id),
          async lockActiveById(id) {
            await hooks.beforeParentLock?.();
            return tx.outlines.lockActiveById(id);
          },
          findLastSibling: (id, parent) => tx.outlines.findLastSibling(id, parent),
          insertOutline: (input) => tx.outlines.insertOutline(input)
        };
        const eventStore: TenantDb["eventStore"] = {
          append: (event) =>
            hooks.failEvent === true
              ? Promise.reject(new Error("注入事件写入故障"))
              : tx.eventStore.append(event),
          list: (filter) => tx.eventStore.list(filter)
        };
        const idempotency: TenantDb["idempotency"] = {
          begin: (input) => tx.idempotency.begin(input),
          markSucceeded: (input) =>
            hooks.failSuccessWrite === true
              ? Promise.reject(new Error("注入成功快照写入故障"))
              : tx.idempotency.markSucceeded(input),
          markFailedRetryable: (input) => tx.idempotency.markFailedRetryable(input),
          markFailedFinal: (input) => tx.idempotency.markFailedFinal(input)
        };
        return fn({ ...tx, projects, outlines, eventStore, idempotency });
      },
      options
    );
}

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

describe("#196 Outline 创建真实 PG 与 HTTP", () => {
  it("根/子创建、默认追加与同 key 重放只提交一行、一事件及一个成功快照", async () => {
    const fixture = await seedProject();
    const app = makeApp(fixture.ctx);
    const key = newKey();
    const metadata = { ["__proto__"]: { sentinel: 1 }, tone: "紧张" };
    const root = await createdNode(
      await postNode(app, fixture.projectId, key, {
        node_type: "act",
        title: " 根节点 ",
        metadata
      })
    );
    expect(root).toMatchObject({
      project_id: fixture.projectId,
      parent_id: null,
      order_index: 0,
      title: "根节点",
      body: "",
      revision: 1,
      metadata
    });
    const replay = await createdNode(
      await postNode(app, fixture.projectId.toUpperCase(), key, {
        parent_id: null,
        node_type: "act",
        title: "根节点",
        body: "",
        metadata
      })
    );
    expect(replay).toEqual(root);
    const different = await postNode(app, fixture.projectId, key, {
      node_type: "act",
      title: "不同节点",
      metadata
    });
    expect(different.status).toBe(409);
    expect(await different.json()).toMatchObject({ error_code: "request.idempotency_conflict" });
    const differentSpecialKey = await postNode(app, fixture.projectId, key, {
      node_type: "act",
      title: "根节点",
      metadata: { ["__proto__"]: { sentinel: 2 }, tone: "紧张" }
    });
    expect(differentSpecialKey.status).toBe(409);
    expect(await differentSpecialKey.json()).toMatchObject({ error_code: "request.idempotency_conflict" });

    const rows = await client.system<{ id: string; revision: number }[]>`
      select id, revision from outlines where tenant_id = ${fixture.ctx.tenantId} and project_id = ${fixture.projectId}
    `;
    expect(rows).toEqual([{ id: root.id, revision: 1 }]);
    const events = await client.system<{ kind: string; payload: unknown; entity_ref: unknown }[]>`
      select kind, payload, entity_ref from event_store where tenant_id = ${fixture.ctx.tenantId} and project_id = ${fixture.projectId}
    `;
    expect(events).toEqual([
      {
        kind: "outline.node_created",
        entity_ref: { kind: "outline", id: root.id },
        payload: { outline_id: root.id, parent_id: null, node_type: "act", order_index: 0, revision: 1 }
      }
    ]);
    const snapshots = await client.system<
      { status: string; response_status: number; response_body: unknown }[]
    >`
      select status, response_status, response_body from idempotency_keys
      where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(snapshots).toEqual([{ status: "succeeded", response_status: 201, response_body: root }]);

    const explicit = await createdNode(
      await postNode(app, fixture.projectId, newKey(), {
        parent_id: root.id,
        node_type: "scene",
        title: "子节点",
        order_index: 4
      })
    );
    const childKey = newKey();
    const appended = await createdNode(
      await postNode(app, fixture.projectId, childKey, {
        parent_id: root.id.toUpperCase(),
        node_type: "scene",
        title: "追加子节点"
      })
    );
    expect(explicit.order_index).toBe(4);
    expect(appended).toMatchObject({ parent_id: root.id, order_index: 5, metadata: {} });
    const childReplay = await createdNode(
      await postNode(app, fixture.projectId, childKey, {
        parent_id: root.id,
        node_type: "scene",
        title: "追加子节点",
        body: "",
        metadata: {}
      })
    );
    expect(childReplay).toEqual(appended);
    expect(await eventCount(fixture)).toBe(3);
  });

  it("跨租户、跨项目、已删除父节点及排序碰撞均拒绝且不会落新行", async () => {
    const fixture = await seedProject();
    const other = await seedProject();
    const foreignParent = await seedNode(other, null, 0, "跨租户");
    const otherProject = createUuidV7();
    await client.system`
      insert into projects (id, tenant_id, title, template_id, git_repo_path)
      values (${otherProject}, ${fixture.ctx.tenantId}, ${otherProject}, 'xuanhuan', ${`repos/${otherProject}`})
    `;
    const otherProjectParent = await seedNode({ ...fixture, projectId: otherProject }, null, 0, "跨项目");
    const deleted = await seedNode(fixture, null, 2, "已删除");
    await client.system`update outlines set deleted_at = now() where id = ${deleted}`;
    const app = makeApp(fixture.ctx);
    const foreignProject = await postNode(makeApp(other.ctx), fixture.projectId, newKey(), {
      node_type: "act",
      title: "拒绝"
    });
    expect(foreignProject.status).toBe(404);
    expect(await foreignProject.json()).toMatchObject({ error_code: "project.not_found" });
    for (const parentId of [foreignParent, otherProjectParent, deleted, createUuidV7()]) {
      const res = await postNode(app, fixture.projectId, newKey(), {
        parent_id: parentId,
        node_type: "act",
        title: "拒绝"
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error_code: "outline.not_found" });
    }
    await seedNode(fixture, null, 3, "占用位置");
    const key = newKey();
    const conflict = await postNode(app, fixture.projectId, key, {
      node_type: "act",
      title: "排序冲突",
      order_index: 3
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error_code: "outline.order_conflict" });
    const replay = await postNode(app, fixture.projectId, key, {
      node_type: "act",
      title: "排序冲突",
      order_index: 3
    });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error_code: "outline.order_conflict" });
    const count = await client.system<{ count: number }[]>`
      select count(*)::int as count from outlines where tenant_id = ${fixture.ctx.tenantId} and project_id = ${fixture.projectId}
    `;
    expect(count[0]?.count).toBe(2);
    expect(await eventCount(fixture)).toBe(0);
  });

  it("尾部排序值到达上界时拒绝追加，而不是写入越界或覆盖已有节点", async () => {
    const fixture = await seedProject();
    await seedNode(fixture, null, 1_000_000, "末尾");
    const res = await postNode(makeApp(fixture.ctx), fixture.projectId, newKey(), {
      node_type: "act",
      title: "无法追加"
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error_code: "outline.order_conflict" });
    expect(await eventCount(fixture)).toBe(0);
  });

  it("请求边界拒绝非法 CSRF、key 和内容，同时允许合法的大于 32 KiB 的 Outline 请求", async () => {
    const fixture = await seedProject();
    const app = makeApp(fixture.ctx);
    const url = `/api/v1/projects/${fixture.projectId}/outlines`;
    const noCsrf = await app.request(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}"
    });
    expect(noCsrf.status).toBe(403);
    const invalidKey = await postNode(app, fixture.projectId, "outline.create:not-a-uuid", {
      node_type: "act",
      title: "节点"
    });
    expect(invalidKey.status).toBe(400);
    expect(await invalidKey.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
    const invalidBody = await postNode(app, fixture.projectId, newKey(), {
      node_type: "act",
      title: "节点\u0000"
    });
    expect(invalidBody.status).toBe(400);
    expect(await invalidBody.json()).toMatchObject({ error_code: "request.validation_failed" });
    const before = await client.system<{ count: number }[]>`
      select count(*)::int as count from idempotency_keys where tenant_id = ${fixture.ctx.tenantId}
    `;
    expect(before[0]?.count).toBe(0);
    const large = await createdNode(
      await postNode(app, fixture.projectId, newKey(), {
        node_type: "act",
        title: "大纲",
        body: "界".repeat(18_000)
      })
    );
    expect(large.body).toHaveLength(18_000);
  });

  it("真实并发根节点与同父子节点默认追加，不产生重复排序", async () => {
    const fixture = await seedProject();
    const rootBarrier = makeBarrier();
    const rootApp = makeApp(
      fixture.ctx,
      createService(instrumentTransactions({ beforeProjectLock: rootBarrier.arrive }))
    );
    const rootResponses = await Promise.all([
      postNode(rootApp, fixture.projectId, newKey(), { node_type: "act", title: "根一" }),
      postNode(rootApp, fixture.projectId, newKey(), { node_type: "act", title: "根二" })
    ]);
    const roots = await Promise.all(rootResponses.map(createdNode));
    expect(rootBarrier.count()).toBe(2);
    expect(roots.map((node) => node.order_index).sort()).toEqual([0, 1]);

    const parent = roots[0];
    if (parent === undefined) throw new Error("缺少测试父节点");
    const childBarrier = makeBarrier();
    const childApp = makeApp(
      fixture.ctx,
      createService(instrumentTransactions({ beforeParentLock: childBarrier.arrive }))
    );
    const childResponses = await Promise.all([
      postNode(childApp, fixture.projectId, newKey(), {
        parent_id: parent.id,
        node_type: "scene",
        title: "子一"
      }),
      postNode(childApp, fixture.projectId, newKey(), {
        parent_id: parent.id,
        node_type: "scene",
        title: "子二"
      })
    ]);
    const children = await Promise.all(childResponses.map(createdNode));
    expect(childBarrier.count()).toBe(2);
    expect(children.map((node) => node.order_index).sort()).toEqual([0, 1]);
    expect(await eventCount(fixture)).toBe(4);
  });

  it("子节点创建在读取末尾之前实际等待父节点行锁", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    let locked: () => void = () => undefined;
    let release: () => void = () => undefined;
    const holderReady = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = client.system.begin(async (sql) => {
      await sql`select id from outlines where id = ${parent} for update`;
      locked();
      await gate;
    });
    await holderReady;
    let attempted: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      attempted = resolve;
    });
    const app = makeApp(
      fixture.ctx,
      createService(
        instrumentTransactions({
          beforeParentLock: () => {
            attempted();
            return Promise.resolve();
          }
        })
      )
    );
    const creation = postNode(app, fixture.projectId, newKey(), {
      parent_id: parent,
      node_type: "scene",
      title: "子节点"
    });
    await entered;
    let waited = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await client.app<{ count: number }[]>`
          select count(*)::int as count from pg_stat_activity
          where usename = current_user and wait_event_type = 'Lock'
            and lower(query) like '%from "outlines"%' and lower(query) like '%for update%'
        `;
        if ((rows[0]?.count ?? 0) > 0) {
          waited = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      release();
    }
    const [response] = await Promise.all([creation, holder]);
    expect(waited).toBe(true);
    expect((await createdNode(response)).parent_id).toBe(parent);
  });

  it.each([
    ["事件写入", { failEvent: true }, "failed_retryable"],
    ["成功状态写入", { failSuccessWrite: true }, "failed_retryable"]
  ])("%s失败时节点与事件回滚，幂等状态遵循 UoW", async (_name, hooks, expectedStatus) => {
    const fixture = await seedProject();
    const key = newKey();
    const app = makeApp(fixture.ctx, createService(instrumentTransactions(hooks)));
    const response = await postNode(app, fixture.projectId, key, { node_type: "act", title: "回滚" });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
    const rows = await client.system<{ count: number }[]>`
      select count(*)::int as count from outlines where project_id = ${fixture.projectId}
    `;
    expect(rows[0]?.count).toBe(0);
    expect(await eventCount(fixture)).toBe(0);
    const state = await client.system<{ status: string; response_body: unknown }[]>`
      select status, response_body from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(state).toHaveLength(1);
    expect(state[0]?.status).toBe(expectedStatus);
  });

  it("成功快照投影失败时同样回滚节点和事件，并冻结确定性失败", async () => {
    const fixture = await seedProject();
    const key = newKey();
    const app = makeApp(
      fixture.ctx,
      createService(withTenantTransaction, () => {
        throw new Error("注入快照投影故障");
      })
    );
    const response = await postNode(app, fixture.projectId, key, { node_type: "act", title: "回滚" });
    expect(response.status).toBe(500);
    const rows = await client.system<{ count: number }[]>`
      select count(*)::int as count from outlines where project_id = ${fixture.projectId}
    `;
    expect(rows[0]?.count).toBe(0);
    expect(await eventCount(fixture)).toBe(0);
    const state = await client.system<{ status: string }[]>`
      select status from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(state[0]?.status).toBe("failed_final");
  });

  it("冻结创建意图，外部对象在请求挂起后变化不会改变节点和幂等结果", async () => {
    const fixture = await seedProject();
    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = createService(
      instrumentTransactions({
        beforeProjectLock: async () => {
          reached();
          await gate;
        }
      })
    );
    const metadata = { nested: { title: "原始值" } };
    const command: CreateOutlineCommand = {
      projectId: fixture.projectId,
      parentId: null,
      nodeType: "act",
      title: "冻结",
      body: "",
      metadata
    };
    const requestContext: RequestContext = {
      requestId: createUuidV7(),
      traceId: createUuidV7(),
      startedAt: new Date()
    };
    const opts: CommandContext = { operationType: "outline.create", idempotencyKey: newKey() };
    const pending = service.createOutline(fixture.ctx, requestContext, command, opts);
    await entered;
    metadata.nested.title = "后续篡改";
    release();
    const result = await pending;
    expect(result.replayed).toBe(false);
    if (result.replayed) throw new Error("首次创建不应重放");
    expect(result.result.metadata).toEqual({ nested: { title: "原始值" } });
    const rows = await client.system<
      { metadata: unknown }[]
    >`select metadata from outlines where id = ${result.result.id}`;
    expect(rows[0]?.metadata).toEqual({ nested: { title: "原始值" } });
  });

  it("子节点创建持有项目共享锁，项目软删等待创建完成", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = makeApp(
      fixture.ctx,
      createService(
        instrumentTransactions({
          beforeParentLock: async () => {
            reached();
            await gate;
          }
        })
      )
    );
    const creation = postNode(app, fixture.projectId, newKey(), {
      parent_id: parent,
      node_type: "scene",
      title: "子节点"
    });
    await entered;
    let reportPid: (pid: number) => void = () => undefined;
    const started = new Promise<number>((resolve) => {
      reportPid = resolve;
    });
    const deletion = client.system.begin(async (sql) => {
      const pids = await sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const pid = pids[0]?.pid;
      if (pid === undefined) throw new Error("缺少数据库连接 PID");
      reportPid(pid);
      await sql`update projects set deleted_at = now() where id = ${fixture.projectId}`;
    });
    const pid = await started;
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await client.system<{ blocked: boolean }[]>`
          select cardinality(pg_blocking_pids(${pid})) > 0 as blocked
        `;
        if (rows[0]?.blocked === true) {
          blocked = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      release();
    }
    const [response] = await Promise.all([creation, deletion]);
    expect(blocked).toBe(true);
    const node = await createdNode(response);
    expect(node.parent_id).toBe(parent);
    const after = await makeApp(fixture.ctx).request(`/api/v1/projects/${fixture.projectId}/outline`, {
      headers
    });
    expect(after.status).toBe(404);
  });

  it("项目软删先持锁时子节点创建等待并返回 project.not_found", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    let deleted: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      deleted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deletion = client.system.begin(async (sql) => {
      await sql`update projects set deleted_at = now() where id = ${fixture.projectId}`;
      deleted();
      await gate;
    });
    await entered;
    let attempted: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      attempted = resolve;
    });
    const app = makeApp(
      fixture.ctx,
      createService(
        instrumentTransactions({
          beforeProjectLock: () => {
            attempted();
            return Promise.resolve();
          }
        })
      )
    );
    const creation = postNode(app, fixture.projectId, newKey(), {
      parent_id: parent,
      node_type: "scene",
      title: "拒绝"
    });
    await waiting;
    release();
    const [, response] = await Promise.all([deletion, creation]);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error_code: "project.not_found" });
    const rows = await client.system<{ count: number }[]>`
      select count(*)::int as count from outlines where project_id = ${fixture.projectId}
    `;
    expect(rows[0]?.count).toBe(1);
    expect(await eventCount(fixture)).toBe(0);
  });
});
