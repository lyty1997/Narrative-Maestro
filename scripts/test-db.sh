#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：准备测试数据库与角色后运行真实 PostgreSQL 集成测试。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

# source .env → APP_DATABASE_URL / SYSTEM_DATABASE_URL 进入 process.env，供集成测试连真 PG。
# 前置条件：docker PG 已起 + db:migrate + db:roles 已跑（CI database job 顺序保证）。
set -a
# shellcheck disable=SC1091
. ./.env
set +a

# pnpm 在 `pnpm test:db -- <filter>` 中保留分隔符；Vitest 的选集参数需放在分隔符之前。
if [[ "${1:-}" == "--" ]]; then
  shift
fi

if [[ "${NM_DB_TEST_CANONICAL:-0}" == "1" ]]; then
  if [[ "${CI:-}" != "true" || "${GITHUB_ACTIONS:-}" != "true" ]]; then
    echo "✗ 原始角色测试只允许 CI 的独立 runner 执行。" >&2
    exit 1
  fi
  exec npx vitest run --config vitest.db.config.ts "$@"
fi

exec node --import "$ROOT_DIR/apps/api/node_modules/tsx/dist/loader.mjs" "$ROOT_DIR/scripts/test-db-runner.ts" "$@"
