/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在执行审核迁移的实际 Node 事务内核对 psql 目标与测试资源归属。
 */
import type postgres from "postgres";

export async function verifyMigrationTarget(
  tx: postgres.TransactionSql,
  identity: string | undefined
): Promise<void> {
  const [row] = await tx<
    { name: string; owner: string; cluster: string; oid: number; owns_db: boolean; marker: string | null }[]
  >`
    SELECT d.datname AS name, current_user AS owner, s.system_identifier::text AS cluster, d.oid,
           pg_get_userbyid(d.datdba) = current_user AS owns_db, shobj_description(d.oid,'pg_database') AS marker
    FROM pg_database d, pg_control_system() s WHERE d.datname=current_database()`;
  const env = process.env;
  if (
    !row ||
    `${row.cluster}/${String(row.oid)}` !== identity ||
    row.name !== (env["POSTGRES_DB"] ?? "narrative_maestro") ||
    row.owner !== (env["POSTGRES_USER"] ?? "narrative")
  )
    throw new Error("审核迁移管理连接与目标库不符");
  if (
    (env["NM_MIGRATION_TEST_MANAGED"] === "1" || env["NM_MIGRATION_TEST_CANONICAL"] === "1") &&
    (!row.owns_db ||
      row.name !== env["NM_TEST_EXPECTED_DB"] ||
      row.owner !== env["NM_TEST_EXPECTED_ADMIN"] ||
      row.cluster !== env["NM_TEST_CLUSTER_ID"] ||
      !row.marker ||
      row.marker !== env["NM_TEST_EXPECTED_MARKER"])
  )
    throw new Error("审核迁移测试库归属不符");
}
