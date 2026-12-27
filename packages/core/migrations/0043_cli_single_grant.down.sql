-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只允许在没有归档历史的情况下恢复多份授权的旧结构。

DO $down$
BEGIN
  IF NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.cli_grants')
     AND attname='retired_at' AND NOT attisdropped) THEN RETURN; END IF;
  SET LOCAL row_security = off;
  LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
  IF EXISTS(SELECT FROM public.cli_grants WHERE retired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot restore retired CLI grants';
  END IF;
  DROP FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text),
    public.cli_list_state(uuid),public.cli_lock_source(text,uuid,uuid),public.cli_issued_principal(text);
  ALTER FUNCTION public.cli_issued_principal_0042(text) RENAME TO cli_issued_principal;
  ALTER FUNCTION public.cli_lock_source_0042(text,uuid,uuid) RENAME TO cli_lock_source;
  GRANT EXECUTE ON FUNCTION public.cli_lock_source(text,uuid,uuid) TO app_user;
  DROP FUNCTION public.cli_project_state(public.cli_grants,timestamptz);
  DROP POLICY cli_grants_start ON public.cli_grants;
  ALTER POLICY cli_grants_stop ON public.cli_grants USING (revoked_at IS NULL);
  DROP INDEX public.cli_single_active_book;
  ALTER TABLE public.cli_grants DROP COLUMN retired_at;
END
$down$;
