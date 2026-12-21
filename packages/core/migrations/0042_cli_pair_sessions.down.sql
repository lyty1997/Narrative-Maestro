-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在未登记任何设备、申请或委托时恢复旧版授权与配对唯一性。

DO $down$
BEGIN
  IF to_regclass('public.cli_pair_sessions') IS NULL THEN RETURN; END IF;
  SET LOCAL row_security = off;
  LOCK TABLE public.cli_grants, public.cli_catalog_grants, public.cli_pair_codes,
    public.cli_devices, public.cli_pair_sessions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS(SELECT FROM public.cli_pair_sessions) OR EXISTS(SELECT FROM public.cli_devices)
     OR EXISTS(SELECT FROM public.cli_pair_codes WHERE session_id IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot discard CLI devices or pair sessions';
  END IF;

  CREATE OR REPLACE FUNCTION public.cli_grant_writable(book uuid,grant_ref uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $live$
  DECLARE
    grant_deadline timestamptz;
    login_digest text;
    session_deadline timestamptz;
    observed timestamptz;
  BEGIN
    PERFORM FROM public.projects p WHERE p.id=book AND p.deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT g.expires_at,g.session_digest INTO grant_deadline,login_digest FROM public.cli_grants g
      WHERE g.project_id=book AND g.id=grant_ref AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    session_deadline := public.cli_session_deadline(login_digest);
    observed := clock_timestamp();
    RETURN session_deadline IS NOT NULL AND observed<session_deadline AND observed<grant_deadline;
  END
  $live$;
  CREATE OR REPLACE FUNCTION public.reserve_cli_pair_code() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reserve$
  BEGIN
    INSERT INTO public.cli_pair_codes VALUES(NEW.pair_code);
    RETURN NEW;
  END
  $reserve$;

  DROP FUNCTION public.record_cli_author_activity(text,uuid,uuid,text);
  ALTER FUNCTION public.cli_update_author_clock(text,uuid,uuid,text) RENAME TO record_cli_author_activity;
  GRANT EXECUTE ON FUNCTION public.record_cli_author_activity(text,uuid,uuid,text) TO app_user;

  DROP FUNCTION public.cli_lock_source(text,uuid,uuid),public.cli_owned_pair(uuid),
    public.cli_pending_pair(uuid,text),public.cli_lock_pair(uuid,boolean),
    public.cli_principal(text),public.cli_pair_principal(uuid,uuid,text,text),
    public.cli_preview_pair(text),public.cli_begin_pair(uuid,uuid,uuid,text,text,text,text);
  ALTER FUNCTION public.cli_issued_principal(text) RENAME TO cli_principal;
  GRANT EXECUTE ON FUNCTION public.cli_principal(text) TO system_role;
  ALTER TABLE public.cli_grants DROP COLUMN pair_session_id;
  ALTER TABLE public.cli_catalog_grants DROP COLUMN pair_session_id;
  DROP TABLE public.cli_pair_sessions;
  ALTER TABLE public.cli_pair_codes DROP COLUMN session_id,DROP COLUMN consumed_at;
  DROP TABLE public.cli_devices;
END
$down$;
