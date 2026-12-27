-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在没有共享归属和委托历史时恢复旧协议。

LOCK TABLE public.cli_devices, public.cli_pair_sessions, public.cli_grants,
  public.cli_catalog_grants, public.cli_director_turns, public.cli_device_accounts IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT FROM public.cli_device_accounts) OR EXISTS(SELECT FROM public.cli_pair_sessions WHERE protocol=3) THEN
    RAISE EXCEPTION 'shared CLI history requires migration 0049' USING ERRCODE='55000';
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.cli_begin_pair(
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

CREATE OR REPLACE FUNCTION public.cli_preview_pair(code text)
RETURNS TABLE(session_id uuid,device_name text,assistant text,pending_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $preview$
  SELECT p.id,coalesce(d.display_name,'本机'),p.assistant,p.pending_until
    FROM public.cli_pair_sessions p LEFT JOIN public.cli_devices d ON d.id=p.device_id
    WHERE p.pair_code=code AND p.bound_at IS NULL AND p.ended_at IS NULL
      AND p.pending_until>clock_timestamp() AND d.disabled_at IS NULL
$preview$;

CREATE OR REPLACE FUNCTION public.cli_pair_principal(ref uuid,device uuid,code text,proof_hash text)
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

CREATE OR REPLACE FUNCTION public.cli_pending_pair(ref uuid,code text) RETURNS text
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

CREATE OR REPLACE FUNCTION public.cli_owned_pair(ref uuid)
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

DROP FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid);
ALTER FUNCTION public.cli_end_principal_0048(uuid,uuid,text,text,uuid) RENAME TO cli_end_principal;
GRANT EXECUTE ON FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) TO system_role;

DROP FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid);
ALTER FUNCTION public.cli_end_pair_0048(uuid,uuid,text,text,uuid,uuid) RENAME TO cli_end_pair;
GRANT EXECUTE ON FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) TO app_user;

DROP FUNCTION public.cli_renewal_target(uuid,uuid,text,text,boolean);
ALTER FUNCTION public.cli_renewal_target_0048(uuid,uuid,text,text,boolean) RENAME TO cli_renewal_target;

DROP FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text);
ALTER FUNCTION public.cli_prepare_handoff_0048(uuid,uuid,uuid,text,text) RENAME TO cli_prepare_handoff;
GRANT EXECUTE ON FUNCTION public.cli_prepare_handoff(uuid,uuid,uuid,text,text) TO app_user;

DROP TRIGGER verify_cli_reply ON public.cli_director_turns;
DROP FUNCTION public.cli_check_reply_executor();
ALTER TABLE public.cli_director_turns DROP CONSTRAINT cli_reply_shape,
  ADD CONSTRAINT cli_director_turns_check CHECK (
    num_nonnulls(reply_operation_id,user_message_id,assistant_message_id,executor,answered_at) IN (0,5)
    AND (user_message_id IS NULL OR user_message_id=client_message_id)
  );
DROP TRIGGER verify_cli_project ON public.cli_grants;
DROP TRIGGER verify_cli_catalog ON public.cli_catalog_grants;
DROP FUNCTION public.cli_check_shared_grant();
DROP FUNCTION public.cli_preview_shared_pair(text,uuid,uuid);
DROP FUNCTION public.cli_begin_shared_pair(uuid,uuid,text,text);
DROP FUNCTION public.cli_issue_pair(uuid,uuid,uuid,text,text,text,text,integer);
DROP FUNCTION public.cli_bind_device_account(uuid,uuid,uuid,text);
DROP FUNCTION public.cli_protocol();
DROP TRIGGER cli_fixed_pair ON public.cli_pair_sessions;
ALTER TABLE public.cli_pair_sessions
  DROP CONSTRAINT cli_pair_shape, DROP CONSTRAINT cli_pair_account,
  DROP COLUMN protocol, DROP COLUMN tenant_id, DROP COLUMN user_id,
  ALTER COLUMN entry_id SET NOT NULL, ALTER COLUMN assistant SET NOT NULL;
DROP TABLE public.cli_device_accounts;
DROP FUNCTION public.cli_fixed_identity();
