-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：统一单书读写裁决，保留原登录的显式撤销能力。

ALTER FUNCTION public.cli_project_state(public.cli_grants,timestamptz) RENAME TO cli_project_state_legacy;
CREATE FUNCTION public.cli_project_state(g public.cli_grants,observed timestamptz)
RETURNS text LANGUAGE sql STABLE STRICT SET search_path=pg_catalog,pg_temp AS $state$
  SELECT CASE
    WHEN g.period_kind='legacy' THEN public.cli_project_state_legacy(g,observed)
    WHEN g.revoked_at IS NOT NULL OR g.retired_at IS NOT NULL OR NOT EXISTS (
      SELECT FROM public.cli_pair_sessions p JOIN public.cli_devices d ON d.id=p.device_id
        JOIN public.tenant_members m ON m.user_id=p.user_id AND m.tenant_id=p.tenant_id
        JOIN public.projects b ON b.tenant_id=m.tenant_id AND b.id=g.project_id
        WHERE p.id=g.pair_session_id AND p.protocol=3 AND p.bound_at IS NOT NULL
          AND p.user_id=g.user_id AND p.tenant_id=g.tenant_id AND p.pair_code=g.pair_code
          AND p.ended_at IS NULL AND d.disabled_at IS NULL AND b.deleted_at IS NULL AND m.role='owner'
    ) THEN 'revoked'
    WHEN g.expires_at<=observed THEN 'expired'
    ELSE 'active' END
$state$;
REVOKE ALL ON FUNCTION public.cli_project_state(public.cli_grants,timestamptz) FROM PUBLIC,app_user,system_role;

ALTER FUNCTION public.cli_issued_principal(text) RENAME TO cli_issued_principal_legacy;
CREATE FUNCTION public.cli_issued_principal(digest text) RETURNS TABLE(tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $identity$
  SELECT g.tenant_id,g.user_id FROM public.cli_grants g
    WHERE g.pair_code=digest AND public.cli_project_state(g,clock_timestamp())='active'
$identity$;
REVOKE ALL ON FUNCTION public.cli_issued_principal(text) FROM PUBLIC,app_user,system_role;

-- 现有写策略按函数 OID 引用，必须原位替换。
CREATE OR REPLACE FUNCTION public.cli_grant_writable(book uuid,grant_ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $write$
DECLARE
  g public.cli_grants%ROWTYPE;
BEGIN
  IF NOT public.cli_lock_source('project',book,grant_ref) THEN RETURN false; END IF;
  SELECT * INTO g FROM public.cli_grants
    WHERE id=grant_ref AND project_id=book
      AND tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
      AND user_id=nullif(current_setting('app.user_id',true),'')::uuid FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF g.period_kind='legacy' AND public.cli_session_deadline(g.session_digest) IS NULL THEN RETURN false; END IF;
  RETURN public.cli_project_state(g,clock_timestamp())='active';
END
$write$;
REVOKE ALL ON FUNCTION public.cli_grant_writable(uuid,uuid) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_grant_writable(uuid,uuid) TO app_user;

-- 只有显式注销走此入口。自然清理 sessions 行不触发撤权。
CREATE FUNCTION public.cli_revoke_login(digest text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $logout$
  UPDATE public.cli_grants SET revoked_at=clock_timestamp()
    WHERE session_digest=digest AND period_kind='creation' AND revoked_at IS NULL AND retired_at IS NULL
$logout$;
REVOKE ALL ON FUNCTION public.cli_revoke_login(text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_revoke_login(text) TO system_role;

CREATE FUNCTION public.cli_revoke_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $member$
BEGIN
  IF TG_OP='DELETE' OR (NEW.user_id,NEW.tenant_id,NEW.role)
      IS DISTINCT FROM (OLD.user_id,OLD.tenant_id,OLD.role) THEN
    UPDATE public.cli_grants SET revoked_at=clock_timestamp()
      WHERE tenant_id=OLD.tenant_id AND user_id=OLD.user_id AND revoked_at IS NULL AND retired_at IS NULL;
  END IF;
  RETURN NULL;
END
$member$;
REVOKE ALL ON FUNCTION public.cli_revoke_member() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER cli_revoke_member AFTER DELETE OR UPDATE OF role,user_id,tenant_id ON public.tenant_members
  FOR EACH ROW EXECUTE FUNCTION public.cli_revoke_member();

CREATE FUNCTION public.cli_extend_period(book uuid,ref uuid,expected timestamptz,target timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $extend$
DECLARE
  g public.cli_grants%ROWTYPE;
  t timestamptz;
BEGIN
  IF NOT public.cli_lock_source('project',book,ref) THEN RETURN false; END IF;
  SELECT * INTO g FROM public.cli_grants WHERE project_id=book AND id=ref
    AND tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
    AND user_id=nullif(current_setting('app.user_id',true),'')::uuid FOR UPDATE;
  IF NOT FOUND OR g.period_kind<>'creation' THEN RETURN false; END IF;
  t:=clock_timestamp();
  IF (g.expires_at=expected AND target>expected AND isfinite(target)
      AND public.cli_project_state(g,t)='active') IS NOT TRUE THEN RETURN false; END IF;
  UPDATE public.cli_grants SET expires_at=$4 WHERE id=g.id;
  RETURN true;
END
$extend$;
REVOKE ALL ON FUNCTION public.cli_extend_period(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_extend_period(uuid,uuid,timestamptz,timestamptz) TO app_user;
