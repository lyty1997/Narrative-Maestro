#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在隔离 PostgreSQL 验证 0009/0010 报告迁移的往返、不可变与索引。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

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
TEST_DB="nm_mig_0009_${$}_${RANDOM}"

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
  trap - EXIT INT TERM
  compose_exec dropdb --if-exists --force -U "$POSTGRES_ADMIN" "$TEST_DB" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT INT TERM

apply_sql_file() {
  local sql_file="$1"
  psql_db "$TEST_DB" --single-transaction --file=- < "$sql_file"
}

role_count="$(
  psql_db "$SHARED_DB" -tAX -c \
    "SELECT count(*) FROM pg_roles WHERE rolname IN ('app_user', 'system_role');"
)"
if [[ "$role_count" != "2" ]]; then
  echo "✗ 0009 migration regression 前置失败：须先运行 pnpm db:migrate && pnpm db:roles" >&2
  exit 1
fi

echo "▶ 创建隔离迁移测试库：$TEST_DB"
compose_exec createdb -U "$POSTGRES_ADMIN" --template=template0 "$TEST_DB"

echo "▶ 构造 0008 schema"
for migration in \
  packages/core/migrations/0001_business_foundation.sql \
  packages/core/migrations/0002_chapter_version_source_check.sql \
  packages/core/migrations/0003_rules_and_default_volumes.sql \
  packages/core/migrations/0004_chapter_create_snapshot_replay.sql \
  packages/core/migrations/0005_idempotency_operation_context.sql \
  packages/core/migrations/0006_drop_redundant_volume_number_index.sql \
  packages/core/migrations/0007_llm_usage_task_chapter_index.sql \
  packages/core/migrations/0008_main_conversations_and_messages.sql; do
  apply_sql_file "$migration"
done

echo "▶ 写入报告归属 fixture"
psql_db "$TEST_DB" --single-transaction <<'SQL'
INSERT INTO users(id, email)
VALUES ('00000000-0000-7000-8000-000000000001', 'migration-0009@test.local');

INSERT INTO tenants(id, name, owner_user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  'migration-0009',
  '00000000-0000-7000-8000-000000000001'
);

INSERT INTO tenant_members(tenant_id, user_id)
VALUES (
  '00000000-0000-7000-8000-000000000010',
  '00000000-0000-7000-8000-000000000001'
);

INSERT INTO projects(id, tenant_id, title, template_id, git_repo_path)
VALUES
  (
    '00000000-0000-7000-8000-000000000100',
    '00000000-0000-7000-8000-000000000010',
    'project-a',
    'xuanhuan',
    'repos/migration-0009-a'
  ),
  (
    '00000000-0000-7000-8000-000000000200',
    '00000000-0000-7000-8000-000000000010',
    'project-b',
    'xuanhuan',
    'repos/migration-0009-b'
  );

INSERT INTO volumes(
  id, tenant_id, project_id, volume_number, title, chapter_range
)
VALUES
  (
    '00000000-0000-7000-8000-000000000110',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    1,
    '第一卷',
    '[1,100001)'::int4range
  ),
  (
    '00000000-0000-7000-8000-000000000210',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000200',
    1,
    '第一卷',
    '[1,100001)'::int4range
  );

INSERT INTO chapters(id, tenant_id, project_id, volume_id, chapter_number, title)
VALUES
  (
    '00000000-0000-7000-8000-000000000120',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    '00000000-0000-7000-8000-000000000110',
    1,
    '第一章'
  ),
  (
    '00000000-0000-7000-8000-000000000220',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000200',
    '00000000-0000-7000-8000-000000000210',
    1,
    '第一章'
  );
SQL

echo "▶ 应用 0009/0010 并验证约束、不可变与 RLS"
apply_sql_file packages/core/migrations/0009_review_reports.sql
apply_sql_file packages/core/migrations/0010_review_reports_delete_guard.sql
psql_db "$TEST_DB" --single-transaction <<'SQL'
SET LOCAL ROLE system_role;
DO $migration_0009_up$
DECLARE
  violated_constraint text;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class
    WHERE oid = 'review_reports'::regclass
      AND relrowsecurity
      AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'review_reports 未 ENABLE/FORCE RLS';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'review_reports'
      AND policyname = 'review_reports_current'
  ) THEN
    RAISE EXCEPTION 'review_reports RLS policy 缺失';
  END IF;

  INSERT INTO review_reports(
    id,
    tenant_id,
    project_id,
    chapter_id,
    reviewed_chapter_revision,
    reviewed_git_ref,
    conclusion,
    overall_recommendation,
    issues,
    cross_chapter_signals,
    created_at
  ) VALUES (
    '00000000-0000-7000-8000-000000000301',
    '00000000-0000-7000-8000-000000000010',
    '00000000-0000-7000-8000-000000000100',
    '00000000-0000-7000-8000-000000000120',
    2,
    '9fceb02',
    'proceed_with_issues',
    'local_revise',
    '[{
      "issue_id":"00000000-0000-7000-8000-000000000401",
      "dimension":"character_behavior",
      "severity":"important",
      "layer":"textual",
      "round":"textual",
      "summary":"fixture",
      "evidence_refs":[{
        "kind":"chapter_paragraph",
        "chapter_id":"00000000-0000-7000-8000-000000000120",
        "paragraph_range":[1,2]
      }],
      "metrics":{"behavior_consistency_score":0.5},
      "baseline_ref":{"kind":"character","id":"00000000-0000-7000-8000-000000000402"},
      "reasoning_summary":"fixture reasoning",
      "suggestion":"fixture suggestion",
      "blocks_next_chapter":false
    }]'::jsonb,
    '[]'::jsonb,
    '2026-08-25T00:00:00.123456Z'
  );

  IF (SELECT extract(microseconds FROM created_at)::integer % 1000 FROM review_reports
      WHERE id = '00000000-0000-7000-8000-000000000301') <> 0 THEN
    RAISE EXCEPTION 'created_at 未收窄到毫秒精度';
  END IF;

  BEGIN
    INSERT INTO review_reports(
      id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
      conclusion, overall_recommendation, issues
    ) VALUES (
      '00000000-0000-7000-8000-000000000302',
      '00000000-0000-7000-8000-000000000010',
      '00000000-0000-7000-8000-000000000100',
      '00000000-0000-7000-8000-000000000120',
      2,
      '9fceb02',
      'pass',
      'continue',
      '[{
        "issue_id":"00000000-0000-7000-8000-000000000403",
        "dimension":"style",
        "severity":"normal",
        "layer":"textual",
        "round":"textual",
        "summary":"missing evidence",
        "evidence_refs":[],
        "reasoning_summary":"fixture",
        "suggestion":"fixture",
        "blocks_next_chapter":false
      }]'::jsonb
    );
    RAISE EXCEPTION '空 evidence_refs 未被拒绝';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint <> 'review_reports_issues_schema_check' THEN
      RAISE EXCEPTION '非法 evidence 命中了错误约束：%', violated_constraint;
    END IF;
  END;

  BEGIN
    INSERT INTO review_reports(
      id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
      conclusion, overall_recommendation, issues
    ) VALUES (
      '00000000-0000-7000-8000-000000000303',
      '00000000-0000-7000-8000-000000000010',
      '00000000-0000-7000-8000-000000000100',
      '00000000-0000-7000-8000-000000000220',
      2,
      '9fceb02',
      'pass',
      'continue',
      '[]'::jsonb
    );
    RAISE EXCEPTION '同租户串项目 chapter 未被拒绝';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint <> 'review_reports_chapter_owner_fk' THEN
      RAISE EXCEPTION '串项目 chapter 命中了错误外键：%', violated_constraint;
    END IF;
  END;

  BEGIN
    UPDATE review_reports
    SET conclusion = 'must_rollback'
    WHERE id = '00000000-0000-7000-8000-000000000301';
    RAISE EXCEPTION '报告事实被改写';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'review_reports facts are immutable' THEN
      RAISE;
    END IF;
  END;

  BEGIN
    DELETE FROM review_reports
    WHERE id = '00000000-0000-7000-8000-000000000301';
    RAISE EXCEPTION '报告被硬删除';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'review_reports facts are immutable' THEN
      RAISE;
    END IF;
  END;

  UPDATE review_reports
  SET deleted_at = now()
  WHERE id = '00000000-0000-7000-8000-000000000301';
  IF NOT EXISTS (
    SELECT 1 FROM review_reports
    WHERE id = '00000000-0000-7000-8000-000000000301'
      AND deleted_at IS NOT NULL
      AND conclusion = 'proceed_with_issues'
  ) THEN
    RAISE EXCEPTION '软删除未生效或事实被改写';
  END IF;
END
$migration_0009_up$;
SQL

plan="$(
  psql_db "$TEST_DB" -c \
    "SET enable_seqscan = off;
     EXPLAIN (COSTS OFF)
     SELECT id FROM review_reports
      WHERE tenant_id = '00000000-0000-7000-8000-000000000010'::uuid
        AND project_id = '00000000-0000-7000-8000-000000000100'::uuid
        AND chapter_id = '00000000-0000-7000-8000-000000000120'::uuid
        AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC
      LIMIT 20;"
)"
if [[ "$plan" != *"review_reports_tenant_project_chapter_created_idx"* ]]; then
  echo "✗ review_reports 列表查询未命中规定索引" >&2
  echo "$plan" >&2
  exit 1
fi

echo "▶ 回滚 0010/0009 并验证新对象已干净移除"
apply_sql_file packages/core/migrations/0010_review_reports_delete_guard.down.sql
apply_sql_file packages/core/migrations/0009_review_reports.down.sql
state="$(
  psql_db "$TEST_DB" -tAX -c \
    "SELECT (to_regclass('public.review_reports') IS NULL)::text || '|' ||
            (to_regtype('public.review_conclusion') IS NULL)::text || '|' ||
            (to_regtype('public.review_overall_recommendation') IS NULL)::text || '|' ||
            (to_regprocedure('public.review_issues_are_valid(jsonb)') IS NULL)::text || '|' ||
            (to_regclass('public.chapters_tenant_project_id_idx') IS NULL)::text || '|' ||
            (SELECT count(*)::text FROM chapters);"
)"
if [[ "$state" != "true|true|true|true|true|2" ]]; then
  echo "✗ 0009 down 未干净移除新结构或误删前置章节：$state" >&2
  exit 1
fi

echo "▶ 重放 0009/0010"
apply_sql_file packages/core/migrations/0009_review_reports.sql
apply_sql_file packages/core/migrations/0010_review_reports_delete_guard.sql
replayed="$(
  psql_db "$TEST_DB" -tAX -c \
    "SELECT (to_regclass('public.review_reports') IS NOT NULL)::text || '|' ||
            (to_regclass('public.review_reports_tenant_project_chapter_created_idx') IS NOT NULL)::text || '|' ||
            (SELECT count(*)::text FROM review_reports);"
)"
if [[ "$replayed" != "true|true|0" ]]; then
  echo "✗ 0009 回滚重放失败：$replayed" >&2
  exit 1
fi

echo "✓ 0009/0010 migration 回归通过：up/down/up、FK/CHECK、不可变/禁硬删、RLS 与查询计划"
