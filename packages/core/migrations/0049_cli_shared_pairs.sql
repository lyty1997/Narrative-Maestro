-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按设备登记的账号限定共享委托，保留旧版入口和助手绑定。

LOCK TABLE public.cli_devices, public.cli_pair_sessions, public.cli_grants,
  public.cli_catalog_grants, public.cli_director_turns IN ACCESS EXCLUSIVE MODE;

-- 不从旧授权推断设备主人。撤销成员资格不删除历史归属。
CREATE TABLE public.cli_device_accounts (
  device_id uuid PRIMARY KEY REFERENCES public.cli_devices(id),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  user_id uuid NOT NULL REFERENCES public.users(id),
  UNIQUE(device_id,tenant_id,user_id)
);
REVOKE ALL ON public.cli_device_accounts FROM PUBLIC,app_user,system_role;

ALTER TABLE public.cli_pair_sessions
  ADD COLUMN protocol smallint NOT NULL DEFAULT 2,
  ADD COLUMN tenant_id uuid, ADD COLUMN user_id uuid,
  ALTER COLUMN entry_id DROP NOT NULL, ALTER COLUMN assistant DROP NOT NULL,
  ADD CONSTRAINT cli_pair_account FOREIGN KEY(device_id,tenant_id,user_id)
    REFERENCES public.cli_device_accounts(device_id,tenant_id,user_id),
  ADD CONSTRAINT cli_pair_shape CHECK (
    (protocol=2 AND entry_id IS NOT NULL AND assistant IS NOT NULL AND tenant_id IS NULL AND user_id IS NULL)
    OR (protocol=3 AND mode='independent' AND device_id IS NOT NULL AND entry_id IS NULL
        AND assistant IS NULL AND tenant_id IS NOT NULL AND user_id IS NOT NULL)
  );

CREATE FUNCTION public.cli_fixed_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fixed$
BEGIN
  RAISE EXCEPTION 'immutable CLI identity' USING ERRCODE='23514';
END
$fixed$;
REVOKE ALL ON FUNCTION public.cli_fixed_identity() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER cli_fixed_account BEFORE UPDATE OR DELETE ON public.cli_device_accounts
  FOR EACH ROW EXECUTE FUNCTION public.cli_fixed_identity();
CREATE TRIGGER cli_fixed_pair BEFORE UPDATE OF id,protocol,device_id,entry_id,assistant,mode,
  pair_code,proof_digest,tenant_id,user_id ON public.cli_pair_sessions
  FOR EACH ROW EXECUTE FUNCTION public.cli_fixed_identity();

-- 与激活共用事务。并发重试只允许相同归属，登录过期或成员已移除时拒绝。
CREATE FUNCTION public.cli_bind_device_account(device uuid,tenant uuid,author uuid,login_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $bind$
DECLARE deadline timestamptz;
BEGIN
  PERFORM FROM public.cli_devices WHERE id=device AND disabled_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT s.expires INTO deadline FROM public.sessions s JOIN public.tenant_members m ON m.user_id=s.user_id
    WHERE m.tenant_id=tenant AND m.user_id=author AND m.role='owner'
      AND encode(sha256(convert_to(s.session_token,'UTF8')),'hex')=login_digest FOR SHARE OF s,m;
  IF NOT FOUND OR deadline<=clock_timestamp() THEN RETURN false; END IF;
  INSERT INTO public.cli_device_accounts VALUES(device,tenant,author) ON CONFLICT DO NOTHING;
  RETURN deadline>clock_timestamp() AND EXISTS(SELECT FROM public.cli_device_accounts
    WHERE device_id=device AND tenant_id=tenant AND user_id=author);
END
$bind$;
REVOKE ALL ON FUNCTION public.cli_bind_device_account(uuid,uuid,uuid,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_bind_device_account(uuid,uuid,uuid,text) TO system_role;

-- 协议仅选择入口，不能代替身份、证明和原登录检查。未指定时兼容旧事务。
CREATE FUNCTION public.cli_protocol() RETURNS smallint LANGUAGE sql STABLE
SET search_path=pg_catalog,pg_temp AS $protocol$
  SELECT CASE coalesce(nullif(current_setting('app.cli_protocol',true),''),'2')
    WHEN '2' THEN 2 WHEN '3' THEN 3 ELSE 0 END::smallint
$protocol$;
REVOKE ALL ON FUNCTION public.cli_protocol() FROM PUBLIC,app_user,system_role;

CREATE FUNCTION public.cli_issue_pair(
  ref uuid, device uuid, entry uuid, who text, kind text, code text, proof_hash text, version integer
) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $begin$
DECLARE
  t timestamptz;
  account public.cli_device_accounts%ROWTYPE;
  prior public.cli_pair_sessions%ROWTYPE;
BEGIN
  IF public.cli_protocol()<>version THEN RETURN NULL; END IF;
  IF device IS NOT NULL THEN
    PERFORM FROM public.cli_devices WHERE id=device AND disabled_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  IF version=3 THEN
    SELECT a.* INTO account FROM public.cli_device_accounts a
      JOIN public.tenant_members m USING(tenant_id,user_id)
      WHERE a.device_id=device AND m.role='owner';
    IF NOT FOUND THEN RETURN NULL; END IF;
  ELSIF entry IS NULL OR who IS NULL THEN RETURN NULL;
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
    INSERT INTO public.cli_pair_sessions(id,device_id,entry_id,assistant,mode,pair_code,proof_digest,created_at,pending_until,
      protocol,tenant_id,user_id)
      VALUES(ref,device,entry,who,kind,code,proof_hash,t,t+interval '10 minutes',version,account.tenant_id,account.user_id);
    RETURN t+interval '10 minutes';
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO prior FROM public.cli_pair_sessions s WHERE s.id=ref FOR SHARE;
    IF NOT FOUND THEN
      IF EXISTS(SELECT FROM public.cli_pair_codes WHERE session_id=ref) THEN RETURN NULL; END IF;
      RAISE;
    END IF;
    IF prior.protocol IS DISTINCT FROM version OR prior.device_id IS DISTINCT FROM device
      OR prior.entry_id IS DISTINCT FROM entry OR prior.assistant IS DISTINCT FROM who
      OR prior.mode IS DISTINCT FROM kind OR prior.proof_digest IS DISTINCT FROM proof_hash
      OR prior.pair_code IS DISTINCT FROM code THEN
      RETURN NULL;
    END IF;
    IF prior.bound_at IS NOT NULL THEN
      RAISE EXCEPTION 'pair already consumed' USING ERRCODE='23505',CONSTRAINT='cli_pair_codes_pkey';
    END IF;
    IF prior.ended_at IS NOT NULL OR prior.pending_until<=clock_timestamp() THEN RETURN NULL; END IF;
    RETURN prior.pending_until;
  END;
END
$begin$;
REVOKE ALL ON FUNCTION public.cli_issue_pair(uuid,uuid,uuid,text,text,text,text,integer) FROM PUBLIC,app_user,system_role;

CREATE OR REPLACE FUNCTION public.cli_begin_pair(
  ref uuid, device uuid, entry uuid, who text, kind text, code text, proof_hash text
) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $old$
  SELECT public.cli_issue_pair(ref,device,entry,who,kind,code,proof_hash,2)
$old$;
CREATE FUNCTION public.cli_begin_shared_pair(ref uuid,device uuid,code text,proof_hash text)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $shared$
  SELECT public.cli_issue_pair(ref,device,NULL,NULL,'independent',code,proof_hash,3)
$shared$;
REVOKE ALL ON FUNCTION public.cli_begin_shared_pair(uuid,uuid,text,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_begin_shared_pair(uuid,uuid,text,text) TO system_role;

CREATE OR REPLACE FUNCTION public.cli_preview_pair(code text)
RETURNS TABLE(session_id uuid,device_name text,assistant text,pending_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $preview$
  SELECT p.id,coalesce(d.display_name,'本机'),p.assistant,p.pending_until
    FROM public.cli_pair_sessions p LEFT JOIN public.cli_devices d ON d.id=p.device_id
    WHERE p.protocol=2 AND p.pair_code=code AND p.bound_at IS NULL AND p.ended_at IS NULL
      AND p.pending_until>clock_timestamp() AND d.disabled_at IS NULL
$preview$;

CREATE FUNCTION public.cli_preview_shared_pair(code text,tenant uuid,author uuid)
RETURNS TABLE(session_id uuid,device_name text,assistant text,pending_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $preview$
  SELECT p.id,coalesce(d.display_name,'本机'),p.assistant,p.pending_until
    FROM public.cli_pair_sessions p JOIN public.cli_devices d ON d.id=p.device_id
    JOIN public.tenant_members m ON m.tenant_id=p.tenant_id AND m.user_id=p.user_id AND m.role='owner'
    WHERE p.protocol=3 AND p.tenant_id=tenant AND p.user_id=author
      AND p.pair_code=code AND p.bound_at IS NULL AND p.ended_at IS NULL
      AND p.pending_until>clock_timestamp() AND d.disabled_at IS NULL
$preview$;
REVOKE ALL ON FUNCTION public.cli_preview_shared_pair(text,uuid,uuid) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_preview_shared_pair(text,uuid,uuid) TO system_role;

CREATE OR REPLACE FUNCTION public.cli_pair_principal(ref uuid,device uuid,code text,proof_hash text)
RETURNS TABLE(entry_id uuid,assistant text,pending_until timestamptz,tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $principal$
  SELECT p.entry_id,p.assistant,CASE WHEN p.bound_at IS NULL THEN p.pending_until END,g.tenant_id,g.user_id
    FROM public.cli_pair_sessions p
    LEFT JOIN public.cli_devices d ON d.id=p.device_id
    LEFT JOIN public.cli_issued_principal(code) g ON p.bound_at IS NOT NULL
    WHERE p.protocol=public.cli_protocol() AND p.id=ref AND p.device_id IS NOT DISTINCT FROM device AND p.pair_code=code
      AND p.proof_digest=proof_hash AND p.ended_at IS NULL AND d.disabled_at IS NULL
      AND (g.user_id IS NOT NULL OR (p.bound_at IS NULL AND p.pending_until>clock_timestamp()))
$principal$;

CREATE OR REPLACE FUNCTION public.cli_pending_pair(ref uuid,code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $pending$
DECLARE p public.cli_pair_sessions%ROWTYPE;
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=ref AND pair_code=code) THEN RETURN 'invalid'; END IF;
  IF NOT public.cli_lock_pair(ref,true) THEN RETURN 'invalid'; END IF;
  SELECT * INTO STRICT p FROM public.cli_pair_sessions WHERE id=ref AND pair_code=code;
  IF p.protocol<>public.cli_protocol() OR (p.protocol=3 AND (
    p.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid OR
    p.user_id IS DISTINCT FROM nullif(current_setting('app.user_id',true),'')::uuid OR
    NOT EXISTS(SELECT FROM public.tenant_members m WHERE m.tenant_id=p.tenant_id
      AND m.user_id=p.user_id AND m.role='owner')
  )) THEN RETURN 'invalid'; END IF;
  IF p.bound_at IS NOT NULL THEN RETURN 'used'; END IF;
  IF p.ended_at IS NOT NULL OR p.pending_until<=clock_timestamp() THEN RETURN 'invalid'; END IF;
  RETURN 'pending';
END
$pending$;

CREATE OR REPLACE FUNCTION public.cli_owned_pair(ref uuid)
RETURNS TABLE(binding jsonb,enabled boolean)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $owned$
  SELECT jsonb_build_object('session_id',s.id,'device_name',coalesce(d.display_name,'本机'),
           'mode',s.mode) || CASE WHEN s.protocol=3 THEN jsonb_build_object('sharing','device')
             ELSE jsonb_build_object('assistant',s.assistant) END,s.ended_at IS NULL AND d.disabled_at IS NULL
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

ALTER FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) RENAME TO cli_end_principal_0048;
REVOKE ALL ON FUNCTION public.cli_end_principal_0048(uuid,uuid,text,text,uuid) FROM system_role;
CREATE FUNCTION public.cli_end_principal(ref uuid,device uuid,code text,proof_hash text,operation uuid)
RETURNS TABLE(tenant_id uuid,user_id uuid,entry_id uuid,assistant text,grant_id uuid,project_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=ref AND protocol=public.cli_protocol())
    THEN RETURN; END IF;
  RETURN QUERY SELECT * FROM public.cli_end_principal_0048(ref,device,code,proof_hash,operation);
END
$guard$;
REVOKE ALL ON FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) FROM PUBLIC,app_user,system_role;
GRANT EXECUTE ON FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) TO system_role;

ALTER FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) RENAME TO cli_end_pair_0048;
REVOKE ALL ON FUNCTION public.cli_end_pair_0048(uuid,uuid,text,text,uuid,uuid) FROM app_user;
CREATE FUNCTION public.cli_end_pair(ref uuid,device uuid,code text,proof_hash text,book uuid,grant_ref uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=ref AND protocol=public.cli_protocol())
    THEN RETURN false; END IF;
  RETURN public.cli_end_pair_0048(ref,device,code,proof_hash,book,grant_ref);
END
$guard$;
REVOKE ALL ON FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) FROM PUBLIC,app_user,system_role;
GRANT EXECUTE ON FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) TO app_user;

ALTER FUNCTION public.cli_renewal_target(uuid,uuid,text,text,boolean) RENAME TO cli_renewal_target_0048;
CREATE FUNCTION public.cli_renewal_target(ref uuid,device uuid,code text,proof_hash text,writing boolean)
RETURNS TABLE(scope text,grant_id uuid,title text,entry_id uuid,assistant text,mode text,device_name text,
  deadline timestamptz,login_until timestamptz,hello text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions WHERE id=ref AND protocol=public.cli_protocol())
    THEN RETURN; END IF;
  RETURN QUERY SELECT * FROM public.cli_renewal_target_0048(ref,device,code,proof_hash,writing);
END
$guard$;
REVOKE ALL ON FUNCTION public.cli_renewal_target(uuid,uuid,text,text,boolean) FROM PUBLIC,app_user,system_role;

ALTER FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text) RENAME TO cli_prepare_handoff_0048;
REVOKE ALL ON FUNCTION public.cli_prepare_handoff_0048(uuid,uuid,uuid,text,text) FROM app_user;
CREATE FUNCTION public.cli_prepare_handoff(book uuid,expected uuid,new_ref uuid,code text,login_digest text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF new_ref IS NULL AND public.cli_protocol()<>2
    THEN RETURN 'invalid'; END IF;
  RETURN public.cli_prepare_handoff_0048(book,expected,new_ref,code,login_digest);
END
$guard$;
REVOKE ALL ON FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text) FROM PUBLIC,app_user,system_role;
GRANT EXECUTE ON FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text) TO app_user;

-- 原预留触发器先锁定设备及申请。再对照实际写入的签发人和登录，失败时连同预留一起撤销。
CREATE FUNCTION public.cli_check_shared_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $grant$
BEGIN
  IF public.cli_protocol()=2 THEN RETURN NEW; END IF;
  IF public.cli_protocol()=3 AND EXISTS(
    SELECT FROM public.cli_pair_sessions p WHERE p.id=NEW.pair_session_id AND p.protocol=3
      AND p.tenant_id=NEW.tenant_id AND p.user_id=NEW.user_id AND p.pair_code=NEW.pair_code
  ) AND public.cli_session_deadline(NEW.session_digest) IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid pair' USING ERRCODE='23514',CONSTRAINT='cli_pair_pending';
END
$grant$;
REVOKE ALL ON FUNCTION public.cli_check_shared_grant() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER verify_cli_project AFTER INSERT ON public.cli_grants
  FOR EACH ROW EXECUTE FUNCTION public.cli_check_shared_grant();
CREATE TRIGGER verify_cli_catalog AFTER INSERT ON public.cli_catalog_grants
  FOR EACH ROW EXECUTE FUNCTION public.cli_check_shared_grant();

ALTER TABLE public.cli_director_turns DROP CONSTRAINT cli_director_turns_check,
  ADD CONSTRAINT cli_reply_shape CHECK (
    num_nonnulls(reply_operation_id,user_message_id,assistant_message_id,answered_at) IN (0,4)
    AND (answered_at IS NOT NULL OR executor IS NULL)
    AND (user_message_id IS NULL OR user_message_id=client_message_id)
  );
CREATE FUNCTION public.cli_check_reply_executor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $reply$
BEGIN
  IF NOT EXISTS(SELECT FROM public.cli_grants g JOIN public.cli_pair_sessions p ON p.id=g.pair_session_id
    WHERE g.id=NEW.grant_id AND p.protocol=3) THEN
    RAISE EXCEPTION 'missing CLI executor' USING ERRCODE='23514',CONSTRAINT='cli_reply_shape';
  END IF;
  RETURN NEW;
END
$reply$;
REVOKE ALL ON FUNCTION public.cli_check_reply_executor() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER verify_cli_reply BEFORE INSERT OR UPDATE ON public.cli_director_turns
  FOR EACH ROW WHEN (NEW.answered_at IS NOT NULL AND NEW.executor IS NULL)
  EXECUTE FUNCTION public.cli_check_reply_executor();
