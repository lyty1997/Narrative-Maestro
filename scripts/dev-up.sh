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

echo
echo "Dev services are starting. Run 'pnpm db:check' after health checks settle."
