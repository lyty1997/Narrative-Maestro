/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证数据库业务地基、角色与 RLS的核心数据库行为与失败边界。
 */

/**
 * A.05-1 DB 地基单测：角色断言逻辑 + 环境变量校验层（不连 PG，用 fake sql / 纯对象）。
 * 真·连接级断言（app_user 真的 NOBYPASSRLS、跨租户被拒）属 A.05-5 集成测试矩阵，需真 PG。
 */
import { describe, expect, it } from "vitest";

import { RoleAssertionError, assertRoleAttributes, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { Sql } from "postgres";

interface RoleAttributeRow {
  rolsuper: boolean;
  rolbypassrls: boolean;
}

// fake sql：postgres.js 的 sql`...` 本质是「调用后返回可 await 的行数组」，这里给个返回固定行的函数即可。
// 测试 mock 用 as unknown as 是 TS 规范允许的例外。
function fakeSql(rows: RoleAttributeRow[]): Sql {
  return Object.assign(() => undefined, { unsafe: () => Promise.resolve(rows) }) as unknown as Sql;
}

describe("assertRoleAttributes", () => {
  it("属性匹配时通过（业务池：非超级、非 bypassrls）", async () => {
    await expect(
      assertRoleAttributes(
        fakeSql([{ rolsuper: false, rolbypassrls: false }]),
        { rolsuper: false, rolbypassrls: false },
        "业务池"
      )
    ).resolves.toBeUndefined();
  });

  it("系统池 BYPASSRLS 预期匹配时通过", async () => {
    await expect(
      assertRoleAttributes(
        fakeSql([{ rolsuper: false, rolbypassrls: true }]),
        { rolsuper: false, rolbypassrls: true },
        "系统池"
      )
    ).resolves.toBeUndefined();
  });

  it("业务池意外 bypassrls=true → 抛 RoleAssertionError（这正是要拦截的致命配置）", async () => {
    await expect(
      assertRoleAttributes(
        fakeSql([{ rolsuper: false, rolbypassrls: true }]),
        { rolsuper: false, rolbypassrls: false },
        "业务池"
      )
    ).rejects.toBeInstanceOf(RoleAssertionError);
  });

  it("意外超级用户 → 抛 RoleAssertionError", async () => {
    await expect(
      assertRoleAttributes(
        fakeSql([{ rolsuper: true, rolbypassrls: false }]),
        { rolsuper: false, rolbypassrls: false },
        "业务池"
      )
    ).rejects.toBeInstanceOf(RoleAssertionError);
  });

  it("查不到角色行（空结果）→ 抛 RoleAssertionError", async () => {
    await expect(
      assertRoleAttributes(fakeSql([]), { rolsuper: false, rolbypassrls: false }, "业务池")
    ).rejects.toBeInstanceOf(RoleAssertionError);
  });
});

describe("loadDbPoolConfigFromEnv", () => {
  const base = {
    APP_DATABASE_URL: "postgresql://app_user:pw@127.0.0.1:5432/narrative_maestro",
    SYSTEM_DATABASE_URL: "postgres://system_role:pw@127.0.0.1:5432/narrative_maestro"
  };

  it("合法连接串 → 构造 DbPoolConfig；未给 DB_MAX_CONNECTIONS 时 maxConnections 缺省（属性不存在）", () => {
    const config = loadDbPoolConfigFromEnv(base);
    expect(config.appDatabaseUrl).toBe(base.APP_DATABASE_URL);
    expect(config.systemDatabaseUrl).toBe(base.SYSTEM_DATABASE_URL);
    expect(config.maxConnections).toBeUndefined();
  });

  it("DB_MAX_CONNECTIONS 字符串被 coerce 成数字", () => {
    const config = loadDbPoolConfigFromEnv({ ...base, DB_MAX_CONNECTIONS: "20" });
    expect(config.maxConnections).toBe(20);
  });

  it("未给任何超时项 → timeouts 缺省（属性不存在，运行时走 client.ts 的 DEFAULT_POOL_TIMEOUTS）", () => {
    const config = loadDbPoolConfigFromEnv(base);
    expect(config.timeouts).toBeUndefined();
  });

  it("超时项字符串被 coerce，且只带上 env 里确实覆盖的项", () => {
    const config = loadDbPoolConfigFromEnv({
      ...base,
      DB_STATEMENT_TIMEOUT_MS: "15000",
      DB_CONNECT_TIMEOUT_SEC: "5"
    });
    // 未覆盖的 idle/maxLifetime/idleInTx 不出现在 partial 里，交给默认值兜底。
    expect(config.timeouts).toEqual({ statementTimeoutMs: 15_000, connectTimeoutSec: 5 });
  });

  it("DB_SYSTEM_STATEMENT_TIMEOUT_MS 覆盖 → 进 timeouts.systemStatementTimeoutMs（与业务 statement 分档，#31）", () => {
    const config = loadDbPoolConfigFromEnv({ ...base, DB_SYSTEM_STATEMENT_TIMEOUT_MS: "120000" });
    // 只带 system 项；业务 statementTimeoutMs 未覆盖故不出现（交给 client.ts 默认 30s）。
    expect(config.timeouts).toEqual({ systemStatementTimeoutMs: 120_000 });
  });

  it("超时项非正数 → 校验抛错（暴露配错，不静默降级）", () => {
    expect(() => loadDbPoolConfigFromEnv({ ...base, DB_IDLE_TIMEOUT_SEC: "0" })).toThrow();
    expect(() => loadDbPoolConfigFromEnv({ ...base, DB_STATEMENT_TIMEOUT_MS: "-1" })).toThrow();
  });

  it("非 postgres 协议 → 校验抛错", () => {
    expect(() => loadDbPoolConfigFromEnv({ ...base, APP_DATABASE_URL: "mysql://x/y" })).toThrow();
  });

  it("缺少 SYSTEM_DATABASE_URL → 校验抛错", () => {
    expect(() => loadDbPoolConfigFromEnv({ APP_DATABASE_URL: base.APP_DATABASE_URL })).toThrow();
  });
});
