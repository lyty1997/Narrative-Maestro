#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在隔离 PostgreSQL 验证旧版在审数据的完整升级、重试与回退保护。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]] && [[ "${NM_MIGRATION_TEST_CANONICAL:-}:${CI:-}:${GITHUB_ACTIONS:-}" != 1:true:true ]]; then
  exec bash "$ROOT_DIR/scripts/test-db.sh" --migration 0019
fi
if [[ "${NM_MIGRATION_TEST_CANONICAL:-}:${CI:-}:${GITHUB_ACTIONS:-}" == 1:true:true && "${NM_ISOLATED_DB_TEST:-}" != 1 ]]; then
  echo "✗ 原始角色迁移测试只可对隔离 CI 实例设置 NM_ISOLATED_DB_TEST=1。" >&2
  exit 1
fi

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"
set -a
. ./.env
set +a

TEST_DB=""
TEST_ROOT=""
TEST_DB_CREATED=false
TEST_ROOT_CREATED=false
MIGRATION_ROLES_READY=false
POSTGRES_ADMIN="${POSTGRES_USER:-narrative}"
SHARED_DB="${POSTGRES_DB:-narrative_maestro}"
COMPOSE_FILE="deploy/docker-compose.dev.yml"

compose_exec() {
  docker compose --env-file .env -f "$COMPOSE_FILE" exec -T postgres "$@"
}
psql_test() {
  compose_exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_ADMIN" -d "$TEST_DB" "$@"
}
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ "$TEST_DB_CREATED" == true ]]; then
    if ! compose_exec dropdb --if-exists --force -U "$POSTGRES_ADMIN" "$TEST_DB" >/dev/null 2>&1; then
      echo "✗ 无法清理本次测试库：$TEST_DB" >&2
      [[ "$status" -ne 0 ]] || status=1
    fi
  fi
  if [[ "$MIGRATION_ROLES_READY" == true ]] && ! drop_migration_test_roles; then
    echo "✗ 无法清理本次测试角色。" >&2
    status=1
  fi
  if [[ "$TEST_ROOT_CREATED" == true ]]; then
    if ! remove_owned_migration_directory "$TEST_ROOT" "$MIGRATION_TEST_MARKER"; then
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# shellcheck source=scripts/lib/test-migration-roles.sh
. "$ROOT_DIR/scripts/lib/test-migration-roles.sh"
prepare_migration_test_roles
MIGRATION_ROLES_READY=true
TEST_DB="$(migration_test_database 0019)"
if [[ "${NM_MIGRATION_TEST_MANAGED:-}" == 1 ]]; then
  TEST_ROOT="${TMPDIR:-/tmp}/nm-migration-0019-$MIGRATION_TEST_ID"
  mkdir -m 700 "$TEST_ROOT"
else
  TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/nm-migration-0019.XXXXXX")"
fi
TEST_ROOT_CREATED=true
printf '%s' "$MIGRATION_TEST_MARKER" > "$TEST_ROOT/.nm-test-owner"

expect_equal() {
  if [[ "$1" != "$2" ]]; then
    echo "✗ $3：期望 $2，实际 $1" >&2
    exit 1
  fi
}
link_migrations() {
  local first="$1" last="$2" file number
  for file in packages/core/migrations/[0-9][0-9][0-9][0-9]_*.sql; do
    [[ "$file" == *.down.sql ]] && continue
    number="$(basename "$file")"
    number="${number:0:4}"
    if (( 10#$number >= first && 10#$number <= last )); then
      map_migration_test_file "$file" > "$TEST_ROOT/$file"
      [[ ! -f "${file%.sql}.down.sql" ]] || map_migration_test_file "${file%.sql}.down.sql" > "$TEST_ROOT/${file%.sql}.down.sql"
    fi
  done
}

mkdir -p "$TEST_ROOT/packages/core/migrations" "$TEST_ROOT/deploy"
ln -s "$ROOT_DIR/scripts" "$TEST_ROOT/scripts"
ln -s "$ROOT_DIR/node_modules" "$TEST_ROOT/node_modules"
cp "$COMPOSE_FILE" "$TEST_ROOT/deploy/docker-compose.dev.yml"

# 只在私有 fixture 中改数据库名；不打印或拼接凭据到命令输出。
NM_TEST_ROOT="$TEST_ROOT" NM_TEST_DB="$TEST_DB" node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const dir = process.env.NM_TEST_ROOT;
const database = process.env.NM_TEST_DB;
const source = process.env.DATABASE_URL;
if (!dir || !database || !source) throw new Error("缺少测试管理连接");
const url = new URL(source);
url.pathname = `/${database}`;
if (/[\r\n']/u.test(url.href)) throw new Error("测试连接串包含不支持的字符");
let env = readFileSync(".env", "utf8");
if (!/^POSTGRES_DB=.*$/mu.test(env) || !/^DATABASE_URL=.*$/mu.test(env))
  throw new Error("测试环境缺少数据库配置");
env = env.replace(/^POSTGRES_DB=.*$/mu, `POSTGRES_DB=${database}`);
env = env.replace(/^DATABASE_URL=.*$/mu, `DATABASE_URL='${url.href}'`);
writeFileSync(`${dir}/.env`, env, { mode: 0o600 });
writeFileSync(`${dir}/.env.example`, env, { mode: 0o600 });
NODE

echo "▶ 创建隔离旧版数据库并应用 0001–0013"
compose_exec createdb -U "$POSTGRES_ADMIN" --template=template0 "$TEST_DB"
TEST_DB_CREATED=true
link_migrations 1 13
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/baseline.log" 2>&1

psql_test --single-transaction <<'SQL'
INSERT INTO users(id,email) VALUES ('00000000-0000-7000-8000-000000000001','migration-0019@test.local');
INSERT INTO tenants(id,name,owner_user_id) VALUES
  ('00000000-0000-7000-8000-000000000010','migration-0019','00000000-0000-7000-8000-000000000001');
INSERT INTO tenant_members(tenant_id,user_id) VALUES
  ('00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000001');
INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path,deleted_at) VALUES
  ('00000000-0000-7000-8000-000000000100','00000000-0000-7000-8000-000000000010','active','urban','repos/0019-a',NULL),
  ('00000000-0000-7000-8000-000000000200','00000000-0000-7000-8000-000000000010','archived','urban','repos/0019-b',now());
INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES
  ('00000000-0000-7000-8000-000000000110','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000100',1,'卷一','[1,100001)'),
  ('00000000-0000-7000-8000-000000000210','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000200',1,'卷一','[1,100001)');
INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,status,revision,git_ref) VALUES
  ('00000000-0000-7000-8000-000000000120','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000100','00000000-0000-7000-8000-000000000110',1,'旧章节一','REVIEWING',3,NULL),
  ('00000000-0000-7000-8000-000000000121','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000100','00000000-0000-7000-8000-000000000110',2,'旧章节二','REVIEWING',7,'abcdef123'),
  ('00000000-0000-7000-8000-000000000220','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000200','00000000-0000-7000-8000-000000000210',1,'归档章节','REVIEWING',2,NULL);
INSERT INTO rules(id,tenant_id,project_id,volume_id,chapter_number,detailed_outline,hook_design) VALUES
  ('00000000-0000-7000-8000-000000000130','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000100','00000000-0000-7000-8000-000000000110',1,'旧细纲','{}');
INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,payload) VALUES
  ('00000000-0000-7000-8000-000000000140','00000000-0000-7000-8000-000000000010','00000000-0000-7000-8000-000000000100','chapter:00000000-0000-7000-8000-000000000121',1,'chapter.generated','{}');

-- 仅使用合成内容，复现 1,549 个活动在审章节、118 个空 ref、680 个无章节事件的规模。
INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
SELECT ('10000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  '00000000-0000-7000-8000-000000000010','synthetic-' || n,'urban','repos/synthetic-' || n
FROM generate_series(1,1547) n;
INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
SELECT ('20000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  '00000000-0000-7000-8000-000000000010',
  ('10000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,1,'测试卷','[1,100001)'
FROM generate_series(1,1547) n;
INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,status,revision,git_ref)
SELECT ('30000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  '00000000-0000-7000-8000-000000000010',
  ('10000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  ('20000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,1,'测试章节',
  'REVIEWING',(n % 9) + 1,CASE WHEN n <= 117 THEN NULL ELSE 'abcdef123' END
FROM generate_series(1,1547) n;
INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,payload)
SELECT ('40000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  '00000000-0000-7000-8000-000000000010',
  ('10000000-0000-7000-8000-' || lpad(n::text,12,'0'))::uuid,
  'chapter:30000000-0000-7000-8000-' || lpad(n::text,12,'0'),1,'chapter.generated','{}'
FROM generate_series(1,868) n;
SQL

chapter_hash="$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(c)::text,',' ORDER BY c.id)) FROM chapters c")"
event_hash="$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")"
project_hash="$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(p)::text,',' ORDER BY p.id)) FROM projects p")"
rule_hash="$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY r.id)) FROM rules r")"

echo "▶ 应用 0014–0018，再验证 0019 重新预检并原子失败"
link_migrations 14 18
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/pre-0019.log" 2>&1
link_migrations 19 19
psql_test -c "UPDATE rules SET hook_design='{\"author_intents\":[\"invalid\"]}'::jsonb"
if (cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/blocked.log" 2>&1; then
  echo "✗ 损坏的 Rule 未阻断 0019" >&2
  exit 1
fi
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM nm_meta.schema_migrations")" "18" "失败后账本"
expect_equal "$(psql_test -tAX -c "SELECT to_regclass('public.legacy_review_unresolved') IS NULL")" "t" "失败后无标记表"
psql_test -c "UPDATE rules SET hook_design='{}'::jsonb"

echo "▶ 重试 0019 并核对原始事实、重复运行及回退保护"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/success.log" 2>&1
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM nm_meta.schema_migrations")" "19" "完整账本"
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM legacy_review_unresolved")" "1549" "仅活动旧章节被标记"
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM legacy_review_unresolved WHERE git_ref IS NULL")" "118" "空 Git ref 保留"
expect_equal "$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(c)::text,',' ORDER BY c.id)) FROM chapters c")" "$chapter_hash" "章节原样保留"
expect_equal "$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")" "$event_hash" "事件原样保留"
expect_equal "$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(p)::text,',' ORDER BY p.id)) FROM projects p")" "$project_hash" "项目原样保留"
expect_equal "$(psql_test -tAX -c "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY r.id)) FROM rules r")" "$rule_hash" "规则原样保留"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/repeat.log" 2>&1
if (cd "$TEST_ROOT" && bash scripts/db-rollback.sh) > "$TEST_ROOT/down.log" 2>&1; then
  echo "✗ 回退删除了历史审核标记" >&2
  exit 1
fi
down_output="$(<"$TEST_ROOT/down.log")"
if [[ "$down_output" != *'cannot remove preserved legacy review markers'* ]]; then
  echo "✗ 回退未按预期保护历史审核标记" >&2
  exit 1
fi
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM legacy_review_unresolved")" "1549" "拒绝回退后标记保留"
expect_equal "$(psql_test -tAX -c "SELECT count(*) FROM nm_meta.schema_migrations")" "19" "拒绝回退后账本保留"
echo "✓ 0019 旧库升级与回退保护验证通过"
