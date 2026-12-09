/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：防止数据库集成用例误用原有数据库或共享角色。
 */
import postgres from "postgres";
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
  const values = [
    process.env["DATABASE_URL"],
    process.env["APP_DATABASE_URL"],
    process.env["SYSTEM_DATABASE_URL"]
  ];
  if (values.some((value) => !value)) throw new Error("数据库测试连接配置不完整");
  const urls = values.map((value) => new URL(value ?? ""));
  const [admin, app, system] = urls;
  if (
    !admin ||
    !app ||
    !system ||
    !["127.0.0.1", "localhost", "[::1]"].includes(admin.hostname) ||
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
  const sql = postgres(admin.href, { max: 1, connect_timeout: 5 });
  try {
    const rows = await sql<{ kind: string; marker: string | null }[]>`
      SELECT 'database' AS kind, shobj_description(oid, 'pg_database') AS marker
      FROM pg_database WHERE datname = ${expectedDatabase}
      UNION ALL
      SELECT rolname AS kind, shobj_description(oid, 'pg_authid') AS marker
      FROM pg_roles WHERE rolname IN (${roles.app}, ${roles.system})
    `;
    if (rows.length !== 3 || rows.some((row) => row.marker !== marker)) {
      throw new Error("数据库测试资源缺少本次运行的归属标记");
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
}
