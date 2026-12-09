/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证测试监督者在连接之前拒绝可重定向 PostgreSQL 会话的配置。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const base = "postgresql://fixture_user@127.0.0.1:1/fixture_db";
const config = { DATABASE_URL: base, APP_DATABASE_URL: base, SYSTEM_DATABASE_URL: base };

describe("测试运行器的连接边界", () => {
  it.each([
    ["DATABASE_URL", "database=fixture_db"],
    ["APP_DATABASE_URL", "user=fixture_user"],
    ["SYSTEM_DATABASE_URL", "options=-c%20role%3Dfixture_user"]
  ])("连接前拒绝 %s 的身份覆盖参数", (name, query) => {
    const result = spawnSync(
      process.execPath,
      ["--import", "./apps/api/node_modules/tsx/dist/loader.mjs", "scripts/test-db-runner.ts"],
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
