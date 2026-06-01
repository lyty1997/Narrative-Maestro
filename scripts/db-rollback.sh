#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  cp .env.example .env
fi

set -a
# shellcheck disable=SC1091
. ./.env
set +a

docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}" \
  < packages/core/migrations/0001_business_foundation.down.sql
