#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  cp .env.example .env
fi

# 只用于本地开发：删除 compose volumes，相当于把 PG / Valkey / Gitea 的本地磁盘清空。
docker compose --env-file .env -f deploy/docker-compose.dev.yml down -v --remove-orphans
echo "Local dev services and volumes have been removed."
