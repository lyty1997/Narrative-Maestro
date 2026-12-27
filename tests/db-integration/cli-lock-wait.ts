/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：等数据库报告真实的锁依赖后再推进测试时钟。
 */

import type postgres from "postgres";
export async function observe(tx: postgres.TransactionSql, depth = 1) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [row] = await tx`WITH waiting AS (
    SELECT pid,pg_blocking_pids(pid) AS blocked_by FROM pg_stat_activity
    WHERE datname=current_database() AND pid<>pg_backend_pid()
  ) SELECT EXISTS(SELECT FROM waiting w WHERE pg_backend_pid()=ANY(w.blocked_by)
      AND (${depth}::int=1 OR EXISTS(SELECT FROM waiting v WHERE w.pid=ANY(v.blocked_by)))) AS ready`;
    if (row?.["ready"] === true) return;
    await tx`SELECT pg_stat_clear_snapshot(),pg_sleep(0.01)`;
  }
  throw new Error("未观测到预期的行锁等待");
}
