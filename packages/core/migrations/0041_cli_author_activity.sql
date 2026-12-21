-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按原授权记录最后一次作者操作，锁定作品、授权和原登录后才读数据库时间。

SET LOCAL row_security = off;
LOCK TABLE public.cli_grants, public.cli_catalog_grants IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.cli_grants ADD COLUMN last_author_activity_at timestamptz;
ALTER TABLE public.cli_catalog_grants ADD COLUMN last_author_activity_at timestamptz;
UPDATE public.cli_grants SET last_author_activity_at=created_at;
UPDATE public.cli_catalog_grants SET last_author_activity_at=created_at;

ALTER TABLE public.cli_grants
  DROP CONSTRAINT cli_grants_lifetime,
  ALTER COLUMN last_author_activity_at SET NOT NULL,
  ADD CONSTRAINT cli_grants_lifetime CHECK (
    created_at <= last_author_activity_at AND last_author_activity_at < expires_at AND
    expires_at <= last_author_activity_at + interval '60 minutes'
  );
ALTER TABLE public.cli_catalog_grants
  DROP CONSTRAINT cli_catalog_grants_check,
  ALTER COLUMN last_author_activity_at SET NOT NULL,
  ADD CONSTRAINT cli_catalog_lifetime CHECK (
    created_at <= last_author_activity_at AND last_author_activity_at < expires_at AND
    expires_at <= last_author_activity_at + interval '60 minutes'
  );

-- 兼容尚未携带新列的签发端，同时拒绝自报较晚的活动时刻。
CREATE FUNCTION public.cli_initial_activity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $initial$
BEGIN
  IF NEW.last_author_activity_at IS NOT NULL AND NEW.last_author_activity_at <> NEW.created_at THEN
    RAISE EXCEPTION 'invalid initial CLI activity' USING ERRCODE='23514';
  END IF;
  NEW.last_author_activity_at := NEW.created_at;
  RETURN NEW;
END
$initial$;
REVOKE ALL ON FUNCTION public.cli_initial_activity() FROM PUBLIC;
CREATE TRIGGER cli_project_initial BEFORE INSERT ON public.cli_grants
  FOR EACH ROW EXECUTE FUNCTION public.cli_initial_activity();
CREATE TRIGGER cli_catalog_initial BEFORE INSERT ON public.cli_catalog_grants
  FOR EACH ROW EXECUTE FUNCTION public.cli_initial_activity();

-- 原有撤权策略和 UPDATE(revoked_at) 列权限保持。只允许此入口以原登录更新同一份授权。
CREATE FUNCTION public.record_cli_author_activity(
  activity_scope text, book uuid, grant_ref uuid, login_digest text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $activity$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  previous_deadline timestamptz;
  session_deadline timestamptz;
  observed timestamptz;
  new_deadline timestamptz;
BEGIN
  IF activity_scope='project' AND book IS NOT NULL THEN
    PERFORM FROM public.projects p WHERE p.tenant_id=tenant AND p.id=book AND p.deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT g.expires_at INTO previous_deadline FROM public.cli_grants g
      WHERE g.tenant_id=tenant AND g.user_id=author AND g.project_id=book
        AND g.id=grant_ref AND g.session_digest=login_digest AND g.revoked_at IS NULL
      FOR UPDATE;
  ELSIF activity_scope='catalog' AND book IS NULL THEN
    SELECT g.expires_at INTO previous_deadline FROM public.cli_catalog_grants g
      WHERE g.tenant_id=tenant AND g.user_id=author AND g.id=grant_ref
        AND g.session_digest=login_digest AND g.revoked_at IS NULL
      FOR UPDATE;
  ELSE
    RETURN false;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;

  -- 原登录及成员行也可能在等待。所有行锁到手前的时间都不能用于续期。
  session_deadline := public.cli_session_deadline(login_digest);
  observed := clock_timestamp();
  IF session_deadline IS NULL OR session_deadline <= observed OR previous_deadline <= observed THEN
    RETURN false;
  END IF;
  new_deadline := least(session_deadline, observed + interval '60 minutes');
  IF new_deadline <= previous_deadline THEN RETURN false; END IF;
  IF activity_scope='project' THEN
    UPDATE public.cli_grants SET last_author_activity_at=observed,expires_at=new_deadline WHERE id=grant_ref;
  ELSE
    UPDATE public.cli_catalog_grants SET last_author_activity_at=observed,expires_at=new_deadline WHERE id=grant_ref;
  END IF;
  RETURN FOUND;
END
$activity$;
REVOKE ALL ON FUNCTION public.record_cli_author_activity(text,uuid,uuid,text) FROM PUBLIC, system_role;
GRANT EXECUTE ON FUNCTION public.record_cli_author_activity(text,uuid,uuid,text) TO app_user;

-- 单书要求作品仍可见。书目可为空，查询时再逐本过滤。业务锁定后仍要再次判定。
CREATE OR REPLACE FUNCTION public.cli_principal(digest text)
RETURNS TABLE (tenant_id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.tenant_id,g.user_id FROM (
    SELECT c.tenant_id,c.user_id,c.session_digest,c.expires_at FROM public.cli_grants c
      JOIN public.projects p ON p.tenant_id=c.tenant_id AND p.id=c.project_id AND p.deleted_at IS NULL
      WHERE c.pair_code=digest AND c.revoked_at IS NULL
    UNION ALL
    SELECT tenant_id,user_id,session_digest,expires_at FROM public.cli_catalog_grants
      WHERE pair_code=digest AND revoked_at IS NULL
  ) g
  WHERE g.expires_at>clock_timestamp() AND EXISTS (
    SELECT FROM public.sessions s JOIN public.tenant_members m ON s.user_id=m.user_id
    WHERE m.tenant_id=g.tenant_id AND m.role='owner' AND s.user_id=g.user_id
      AND s.expires>clock_timestamp() AND encode(sha256(convert_to(s.session_token,'UTF8')),'hex')=g.session_digest
  )
$fn$;

-- 不能依赖 AND 子句的执行顺序。原先先读时钟、再等登录行，会允许已过期的交稿和对话写入。
-- 用调用者的 RLS 重新锁定原件，保持作品、授权、登录的顺序。只判断权限，不续期。
CREATE FUNCTION public.cli_grant_writable(book uuid,grant_ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $live$
DECLARE
  grant_deadline timestamptz;
  login_digest text;
  session_deadline timestamptz;
  observed timestamptz;
BEGIN
  PERFORM FROM public.projects p WHERE p.id=book AND p.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT g.expires_at,g.session_digest INTO grant_deadline,login_digest FROM public.cli_grants g
    WHERE g.project_id=book AND g.id=grant_ref AND g.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  session_deadline := public.cli_session_deadline(login_digest);
  observed := clock_timestamp();
  RETURN session_deadline IS NOT NULL AND observed<session_deadline AND observed<grant_deadline;
END
$live$;
REVOKE ALL ON FUNCTION public.cli_grant_writable(uuid,uuid) FROM PUBLIC, system_role;
GRANT EXECUTE ON FUNCTION public.cli_grant_writable(uuid,uuid) TO app_user;

ALTER POLICY cli_contributions_allowed ON public.cli_contributions
  WITH CHECK (EXISTS (
    SELECT FROM public.cli_grants g
    WHERE g.id=cli_contributions.grant_id AND cli_contributions.kind=ANY(g.allowed) AND public.cli_grant_writable(g.project_id,g.id)
  ));
ALTER POLICY cli_turn_ask ON public.cli_director_turns
  WITH CHECK (reply_operation_id IS NULL AND EXISTS (
    SELECT FROM public.cli_grants g WHERE g.id=cli_director_turns.grant_id AND g.director_chat
    AND public.cli_grant_writable(g.project_id,g.id)
  ));
ALTER POLICY cli_turn_answer ON public.cli_director_turns
  USING (reply_operation_id IS NULL)
  WITH CHECK (reply_operation_id IS NOT NULL AND EXISTS (
    SELECT FROM public.cli_grants g WHERE g.id=cli_director_turns.grant_id AND g.director_chat
    AND public.cli_grant_writable(g.project_id,g.id)
  ) AND EXISTS (
    SELECT FROM public.conversation_messages q JOIN public.conversation_messages a
      ON a.reply_to_message_id=q.id AND a.sequence=q.sequence+1 AND a.task_id=q.task_id
    WHERE q.id=cli_director_turns.user_message_id AND a.id=cli_director_turns.assistant_message_id
      AND q.task_id=cli_director_turns.id AND q.sequence=cli_director_turns.expected_revision+1
      AND q.role='user' AND a.role='director' AND q.content=cli_director_turns.question
  ));
