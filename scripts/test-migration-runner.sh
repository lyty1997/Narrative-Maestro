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
  source_private_env_file ./.env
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
assert_equals "$(migration_test_maintenance_sql -tAX <<< "SELECT count(*) FROM pg_database WHERE datname='$ROUNDTRIP_DB'")" "0" "拒绝后没有无标记库"
if refusal="$(MIGRATION_TEST_MARKER=wrong-run drop_migration_test_roles 2>&1)"; then
  echo "✗ 角色清理接受了错误归属" >&2
  exit 1
fi
assert_contains "$refusal" "test role ownership mismatch" "异属角色拒绝删除"
assert_equals "$(migration_test_maintenance_sql -tAX <<< "SELECT count(*) FROM pg_roles
  WHERE rolname IN ('$TEST_APP_ROLE','$TEST_SYSTEM_ROLE') AND NOT rolcanlogin AND NOT rolbypassrls")" "2" "夹具建库前保留两个专属角色，权限尚未经过业务迁移初始化"
create_migration_test_database "$ROUNDTRIP_DB"
ROUNDTRIP_CREATED=true
create_migration_test_database "$BROKEN_DB"
BROKEN_CREATED=true
prepare_fixture "$ROUNDTRIP_FIXTURE" "$ROUNDTRIP_DB"
prepare_fixture "$BROKEN_FIXTURE" "$BROKEN_DB"

if refusal="$(NM_TEST_CLUSTER_ID=wrong-cluster psql_db "$ROUNDTRIP_DB" <<<'CREATE TABLE wrong_target(id int)' 2>&1)"; then
  echo "✗ 夹具向错误集群写入了结构" >&2
  exit 1
fi
assert_contains "$refusal" "migration test database identity mismatch" "夹具 DDL 前核验"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX <<< "SELECT to_regclass('public.wrong_target') IS NULL")" "t" "拒绝后无结构变动"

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
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT to_regnamespace('nm_meta') IS NULL")" "t" "错误目标库没有账本"

echo "▶ 验证空账本首次 migrate、重复 migrate 与完整 rollback"
first_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)"
assert_contains "$first_output" "新应用 1，跳过 0，账本共 1 条" "首次 migrate"
state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT (to_regclass('public.fixture_marker') IS NOT NULL)::text || '|' || (SELECT count(*)::text FROM nm_meta.schema_migrations);"
)"
assert_equals "$state" "true|1" "首次 migrate schema/账本"

repeat_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)"
assert_contains "$repeat_output" "新应用 0，跳过 1，账本共 1 条" "重复 migrate"

rollback_output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-rollback.sh)"
assert_contains "$rollback_output" "已回滚 1 个迁移" "完整 rollback"
state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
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
  packages/core/migrations/0044_cli_transport.down.sql \
  packages/core/migrations/0043_cli_single_grant.down.sql \
  packages/core/migrations/0042_cli_pair_sessions.down.sql \
  packages/core/migrations/0041_cli_author_activity.down.sql \
  packages/core/migrations/0040_cli_contribution_executors.down.sql \
  packages/core/migrations/0039_cli_director_executors.down.sql \
  packages/core/migrations/0038_external_adoptions.down.sql \
  packages/core/migrations/0037_draft_adoptions.down.sql \
  packages/core/migrations/0036_writing_attempts.down.sql \
  packages/core/migrations/0035_director_writings.down.sql \
  packages/core/migrations/0034_material_retention.down.sql \
  packages/core/migrations/0033_material_stages.down.sql \
  packages/core/migrations/0032_material_history.down.sql \
  packages/core/migrations/0031_chapter_decisions.down.sql \
  packages/core/migrations/0030_plan_links.down.sql \
  packages/core/migrations/0029_chapter_catalog.down.sql \
  packages/core/migrations/0028_cli_history.down.sql \
  packages/core/migrations/0027_cli_director.down.sql \
  packages/core/migrations/0026_cli_catalog.down.sql \
  packages/core/migrations/0025_cli_contributions.down.sql \
  packages/core/migrations/0024_cli_grants.down.sql \
  packages/core/migrations/0023_chapter_draft_base.down.sql \
  packages/core/migrations/0022_chapter_draft_consistency.down.sql \
  packages/core/migrations/0021_chapter_stream_history.down.sql \
  packages/core/migrations/0020_review_request_streams.down.sql \
  packages/core/migrations/0019_legacy_review_unresolved.down.sql; do
  psql_db "$ROUNDTRIP_DB" < "$down"
done
restored_review_function="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT (to_regprocedure('public.prevent_review_report_fact_mutation()') IS NOT NULL)::text;"
)"
assert_equals "$restored_review_function" "false" "0010 empty down 不遗留恢复函数"

echo "▶ 验证 0014 禁止抹除持久基线，允许在旧报告表上重复回退"
basis_down=packages/core/migrations/0014_review_report_basis.down.sql
psql_db "$ROUNDTRIP_DB" <<< "CREATE TABLE review_reports(id uuid, reviewed_rule_id uuid);"
# 写入事务等到 down 真正等待它的表锁才提交，固定检查与 DDL 之间的竞争窗口。
psql_db "$ROUNDTRIP_DB" <<'SQL' &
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
if refusal="$({ printf '%s\n' "$wait_for_writer"; cat "$basis_down"; } | psql_db "$ROUNDTRIP_DB" 2>&1)"; then
  echo "✗ 0014 down 未阻止删除持久基线" >&2
  exit 1
fi
wait "$report_writer"
report_writer=""
assert_contains "$refusal" "cannot remove persisted review rule basis" "0014 非空基线"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX <<< 'SELECT count(reviewed_rule_id) FROM review_reports')" "1" "0014 回读并发提交的基线"
psql_db "$ROUNDTRIP_DB" <<< "TRUNCATE review_reports;"
for attempt in 1 2; do
  psql_db "$ROUNDTRIP_DB" < "$basis_down"
  restored_trigger="$(psql_db "$ROUNDTRIP_DB" -tAX <<< "SELECT count(*) FROM pg_trigger
    WHERE tgrelid='public.review_reports'::regclass AND tgname='review_reports_facts_immutable'
      AND tgtype=27 AND tgenabled='O';")"
  assert_equals "$restored_trigger" "1" "0014 第 ${attempt} 次 down 恢复 UPDATE/DELETE 触发器"
done

echo "▶ 验证 0019 回退先持锁再检查并发提交的历史标记"
legacy_down=packages/core/migrations/0019_legacy_review_unresolved.down.sql
psql_db "$ROUNDTRIP_DB" <<< "CREATE TABLE legacy_review_unresolved(chapter_id uuid PRIMARY KEY);"
psql_db "$ROUNDTRIP_DB" <<'SQL' &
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
if refusal="$({ printf '%s\n' "$wait_for_legacy_writer"; cat "$legacy_down"; } | psql_db "$ROUNDTRIP_DB" 2>&1)"; then
  echo "✗ 0019 down 未阻止删除并发提交的历史标记" >&2
  exit 1
fi
wait "$legacy_writer"
legacy_writer=""
assert_contains "$refusal" "cannot remove preserved legacy review markers" "0019 非空标记"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX <<< 'SELECT count(*) FROM legacy_review_unresolved')" "1" "0019 回读并发提交的标记"
psql_db "$ROUNDTRIP_DB" <<< "TRUNCATE legacy_review_unresolved;"
psql_db "$ROUNDTRIP_DB" < "$legacy_down"
psql_db "$ROUNDTRIP_DB" < "$legacy_down"

echo "▶ 验证 0006 删除重复 Volume 索引、保留查询路径并可往返"
psql_db "$ROUNDTRIP_DB" <<'SQL'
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
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|false" "0006 up 索引目录"
default_volume_plan="$(
  psql_db "$ROUNDTRIP_DB" <<< \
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

psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.down.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|true" "0006 down 恢复普通索引"
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT i.indisunique::text || '|' || (to_regclass('public.volumes_tenant_project_number_idx') IS NOT NULL)::text
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.oid = to_regclass('public.volumes_tenant_project_number_active_idx');"
)"
assert_equals "$index_state" "true|false" "0006 二次 up"
psql_db "$ROUNDTRIP_DB" <<< "DROP TABLE volumes;"
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0006_drop_redundant_volume_number_index.down.sql

echo "▶ 验证 0007 Writer usage task/chapter 索引及回滚往返"
psql_db "$ROUNDTRIP_DB" <<'SQL'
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
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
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
  psql_db "$ROUNDTRIP_DB" <<< \
    "SET enable_seqscan = off;
     EXPLAIN (COSTS OFF)
     SELECT id FROM llm_usage_events
      WHERE tenant_id = '00000000-0000-7000-8000-000000000002'::uuid
        AND task_id = '00000000-0000-7000-8000-000000000003'::uuid
        AND chapter_id = '00000000-0000-7000-8000-000000000004'::uuid
      ORDER BY occurred_at, id;"
)"
assert_contains "$usage_plan" "llm_usage_task_chapter_idx" "0007 Writer usage EXPLAIN"

psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.down.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT (to_regclass('public.llm_usage_task_chapter_idx') IS NOT NULL)::text;"
)"
assert_equals "$index_state" "false" "0007 down 删除索引"
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.sql
index_state="$(
  psql_db "$ROUNDTRIP_DB" -tAX <<< \
    "SELECT (to_regclass('public.llm_usage_task_chapter_idx') IS NOT NULL)::text;"
)"
assert_equals "$index_state" "true" "0007 二次 up"
psql_db "$ROUNDTRIP_DB" <<< "DROP TABLE llm_usage_events;"
psql_db "$ROUNDTRIP_DB" \
  < packages/core/migrations/0007_llm_usage_task_chapter_index.down.sql

echo "▶ #329 验证 0023 停写、未知来源、迁移中断、账本及有损降级保护"
draft_migration=packages/core/migrations/0023_chapter_draft_base
cp "$draft_migration.sql" "$draft_migration.down.sql" "$ROUNDTRIP_FIXTURE/packages/core/migrations/"
psql_db "$ROUNDTRIP_DB" <<'SQL'
CREATE TABLE chapters(draft_revision int PRIMARY KEY, draft_content_temp text, draft_session_id uuid,
  draft_updated_at timestamptz, revision int, git_ref text);
INSERT INTO chapters VALUES (1,NULL,NULL,NULL,2,NULL),(4,'',gen_random_uuid(),now(),8,'abcdef0'),
                            (7,'旧稿',gen_random_uuid(),now(),10,'abcdef1');
CREATE TABLE original AS SELECT * FROM chapters;
SQL
draft_state() {
  psql_db "$ROUNDTRIP_DB" -tAX <<'SQL'
SELECT (SELECT count(*) FROM nm_meta.schema_migrations WHERE version='0023_chapter_draft_base'),
       (SELECT count(*) FROM pg_attribute WHERE attrelid='public.chapters'::regclass
        AND attname IN ('draft_base_chapter_revision','draft_base_git_ref') AND NOT attisdropped),
       (SELECT count(*) FROM chapters JOIN original USING(draft_revision)
        WHERE (to_jsonb(chapters) - 'draft_base_chapter_revision' - 'draft_base_git_ref') = to_jsonb(original));
SQL
}

# 保持旧进程独立连接存活，不持有章节表锁，单测只靠 DDL 互斥无法发现的写入池。
psql_db "$ROUNDTRIP_DB" <<'SQL' &
SET LOCAL statement_timeout = '30s';
SET LOCAL application_name = 'nm-app';
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT FROM public.original WHERE draft_revision=0) LOOP
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SQL
legacy_writer=$!
psql_db "$ROUNDTRIP_DB" <<'SQL'
SET LOCAL statement_timeout = '15s';
DO $$ BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND application_name='nm-app');
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SQL
if output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh 2>&1)"; then
  echo "✗ 旧写入池未停仍完成了升级" >&2
  exit 1
fi
assert_contains "$output" "stop chapter writers" "0023 旧连接门禁"
assert_equals "$(draft_state)" "0|0|3" "0023 旧连接拦截后结构、账本、原文均不变"
psql_db "$ROUNDTRIP_DB" <<< "INSERT INTO original(draft_revision) VALUES (0)"
wait "$legacy_writer"
legacy_writer=""

printf '\nSELECT 1/0;\n' >> "$ROUNDTRIP_FIXTURE/$draft_migration.sql"
if output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh 2>&1)"; then
  echo "✗ 0023 注入中断后仍记账" >&2
  exit 1
fi
assert_contains "$output" "division by zero" "0023 DDL 后注入异常"
assert_equals "$(draft_state)" "0|0|3" "0023 中断后原子回滚"
cp "$draft_migration.sql" "$ROUNDTRIP_FIXTURE/$draft_migration.sql"
(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)
assert_equals "$(draft_state)" "1|2|3" "0023 历史事实完整"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX <<< "SELECT count(*) FROM chapters WHERE draft_base_chapter_revision IS NULL AND draft_base_git_ref IS NULL")" "3" "0023 不推测已有草稿来源"
(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-rollback.sh)
psql_db "$ROUNDTRIP_DB" < "$draft_migration.down.sql"
assert_equals "$(draft_state)" "0|0|3" "0023 无来源可往返、可重复 down"
(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-migrate.sh)
# 一次已进入事务的保存尚未提交。等到 0023 down 真正被它挡住时才放行，
# 这样先读空再抢 DDL 锁的错误顺序会丢失刚提交的来源。
psql_db "$ROUNDTRIP_DB" <<'SQL' &
SET LOCAL statement_timeout = '30s';
UPDATE chapters SET draft_base_chapter_revision=7 WHERE draft_revision=4;
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.chapters'::regclass
                    AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) LOOP
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SQL
legacy_writer=$!
psql_db "$ROUNDTRIP_DB" <<'SQL'
SET LOCAL statement_timeout = '15s';
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE relation='public.chapters'::regclass
                    AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                    AND mode='RowExclusiveLock' AND granted) LOOP
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SQL
if output="$(cd "$ROUNDTRIP_FIXTURE" && bash scripts/db-rollback.sh 2>&1)"; then
  echo "✗ 0023 删除了已有的草稿来源" >&2
  exit 1
fi
wait "$legacy_writer"
legacy_writer=""
assert_contains "$output" "cannot remove persisted chapter draft bases" "0023 有版本但无引用也必须保护"
assert_equals "$(draft_state)" "1|2|3" "0023 拒绝后仍保留结构和账本"
assert_equals "$(psql_db "$ROUNDTRIP_DB" -tAX <<< 'SELECT draft_base_chapter_revision FROM chapters WHERE draft_revision=4')" "7" "0023 拒绝后来源仍在"

echo "▶ #411 验证本机授权可空库往返、有配对记录时禁止有损降级"
psql_db "$BROKEN_DB" <<'SQL'
CREATE TABLE users(id uuid PRIMARY KEY);
CREATE TABLE sessions(user_id uuid, session_token text, expires timestamptz);
CREATE TABLE tenant_members(tenant_id uuid, user_id uuid, role text);
CREATE TABLE projects(tenant_id uuid,id uuid,PRIMARY KEY(tenant_id,id));
CREATE TABLE chapters(tenant_id uuid,project_id uuid,id uuid,PRIMARY KEY(tenant_id,project_id,id));
SQL
grant_migration=packages/core/migrations/0024_cli_grants
map_migration_test_file "$grant_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" < "$grant_migration.down.sql"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT to_regclass('public.cli_grants') IS NULL AND to_regprocedure('public.cli_principal(text)') IS NULL AND to_regprocedure('public.cli_session_deadline(text)') IS NULL")" "t" "配对表及验权函数一同回退"
map_migration_test_file "$grant_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" <<'SQL'
INSERT INTO users VALUES(gen_random_uuid());
INSERT INTO projects VALUES(gen_random_uuid(),gen_random_uuid());
INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,question,materials,allowed,created_at,expires_at)
SELECT gen_random_uuid(),p.tenant_id,u.id,p.id,repeat('A',43),repeat('0',64),gen_random_uuid(),'样书','[]','{}',now(),now()+interval '1 hour'
FROM users u CROSS JOIN projects p;
SQL
if output="$(psql_db "$BROKEN_DB" < "$grant_migration.down.sql" 2>&1)"; then
  echo "✗ 0024 意外删除配对记录" >&2
  exit 1
fi
assert_contains "$output" "cannot remove persisted CLI grants" "配对记录不可丢失"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM cli_grants')" "1" "回退被拒后保留配对"

contribution_migration=packages/core/migrations/0025_cli_contributions
map_migration_test_file "$contribution_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" < "$contribution_migration.down.sql"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT to_regclass('public.cli_contributions') IS NULL")" "t" "空表回退只移除外部提交"
map_migration_test_file "$contribution_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" <<'SQL'
INSERT INTO cli_contributions(id,tenant_id,user_id,project_id,grant_id,basis_id,operation_id,kind,body,source)
SELECT gen_random_uuid(),tenant_id,user_id,project_id,id,basis_id,'00000000-0000-7000-8000-000000000001','discussion','样本','external_cli' FROM cli_grants;
SQL
if output="$(psql_db "$BROKEN_DB" < "$contribution_migration.down.sql" 2>&1)"; then
  echo "✗ 0025 意外删除外部提交" >&2
  exit 1
fi
assert_contains "$output" "cannot remove persisted CLI contributions" "外部提交不可丢失"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM cli_contributions')" "1" "回退被拒后保留交稿"

echo "▶ 书目上线前的单书配对也不可复用，回退不能遗失书目许可"
catalog_migration=packages/core/migrations/0026_cli_catalog
psql_db "$BROKEN_DB" <<'SQL'
CREATE TABLE tenants(id uuid PRIMARY KEY);
INSERT INTO tenants SELECT tenant_id FROM projects;
ALTER TABLE projects ADD COLUMN deleted_at timestamptz;
SQL
map_migration_test_file "$catalog_migration.sql" | psql_db "$BROKEN_DB"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM cli_pair_codes')" "1" "回填已占用配对码"
psql_db "$BROKEN_DB" < "$catalog_migration.down.sql"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT count(*) FROM cli_principal(repeat('A',43))")" "1" "空书目回退后原单书配对可用"
map_migration_test_file "$catalog_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" <<'SQL'
INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,created_at,expires_at)
SELECT gen_random_uuid(),tenant_id,user_id,repeat('B',42)||'A',session_digest,ARRAY[project_id],now(),now()+interval '30 minutes' FROM cli_grants;
SQL
if output="$(psql_db "$BROKEN_DB" < "$catalog_migration.down.sql" 2>&1)"; then
  echo "✗ 0026 意外删除书目许可" >&2
  exit 1
fi
assert_contains "$output" "cannot remove persisted CLI catalog grants" "书目许可不可丢失"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM cli_pair_codes')" "2" "两类配对均保留"

echo "▶ 对话上线前的交稿也占用操作号，对话许可不可丢失"
director_migration=packages/core/migrations/0027_cli_director
psql_db "$BROKEN_DB" <<'SQL'
CREATE TABLE conversations (tenant_id uuid,project_id uuid,id uuid, UNIQUE (tenant_id,project_id,id));
CREATE TABLE conversation_messages (tenant_id uuid,project_id uuid,conversation_id uuid,id uuid,role text,
  sequence integer,content text,task_id uuid,reply_to_message_id uuid,UNIQUE (tenant_id,project_id,conversation_id,id));
SQL
map_migration_test_file "$director_migration.sql" | psql_db "$BROKEN_DB"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM cli_operation_ids')" "1" "交稿操作号必须回填"
psql_db "$BROKEN_DB" < "$director_migration.down.sql"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT to_regclass('public.cli_director_turns') IS NULL AND (SELECT count(*) FROM cli_contributions)=1")" "t" "回退只移除空对话"
map_migration_test_file "$director_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" <<< 'UPDATE cli_grants SET director_chat=true'
if output="$(psql_db "$BROKEN_DB" < "$director_migration.down.sql" 2>&1)"; then
  echo "✗ 0027 意外删除对话许可" >&2
  exit 1
fi
assert_contains "$output" "cannot remove persisted CLI Director" "已开启的对话许可不可丢失"

echo "▶ 旧授权不自动共享历史，历史许可不得静默丢弃"
history_migration=packages/core/migrations/0028_cli_history
map_migration_test_file "$history_migration.sql" | psql_db "$BROKEN_DB"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT cardinality(history_message_ids) FROM cli_grants')" "0" "旧许可未选择消息"
psql_db "$BROKEN_DB" < "$history_migration.down.sql"
map_migration_test_file "$history_migration.sql" | psql_db "$BROKEN_DB"
psql_db "$BROKEN_DB" <<< 'UPDATE cli_grants SET history_message_ids=ARRAY[gen_random_uuid(),gen_random_uuid()]'
if output="$(psql_db "$BROKEN_DB" < "$history_migration.down.sql" 2>&1)"; then
  echo "✗ 0028 意外删除历史共享范围" >&2
  exit 1
fi
assert_contains "$output" "cannot remove persisted CLI history" "历史授权不可丢失"

echo "▶ #424 旧章含已删行与长章号，往返保留旧路径，目录改变后禁止无损假象"
catalog_paths=packages/core/migrations/0029_chapter_catalog
psql_db "$BROKEN_DB" <<'SQL'
CREATE TABLE volumes(id uuid,tenant_id uuid,project_id uuid,volume_number integer,deleted_at timestamptz);
CREATE TABLE chapter_versions(tenant_id uuid,project_id uuid,chapter_id uuid);
ALTER TABLE chapters ADD COLUMN chapter_number integer, ADD COLUMN volume_id uuid, ADD COLUMN deleted_at timestamptz;
INSERT INTO chapters(tenant_id,project_id,id,chapter_number,volume_id,deleted_at)
SELECT tenant_id,id,gen_random_uuid(),n,gen_random_uuid(),CASE WHEN n=7 THEN now() END
FROM projects CROSS JOIN (VALUES(7),(10001)) numbers(n);
SQL
for pass in 1 2; do
  psql_db "$BROKEN_DB" < "$catalog_paths.sql"
  assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT string_agg(catalog_position||':'||file_path,',' ORDER BY chapter_number) FROM chapters")" "7:chapters/v01/ch007.md,10001:chapters/v01/ch10001.md" "旧文件定位 $pass"
  if [[ $pass == 1 ]]; then
    psql_db "$BROKEN_DB" < "$catalog_paths.down.sql"
    psql_db "$BROKEN_DB" < "$catalog_paths.down.sql"
    assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM chapters WHERE deleted_at IS NOT NULL')" "1" "旧章回退保留软删除"
  fi
done
psql_db "$BROKEN_DB" <<< "UPDATE chapters SET catalog_position=1 WHERE chapter_number=10001"
if output="$(psql_db "$BROKEN_DB" < "$catalog_paths.down.sql" 2>&1)"; then
  echo "✗ 0029 误删变更后的目录" >&2
  exit 1
fi
assert_contains "$output" "cannot remove changed chapter catalog" "防止丢失新目录"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< "SELECT file_path FROM chapters WHERE catalog_position=1")" "chapters/v01/ch10001.md" "降级拒绝后保留原章"

echo "▶ #427 同号旧章、旧安排和建章提示不能补造作者确认"
plan_links=packages/core/migrations/0030_plan_links
psql_db "$BROKEN_DB" <<'SQL'
ALTER TABLE tenants ADD COLUMN owner_user_id uuid;
UPDATE tenants SET owner_user_id=(SELECT id FROM users LIMIT 1);
ALTER TABLE tenant_members ADD PRIMARY KEY(tenant_id,user_id);
INSERT INTO tenant_members SELECT id,owner_user_id,'owner' FROM tenants;
CREATE TABLE rules(tenant_id uuid,project_id uuid,id uuid,volume_id uuid,chapter_number integer,deleted_at timestamptz,UNIQUE(tenant_id,project_id,id));
CREATE UNIQUE INDEX rules_tenant_project_chapter_active_idx ON rules(tenant_id,project_id,chapter_number) WHERE deleted_at IS NULL;
INSERT INTO rules SELECT tenant_id,project_id,gen_random_uuid(),volume_id,chapter_number FROM chapters WHERE deleted_at IS NULL;
SQL
for pass in 1 2; do
  map_migration_test_file "$plan_links.sql" | psql_db "$BROKEN_DB"
  assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT (SELECT count(*) FROM rules),(SELECT count(*) FROM material_versions)')" "1|0" "旧安排无关联 $pass"
  if [[ $pass == 1 ]]; then
    psql_db "$BROKEN_DB" < "$plan_links.down.sql"
    psql_db "$BROKEN_DB" < "$plan_links.down.sql"
  fi
done
psql_db "$BROKEN_DB" <<< 'INSERT INTO rules SELECT tenant_id,project_id,gen_random_uuid(),gen_random_uuid(),chapter_number FROM rules'
if output="$(psql_db "$BROKEN_DB" < "$plan_links.down.sql" 2>&1)"; then
  echo "✗ 0030 意外丢失跨卷同号安排" >&2
  exit 1
fi
assert_contains "$output" "cannot remove plan links" "旧约束无法还原时拒绝降级"
psql_db "$BROKEN_DB" <<'SQL'
DELETE FROM rules WHERE NOT EXISTS(SELECT FROM chapters c WHERE c.volume_id=rules.volume_id);
INSERT INTO material_versions(id,tenant_id,user_id,project_id,rule_id,chapter_id,revision,chapter_revision,catalog_revision,operation,original,trace_id)
SELECT gen_random_uuid(),r.tenant_id,t.owner_user_id,r.project_id,r.id,c.id,1,1,1,'link','{}',gen_random_uuid()
  FROM rules r JOIN tenants t ON t.id=r.tenant_id JOIN chapters c ON c.volume_id=r.volume_id;
SQL
if output="$(psql_db "$BROKEN_DB" < "$plan_links.down.sql" 2>&1)"; then
  echo "✗ 0030 意外删除作者确认" >&2
  exit 1
fi
assert_contains "$output" "cannot remove plan links" "作者确认不可删除"
assert_equals "$(psql_db "$BROKEN_DB" -tAX <<< 'SELECT count(*) FROM material_versions')" "1" "拒绝降级仍保留依据"

echo "▶ 用真实 PostgreSQL 畸形账本验证查询失败必须阻断"
psql_db "$BROKEN_DB" <<'SQL'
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
  psql_db "$BROKEN_DB" -tAX <<< "SELECT (to_regclass('public.fixture_marker') IS NOT NULL)::text;"
)"
assert_equals "$marker_exists" "false" "账本失败后不得执行 migration"

echo "✓ migration runner 隔离回归通过：empty/repeat/up/down/index-plan/writer-usage-index/safe-empty/query-failure"
