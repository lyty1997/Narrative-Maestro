#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在隔离数据库验证 0008 主会话回填、事件兼容与回滚重放。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
if [[ "${NM_MIGRATION_TEST_MANAGED:-}" != 1 ]] && [[ "${NM_MIGRATION_TEST_CANONICAL:-}:${CI:-}:${GITHUB_ACTIONS:-}" != 1:true:true ]]; then
  exec bash "$ROOT_DIR/scripts/test-db.sh" --migration 0008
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
  map_migration_test_file "$sql_file" | psql_db "$TEST_DB" --single-transaction --file=-
}

# shellcheck source=scripts/lib/test-migration-roles.sh
. "$ROOT_DIR/scripts/lib/test-migration-roles.sh"
prepare_migration_test_roles
MIGRATION_ROLES_READY=true
TEST_DB="$(migration_test_database 0008)"

echo "▶ 创建隔离迁移测试库：$TEST_DB"
compose_exec createdb -U "$POSTGRES_ADMIN" --template=template0 "$TEST_DB"
TEST_DB_CREATED=true

echo "▶ 构造 0007 schema"
for migration in \
  packages/core/migrations/0001_business_foundation.sql \
  packages/core/migrations/0002_chapter_version_source_check.sql \
  packages/core/migrations/0003_rules_and_default_volumes.sql \
  packages/core/migrations/0004_chapter_create_snapshot_replay.sql \
  packages/core/migrations/0005_idempotency_operation_context.sql \
  packages/core/migrations/0006_drop_redundant_volume_number_index.sql \
  packages/core/migrations/0007_llm_usage_task_chapter_index.sql; do
  apply_sql_file "$migration"
done

echo "▶ 写入 0007 历史项目 fixture"
psql_db "$TEST_DB" --single-transaction <<'SQL'
INSERT INTO users (id, email)
VALUES ('00000000-0000-7000-8000-000000000001', 'migration-0008@test.local');

INSERT INTO tenants (id, name, owner_user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  'migration-0008',
  '00000000-0000-7000-8000-000000000001'
);

INSERT INTO tenant_members (tenant_id, user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  '00000000-0000-7000-8000-000000000001'
);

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
    'repos/migration-0008-active',
    NULL,
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z'
  ),
  (
    '00000000-0000-7000-8000-000000000200',
    '00000000-0000-7000-8000-000000000010',
    'deleted-project',
    'xuanhuan',
    'repos/migration-0008-deleted',
    '2026-01-02T00:00:00Z',
    '2026-01-01T00:00:00Z',
    '2026-01-02T00:00:00Z'
  );

-- 只放历史 project.created v1/v2；0008 不得给回填状态伪造 conversation.* 事件。
INSERT INTO event_store (
  event_id,
  tenant_id,
  project_id,
  stream_id,
  stream_revision,
  kind,
  kind_version,
  actor_type,
  actor_id,
  entity_ref,
  payload,
  trace_id,
  created_at
)
VALUES
  (
    '00000000-0000-7000-8000-000000000301',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    'project:00000000-0000-7000-8000-000000000100',
    1,
    'project.created',
    1,
    'user',
    '00000000-0000-7000-8000-000000000001',
    '{"kind":"project","id":"00000000-0000-7000-8000-000000000100"}'::jsonb,
    '{"title":"active-project","template_id":"xuanhuan"}'::jsonb,
    '00000000-0000-7000-8000-000000000401',
    '2026-01-01T00:00:00Z'
  ),
  (
    '00000000-0000-7000-8000-000000000302',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000200',
    'project:00000000-0000-7000-8000-000000000200',
    1,
    'project.created',
    2,
    'user',
    '00000000-0000-7000-8000-000000000001',
    '{"kind":"project","id":"00000000-0000-7000-8000-000000000200"}'::jsonb,
    '{"project_id":"00000000-0000-7000-8000-000000000200"}'::jsonb,
    '00000000-0000-7000-8000-000000000402',
    '2026-01-01T00:00:00Z'
  );
SQL

echo "▶ 应用 0008 并验证回填与约束"
apply_sql_file packages/core/migrations/0008_main_conversations_and_messages.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
DO $migration_0008_up$
DECLARE
  active_conversation_id uuid;
  violated_constraint text;
BEGIN
  IF (SELECT count(*) FROM conversations) <> (SELECT count(*) FROM projects) THEN
    RAISE EXCEPTION '每个历史项目（含软删）必须恰有一个主 conversation';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM projects AS p
    LEFT JOIN conversations AS c
      ON c.tenant_id = p.tenant_id
     AND c.project_id = p.id
    GROUP BY p.id
    HAVING count(c.id) <> 1
  ) THEN
    RAISE EXCEPTION 'project→main conversation 基数不是 1:1';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM conversations AS c
    JOIN projects AS p ON p.tenant_id = c.tenant_id AND p.id = c.project_id
    WHERE c.id = p.id
       OR substring(c.id::text FROM 15 FOR 1) <> '7'
       OR substring(c.id::text FROM 20 FOR 1) NOT IN ('8', '9', 'a', 'b')
       OR c.revision <> 0
       OR c.last_message_id IS NOT NULL
       OR c.context_snapshot <> '{}'::jsonb
       OR c.deleted_at IS NOT NULL
       OR c.created_at <> p.created_at
       OR c.updated_at <> p.created_at
  ) THEN
    RAISE EXCEPTION '历史主 conversation 字段或 UUIDv7 形态不符合契约';
  END IF;
  IF EXISTS (SELECT 1 FROM event_store WHERE kind LIKE 'conversation.%') THEN
    RAISE EXCEPTION '回填历史主会话不得伪造 conversation.* 事件';
  END IF;

  SELECT id INTO active_conversation_id
  FROM conversations
  WHERE project_id = '00000000-0000-7000-8000-000000000100';
  BEGIN
    INSERT INTO conversations(id, tenant_id, project_id)
    VALUES (
      '00000000-0000-7000-8000-000000000999',
      '00000000-0000-7000-8000-000000000010',
      '00000000-0000-7000-8000-000000000100'
    );
    RAISE EXCEPTION '同项目第二条主 conversation 未被唯一约束拒绝';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint <> 'conversations_tenant_project_main_idx' THEN
      RAISE EXCEPTION '命中错误唯一约束：%', violated_constraint;
    END IF;
  END;

  INSERT INTO conversation_messages(
    id, tenant_id, project_id, conversation_id, sequence, role, content, task_id
  ) VALUES (
    '00000000-0000-7000-8000-000000000501',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    active_conversation_id,
    1,
    'user',
    'fixture',
    '00000000-0000-7000-8000-000000000601'
  );
  UPDATE conversations
  SET revision = 1, last_message_id = '00000000-0000-7000-8000-000000000501'
  WHERE id = active_conversation_id;
END
$migration_0008_up$;
SQL

first_ids="$(
  psql_db "$TEST_DB" -tAX -c \
    "SELECT string_agg(project_id::text || '=' || id::text, ',' ORDER BY project_id) FROM conversations;"
)"

echo "▶ 回滚 0008 并验证业务前置数据保留"
apply_sql_file packages/core/migrations/0008_main_conversations_and_messages.down.sql
state="$(
  psql_db "$TEST_DB" -tAX -c \
    "SELECT (to_regclass('public.conversations') IS NULL)::text || '|' ||
            (to_regclass('public.conversation_messages') IS NULL)::text || '|' ||
            (to_regtype('public.conversation_message_role') IS NULL)::text || '|' ||
            (SELECT count(*)::text FROM projects);"
)"
if [[ "$state" != "true|true|true|2" ]]; then
  echo "✗ 0008 down 未干净移除新结构或误删历史项目：$state" >&2
  exit 1
fi

echo "▶ 重放 0008 并验证派生主会话 ID 确定性"
apply_sql_file packages/core/migrations/0008_main_conversations_and_messages.sql
second_ids="$(
  psql_db "$TEST_DB" -tAX -c \
    "SELECT string_agg(project_id::text || '=' || id::text, ',' ORDER BY project_id) FROM conversations;"
)"
if [[ "$second_ids" != "$first_ids" ]]; then
  echo "✗ 0008 回滚重放后主 conversation ID 漂移" >&2
  echo "first=$first_ids" >&2
  echo "second=$second_ids" >&2
  exit 1
fi

echo "✓ 0008 migration 回归通过：历史回填/UUIDv7/唯一主会话/不伪造事件/up-down-up 确定性"
