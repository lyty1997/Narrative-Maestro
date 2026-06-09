#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  cp .env.example .env
fi

# source .env → APP_DATABASE_URL / SYSTEM_DATABASE_URL 进入 process.env，供集成测试连真 PG。
# 前置条件：docker PG 已起 + db:migrate + db:roles 已跑（CI database job 顺序保证）。
set -a
# shellcheck disable=SC1091
. ./.env
set +a

npx vitest run --config vitest.db.config.ts
