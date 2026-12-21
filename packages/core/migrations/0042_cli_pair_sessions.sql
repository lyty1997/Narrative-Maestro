-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：将配对申请绑定到受信设备和固定助手，原子消费新旧入口共享的一次性码。

SET LOCAL row_security = off;
LOCK TABLE public.cli_grants, public.cli_catalog_grants, public.cli_pair_codes IN ACCESS EXCLUSIVE MODE;

-- 0026 已有的预留全部属于旧前台。按原授权时间标记消费，已无业务行的旧码也不再释放。
ALTER TABLE public.cli_pair_codes
  ADD COLUMN session_id uuid UNIQUE, ADD COLUMN consumed_at timestamptz,
  ADD UNIQUE (session_id,pair_code);
UPDATE public.cli_pair_codes c SET consumed_at=g.created_at FROM (
  SELECT pair_code,created_at FROM public.cli_grants
  UNION ALL
  SELECT pair_code,created_at FROM public.cli_catalog_grants
) g WHERE c.pair_code=g.pair_code;
UPDATE public.cli_pair_codes SET consumed_at=transaction_timestamp() WHERE consumed_at IS NULL;
ALTER TABLE public.cli_pair_codes ADD CHECK (session_id IS NOT NULL OR consumed_at IS NOT NULL);

-- 登记早于作者授权。两张表均不允许应用角色直接读取或写入。
CREATE TABLE public.cli_devices (
  id uuid PRIMARY KEY,
  display_name text NOT NULL CHECK (btrim(display_name)<>''),
  ssh_key_fingerprint text NOT NULL UNIQUE CHECK (btrim(ssh_key_fingerprint)<>''),
  hello_public_key text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at timestamptz
);
CREATE TABLE public.cli_pair_sessions (
  id uuid PRIMARY KEY CHECK (substring(id::text,15,1)='7'),
  device_id uuid REFERENCES public.cli_devices(id),
  entry_id uuid NOT NULL,
  assistant text NOT NULL CHECK (assistant IN ('codex','antigravity','claude_code','external_agent')),
  mode text NOT NULL CHECK (mode IN ('foreground','independent')),
  pair_code text NOT NULL UNIQUE
    CHECK (pair_code ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  proof_digest text NOT NULL UNIQUE CHECK (proof_digest ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  created_at timestamptz NOT NULL,
  pending_until timestamptz NOT NULL CHECK (pending_until=created_at+interval '10 minutes'),
  bound_at timestamptz CHECK (bound_at>=created_at AND bound_at<pending_until),
  ended_at timestamptz,
  UNIQUE (id,pair_code),
  FOREIGN KEY(id,pair_code) REFERENCES public.cli_pair_codes(session_id,pair_code)
);
CREATE INDEX cli_pair_expiry_idx ON public.cli_pair_sessions(pending_until,id) WHERE bound_at IS NULL;
CREATE INDEX cli_pair_device_idx ON public.cli_pair_sessions(device_id,id) WHERE device_id IS NOT NULL;
REVOKE ALL ON public.cli_devices, public.cli_pair_sessions FROM PUBLIC, app_user, system_role;

ALTER TABLE public.cli_grants ADD COLUMN pair_session_id uuid,
  ADD FOREIGN KEY(pair_session_id,pair_code) REFERENCES public.cli_pair_sessions(id,pair_code);
ALTER TABLE public.cli_catalog_grants ADD COLUMN pair_session_id uuid,
  ADD FOREIGN KEY(pair_session_id,pair_code) REFERENCES public.cli_pair_sessions(id,pair_code);
CREATE UNIQUE INDEX cli_project_pair_session ON public.cli_grants(pair_session_id) WHERE pair_session_id IS NOT NULL;
CREATE UNIQUE INDEX cli_catalog_pair_session ON public.cli_catalog_grants(pair_session_id) WHERE pair_session_id IS NOT NULL;

-- 唯一键冲突会先回滚本次两个 INSERT，再用新快照核对是否是同一次申请。
-- 重试不刷新原截止点。过期或已用的预留也不会释放给旧前台。
CREATE FUNCTION public.cli_begin_pair(
  ref uuid, device uuid, entry uuid, who text, kind text, code text, proof_hash text
) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $begin$
DECLARE
  t timestamptz;
  prior public.cli_pair_sessions%ROWTYPE;
BEGIN
  IF device IS NOT NULL THEN
    PERFORM FROM public.cli_devices WHERE id=device AND disabled_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  -- 随后续登记小批清掉已过期的未绑定资料。锁中的申请留给下一次，防重行永久保留。
  DELETE FROM public.cli_pair_sessions p WHERE p.id IN (
    SELECT s.id FROM public.cli_pair_sessions s
    WHERE s.bound_at IS NULL AND s.pending_until<=statement_timestamp()
    ORDER BY s.pending_until,s.id LIMIT 64 FOR UPDATE SKIP LOCKED
  );
  BEGIN
    INSERT INTO public.cli_pair_codes(pair_code,session_id) VALUES(code,ref);
    t := clock_timestamp();
    INSERT INTO public.cli_pair_sessions(id,device_id,entry_id,assistant,mode,pair_code,proof_digest,created_at,pending_until)
      VALUES(ref,device,entry,who,kind,code,proof_hash,t,t+interval '10 minutes');
    RETURN t+interval '10 minutes';
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO prior FROM public.cli_pair_sessions s WHERE s.id=ref FOR SHARE;
    IF NOT FOUND THEN
      IF EXISTS(SELECT FROM public.cli_pair_codes WHERE session_id=ref) THEN RETURN NULL; END IF;
      RAISE;
    END IF;
    IF prior.device_id IS DISTINCT FROM device OR prior.entry_id<>entry OR prior.assistant<>who
      OR prior.mode<>kind OR prior.proof_digest<>proof_hash OR prior.pair_code<>code THEN RETURN NULL; END IF;
    IF prior.bound_at IS NOT NULL THEN
      RAISE EXCEPTION 'pair already consumed' USING ERRCODE='23505',CONSTRAINT='cli_pair_codes_pkey';
    END IF;
    IF prior.ended_at IS NOT NULL OR prior.pending_until<=clock_timestamp() THEN RETURN NULL; END IF;
    RETURN prior.pending_until;
  END;
END
$begin$;

CREATE FUNCTION public.cli_preview_pair(code text)
RETURNS TABLE(session_id uuid,device_name text,assistant text,pending_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $preview$
  SELECT p.id,coalesce(d.display_name,'本机'),p.assistant,p.pending_until
    FROM public.cli_pair_sessions p LEFT JOIN public.cli_devices d ON d.id=p.device_id
    WHERE p.pair_code=code AND p.bound_at IS NULL AND p.ended_at IS NULL
      AND p.pending_until>clock_timestamp() AND d.disabled_at IS NULL
$preview$;

-- 保留 0041 对原登录、成员和作品的判断，旧入口只认未登记的本机摘要。
ALTER FUNCTION public.cli_principal(text) RENAME TO cli_issued_principal;
REVOKE ALL ON FUNCTION public.cli_issued_principal(text) FROM system_role;
CREATE FUNCTION public.cli_principal(digest text)
RETURNS TABLE(tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $legacy$
  SELECT * FROM public.cli_issued_principal(digest)
    WHERE EXISTS(SELECT FROM public.cli_pair_codes WHERE pair_code=digest AND session_id IS NULL AND consumed_at IS NOT NULL)
$legacy$;

CREATE FUNCTION public.cli_pair_principal(ref uuid,device uuid,code text,proof_hash text)
RETURNS TABLE(entry_id uuid,assistant text,pending_until timestamptz,tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $principal$
  SELECT p.entry_id,p.assistant,CASE WHEN p.bound_at IS NULL THEN p.pending_until END,g.tenant_id,g.user_id
    FROM public.cli_pair_sessions p
    LEFT JOIN public.cli_devices d ON d.id=p.device_id
    LEFT JOIN public.cli_issued_principal(code) g ON p.bound_at IS NOT NULL
    WHERE p.id=ref AND p.device_id IS NOT DISTINCT FROM device AND p.pair_code=code
      AND p.proof_digest=proof_hash AND p.ended_at IS NULL AND d.disabled_at IS NULL
      AND (g.user_id IS NOT NULL OR (p.bound_at IS NULL AND p.pending_until>clock_timestamp()))
$principal$;

REVOKE ALL ON FUNCTION public.cli_principal(text),public.cli_begin_pair(uuid,uuid,uuid,text,text,text,text),
  public.cli_preview_pair(text),public.cli_pair_principal(uuid,uuid,text,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_principal(text),public.cli_begin_pair(uuid,uuid,uuid,text,text,text,text),
  public.cli_preview_pair(text),public.cli_pair_principal(uuid,uuid,text,text) TO system_role;

-- 先锁设备，再锁委托。设备和入口从创建起不可更改。只有签发事务要把申请改成已用。
CREATE FUNCTION public.cli_lock_pair(ref uuid,claim boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $lock$
DECLARE device uuid;
BEGIN
  SELECT device_id INTO device FROM public.cli_pair_sessions WHERE id=ref;
  IF NOT FOUND THEN RETURN false; END IF;
  IF device IS NOT NULL THEN
    PERFORM FROM public.cli_devices WHERE id=device AND disabled_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  IF claim THEN
    PERFORM FROM public.cli_pair_sessions WHERE id=ref FOR UPDATE;
  ELSE
    PERFORM FROM public.cli_pair_sessions WHERE id=ref AND bound_at IS NOT NULL AND ended_at IS NULL FOR SHARE;
  END IF;
  RETURN FOUND;
END
$lock$;
REVOKE ALL ON FUNCTION public.cli_lock_pair(uuid,boolean) FROM PUBLIC,app_user,system_role;

-- 插入前在原登录行之前加锁，触发器最后再核对截止点。签发失败一并回滚。
CREATE FUNCTION public.cli_pending_pair(ref uuid,code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $pending$
DECLARE p public.cli_pair_sessions%ROWTYPE;
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=ref AND pair_code=code) THEN RETURN 'invalid'; END IF;
  IF NOT public.cli_lock_pair(ref,true) THEN RETURN 'invalid'; END IF;
  SELECT * INTO STRICT p FROM public.cli_pair_sessions WHERE id=ref AND pair_code=code;
  IF p.bound_at IS NOT NULL THEN RETURN 'used'; END IF;
  IF p.ended_at IS NOT NULL OR p.pending_until<=clock_timestamp() THEN RETURN 'invalid'; END IF;
  RETURN 'pending';
END
$pending$;

CREATE OR REPLACE FUNCTION public.reserve_cli_pair_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reserve$
DECLARE t timestamptz; state text;
BEGIN
  IF NEW.pair_session_id IS NULL THEN
    INSERT INTO public.cli_pair_codes(pair_code,consumed_at) VALUES(NEW.pair_code,clock_timestamp());
  ELSE
    state := public.cli_pending_pair(NEW.pair_session_id,NEW.pair_code);
    IF state='used' THEN
      RAISE EXCEPTION 'pair already consumed' USING ERRCODE='23505',CONSTRAINT='cli_pair_codes_pkey';
    ELSIF state IS DISTINCT FROM 'pending' THEN
      RAISE EXCEPTION 'invalid pair' USING ERRCODE='23514',CONSTRAINT='cli_pair_pending';
    END IF;
    PERFORM FROM public.cli_pair_codes WHERE pair_code=NEW.pair_code AND session_id=NEW.pair_session_id
      AND consumed_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pair already consumed' USING ERRCODE='23505',CONSTRAINT='cli_pair_codes_pkey';
    END IF;
    t := clock_timestamp();
    UPDATE public.cli_pair_codes SET consumed_at=t WHERE pair_code=NEW.pair_code;
    UPDATE public.cli_pair_sessions SET bound_at=t WHERE id=NEW.pair_session_id AND pair_code=NEW.pair_code
      AND ended_at IS NULL AND bound_at IS NULL AND pending_until>t
      AND (device_id IS NULL OR EXISTS(SELECT FROM public.cli_devices WHERE id=device_id AND disabled_at IS NULL));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid pair' USING ERRCODE='23514',CONSTRAINT='cli_pair_pending';
    END IF;
  END IF;
  RETURN NEW;
END
$reserve$;

-- 列表只投影本人已签发的公开绑定。授权失效后仍可据此辨认原入口。
CREATE FUNCTION public.cli_owned_pair(ref uuid)
RETURNS TABLE(binding jsonb,enabled boolean)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $owned$
  SELECT jsonb_build_object('session_id',s.id,'device_name',coalesce(d.display_name,'本机'),
           'assistant',s.assistant,'mode',s.mode),s.ended_at IS NULL AND d.disabled_at IS NULL
    FROM public.cli_pair_sessions s LEFT JOIN public.cli_devices d ON d.id=s.device_id
    WHERE s.id=ref AND s.bound_at IS NOT NULL AND EXISTS(
      SELECT FROM (
        SELECT tenant_id,user_id FROM public.cli_grants WHERE pair_session_id=ref
        UNION ALL
        SELECT tenant_id,user_id FROM public.cli_catalog_grants WHERE pair_session_id=ref
      ) own WHERE own.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
              AND own.user_id=nullif(current_setting('app.user_id',true),'')::uuid
    )
$owned$;

-- 外部读取、网页活动和 RLS 写入复核都在作品锁与授权锁之间调用此函数。
CREATE FUNCTION public.cli_lock_source(kind text,book uuid,grant_ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $source$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  ref uuid;
BEGIN
  IF kind='project' AND book IS NOT NULL THEN
    PERFORM FROM public.projects p WHERE p.tenant_id=tenant AND p.id=book AND p.deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT pair_session_id INTO ref FROM public.cli_grants
      WHERE id=grant_ref AND tenant_id=tenant AND user_id=author AND project_id=book AND revoked_at IS NULL;
  ELSIF kind='catalog' AND book IS NULL THEN
    SELECT pair_session_id INTO ref FROM public.cli_catalog_grants
      WHERE id=grant_ref AND tenant_id=tenant AND user_id=author AND revoked_at IS NULL;
  ELSE
    RETURN false;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;
  IF ref IS NULL THEN RETURN true; END IF;
  RETURN public.cli_lock_pair(ref,false);
END
$source$;

ALTER FUNCTION public.record_cli_author_activity(text,uuid,uuid,text) RENAME TO cli_update_author_clock;
REVOKE ALL ON FUNCTION public.cli_update_author_clock(text,uuid,uuid,text) FROM app_user;
CREATE FUNCTION public.record_cli_author_activity(
  activity_scope text, book uuid, grant_ref uuid, login_digest text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $activity$
BEGIN
  IF NOT public.cli_lock_source(activity_scope,book,grant_ref) THEN RETURN false; END IF;
  RETURN public.cli_update_author_clock(activity_scope,book,grant_ref,login_digest);
END
$activity$;

REVOKE ALL ON FUNCTION public.cli_owned_pair(uuid),public.cli_pending_pair(uuid,text),
  public.cli_lock_source(text,uuid,uuid),public.record_cli_author_activity(text,uuid,uuid,text) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_owned_pair(uuid),public.cli_pending_pair(uuid,text),
  public.cli_lock_source(text,uuid,uuid),public.record_cli_author_activity(text,uuid,uuid,text) TO app_user;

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
