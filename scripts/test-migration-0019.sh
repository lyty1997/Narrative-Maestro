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
if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]]; then
  set -a
  source_private_env_file ./.env
  set +a
fi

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
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ "$TEST_DB_CREATED" == true ]]; then
    if ! drop_migration_test_database "$TEST_DB" >/dev/null; then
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

# 只写本夹具使用的三个配置项；核验依据由创建者独立传给迁移进程。
export NM_TEST_EXPECTED_DB="$TEST_DB" NM_TEST_EXPECTED_ADMIN="$POSTGRES_ADMIN" NM_TEST_EXPECTED_MARKER="$MIGRATION_TEST_MARKER"
fixture_url="$(node --experimental-strip-types --input-type=module <<'NODE'
import { parseTestDatabaseUrl } from "./scripts/lib/test-database-target.ts";
const url = parseTestDatabaseUrl(process.env.DATABASE_URL ?? "", "DATABASE_URL");
const db = process.env.NM_TEST_EXPECTED_DB;
const base = process.env.NM_MIGRATION_TEST_MANAGED === "1" ? db : (process.env.POSTGRES_DB ?? "narrative_maestro");
if (!db || decodeURIComponent(url.username) !== process.env.NM_TEST_EXPECTED_ADMIN ||
    decodeURIComponent(url.pathname.slice(1)) !== base) throw new Error("测试管理连接身份不符");
url.pathname = "/" + db;
process.stdout.write(url.href);
NODE
)"
(umask 077; printf 'POSTGRES_USER=%q\nPOSTGRES_DB=%q\nDATABASE_URL=%q\n' \
  "$POSTGRES_ADMIN" "$TEST_DB" "$fixture_url" > "$TEST_ROOT/.env")

echo "▶ 创建隔离旧版数据库并应用 0001–0013"
create_migration_test_database "$TEST_DB"
TEST_DB_CREATED=true
link_migrations 1 13
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/baseline.log" 2>&1

psql_db "$TEST_DB" <<'SQL'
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

chapter_hash="$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(c)::text,',' ORDER BY c.id)) FROM chapters c")"
event_hash="$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")"
project_hash="$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(p)::text,',' ORDER BY p.id)) FROM projects p")"
rule_hash="$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY r.id)) FROM rules r")"

if refusal="$(MIGRATION_TEST_MARKER=wrong-run psql_db "$TEST_DB" <<< "UPDATE rules SET detailed_outline='wrong-target'" 2>&1)"; then
  echo "✗ 夹具向异属库写入了规则" >&2
  exit 1
fi
grep -Fq "migration test database identity mismatch" <<< "$refusal"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY r.id)) FROM rules r")" "$rule_hash" "拒绝后规则原样保留"

echo "▶ 应用 0014–0018，再验证 0019 重新预检并原子失败"
link_migrations 14 18
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/pre-0019.log" 2>&1
link_migrations 19 19
psql_db "$TEST_DB" <<< "UPDATE rules SET hook_design='{\"author_intents\":[\"invalid\"]}'::jsonb"
if (cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/blocked.log" 2>&1; then
  echo "✗ 损坏的 Rule 未阻断 0019" >&2
  exit 1
fi
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "18" "失败后账本"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regclass('public.legacy_review_unresolved') IS NULL")" "t" "失败后无标记表"
psql_db "$TEST_DB" <<< "UPDATE rules SET hook_design='{}'::jsonb"

echo "▶ 重试 0019 并核对原始事实、重复运行及回退保护"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/success.log" 2>&1
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "19" "完整账本"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM legacy_review_unresolved")" "1549" "仅活动旧章节被标记"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM legacy_review_unresolved WHERE git_ref IS NULL")" "118" "空 Git ref 保留"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(c)::text,',' ORDER BY c.id)) FROM chapters c")" "$chapter_hash" "章节原样保留"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")" "$event_hash" "事件原样保留"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(p)::text,',' ORDER BY p.id)) FROM projects p")" "$project_hash" "项目原样保留"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(r)::text,',' ORDER BY r.id)) FROM rules r")" "$rule_hash" "规则原样保留"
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
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM legacy_review_unresolved")" "1549" "拒绝回退后标记保留"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "19" "拒绝回退后账本保留"
echo "▶ 从已有 0019 账本验证 0020 的审核预检"
link_migrations 20 20
target_id="$(psql_db "$TEST_DB" -tAX <<< "SELECT system_identifier::text || '/' || (SELECT oid FROM pg_database WHERE datname=current_database())::text FROM pg_control_system()")"
if (cd "$TEST_ROOT" && set -a && source_private_env_file ./.env &&
    NM_TEST_EXPECTED_MARKER=wrong-run node --experimental-transform-types scripts/migrate-review-basis.mjs 0020_review_request_streams "$target_id") > "$TEST_ROOT/target-0020.log" 2>&1; then
  echo "✗ Node 迁移事务接受了异属测试库" >&2
  exit 1
fi
grep -Fq "审核迁移测试库归属不符" "$TEST_ROOT/target-0020.log"
bad_chapter=00000000-0000-7000-8000-000000000120
psql_db "$TEST_DB" -v chapter="$bad_chapter" <<'SQL'
INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,payload)
SELECT gen_random_uuid(),tenant_id,project_id,'wrong-stream',1,'review.auto_requested',
       jsonb_build_object('chapter_id',id) FROM chapters WHERE id=:'chapter';
SQL
if psql_db "$TEST_DB" < packages/core/migrations/0020_review_request_streams.sql > "$TEST_ROOT/direct-0020.log" 2>&1; then
  echo "✗ 0020 SQL 允许绕过同事务预检" >&2
  exit 1
fi
grep -Fq "0020 requires the db:migrate preflight" "$TEST_ROOT/direct-0020.log"
if (cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/blocked-0020.log" 2>&1; then
  echo "✗ 0020 接受了旧版 0019 已标记、实际有损坏请求的章节" >&2
  exit 1
fi
grep -Fq "chapter=$bad_chapter" "$TEST_ROOT/blocked-0020.log"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "19" "0020 失败后账本"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regclass('public.event_store_review_stream_idx') IS NULL")" "t" "0020 失败后无新索引"
# 只归档夹具中的坏章节，保留不可变事件；剩余合法标记应能升级并幂等重跑。
psql_db "$TEST_DB" <<< "UPDATE chapters SET deleted_at=now() WHERE id='$bad_chapter'"
other_chapter=00000000-0000-7000-8000-000000000121
psql_db "$TEST_DB" <<< "UPDATE chapters SET revision=8 WHERE id='$other_chapter'"
if (cd "$TEST_ROOT" && bash scripts/db-migrate.sh) > "$TEST_ROOT/stale-0020.log" 2>&1; then
  echo "✗ 0020 接受了与章节版本不匹配的历史标记" >&2
  exit 1
fi
grep -Fq "chapter=$other_chapter" "$TEST_ROOT/stale-0020.log"
psql_db "$TEST_DB" <<< "UPDATE chapters SET revision=7 WHERE id='$other_chapter'"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh && bash scripts/db-migrate.sh)
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "20" "0020 成功重试"

echo "▶ 从已有 0020 账本验证 0021 事件保真、回退与重新升级"
psql_db "$TEST_DB" <<'SQL'
INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,payload)
VALUES ('00000000-0000-7000-8000-000000000abc','00000000-0000-7000-8000-000000000010',
        '00000000-0000-7000-8000-000000000100','CHAPTER:00000000-0000-7000-8000-000000000121',
        1,'chapter.generated','{}'::jsonb);
SQL
event_hash_0020="$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")"
link_migrations 21 21
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh && bash scripts/db-migrate.sh)
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "21" "0021 升级账本"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT chapter_stream_key FROM event_store WHERE event_id='00000000-0000-7000-8000-000000000abc'")" \
  "chapter:00000000-0000-7000-8000-000000000121" "0021 归一化历史流"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg((to_jsonb(e)-'chapter_stream_key')::text,',' ORDER BY e.event_id)) FROM event_store e")" \
  "$event_hash_0020" "0021 保留原始事件"
{ cat packages/core/migrations/0021_chapter_stream_history.down.sql
  printf "DELETE FROM nm_meta.schema_migrations WHERE version='0021_chapter_stream_history';\n"
} | psql_db "$TEST_DB"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regclass('public.event_store_tenant_stream_ci_idx') IS NULL")" "t" "0021 回退索引"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg(to_jsonb(e)::text,',' ORDER BY e.event_id)) FROM event_store e")" \
  "$event_hash_0020" "0021 回退保留原始事件"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations")" "21" "0021 重新升级账本"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT md5(string_agg((to_jsonb(e)-'chapter_stream_key')::text,',' ORDER BY e.event_id)) FROM event_store e")" \
  "$event_hash_0020" "0021 重新升级保留原始事件"
echo "▶ #507 经正式预检升级到 0030，再验证九章审批数据与 0031 往返"
link_migrations 22 30
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
psql_db "$TEST_DB" < tests/db-integration/fixtures/0031-before.sql
link_migrations 31 31
decision_down=packages/core/migrations/0031_chapter_decisions.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  psql_db "$TEST_DB" < tests/db-integration/fixtures/0031-after.sql
  if [[ "$pass" == 1 ]]; then
    { cat "$decision_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0031_chapter_decisions';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$decision_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
  SELECT gen_random_uuid(),c.tenant_id,c.project_id,c.id,t.owner_user_id,c.current_version_id,c.git_ref,'direct'
    FROM chapters c JOIN tenants t ON t.id=c.tenant_id WHERE chapter_number=2 AND t.name='迁移样书';
SQL
if output="$(psql_db "$TEST_DB" < "$decision_down" 2>&1)"; then
  echo "✗ 0031 回退丢失自主决定" >&2
  exit 1
fi
grep -Fq 'cannot remove chapter decisions' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM chapter_decisions WHERE mode='direct'")" "1" "保护自主决定"
echo "▶ #432 旧稿及关联保真，新留稿阻止有损回退"
psql_db "$TEST_DB" <<'SQL'
UPDATE chapters SET draft_content_temp=E'甲🔑  \r\n',draft_session_id=gen_random_uuid(),draft_updated_at=now()
 WHERE chapter_number=1 AND tenant_id=(SELECT id FROM tenants WHERE name='迁移样书');
INSERT INTO material_versions(id,tenant_id,user_id,project_id,rule_id,chapter_id,revision,chapter_revision,catalog_revision,operation,original,trace_id)
 SELECT gen_random_uuid(),c.tenant_id,t.owner_user_id,c.project_id,r.id,c.id,r.revision,c.revision,1,'link','{"old":true}',gen_random_uuid()
 FROM chapters c JOIN tenants t ON t.id=c.tenant_id JOIN rules r ON r.project_id=c.project_id AND r.chapter_number=c.chapter_number
 WHERE c.chapter_number=1 AND t.name='迁移样书';
SQL
link_migrations 32 32
material_down=packages/core/migrations/0032_material_history.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "select count(*) from material_history where operation='link' and snapshot_id is null")" "1" "既有确认"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "select count(*) from chapters where draft_content_temp=E'甲🔑  \r\n' and draft_sources is null")" "1" "旧稿文本及缺证"
  if [[ "$pass" == 1 ]]; then
    { cat "$material_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0032_material_history';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$material_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
WITH snap AS (
  INSERT INTO material_snapshots(id,tenant_id,user_id,project_id,kind,material_id,revision,chapter_revision,catalog_revision,original,source_ranges)
   SELECT gen_random_uuid(),c.tenant_id,t.owner_user_id,c.project_id,'manuscript',c.id,c.draft_revision,c.revision,1,
    jsonb_build_object('kind','manuscript','id',c.id,'projectId',c.project_id,'revision',c.draft_revision,'chapterRevision',c.revision,
     'content',c.draft_content_temp,'gitRef',c.git_ref,'versionId',c.current_version_id),
    jsonb_build_array(jsonb_build_object('start',0,'end',char_length(c.draft_content_temp),'source','unknown'))
   FROM chapters c JOIN tenants t ON t.id=c.tenant_id WHERE chapter_number=1 AND t.name='迁移样书'
  RETURNING *
)
INSERT INTO material_points(id,tenant_id,user_id,project_id,snapshot_id,operation,trace_id)
 SELECT gen_random_uuid(),tenant_id,user_id,project_id,id,'manual',gen_random_uuid() FROM snap;
SQL
if output="$(psql_db "$TEST_DB" < "$material_down" 2>&1)"; then
  echo "✗ 0032 回退丢失留稿" >&2
  exit 1
fi
grep -Fq 'cannot remove material history' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM material_history WHERE operation='manual'")" "1" "保护主动留稿"
link_migrations 33 33
stages_down=packages/core/migrations/0033_material_stages.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM material_history")" "2" "保留确认与主动留稿"
  if [[ "$pass" == 1 ]]; then
    { cat "$stages_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0033_material_stages';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$stages_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
INSERT INTO material_stages(id,tenant_id,user_id,project_id,kind,material_id,snapshot_id,operation,edit_day,created_at)
  SELECT gen_random_uuid(),tenant_id,user_id,project_id,kind,material_id,id,'day_end',current_date,now()
  FROM material_snapshots;
SQL
if output="$(psql_db "$TEST_DB" < "$stages_down" 2>&1)"; then
  echo "✗ 0033 回退丢失阶段稿" >&2
  exit 1
fi
grep -Fq 'cannot remove material stages' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM material_history WHERE operation='day_end'")" "1" "保护阶段稿"
link_migrations 34 34
retention_down=packages/core/migrations/0034_material_retention.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM material_history")" "3" "保留原件和独立用途"
  if [[ "$pass" == 1 ]]; then
    { cat "$retention_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0034_material_retention';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$retention_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
INSERT INTO material_references(tenant_id,user_id,project_id,kind,material_id,snapshot_id,purpose,reference_id)
 SELECT tenant_id,user_id,project_id,kind,material_id,id,'review',gen_random_uuid() FROM material_snapshots;
SQL
if output="$(psql_db "$TEST_DB" < "$retention_down" 2>&1)"; then
  echo "✗ 0034 回退丢失引用" >&2
  exit 1
fi
grep -Fq 'cannot remove material references' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM material_references")" "1" "保护原件引用"
link_migrations 35 35
writing_down=packages/core/migrations/0035_director_writings.down.sql
psql_db "$TEST_DB" <<'SQL'
INSERT INTO conversations(id,tenant_id,project_id)
 SELECT gen_random_uuid(),tenant_id,id FROM projects WHERE id='00000000-0000-7000-8000-000000000100';
INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id)
 SELECT gen_random_uuid(),tenant_id,project_id,id,1,'user','旧提问',gen_random_uuid()
 FROM conversations WHERE project_id='00000000-0000-7000-8000-000000000100';
SQL
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM conversation_messages WHERE content='旧提问' AND workspace_context IS NULL AND proposal IS NULL")" "1" "保留旧提问，不补委托"
  if [[ "$pass" == 1 ]]; then
    { cat "$writing_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0035_director_writings';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$writing_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,workspace_context)
 SELECT gen_random_uuid(),tenant_id,project_id,id,2,'user','本次提问',gen_random_uuid(),
   '{"v":1,"workspace":{"kind":"chapter","chapterId":"00000000-0000-7000-8000-000000000120","action":"discuss"},"stage":"OUTLINE"}'
 FROM conversations WHERE project_id='00000000-0000-7000-8000-000000000100';
SQL
if output="$(psql_db "$TEST_DB" < "$writing_down" 2>&1)"; then
  echo "✗ 0035 回退丢失工作区" >&2
  exit 1
fi
grep -Fq 'cannot remove director workspace' <<< "$output"
link_migrations 36 36
attempt_down=packages/core/migrations/0036_writing_attempts.down.sql
psql_db "$TEST_DB" <<'SQL'
DO $turn$
DECLARE
  c conversations%ROWTYPE; u uuid:=gen_random_uuid(); r uuid:=gen_random_uuid(); w uuid:=gen_random_uuid();
  d uuid:=gen_random_uuid(); basis jsonb:='{"v":1,"workspace":{"kind":"chapter","chapterId":"00000000-0000-7000-8000-000000000121","action":"draft"},"stage":"OUTLINE","action":"draft"}';
BEGIN
  SELECT * INTO STRICT c FROM conversations WHERE project_id='00000000-0000-7000-8000-000000000100';
  INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,workspace_context)
   VALUES (u,c.tenant_id,c.project_id,c.id,3,'user','写本章',d,basis);
  INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,reply_to_message_id,proposal)
   VALUES (r,c.tenant_id,c.project_id,c.id,4,'director','稍后比较',d,u,jsonb_build_object('v',1,'kind','writing','writingId',w));
  INSERT INTO director_writings(id,tenant_id,user_id,project_id,chapter_id,conversation_id,reply_id,writer_task_id,trace_id,action,plan,basis)
    VALUES(w,c.tenant_id,'00000000-0000-7000-8000-000000000001',c.project_id,'00000000-0000-7000-8000-000000000121',
      c.id,r,gen_random_uuid(),gen_random_uuid(),'draft','{}',basis);
END
$turn$;
SQL
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM director_writings WHERE status='queued' AND generation=0")" "1" "保留旧委托"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM pending_writing_jobs")" "1" "可调度的旧委托"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM writing_attempts")" "0" "升级不推定外呼"
  if [[ "$pass" == 1 ]]; then
    { cat "$attempt_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0036_writing_attempts';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$attempt_down"
  fi
done
psql_db "$TEST_DB" <<'SQL'
UPDATE director_writings SET generation=1,status='running',lease_expires_at=clock_timestamp()+interval '30 seconds';
INSERT INTO writing_attempts(call_id,tenant_id,user_id,project_id,writer_task_id,generation,attempt_no,provider,model,period_month,max_input_tokens,max_output_tokens)
 SELECT gen_random_uuid(),tenant_id,user_id,project_id,writer_task_id,generation,1,'mock','demo','2026-12-01',10,20 FROM director_writings;
SQL
if output="$(psql_db "$TEST_DB" < "$attempt_down" 2>&1)"; then
  echo "✗ 0036 回退丢失外呼依据" >&2
  exit 1
fi
grep -Fq 'cannot remove writing executions' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM writing_attempts")" "1" "保护外呼依据"
link_migrations 37 37
adoption_down=packages/core/migrations/0037_draft_adoptions.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM draft_adoptions")" "0" "升级不推定采纳"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM writing_attempts")" "1" "保留旧委托尝试"
  if [[ "$pass" == 1 ]]; then
    { cat "$adoption_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0037_draft_adoptions';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$adoption_down"
  fi
done
# 管理员构造持久引用仅验证非空回退保护。作者资格及工作稿写入在实际 API 下另验。
psql_db "$TEST_DB" <<'SQL'
WITH snap AS (
  INSERT INTO material_snapshots(id,tenant_id,user_id,project_id,kind,material_id,revision,chapter_revision,catalog_revision,original,source_ranges)
    SELECT gen_random_uuid(),w.tenant_id,w.user_id,w.project_id,'manuscript',c.id,c.draft_revision,c.revision,1,
     jsonb_build_object('kind','manuscript','id',c.id,'projectId',c.project_id,'revision',c.draft_revision,
       'chapterRevision',c.revision,'content',null,'gitRef',c.git_ref,'versionId',c.current_version_id),'[]'
    FROM director_writings w JOIN chapters c ON c.id=w.chapter_id RETURNING *
), point AS (
  INSERT INTO material_points(id,tenant_id,user_id,project_id,snapshot_id,operation,trace_id)
    SELECT gen_random_uuid(),tenant_id,user_id,project_id,id,'before_replace',gen_random_uuid() FROM snap RETURNING *
)
INSERT INTO draft_adoptions(id,tenant_id,user_id,project_id,chapter_id,writing_id,before_version_id,
  chapter_revision,draft_revision,result_revision)
  SELECT gen_random_uuid(),w.tenant_id,w.user_id,w.project_id,w.chapter_id,w.id,p.id,
    s.chapter_revision,s.revision,s.revision+1
  FROM point p JOIN snap s ON s.id=p.snapshot_id JOIN director_writings w ON w.chapter_id=s.chapter_id;
SQL
if output="$(psql_db "$TEST_DB" < "$adoption_down" 2>&1)"; then
  echo "✗ 0037 回退丢失采纳记录" >&2
  exit 1
fi
grep -Fq 'cannot remove draft adoptions' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM draft_adoptions")" "1" "保护采纳记录与原稿"
link_migrations 38 38
external_down=packages/core/migrations/0038_external_adoptions.down.sql
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM draft_adoptions WHERE writing_id IS NOT NULL AND cli_contribution_id IS NULL")" "1" "旧采纳不变"
  if [[ "$pass" == 1 ]]; then
    { cat "$external_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0038_external_adoptions';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$external_down"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regprocedure('public.lock_draft_adoption_owner()') IS NULL")" "t" "回退时移除采纳专用的资格核对"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(writing_id) FROM draft_adoptions")" "1" "仅有站内采纳可无损回退"
  fi
done
# 用管理员将隔离样本的建议切换成外部交付，检查降级不会清除引用或原稿。
psql_db "$TEST_DB" <<'SQL'
WITH permission AS (
  INSERT INTO cli_grants(id,tenant_id,user_id,project_id,chapter_id,pair_code,session_digest,basis_id,
    question,materials,target,allowed,created_at,expires_at)
    SELECT gen_random_uuid(),tenant_id,user_id,project_id,chapter_id,repeat('A',43),repeat('a',64),gen_random_uuid(),
      '另拟结局','[]','{}',ARRAY['draft'],now(),now()+interval '10 minutes' FROM draft_adoptions RETURNING *
), received AS (
  INSERT INTO cli_contributions(id,tenant_id,user_id,project_id,grant_id,basis_id,operation_id,kind,body,source)
    SELECT gen_random_uuid(),tenant_id,user_id,project_id,id,basis_id,'018f0000-0000-7000-8000-000000000abc',
      'draft','门开了。','external_cli' FROM permission RETURNING id
)
UPDATE draft_adoptions SET writing_id=NULL,cli_contribution_id=received.id FROM received;
SQL
if output="$(psql_db "$TEST_DB" < "$external_down" 2>&1)"; then
  echo "✗ 0038 回退丢失外部采纳" >&2
  exit 1
fi
grep -Fq 'cannot remove external adoptions' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM draft_adoptions a JOIN cli_contributions c ON c.id=a.cli_contribution_id JOIN material_points p ON p.id=a.before_version_id")" "1" "保护外部建议和原稿"
echo "▶ #522 两类旧署名往返保真，新署名拒绝有损回退"
psql_db "$TEST_DB" <<'SQL'
DO $fixture$
DECLARE
  g cli_grants%ROWTYPE; c uuid; u uuid; r uuid; task uuid; n integer:=4;
  original text;
BEGIN
  SELECT * INTO STRICT g FROM cli_grants WHERE pair_code=repeat('A',43);
  SELECT id INTO STRICT c FROM conversations WHERE project_id=g.project_id;
  UPDATE cli_grants SET director_chat=true WHERE id=g.id;
  FOREACH original IN ARRAY ARRAY['codex','codex_subagent'] LOOP
    u:=gen_random_uuid(); r:=gen_random_uuid(); task:=gen_random_uuid();
    INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,reply_to_message_id)
      VALUES(u,g.tenant_id,g.project_id,c,n+1,'user','问题',task,NULL),
            (r,g.tenant_id,g.project_id,c,n+2,'director','回答',task,u);
    INSERT INTO cli_director_turns(id,tenant_id,user_id,project_id,grant_id,basis_id,conversation_id,
      expected_revision,client_message_id,question,operation_id)
      VALUES(task,g.tenant_id,g.user_id,g.project_id,g.id,g.basis_id,c,n,u,'问题',
             ('018f0000-0000-7000-8000-000000000a'||n::text||'0')::uuid);
    UPDATE cli_director_turns SET reply_operation_id=('018f0000-0000-7000-8000-000000000a'||n::text||'1')::uuid,
      executor=original,user_message_id=u,assistant_message_id=r,answered_at=clock_timestamp() WHERE id=task;
    n:=n+2;
  END LOOP;
END
$fixture$;
SQL
link_migrations 39 39
director_down=packages/core/migrations/0039_cli_director_executors.down.sql
old_replies="SELECT sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY expected_revision)::text,'UTF8')) FROM cli_director_turns t"
prior_replies="$(psql_db "$TEST_DB" -tAX <<< "$old_replies")"
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_replies")" "$prior_replies" "0039 旧回答原样保留"
  if [[ "$pass" == 1 ]]; then
    { cat "$director_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0039_cli_director_executors';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$director_down"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_replies")" "$prior_replies" "0039 两种旧署名均可回退"
  fi
done
if output="$(psql_db "$TEST_DB" <<< "UPDATE cli_director_turns SET executor='unknown'" 2>&1)"; then
  echo "✗ 0039 接受未知执行方" >&2
  exit 1
fi
grep -Fq 'cli_director_executor_v2' <<< "$output"
if output="$(psql_db "$TEST_DB" <<< "UPDATE cli_director_turns SET executor=NULL" 2>&1)"; then
  echo "✗ 0039 允许已交回的回答缺少署名" >&2
  exit 1
fi
grep -Fq 'cli_director_turns_check' <<< "$output"
psql_db "$TEST_DB" <<< "UPDATE cli_director_turns SET executor='antigravity' WHERE expected_revision=6"
if output="$(psql_db "$TEST_DB" < "$director_down" 2>&1)"; then
  echo "✗ 0039 回退丢失新署名" >&2
  exit 1
fi
grep -Fq 'cannot remove persisted Director executors' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT string_agg(executor,',' ORDER BY expected_revision) FROM cli_director_turns")" "codex,antigravity" "0039 拒绝回退后保留全部署名"
echo "▶ #523 旧稿无署名且原采纳引用保留，已署名原件不允许有损降级"
link_migrations 40 40
contribution_down=packages/core/migrations/0040_cli_contribution_executors.down.sql
old_contributions="SELECT sha256(convert_to(jsonb_agg(to_jsonb(c)-'executor' ORDER BY c.id)::text,'UTF8'))
                   FROM cli_contributions c JOIN draft_adoptions a ON a.cli_contribution_id=c.id"
prior_contributions="$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")"
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_contributions WHERE executor IS NULL")" "1" "0040 旧稿保持未声明"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0040 升级保留原件"
  if [[ "$pass" == 1 ]]; then
    { cat "$contribution_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0040_cli_contribution_executors';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$contribution_down"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0040 回退保留旧稿"
  fi
done
if output="$(psql_db "$TEST_DB" <<< "UPDATE cli_contributions SET executor='unknown'" 2>&1)"; then
  echo "✗ 0040 接受未知署名" >&2
  exit 1
fi
grep -Fq 'cli_contribution_executor' <<< "$output"
psql_db "$TEST_DB" <<< "UPDATE cli_contributions SET executor='external_agent'"
# 只有迁移管理员能看全表。模拟误用受行权限限制的表所有者，不能把不可见的旧稿当作未署名。
if output="$({
  printf 'ALTER TABLE public.cli_contributions OWNER TO :"fixture_owner";\nSET LOCAL ROLE :"fixture_owner";\n'
  cat "$contribution_down"
  echo "ROLLBACK;"
} | psql_db "$TEST_DB" -v fixture_owner="$TEST_APP_ROLE" 2>&1)"; then
  echo "✗ 0040 受行权限限制时仍能删除署名列" >&2
  exit 1
fi
grep -Fq 'query would be affected by row-level security policy for table "cli_contributions"' <<< "$output"
if output="$(psql_db "$TEST_DB" < "$contribution_down" 2>&1)"; then
  echo "✗ 0040 丢失已声明的通用助手署名" >&2
  exit 1
fi
grep -Fq 'cannot remove persisted contribution executors' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT executor FROM cli_contributions")" "external_agent" "0040 保留通用助手声明"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0040 拒绝降级后原稿与采纳不变"
echo "▶ #528 单书和书目保留原截止与撤回，不能缩短正在使用的权限"
psql_db "$TEST_DB" <<'SQL'
INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,created_at,expires_at,revoked_at)
  SELECT gen_random_uuid(),tenant_id,user_id,repeat('B',42)||'A',session_digest,ARRAY[project_id],
    created_at,expires_at,now() FROM cli_grants;
SQL
old_grants="SELECT sha256(convert_to(jsonb_agg(payload ORDER BY payload::text)::text,'UTF8'))
  FROM (SELECT to_jsonb(g)-'last_author_activity_at' AS payload FROM cli_grants g
        UNION ALL SELECT to_jsonb(c)-'last_author_activity_at' FROM cli_catalog_grants c) x"
prior_grants="$(psql_db "$TEST_DB" -tAX <<< "$old_grants")"
link_migrations 41 41
activity_down="$TEST_ROOT/packages/core/migrations/0041_cli_author_activity.down.sql"
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_grants")" "$prior_grants" "0041 升级不改旧授权和撤回"
  for grants in cli_grants cli_catalog_grants; do
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM $grants WHERE last_author_activity_at=created_at")" "1" "0041 按原创建时间回填"
  done
  if [[ "$pass" == 1 ]]; then
    { cat "$activity_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0041_cli_author_activity';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$activity_down"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_grants")" "$prior_grants" "0041 未延期即可无损回退"
  fi
done
for grants in cli_grants cli_catalog_grants; do
  psql_db "$TEST_DB" <<< "UPDATE $grants SET created_at=now()-interval '50 minutes',
    last_author_activity_at=now(),expires_at=now()+interval '60 minutes',revoked_at=NULL"
  if output="$(psql_db "$TEST_DB" < "$activity_down" 2>&1)"; then
    echo "✗ 0041 缩短了仍有效的 $grants 授权" >&2
    exit 1
  fi
  grep -Fq 'cannot shorten active CLI grants' <<< "$output"
  psql_db "$TEST_DB" <<< "UPDATE $grants SET revoked_at=now()"
done
psql_db "$TEST_DB" <<< "UPDATE cli_grants SET created_at=now()-interval '3 hours',
  last_author_activity_at=now()-interval '1 hour',expires_at=now(),revoked_at=NULL"
psql_db "$TEST_DB" < "$activity_down"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_grants WHERE expires_at>clock_timestamp()")" "0" "0041 过期权限不复活"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_catalog_grants WHERE revoked_at IS NULL")" "0" "0041 已撤回权限不复活"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0041 保留已交回建议和采纳"
psql_db "$TEST_DB" <<< "DELETE FROM nm_meta.schema_migrations WHERE version='0041_cli_author_activity'"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
echo "▶ #541 旧授权不补签，无新登记时可回退，已有记录禁止丢弃"
prior_grants="$(psql_db "$TEST_DB" -tAX <<< "$old_grants")"
link_migrations 42 42
pair_down="$TEST_ROOT/packages/core/migrations/0042_cli_pair_sessions.down.sql"
for pass in 1 2; do
  (cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_grants WHERE pair_session_id IS NULL")" "1" "0042 旧单书不补绑定"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_catalog_grants WHERE pair_session_id IS NULL")" "1" "0042 旧书目不补绑定"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_codes WHERE session_id IS NULL AND consumed_at IS NOT NULL")" "2" "0042 旧码保持已消费"
  expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0042 旧交回原件和采纳不变"
  if [[ "$pass" == 1 ]]; then
    { cat "$pair_down"
      printf "DELETE FROM nm_meta.schema_migrations WHERE version='0042_cli_pair_sessions';\n"
    } | psql_db "$TEST_DB"
    psql_db "$TEST_DB" < "$pair_down"
    expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_grants")" "$prior_grants" "0042 回退保留旧身份、范围与时限"
  fi
done
psql_db "$TEST_DB" <<'SQL'
SELECT public.cli_begin_pair('00000000-0000-7000-8000-000000000001',NULL,gen_random_uuid(),
  'codex','foreground',repeat('Q',42)||'A',repeat('Z',42)||'A');
SQL
if output="$(psql_db "$TEST_DB" < "$pair_down" 2>&1)"; then
  echo "✗ 0042 丢弃了已有申请" >&2
  exit 1
fi
grep -Fq 'cannot discard CLI devices or pair sessions' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_sessions")" "1" "0042 申请仍在"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_codes")" "3" "0042 保留两份旧码和一份新码"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_codes c JOIN cli_pair_sessions p ON (p.id,p.pair_code)=(c.session_id,c.pair_code) WHERE c.consumed_at IS NULL")" "1" "0042 新申请仅预留"
echo "▶ #542 旧库多份有效授权不得代选，明示撤回后保留过期、结束与禁用历史"
link_migrations 43 43
handoff_down="$TEST_ROOT/packages/core/migrations/0043_cli_single_grant.down.sql"
psql_db "$TEST_DB" <<'SQL'
INSERT INTO sessions(session_token,user_id,expires)
  SELECT 'temporary-test-login',user_id,now()+interval '2 hours' FROM cli_grants;
INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,
  question,materials,allowed,created_at,expires_at)
  SELECT gen_random_uuid(),g.tenant_id,g.user_id,g.project_id,repeat(mark,42)||'A',
    encode(sha256(convert_to(CASE WHEN mark='S' THEN 'ended' ELSE 'temporary-test-login' END,'UTF8')),'hex'),
    gen_random_uuid(),'migration-private-question','[]','{}',now(),now()+interval '30 minutes'
  FROM cli_grants g CROSS JOIN (VALUES ('J'),('K'),('S')) labels(mark);
-- 旧申请已消费，后来设备被移除。不能把仍在原时限内的记录当成第三份有效授权。
DO $retired$
DECLARE device uuid:=gen_random_uuid(); ref uuid:='00000000-0000-7000-8000-000000000002';
BEGIN
  INSERT INTO cli_devices(id,display_name,ssh_key_fingerprint) VALUES(device,'书房','migration-test');
  PERFORM public.cli_begin_pair(ref,device,gen_random_uuid(),'codex','independent',
      repeat('W',42)||'A',repeat('F',42)||'A');
  INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_session_id,pair_code,session_digest,basis_id,
    question,materials,allowed,created_at,expires_at)
    SELECT gen_random_uuid(),tenant_id,user_id,project_id,ref,repeat('W',42)||'A',session_digest,gen_random_uuid(),
      'migration-private-question','[]','{}',now(),now()+interval '30 minutes' FROM cli_grants WHERE pair_code=repeat('J',42)||'A';
  UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=device;
END
$retired$;
SQL
before_handoff="$(psql_db "$TEST_DB" -tAX <<< "$old_grants")"
if output="$(cd "$TEST_ROOT" && bash scripts/db-migrate.sh 2>&1)"; then
  echo "✗ 0043 不应在多份有效授权间代选" >&2
  exit 1
fi
grep -Fq 'CLI handoff blocked: 1 books have multiple active grants' <<< "$output"
if grep -Eq 'migration-private-question|temporary-test-login|00000000-0000-7000|JJJJJJJJ' <<< "$output"; then
  echo "✗ 0043 迁移诊断不应携带原件或身份" >&2
  exit 1
fi
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_grants")" "$before_handoff" "0043 失败后授权不变"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM nm_meta.schema_migrations WHERE version='0043_cli_single_grant'")" "0" "0043 失败不登记"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM pg_attribute WHERE attrelid='cli_grants'::regclass AND attname='retired_at' AND NOT attisdropped")" "0" "0043 失败不留归档列"
psql_db "$TEST_DB" <<< "UPDATE cli_grants SET revoked_at=clock_timestamp() WHERE pair_code=repeat('J',42)||'A'"
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT string_agg(left(pair_code,1),',' ORDER BY pair_code) FROM cli_grants WHERE retired_at IS NOT NULL AND revoked_at IS NULL")" "A,S,W" "0043 只归档过期、登录结束和已禁用授权"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT left(pair_code,1) FROM cli_grants WHERE retired_at IS NULL AND revoked_at IS NULL")" "K" "0043 保留本人留下的有效授权"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_codes")" "7" "0043 保留新旧配对记录"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0043 不改已交建议和采纳"
if output="$(psql_db "$TEST_DB" < "$handoff_down" 2>&1)"; then
  echo "✗ 0043 不能通过回退使归档行再次有效" >&2
  exit 1
fi
grep -Fq 'cannot restore retired CLI grants' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_grants WHERE retired_at IS NOT NULL")" "3" "0043 回退失败保留归档"
echo "▶ #521 旧设备启用状态和公钥核对权限"
link_migrations 44 44
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_connected_device('migration-test',NULL) IS NULL")" "t" "0044 禁用设备不恢复"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_sessions")" "2" "0044 保留新旧委托"
privileges="$(psql_db "$TEST_DB" -tAX -v app="$TEST_APP_ROLE" -v sys="$TEST_SYSTEM_ROLE" <<'SQL'
SELECT has_function_privilege(:'app','cli_connected_device(text,uuid)','EXECUTE'),
       has_function_privilege(:'sys','cli_connected_device(text,uuid)','EXECUTE'),
       has_table_privilege(:'sys','cli_devices','SELECT');
SQL
)"
expect_equal "$privileges" "f|t|f" "0044 仅授予系统角色受限核对"
echo "▶ #531 核对与激活不得自动分享作品"
link_migrations 45 45
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
privileges="$(psql_db "$TEST_DB" -tAX -v app="$TEST_APP_ROLE" -v sys="$TEST_SYSTEM_ROLE" <<'SQL'
SELECT has_function_privilege(:'app','cli_device_state(uuid,text,text,text)','EXECUTE'),
       has_function_privilege(:'sys','cli_device_state(uuid,text,text,text)','EXECUTE'),
       has_function_privilege(:'app','cli_activate_device(uuid,text,text,text)','EXECUTE'),
       has_function_privilege(:'sys','cli_activate_device(uuid,text,text,text)','EXECUTE'),
       has_table_privilege(:'sys','cli_devices','INSERT');
SQL
)"
expect_equal "$privileges" "f|t|f|t|f" "0045 只有系统服务能使用固定入口"
device_args="'00000000-0000-7000-8000-000000000531','SHA256:'||repeat('A',43),'临时设备',NULL"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_device_state($device_args)")" "pending" "0045 只读核对"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_activate_device($device_args)")" "t" "0045 本人同意后激活"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_device_state($device_args)")" "connected" "0045 状态更新"
echo "▶ #533 退出只收回原委托，身份发现和作者写入分属两个角色"
psql_db "$TEST_DB" <<< "UPDATE cli_pair_sessions SET ended_at=clock_timestamp() WHERE bound_at IS NOT NULL"
link_migrations 46 46
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
privileges="$(psql_db "$TEST_DB" -tAX -v app="$TEST_APP_ROLE" -v sys="$TEST_SYSTEM_ROLE" <<'SQL'
SELECT has_function_privilege(:'app','cli_end_principal(uuid,uuid,text,text,uuid)','EXECUTE'),
       has_function_privilege(:'sys','cli_end_principal(uuid,uuid,text,text,uuid)','EXECUTE'),
       has_function_privilege(:'app','cli_end_pair(uuid,uuid,text,text,uuid,uuid)','EXECUTE'),
       has_function_privilege(:'sys','cli_end_pair(uuid,uuid,text,text,uuid,uuid)','EXECUTE'),
       has_table_privilege(:'app','cli_pair_sessions','UPDATE');
SQL
)"
expect_equal "$privileges" "f|t|t|f|f" "0046 身份和结束操作权限"
echo "▶ #532 设备移除由写作机独立执行，回退不能重新启用"
link_migrations 47 47
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
privileges="$(psql_db "$TEST_DB" -tAX -v app="$TEST_APP_ROLE" -v sys="$TEST_SYSTEM_ROLE" <<'SQL'
SELECT has_function_privilege(:'app','cli_disable_device(uuid,text,boolean)','EXECUTE'),
       has_function_privilege(:'sys','cli_disable_device(uuid,text,boolean)','EXECUTE'),
       has_function_privilege(:'app','cli_clear_device(uuid,text)','EXECUTE'),
       has_function_privilege(:'sys','cli_clear_device(uuid,text)','EXECUTE'),
       has_function_privilege(:'app','cli_disabled_device(uuid,text,boolean)','EXECUTE'),
       has_table_privilege(:'sys','cli_devices','UPDATE');
SQL
)"
expect_equal "$privileges" "f|t|f|t|f|f" "0047 设备移除的读写权限"
disabled_args="'00000000-0000-7000-8000-000000000532','SHA256:'||repeat('B',42)||'A'"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_disable_device($disabled_args,false)")" "f" "0047 不补造未知旧预设"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_disable_device($disabled_args,true)")" "t" "0047 允许移除预登记"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_clear_device($disabled_args)")" "t" "0047 清理"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_disabled_device($disabled_args,true)")" "t" "0047 核对禁用"
echo "▶ #543 续期组件的受限权限与有历史时的回退保护"
link_migrations 48 48
(cd "$TEST_ROOT" && bash scripts/db-migrate.sh)
renew_down="$TEST_ROOT/packages/core/migrations/0048_cli_renewal.down.sql"
privileges="$(psql_db "$TEST_DB" -tAX -v app="$TEST_APP_ROLE" -v sys="$TEST_SYSTEM_ROLE" <<'SQL'
SELECT has_table_privilege(:'app','cli_renewal_challenges','SELECT,INSERT,UPDATE,DELETE'),
       has_table_privilege(:'sys','cli_renewal_challenges','SELECT,INSERT,UPDATE,DELETE'),
       has_function_privilege(:'app','cli_renewal_target(uuid,uuid,text,text,boolean)','EXECUTE'),
       has_function_privilege(:'app','cli_renewal_status(uuid,uuid,text,text)','EXECUTE'),
       has_function_privilege(:'app','cli_renewal_challenge(uuid,uuid,text,text,uuid,uuid,uuid,bytea)','EXECUTE'),
       has_function_privilege(:'app','cli_consume_renewal(uuid,uuid,text,text,uuid,uuid,uuid,bytea)','EXECUTE'),
       has_function_privilege(:'sys','cli_consume_renewal(uuid,uuid,text,text,uuid,uuid,uuid,bytea)','EXECUTE'),
       has_column_privilege(:'app','cli_grants','expires_at','UPDATE'),
       has_column_privilege(:'app','cli_catalog_grants','expires_at','UPDATE');
SQL
)"
expect_equal "$privileges" "f|f|f|t|t|t|f|f|f" "0048 挑战数据、确认入口和普通角色"
psql_db "$TEST_DB" <<'SQL'
INSERT INTO cli_renewal_challenges(session_id,operation_id,grant_id,scope,expected_expires_at,challenge,created_at,expires_at)
  SELECT pair_session_id,'00000000-0000-7000-8000-000000000543',id,'project',expires_at,
    decode(repeat('00',32),'hex'),created_at,created_at+interval '1 minute'
  FROM cli_grants WHERE pair_session_id IS NOT NULL;
SQL
if output="$(psql_db "$TEST_DB" < "$renew_down" 2>&1)"; then
  echo "✗ 挑战历史存在时不得丢弃操作号" >&2
  exit 1
fi
grep -Fq 'cannot discard renewal history' <<< "$output"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_renewal_challenges")" "1" "0048 回退失败保留防重记录"
psql_db "$TEST_DB" <<< "DELETE FROM cli_renewal_challenges WHERE operation_id='00000000-0000-7000-8000-000000000543'"
psql_db "$TEST_DB" < "$renew_down"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regclass('cli_renewal_challenges') IS NULL AND to_regprocedure('cli_renewal_status(uuid,uuid,text,text)') IS NULL")" "t" "0048 关闭续期入口"
psql_db "$TEST_DB" < "$TEST_ROOT/packages/core/migrations/0047_cli_remove_device.down.sql"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regprocedure('cli_disable_device(uuid,text,boolean)') IS NULL AND to_regprocedure('cli_disabled_device(uuid,text,boolean)') IS NULL AND to_regprocedure('cli_clear_device(uuid,text)') IS NULL")" "t" "0047 回退关闭管理函数"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT cli_activate_device($disabled_args,'新名称',NULL)")" "f" "0047 回退不恢复原设备"
psql_db "$TEST_DB" < "$TEST_ROOT/packages/core/migrations/0046_cli_logout.down.sql"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regprocedure('cli_end_principal(uuid,uuid,text,text,uuid)') IS NULL AND to_regprocedure('cli_end_pair(uuid,uuid,text,text,uuid,uuid)') IS NULL")" "t" "0046 关闭两个退出入口"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_sessions WHERE ended_at IS NOT NULL")" "1" "0046 回退不恢复委托"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "$old_contributions")" "$prior_contributions" "0046 不改已交原件"
psql_db "$TEST_DB" < "$TEST_ROOT/packages/core/migrations/0045_cli_device_enrollment.down.sql"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regprocedure('cli_activate_device(uuid,text,text,text)') IS NULL AND to_regprocedure('cli_device_state(uuid,text,text,text)') IS NULL")" "t" "0045 回退关闭入口"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_devices WHERE display_name='临时设备'")" "1" "0045 保留新增设备"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_pair_sessions")" "2" "0045 不增加委托"
psql_db "$TEST_DB" < "$TEST_ROOT/packages/core/migrations/0044_cli_transport.down.sql"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT to_regprocedure('cli_connected_device(text,uuid)') IS NULL")" "t" "0044 回退关闭核对"
expect_equal "$(psql_db "$TEST_DB" -tAX <<< "SELECT count(*) FROM cli_devices WHERE disabled_at IS NOT NULL")" "2" "0044 回退不重启两台已禁用设备"
echo "✓ 旧库升级、回退保护及 0020–0048 升级通过"
