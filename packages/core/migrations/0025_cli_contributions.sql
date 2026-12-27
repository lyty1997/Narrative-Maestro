-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：在同一授权及依据下追加外部结果，限制访问范围并按操作号去重。

CREATE TABLE public.cli_contributions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  basis_id uuid NOT NULL,
  operation_id uuid NOT NULL CHECK (operation_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]'),
  kind text NOT NULL CHECK (kind IN ('discussion','draft','review_note')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500000 AND body ~ '[^[:space:]]'),
  source text NOT NULL CHECK (source='external_cli'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,user_id,project_id,grant_id,basis_id)
    REFERENCES public.cli_grants(tenant_id,user_id,project_id,id,basis_id),
  UNIQUE (grant_id,operation_id)
);
-- 原章只从不可更新的授权范围获取，避免冗余列与原授权产生歧义。
CREATE INDEX cli_contributions_owner_idx ON public.cli_contributions (tenant_id,user_id,project_id,id DESC);
ALTER TABLE public.cli_contributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_contributions FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_contributions_owner ON public.cli_contributions
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY cli_contributions_allowed ON public.cli_contributions AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (
    SELECT FROM public.cli_grants g
    WHERE g.id=cli_contributions.grant_id AND cli_contributions.kind=ANY(g.allowed) AND g.revoked_at IS NULL
      AND g.expires_at > clock_timestamp() AND public.cli_session_deadline(g.session_digest) IS NOT NULL
  ));
REVOKE ALL ON public.cli_contributions FROM app_user, system_role;
GRANT SELECT, INSERT ON public.cli_contributions TO app_user;
