/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证测试监督者在连接之前拒绝可重定向 PostgreSQL 会话的配置。
 */
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { parseTestDatabaseUrl, testDatabaseEnvironment } from "../../scripts/lib/test-database-target.ts";

const base = "postgresql://fixture_user@127.0.0.1:1/fixture_db";
const config = { DATABASE_URL: base, APP_DATABASE_URL: base, SYSTEM_DATABASE_URL: base };

describe("测试运行器的连接边界", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each(["127.0.0.1", "localhost"])("允许的回环主机 %s 与驱动使用的主机一致", async (host) => {
    const url = parseTestDatabaseUrl(`postgresql://fixture@${host}/fixture`, "DATABASE_URL");
    const driver = postgres(url.href);
    try {
      expect(driver.options.host).toEqual([host]);
    } finally {
      await driver.end();
    }
  });
  it("在驱动连接前拒绝 IPv6 字面地址", () => {
    expect(() => parseTestDatabaseUrl("postgresql://fixture@[::1]:5432/fixture", "DATABASE_URL")).toThrow(
      /DATABASE_URL.*127\.0\.0\.1.*localhost/
    );
  });
  it.each([
    [undefined, "", "5432"],
    ["", "", "5432"],
    [undefined, ":5432", "5432"],
    ["15432", "", "15432"],
    ["15432", ":5432", "5432"]
  ] as const)("PGPORT=%s、URL 端口 %s 按驱动实际目标比较", async (pgPort, explicit, expected) => {
    vi.stubEnv("PGPORT", pgPort);
    const input = `postgresql://fixture@localhost${explicit}/fixture`;
    const driver = postgres(input);
    try {
      expect(parseTestDatabaseUrl(input, "DATABASE_URL").port).toBe(expected);
      expect(driver.options.port).toEqual([Number(expected)]);
    } finally {
      await driver.end();
    }
  });
  it("各角色保留自己的连接选项与新库身份", () => {
    const urls = {
      admin: parseTestDatabaseUrl(`${base}?sslmode=require&statement_timeout=200`, "admin"),
      app: parseTestDatabaseUrl(`${base}?application_name=app&statement_timeout=4000`, "app"),
      system: parseTestDatabaseUrl(`${base}?sslmode=prefer&application_name=system`, "system")
    };
    const item = { database: "nm_test_fixture", appRole: "fixture_app", systemRole: "fixture_system" };
    const env = testDatabaseEnvironment(urls, item, "test-password");
    for (const [target, source, role] of [
      [env.DATABASE_URL, urls.admin, "fixture_user"],
      [env.APP_DATABASE_URL, urls.app, item.appRole],
      [env.SYSTEM_DATABASE_URL, urls.system, item.systemRole]
    ] as const) {
      const actual = new URL(target);
      expect(actual.search).toBe(source.search);
      expect(actual.username).toBe(role);
      expect(actual.pathname).toBe("/nm_test_fixture");
      expect(source.pathname).toBe("/fixture_db");
    }
  });

  it.each([["--worker"], ["--worker", "abcdef0123456789abcdef01", "123", "database"]])(
    "独立或重放的 worker 在接触数据库之前退出",
    (...args) => {
      const result = spawnSync(
        process.execPath,
        ["--experimental-transform-types", "scripts/test-db-runner.ts", ...args],
        { encoding: "utf8", timeout: 8_000, env: { ...process.env, ...config } }
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("监督者 IPC 移交");
      expect(result.stderr).not.toContain("ECONNREFUSED");
    }
  );
  it.each([
    ["DATABASE_URL", "database=fixture_db"],
    ["APP_DATABASE_URL", "user=fixture_user"],
    ["SYSTEM_DATABASE_URL", "options=-c%20role%3Dfixture_user"]
  ])("连接前拒绝 %s 的身份覆盖参数", (name, query) => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", "scripts/test-db-runner.ts"],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          ...config,
          POSTGRES_USER: "fixture_user",
          POSTGRES_DB: "fixture_db",
          [name]: `${base}?${query}`
        }
      }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name} 包含不支持的数据库连接参数`);
    expect(result.stderr).not.toContain("ECONNREFUSED");
  });
});
