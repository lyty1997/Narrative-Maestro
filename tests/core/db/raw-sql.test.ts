/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证受控原生 SQL的核心数据库行为与失败边界。
 */

/**
 * A.05-3 raw-sql 单测：setTenantSession 的 RLS 上下文注入 + UUID 兜底防注入（注入式执行器，不连 PG）。
 * createPgTransactions 的真事务行为（set_config 真生效、RLS 真隔离）属 A.05-5 集成矩阵，需真 PG。
 */
import { describe, expect, it } from "vitest";

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

import { setLocalStatementTimeout, setTenantSession } from "@narrative-maestro/core";
import type { SqlExecutor } from "@narrative-maestro/core";

const VALID_TENANT = "00000000-0000-0000-0000-0000000000a1";
const VALID_USER = "00000000-0000-0000-0000-0000000000b2";

// 记录式执行器：捕获 execute 收到的 SQL，再由 PostgreSQL dialect 编译并核对占位符与参数。
function recordingExecutor(): { executor: SqlExecutor; calls: SQL[] } {
  const calls: SQL[] = [];
  return {
    calls,
    executor: {
      execute: (query) => {
        calls.push(query);
        return Promise.resolve();
      }
    }
  };
}

describe("setTenantSession", () => {
  it("合法 ctx → 仅执行参数化 set_config，tenant/user 不拼进 SQL 文本", async () => {
    const { executor, calls } = recordingExecutor();
    await setTenantSession(executor, { tenantId: VALID_TENANT, userId: VALID_USER });
    expect(calls).toHaveLength(1);
    const query = calls[0];
    if (query === undefined) throw new Error("期望捕获一条 set_config 查询");

    const compiled = new PgDialect().sqlToQuery(query);
    expect(compiled.sql).toBe(
      "select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)"
    );
    expect(compiled.params).toEqual([VALID_TENANT, VALID_USER]);
  });

  it("非法 tenantId → 抛错且不发任何查询（UUID 兜底防注入）", async () => {
    const { executor, calls } = recordingExecutor();
    await expect(setTenantSession(executor, { tenantId: "not-a-uuid", userId: VALID_USER })).rejects.toThrow(
      /tenantId/
    );
    expect(calls).toHaveLength(0);
  });

  it("非法 userId → 抛错且不发任何查询", async () => {
    const { executor, calls } = recordingExecutor();
    await expect(setTenantSession(executor, { tenantId: VALID_TENANT, userId: "bad" })).rejects.toThrow(
      /userId/
    );
    expect(calls).toHaveLength(0);
  });
});

describe("setLocalStatementTimeout", () => {
  it("把正整数毫秒作为 bind 参数写入当前事务，不拼接动态 SQL", async () => {
    const { executor, calls } = recordingExecutor();
    await setLocalStatementTimeout(executor, 2_000);
    expect(calls).toHaveLength(1);
    const query = calls[0];
    if (query === undefined) throw new Error("期望捕获一条 statement_timeout 查询");

    const compiled = new PgDialect().sqlToQuery(query);
    expect(compiled.sql).toBe("select set_config('statement_timeout', $1, true)");
    expect(compiled.params).toEqual(["2000ms"]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("拒绝非法毫秒值 %s，且不发查询", async (value) => {
    const { executor, calls } = recordingExecutor();
    await expect(setLocalStatementTimeout(executor, value)).rejects.toThrow(/正安全整数/);
    expect(calls).toHaveLength(0);
  });
});
