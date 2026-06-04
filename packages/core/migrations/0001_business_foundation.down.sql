DROP TRIGGER IF EXISTS llm_usage_events_no_update ON llm_usage_events;
DROP FUNCTION IF EXISTS prevent_llm_usage_events_update();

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
