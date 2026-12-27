-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：区分自然失效与主动撤回，按原登录和设备核实每部作品唯一的有效授权。

SET LOCAL row_security = off;
LOCK TABLE public.projects, public.cli_devices, public.cli_pair_sessions, public.cli_grants,
  public.sessions, public.tenant_members IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.cli_grants ADD COLUMN retired_at timestamptz;

-- 只在迁移和下方受限函数内使用。展示用语句快照，交接在取得全部行锁后才给出判定时刻。
CREATE FUNCTION public.cli_project_state(g public.cli_grants, observed timestamptz)
RETURNS text LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp AS $state$
  SELECT CASE
    WHEN g.revoked_at IS NOT NULL OR NOT EXISTS (
      SELECT FROM public.projects p WHERE p.id=g.project_id AND p.tenant_id=g.tenant_id AND p.deleted_at IS NULL
    ) THEN 'revoked'
    WHEN g.pair_session_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.cli_pair_sessions c LEFT JOIN public.cli_devices d ON d.id=c.device_id
        WHERE c.id=g.pair_session_id AND c.bound_at IS NOT NULL AND c.ended_at IS NULL AND d.disabled_at IS NULL
    ) THEN 'revoked'
    WHEN NOT EXISTS (
      SELECT FROM public.sessions s JOIN public.tenant_members m ON s.user_id=m.user_id
        WHERE m.tenant_id=g.tenant_id AND m.role='owner' AND s.user_id=g.user_id AND s.expires>observed
          AND encode(sha256(convert_to(s.session_token,'UTF8')),'hex')=g.session_digest
    ) THEN 'session_ended'
    WHEN g.expires_at<=observed THEN 'expired'
    WHEN g.retired_at IS NOT NULL THEN 'session_ended'
    ELSE 'active' END
$state$;
REVOKE ALL ON FUNCTION public.cli_project_state(public.cli_grants,timestamptz) FROM PUBLIC,app_user,system_role;

DO $existing$
DECLARE
  t timestamptz := clock_timestamp();
  conflicts bigint;
BEGIN
  UPDATE public.cli_grants g SET retired_at=t
    WHERE g.revoked_at IS NULL AND public.cli_project_state(g,t)<>'active';
  SELECT count(*) INTO conflicts FROM (
    SELECT 1 FROM public.cli_grants WHERE revoked_at IS NULL AND retired_at IS NULL
      GROUP BY tenant_id,user_id,project_id HAVING count(*)>1
  ) duplicates;
  IF conflicts>0 THEN
    RAISE EXCEPTION 'CLI handoff blocked: % books have multiple active grants',conflicts
      USING HINT='Ask each author to revoke the extra grants before retrying.';
  END IF;
END
$existing$;

CREATE UNIQUE INDEX cli_single_active_book ON public.cli_grants(tenant_id,user_id,project_id)
  WHERE revoked_at IS NULL AND retired_at IS NULL;
CREATE POLICY cli_grants_start ON public.cli_grants AS RESTRICTIVE FOR INSERT WITH CHECK (retired_at IS NULL);
ALTER POLICY cli_grants_stop ON public.cli_grants USING (revoked_at IS NULL AND retired_at IS NULL);

-- 只读页面在同一条语句内取得活动指针和页面状态。业务读取另走持锁的原登录检查。
CREATE FUNCTION public.cli_list_state(ref uuid) RETURNS text
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $list$
  SELECT public.cli_project_state(g,statement_timestamp()) FROM public.cli_grants g
    WHERE g.id=ref AND g.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
      AND g.user_id=nullif(current_setting('app.user_id',true),'')::uuid
$list$;

-- 旧码与委托身份共用同一入口。已归档记录即使恢复设备或原会话也不能再次识别为有效。
ALTER FUNCTION public.cli_issued_principal(text) RENAME TO cli_issued_principal_0042;
CREATE FUNCTION public.cli_issued_principal(digest text) RETURNS TABLE(tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $identity$
  SELECT * FROM public.cli_issued_principal_0042(digest)
    WHERE NOT EXISTS(SELECT FROM public.cli_grants WHERE pair_code=digest AND retired_at IS NOT NULL)
$identity$;
REVOKE ALL ON FUNCTION public.cli_issued_principal(text) FROM PUBLIC,app_user,system_role;

-- 活动、直接读和行级写入都要经过此处。先锁作品与设备，再查是否已经归档。
ALTER FUNCTION public.cli_lock_source(text,uuid,uuid) RENAME TO cli_lock_source_0042;
REVOKE ALL ON FUNCTION public.cli_lock_source_0042(text,uuid,uuid) FROM app_user;
CREATE FUNCTION public.cli_lock_source(kind text,book uuid,grant_ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $source$
BEGIN
  IF NOT public.cli_lock_source_0042(kind,book,grant_ref) THEN RETURN false; END IF;
  RETURN kind='catalog' OR EXISTS(
    SELECT FROM public.cli_grants WHERE id=grant_ref AND retired_at IS NULL AND revoked_at IS NULL
  );
END
$source$;

-- 全部调用在原签发事务内。先锁作品，首次签发没有旧授权行时也只能有一个签发者。
CREATE FUNCTION public.cli_prepare_handoff(
  book uuid, expected uuid, new_ref uuid, code text, login_digest text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $handoff$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  previous public.cli_grants%ROWTYPE;
  active_id uuid;
  pending text;
  login_until timestamptz;
  t timestamptz;
BEGIN
  PERFORM FROM public.projects p WHERE p.id=book AND p.tenant_id=tenant AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  IF new_ref IS NULL THEN
    IF EXISTS(SELECT FROM public.cli_pair_codes WHERE pair_code=code) THEN RETURN 'used'; END IF;
  ELSIF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=new_ref AND pair_code=code) THEN
    RETURN 'invalid';
  END IF;

  SELECT * INTO previous FROM public.cli_grants
    WHERE tenant_id=tenant AND user_id=author AND project_id=book AND revoked_at IS NULL AND retired_at IS NULL;
  PERFORM FROM public.cli_devices d WHERE d.id IN (
    SELECT p.device_id FROM public.cli_pair_sessions p WHERE p.id IN (previous.pair_session_id,new_ref)
  ) ORDER BY d.id FOR SHARE;
  PERFORM FROM public.cli_pair_sessions p WHERE p.id IN (previous.pair_session_id,new_ref)
    ORDER BY p.id FOR UPDATE;
  IF previous.id IS NOT NULL THEN
    SELECT * INTO previous FROM public.cli_grants g
      WHERE g.id=previous.id AND g.revoked_at IS NULL AND g.retired_at IS NULL FOR UPDATE;
  END IF;
  PERFORM FROM public.sessions s JOIN public.tenant_members m ON s.user_id=m.user_id
    WHERE s.user_id=author AND m.tenant_id=tenant AND m.role='owner'
      AND encode(sha256(convert_to(s.session_token,'UTF8')),'hex') IN (previous.session_digest,login_digest)
    ORDER BY s.session_token FOR SHARE OF s,m;

  login_until := public.cli_session_deadline(login_digest);
  IF new_ref IS NOT NULL THEN
    pending := public.cli_pending_pair(new_ref,code);
    IF pending<>'pending' THEN RETURN pending; END IF;
  END IF;
  t := clock_timestamp();
  IF login_until IS NULL OR login_until<=t THEN RETURN 'login_ended'; END IF;
  IF previous.id IS NOT NULL AND public.cli_project_state(previous,t)='active' THEN
    active_id := previous.id;
  END IF;
  IF active_id IS DISTINCT FROM expected THEN RETURN 'changed'; END IF;
  IF active_id IS NOT NULL THEN
    UPDATE public.cli_grants SET revoked_at=t WHERE id=active_id;
  ELSIF previous.id IS NOT NULL THEN
    UPDATE public.cli_grants SET retired_at=t WHERE id=previous.id;
  END IF;
  RETURN 'ready';
END
$handoff$;

REVOKE ALL ON FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text),
  public.cli_list_state(uuid),public.cli_lock_source(text,uuid,uuid) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text),
  public.cli_list_state(uuid),public.cli_lock_source(text,uuid,uuid) TO app_user;
