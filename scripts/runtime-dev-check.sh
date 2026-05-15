#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

profile="${1:-smoke}"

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
