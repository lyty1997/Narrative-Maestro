#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

profile="${1:-smoke}"

# 加载 dev 环境（APP_DATABASE_URL / SYSTEM_DATABASE_URL 等）：apps/api server 启动要连双池 + 断言角色，
# 缺这些 env 直接 ZodError 退出、/healthz 永不就绪。与 db 脚本同款 set -a 自动导出，使 pnpm dev 的子进程
# （tsx → server.ts）能读到。需有 .env 且其指向的 PG 已起、已 migrate + db:roles（CI 的 database job 满足）。
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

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
