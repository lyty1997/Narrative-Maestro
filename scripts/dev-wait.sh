#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：等待本地开发依赖达到可用状态并报告超时故障。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

containers=(
  "narrative-maestro-postgres"
  "narrative-maestro-valkey"
  "narrative-maestro-gitea"
  "narrative-maestro-maildev"
)

deadline=$((SECONDS + 180))

while (( SECONDS < deadline )); do
  all_ready=true
  for container in "${containers[@]}"; do
    status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container" 2>/dev/null || true)"
    if [[ "$status" != "healthy" && "$status" != "running" ]]; then
      all_ready=false
      break
    fi
  done

  if [[ "$all_ready" == "true" ]]; then
    docker compose --env-file .env -f deploy/docker-compose.dev.yml ps
    exit 0
  fi

  sleep 3
done

docker compose --env-file .env -f deploy/docker-compose.dev.yml ps || true
echo "Timed out waiting for local dev services to become healthy." >&2
exit 1
