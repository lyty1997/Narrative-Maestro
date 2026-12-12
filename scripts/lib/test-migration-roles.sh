#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：为本机迁移回归创建和回收不影响共享角色的专属角色名。

# shellcheck source=scripts/lib/migration-psql.sh
. "$(dirname "${BASH_SOURCE[0]}")/migration-psql.sh"

# 所有版本夹具都从标准输入提交 SQL；归属核验与 DDL、数据写入同事务。
psql_db() {
  local database="${1:?缺少夹具库名}"
  shift
  POSTGRES_DB="$database" POSTGRES_USER="$POSTGRES_ADMIN" NM_TEST_EXPECTED_DB="$database" \
    NM_TEST_EXPECTED_ADMIN="$POSTGRES_ADMIN" NM_TEST_EXPECTED_MARKER="$MIGRATION_TEST_MARKER" \
    migration_psql --single-transaction -v nm_test_system_role="$TEST_SYSTEM_ROLE" "$@"
}

prepare_migration_test_roles() {
  MIGRATION_CANONICAL=false
  if [[ "${NM_MIGRATION_TEST_MANAGED:-}" == 1 ]]; then
    local managed_app="${NM_TEST_APP_ROLE:-}"
    MIGRATION_TEST_ID="${managed_app#nm_test_app_}"
    if [[ ! "$MIGRATION_TEST_ID" =~ ^[a-f0-9]{24}$ || "${NM_TEST_SYSTEM_ROLE:-}" != "nm_test_sys_$MIGRATION_TEST_ID" ]]; then
      echo "✗ 受管迁移测试角色不匹配。" >&2
      return 1
    fi
    TEST_APP_ROLE="nm_test_app_$MIGRATION_TEST_ID"
    TEST_SYSTEM_ROLE="nm_test_sys_$MIGRATION_TEST_ID"
    MIGRATION_TEST_MARKER="narrative-maestro-test:$MIGRATION_TEST_ID"
    local identity
    identity="$(compose_exec psql -X -v ON_ERROR_STOP=1 -tAX -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
      -c "SELECT system_identifier::text || '|' || (SELECT count(*) FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE', '$TEST_SYSTEM_ROLE') AND shobj_description(oid, 'pg_authid') = '$MIGRATION_TEST_MARKER') FROM pg_control_system()")"
    if [[ "$identity" != "${NM_TEST_CLUSTER_ID:-}|2" ]]; then
      echo "✗ 受管迁移测试的数据库集群或角色归属不匹配。" >&2
      return 1
    fi
    return
  fi
  MIGRATION_TEST_ID="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(12).toString("hex"))')"
  MIGRATION_TEST_MARKER="narrative-maestro-test:$MIGRATION_TEST_ID"
  if [[ "${NM_MIGRATION_TEST_CANONICAL:-}" == 1 && "${CI:-}" == true && "${GITHUB_ACTIONS:-}" == true ]]; then
    MIGRATION_CANONICAL=true
    NM_TEST_CLUSTER_ID="$(compose_exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$SHARED_DB" -c 'SELECT system_identifier FROM pg_control_system()')" || return 1
    export NM_TEST_CLUSTER_ID
    TEST_APP_ROLE=app_user
    TEST_SYSTEM_ROLE=system_role
    return
  fi
  TEST_APP_ROLE="nm_test_app_$MIGRATION_TEST_ID"
  TEST_SYSTEM_ROLE="nm_test_sys_$MIGRATION_TEST_ID"
  local identity count
  identity="$(compose_exec psql -X -v ON_ERROR_STOP=1 -tAX -F '|' -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -c "SELECT system_identifier, (SELECT count(*) FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE', '$TEST_SYSTEM_ROLE')) FROM pg_control_system()")" || return 1
  IFS='|' read -r NM_TEST_CLUSTER_ID count <<< "$identity"
  export NM_TEST_CLUSTER_ID
  if [[ "$count" != 0 ]]; then
    echo "✗ 随机测试角色已存在，拒绝使用。" >&2
    return 1
  fi
}

migration_test_database() {
  if [[ "${NM_MIGRATION_TEST_MANAGED:-}" == 1 ]]; then
    printf 'nm_test_%s' "$MIGRATION_TEST_ID"
  else
    printf 'nm_mig_%s_%s' "$1" "$MIGRATION_TEST_ID"
  fi
}

migration_test_maintenance_sql() {
  {
    cat <<'SQL'
SELECT current_database() = :'maintenance' AND current_user = :'admin' AND system_identifier::text = :'cluster' AS verified FROM pg_control_system() \gset
\if :verified
\else
DO $$ BEGIN RAISE EXCEPTION 'test maintenance identity mismatch'; END $$;
\endif
SQL
    cat
  } | compose_exec psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -v maintenance="$SHARED_DB" -v admin="$POSTGRES_ADMIN" -v cluster="$NM_TEST_CLUSTER_ID" -v marker="$MIGRATION_TEST_MARKER" "$@"
}

create_migration_test_database() {
  # CREATE DATABASE 不能在事务内执行；核验、创建及标记必须共用同一个维护会话。
  migration_test_maintenance_sql -v db="$1" <<'SQL'
CREATE DATABASE :"db" TEMPLATE template0;
COMMENT ON DATABASE :"db" IS :'marker';
SQL
}

drop_migration_test_database() {
  migration_test_maintenance_sql -v db="$1" <<'SQL'
SELECT EXISTS(SELECT FROM pg_database WHERE datname = :'db') AS present,
  EXISTS(SELECT FROM pg_database d WHERE d.datname = :'db'
    AND pg_get_userbyid(d.datdba) = current_user
    AND shobj_description(d.oid, 'pg_database') = :'marker') AS owned \gset
\if :present
  \if :owned
    DROP DATABASE :"db" WITH (FORCE);
  \else
    DO $$ BEGIN RAISE EXCEPTION 'test database ownership mismatch, refusing removal'; END $$;
  \endif
\endif
SQL
}

remove_owned_migration_directory() {
  local directory="$1" marker="$2"
  if [[ ! -d "$directory" || -L "$directory" || ! -f "$directory/.nm-test-owner" || -L "$directory/.nm-test-owner" ]] ||
    ! cmp -s "$directory/.nm-test-owner" <(printf '%s' "$marker"); then
    echo "✗ 测试目录归属不符，拒绝清理：$directory" >&2
    return 1
  fi
  rm -rf -- "$directory"
}

map_migration_test_file() {
  local file="$1"
  if [[ "$MIGRATION_CANONICAL" == true ]]; then
    cat "$file"
    return
  fi
  node --input-type=module - "$ROOT_DIR/scripts/lib/test-role-map.mjs" "$file" "$TEST_APP_ROLE" "$TEST_SYSTEM_ROLE" <<'NODE' || return 1
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [modulePath, file, app, system] = process.argv.slice(2);
if (!modulePath || !file || !app || !system) throw new Error("缺少测试迁移映射参数");
const { mapMigrationRoles, testRoles } = await import(pathToFileURL(modulePath).href);
process.stdout.write(mapMigrationRoles(readFileSync(file, "utf8"), testRoles(app, system)));
NODE
  if [[ "${file##*/}" == 0001_business_foundation.sql ]]; then
    printf "\nCOMMENT ON ROLE \"%s\" IS '%s';\nCOMMENT ON ROLE \"%s\" IS '%s';\n" \
      "$TEST_APP_ROLE" "$MIGRATION_TEST_MARKER" "$TEST_SYSTEM_ROLE" "$MIGRATION_TEST_MARKER"
  fi
}

drop_migration_test_roles() {
  [[ "$MIGRATION_CANONICAL" == true ]] && return 0
  migration_test_maintenance_sql -v app="$TEST_APP_ROLE" -v system="$TEST_SYSTEM_ROLE" <<'SQL'
BEGIN;
SELECT NOT EXISTS(SELECT FROM pg_roles WHERE rolname IN (:'app', :'system')
  AND shobj_description(oid, 'pg_authid') IS DISTINCT FROM :'marker') AS owned \gset
\if :owned
SELECT format('DROP ROLE %I', rolname) FROM pg_roles
 WHERE rolname IN (:'app', :'system') AND shobj_description(oid, 'pg_authid') = :'marker' \gexec
SELECT NOT EXISTS(SELECT FROM pg_roles WHERE rolname IN (:'app', :'system')) AS removed \gset
\if :removed
\else
DO $$ BEGIN RAISE EXCEPTION 'test roles still exist'; END $$;
\endif
\else
DO $$ BEGIN RAISE EXCEPTION 'test role ownership mismatch, refusing removal'; END $$;
\endif
COMMIT;
SQL
}
