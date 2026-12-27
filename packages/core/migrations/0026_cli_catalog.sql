-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：固定一次授权可检索的作品集合，并让单书和书目共用不可重复使用的配对摘要。

CREATE TABLE public.cli_catalog_grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  user_id uuid NOT NULL REFERENCES public.users(id),
  pair_code text NOT NULL UNIQUE CHECK (pair_code ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  project_ids uuid[] NOT NULL CHECK (cardinality(project_ids)>0 AND array_ndims(project_ids)=1
    AND array_position(project_ids,NULL) IS NULL),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '60 minutes')
);
CREATE INDEX cli_catalog_owner_idx ON public.cli_catalog_grants(tenant_id,user_id,created_at DESC,id DESC);
ALTER TABLE public.cli_catalog_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_catalog_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_catalog_owner ON public.cli_catalog_grants
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY cli_catalog_insert ON public.cli_catalog_grants AS RESTRICTIVE FOR INSERT
  WITH CHECK (cardinality(project_ids) = (
    SELECT count(*) FROM public.projects p
    WHERE p.tenant_id=cli_catalog_grants.tenant_id AND p.id=ANY(cli_catalog_grants.project_ids)
      AND p.deleted_at IS NULL
  ));
CREATE POLICY cli_catalog_stop ON public.cli_catalog_grants AS RESTRICTIVE FOR UPDATE
  USING (revoked_at IS NULL) WITH CHECK (revoked_at IS NOT NULL);
REVOKE ALL ON public.cli_catalog_grants FROM app_user, system_role;
GRANT SELECT, INSERT, UPDATE(revoked_at) ON public.cli_catalog_grants TO app_user;

-- 两种授权并发抢同一码时由一个主键裁决。只有成功插入的行才占用摘要，失败回滚不耗码。
LOCK TABLE public.cli_grants IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.cli_pair_codes(pair_code text PRIMARY KEY);
REVOKE ALL ON public.cli_pair_codes FROM PUBLIC, app_user, system_role;
INSERT INTO public.cli_pair_codes SELECT pair_code FROM public.cli_grants;
CREATE FUNCTION public.reserve_cli_pair_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reserve$
BEGIN
  INSERT INTO public.cli_pair_codes VALUES(NEW.pair_code);
  RETURN NEW;
END
$reserve$;
REVOKE ALL ON FUNCTION public.reserve_cli_pair_code() FROM PUBLIC;
CREATE TRIGGER reserve_cli_project AFTER INSERT ON public.cli_grants
  FOR EACH ROW EXECUTE FUNCTION public.reserve_cli_pair_code();
CREATE TRIGGER reserve_cli_catalog AFTER INSERT ON public.cli_catalog_grants
  FOR EACH ROW EXECUTE FUNCTION public.reserve_cli_pair_code();

CREATE OR REPLACE FUNCTION public.cli_principal(digest text)
RETURNS TABLE (tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.tenant_id,g.user_id FROM public.cli_grants g
    WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
  UNION ALL
  SELECT g.tenant_id,g.user_id FROM public.cli_catalog_grants g
    WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
$fn$;
