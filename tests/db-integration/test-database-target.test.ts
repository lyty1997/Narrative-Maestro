/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 PostgreSQL 会话核验测试 DDL 的目标与执行顺序。
 */
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { runTestMigration } from "../../scripts/lib/test-database-target.ts";

it("实际库、角色、集群及归属逐项核对；任一不匹配时首条 DDL 都不执行", async () => {
  const source = process.env["DATABASE_URL"];
  if (!source) throw new Error("缺少隔离测试管理连接");
  const sql = postgres(source, { max: 1, connect_timeout: 5 });
  try {
    const [actual] = await sql<
      { database: string; user: string; cluster_id: string; marker: string | null }[]
    >`
      SELECT current_database() AS database, current_user AS "user", system_identifier::text AS cluster_id,
        shobj_description(oid, 'pg_database') AS marker FROM pg_control_system(), pg_database
      WHERE datname=current_database()`;
    if (!actual) throw new Error("缺少会话身份");
    const identity = { database: actual.database, user: actual.user, clusterId: actual.cluster_id };
    // 独立 CI 的原始角色库没有运行标记，三个身份检查也必须分别拦在标记检查之前。
    const expected = { ...identity, marker: actual.marker ?? "expected-test-marker" };
    const ddl = vi.fn(async (tx: postgres.TransactionSql) => {
      await tx`CREATE TEMP TABLE nm_target_probe (id integer) ON COMMIT DROP`;
    });
    for (const [mismatch, reason] of [
      [{ database: "other_fixture" }, "实际库名不符"],
      [{ user: "other_role" }, "实际角色不符"],
      [{ clusterId: "other_cluster" }, "实际集群不符"],
      [{ marker: "other_run" }, "缺少本次运行的库归属标记"]
    ] as const) {
      await expect(runTestMigration(sql, { ...expected, ...mismatch }, ddl)).rejects.toThrow(reason);
    }
    expect(ddl).not.toHaveBeenCalled();
    if (actual.marker !== null) {
      await runTestMigration(sql, expected, ddl);
      expect(ddl).toHaveBeenCalledOnce();
    }
    expect(await sql`SELECT to_regclass('pg_temp.nm_target_probe')::text AS probe`).toEqual([
      { probe: null }
    ]);
  } finally {
    await sql.end({ timeout: 2 });
  }
});
