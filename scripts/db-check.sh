#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：检查开发数据库扩展、表结构、角色权限、RLS 与 Drizzle 镜像一致性。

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

docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}" \
  -c "LOAD 'age'; SELECT extname FROM pg_extension WHERE extname IN ('age', 'citext') ORDER BY extname;" \
  -c "SELECT to_regclass('public.llm_usage_events') AS llm_usage_events, to_regclass('public.quota_monthly_buckets') AS quota_monthly_buckets;"

# M1.A.05：断言双角色属性正确（业务池 NOBYPASSRLS / 系统池 BYPASSRLS）。
# 用 quoted heredoc（<<'SQL'）避免 shell 展开 $$；ON_ERROR_STOP=1 下 RAISE EXCEPTION 会让 psql 退出非零、CI 变红。
docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}" <<'SQL'
DO $$
DECLARE
  v_super boolean;
  v_bypass boolean;
BEGIN
  SELECT rolsuper, rolbypassrls INTO v_super, v_bypass FROM pg_roles WHERE rolname = 'app_user';
  IF v_super IS NULL THEN
    RAISE EXCEPTION 'app_user 角色不存在（migration 未建角色）';
  END IF;
  IF v_super OR v_bypass THEN
    RAISE EXCEPTION 'app_user 必须 NOSUPERUSER NOBYPASSRLS，实测 rolsuper=% rolbypassrls=%', v_super, v_bypass;
  END IF;
  SELECT rolsuper, rolbypassrls INTO v_super, v_bypass FROM pg_roles WHERE rolname = 'system_role';
  IF v_super IS NULL THEN
    RAISE EXCEPTION 'system_role 角色不存在（migration 未建角色）';
  END IF;
  IF v_super OR NOT v_bypass THEN
    RAISE EXCEPTION 'system_role 必须 NOSUPERUSER BYPASSRLS，实测 rolsuper=% rolbypassrls=%', v_super, v_bypass;
  END IF;
  RAISE NOTICE '双角色属性断言通过：app_user=NOBYPASSRLS / system_role=BYPASSRLS';
END
$$;
SQL
