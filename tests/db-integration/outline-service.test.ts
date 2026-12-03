/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实 PostgreSQL 上验证大纲读写、租户隔离和 HTTP 闭环。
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
  OutlineDeleteResult,
  OutlineService,
  PatchOutlineCommand,
  RequestContext,
  TenantDb,
  TenantContext,
  TenantRecord,
  UserRecord,
  WithTenantTransaction
} from "@narrative-maestro/core";
import {
  createUuidV7,
  OutlineDeleteResponseSchema,
  OutlineErrorResponseSchema,
  OutlineNodeResourceSchema,
  OutlineTreeResponseSchema
} from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import {
  outlineDeleteToResponse,
  outlineRecordToResource
} from "../../apps/api/src/lib/wire/outline-mapper.ts";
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
        toOutlineSnapshot: outlineRecordToResource,
        toOutlineDeleteSnapshot: outlineDeleteToResponse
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
  snapshot: (outline: OutlineRecord) => unknown = outlineRecordToResource,
  deleteSnapshot: (result: OutlineDeleteResult) => unknown = outlineDeleteToResponse
): OutlineService {
  return createOutlineService({
    withTenantTransaction: transaction,
    withIdempotentUnitOfWork: createIdempotentUnitOfWork({ withTenantTransaction: transaction })
      .withIdempotentUnitOfWork,
    toOutlineSnapshot: snapshot,
    toOutlineDeleteSnapshot: deleteSnapshot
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

async function patchNode(
  app: ReturnType<typeof makeApp>,
  outlineId: string,
  body: unknown
): Promise<Response> {
  return app.request(`/api/v1/outlines/${outlineId}`, {
    method: "PATCH",
    headers: {
      Cookie: "nm.session=good; nm.csrf=csrf1",
      "X-CSRF-Token": "csrf1",
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

async function deleteNode(
  app: ReturnType<typeof makeApp>,
  outlineId: string,
  key: string,
  revision: number
): Promise<Response> {
  return app.request(`/api/v1/outlines/${outlineId}/delete`, {
    method: "POST",
    headers: {
      Cookie: "nm.session=good; nm.csrf=csrf1",
      "X-CSRF-Token": "csrf1",
      "Idempotency-Key": key,
      "content-type": "application/json"
    },
    body: JSON.stringify({ revision })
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
  readonly afterParentLock?: () => Promise<void>;
  readonly beforeUpdate?: () => Promise<void>;
  readonly failEvent?: boolean;
  readonly failSuccessWrite?: boolean;
  readonly failDeleteCas?: boolean;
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
          findActiveById: (id) => tx.outlines.findActiveById(id),
          async lockActiveById(id) {
            await hooks.beforeParentLock?.();
            const record = await tx.outlines.lockActiveById(id);
            await hooks.afterParentLock?.();
            return record;
          },
          findLastSibling: (id, parent) => tx.outlines.findLastSibling(id, parent),
          hasActiveChildren: (id) => tx.outlines.hasActiveChildren(id),
          insertOutline: (input) => tx.outlines.insertOutline(input),
          async updateOutline(input) {
            await hooks.beforeUpdate?.();
            return tx.outlines.updateOutline(input);
          },
          softDeleteOutline: (input) =>
            hooks.failDeleteCas === true ? Promise.resolve(null) : tx.outlines.softDeleteOutline(input)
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

describe("#197 Outline revision 更新真实 PG 与 HTTP", () => {
  it("每个允许字段和组合更新均只推进一次 revision 和一条事件；等值与空更新不写入", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "原标题");
    const app = makeApp(fixture.ctx);
    const mutations = [
      { revision: 1, title: " 新标题 " },
      { revision: 2, body: "新正文" },
      { revision: 3, metadata: { b: 2, ["__proto__"]: { sentinel: 3 }, a: 1 } },
      { revision: 4, order_index: 4 },
      { revision: 5, title: "组合", body: "组合正文", metadata: { y: 2, x: 1 }, order_index: 6 }
    ];
    for (const [index, body] of mutations.entries()) {
      const response = await patchNode(app, id, body);
      expect(response.status).toBe(200);
      const wire = (await response.json()) as { data: unknown };
      const node = OutlineNodeResourceSchema.parse(wire.data);
      expect(node.revision).toBe(index + 2);
      if (index === 2) {
        const sameSpecialMetadata = await patchNode(app, id, {
          revision: 4,
          metadata: { a: 1, ["__proto__"]: { sentinel: 3 }, b: 2 }
        });
        expect(sameSpecialMetadata.status).toBe(200);
        const result = (await sameSpecialMetadata.json()) as { data: unknown };
        expect(OutlineNodeResourceSchema.parse(result.data).revision).toBe(4);
        expect(await eventCount(fixture)).toBe(3);
      }
    }
    const rowsBefore = await client.system<
      {
        revision: number;
        updated_at: string;
        title: string;
        body: string;
        metadata: unknown;
        order_index: number;
      }[]
    >`
      select revision, updated_at::text, title, body, metadata, order_index from outlines where id = ${id}
    `;
    expect(rowsBefore[0]).toMatchObject({
      revision: 6,
      title: "组合",
      body: "组合正文",
      metadata: { x: 1, y: 2 },
      order_index: 6
    });
    const noOp = await patchNode(app, id, {
      revision: 6,
      title: " 组合 ",
      body: "组合正文",
      metadata: { x: 1, y: 2 },
      order_index: 6
    });
    expect(noOp.status).toBe(200);
    const empty = await patchNode(app, id, { revision: 6 });
    expect(empty.status).toBe(200);
    const rowsAfter = await client.system<
      {
        revision: number;
        updated_at: string;
        title: string;
        body: string;
        metadata: unknown;
        order_index: number;
      }[]
    >`
      select revision, updated_at::text, title, body, metadata, order_index from outlines where id = ${id}
    `;
    expect(rowsAfter).toEqual(rowsBefore);
    const events = await client.system<{ kind: string; payload: unknown }[]>`
      select kind, payload from event_store where project_id = ${fixture.projectId} order by stream_revision
    `;
    expect(events).toEqual([
      {
        kind: "outline.node_updated",
        payload: { outline_id: id, before_revision: 1, after_revision: 2, fields_changed: ["title"] }
      },
      {
        kind: "outline.node_updated",
        payload: { outline_id: id, before_revision: 2, after_revision: 3, fields_changed: ["body"] }
      },
      {
        kind: "outline.node_updated",
        payload: { outline_id: id, before_revision: 3, after_revision: 4, fields_changed: ["metadata"] }
      },
      {
        kind: "outline.node_updated",
        payload: { outline_id: id, before_revision: 4, after_revision: 5, fields_changed: ["order_index"] }
      },
      {
        kind: "outline.node_updated",
        payload: {
          outline_id: id,
          before_revision: 5,
          after_revision: 6,
          fields_changed: ["title", "body", "metadata", "order_index"]
        }
      }
    ]);
    const keys = await client.system<{ count: number }[]>`
      select count(*)::int as count from idempotency_keys where tenant_id = ${fixture.ctx.tenantId}
    `;
    expect(keys[0]?.count).toBe(0);
  });

  it("stale 即使提交等值也返回权威 current，非法字段和跨租户均零写入", async () => {
    const fixture = await seedProject();
    const other = await seedProject();
    const id = await seedNode(fixture, null, 0, "原标题");
    const app = makeApp(fixture.ctx);
    const unauthenticated = await app.request(`/api/v1/outlines/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: 1 })
    });
    expect(unauthenticated.status).toBe(401);
    const noCsrf = await app.request(`/api/v1/outlines/${id}`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ revision: 1 })
    });
    expect(noCsrf.status).toBe(403);
    const updated = await patchNode(app, id, { revision: 1, title: "新标题" });
    expect(updated.status).toBe(200);
    const stale = await patchNode(app, id.toUpperCase(), { revision: 1, title: "新标题" });
    expect(stale.status).toBe(409);
    const conflict = OutlineErrorResponseSchema.parse(await stale.json());
    expect(conflict).toMatchObject({
      error_code: "outline.revision_conflict",
      current: { id, revision: 2, title: "新标题" }
    });
    for (const body of [
      { revision: 2, parent_id: null },
      { revision: 2, node_type: "scene" },
      { title: "缺 revision" }
    ]) {
      const invalid = await patchNode(app, id, body);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error_code: "request.validation_failed" });
    }
    const foreign = await patchNode(makeApp(other.ctx), id, { revision: 2, title: "越权" });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error_code: "outline.not_found" });
    const invalidId = await patchNode(app, "not-a-uuid", { revision: 2 });
    expect(invalidId.status).toBe(404);
    await client.system`update projects set deleted_at = now() where id = ${fixture.projectId}`;
    const deletedProject = await patchNode(app, id, { revision: 2, title: "拒绝" });
    expect(deletedProject.status).toBe(404);
    expect(await deletedProject.json()).toMatchObject({ error_code: "outline.not_found" });
    const rows = await client.system<
      { revision: number; title: string }[]
    >`select revision, title from outlines where id = ${id}`;
    expect(rows).toEqual([{ revision: 2, title: "新标题" }]);
    expect(await eventCount(fixture)).toBe(1);
  });

  it("同级排序碰撞返回稳定 409，业务行与事件不变", async () => {
    const fixture = await seedProject();
    const first = await seedNode(fixture, null, 0, "一");
    await seedNode(fixture, null, 1, "二");
    const response = await patchNode(makeApp(fixture.ctx), first, { revision: 1, order_index: 1 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error_code: "outline.order_conflict" });
    const rows = await client.system<
      { revision: number; order_index: number }[]
    >`select revision, order_index from outlines where id = ${first}`;
    expect(rows).toEqual([{ revision: 1, order_index: 0 }]);
    expect(await eventCount(fixture)).toBe(0);
  });

  it("两个同 revision 竞争 CAS 只允许一个成功，另一方得到提交后的 current", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "原标题");
    const barrier = makeBarrier();
    const app = makeApp(fixture.ctx, createService(instrumentTransactions({ beforeUpdate: barrier.arrive })));
    const responses = await Promise.all([
      patchNode(app, id, { revision: 1, title: "并发一" }),
      patchNode(app, id, { revision: 1, title: "并发二" })
    ]);
    expect(barrier.count()).toBe(2);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = responses.find((response) => response.status === 200);
    const loser = responses.find((response) => response.status === 409);
    if (winner === undefined || loser === undefined) throw new Error("缺少竞争结果");
    const success = (await winner.json()) as { data: unknown };
    const node = OutlineNodeResourceSchema.parse(success.data);
    const conflict = OutlineErrorResponseSchema.parse(await loser.json());
    expect(conflict).toMatchObject({ error_code: "outline.revision_conflict", current: node });
    expect(node.revision).toBe(2);
    expect(await eventCount(fixture)).toBe(1);
  });

  it("事件写入失败回滚节点、revision 和时间戳", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "原标题");
    const before = await client.system<{ revision: number; title: string; updated_at: string }[]>`
      select revision, title, updated_at::text from outlines where id = ${id}
    `;
    const app = makeApp(fixture.ctx, createService(instrumentTransactions({ failEvent: true })));
    const response = await patchNode(app, id, { revision: 1, title: "不应提交" });
    expect(response.status).toBe(500);
    const after = await client.system<{ revision: number; title: string; updated_at: string }[]>`
      select revision, title, updated_at::text from outlines where id = ${id}
    `;
    expect(after).toEqual(before);
    expect(await eventCount(fixture)).toBe(0);
  });

  it("更新命令挂起时冻结 metadata，调用方后续改动不影响写入", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "原标题");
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
    const command: PatchOutlineCommand = { outlineId: id, revision: 1, metadata };
    const requestContext: RequestContext = {
      requestId: createUuidV7(),
      traceId: createUuidV7(),
      startedAt: new Date()
    };
    const pending = service.patchOutline(fixture.ctx, requestContext, command);
    await entered;
    metadata.nested.title = "后续篡改";
    release();
    const updated = await pending;
    expect(updated.metadata).toEqual({ nested: { title: "原始值" } });
    const rows = await client.system<{ metadata: unknown }[]>`select metadata from outlines where id = ${id}`;
    expect(rows[0]?.metadata).toEqual({ nested: { title: "原始值" } });
    expect(await eventCount(fixture)).toBe(1);
  });

  it("可将深层历史 metadata 修复为合法配置，而非在比较时栈溢出", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "历史节点");
    const deepJson = `${'{"nested":'.repeat(2500)}0${"}".repeat(2500)}`;
    await client.system`update outlines set metadata = ${deepJson}::jsonb where id = ${id}`;
    const response = await patchNode(makeApp(fixture.ctx), id, { revision: 1, metadata: { repaired: true } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown };
    expect(OutlineNodeResourceSchema.parse(body.data)).toMatchObject({
      revision: 2,
      metadata: { repaired: true }
    });
    expect(await eventCount(fixture)).toBe(1);
  });
});

describe("#198 Outline 叶子删除真实 PG 与 HTTP", () => {
  it("只软删叶子、推进 revision，重放原快照且只产生一条事件", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    const child = await seedNode(fixture, parent, 4, "叶子");
    const app = makeApp(fixture.ctx);
    const key = `outline.delete:${createUuidV7()}`;
    const first = await deleteNode(app, child, key, 1);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { data: unknown };
    const result = OutlineDeleteResponseSchema.parse(firstBody.data);
    expect(result).toEqual({ deleted: true, outline_id: child, revision: 2 });
    const replay = await deleteNode(app, child.toUpperCase(), key, 1);
    expect(replay.status).toBe(200);
    expect((await replay.json()) as { data: unknown }).toMatchObject({ data: result });
    const conflict = await deleteNode(app, child, key, 2);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error_code: "request.idempotency_conflict" });
    const fresh = await deleteNode(app, child, `outline.delete:${createUuidV7()}`, 2);
    expect(fresh.status).toBe(404);
    expect(await fresh.json()).toMatchObject({ error_code: "outline.not_found" });
    const rows = await client.system<{ id: string; revision: number; deleted: boolean }[]>`
      select id, revision, deleted_at is not null as deleted from outlines where id in (${parent}, ${child}) order by id
    `;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === parent)).toMatchObject({ revision: 1, deleted: false });
    expect(rows.find((row) => row.id === child)).toMatchObject({ revision: 2, deleted: true });
    const events = await client.system<{ kind: string; payload: unknown }[]>`
      select kind, payload from event_store where project_id = ${fixture.projectId}
    `;
    expect(events).toEqual([
      {
        kind: "outline.node_deleted",
        payload: {
          outline_id: child,
          before_revision: 1,
          after_revision: 2,
          parent_id: parent,
          order_index: 4
        }
      }
    ]);
    const snapshots = await client.system<
      { status: string; response_status: number; response_body: unknown }[]
    >`
      select status, response_status, response_body from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(snapshots).toEqual([{ status: "succeeded", response_status: 200, response_body: result }]);
    const treeResponse = await app.request(`/api/v1/projects/${fixture.projectId}/outline`, { headers });
    const treeBody = (await treeResponse.json()) as { data: unknown };
    const tree = OutlineTreeResponseSchema.parse(treeBody.data);
    expect(tree.nodes.map((node) => node.id)).toEqual([parent]);
    expect(tree.nodes[0]?.children).toEqual([]);
  });

  it("stale 先于 has_children，失败快照在后续更新后仍按原样重放", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    const child = await seedNode(fixture, parent, 0, "子节点");
    const app = makeApp(fixture.ctx);
    const key = `outline.delete:${createUuidV7()}`;
    const stale = await deleteNode(app, parent, key, 2);
    expect(stale.status).toBe(409);
    const staleBody = OutlineErrorResponseSchema.parse(await stale.json());
    expect(staleBody).toMatchObject({
      error_code: "outline.revision_conflict",
      current: { id: parent, revision: 1 }
    });
    const update = await patchNode(app, parent, { revision: 1, title: "后来更新" });
    expect(update.status).toBe(200);
    const replay = await deleteNode(app, parent, key, 2);
    expect(replay.status).toBe(409);
    expect(OutlineErrorResponseSchema.parse(await replay.json())).toMatchObject({
      error_code: "outline.revision_conflict",
      current: { id: parent, revision: 1, title: "父节点" }
    });
    const hasChildren = await deleteNode(app, parent, `outline.delete:${createUuidV7()}`, 2);
    expect(hasChildren.status).toBe(409);
    const body: unknown = await hasChildren.json();
    expect(body).toMatchObject({ error_code: "outline.has_children" });
    expect(body).not.toHaveProperty("current");
    const rows = await client.system<{ id: string; deleted: boolean }[]>`
      select id, deleted_at is not null as deleted from outlines where id in (${parent}, ${child})
    `;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => !row.deleted)).toBe(true);
    expect(await eventCount(fixture)).toBe(1);
  });

  it("已软删子节点不阻止父叶子删除，不级联物理删除", async () => {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    const child = await seedNode(fixture, parent, 0, "历史子节点");
    await client.system`update outlines set deleted_at = now(), revision = 2 where id = ${child}`;
    const response = await deleteNode(makeApp(fixture.ctx), parent, `outline.delete:${createUuidV7()}`, 1);
    expect(response.status).toBe(200);
    const rows = await client.system<{ id: string; revision: number; deleted: boolean }[]>`
      select id, revision, deleted_at is not null as deleted from outlines where id in (${parent}, ${child})
    `;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.deleted && row.revision === 2)).toBe(true);
    expect(await eventCount(fixture)).toBe(1);
  });

  it("未认证、CSRF、key、body 和跨租户拒绝不会改变目标节点", async () => {
    const fixture = await seedProject();
    const other = await seedProject();
    const id = await seedNode(fixture, null, 0, "叶子");
    const app = makeApp(fixture.ctx);
    const url = `/api/v1/outlines/${id}/delete`;
    const unauth = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"revision":1}'
    });
    expect(unauth.status).toBe(401);
    const noCsrf = await app.request(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: '{"revision":1}'
    });
    expect(noCsrf.status).toBe(403);
    const badKey = await deleteNode(app, id, "outline.delete:bad", 1);
    expect(badKey.status).toBe(400);
    const badRevision = await deleteNode(app, id, `outline.delete:${createUuidV7()}`, 0);
    expect(badRevision.status).toBe(400);
    const foreign = await deleteNode(makeApp(other.ctx), id, `outline.delete:${createUuidV7()}`, 1);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error_code: "outline.not_found" });
    const rows = await client.system<{ revision: number; deleted: boolean }[]>`
      select revision, deleted_at is not null as deleted from outlines where id = ${id}
    `;
    expect(rows).toEqual([{ revision: 1, deleted: false }]);
    expect(await eventCount(fixture)).toBe(0);
  });

  it.each([
    ["事件写入", { failEvent: true }, "failed_retryable"],
    ["成功状态写入", { failSuccessWrite: true }, "failed_retryable"],
    ["删除 CAS", { failDeleteCas: true }, "failed_retryable"]
  ])("%s失败时节点和事件回滚并保留可重试状态", async (_label, hooks, expectedStatus) => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "叶子");
    const key = `outline.delete:${createUuidV7()}`;
    const app = makeApp(fixture.ctx, createService(instrumentTransactions(hooks)));
    const response = await deleteNode(app, id, key, 1);
    expect(response.status).toBe(500);
    const rows = await client.system<{ revision: number; deleted: boolean }[]>`
      select revision, deleted_at is not null as deleted from outlines where id = ${id}
    `;
    expect(rows).toEqual([{ revision: 1, deleted: false }]);
    expect(await eventCount(fixture)).toBe(0);
    const state = await client.system<{ status: string }[]>`
      select status from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(state[0]?.status).toBe(expectedStatus);
  });

  it("删除成功快照投影失败时回滚节点和事件并冻结最终失败", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "叶子");
    const key = `outline.delete:${createUuidV7()}`;
    const app = makeApp(
      fixture.ctx,
      createService(withTenantTransaction, outlineRecordToResource, () => {
        throw new Error("注入删除快照故障");
      })
    );
    const response = await deleteNode(app, id, key, 1);
    expect(response.status).toBe(500);
    const rows = await client.system<{ revision: number; deleted: boolean }[]>`
      select revision, deleted_at is not null as deleted from outlines where id = ${id}
    `;
    expect(rows).toEqual([{ revision: 1, deleted: false }]);
    expect(await eventCount(fixture)).toBe(0);
    const state = await client.system<{ status: string }[]>`
      select status from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(state[0]?.status).toBe("failed_final");
  });

  it("仓储删除 CAS 的 revision 不匹配时不修改活动节点", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "叶子");
    const result = await withTenantTransaction(fixture.ctx, (tx) =>
      tx.outlines.softDeleteOutline({ outlineId: id, expectedRevision: 2 })
    );
    expect(result).toBeNull();
    const rows = await client.system<{ revision: number; deleted: boolean }[]>`
      select revision, deleted_at is not null as deleted from outlines where id = ${id}
    `;
    expect(rows).toEqual([{ revision: 1, deleted: false }]);
  });

  it("深层历史 metadata 的 stale current 能持久冻结并按同 key 原样重放", async () => {
    const fixture = await seedProject();
    const id = await seedNode(fixture, null, 0, "历史节点");
    const deepJson = `${'{"nested":'.repeat(5000)}0${"}".repeat(5000)}`;
    await client.system`update outlines set metadata = ${deepJson}::jsonb, revision = 2 where id = ${id}`;
    const app = makeApp(fixture.ctx);
    const key = `outline.delete:${createUuidV7()}`;
    const first = await deleteNode(app, id, key, 1);
    expect(first.status).toBe(409);
    const firstBody = OutlineErrorResponseSchema.parse(await first.json());
    expect(firstBody.error_code).toBe("outline.revision_conflict");
    const state = await client.system<{ status: string }[]>`
      select status from idempotency_keys where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${key}
    `;
    expect(state[0]?.status).toBe("failed_final");
    const replay = await deleteNode(app, id, key, 1);
    expect(replay.status).toBe(409);
    const replayBody = OutlineErrorResponseSchema.parse(await replay.json());
    expect(replayBody.error_code).toBe("outline.revision_conflict");
    if (replayBody.error_code !== "outline.revision_conflict") throw new Error("冲突响应类型错误");
    let value: unknown = replayBody.current.metadata;
    for (let index = 0; index < 5000; index += 1) value = Reflect.get(Object(value), "nested");
    expect(value).toBe(0);
    expect(await eventCount(fixture)).toBe(0);
  });

  it("幂等 JSONB 快照保留原有序列化语义并支持深层成功快照", async () => {
    const fixture = await seedProject();
    async function begin(key: string): Promise<string> {
      const result = await withTenantTransaction(fixture.ctx, (tx) =>
        tx.idempotency.begin({
          tenantId: fixture.ctx.tenantId,
          userId: fixture.ctx.userId,
          operationType: "outline.create",
          idempotencyKey: key,
          requestHash: "a".repeat(64),
          expiresAt: new Date(Date.now() + 60000)
        })
      );
      if (result.kind !== "started") throw new Error("测试幂等记录未启动");
      return result.record.id;
    }
    const normalId = await begin(newKey());
    const normal = {
      date: new Date("2026-01-01T00:00:00Z"),
      omitted: undefined,
      array: [undefined, Infinity],
      ["__proto__"]: { value: 1 }
    };
    await withTenantTransaction(fixture.ctx, (tx) =>
      tx.idempotency.markSucceeded({
        id: normalId,
        responseStatus: 200,
        responseBody: normal
      })
    );
    const normalRows = await client.system<
      { response_body: unknown }[]
    >`select response_body from idempotency_keys where id = ${normalId}`;
    expect(normalRows[0]?.response_body).toEqual(JSON.parse(JSON.stringify(normal)));

    const nullId = await begin(newKey());
    await withTenantTransaction(fixture.ctx, (tx) =>
      tx.idempotency.markSucceeded({ id: nullId, responseStatus: 200, responseBody: null })
    );
    const nullRows = await client.system<
      { sql_null: boolean }[]
    >`select response_body is null as sql_null from idempotency_keys where id = ${nullId}`;
    expect(nullRows[0]?.sql_null).toBe(true);

    const deepId = await begin(newKey());
    let deep: unknown = 7;
    for (let index = 0; index < 5000; index += 1) deep = { nested: deep };
    await withTenantTransaction(fixture.ctx, (tx) =>
      tx.idempotency.markSucceeded({ id: deepId, responseStatus: 200, responseBody: deep })
    );
    const deepRows = await client.system<
      { response_body: unknown }[]
    >`select response_body from idempotency_keys where id = ${deepId}`;
    let value: unknown = deepRows[0]?.response_body;
    for (let index = 0; index < 5000; index += 1) value = Reflect.get(Object(value), "nested");
    expect(value).toBe(7);
  });
});

describe("#199 child-create 与 parent-delete 真实锁交错", () => {
  async function runSchedule(first: "create" | "delete"): Promise<void> {
    const fixture = await seedProject();
    const parent = await seedNode(fixture, null, 0, "父节点");
    const createKey = newKey();
    const deleteKey = `outline.delete:${createUuidV7()}`;
    let acquired: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holdingApp = makeApp(
      fixture.ctx,
      createService(
        instrumentTransactions({
          afterParentLock: async () => {
            acquired();
            await gate;
          }
        })
      )
    );
    const waitingApp = makeApp(fixture.ctx);
    const createBody = { parent_id: parent, node_type: "scene", title: "并发子节点" };
    const holder =
      first === "create"
        ? postNode(holdingApp, fixture.projectId, createKey, createBody)
        : deleteNode(holdingApp, parent, deleteKey, 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, 3000);
    });
    const ready = await Promise.race([entered.then(() => true), holder.then(() => false), timeout]);
    clearTimeout(timer);
    let waiter: Promise<Response> | undefined;
    let waited = false;
    try {
      if (ready) {
        waiter =
          first === "create"
            ? deleteNode(waitingApp, parent, deleteKey, 1)
            : postNode(waitingApp, fixture.projectId, createKey, createBody);
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const waiting = await client.app<{ count: number }[]>`
            select count(*)::int as count from pg_stat_activity
            where usename = current_user and wait_event_type = 'Lock'
              and lower(query) like '%from "outlines"%' and lower(query) like '%for update%'
          `;
          if ((waiting[0]?.count ?? 0) > 0) {
            waited = true;
            break;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
      }
    } finally {
      release();
    }
    const firstResponse = await holder;
    const secondResponse = waiter === undefined ? undefined : await waiter;
    expect(ready).toBe(true);
    expect(waited).toBe(true);
    if (secondResponse === undefined) throw new Error("缺少并发等待请求");
    const createResponse = first === "create" ? firstResponse : secondResponse;
    const deleteResponse = first === "delete" ? firstResponse : secondResponse;
    const rows = await client.system<
      { id: string; parent_id: string | null; revision: number; deleted: boolean }[]
    >`
      select id, parent_id, revision, deleted_at is not null as deleted from outlines where project_id = ${fixture.projectId}
    `;
    const events = await client.system<{ kind: string; entity_ref: unknown }[]>`
      select kind, entity_ref from event_store where project_id = ${fixture.projectId}
    `;
    const records = await client.system<
      { idempotency_key: string; status: string; error_code: string | null; response_body: unknown }[]
    >`
      select idempotency_key, status, error_code, response_body from idempotency_keys
      where tenant_id = ${fixture.ctx.tenantId} and idempotency_key in (${createKey}, ${deleteKey})
    `;
    expect(records).toHaveLength(2);
    const createRecord = records.find((record) => record.idempotency_key === createKey);
    const deleteRecord = records.find((record) => record.idempotency_key === deleteKey);
    if (first === "create") {
      const child = await createdNode(createResponse);
      expect(deleteResponse.status).toBe(409);
      expect(await deleteResponse.json()).toMatchObject({ error_code: "outline.has_children" });
      expect(rows.find((row) => row.id === parent)).toMatchObject({ revision: 1, deleted: false });
      expect(rows.find((row) => row.id === child.id)).toMatchObject({
        parent_id: parent,
        revision: 1,
        deleted: false
      });
      expect(events).toEqual([
        { kind: "outline.node_created", entity_ref: { kind: "outline", id: child.id } }
      ]);
      expect(createRecord).toMatchObject({
        status: "succeeded",
        error_code: null,
        response_body: { id: child.id }
      });
      expect(deleteRecord).toMatchObject({ status: "failed_final", error_code: "outline.has_children" });
    } else {
      expect(deleteResponse.status).toBe(200);
      expect((await deleteResponse.json()) as { data: unknown }).toMatchObject({
        data: { deleted: true, outline_id: parent, revision: 2 }
      });
      expect(createResponse.status).toBe(404);
      expect(await createResponse.json()).toMatchObject({ error_code: "outline.not_found" });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: parent, revision: 2, deleted: true });
      expect(events).toEqual([{ kind: "outline.node_deleted", entity_ref: { kind: "outline", id: parent } }]);
      expect(deleteRecord).toMatchObject({
        status: "succeeded",
        error_code: null,
        response_body: { outline_id: parent, revision: 2 }
      });
      expect(createRecord).toMatchObject({ status: "failed_final", error_code: "outline.not_found" });
    }
    const damaged = await client.system<{ count: number }[]>`
      select count(*)::int as count from outlines child join outlines parent
        on parent.id = child.parent_id and parent.tenant_id = child.tenant_id and parent.project_id = child.project_id
      where child.project_id = ${fixture.projectId} and child.deleted_at is null and parent.deleted_at is not null
    `;
    expect(damaged[0]?.count).toBe(0);
  }

  it("create 先持锁并提交时 delete 返回 has_children，重复三轮", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) await runSchedule("create");
  });

  it("delete 先持锁并提交时 create 返回 not_found，重复三轮", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) await runSchedule("delete");
  });
});

describe("#176 Outline 真实 PostgreSQL 纵切验收", () => {
  it("空树经创建、读取、更新、冲突与叶子删除重放形成完整闭环", async () => {
    const fixture = await seedProject();
    const app = makeApp(fixture.ctx);
    const treeUrl = `/api/v1/projects/${fixture.projectId}/outline`;
    const empty = await app.request(treeUrl, { headers });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ data: { project_id: fixture.projectId, nodes: [] } });

    const rootKey = newKey();
    const childKey = newKey();
    const root = await createdNode(
      await postNode(app, fixture.projectId, rootKey, {
        node_type: "act",
        title: "第一幕"
      })
    );
    const child = await createdNode(
      await postNode(app, fixture.projectId, childKey, {
        parent_id: root.id,
        node_type: "scene",
        title: "第一场"
      })
    );
    const loaded = await app.request(treeUrl, { headers });
    expect(loaded.status).toBe(200);
    const loadedBody = (await loaded.json()) as { data: unknown };
    expect(OutlineTreeResponseSchema.parse(loadedBody.data).nodes).toMatchObject([
      { id: root.id, revision: 1, children: [{ id: child.id, revision: 1, title: "第一场" }] }
    ]);

    const updated = await patchNode(app, child.id, { revision: 1, title: "修改后的场景" });
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as { data: unknown };
    expect(OutlineNodeResourceSchema.parse(updatedBody.data)).toMatchObject({
      id: child.id,
      title: "修改后的场景",
      revision: 2
    });
    const noOp = await patchNode(app, child.id, { revision: 2, title: "修改后的场景" });
    expect(noOp.status).toBe(200);
    const noOpBody = (await noOp.json()) as { data: unknown };
    expect(OutlineNodeResourceSchema.parse(noOpBody.data).revision).toBe(2);
    const stale = await patchNode(app, child.id, { revision: 1, title: "过期的写入" });
    expect(stale.status).toBe(409);
    expect(OutlineErrorResponseSchema.parse(await stale.json())).toMatchObject({
      error_code: "outline.revision_conflict",
      current: { id: child.id, revision: 2, title: "修改后的场景" }
    });
    expect(await eventCount(fixture)).toBe(3);

    const parentDeleteKey = `outline.delete:${createUuidV7()}`;
    const blocked = await deleteNode(app, root.id, parentDeleteKey, 1);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error_code: "outline.has_children" });
    const deleteKey = `outline.delete:${createUuidV7()}`;
    const deleted = await deleteNode(app, child.id, deleteKey, 2);
    expect(deleted.status).toBe(200);
    const deleteBody = (await deleted.json()) as { data: unknown };
    const snapshot = OutlineDeleteResponseSchema.parse(deleteBody.data);
    expect(snapshot).toEqual({ deleted: true, outline_id: child.id, revision: 3 });
    const replay = await deleteNode(app, child.id, deleteKey, 2);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ data: snapshot });
    const finalRead = await app.request(treeUrl, { headers });
    expect(finalRead.status).toBe(200);
    const finalBody = (await finalRead.json()) as { data: unknown };
    expect(OutlineTreeResponseSchema.parse(finalBody.data).nodes).toMatchObject([
      { id: root.id, revision: 1, children: [] }
    ]);

    const rows = await client.system<{ id: string; revision: number; deleted: boolean }[]>`
      select id, revision, deleted_at is not null as deleted from outlines where project_id = ${fixture.projectId}
    `;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === root.id)).toMatchObject({ revision: 1, deleted: false });
    expect(rows.find((row) => row.id === child.id)).toMatchObject({ revision: 3, deleted: true });
    const events = await client.system<
      { kind: string; entity_ref: { id: string; kind: string }; stream_revision: number }[]
    >`
      select kind, entity_ref, stream_revision from event_store
      where project_id = ${fixture.projectId} order by stream_revision
    `;
    expect(events).toHaveLength(4);
    expect(events.filter((event) => event.entity_ref.id === root.id)).toEqual([
      { kind: "outline.node_created", entity_ref: { kind: "outline", id: root.id }, stream_revision: 1 }
    ]);
    expect(events.filter((event) => event.entity_ref.id === child.id)).toEqual([
      { kind: "outline.node_created", entity_ref: { kind: "outline", id: child.id }, stream_revision: 1 },
      { kind: "outline.node_updated", entity_ref: { kind: "outline", id: child.id }, stream_revision: 2 },
      { kind: "outline.node_deleted", entity_ref: { kind: "outline", id: child.id }, stream_revision: 3 }
    ]);
    const records = await client.system<
      { idempotency_key: string; status: string; error_code: string | null }[]
    >`
      select idempotency_key, status, error_code from idempotency_keys where tenant_id = ${fixture.ctx.tenantId}
    `;
    expect(records).toHaveLength(4);
    expect(records.find((record) => record.idempotency_key === rootKey)).toMatchObject({
      status: "succeeded"
    });
    expect(records.find((record) => record.idempotency_key === childKey)).toMatchObject({
      status: "succeeded"
    });
    expect(records.find((record) => record.idempotency_key === parentDeleteKey)).toMatchObject({
      status: "failed_final",
      error_code: "outline.has_children"
    });
    expect(records.find((record) => record.idempotency_key === deleteKey)).toMatchObject({
      status: "succeeded"
    });
  });
});
