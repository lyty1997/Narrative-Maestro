-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：保留存量单书截止，为设备共享委托区分单次创作与旧周期。

LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.cli_grants
  ADD COLUMN period_kind text NOT NULL DEFAULT 'legacy',
  DROP CONSTRAINT cli_grants_lifetime,
  ADD CONSTRAINT cli_grants_lifetime CHECK (
    (period_kind='legacy' AND created_at<=last_author_activity_at
      AND last_author_activity_at<expires_at
      AND expires_at<=last_author_activity_at+interval '60 minutes')
    OR (period_kind='creation' AND pair_session_id IS NOT NULL
      AND created_at=last_author_activity_at AND created_at<expires_at AND isfinite(expires_at))
  );

-- 原签发登录摘要与策略不可换绑。不能把旧前台委托原地转为共享委托。
CREATE FUNCTION public.cli_period_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF TG_OP='UPDATE' AND (NEW.period_kind,NEW.session_digest,NEW.pair_session_id)
    IS DISTINCT FROM (OLD.period_kind,OLD.session_digest,OLD.pair_session_id) THEN
    RAISE EXCEPTION 'immutable CLI origin' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND NEW.period_kind='creation' AND public.cli_protocol() IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'creation requires shared device' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.cli_period_guard() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER cli_period_guard BEFORE INSERT OR UPDATE ON public.cli_grants
  FOR EACH ROW EXECUTE FUNCTION public.cli_period_guard();
