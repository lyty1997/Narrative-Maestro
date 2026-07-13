#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  cp .env.example .env
fi

set -a
# shellcheck disable=SC1091
. ./.env
set +a

# 按文件名升序应用**所有** up 迁移（排除 *.down.sql）。命名约定 NNNN_desc.sql 使字典序 == 执行序。
# 原脚本硬编码只跑 0001，新增迁移（如 0002 source CHECK）永不被应用（known-issues #36）——改为遍历目录根治。
# 无迁移状态表：沿用「假定库为空 / 刚 rollback 过」的既有契约（CI: fresh PG 或 rollback→migrate 循环），
# 只把「1 个文件」泛化为「N 个文件按序」，不引入 schema_migrations 跟踪（超出本次范围）。
run_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}

shopt -s nullglob
applied=0
for migration in packages/core/migrations/*.sql; do
  # 跳过回滚脚本（*.down.sql 也匹配 *.sql）。
  case "$migration" in
    *.down.sql) continue ;;
  esac
  echo "▶ 应用迁移：$migration"
  run_sql < "$migration"
  applied=$((applied + 1))
done

if [[ "$applied" -eq 0 ]]; then
  echo "✗ 未找到任何迁移文件（packages/core/migrations/*.sql）" >&2
  exit 1
fi
echo "✓ 已应用 $applied 个迁移"
