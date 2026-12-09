#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在隔离数据库验证 0003 migration 的升级、回滚与兼容路径。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]] && [[ "${NM_MIGRATION_TEST_CANONICAL:-}:${CI:-}:${GITHUB_ACTIONS:-}" != 1:true:true ]]; then
  exec bash "$ROOT_DIR/scripts/test-db.sh" --migration 0003
fi

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

set -a
# shellcheck disable=SC1091
. ./.env
set +a

COMPOSE_FILE="deploy/docker-compose.dev.yml"
POSTGRES_ADMIN="${POSTGRES_USER:-narrative}"
SHARED_DB="${POSTGRES_DB:-narrative_maestro}"
# 只含固定前缀 + 数字，既可安全作裸 createdb/dropdb 参数，也避免并发本地执行互撞。
TEST_DB=""
TEST_DB_CREATED=false
MIGRATION_ROLES_READY=false

compose_exec() {
  docker compose --env-file .env -f "$COMPOSE_FILE" exec -T postgres "$@"
}

psql_db() {
  local database="$1"
  shift
  compose_exec psql -X -v ON_ERROR_STOP=1 -v nm_test_system_role="$TEST_SYSTEM_ROLE" -U "$POSTGRES_ADMIN" -d "$database" "$@"
}

drop_test_db() {
  compose_exec dropdb --if-exists --force -U "$POSTGRES_ADMIN" "$TEST_DB"
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ "$TEST_DB_CREATED" == true ]] && ! compose_exec dropdb --if-exists --force -U "$POSTGRES_ADMIN" "$TEST_DB" >/dev/null; then
    echo "✗ 无法清理本次测试库：$TEST_DB" >&2
    status=1
  fi
  if [[ "$MIGRATION_ROLES_READY" == true ]] && ! drop_migration_test_roles; then
    echo "✗ 无法清理本次测试角色。" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

apply_sql_file() {
  local sql_file="$1"
  # 与正式 runner 一样：每个 migration 文件单独事务 + 任一 SQL 失败立即回滚。
  map_migration_test_file "$sql_file" | psql_db "$TEST_DB" --single-transaction --file=-
}

# shellcheck source=scripts/lib/test-migration-roles.sh
. "$ROOT_DIR/scripts/lib/test-migration-roles.sh"
prepare_migration_test_roles
MIGRATION_ROLES_READY=true
TEST_DB="$(migration_test_database 0003)"

echo "▶ 创建隔离迁移测试库：$TEST_DB"
compose_exec createdb -U "$POSTGRES_ADMIN" --template=template0 "$TEST_DB"
TEST_DB_CREATED=true

echo "▶ 构造 0002 schema"
apply_sql_file packages/core/migrations/0001_business_foundation.sql
apply_sql_file packages/core/migrations/0002_chapter_version_source_check.sql

echo "▶ 写入 0002 旧态 fixture"
psql_db "$TEST_DB" --single-transaction <<'SQL'
INSERT INTO users (id, email)
VALUES ('00000000-0000-7000-8000-000000000001', 'migration-0003@test.local');

INSERT INTO tenants (id, name, owner_user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  'migration-0003',
  '00000000-0000-7000-8000-000000000001'
);

INSERT INTO tenant_members (tenant_id, user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  '00000000-0000-7000-8000-000000000001'
);

-- 同一 tenant 下一个 active project + 一个 soft-deleted project；迁移必须给二者都补真实默认卷。
INSERT INTO projects (
  id,
  tenant_id,
  title,
  template_id,
  git_repo_path,
  deleted_at,
  created_at,
  updated_at
)
VALUES
  (
    '00000000-0000-7000-8000-000000000100',
    '00000000-0000-7000-8000-000000000010',
    'active-project',
    'xuanhuan',
    'repos/migration-0003-active',
    NULL,
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z'
  ),
  (
    '00000000-0000-7000-8000-000000000200',
    '00000000-0000-7000-8000-000000000010',
    'deleted-project',
    'xuanhuan',
    'repos/migration-0003-deleted',
    '2026-01-02T00:00:00Z',
    '2026-01-01T00:00:00Z',
    '2026-01-02T00:00:00Z'
  );

-- 0001 的 volume_id 无 FK：覆盖 NULL、任意旧非空 UUID，以及软删项目章节三种旧态。
INSERT INTO chapters (id, tenant_id, project_id, volume_id, chapter_number, title)
VALUES
  (
    '00000000-0000-7000-8000-000000000301',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    NULL,
    1,
    'null-volume'
  ),
  (
    '00000000-0000-7000-8000-000000000302',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    '00000000-0000-7000-8000-00000000f001',
    2,
    'unverified-volume'
  ),
  (
    '00000000-0000-7000-8000-000000000303',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000200',
    NULL,
    1,
    'deleted-project-chapter'
  );

-- succeeded + resource_id 命中真实章节的 object 快照都必须规范化：null / 旧非空 / 缺字段 / expired。
-- failed、错 resource_id、非 object 则不得被 up 误改；rule.create 用于验证 down 清理悬空 replay。
INSERT INTO idempotency_keys (
  id,
  tenant_id,
  user_id,
  operation_type,
  idempotency_key,
  request_hash,
  status,
  response_status,
  response_body,
  resource_type,
  resource_id,
  error_code,
  expires_at
)
VALUES
  (
    '00000000-0000-7000-8000-000000000401',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000401',
    repeat('a', 64),
    'succeeded',
    201,
    jsonb_build_object('id', '00000000-0000-7000-8000-000000000301', 'volume_id', NULL),
    'chapter',
    '00000000-0000-7000-8000-000000000301',
    NULL,
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000402',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000402',
    repeat('b', 64),
    'succeeded',
    201,
    jsonb_build_object(
      'id', '00000000-0000-7000-8000-000000000302',
      'volume_id', '00000000-0000-7000-8000-00000000f001'
    ),
    'chapter',
    '00000000-0000-7000-8000-000000000302',
    NULL,
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000403',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000403',
    repeat('c', 64),
    'succeeded',
    201,
    jsonb_build_object('id', '00000000-0000-7000-8000-000000000303'),
    'chapter',
    '00000000-0000-7000-8000-000000000303',
    NULL,
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000404',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000404',
    repeat('d', 64),
    'succeeded',
    201,
    jsonb_build_object('volume_id', '00000000-0000-7000-8000-00000000f001'),
    'chapter',
    '00000000-0000-7000-8000-000000000301',
    NULL,
    now() - interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000405',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000405',
    repeat('e', 64),
    'failed_final',
    409,
    jsonb_build_object('volume_id', '00000000-0000-7000-8000-00000000f001'),
    'chapter',
    '00000000-0000-7000-8000-000000000301',
    'chapter.number_conflict',
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000406',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000406',
    repeat('f', 64),
    'succeeded',
    201,
    jsonb_build_object('volume_id', '00000000-0000-7000-8000-00000000f001'),
    'chapter',
    '00000000-0000-7000-8000-00000000dead',
    NULL,
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000407',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'chapter.create',
    'chapter.create:00000000-0000-7000-8000-000000000407',
    repeat('0', 64),
    'succeeded',
    201,
    '[]'::jsonb,
    'chapter',
    '00000000-0000-7000-8000-000000000301',
    NULL,
    now() + interval '1 day'
  ),
  (
    '00000000-0000-7000-8000-000000000408',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000001',
    'rule.create',
    'rule.create:00000000-0000-7000-8000-000000000408',
    repeat('1', 64),
    'succeeded',
    201,
    jsonb_build_object('id', '00000000-0000-7000-8000-000000000501'),
    'rule',
    '00000000-0000-7000-8000-000000000501',
    NULL,
    now() + interval '1 day'
  );
SQL

echo "▶ 应用 0003 并验证旧数据升级"
apply_sql_file packages/core/migrations/0003_rules_and_default_volumes.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
DO $migration_0003_up$
DECLARE
  active_volume_id uuid;
  deleted_volume_id uuid;
  actual text;
  violated_constraint text;
BEGIN
  SELECT id INTO active_volume_id
  FROM volumes
  WHERE project_id = '00000000-0000-7000-8000-000000000100'
    AND volume_number = 1
    AND deleted_at IS NULL;
  SELECT id INTO deleted_volume_id
  FROM volumes
  WHERE project_id = '00000000-0000-7000-8000-000000000200'
    AND volume_number = 1
    AND deleted_at IS NULL;

  IF active_volume_id IS NULL OR deleted_volume_id IS NULL OR active_volume_id = deleted_volume_id THEN
    RAISE EXCEPTION 'active/soft-deleted project 未各自得到独立默认卷';
  END IF;
  IF active_volume_id IN (
    '00000000-0000-7000-8000-000000000100'::uuid,
    '00000000-0000-7000-8000-000000000200'::uuid
  ) OR deleted_volume_id IN (
    '00000000-0000-7000-8000-000000000100'::uuid,
    '00000000-0000-7000-8000-000000000200'::uuid
  ) THEN
    RAISE EXCEPTION '默认卷不得复用 project_id';
  END IF;
  IF substring(active_volume_id::text FROM 15 FOR 1) <> '7'
     OR substring(active_volume_id::text FROM 20 FOR 1) NOT IN ('8', '9', 'a', 'b')
     OR substring(deleted_volume_id::text FROM 15 FOR 1) <> '7'
     OR substring(deleted_volume_id::text FROM 20 FOR 1) NOT IN ('8', '9', 'a', 'b') THEN
    RAISE EXCEPTION '迁移派生默认卷 ID 不是 UUIDv7/RFC variant';
  END IF;
  IF (SELECT count(*) FROM volumes) <> 2 THEN
    RAISE EXCEPTION '默认卷数量应与全部项目（含软删）一致';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM volumes
    WHERE volume_number <> 1
       OR title <> '第一卷'
       OR goal <> ''
       OR conflict <> ''
       OR climax <> ''
       OR hook <> ''
       OR chapter_range <> '[1,100001)'::int4range
       OR related_plotlines <> '[]'::jsonb
       OR metadata <> '{}'::jsonb
  ) THEN
    RAISE EXCEPTION '默认卷字段不符合已确认字面量';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM chapters AS c
    JOIN volumes AS v
      ON v.tenant_id = c.tenant_id
     AND v.project_id = c.project_id
    WHERE c.volume_id <> v.id
  ) THEN
    RAISE EXCEPTION '旧章节 volume_id 未全部覆盖为所属项目默认卷';
  END IF;
  IF EXISTS (SELECT 1 FROM chapters WHERE volume_id IS NULL) THEN
    RAISE EXCEPTION '升级后 chapters.volume_id 仍有 NULL';
  END IF;
  IF (
    SELECT is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chapters' AND column_name = 'volume_id'
  ) <> 'NO' THEN
    RAISE EXCEPTION 'chapters.volume_id 未收紧 NOT NULL';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'chapters'::regclass
      AND conname = 'chapters_volume_owner_fk'
  ) THEN
    RAISE EXCEPTION 'chapters 复合卷归属 FK 缺失';
  END IF;

  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000401';
  IF actual IS DISTINCT FROM active_volume_id::text THEN
    RAISE EXCEPTION '未来 TTL/null snapshot 未规范化';
  END IF;
  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000402';
  IF actual IS DISTINCT FROM active_volume_id::text THEN
    RAISE EXCEPTION '未来 TTL/旧非空 snapshot 未覆盖';
  END IF;
  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000403';
  IF actual IS DISTINCT FROM deleted_volume_id::text THEN
    RAISE EXCEPTION '未来 TTL/缺字段 snapshot 或软删项目未规范化';
  END IF;
  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000404';
  IF actual IS DISTINCT FROM active_volume_id::text THEN
    RAISE EXCEPTION 'expired succeeded snapshot 未规范化';
  END IF;
  FOR actual IN
    SELECT response_body ->> 'volume_id'
    FROM idempotency_keys
    WHERE id IN (
      '00000000-0000-7000-8000-000000000405',
      '00000000-0000-7000-8000-000000000406'
    )
  LOOP
    IF actual IS DISTINCT FROM '00000000-0000-7000-8000-00000000f001' THEN
      RAISE EXCEPTION 'failed/错 resource snapshot 被 up 误改';
    END IF;
  END LOOP;
  IF (
    SELECT jsonb_typeof(response_body)
    FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000407'
  ) <> 'array' THEN
    RAISE EXCEPTION '非 object snapshot 被 up 误改';
  END IF;
  IF EXISTS (SELECT 1 FROM event_store WHERE kind = 'volume.created') THEN
    RAISE EXCEPTION '迁移不得伪造历史 volume.created';
  END IF;

  -- tenant 相同但 project 不同，只有三列复合 FK 能拒绝该错配。
  BEGIN
    INSERT INTO chapters (id, tenant_id, project_id, volume_id, chapter_number, title)
    VALUES (
      '00000000-0000-7000-8000-000000000399',
      '00000000-0000-7000-8000-000000000010',
      '00000000-0000-7000-8000-000000000100',
      deleted_volume_id,
      99,
      'cross-project-volume'
    );
    RAISE EXCEPTION '跨项目 volume_id 意外写入成功';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint <> 'chapters_volume_owner_fk' THEN
      RAISE EXCEPTION '跨项目卷命中了错误约束：%', violated_constraint;
    END IF;
  END;
END
$migration_0003_up$;
SQL

echo "▶ 模拟旧版 0003 已记账后应用 0004 数据补丁"
psql_db "$TEST_DB" --single-transaction <<'SQL'
UPDATE idempotency_keys
SET response_body = jsonb_set(
  response_body,
  '{volume_id}',
  to_jsonb('00000000-0000-7000-8000-00000000f001'::text),
  true
)
WHERE id = '00000000-0000-7000-8000-000000000404';
SQL
apply_sql_file packages/core/migrations/0004_chapter_create_snapshot_replay.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
DO $migration_0004_up$
DECLARE
  expected text;
  actual text;
BEGIN
  SELECT c.volume_id::text INTO expected
  FROM chapters AS c
  WHERE c.id = '00000000-0000-7000-8000-000000000301';
  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys
  WHERE id = '00000000-0000-7000-8000-000000000404';
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION '0004 未修复旧版 0003 遗留的 expired succeeded snapshot';
  END IF;
END
$migration_0004_up$;
SQL
apply_sql_file packages/core/migrations/0004_chapter_create_snapshot_replay.down.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
DO $migration_0004_down$
DECLARE
  expected text;
  actual text;
BEGIN
  SELECT c.volume_id::text INTO expected
  FROM chapters AS c
  WHERE c.id = '00000000-0000-7000-8000-000000000301';
  SELECT response_body ->> 'volume_id' INTO actual
  FROM idempotency_keys
  WHERE id = '00000000-0000-7000-8000-000000000404';
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION '0004.down 不得重新引入不可回放的旧 snapshot';
  END IF;
END
$migration_0004_down$;
SQL

echo "▶ 回滚 0003 并验证 0002 形态恢复"
apply_sql_file packages/core/migrations/0003_rules_and_default_volumes.down.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
DO $migration_0003_down$
DECLARE
  actual text;
BEGIN
  IF to_regclass('public.volumes') IS NOT NULL OR to_regclass('public.rules') IS NOT NULL THEN
    RAISE EXCEPTION '0003.down 未删除 volumes/rules';
  END IF;
  IF EXISTS (SELECT 1 FROM chapters WHERE volume_id IS NOT NULL) THEN
    RAISE EXCEPTION '0003.down 未清空 chapters.volume_id';
  END IF;
  IF (
    SELECT is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chapters' AND column_name = 'volume_id'
  ) <> 'YES' THEN
    RAISE EXCEPTION '0003.down 未恢复 chapters.volume_id nullable';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'chapters'::regclass
      AND conname = 'chapters_volume_owner_fk'
  ) OR to_regclass('public.projects_tenant_id_id_idx') IS NOT NULL THEN
    RAISE EXCEPTION '0003.down 残留复合归属约束/父索引';
  END IF;
  IF EXISTS (SELECT 1 FROM idempotency_keys WHERE operation_type = 'rule.create') THEN
    RAISE EXCEPTION '0003.down 残留指向已删除 Rule 的 replay';
  END IF;

  -- down 把全部成功 object chapter.create 快照恢复为旧契约 null，不以 expires_at 截断；failed/array 保持原样。
  FOR actual IN
    SELECT response_body ->> 'volume_id'
    FROM idempotency_keys
    WHERE id IN (
      '00000000-0000-7000-8000-000000000401',
      '00000000-0000-7000-8000-000000000402',
      '00000000-0000-7000-8000-000000000403',
      '00000000-0000-7000-8000-000000000404',
      '00000000-0000-7000-8000-000000000406'
    )
  LOOP
    IF actual IS NOT NULL THEN
      RAISE EXCEPTION '0003.down 未把有效成功 snapshot 恢复为 volume_id=null';
    END IF;
  END LOOP;
  FOR actual IN
    SELECT response_body ->> 'volume_id'
    FROM idempotency_keys
    WHERE id = '00000000-0000-7000-8000-000000000405'
  LOOP
    IF actual IS DISTINCT FROM '00000000-0000-7000-8000-00000000f001' THEN
      RAISE EXCEPTION '0003.down 误改 failed snapshot';
    END IF;
  END LOOP;
  IF (
    SELECT jsonb_typeof(response_body)
    FROM idempotency_keys WHERE id = '00000000-0000-7000-8000-000000000407'
  ) <> 'array' THEN
    RAISE EXCEPTION '0003.down 误改非 object snapshot';
  END IF;
  IF EXISTS (SELECT 1 FROM event_store WHERE kind = 'volume.created') THEN
    RAISE EXCEPTION '0003/down 往返污染了不可变 EventStore';
  END IF;
END
$migration_0003_down$;
SQL

echo "✓ 0002 → 0003 → 0004 → 0004.down → 0003.down 旧数据迁移回归通过（隔离库：$TEST_DB）"
