#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：校验真实 Valkey 内存策略并运行短租约集成测试。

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

COMPOSE=(docker compose --env-file .env -f deploy/docker-compose.dev.yml)
policy="$("${COMPOSE[@]}" exec -T valkey valkey-cli --raw CONFIG GET maxmemory-policy | tail -n 1 | tr -d '\r')"
maxmemory="$("${COMPOSE[@]}" exec -T valkey valkey-cli --raw CONFIG GET maxmemory | tail -n 1 | tr -d '\r')"
if [[ "$policy" != "noeviction" ]]; then
  echo "Valkey maxmemory-policy 期望 noeviction，实际：$policy" >&2
  exit 1
fi
if [[ "$maxmemory" != "100663296" ]]; then
  echo "Valkey maxmemory 期望 96mb（100663296 bytes），实际：$maxmemory" >&2
  exit 1
fi

pnpm exec vitest run --config vitest.valkey.config.ts
