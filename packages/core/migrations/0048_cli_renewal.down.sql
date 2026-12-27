-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：没有挑战记录才能移除续期功能。不能丢失旧操作号，不能缩短原授权。

LOCK TABLE public.cli_renewal_challenges IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT FROM public.cli_renewal_challenges) THEN
    RAISE EXCEPTION 'cannot discard renewal history';
  END IF;
END
$guard$;
DROP TRIGGER cli_catalog_expire_renewals ON public.cli_catalog_grants;
DROP TRIGGER cli_project_expire_renewals ON public.cli_grants;
DROP FUNCTION public.cli_expire_renewals();
DROP FUNCTION public.cli_consume_renewal(uuid,uuid,text,text,uuid,uuid,uuid,bytea);
DROP FUNCTION public.cli_renewal_challenge(uuid,uuid,text,text,uuid,uuid,uuid,bytea);
DROP FUNCTION public.cli_renewal_status(uuid,uuid,text,text);
DROP FUNCTION public.cli_renewal_target(uuid,uuid,text,text,boolean);
DROP TABLE public.cli_renewal_challenges;
