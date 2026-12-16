#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：重置本地开发服务及其持久化数据并重新初始化环境。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

# 只用于本地开发：删除 compose volumes，相当于把 PG / Valkey / Gitea 的本地磁盘清空。
docker compose --env-file .env -f deploy/docker-compose.dev.yml down -v --remove-orphans
echo "Local dev services and volumes have been removed."
echo "已保留 .env。确认本地 Gitea 数据卷已删除后，清空 GITEA_ADMIN_TOKEN 的值再启动。详见 README。"
