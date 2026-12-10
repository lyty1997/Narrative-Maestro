#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在隔离 PostgreSQL 数据库验证迁移 runner 的幂等往返、safe-empty 与账本查询 fail-closed。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]]; then
  exec bash "$ROOT_DIR/scripts/test-db.sh" --migration runner
fi

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]]; then
  set -a
  . ./.env
  set +a
fi

COMPOSE_FILE="deploy/docker-compose.dev.yml"
POSTGRES_ADMIN="${POSTGRES_USER:-narrative}"
SHARED_DB="${POSTGRES_DB:-narrative_maestro}"
ROUNDTRIP_DB=""
BROKEN_DB=""
FIXTURE_ROOT=""
ROUNDTRIP_CREATED=false
BROKEN_CREATED=false
FIXTURE_CREATED=false
legacy_writer=""
report_writer=""

compose_exec() {
  docker compose --env-file .env -f "$COMPOSE_FILE" exec -T postgres "$@"
}

psql_db() {
  local database="$1"
  shift
  compose_exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$database" "$@"
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  local writer
  for writer in "$legacy_writer" "$report_writer"; do
    if [[ -n "$writer" ]]; then
      kill "$writer" 2>/dev/null || true
      wait "$writer" 2>/dev/null || true
    fi
  done
  if [[ "$ROUNDTRIP_CREATED" == true ]] && ! drop_migration_test_database "$ROUNDTRIP_DB" >/dev/null; then status=1; fi
  if [[ "$BROKEN_CREATED" == true ]] && ! drop_migration_test_database "$BROKEN_DB" >/dev/null; then status=1; fi
  if [[ "$FIXTURE_CREATED" == true ]] && ! remove_owned_migration_directory "$FIXTURE_ROOT" "$MIGRATION_TEST_MARKER"; then status=1; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# shellcheck source=scripts/lib/test-migration-roles.sh
. "$ROOT_DIR/scripts/lib/test-migration-roles.sh"
prepare_migration_test_roles
ROUNDTRIP_DB="nm_test_$MIGRATION_TEST_ID"
BROKEN_DB="nm_mig_runner_bad_$MIGRATION_TEST_ID"
FIXTURE_ROOT="${TMPDIR:-/tmp}/nm-migration-runner-$MIGRATION_TEST_ID"
mkdir -m 700 "$FIXTURE_ROOT"
FIXTURE_CREATED=true
printf '%s' "$MIGRATION_TEST_MARKER" > "$FIXTURE_ROOT/.nm-test-owner"
ROUNDTRIP_FIXTURE="$FIXTURE_ROOT/roundtrip"
BROKEN_FIXTURE="$FIXTURE_ROOT/broken"

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local context="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    echo "✗ $context：输出缺少「$needle」" >&2
    echo "$haystack" >&2
    exit 1
  fi
}

assert_equals() {
  local actual="$1"
  local expected="$2"
  local context="$3"
  if [[ "$actual" != "$expected" ]]; then
    echo "✗ $context：期望「$expected」，实际「$actual」" >&2
    exit 1
  fi
}

prepare_fixture() {
  local fixture="$1"
  local database="$2"
  mkdir -p \
    "$fixture/scripts/lib" \
    "$fixture/deploy" \
    "$fixture/packages/core/migrations"
  cp scripts/db-migrate.sh scripts/db-rollback.sh "$fixture/scripts/"
  cp scripts/lib/{env-file,migration-psql}.sh "$fixture/scripts/lib/"
  cp deploy/docker-compose.dev.yml "$fixture/deploy/"
  printf 'POSTGRES_USER=%s\nPOSTGRES_DB=%s\n' "$POSTGRES_ADMIN" "$database" > "$fixture/.env.example"
  cp "$fixture/.env.example" "$fixture/.env"
  printf 'NM_TEST_EXPECTED_DB=%q\nNM_TEST_EXPECTED_ADMIN=%q\nNM_TEST_EXPECTED_MARKER=%q\n' \
    "$database" "$POSTGRES_ADMIN" "$MIGRATION_TEST_MARKER" >> "$fixture/.env"
  chmod 0600 "$fixture/.env"

  cat > "$fixture/packages/core/migrations/0001_fixture.sql" <<'SQL'
CREATE TABLE fixture_marker (
  id integer PRIMARY KEY
);
SQL
  cat > "$fixture/packages/core/migrations/0001_fixture.down.sql" <<'SQL'
DROP TABLE IF EXISTS fixture_marker;
SQL
}

echo "▶ 创建隔离 runner 测试库"
if refusal="$(NM_TEST_CLUSTER_ID=wrong-cluster create_migration_test_database "$ROUNDTRIP_DB" 2>&1)"; then
  echo "✗ 建库前未拒绝错误集群" >&2
  exit 1
fi
assert_contains "$refusal" "maintenance identity mismatch" "错误集群拒绝建库"
assert_equals "$(psql_db "$SHARED_DB" -tAX -c "SELECT count(*) FROM pg_database WHERE datname='$ROUNDTRIP_DB'")" "0" "拒绝后没有无标记库"
if refusal="$(MIGRATION_TEST_MARKER=wrong-run drop_migration_test_roles 2>&1)"; then
  echo "✗ 角色清理接受了错误归属" >&2
  exit 1
fi
assert_contains "$refusal" "test role ownership mismatch" "异属角色拒绝删除"
assert_equals "$(psql_db "$SHARED_DB" -tAX -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('$TEST_APP_ROLE','$TEST_SYSTEM_ROLE')")" "2" "拒绝后两个角色保留"
create_migration_test_database "$ROUNDTRIP_DB"
ROUNDTRIP_CREATED=true
create_migration_test_database "$BROKEN_DB"
BROKEN_CREATED=true
prepare_fixture "$ROUNDTRIP_FIXTURE" "$ROUNDTRIP_DB"
prepare_fixture "$BROKEN_FIXTURE" "$BROKEN_DB"

if refusal="$(MIGRATION_TEST_MARKER="another-run" drop_migration_test_database "$BROKEN_DB" 2>&1)"; then
  echo "✗ 清理接受了其他运行的归属标记" >&2
  exit 1
fi
assert_contains "$refusal" "ownership mismatch" "同一管理员的异属数据库拒绝删除"

echo "▶ 将配置指向另一个专属库，验证 migrate/rollback 在建账本前均拒绝写入"
cp "$ROUNDTRIP_FIXTURE/.env" "$ROUNDTRIP_FIXTURE/expected.env"
printf 'POSTGRES_DB=%q\n' "$BROKEN_DB" >> "$ROUNDTRIP_FIXTURE/.env"
for command in db-migrate db-rollback; do
  if output="$(cd "$ROUNDTRIP_FIXTURE" && bash "scripts/$command.sh" 2>&1)"; then
    echo "✗ $command 接受了错误的实际目标库" >&2
    exit 1
  fi
  assert_contains "$output" "migration test database identity mismatch" "$command 写入前核验"
done
mv "$ROUNDTRIP_FIXTURE/expected.env" "$ROUNDTRIP_FIXTURE/.env"
assert_equals "$(psql_db "$BROKEN_DB" -tAX -c "SELECT to_regnamespace('nm_meta') IS NULL")" "t" "错误目标库没有账本"

echo "▶ 验证空账本首次 migrate、重复 migrate 与完整 rollback"
first_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)"
assert_contains "$first_output" "新应用 1，跳过 0，账本共 1 条" "首次 migrate"
state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT (to_regclass('public.fixture_marker') IS NOT NULL)::text || '|' || (SELECT count(*)::text FROM nm_meta.schema_migrations);"
)"
assert_equals "$state" "true|1" "首次 migrate schema/账本"

repeat_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)"
assert_contains "$repeat_output" "新应用 0，跳过 1，账本共 1 条" "重复 migrate"

rollback_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-rollback.sh)"
assert_contains "$rollback_output" "已回滚 1 个迁移" "完整 rollback"
state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT (to_regclass('public.fixture_marker') IS NOT NULL)::text || '|' || (SELECT count(*)::text FROM nm_meta.schema_migrations);"
)"
assert_equals "$state" "false|0" "rollback schema/账本"

empty_rollback_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-rollback.sh)"
assert_contains "$empty_rollback_output" "账本为空，无已应用迁移可回滚" "空账本 rollback"

echo "▶ 验证触发器、索引与视图的 down 在空库可安全执行"
for down in \
  packages/core/migrations/0005_idempotency_operation_context.down.sql \
  packages/core/migrations/0008_main_conversations_and_messages.down.sql \
  packages/core/migrations/0009_review_reports.down.sql \
  packages/core/migrations/0010_review_reports_delete_guard.down.sql \
  packages/core/migrations/0012_outline_tree_order.down.sql \
  packages/core/migrations/0013_rule_json_replay_boundary.down.sql \
  packages/core/migrations/0014_review_report_basis.down.sql \
  packages/core/migrations/0018_auto_review_workset.down.sql \
  packages/core/migrations/0020_review_request_streams.down.sql \
  packages/core/migrations/0019_legacy_review_unresolved.down.sql; do
  psql_db "$ROUNDTRIP_DB" --single-transaction --file=- < "$down"
done
restored_review_function="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT (to_regprocedure('public.prevent_review_report_fact_mutation()') IS NOT NULL)::text;"
)"
assert_equals "$restored_review_function" "false" "0010 empty down 不遗留恢复函数"

echo "▶ 验证 0014 禁止抹除持久基线，允许在旧报告表上重复回退"
basis_down=packages/core/migrations/0014_review_report_basis.down.sql
psql_db "$ROUNDTRIP_DB" -c "CREATE TABLE review_reports(id uuid, reviewed_rule_id uuid);"
# 写入事务等到 down 真正等待它的表锁才提交，固定检查与 DDL 之间的竞争窗口。
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- <<'SQL' &
SET LOCAL statement_timeout = '10s';
INSERT INTO review_reports VALUES (gen_random_uuid(), gen_random_uuid());
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.review_reports'::regclass
                    AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) LOOP
    PERFORM pg_sleep(0.01);
  END LOOP;
END $$;
SQL
report_writer=$!
wait_for_writer="SET LOCAL statement_timeout = '10s';
  DO \$\$ BEGIN
    WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.review_reports'::regclass
                      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                      AND mode='RowExclusiveLock' AND granted) LOOP
      PERFORM pg_sleep(0.01);
    END LOOP;
  END \$\$;"
if refusal="$(psql_db "$ROUNDTRIP_DB" --single-transaction -c "$wait_for_writer" --file=- < "$basis_down" 2>&1)"; then
  echo "✗ 0014 down 未阻止删除持久基线" >&2
  exit 1
fi
wait "$report_writer"
report_writer=""
assert_contains "$refusal" "cannot remove persisted review rule basis" "0014 非空基线"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX -c 'SELECT count(reviewed_rule_id) FROM review_reports')" "1" "0014 回读并发提交的基线"
psql_db "$ROUNDTRIP_DB" -c "TRUNCATE review_reports;"
for attempt in 1 2; do
  psql_db "$ROUNDTRIP_DB" --single-transaction --file=- < "$basis_down"
  restored_trigger="$(psql_db "$ROUNDTRIP_DB" -tAX -c "SELECT count(*) FROM pg_trigger
    WHERE tgrelid='public.review_reports'::regclass AND tgname='review_reports_facts_immutable'
      AND tgtype=27 AND tgenabled='O';")"
  assert_equals "$restored_trigger" "1" "0014 第 ${attempt} 次 down 恢复 UPDATE/DELETE 触发器"
done

echo "▶ 验证 0019 回退先持锁再检查并发提交的历史标记"
legacy_down=packages/core/migrations/0019_legacy_review_unresolved.down.sql
psql_db "$ROUNDTRIP_DB" -c "CREATE TABLE legacy_review_unresolved(chapter_id uuid PRIMARY KEY);"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- <<'SQL' &
SET LOCAL statement_timeout = '10s';
INSERT INTO legacy_review_unresolved VALUES (gen_random_uuid());
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.legacy_review_unresolved'::regclass
                    AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) LOOP
    PERFORM pg_sleep(0.01);
  END LOOP;
END $$;
SQL
legacy_writer=$!
wait_for_legacy_writer="SET LOCAL statement_timeout = '10s';
  DO \$\$ BEGIN
    WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.legacy_review_unresolved'::regclass
                      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                      AND mode='RowExclusiveLock' AND granted) LOOP
      PERFORM pg_sleep(0.01);
    END LOOP;
  END \$\$;"
if refusal="$(psql_db "$ROUNDTRIP_DB" --single-transaction -c "$wait_for_legacy_writer" --file=- < "$legacy_down" 2>&1)"; then
  echo "✗ 0019 down 未阻止删除并发提交的历史标记" >&2
  exit 1
fi
wait "$legacy_writer"
legacy_writer=""
assert_contains "$refusal" "cannot remove preserved legacy review markers" "0019 非空标记"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX -c 'SELECT count(*) FROM legacy_review_unresolved')" "1" "0019 回读并发提交的标记"
psql_db "$ROUNDTRIP_DB" -c "TRUNCATE legacy_review_unresolved;"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- < "$legacy_down"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- < "$legacy_down"

echo "▶ 验证 0006 删除重复 Volume 索引、保留查询路径并可往返"
psql_db "$ROUNDTRIP_DB" --single-transaction <<'SQL'
CREATE TABLE volumes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  volume_number integer NOT NULL,
  deleted_at timestamptz
);
CREATE UNIQUE INDEX volumes_tenant_project_number_active_idx
  ON volumes(tenant_id, project_id, volume_number)
  WHERE deleted_at IS NULL;
CREATE INDEX volumes_tenant_project_number_idx
  ON volumes(tenant_id, project_id, volume_number)
  WHERE deleted_at IS NULL;
INSERT INTO volumes(id, tenant_id, project_id, volume_number)
VALUES (
  '00000000-0000-7000-8000-000000000001',
  '00000000-0000-7000-8000-000000000002',
  '00000000-0000-7000-8000-000000000003',
  1
);
ANALYZE volumes;
SQL
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|false" "0006 up 索引目录"
default_volume_plan="$(
  psql_db "$ROUNDTRIP_DB" -c \
    "SET enable_seqscan = off;
     EXPLAIN (COSTS OFF)
     SELECT id FROM volumes
      WHERE tenant_id = '00000000-0000-7000-8000-000000000002'::uuid
        AND project_id = '00000000-0000-7000-8000-000000000003'::uuid
        AND volume_number = 1
        AND deleted_at IS NULL
      LIMIT 1;"
)"
assert_contains "$default_volume_plan" "Index Scan using volumes_tenant_project_number_active_idx" \
  "0006 up 默认卷 EXPLAIN"

psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.down.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|true" "0006 down 恢复普通索引"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|false" "0006 二次 up"
psql_db "$ROUNDTRIP_DB" -c "DROP TABLE volumes;"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.down.sql

echo "▶ 验证 0007 Writer usage task/chapter 索引及回滚往返"
psql_db "$ROUNDTRIP_DB" --single-transaction <<'SQL'
CREATE TABLE llm_usage_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL
);
INSERT INTO llm_usage_events(id, tenant_id, task_id, chapter_id, occurred_at)
VALUES (
  '00000000-0000-7000-8000-000000000001',
  '00000000-0000-7000-8000-000000000002',
  '00000000-0000-7000-8000-000000000003',
  '00000000-0000-7000-8000-000000000004',
  '2026-01-01T00:00:00Z'
);
ANALYZE llm_usage_events;
SQL
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT i.indisunique::text || '|' || string_agg(a.attname, ',' ORDER BY key.ordinality)
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinality)
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
      WHERE c.oid = to_regclass('public.llm_usage_task_chapter_idx')
      GROUP BY i.indisunique;"
)"
assert_equals "$index_state" "false|tenant_id,task_id,chapter_id,occurred_at,id" "0007 up 索引目录"
usage_plan="$(
  psql_db "$ROUNDTRIP_DB" -c \
    "SET enable_seqscan = off;
     EXPLAIN (COSTS OFF)
     SELECT id FROM llm_usage_events
      WHERE tenant_id = '00000000-0000-7000-8000-000000000002'::uuid
        AND task_id = '00000000-0000-7000-8000-000000000003'::uuid
        AND chapter_id = '00000000-0000-7000-8000-000000000004'::uuid
      ORDER BY occurred_at, id;"
)"
assert_contains "$usage_plan" "llm_usage_task_chapter_idx" "0007 Writer usage EXPLAIN"

psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.down.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT (to_regclass('public.llm_usage_task_chapter_idx') IS NOT NULL)::text;"
)"
assert_equals "$index_state" "false" "0007 down 删除索引"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX -c \
    "SELECT (to_regclass('public.llm_usage_task_chapter_idx') IS NOT NULL)::text;"
)"
assert_equals "$index_state" "true" "0007 二次 up"
psql_db "$ROUNDTRIP_DB" -c "DROP TABLE llm_usage_events;"
psql_db "$ROUNDTRIP_DB" --single-transaction --file=- \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.down.sql

echo "▶ 用真实 PostgreSQL 畸形账本验证查询失败必须阻断"
psql_db "$BROKEN_DB" --single-transaction <<'SQL'
CREATE SCHEMA nm_meta;
CREATE TABLE nm_meta.schema_migrations (
  broken_column text
);
SQL

set +e
broken_output="$(cd "$BROKEN_FIXTURE" && bash scripts/db-migrate.sh 2>&1)"
broken_status=$?
set -e
if [[ "$broken_status" -eq 0 ]]; then
  echo "✗ 畸形账本查询失败被误判为成功" >&2
  echo "$broken_output" >&2
  exit 1
fi
assert_contains "$broken_output" "column \"version\" does not exist" "真实账本 SQL 失败"
assert_contains "$broken_output" "读取迁移账本失败，无法安全迁移" "runner fail-closed"
marker_exists="$(
  psql_db "$BROKEN_DB" -tAX -c "SELECT (to_regclass('public.fixture_marker') IS NOT NULL)::text;"
)"
assert_equals "$marker_exists" "false" "账本失败后不得执行 migration"

echo "✓ migration runner 隔离回归通过：empty/repeat/up/down/index-plan/writer-usage-index/safe-empty/query-failure"
