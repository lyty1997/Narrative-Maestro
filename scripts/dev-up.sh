#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

docker compose --env-file .env -f deploy/docker-compose.dev.yml up -d postgres valkey gitea maildev
docker compose --env-file .env -f deploy/docker-compose.dev.yml ps

# Gitea bootstrap（幂等）：建 admin + 平台 token + 承载 org，并把 token 写回本机 .env。
# 放在 compose up 之后；脚本内部自带健康等待，故这里不额外 sleep。
echo
echo "Bootstrapping Gitea (admin / token / org)…"
"$ROOT_DIR/scripts/gitea-init.sh"

echo
echo "Dev services are starting. Run 'pnpm db:check' after health checks settle."
