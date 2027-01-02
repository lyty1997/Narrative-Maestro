-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：恢复旧的网页登录约束，保留旧策略引用的函数身份。

LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT FROM public.cli_grants WHERE period_kind='creation') THEN
    RAISE EXCEPTION 'retain creation grant history' USING ERRCODE='23514';
  END IF;
END
$guard$;
DROP FUNCTION public.cli_extend_period(uuid,uuid,timestamptz,timestamptz);
DROP TRIGGER cli_revoke_member ON public.tenant_members;
DROP FUNCTION public.cli_revoke_member();
DROP FUNCTION public.cli_revoke_login(text);
DROP FUNCTION public.cli_issued_principal(text);
ALTER FUNCTION public.cli_issued_principal_legacy(text) RENAME TO cli_issued_principal;
DROP FUNCTION public.cli_project_state(public.cli_grants,timestamptz);
ALTER FUNCTION public.cli_project_state_legacy(public.cli_grants,timestamptz) RENAME TO cli_project_state;
CREATE OR REPLACE FUNCTION public.cli_grant_writable(book uuid,grant_ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $live$
DECLARE
  grant_deadline timestamptz;
  login_digest text;
  session_deadline timestamptz;
  observed timestamptz;
BEGIN
  IF NOT public.cli_lock_source('project',book,grant_ref) THEN RETURN false; END IF;
  SELECT g.expires_at,g.session_digest INTO grant_deadline,login_digest FROM public.cli_grants g
    WHERE g.project_id=book AND g.id=grant_ref AND g.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  session_deadline := public.cli_session_deadline(login_digest);
  observed := clock_timestamp();
  RETURN session_deadline IS NOT NULL AND observed<session_deadline AND observed<grant_deadline;
END
$live$;
