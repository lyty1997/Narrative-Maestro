#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：编排开发服务启动、迁移和运行时 smoke、stability 或 load 检查。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

profile="${1:-smoke}"

# 加载 dev 环境（APP_DATABASE_URL / SYSTEM_DATABASE_URL 等）：apps/api server 启动要连双池 + 断言角色，
# 缺这些 env 直接 ZodError 退出、/healthz 永不就绪。与 db 脚本（dev-up/db-migrate/db-roles/test-db）完全同范式：
# .env 不存在则从 .env.example 兜底，再 set -a 无条件 source —— 这样单独跑 `pnpm test:runtime`（未先跑
# dev:services）也能自愈，而不是「存在才 source」时静默跳过、server 缺 env 起不来。前提仍是其指向的 PG
# 已起 + migrate + db:roles（CI database job 顺序保证）。
# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"
set -a
# shellcheck disable=SC1091
. ./.env
set +a

pnpm dev > /tmp/narrative-maestro-runtime-dev.log 2>&1 &
dev_pid=$!

cleanup() {
  kill "$dev_pid" 2>/dev/null || true
  wait "$dev_pid" 2>/dev/null || true
}
trap cleanup EXIT

deadline=$((SECONDS + 90))
until curl --noproxy '*' -fsS http://127.0.0.1:3002/healthz >/dev/null 2>&1 \
  && curl --noproxy '*' -fsS http://127.0.0.1:3000 >/dev/null 2>&1; do
  if (( SECONDS >= deadline )); then
    cat /tmp/narrative-maestro-runtime-dev.log >&2 || true
    echo "Timed out waiting for API/Web dev servers." >&2
    exit 1
  fi
  sleep 2
done

node scripts/runtime-check.mjs --profile "$profile"
