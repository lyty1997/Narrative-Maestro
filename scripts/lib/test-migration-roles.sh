#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：为本机迁移回归创建和回收不影响共享角色的专属角色名。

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
  local count
  count="$(compose_exec psql -X -v ON_ERROR_STOP=1 -tAX -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE', '$TEST_SYSTEM_ROLE')")"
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

create_migration_test_database() {
  local database="$1"
  compose_exec createdb -U "$POSTGRES_ADMIN" --template=template0 "$database" || return 1
  # createdb 成功后才标记。进程在二者之间中断时保留无标记库，供人工核实。
  compose_exec psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$database" \
    -v db="$database" -v admin="$POSTGRES_ADMIN" -v cluster="$NM_TEST_CLUSTER_ID" -v marker="$MIGRATION_TEST_MARKER" <<'SQL'
SELECT current_database() = :'db' AND current_user = :'admin' AND system_identifier::text = :'cluster' AS verified FROM pg_control_system() \gset
\if :verified
COMMENT ON DATABASE :"db" IS :'marker';
\else
DO $$ BEGIN RAISE EXCEPTION 'test database creation identity mismatch'; END $$;
\endif
SQL
}

drop_migration_test_database() {
  local database="$1"
  compose_exec psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -v db="$database" -v cluster="$NM_TEST_CLUSTER_ID" -v marker="$MIGRATION_TEST_MARKER" <<'SQL'
SELECT EXISTS(SELECT FROM pg_database WHERE datname = :'db') AS present,
  EXISTS(SELECT FROM pg_database d, pg_control_system() s WHERE d.datname = :'db'
    AND pg_get_userbyid(d.datdba) = current_user AND s.system_identifier::text = :'cluster'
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
  local role marker roles
  roles="$(compose_exec psql -X -v ON_ERROR_STOP=1 -tAX -F '|' -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -c "SELECT rolname, shobj_description(oid, 'pg_authid') FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE', '$TEST_SYSTEM_ROLE')")" || return 1
  while IFS='|' read -r role marker; do
    [[ -z "$role" ]] && continue
    if [[ "$marker" != "$MIGRATION_TEST_MARKER" || ( "$role" != "$TEST_APP_ROLE" && "$role" != "$TEST_SYSTEM_ROLE" ) ]]; then
      echo "✗ 测试角色归属不符，拒绝删除：$role" >&2
      return 1
    fi
    compose_exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
      -c "DROP ROLE \"$role\"" </dev/null >/dev/null || return 1
  done <<< "$roles"
  local remaining
  remaining="$(compose_exec psql -X -v ON_ERROR_STOP=1 -tAX -U "$POSTGRES_ADMIN" -d "$SHARED_DB" \
    -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE', '$TEST_SYSTEM_ROLE')")" || return 1
  [[ "$remaining" == 0 ]] || { echo "✗ 测试角色删除后仍然存在。" >&2; return 1; }
}
