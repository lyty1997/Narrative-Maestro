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
  -c "LOAD 'age'; SELECT extname FROM pg_extension WHERE extname IN ('age', 'citext') ORDER BY extname;" \
  -c "SELECT to_regclass('public.llm_usage_events') AS llm_usage_events, to_regclass('public.quota_monthly_buckets') AS quota_monthly_buckets;"
