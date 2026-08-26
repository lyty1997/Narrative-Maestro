-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚 M1 业务基础数据库对象与相关函数。

DO $migration_0001_triggers$
BEGIN
  IF to_regclass('public.chapter_versions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS chapter_versions_no_update ON chapter_versions;
  END IF;
  IF to_regclass('public.event_store') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS event_store_no_update ON event_store;
  END IF;
  IF to_regclass('public.llm_usage_events') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS llm_usage_events_no_update ON llm_usage_events;
  END IF;
END
$migration_0001_triggers$;
DROP FUNCTION IF EXISTS prevent_append_only_mutation();

DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS event_store;
DROP TABLE IF EXISTS quota_monthly_buckets;
DROP TABLE IF EXISTS llm_usage_events;
DROP TABLE IF EXISTS chapter_versions;
DROP TABLE IF EXISTS chapters;
DROP TABLE IF EXISTS projects;
DROP TABLE IF EXISTS tenant_members;
DROP TABLE IF EXISTS tenants;
DROP TABLE IF EXISTS verification_tokens;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS accounts;
DROP TABLE IF EXISTS users;

DROP TYPE IF EXISTS quota_scope;
DROP TYPE IF EXISTS idempotency_status;
DROP TYPE IF EXISTS currency_code;
DROP TYPE IF EXISTS llm_call_status;
DROP TYPE IF EXISTS draft_substate;
DROP TYPE IF EXISTS chapter_status;
DROP TYPE IF EXISTS guidance_level;
DROP TYPE IF EXISTS project_status;
DROP TYPE IF EXISTS tenant_role;

-- ── 回收 M1.A.05 双角色（与 0001 up 对称；幂等）──
-- 业务表已在上方 DROP（表级授权随之消失）；这里先撤「默认权限」与 schema 授权，解除 pg_default_acl 依赖，再 DROP ROLE。
-- 包在 DO 块按 pg_roles 判存，使 down 可空跑（角色不存在时静默跳过），也让 CI 的 rollback→migrate 循环干净往返。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM app_user;
    REVOKE ALL ON SCHEMA public FROM app_user;
    DROP ROLE app_user;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'system_role') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM system_role;
    REVOKE ALL ON SCHEMA public FROM system_role;
    DROP ROLE system_role;
  END IF;
END
$$;
