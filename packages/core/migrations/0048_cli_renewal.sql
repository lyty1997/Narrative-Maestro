-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：登记短时的本人确认挑战，按同一委托、原截止和锁后时钟一次性消费。

CREATE TABLE public.cli_renewal_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.cli_pair_sessions(id),
  operation_id uuid NOT NULL CHECK (substring(operation_id::text,15,1)='7'),
  grant_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('project','catalog')),
  expected_expires_at timestamptz NOT NULL,
  challenge bytea NOT NULL CHECK (octet_length(challenge)=32),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  UNIQUE(session_id,operation_id),
  CHECK (created_at<expires_at AND expires_at<=least(created_at+interval '120 seconds',expected_expires_at)),
  CHECK (consumed_at>=created_at AND consumed_at<expires_at)
);
REVOKE ALL ON public.cli_renewal_challenges FROM PUBLIC,app_user,system_role;
-- 过期、消费或失效后抹去随机值，保留操作号。即使没有后续流量也按服务端时钟拒绝。
CREATE INDEX cli_renewal_expiry ON public.cli_renewal_challenges(expires_at)
  WHERE challenge<>decode(repeat('00',32),'hex');

-- 只投影核对授权所需的字段，书目不展开列表，单书不取材料、问题或历史。
-- 在作品、设备和委托之后锁原授权和登录，所有时间判定均在锁后进行。
CREATE FUNCTION public.cli_renewal_target(ref uuid,device uuid,code text,proof_hash text,writing boolean)
RETURNS TABLE(scope text,grant_id uuid,title text,entry_id uuid,assistant text,mode text,device_name text,
  deadline timestamptz,login_until timestamptz,hello text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $target$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  book uuid;
  digest text;
  t timestamptz;
BEGIN
  IF device IS NULL OR writing IS NULL THEN RETURN; END IF;
  SELECT g.project_id,g.id INTO book,grant_id FROM public.cli_grants g
    WHERE g.pair_session_id=ref AND g.pair_code=code AND g.tenant_id=tenant AND g.user_id=author;
  IF FOUND THEN
    scope := 'project';
  ELSE
    SELECT g.id INTO grant_id FROM public.cli_catalog_grants g
      WHERE g.pair_session_id=ref AND g.pair_code=code AND g.tenant_id=tenant AND g.user_id=author;
    IF NOT FOUND THEN RETURN; END IF;
    scope := 'catalog';
  END IF;
  IF NOT public.cli_lock_source(scope,book,grant_id) THEN RETURN; END IF;
  SELECT p.entry_id,p.assistant,p.mode,d.display_name,CASE WHEN writing THEN d.hello_public_key END
    INTO entry_id,assistant,mode,device_name,hello
    FROM public.cli_pair_sessions p JOIN public.cli_devices d ON d.id=p.device_id
    WHERE p.id=ref AND p.device_id=device AND p.proof_digest=proof_hash AND p.pair_code=code
      AND d.disabled_at IS NULL AND p.ended_at IS NULL AND p.bound_at IS NOT NULL;
  IF NOT FOUND THEN RETURN; END IF;
  IF book IS NOT NULL THEN
    SELECT b.title INTO title FROM public.projects b
      WHERE b.id=book AND b.tenant_id=tenant AND b.deleted_at IS NULL;
    IF NOT FOUND THEN RETURN; END IF;
    IF writing THEN
      PERFORM FROM public.cli_grants g WHERE g.id=grant_id FOR UPDATE;
    END IF;
    SELECT g.expires_at,g.session_digest INTO deadline,digest FROM public.cli_grants g
      WHERE g.id=grant_id AND g.pair_session_id=ref AND g.tenant_id=tenant AND g.user_id=author
        AND g.revoked_at IS NULL AND g.retired_at IS NULL FOR SHARE;
  ELSE
    IF writing THEN
      PERFORM FROM public.cli_catalog_grants g WHERE g.id=grant_id FOR UPDATE;
    END IF;
    SELECT g.expires_at,g.session_digest INTO deadline,digest FROM public.cli_catalog_grants g
      WHERE g.id=grant_id AND g.pair_session_id=ref AND g.tenant_id=tenant AND g.user_id=author
        AND g.revoked_at IS NULL FOR SHARE;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  login_until := public.cli_session_deadline(digest);
  t := clock_timestamp();
  IF login_until IS NOT NULL AND login_until>t AND deadline>t THEN RETURN NEXT; END IF;
END
$target$;
REVOKE ALL ON FUNCTION public.cli_renewal_target(uuid,uuid,text,text,boolean) FROM PUBLIC,app_user,system_role;

CREATE FUNCTION public.cli_renewal_status(ref uuid,device uuid,code text,proof_hash text)
RETURNS TABLE(scope text,grant_id uuid,title text,entry_id uuid,assistant text,mode text,device_name text,
  deadline timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $status$
  SELECT t.scope,t.grant_id,t.title,t.entry_id,t.assistant,t.mode,t.device_name,t.deadline
    FROM public.cli_renewal_target(ref,device,code,proof_hash,false) t
$status$;

-- new_bytes 只由服务端生成。本人确认时固定到旧挑战 ID，不能用错误的确认补发一次挑战。
CREATE FUNCTION public.cli_renewal_challenge(ref uuid,device uuid,code text,proof_hash text,
  original uuid,operation uuid,wanted uuid,new_bytes bytea)
RETURNS TABLE(allowed boolean,challenge_id uuid,raw_bytes bytea,challenge_until timestamptz,
  grant_until timestamptz,public_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $issue$
DECLARE
  a record;
  c public.cli_renewal_challenges%ROWTYPE;
  t timestamptz;
  erased constant bytea := decode(repeat('00',32),'hex');
BEGIN
  SELECT * INTO a FROM public.cli_renewal_target(ref,device,code,proof_hash,true);
  IF NOT FOUND THEN RETURN; END IF;
  allowed := false;
  IF a.grant_id IS DISTINCT FROM original OR a.hello IS NULL OR operation IS NULL
    OR (wanted IS NULL)=(new_bytes IS NULL) THEN RETURN NEXT; RETURN; END IF;
  SELECT * INTO c FROM public.cli_renewal_challenges x
    WHERE x.session_id=ref AND x.operation_id=operation FOR UPDATE;
  t := clock_timestamp();
  IF a.login_until<=t OR a.deadline<=t THEN RETURN; END IF;
  IF a.deadline>t+interval '300 seconds' OR a.login_until<=a.deadline THEN RETURN NEXT; RETURN; END IF;
  IF c.id IS NULL THEN
    IF wanted IS NOT NULL OR octet_length(new_bytes)<>32 OR new_bytes=erased THEN RETURN NEXT; RETURN; END IF;
    INSERT INTO public.cli_renewal_challenges(
      session_id,operation_id,grant_id,scope,expected_expires_at,challenge,created_at,expires_at)
    VALUES(ref,operation,original,a.scope,a.deadline,new_bytes,t,least(t+interval '120 seconds',a.deadline))
    RETURNING * INTO c;
    UPDATE public.cli_renewal_challenges SET challenge=erased WHERE id IN (
      SELECT x.id FROM public.cli_renewal_challenges x WHERE x.expires_at<=t
        AND x.challenge<>decode(repeat('00',32),'hex')
        ORDER BY x.expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
    );
  END IF;
  t := clock_timestamp();
  IF a.login_until<=t OR a.deadline<=t THEN RETURN; END IF;
  IF c.grant_id<>original OR c.scope<>a.scope OR c.expected_expires_at<>a.deadline OR c.consumed_at IS NOT NULL
    OR c.expires_at<=t OR c.created_at>t OR c.challenge=erased OR (wanted IS NOT NULL AND c.id<>wanted)
    THEN RETURN NEXT; RETURN; END IF;
  allowed := true;
  challenge_id := c.id;
  raw_bytes := c.challenge;
  challenge_until := c.expires_at;
  grant_until := c.expected_expires_at;
  IF wanted IS NOT NULL THEN public_key := a.hello; END IF;
  RETURN NEXT;
END
$issue$;

-- 仅在应用服务用登记公钥验证原字节之后调用。再次检查时钟，绝不接收客户指定的时间。
CREATE FUNCTION public.cli_consume_renewal(ref uuid,device uuid,code text,proof_hash text,
  original uuid,operation uuid,wanted uuid,verified_bytes bytea)
RETURNS TABLE(extended_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $consume$
DECLARE
  a record;
  c public.cli_renewal_challenges%ROWTYPE;
  t timestamptz;
  erased constant bytea := decode(repeat('00',32),'hex');
BEGIN
  SELECT * INTO a FROM public.cli_renewal_target(ref,device,code,proof_hash,true);
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO c FROM public.cli_renewal_challenges x
    WHERE x.id=wanted AND x.session_id=ref AND x.operation_id=operation FOR UPDATE;
  t := clock_timestamp();
  IF a.login_until<=t OR a.deadline<=t THEN RETURN; END IF;
  IF a.hello IS NULL OR a.grant_id IS DISTINCT FROM original OR a.deadline>t+interval '300 seconds'
    OR a.login_until<=a.deadline OR c.id IS NULL OR c.grant_id<>original OR c.scope<>a.scope
    OR c.expected_expires_at<>a.deadline OR c.created_at>t OR c.expires_at<=t OR c.consumed_at IS NOT NULL
    OR c.challenge=erased OR c.challenge IS DISTINCT FROM verified_bytes THEN RETURN NEXT; RETURN; END IF;
  extended_until := least(a.login_until,t+interval '60 minutes');
  UPDATE public.cli_renewal_challenges SET consumed_at=t,challenge=erased WHERE id=wanted;
  -- UPDATE 计数包含值未变的行。两项写入均按数据库微秒精度核对，失败不得提交成功回执。
  IF a.scope='project' THEN
    UPDATE public.cli_grants SET last_author_activity_at=t,expires_at=extended_until WHERE id=original;
    PERFORM FROM public.cli_grants g WHERE g.id=original AND g.pair_session_id=ref
      AND g.revoked_at IS NULL AND g.retired_at IS NULL AND g.last_author_activity_at=t AND g.expires_at=extended_until;
  ELSE
    UPDATE public.cli_catalog_grants SET last_author_activity_at=t,expires_at=extended_until WHERE id=original;
    PERFORM FROM public.cli_catalog_grants g WHERE g.id=original AND g.pair_session_id=ref
      AND g.revoked_at IS NULL AND g.last_author_activity_at=t AND g.expires_at=extended_until;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'renewal was not applied'; END IF;
  PERFORM FROM public.cli_renewal_challenges x WHERE x.id=wanted AND x.session_id=ref
    AND x.operation_id=operation AND x.grant_id=original AND x.consumed_at=t AND x.challenge=erased;
  IF NOT FOUND THEN RAISE EXCEPTION 'renewal was not recorded'; END IF;
  RETURN NEXT;
END
$consume$;

REVOKE ALL ON FUNCTION public.cli_renewal_status(uuid,uuid,text,text),
  public.cli_renewal_challenge(uuid,uuid,text,text,uuid,uuid,uuid,bytea),
  public.cli_consume_renewal(uuid,uuid,text,text,uuid,uuid,uuid,bytea) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_renewal_status(uuid,uuid,text,text),
  public.cli_renewal_challenge(uuid,uuid,text,text,uuid,uuid,uuid,bytea),
  public.cli_consume_renewal(uuid,uuid,text,text,uuid,uuid,uuid,bytea) TO app_user;

-- 网页活动、交接、移除电脑或退出都使原截止失效。清理不删除防重编号。
CREATE FUNCTION public.cli_expire_renewals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $expire$
DECLARE erased constant bytea := decode(repeat('00',32),'hex');
BEGIN
  UPDATE public.cli_renewal_challenges SET challenge=erased
    WHERE session_id=NEW.pair_session_id AND challenge<>erased;
  RETURN NEW;
END
$expire$;
REVOKE ALL ON FUNCTION public.cli_expire_renewals() FROM PUBLIC,app_user,system_role;
CREATE TRIGGER cli_project_expire_renewals AFTER UPDATE OF expires_at,revoked_at,retired_at ON public.cli_grants
  FOR EACH ROW WHEN (NEW.pair_session_id IS NOT NULL AND
    (NEW.expires_at<>OLD.expires_at OR NEW.revoked_at IS NOT NULL OR NEW.retired_at IS NOT NULL))
  EXECUTE FUNCTION public.cli_expire_renewals();
CREATE TRIGGER cli_catalog_expire_renewals AFTER UPDATE OF expires_at,revoked_at ON public.cli_catalog_grants
  FOR EACH ROW WHEN (NEW.pair_session_id IS NOT NULL AND
    (NEW.expires_at<>OLD.expires_at OR NEW.revoked_at IS NOT NULL))
  EXECUTE FUNCTION public.cli_expire_renewals();
