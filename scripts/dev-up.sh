#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：准备安全环境文件并启动本地开发依赖服务。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

docker compose --env-file .env -f deploy/docker-compose.dev.yml up -d postgres valkey gitea maildev
docker compose --env-file .env -f deploy/docker-compose.dev.yml ps

# Gitea bootstrap（幂等）：建 admin + 平台 token + 承载 org，并把 token 写回本机 .env。
# 放在 compose up 之后；脚本内部自带健康等待，故这里不额外 sleep。
echo
echo "Bootstrapping Gitea (admin / token / org)…"
"$ROOT_DIR/scripts/gitea-init.sh"

echo
echo "Dev services are starting. Run 'pnpm db:check' after health checks settle."
