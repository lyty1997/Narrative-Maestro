#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：准备测试数据库与角色后运行真实 PostgreSQL 集成测试。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
env_file="$ROOT_DIR/.env"
set -a
if [[ "${NM_TEST_GLOBAL_CONNECTION_LIMIT:-}" == 1 && -n "${NM_TEST_CAPACITY_ENV_FILE:-}" ]]; then
  source_private_env_file "$NM_TEST_CAPACITY_ENV_FILE"
else
  ensure_private_env_file "$env_file" "$ROOT_DIR/.env.example"
  # shellcheck disable=SC1091
  . "$env_file"
fi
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

exec node --experimental-transform-types "$ROOT_DIR/scripts/test-db-runner.ts" "$@"
