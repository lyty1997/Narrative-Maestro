-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在未签发新周期时允许无损回退。

LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT FROM public.cli_grants WHERE period_kind='creation') THEN
    RAISE EXCEPTION 'retain creation grant history' USING ERRCODE='23514';
  END IF;
END
$guard$;
DROP TRIGGER cli_period_guard ON public.cli_grants;
DROP FUNCTION public.cli_period_guard();
ALTER TABLE public.cli_grants
  DROP CONSTRAINT cli_grants_lifetime,
  DROP COLUMN period_kind,
  ADD CONSTRAINT cli_grants_lifetime CHECK (
    created_at<=last_author_activity_at AND last_author_activity_at<expires_at
    AND expires_at<=last_author_activity_at+interval '60 minutes'
  );
