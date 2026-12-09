/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证大纲节点归属、排序、软删和 RLS 约束。
 */

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDbClient, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { DbClient } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

import { outlines } from "../../packages/core/src/db/schema.ts";
import { toOutlineRecord } from "../../packages/core/src/repositories/pg/mappers.ts";
import { roles } from "./test-roles.ts";

let client: DbClient;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
});

afterAll(async () => {
  await client.close();
});

interface Owner {
  readonly tenantId: string;
  readonly userId: string;
  readonly projectId: string;
}

async function seedOwner(): Promise<Owner> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@outline.test`})`;
  await client.system`
    insert into tenants (id, name, owner_user_id) values (${tenantId}, ${tenantId}, ${userId})
  `;
  await client.system`
    insert into projects (id, tenant_id, title, template_id, git_repo_path)
    values (${projectId}, ${tenantId}, ${projectId}, 'xuanhuan', ${`repos/${projectId}`})
  `;
  return { tenantId, userId, projectId };
}

async function seedProject(tenantId: string): Promise<string> {
  const projectId = createUuidV7();
  await client.system`
    insert into projects (id, tenant_id, title, template_id, git_repo_path)
    values (${projectId}, ${tenantId}, ${projectId}, 'xuanhuan', ${`repos/${projectId}`})
  `;
  return projectId;
}

async function insertNode(
  owner: Owner,
  parentId: string | null,
  orderIndex: number,
  metadataJson = "{}"
): Promise<string> {
  const id = createUuidV7();
  await client.system`
    insert into outlines (id, tenant_id, project_id, parent_id, order_index, node_type, title, metadata)
    values (${id}, ${owner.tenantId}, ${owner.projectId}, ${parentId}, ${orderIndex}, 'act', '节点', ${metadataJson}::text::jsonb)
  `;
  return id;
}

describe("#193 Outline 数据库约束", () => {
  it("目录包含精确的复合归属、active 顺序和强制 tenant RLS", async () => {
    const indexes = await client.system<
      {
        name: string;
        is_unique: boolean;
        nulls_not_distinct: boolean;
        definition: string;
        predicate: string | null;
      }[]
    >`
      select c.relname as name, i.indisunique as is_unique,
             i.indnullsnotdistinct as nulls_not_distinct,
             pg_get_indexdef(i.indexrelid) as definition,
             pg_get_expr(i.indpred, i.indrelid) as predicate
      from pg_index i join pg_class c on c.oid = i.indexrelid
      where i.indrelid = 'public.outlines'::regclass
    `;
    expect(indexes.find((index) => index.name === "outlines_tenant_project_id_idx")).toMatchObject({
      is_unique: true,
      predicate: null
    });
    expect(indexes.find((index) => index.name === "outlines_tenant_project_id_idx")?.definition).toContain(
      "(tenant_id, project_id, id)"
    );
    expect(indexes.find((index) => index.name === "outlines_active_sibling_order_idx")).toMatchObject({
      is_unique: true,
      nulls_not_distinct: true,
      predicate: "(deleted_at IS NULL)"
    });
    expect(indexes.find((index) => index.name === "outlines_active_sibling_order_idx")?.definition).toContain(
      "(tenant_id, project_id, parent_id, order_index)"
    );
    expect(indexes.find((index) => index.name === "outlines_active_tree_idx")).toMatchObject({
      is_unique: false,
      predicate: "(deleted_at IS NULL)"
    });
    expect(indexes.find((index) => index.name === "outlines_active_tree_idx")?.definition).toContain(
      "(tenant_id, project_id, parent_id NULLS FIRST, order_index, id)"
    );

    const constraints = await client.system<{ conname: string; definition: string }[]>`
      select conname, pg_get_constraintdef(oid) as definition
      from pg_constraint where conrelid = 'public.outlines'::regclass and contype = 'f'
    `;
    expect(constraints.find((row) => row.conname === "outlines_project_owner_fk")?.definition).toContain(
      "FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id) ON DELETE RESTRICT"
    );
    expect(constraints.find((row) => row.conname === "outlines_parent_owner_fk")?.definition).toContain(
      "FOREIGN KEY (tenant_id, project_id, parent_id) REFERENCES outlines(tenant_id, project_id, id) ON DELETE RESTRICT"
    );

    const security = await client.system<
      {
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        qual: string;
        with_check: string;
        can_delete: boolean;
      }[]
    >`
      select c.relrowsecurity, c.relforcerowsecurity, p.qual, p.with_check,
             has_table_privilege(${roles.app}, 'public.outlines', 'DELETE') as can_delete
      from pg_class c join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
      where c.oid = 'public.outlines'::regclass and p.policyname = 'outlines_current'
    `;
    expect(security).toHaveLength(1);
    expect(security[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true, can_delete: false });
    expect(security[0]?.qual).toContain("app.tenant_id");
    expect(security[0]?.with_check).toContain("app.tenant_id");
  });

  it("多层树的根和子层均拒绝排序碰撞，软删后可复用但保留历史", async () => {
    const owner = await seedOwner();
    const root = await insertNode(owner, null, 0);
    const child = await insertNode(owner, root, 0, '{"__proto__":{"sentinel":1},"tone":"紧张"}');
    const grandchild = await insertNode(owner, child, 0);
    const otherRoot = await insertNode(owner, null, 1);
    const otherChild = await insertNode(owner, otherRoot, 0);
    const deletedRoot = await insertNode(owner, null, 2);

    await expect(insertNode(owner, null, 0)).rejects.toMatchObject({
      code: "23505",
      constraint_name: "outlines_active_sibling_order_idx"
    });
    await expect(insertNode(owner, root, 0)).rejects.toMatchObject({
      code: "23505",
      constraint_name: "outlines_active_sibling_order_idx"
    });

    await client.system`update outlines set deleted_at = now() where id = ${grandchild}`;
    const replacement = await insertNode(owner, child, 0);
    await client.system`update outlines set deleted_at = now() where id = ${deletedRoot}`;
    const replacementRoot = await insertNode(owner, null, 2);
    const rows = await client.system<
      { id: string; parent_id: string | null; deleted: boolean; revision: number }[]
    >`
      select id, parent_id, deleted_at is not null as deleted, revision from outlines
      where project_id = ${owner.projectId} order by id
    `;
    expect(rows).toHaveLength(8);
    expect(rows).toContainEqual({ id: grandchild, parent_id: child, deleted: true, revision: 1 });
    expect(rows).toContainEqual({ id: replacement, parent_id: child, deleted: false, revision: 1 });
    expect(rows).toContainEqual({ id: deletedRoot, parent_id: null, deleted: true, revision: 1 });
    expect(rows).toContainEqual({ id: replacementRoot, parent_id: null, deleted: false, revision: 1 });
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([root, child, otherRoot, otherChild]));

    const [selected] = await drizzle(client.system).select().from(outlines).where(eq(outlines.id, child));
    if (selected === undefined) throw new Error("应读回已写入的大纲子节点");
    const mapped = toOutlineRecord(selected);
    expect(mapped).toMatchObject({
      id: child,
      tenantId: owner.tenantId,
      projectId: owner.projectId,
      parentId: root,
      orderIndex: 0,
      revision: 1
    });
    expect(Object.hasOwn(mapped.metadata, "__proto__")).toBe(true);
    expect(mapped.metadata["__proto__"]).toEqual({ sentinel: 1 });
    expect(mapped.metadata["tone"]).toBe("紧张");
  });

  it("绕过 Service 仍拒绝跨 tenant/project 父节点和无效项目归属", async () => {
    const a = await seedOwner();
    const b = await seedOwner();
    const anotherProject = await seedProject(a.tenantId);
    const rootA = await insertNode(a, null, 0);
    const rootB = await insertNode(b, null, 0);
    const wrongProject = { ...a, projectId: anotherProject };

    await expect(insertNode(wrongProject, rootA, 0)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "outlines_parent_owner_fk"
    });
    await expect(insertNode(a, rootB, 1)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "outlines_parent_owner_fk"
    });
    await expect(insertNode(a, createUuidV7(), 1)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "outlines_parent_owner_fk"
    });
    await expect(insertNode({ ...a, projectId: b.projectId }, null, 0)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "outlines_project_owner_fk"
    });
    await expect(insertNode({ ...a, projectId: createUuidV7() }, null, 0)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "outlines_project_owner_fk"
    });
    const counts = await client.system<{ project_id: string; n: number }[]>`
      select project_id, count(*)::int as n from outlines
      where project_id in (${a.projectId}, ${b.projectId}, ${anotherProject}) group by project_id
    `;
    expect(counts).toHaveLength(2);
    expect(counts).toEqual(
      expect.arrayContaining([
        { project_id: a.projectId, n: 1 },
        { project_id: b.projectId, n: 1 }
      ])
    );
  });

  it("app_user 只能读取和写入当前 tenant，且不能物理删除", async () => {
    const a = await seedOwner();
    const b = await seedOwner();
    const idA = await insertNode(a, null, 0);
    const idB = await insertNode(b, null, 0);
    const visible = await client.app.begin(async (sql) => {
      await sql`select set_config('app.tenant_id', ${a.tenantId}, true)`;
      return sql<{ id: string }[]>`select id from outlines where id in (${idA}, ${idB})`;
    });
    expect(visible).toEqual([{ id: idA }]);
    const crossUpdate = await client.app.begin(async (sql) => {
      await sql`select set_config('app.tenant_id', ${a.tenantId}, true)`;
      return sql<{ id: string }[]>`update outlines set title = '越权修改' where id = ${idB} returning id`;
    });
    expect(crossUpdate).toEqual([]);
    const untouched = await client.system<{ title: string }[]>`select title from outlines where id = ${idB}`;
    expect(untouched).toEqual([{ title: "节点" }]);

    const ownId = createUuidV7();
    await client.app.begin(async (sql) => {
      await sql`select set_config('app.tenant_id', ${a.tenantId}, true)`;
      await sql`
        insert into outlines (id, tenant_id, project_id, order_index, node_type, title)
        values (${ownId}, ${a.tenantId}, ${a.projectId}, 1, 'act', '本租户节点')
      `;
    });
    const own = await client.system<{ id: string }[]>`select id from outlines where id = ${ownId}`;
    expect(own).toEqual([{ id: ownId }]);

    const rejectedId = createUuidV7();
    await expect(
      client.app.begin(async (sql) => {
        await sql`select set_config('app.tenant_id', ${a.tenantId}, true)`;
        await sql`
          insert into outlines (id, tenant_id, project_id, order_index, node_type, title)
          values (${rejectedId}, ${b.tenantId}, ${b.projectId}, 2, 'act', '拒绝')
        `;
      })
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      client.app.begin(async (sql) => {
        await sql`select set_config('app.tenant_id', ${a.tenantId}, true)`;
        await sql`delete from outlines where id = ${idA}`;
      })
    ).rejects.toMatchObject({ code: "42501" });
    const rejected = await client.system<{ n: number }[]>`
      select count(*)::int as n from outlines where id = ${rejectedId}
    `;
    expect(rejected[0]?.n).toBe(0);
  });

  it("拒绝畸形 metadata、revision、排序和节点类型，不留下行", async () => {
    const owner = await seedOwner();
    const metadataId = createUuidV7();
    const revisionId = createUuidV7();
    const orderId = createUuidV7();
    const typeId = createUuidV7();
    const titleId = createUuidV7();
    await expect(client.system`
      insert into outlines (id, tenant_id, project_id, order_index, node_type, title, metadata)
      values (${metadataId}, ${owner.tenantId}, ${owner.projectId}, 0, 'act', '节点', '[]'::jsonb)
    `).rejects.toMatchObject({ code: "23514", constraint_name: "outlines_metadata_object_check" });
    await expect(client.system`
      insert into outlines (id, tenant_id, project_id, order_index, node_type, title, revision)
      values (${revisionId}, ${owner.tenantId}, ${owner.projectId}, 0, 'act', '节点', 0)
    `).rejects.toMatchObject({ code: "23514" });
    await expect(client.system`
      insert into outlines (id, tenant_id, project_id, order_index, node_type, title)
      values (${orderId}, ${owner.tenantId}, ${owner.projectId}, -1, 'act', '节点')
    `).rejects.toMatchObject({ code: "23514" });
    await expect(client.system`
      insert into outlines (id, tenant_id, project_id, order_index, node_type, title)
      values (${typeId}, ${owner.tenantId}, ${owner.projectId}, 0, 'BAD-TYPE', '节点')
    `).rejects.toMatchObject({ code: "23514" });
    await expect(client.system`
      insert into outlines (id, tenant_id, project_id, order_index, node_type, title)
      values (${titleId}, ${owner.tenantId}, ${owner.projectId}, 0, 'act', '')
    `).rejects.toMatchObject({ code: "23514" });
    const rows = await client.system<{ n: number }[]>`
      select count(*)::int as n from outlines where project_id = ${owner.projectId}
    `;
    expect(rows[0]?.n).toBe(0);
  });
});
