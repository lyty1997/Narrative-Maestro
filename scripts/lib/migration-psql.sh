#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：让正向迁移和回退在执行 SQL 的同一连接上核验测试库归属。

migration_psql() {
  local transaction="${1:?缺少 psql 事务选项}"
  shift
  local -a identity=()
  if [[ -n "${NM_TEST_EXPECTED_DB:-}" || "${NM_MIGRATION_TEST_MANAGED:-}" == 1 || "${NM_MIGRATION_TEST_CANONICAL:-}" == 1 ]]; then
    identity=(-v "expected_db=${NM_TEST_EXPECTED_DB:?缺少测试库名}" -v "expected_user=${NM_TEST_EXPECTED_ADMIN:?缺少测试管理员}"
      -v "expected_cluster=${NM_TEST_CLUSTER_ID:?缺少测试集群标识}" -v "expected_marker=${NM_TEST_EXPECTED_MARKER:?缺少测试库标记}")
  fi
  {
    if (( ${#identity[@]} )); then
      cat <<'SQL'
SELECT EXISTS(SELECT FROM pg_catalog.pg_database d, pg_catalog.pg_control_system() s
  WHERE d.datname = pg_catalog.current_database() AND d.datname = :'expected_db' AND current_user = :'expected_user'
    AND s.system_identifier::text = :'expected_cluster' AND pg_catalog.pg_get_userbyid(d.datdba) = current_user
    AND pg_catalog.shobj_description(d.oid, 'pg_database') = :'expected_marker') AS verified \gset
\if :verified
\else
DO $$ BEGIN RAISE EXCEPTION 'migration test database identity mismatch'; END $$;
\endif
SQL
    fi
    cat
  } | docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -X "$transaction" --file=- "$@" -v ON_ERROR_STOP=1 "${identity[@]}" -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}

run_sql() {
  # BEGIN 在归属核验前执行。文件全部读取成功后才发送账本操作和 COMMIT，管道中断时 PostgreSQL 回滚。
  { cat && printf '\n%s\nCOMMIT;\n' "${1:-}"; } | migration_psql --command=BEGIN
}
query_sql() { migration_psql --single-transaction -tAX; }
