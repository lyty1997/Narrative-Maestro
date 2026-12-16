-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：限定单书配对的唯一摘要、原会话、签发人和不可扩张的授权范围。

CREATE TABLE public.cli_grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id),
  project_id uuid NOT NULL,
  chapter_id uuid,
  pair_code text NOT NULL UNIQUE CHECK (pair_code ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  basis_id uuid NOT NULL UNIQUE,
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 4000 AND question ~ '[^[:space:]]'),
  materials jsonb NOT NULL CHECK (jsonb_typeof(materials) = 'array' AND jsonb_array_length(materials) <= 16),
  target jsonb,
  allowed text[] NOT NULL CHECK (allowed <@ ARRAY['discussion','draft','review_note']::text[]),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT cli_grants_lifetime CHECK (expires_at > created_at AND expires_at <= created_at + interval '60 minutes'),
  CONSTRAINT cli_grants_target CHECK (
    (chapter_id IS NULL AND target IS NULL AND NOT (allowed && ARRAY['draft','review_note']::text[]))
    OR (chapter_id IS NOT NULL AND target IS NOT NULL AND jsonb_typeof(target)='object')
  ),
  FOREIGN KEY (tenant_id, project_id) REFERENCES public.projects(tenant_id,id),
  FOREIGN KEY (tenant_id, project_id, chapter_id) REFERENCES public.chapters(tenant_id,project_id,id),
  UNIQUE (tenant_id,user_id,project_id,id,basis_id)
);
CREATE INDEX cli_grants_owner_idx ON public.cli_grants (tenant_id,user_id,project_id,id DESC);
ALTER TABLE public.cli_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_grants_owner ON public.cli_grants
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY cli_grants_stop ON public.cli_grants AS RESTRICTIVE FOR UPDATE
  USING (revoked_at IS NULL) WITH CHECK (revoked_at IS NOT NULL);
REVOKE ALL ON public.cli_grants FROM app_user, system_role;
GRANT SELECT, INSERT, UPDATE(revoked_at) ON public.cli_grants TO app_user;

-- 租户未解析时，系统池仅可按配对摘要取得身份。后续仍须在租户内锁定授权并再验登录。
CREATE FUNCTION public.cli_principal(digest text)
RETURNS TABLE (tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.tenant_id,g.user_id FROM public.cli_grants g
    WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
$fn$;
REVOKE ALL ON FUNCTION public.cli_principal(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cli_principal(text) TO system_role;

-- app_user 无权读 sessions。仅返回当前作者的有效期限；共享锁使登出与本次裁决有明确先后。
CREATE FUNCTION public.cli_session_deadline(digest text)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN deadline > clock_timestamp() THEN deadline END FROM (
  SELECT s.expires AS deadline
  FROM public.sessions s JOIN public.tenant_members m ON m.user_id=s.user_id
  WHERE m.tenant_id=current_setting('app.tenant_id',true)::uuid
    AND s.user_id=current_setting('app.user_id',true)::uuid AND m.role='owner'
    AND encode(sha256(convert_to(s.session_token,'UTF8')),'hex')=digest
    AND s.expires > clock_timestamp()
  FOR SHARE OF s,m
  ) AS locked_session
$fn$;
REVOKE ALL ON FUNCTION public.cli_session_deadline(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cli_session_deadline(text) TO app_user;
