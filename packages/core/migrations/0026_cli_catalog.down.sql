-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：存在书目记录时禁止回退。空表回退保留旧单书授权与既有配对。

DO $down$
BEGIN
  IF to_regclass('public.cli_catalog_grants') IS NOT NULL THEN
    LOCK TABLE public.cli_catalog_grants IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.cli_catalog_grants) THEN
      RAISE EXCEPTION 'cannot remove persisted CLI catalog grants';
    END IF;
    DROP TRIGGER IF EXISTS reserve_cli_project ON public.cli_grants;
    CREATE OR REPLACE FUNCTION public.cli_principal(digest text)
    RETURNS TABLE (tenant_id uuid,user_id uuid)
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
      SELECT g.tenant_id,g.user_id FROM public.cli_grants g
        WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    $fn$;
  END IF;
END
$down$;
DROP TABLE IF EXISTS public.cli_catalog_grants;
DROP FUNCTION IF EXISTS public.reserve_cli_pair_code();
DROP TABLE IF EXISTS public.cli_pair_codes;
