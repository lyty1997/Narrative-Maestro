#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：按逆序执行全部已应用 migration 的 down 脚本并维护迁移账本。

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

# 灌 SQL（回滚 DDL / 事务）：ON_ERROR_STOP=1 使出错即中止、外层事务回滚。
run_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}
# 查询账本已应用版本（-tAX：仅数据行 / 不对齐 / 不读 psqlrc）。
query_sql() {
  docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
    psql -tAX -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}"
}

# 账本引导（与 db-migrate.sh 同款，放 nm_meta；理由见该脚本注释）。先引导再读，使「空库 rollback-first」
# 成为干净 no-op——不再依赖各 down 脚本自身 IF EXISTS 兜住空库（IF EXISTS 仍保留作纵深，容许直接手动跑 down）。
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

# 按账本 version 降序回滚（应用顺序的逆序）。账本是回滚清单的唯一真相源——
# 只回滚「确已应用」的迁移，避免对未应用迁移空跑 down。
if ! ledger_output="$(
  printf 'SELECT version FROM nm_meta.schema_migrations ORDER BY version DESC;\n' | query_sql
)"; then
  echo "✗ 读取迁移账本失败，无法安全回滚" >&2
  exit 1
fi
mapfile -t versions < <(printf '%s\n' "$ledger_output" | sed '/^$/d')

if [[ "${#versions[@]}" -eq 0 ]]; then
  echo "· 账本为空，无已应用迁移可回滚（no-op）"
  exit 0
fi

for version in "${versions[@]}"; do
  down="packages/core/migrations/${version}.down.sql"
  if [[ ! -f "$down" ]]; then
    # 账本记录了某版本却找不到其 down 脚本 → fail-closed：宁可报错也不留「已记账却无法回滚」的悬空态。
    echo "✗ 账本记录了 $version 但缺回滚脚本 $down" >&2
    exit 1
  fi
  echo "▶ 回滚迁移：$version"
  # 外层事务把「down DDL」与「删账本行」绑成原子：回滚与销账一起成败，账本始终反映真实 schema 状态。
  {
    echo "BEGIN;"
    cat "$down"
    printf "\nDELETE FROM nm_meta.schema_migrations WHERE version = '%s';\nCOMMIT;\n" "$version"
  } | run_sql
done
echo "✓ 已回滚 ${#versions[@]} 个迁移（账本已同步清除）"
