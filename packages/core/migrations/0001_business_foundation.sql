-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：创建 M1 业务基础表、租户边界、事件与用量数据结构。

-- Narrative Maestro M1 business foundation.
-- 这份 migration 先固定最难回头改的业务地基：认证表、租户边界、作品/章节、LLM 用量流水和月度配额桶。

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS age;

CREATE TYPE tenant_role AS ENUM ('owner');
-- project_status 的取值必须与契约真相源 m1-api-contract.md §8.1 的 ProjectStatus 完全一致
-- （含 ALLOWED_PROJECT_TRANSITIONS / PROJECT_INITIAL_STATES）。A.05 落 Drizzle enum 时补一条
-- 「Drizzle enum == 本 migration enum == 契约 ProjectStatus」自动一致性测试，防跨层再漂。
CREATE TYPE project_status AS ENUM (
  'INSPIRATION',
  'OUTLINE',
  'RULES',
  'KNOWLEDGE_GRAPH',
  'WRITING',
  'COMPLETED',
  'ONBOARDING',
  'IMPORT_ANALYSIS'
);
CREATE TYPE guidance_level AS ENUM ('guided', 'balanced', 'autonomous');
CREATE TYPE chapter_status AS ENUM ('BACKLOG', 'DRAFTING', 'REVIEWING', 'USER_REVIEW', 'APPROVED', 'REVISING', 'BLOCKED');
CREATE TYPE draft_substate AS ENUM ('streaming', 'paused', 'done');
CREATE TYPE llm_call_status AS ENUM ('succeeded', 'failed', 'partial_failed');
CREATE TYPE quota_scope AS ENUM ('user', 'project');
CREATE TYPE currency_code AS ENUM ('CNY');
CREATE TYPE idempotency_status AS ENUM ('processing', 'succeeded', 'failed_retryable', 'failed_final');

-- NextAuth / Auth.js 兼容表。认证生命周期交给成熟方案，业务只消费登录后的 user_id。
CREATE TABLE users (
  id uuid PRIMARY KEY,
  name text,
  email citext NOT NULL UNIQUE,
  email_verified timestamptz,
  image text,
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL,
  provider text NOT NULL,
  provider_account_id text NOT NULL,
  refresh_token text,
  access_token text,
  expires_at integer,
  token_type text,
  scope text,
  id_token text,
  session_state text,
  PRIMARY KEY (provider, provider_account_id)
);
CREATE INDEX accounts_user_id_idx ON accounts(user_id);

CREATE TABLE sessions (
  session_token text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires timestamptz NOT NULL
);
CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_expires_idx ON sessions(expires);

CREATE TABLE verification_tokens (
  identifier text NOT NULL,
  token text NOT NULL,
  expires timestamptz NOT NULL,
  PRIMARY KEY (identifier, token),
  UNIQUE (token)
);

CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  plan text NOT NULL DEFAULT 'free',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenant_members (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role tenant_role NOT NULL DEFAULT 'owner',
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX tenant_members_user_id_tenant_id_idx ON tenant_members(user_id, tenant_id);
-- 一个 user 只能有一个 owner tenant：默认 tenant bootstrap 幂等的 DB 兜底（配合 §5.3 BYPASSRLS 系统事务）。
-- M1 role enum 仅 'owner'，本 partial unique 即「每 user 至多一个 owner membership」；Phase 2 多租户时 user 仍可作非 owner 加入他租户。
CREATE UNIQUE INDEX tenant_members_one_owner_per_user_idx ON tenant_members(user_id) WHERE role = 'owner';

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  -- 核心业务链 FK 用 RESTRICT（data-model §584：禁用户请求触发 cascade 物理删除；hard purge 走受控 maintenance job）。
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  title text NOT NULL,
  template_id text NOT NULL,
  status project_status NOT NULL DEFAULT 'INSPIRATION',
  guidance_level guidance_level NOT NULL DEFAULT 'balanced',
  auto_advance boolean NOT NULL DEFAULT false,
  model_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  style_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  monthly_cost_limit_microunits bigint NOT NULL DEFAULT 30000000,
  currency currency_code NOT NULL DEFAULT 'CNY',
  git_repo_path text NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX projects_tenant_title_active_idx ON projects(tenant_id, title) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX projects_git_repo_path_idx ON projects(git_repo_path);
CREATE INDEX projects_tenant_updated_idx ON projects(tenant_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX projects_tenant_status_updated_idx ON projects(tenant_id, status, updated_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE chapters (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  -- volume_id：章节所属卷（data-model.md chapters）。volumes 表 M1 暂未建，先建可空列、不加 FK；
  -- volumes 落地后再 ALTER TABLE ADD CONSTRAINT 补 FK。M1 一般为 NULL。
  volume_id uuid,
  chapter_number integer NOT NULL CHECK (chapter_number > 0),
  title text NOT NULL,
  status chapter_status NOT NULL DEFAULT 'BACKLOG',
  draft_substate draft_substate,
  git_ref text,
  -- story_arc_id：章节所属故事弧（data-model.md chapters §1.1）。story_arcs 表 M1 未建，先建可空列、不加 FK；
  -- story_arcs 落地后再 ALTER TABLE ADD CONSTRAINT 补 FK。M1 一般为 NULL。
  story_arc_id uuid,
  -- summary：章节摘要（data-model.md chapters §1.1）。创建时 NULL，由后续上下文/Agent 流程回填。
  summary text,
  draft_content_temp text,
  -- draft_revision：草稿乐观锁版本号，NOT NULL DEFAULT 1（计数器初值 1，首存即有可比版本，无需 null 特判）。
  -- 「无草稿」由 has_unpublished_draft / draft_content_temp IS NULL 表示；与主行 revision 分离，避免高频草稿 PATCH 影响主行。
  draft_revision integer NOT NULL DEFAULT 1,
  draft_session_id uuid,
  draft_updated_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- chapter_number 全局唯一（**全量、含软删行**，刻意不加 WHERE deleted_at IS NULL）——号永不复用（code review #2）：
-- ① 章节正文按号拼 git 路径 chapters/v01/chNNN.md（chapter-publish-spec D8）；② rules 经 rules.chapter_number 关联章节。
-- 若沿用「部分唯一索引（仅活跃行）」，软删一个章节后其号被新章节复用 → 新章节在 git 路径上撞旧章节历史正文（content_hash
-- 误判/changeSize 错算/已删正文经 diff 复现），rules 关联也会从旧章节静默错指到新章节。改全量唯一根治：号一旦用过永不释放。
-- 代价：软删（M1 未接通）后该号不可回收，留待软删功能配套硬删 / renumber 设计。
CREATE UNIQUE INDEX chapters_tenant_project_number_idx ON chapters(tenant_id, project_id, chapter_number);
CREATE INDEX chapters_tenant_project_status_idx ON chapters(tenant_id, project_id, status, chapter_number) WHERE deleted_at IS NULL;

CREATE TABLE chapter_versions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  chapter_id uuid NOT NULL REFERENCES chapters(id) ON DELETE RESTRICT,
  git_ref text NOT NULL,
  source text NOT NULL,
  note text,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX chapter_versions_git_ref_idx ON chapter_versions(tenant_id, project_id, chapter_id, git_ref);

-- event_store：不可变事件流（版本与审计底座）。物理 schema 见 eventstore-spec.md §3.1，索引/约束见 data-model.md §6.2。
-- §7.2 硬约束：append 必须与业务表写入在同一 PG 事务，故 event_store 与业务表同库同 migration。
-- actor_type 按 spec §3.1 用 text（7 种 actor，Phase 2 会加新 Agent 类型，刻意不收敛成 PG enum）。
-- entity_ref 用 jsonb 存 { kind, id }；stream_id 默认由 entity_ref 规范化得到（如 'chapter:<id>'）。
CREATE TABLE event_store (
  event_id uuid PRIMARY KEY,
  -- event_store 永不删除（data-model §584）：tenant/project FK 用 RESTRICT，杜绝 cascade 删审计流。
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  stream_id text NOT NULL,
  stream_revision integer NOT NULL,
  kind text NOT NULL,
  kind_version integer NOT NULL DEFAULT 1,
  actor_type text,
  actor_id uuid,
  entity_ref jsonb,
  payload jsonb NOT NULL,
  cause_event_id uuid REFERENCES event_store(event_id),
  git_ref text,
  trace_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- 同一 stream 内 revision 单调唯一（append 内 advisory_xact_lock + MAX+1 分配，见 eventstore-spec §9.1）。
CREATE UNIQUE INDEX event_store_stream_revision_idx ON event_store(tenant_id, project_id, stream_id, stream_revision);
CREATE INDEX event_store_tenant_project_created_idx ON event_store(tenant_id, project_id, created_at DESC, event_id DESC);
CREATE INDEX event_store_tenant_project_kind_created_idx ON event_store(tenant_id, project_id, kind, created_at DESC, event_id DESC);
CREATE INDEX event_store_cause_idx ON event_store(tenant_id, cause_event_id);
CREATE INDEX event_store_trace_idx ON event_store(tenant_id, trace_id, created_at DESC);

CREATE TABLE llm_usage_events (
  id uuid PRIMARY KEY,
  -- 审计流水永不删除（append-only 触发器拦改 / 删）：tenant FK 用 RESTRICT，与 event_store / chapter_versions 一致。
  -- 原 CASCADE 与触发器自相矛盾——删 tenant 本想级联删流水，但触发器拦删 → 抛误导性「append-only」错；
  -- RESTRICT 让删 tenant 直接、明确地被有流水挡住（hard purge 走受控 maintenance，非用户路径）。
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id),
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  chapter_id uuid REFERENCES chapters(id) ON DELETE SET NULL,
  -- call_id：本次 provider 调用唯一 ID；task_id：Orchestrator 任务边界 ID（Layer C）。审计可追溯到具体调用/任务（review G1）。
  call_id text NOT NULL,
  task_id text NOT NULL,
  task_kind text NOT NULL,
  provider text NOT NULL,
  model_requested text NOT NULL,
  model_used text NOT NULL,
  status llm_call_status NOT NULL,
  -- is_byok：本次是否走用户自带 key；M1 BYOK 不开放给用户、恒 false（Phase 2 计费归属预留，review G1）。
  is_byok boolean NOT NULL DEFAULT false,
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_hit_tokens integer NOT NULL DEFAULT 0 CHECK (cache_hit_tokens >= 0),
  cache_creation_tokens integer NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
  cost_microunits bigint NOT NULL DEFAULT 0 CHECK (cost_microunits >= 0),
  currency currency_code NOT NULL DEFAULT 'CNY',
  trace_id text NOT NULL,
  error_code text,
  period_month date NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX llm_usage_user_month_idx ON llm_usage_events(tenant_id, user_id, period_month, occurred_at DESC, id DESC);
CREATE INDEX llm_usage_project_month_idx ON llm_usage_events(tenant_id, project_id, period_month, occurred_at DESC, id DESC);
CREATE INDEX llm_usage_trace_idx ON llm_usage_events(tenant_id, trace_id, occurred_at DESC);

CREATE TABLE quota_monthly_buckets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  scope quota_scope NOT NULL,
  period_month date NOT NULL,
  input_tokens_consumed integer NOT NULL DEFAULT 0 CHECK (input_tokens_consumed >= 0),
  output_tokens_consumed integer NOT NULL DEFAULT 0 CHECK (output_tokens_consumed >= 0),
  cache_hit_tokens_consumed integer NOT NULL DEFAULT 0 CHECK (cache_hit_tokens_consumed >= 0),
  cache_creation_tokens_consumed integer NOT NULL DEFAULT 0 CHECK (cache_creation_tokens_consumed >= 0),
  cost_consumed_microunits bigint NOT NULL DEFAULT 0 CHECK (cost_consumed_microunits >= 0),
  currency currency_code NOT NULL DEFAULT 'CNY',
  token_limit_input integer,
  token_limit_output integer,
  cost_limit_microunits bigint,
  warn_threshold_reached boolean NOT NULL DEFAULT false,
  hard_limit_reached boolean NOT NULL DEFAULT false,
  recomputed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- scope 与 project_id 必须严格对应：'project' 必带 project_id、'user' 必为 NULL，
  -- 否则唯一索引里 coalesce(project_id, 零 uuid) 会产生语义歧义的桶。
  CONSTRAINT quota_scope_project_match CHECK ((scope = 'project') = (project_id IS NOT NULL))
);
CREATE UNIQUE INDEX quota_monthly_bucket_unique_idx
  ON quota_monthly_buckets(
    tenant_id,
    user_id,
    scope,
    period_month,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

CREATE TABLE idempotency_keys (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  -- operation_type 是传输无关的业务操作标识（如 project.create / chapter.publish），
  -- 替代旧的 method + route_scope，避免把 HTTP 概念绑进幂等身份；详见 m1-api-contract §1.3b。
  operation_type text NOT NULL CHECK (char_length(operation_type) BETWEEN 1 AND 64),
  -- idempotency_key 格式 <scope>:<uuidv7>（scope 须等于 operation_type）；用结构正则替代脆弱的长度魔数（旧 39 下界算偏）。
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) <= 128
           AND idempotency_key ~ '^[a-z][a-z0-9_.]*:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'),
  request_hash char(64) NOT NULL,
  status idempotency_status NOT NULL,
  response_status integer CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_body jsonb,
  resource_type text,
  resource_id uuid,
  error_code text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idempotency_keys_scope_unique_idx
  ON idempotency_keys(tenant_id, user_id, operation_type, idempotency_key);
CREATE INDEX idempotency_keys_tenant_user_status_idx
  ON idempotency_keys(tenant_id, user_id, status, updated_at DESC);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys(expires_at);

-- append-only 守护：三张「永不删除」表——llm_usage_events（计量流水）/ event_store（事件审计，data-model §584「永不删除」的版本单一真相源）/
-- chapter_versions（章节版本台账）——的 UPDATE/DELETE 一律由触发器硬拒。这是双兜底中「触发器」这一层：
-- app_user 靠不授 UPDATE/DELETE 权限挡住，但 system_role（BYPASSRLS + 全量 DML 授权）只能靠触发器挡——
-- BYPASSRLS 只跳过 RLS policy，不跳过 BEFORE 触发器，故维护脚本/裸 SQL 也删不动审计与版本台账。TG_TABLE_NAME 让报错带具体表名。
CREATE OR REPLACE FUNCTION prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER llm_usage_events_no_update
BEFORE UPDATE OR DELETE ON llm_usage_events
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

CREATE TRIGGER event_store_no_update
BEFORE UPDATE OR DELETE ON event_store
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

CREATE TRIGGER chapter_versions_no_update
BEFORE UPDATE OR DELETE ON chapter_versions
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

-- RLS 是数据库层兜底，类似内核态访问控制；service 层仍必须显式传 TenantContext。
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenants_current ON tenants
  USING (id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_members_current ON tenant_members
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY projects_current ON projects
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE chapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE chapters FORCE ROW LEVEL SECURITY;
CREATE POLICY chapters_current ON chapters
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE chapter_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chapter_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY chapter_versions_current ON chapter_versions
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE event_store ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_store FORCE ROW LEVEL SECURITY;
CREATE POLICY event_store_current ON event_store
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE llm_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY llm_usage_events_current ON llm_usage_events
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE quota_monthly_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE quota_monthly_buckets FORCE ROW LEVEL SECURITY;
CREATE POLICY quota_monthly_buckets_current ON quota_monthly_buckets
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_keys_current ON idempotency_keys
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

-- ── M1.A.05 双角色：把「绕过 RLS 的能力」做成物理隔离（真相源 repository-and-transaction-contract §5.3 + data-model §7.4）──
-- 为什么要两个角色：业务连接（app_user，NOBYPASSRLS）下 FORCE RLS 真生效，跨租户读写会被 PG 直接拒绝；
--   系统连接（system_role，BYPASSRLS）只用于「登录期 bootstrap / 维护 / 测试 fixture」——那时还没有 tenantId，
--   无法靠 RLS 按 user_id 查 membership。两个物理 role 让「业务以超级权限裸奔」从「编码纪律」升级为「不可能」。
--   类比：app_user 是普通用户态进程（受页表/权限约束），system_role 是内核态（可越权，但仅限受控的引导/维护路径）。
-- 角色在 migration 内建（只含结构 + 授权，无密码，可安全入库）；LOGIN + 密码由 scripts/db-roles.sh 从环境变量注入。
-- 幂等：CREATE 包在 DO 块按 pg_roles 判存；安全关键属性用 ALTER ROLE 每次无条件拉正（但绝不碰 LOGIN/密码）；GRANT 本身可重复执行。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'system_role') THEN
    CREATE ROLE system_role NOLOGIN;
  END IF;
END
$$;

-- 安全关键属性幂等强制：每次 migrate 都把属性拉回正确值（哪怕角色由旧版本创建过）。
-- 刻意不在此处 ALTER LOGIN / PASSWORD —— 登录能力与密码是 db-roles.sh 的职责，避免被 migrate 清掉。
ALTER ROLE app_user    NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE system_role NOSUPERUSER   BYPASSRLS NOCREATEDB NOCREATEROLE;

-- schema 使用权（PG15+ public schema 默认 ACL 收紧，显式授予更稳）。
GRANT USAGE ON SCHEMA public TO app_user, system_role;

-- app_user（业务池，最小授权 + append-only 双重防线）：
--   · users：仅读（请求期读取当前用户基本信息）。
--   · tenants / tenant_members：仅读（写入＝bootstrap，归 system_role）。
--   · projects / chapters：读 + 增 + 改（软删＝UPDATE deleted_at，无物理 DELETE）。
--   · chapter_versions / event_store / llm_usage_events：仅 读 + 追加（append-only，不授 UPDATE/DELETE，与触发器双重兜底）。
--   · quota_monthly_buckets / idempotency_keys：读 + 增 + 改（upsert 累加 / 幂等状态机）。
GRANT SELECT                 ON users                                          TO app_user;
GRANT SELECT                 ON tenants, tenant_members                        TO app_user;
GRANT SELECT, INSERT, UPDATE ON projects, chapters                             TO app_user;
GRANT SELECT, INSERT         ON chapter_versions, event_store, llm_usage_events TO app_user;
GRANT SELECT, INSERT, UPDATE ON quota_monthly_buckets, idempotency_keys        TO app_user;

-- system_role（系统池，bootstrap / 维护 / fixture）：全量 DML（含 auth 表与全部业务表）。BYPASSRLS 已使其无视 RLS。
-- 注意：llm_usage_events / event_store / chapter_versions 的 append-only 触发器对 system_role 同样生效——BYPASSRLS 跳过 RLS policy 但不跳过 BEFORE 触发器，故 append-only 是连系统池也无法绕过的绝对约束。
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO system_role;

-- 默认权限：未来 migration 新建的表自动授予——system_role 全量、app_user 仅读（写权限随新表显式 GRANT，保持最小授权）。
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO system_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO app_user;
