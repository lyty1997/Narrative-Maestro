#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：按迁移账本顺序原子应用尚未执行的数据库 migration。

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

# 灌 SQL（迁移 DDL / 事务）：ON_ERROR_STOP=1 使任何语句出错即中止 → 外层事务未达 COMMIT，连接断开时隐式回滚。
run_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}
# 查询（-tAX：仅数据行 / 不对齐 / 不读 psqlrc）：读账本已应用版本，每行一个 version。
query_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -tAX -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}

# 迁移账本（#36）。刻意放独立 schema nm_meta 而非 public：
#   0001 里的 `GRANT ... ON ALL TABLES IN SCHEMA public TO system_role` 与 `ALTER DEFAULT PRIVILEGES
#   IN SCHEMA public` 会把 public 下所有表（含账本）授权给 system_role；而 0001.down 的 `DROP ROLE
#   system_role` 只 `REVOKE ON SCHEMA public`、不撤表级 ACL，账本表又不随业务表一起 DROP，残留 ACL 依赖
#   会让 DROP ROLE 失败（CI 的 rollback 步骤直接红）。放 nm_meta 后账本只归超级用户 narrative，运行时角色
#   （app_user/system_role）永不触及——既躲开授权面，也对 RLS 守护（只扫带 tenant_id 的 public 表）与
#   Drizzle 漂移守护（只比对显式镜像表清单）隐形。账本无法自己记录「自己被创建」，故用 IF NOT EXISTS 引导、
#   不做成编号迁移。
bootstrap_ledger() {
  run_sql <<'SQL'
CREATE SCHEMA IF NOT EXISTS nm_meta;
CREATE TABLE IF NOT EXISTS nm_meta.schema_migrations (
  version    text        PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL
}

bootstrap_ledger

# 读已应用版本进关联数组（幂等判据：已记录的迁移不再重放）。
# preexisting 单独计数：空关联数组在 set -u 下取 ${#APPLIED[@]} 会报 unbound（declare -A 未赋值时 [@] 下标未绑定，
# bash 5.2 亦然），fresh 库账本为空正好触发——故用计数器统计已应用条数，全程不碰 ${#APPLIED[@]}。
declare -A APPLIED
preexisting=0
if ! ledger_output="$(
  printf 'SELECT version FROM nm_meta.schema_migrations;\n' | query_sql
)"; then
  echo "✗ 读取迁移账本失败，无法安全迁移" >&2
  exit 1
fi
while IFS= read -r version; do
  if [[ -n "$version" ]]; then
    APPLIED["$version"]=1
    preexisting=$((preexisting + 1))
  fi
done <<< "$ledger_output"

# 按文件名升序应用 up 迁移（排除 *.down.sql）。命名约定 NNNN_desc.sql 使字典序 == 执行序。
shopt -s nullglob
seen=0
applied_now=0
skipped=0
for migration in packages/core/migrations/*.sql; do
  case "$migration" in
    *.down.sql) continue ;;
  esac
  seen=$((seen + 1))
  version="$(basename "$migration" .sql)"
  if [[ -n "${APPLIED[$version]:-}" ]]; then
    echo "· 跳过（已应用）：$version"
    skipped=$((skipped + 1))
    continue
  fi
  echo "▶ 应用迁移：$version"
  if [[ "$version" == "0014_review_report_basis" || "$version" == "0017_review_upgrade_boundary" || "$version" == "0019_legacy_review_unresolved" ]]; then
    target_id="$(query_sql <<< "SELECT system_identifier::text || '/' || (SELECT oid FROM pg_database WHERE datname=current_database())::text FROM pg_control_system()")"
    node --experimental-transform-types scripts/migrate-review-basis.mjs "$version" "$target_id"
    applied_now=$((applied_now + 1))
    continue
  fi
  if [[ "$version" == "0018_auto_review_workset" ]]; then
    target_id="$(query_sql <<< "SELECT system_identifier::text || '/' || (SELECT oid FROM pg_database WHERE datname=current_database())::text FROM pg_control_system()")"
    node --experimental-transform-types scripts/migrate-auto-review-workset.mjs "$target_id"
    applied_now=$((applied_now + 1))
    continue
  fi
  # 外层事务把「迁移 DDL」与「写账本」绑成原子：任一失败整体回滚，杜绝「apply 成功却没记账」的账本漂移。
  # 迁移文件内部的 BEGIN 都是 DO $$ 块（PL/pgSQL），非 SQL 事务控制，可安全嵌在外层事务内。
  {
    echo "BEGIN;"
    cat "$migration"
    printf "\nINSERT INTO nm_meta.schema_migrations(version) VALUES ('%s');\nCOMMIT;\n" "$version"
  } | run_sql
  applied_now=$((applied_now + 1))
done

if [[ "$seen" -eq 0 ]]; then
  echo "✗ 未找到任何迁移文件（packages/core/migrations/*.sql）" >&2
  exit 1
fi
echo "✓ 迁移完成：新应用 $applied_now，跳过 $skipped，账本共 $(( preexisting + applied_now )) 条"
