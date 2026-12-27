-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：旧时限会截短活跃授权时拒绝回退，已失效的授权只能缩短，不能复活。

DO $down$
BEGIN
  IF to_regclass('public.cli_grants') IS NULL OR to_regclass('public.cli_catalog_grants') IS NULL THEN RETURN; END IF;
  LOCK TABLE public.cli_grants, public.cli_catalog_grants IN ACCESS EXCLUSIVE MODE;
  SET LOCAL row_security = off;
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.cli_grants'::regclass
                 AND attname='last_author_activity_at' AND NOT attisdropped) THEN RETURN; END IF;
  -- 保守保留未撤回且截止未到的记录，不在回退过程中模拟一次作者登录。
  IF EXISTS (SELECT FROM public.cli_grants WHERE revoked_at IS NULL AND expires_at>clock_timestamp()
      AND expires_at>created_at+interval '60 minutes')
    OR EXISTS (SELECT FROM public.cli_catalog_grants WHERE revoked_at IS NULL AND expires_at>clock_timestamp()
      AND expires_at>created_at+interval '60 minutes')
  THEN RAISE EXCEPTION 'cannot shorten active CLI grants'; END IF;

  CREATE OR REPLACE FUNCTION public.cli_principal(digest text)
  RETURNS TABLE (tenant_id uuid,user_id uuid)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT g.tenant_id,g.user_id FROM public.cli_grants g
      WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    UNION ALL
    SELECT g.tenant_id,g.user_id FROM public.cli_catalog_grants g
      WHERE g.pair_code = digest AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
  $fn$;
  ALTER POLICY cli_contributions_allowed ON public.cli_contributions
    WITH CHECK (EXISTS (
      SELECT FROM public.cli_grants g
      WHERE g.id=cli_contributions.grant_id AND cli_contributions.kind=ANY(g.allowed) AND g.revoked_at IS NULL
        AND g.expires_at > clock_timestamp() AND public.cli_session_deadline(g.session_digest) IS NOT NULL
    ));
  ALTER POLICY cli_turn_ask ON public.cli_director_turns
    WITH CHECK (reply_operation_id IS NULL AND EXISTS (
      SELECT FROM public.cli_grants g WHERE g.id=cli_director_turns.grant_id AND g.director_chat
      AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() AND public.cli_session_deadline(g.session_digest) IS NOT NULL
    ));
  ALTER POLICY cli_turn_answer ON public.cli_director_turns
    USING (reply_operation_id IS NULL)
    WITH CHECK (reply_operation_id IS NOT NULL AND EXISTS (
      SELECT FROM public.cli_grants g WHERE g.id=cli_director_turns.grant_id AND g.director_chat
      AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() AND public.cli_session_deadline(g.session_digest) IS NOT NULL
    ) AND EXISTS (
      SELECT FROM public.conversation_messages q JOIN public.conversation_messages a
        ON a.reply_to_message_id=q.id AND a.sequence=q.sequence+1 AND a.task_id=q.task_id
      WHERE q.id=cli_director_turns.user_message_id AND a.id=cli_director_turns.assistant_message_id
        AND q.task_id=cli_director_turns.id AND q.sequence=cli_director_turns.expected_revision+1
        AND q.role='user' AND a.role='director' AND q.content=cli_director_turns.question
    ));
  DROP FUNCTION public.cli_grant_writable(uuid,uuid);
  DROP FUNCTION public.record_cli_author_activity(text,uuid,uuid,text);
  DROP TRIGGER cli_project_initial ON public.cli_grants;
  DROP TRIGGER cli_catalog_initial ON public.cli_catalog_grants;
  DROP FUNCTION public.cli_initial_activity();
  -- 已过期或已撤回的延长记录，恢复旧限制时保留原撤销事实。
  UPDATE public.cli_grants SET expires_at=created_at+interval '60 minutes',
    last_author_activity_at=created_at WHERE expires_at>created_at+interval '60 minutes';
  UPDATE public.cli_catalog_grants SET expires_at=created_at+interval '60 minutes',
    last_author_activity_at=created_at WHERE expires_at>created_at+interval '60 minutes';
  ALTER TABLE public.cli_grants DROP COLUMN last_author_activity_at,
    ADD CONSTRAINT cli_grants_lifetime CHECK (expires_at>created_at AND expires_at<=created_at+interval '60 minutes');
  ALTER TABLE public.cli_catalog_grants DROP COLUMN last_author_activity_at,
    ADD CONSTRAINT cli_catalog_grants_check CHECK (expires_at>created_at AND expires_at<=created_at+interval '60 minutes');
END
$down$;
