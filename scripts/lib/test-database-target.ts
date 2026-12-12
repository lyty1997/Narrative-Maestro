/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验隔离测试的连接配置和 PostgreSQL 管理会话实际指向的资源。
 */
import type postgres from "postgres";

// postgres.js 会将未知查询参数传给 PostgreSQL 启动消息；只转交不改变身份或对象解析的选项。
const testConnectionOptions = new Set([
  "ssl",
  "sslmode",
  "connect_timeout",
  "idle_timeout",
  "max_lifetime",
  "application_name",
  "statement_timeout"
]);

export function parseTestDatabaseUrl(source: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(source);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hash ||
      !url.username ||
      !url.pathname.slice(1) ||
      [url.username, url.password, url.pathname].some((part) => decodeURIComponent(part).includes("\0"))
    )
      throw new Error();
    // 固定 postgres.js 最终要连接的端口，供监督者、Vitest 和派生 URL 共用。
    if (!url.port) {
      const configured = process.env["PGPORT"] ?? "";
      const port = configured === "" ? "5432" : configured;
      if (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65_535) throw new Error();
      url.port = String(Number(port));
    }
  } catch {
    throw new Error(`${name} 必须是有效的本机 PostgreSQL 连接`);
  }
  // postgres.js 3.4.x 按冒号拆分 URL 的主机，无法用 [::1] 指定回环地址。
  if (!["127.0.0.1", "localhost"].includes(url.hostname))
    throw new Error(`${name} 的主机必须为 127.0.0.1 或 localhost`);
  for (const [key, value] of url.searchParams) {
    if (!testConnectionOptions.has(key) || value.includes("\0"))
      throw new Error(`${name} 包含不支持的数据库连接参数`);
  }
  return url;
}

/** 以各自通过验证的连接为基准，只替换本次运行拥有的库及登录身份。 */
export function testDatabaseUrl(base: URL, database: string, role?: { user: string; password: string }): URL {
  const url = new URL(base.href);
  url.pathname = `/${database}`;
  if (role) {
    url.username = role.user;
    url.password = role.password;
  }
  return url;
}

export function testDatabaseEnvironment(
  urls: { admin: URL; app: URL; system: URL },
  item: { database: string; appRole: string; systemRole: string },
  password: string
) {
  return {
    DATABASE_URL: testDatabaseUrl(urls.admin, item.database).href,
    APP_DATABASE_URL: testDatabaseUrl(urls.app, item.database, { user: item.appRole, password }).href,
    SYSTEM_DATABASE_URL: testDatabaseUrl(urls.system, item.database, { user: item.systemRole, password }).href
  };
}

interface ExpectedAdmin {
  readonly database: string;
  readonly user: string;
  readonly clusterId?: string;
  readonly marker?: string;
}

/** 调用方在同一保留连接或事务上核验再写入，连接池重连后不能沿用前一次核验。 */
export async function verifyTestAdmin(sql: postgres.ISql, expected: ExpectedAdmin) {
  const [row] = await sql<
    {
      database: string;
      owner: string;
      owner_oid: number;
      is_superuser: boolean;
      cluster_id: string;
      marker: string | null;
    }[]
  >`
    SELECT d.datname AS database, current_user AS owner, r.oid::int AS owner_oid,
           r.rolsuper AS is_superuser, s.system_identifier::text AS cluster_id,
           pg_catalog.shobj_description(d.oid, 'pg_database') AS marker
    FROM pg_catalog.pg_control_system() s, pg_catalog.pg_database d, pg_catalog.pg_roles r
    WHERE d.datname = pg_catalog.current_database() AND r.rolname = current_user
  `;
  if (!row?.is_superuser) throw new Error("数据库测试管理连接缺少管理权限");
  if (row.database !== expected.database) throw new Error("数据库测试管理连接的实际库名不符");
  if (row.owner !== expected.user) throw new Error("数据库测试管理连接的实际角色不符");
  if (expected.clusterId !== undefined && row.cluster_id !== expected.clusterId)
    throw new Error("数据库测试管理连接的实际集群不符");
  if (expected.marker !== undefined && row.marker !== expected.marker)
    throw new Error("数据库测试缺少本次运行的库归属标记");
  return { clusterId: row.cluster_id, ownerOid: row.owner_oid };
}

/** 账本引导和各版本迁移都在已经核对的事务内执行。 */
export async function runTestMigration(
  pool: postgres.Sql,
  expected: Required<ExpectedAdmin>,
  apply: (tx: postgres.TransactionSql) => Promise<void>
): Promise<void> {
  await pool.begin(async (tx) => {
    await verifyTestAdmin(tx, expected);
    await apply(tx);
  });
}

/** 共享管理员是多个数据库的 owner。即使名字和管理员均相同，也必须有本次运行标记。 */
export async function dropTestDatabase(
  sql: postgres.ISql,
  runId: string,
  name: string,
  ownerOid: number
): Promise<void> {
  if (!/^[0-9a-f]{24}$/u.test(runId) || ![`nm_test_${runId}`, `nm_mig_runner_bad_${runId}`].includes(name))
    throw new Error("测试数据库名称不属于本次运行");
  const [database] = await sql<{ owner_oid: number; marker: string | null }[]>`
    SELECT datdba::int AS owner_oid, pg_catalog.shobj_description(oid, 'pg_database') AS marker
    FROM pg_catalog.pg_database WHERE datname=${name}`;
  if (!database) return;
  if (database.owner_oid !== ownerOid || database.marker !== `narrative-maestro-test:${runId}`)
    throw new Error(`测试数据库 ${name} 归属不符，拒绝删除`);
  await sql.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
}
