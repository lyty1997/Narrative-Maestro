/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：防止数据库集成用例误用原有数据库或共享角色。
 */
import postgres from "postgres";
import { parseTestDatabaseUrl, verifyTestAdmin } from "../../scripts/lib/test-database-target.ts";
import { testRoles } from "../../scripts/lib/test-role-map.mjs";

export default async function validateTestDatabase(): Promise<void> {
  if (
    process.env["NM_DB_TEST_CANONICAL"] === "1" &&
    process.env["CI"] === "true" &&
    process.env["GITHUB_ACTIONS"] === "true"
  )
    return;

  const roles = testRoles(process.env["NM_TEST_APP_ROLE"], process.env["NM_TEST_SYSTEM_ROLE"]);
  const match = /^nm_test_app_([a-f0-9]{24})$/u.exec(roles.app);
  if (!match?.[1]) throw new Error("数据库集成测试必须通过 pnpm test:db 创建专属测试资源");
  const id = match[1];
  const expectedDatabase = `nm_test_${id}`;
  const expectedOrg = `nmtest${id}`;
  const marker = `narrative-maestro-test:${id}`;
  const urls = ["DATABASE_URL", "APP_DATABASE_URL", "SYSTEM_DATABASE_URL"].map((name) =>
    parseTestDatabaseUrl(process.env[name] ?? "", name)
  );
  const [admin, app, system] = urls;
  if (
    !admin ||
    !app ||
    !system ||
    urls.some(
      (url) =>
        url.hostname !== admin.hostname ||
        url.port !== admin.port ||
        decodeURIComponent(url.pathname.slice(1)) !== expectedDatabase
    ) ||
    decodeURIComponent(app.username) !== roles.app ||
    decodeURIComponent(system.username) !== roles.system ||
    (process.env["GITEA_ADMIN_TOKEN"] && process.env["GITEA_ORG"] !== expectedOrg)
  ) {
    throw new Error("数据库测试资源与本次运行不匹配");
  }
  const clusterId = process.env["NM_TEST_CLUSTER_ID"];
  if (!clusterId) throw new Error("数据库测试缺少监督者核验的集群身份");
  const sql = postgres(admin.href, { max: 1, connect_timeout: 5 });
  try {
    await verifyTestAdmin(sql, {
      database: expectedDatabase,
      user: process.env["POSTGRES_USER"] ?? "narrative",
      clusterId,
      marker
    });
  } finally {
    await sql.end({ timeout: 2 });
  }
  for (const roleUrl of [app, system]) {
    const role = postgres(roleUrl.href, { max: 1, connect_timeout: 5 });
    try {
      const [row] = await role`SELECT pg_catalog.current_database() AS db, current_user AS role,
        pg_catalog.shobj_description(d.oid, 'pg_database') AS db_marker,
        pg_catalog.shobj_description(r.oid, 'pg_authid') AS role_marker
        FROM pg_catalog.pg_database d, pg_catalog.pg_roles r
        WHERE d.datname=pg_catalog.current_database() AND r.rolname=current_user`;
      if (
        row?.["db"] !== expectedDatabase ||
        row["role"] !== decodeURIComponent(roleUrl.username) ||
        row["db_marker"] !== marker ||
        row["role_marker"] !== marker
      )
        throw new Error("数据库测试角色连接的实际目标不符");
    } finally {
      await role.end({ timeout: 2 });
    }
  }
}
