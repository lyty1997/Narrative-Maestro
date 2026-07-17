#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：创建并校准应用与系统数据库角色及其登录凭据。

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

# M1.A.05：给 migration 建好的 NOLOGIN 双角色注入 LOGIN + 密码（密码只从环境变量来，绝不写进 migration SQL）。
# 缺密码即报错退出，避免用空密码把角色配成可匿名登录的口子。
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD 未设置（见 .env.example）}"
: "${SYSTEM_DB_PASSWORD:?SYSTEM_DB_PASSWORD 未设置（见 .env.example）}"

# 用 psql 变量 :'app_pw' 注入——psql 会按 SQL 字符串字面量安全引用，杜绝密码里特殊字符导致的拼接/注入问题。
# quoted heredoc（<<'SQL'）避免 shell 展开 :'...'；-v 在命令行定义变量，对 stdin 脚本同样可见。
docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}" \
  -v app_pw="$APP_DB_PASSWORD" -v system_pw="$SYSTEM_DB_PASSWORD" <<'SQL'
ALTER ROLE app_user    LOGIN PASSWORD :'app_pw';
ALTER ROLE system_role LOGIN PASSWORD :'system_pw';
SQL

echo "Applied LOGIN + password to app_user / system_role."
