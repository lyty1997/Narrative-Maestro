#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：确认目标开发库已有必需扩展、用量与配额表，并核对双角色权限。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

set -a
source_private_env_file ./.env
set +a

# 角色是集群级的，LOAD 也只证明动态库可加载。即使相邻业务库已初始化，指向空库仍必须失败。
docker compose --env-file .env -f deploy/docker-compose.dev.yml exec -T postgres \
  psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-narrative}" -d "${POSTGRES_DB:-narrative_maestro}" <<'SQL'
LOAD 'age';
DO $$
DECLARE
  v_super boolean;
  v_bypass boolean;
BEGIN
  IF (SELECT count(*) FROM pg_extension WHERE extname IN ('age', 'citext')) <> 2 THEN
    RAISE EXCEPTION '目标库 % 缺少 age 或 citext 扩展，请核对目标与迁移记录', current_database();
  END IF;
  IF (SELECT count(*) FROM pg_tables WHERE schemaname = 'public'
      AND tablename IN ('llm_usage_events', 'quota_monthly_buckets')) <> 2 THEN
    RAISE EXCEPTION '目标库 % 缺少用量或配额表，请核对目标与迁移记录', current_database();
  END IF;
  RAISE NOTICE '目标库 % 的 age、citext、用量和配额表检查通过', current_database();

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
