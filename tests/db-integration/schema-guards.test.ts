/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证数据库 schema 防御性约束的事务、权限与回归边界。
 */

/**
 * schema / RLS 守护（code review #11 + #12）。需真 PG（pg_catalog），用 `pnpm test:db` 跑。
 *
 * #11：Drizzle schema 是手维护的 migration「查询层镜像」，过去只有枚举一致性测试守护，
 *      列名 / 可空的漂移无人抓。这里对每张表把 Drizzle 列（名 + 可空）与真 PG 比对，漂移即红。
 *      （类型 / 默认值因 Drizzle↔PG 命名映射复杂、易误报，暂不纳入；本测试专抓「漏列 / 可空翻转」这类高频漂移。）
 * #12：租户隔离全靠「每张 tenant 表都 FORCE RLS + 有 policy」，过去是 9 段手抄、无测试守护，
 *      将来新表漏 FORCE / 漏 policy 会静默关闭隔离。这里用 pg_catalog 断言所有带 tenant_id 列的表都达标。
 */
import { getTableColumns, getTableName } from "drizzle-orm";
import type { Table } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDbClient, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { DbClient } from "@narrative-maestro/core";

// 白盒：直接 reach 进 core 内部 schema（schema.ts 不进 core 公共 index，是查询层内部件）。
import {
  autoReviewScanWorkset,
  inviteCodes,
  originCredentials,
  chapters,
  cliGrants,
  cliContributions,
  materialVersions,
  materialSnapshots,
  materialPoints,
  materialStages,
  materialReferences,
  chapterDecisions,
  chapterVersions,
  conversationMessages,
  directorWritings,
  writingAttempts,
  conversations,
  eventStore,
  idempotencyKeys,
  legacyReviewUnresolved,
  llmGatewayAttempts,
  llmUsageEvents,
  outlines,
  projects,
  quotaMonthlyBuckets,
  reviewReports,
  rules,
  tenantMembers,
  tenants,
  users,
  volumes
} from "../../packages/core/src/db/schema.ts";

// core Repository 触及的全部表（Drizzle 镜像 vs 真 PG 比对范围）。
const TABLES: readonly Table[] = [
  inviteCodes,
  originCredentials,
  users,
  tenants,
  tenantMembers,
  projects,
  outlines,
  conversations,
  conversationMessages,
  directorWritings,
  writingAttempts,
  volumes,
  rules,
  chapters,
  cliGrants,
  cliContributions,
  materialVersions,
  materialSnapshots,
  materialPoints,
  materialStages,
  materialReferences,
  chapterDecisions,
  chapterVersions,
  eventStore,
  autoReviewScanWorkset,
  llmGatewayAttempts,
  llmUsageEvents,
  legacyReviewUnresolved,
  quotaMonthlyBuckets,
  reviewReports,
  idempotencyKeys
];

let client: DbClient;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
});

afterAll(async () => {
  await client.close();
});

describe("数据库测试隔离", () => {
  it("不复制 template1 中的其他数据", async () => {
    const [row] = await client.system<{ inherited: string | null }[]>`
      select to_regclass('public.nm_template_isolation_fixture')::text as inherited
    `;
    expect(row?.inherited).toBeNull();
  });
});

describe("#11 schema 漂移守护：Drizzle 镜像 vs 真 PG pg_catalog", () => {
  for (const table of TABLES) {
    const tableName = getTableName(table);
    it(`${tableName} 列名与可空一致`, async () => {
      const cols = Object.values(getTableColumns(table));
      const pgCols = await client.system<{ column_name: string; is_nullable: string }[]>`
        select attname as column_name, case when attnotnull then 'NO' else 'YES' end as is_nullable
        from pg_catalog.pg_attribute
        where attrelid = ${"public." + tableName}::regclass and attnum > 0 and not attisdropped
      `;
      // 列名集合一致（抓「Drizzle 漏列 / 多列」）。
      expect(cols.map((c) => c.name).sort()).toEqual(pgCols.map((c) => c.column_name).sort());
      // 可空一致（抓「notNull 翻转」）：Drizzle notNull ⟺ PG is_nullable = 'NO'。
      const pgNullable = new Map(pgCols.map((c) => [c.column_name, c.is_nullable === "YES"]));
      for (const c of cols) {
        expect(pgNullable.get(c.name), `${tableName}.${c.name} 可空性漂移`).toBe(!c.notNull);
      }
    });
  }
});

describe("#12 RLS 完整性守护：带 tenant_id 的表都 FORCE RLS + 有 policy", () => {
  it("无 tenant_id 表缺 ENABLE/FORCE RLS 或 policy", async () => {
    // information_schema 会漏掉只授予业务池访问的表。直接核对物理目录，避免为测试扩大系统池权限。
    const tenantTables = await client.system<{ table_name: string }[]>`
      select c.relname as table_name
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid=a.attrelid
      where c.relnamespace='public'::regnamespace and c.relkind in ('r','p')
        and a.attname='tenant_id' and a.attnum>0 and not a.attisdropped
      order by table_name
    `;
    expect(tenantTables.length).toBeGreaterThan(0);
    for (const { table_name } of tenantTables) {
      const rls = await client.system<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        select relrowsecurity, relforcerowsecurity
        from pg_class
        where oid = ${`public.${table_name}`}::regclass
      `;
      expect(rls[0]?.relrowsecurity, `${table_name} 须 ENABLE RLS`).toBe(true);
      expect(rls[0]?.relforcerowsecurity, `${table_name} 须 FORCE RLS`).toBe(true);
      const policies = await client.system<{ n: number }[]>`
        select count(*)::int as n
        from pg_policies
        where schemaname = 'public' and tablename = ${table_name}
      `;
      expect(policies[0]?.n ?? 0, `${table_name} 须有 RLS policy`).toBeGreaterThan(0);
    }
  });
});
