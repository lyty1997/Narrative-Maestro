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

# 按文件名**降序**应用所有 down 迁移（NNNN_desc.down.sql）——回滚序 == 应用序的逆（先撤 0002 再撤 0001）。
# 与 db-migrate.sh 的多文件遍历对称（known-issues #36）。每个 down 脚本自身须幂等（IF EXISTS），
# 使 CI 的 rollback→migrate 循环干净往返、空库上 rollback 也不炸。
run_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}

shopt -s nullglob
downs=(packages/core/migrations/*.down.sql)
if [[ "${#downs[@]}" -eq 0 ]]; then
  echo "✗ 未找到任何回滚文件（packages/core/migrations/*.down.sql）" >&2
  exit 1
fi

# 降序遍历：数组已按字典序（升序），逆序索引即降序。
for (( idx=${#downs[@]}-1; idx>=0; idx-- )); do
  migration="${downs[idx]}"
  echo "▶ 回滚迁移：$migration"
  run_sql < "$migration"
done
echo "✓ 已回滚 ${#downs[@]} 个迁移"
