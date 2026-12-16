-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：封存待答问题与已提交主消息的归属，统一约束同一许可的三类操作号。

ALTER TABLE public.cli_grants ADD COLUMN director_chat boolean NOT NULL DEFAULT false;

-- 未答问题不进入主会话。只有版本仍相同的原轮能一次性登记两条已提交消息。
CREATE TABLE public.cli_director_turns (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  basis_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  expected_revision integer NOT NULL CHECK (expected_revision BETWEEN 0 AND 2147483645),
  client_message_id uuid NOT NULL,
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 4000 AND question ~ '[^[:space:]]'),
  operation_id uuid NOT NULL CHECK (operation_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source text NOT NULL DEFAULT 'external_cli' CHECK (source='external_cli'),
  reply_operation_id uuid CHECK (reply_operation_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]'),
  user_message_id uuid,
  assistant_message_id uuid,
  executor text CHECK (executor IN ('codex','codex_subagent')),
  answered_at timestamptz,
  CHECK (num_nonnulls(reply_operation_id,user_message_id,assistant_message_id,executor,answered_at) IN (0,5)
    AND (user_message_id IS NULL OR user_message_id=client_message_id)),
  FOREIGN KEY (tenant_id,user_id,project_id,grant_id,basis_id)
    REFERENCES public.cli_grants(tenant_id,user_id,project_id,id,basis_id),
  FOREIGN KEY (tenant_id,project_id,conversation_id) REFERENCES public.conversations(tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,conversation_id,user_message_id)
    REFERENCES public.conversation_messages(tenant_id,project_id,conversation_id,id),
  FOREIGN KEY (tenant_id,project_id,conversation_id,assistant_message_id)
    REFERENCES public.conversation_messages(tenant_id,project_id,conversation_id,id),
  CONSTRAINT cli_director_client UNIQUE (conversation_id,client_message_id),
  CONSTRAINT cli_director_version UNIQUE (grant_id,expected_revision)
);
CREATE INDEX cli_turn_question_idx ON public.cli_director_turns(grant_id,operation_id);
CREATE INDEX cli_turn_reply_idx ON public.cli_director_turns(grant_id,reply_operation_id) WHERE reply_operation_id IS NOT NULL;
ALTER TABLE public.cli_director_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_director_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_turn_owner ON public.cli_director_turns
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY cli_turn_ask ON public.cli_director_turns AS RESTRICTIVE FOR INSERT
  WITH CHECK (reply_operation_id IS NULL AND EXISTS (
    SELECT FROM public.cli_grants g WHERE g.id=cli_director_turns.grant_id AND g.director_chat
    AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() AND public.cli_session_deadline(g.session_digest) IS NOT NULL
  ));
CREATE POLICY cli_turn_answer ON public.cli_director_turns AS RESTRICTIVE FOR UPDATE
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
REVOKE ALL ON public.cli_director_turns FROM app_user, system_role;
GRANT SELECT, INSERT, UPDATE(reply_operation_id,user_message_id,assistant_message_id,executor,answered_at)
  ON public.cli_director_turns TO app_user;

-- 旧贡献也占用原操作号。三个动作共享物理唯一键，登记随业务事务一起回滚。
LOCK TABLE public.cli_contributions IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.cli_operation_ids (
  grant_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  PRIMARY KEY (grant_id,operation_id)
);
REVOKE ALL ON public.cli_operation_ids FROM PUBLIC, app_user, system_role;
INSERT INTO public.cli_operation_ids SELECT grant_id,operation_id FROM public.cli_contributions;
CREATE FUNCTION public.reserve_cli_operation_id() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reserve$
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO public.cli_operation_ids VALUES(NEW.grant_id,NEW.operation_id);
  ELSE
    INSERT INTO public.cli_operation_ids VALUES(NEW.grant_id,NEW.reply_operation_id);
  END IF;
  RETURN NEW;
END
$reserve$;
REVOKE ALL ON FUNCTION public.reserve_cli_operation_id() FROM PUBLIC;
CREATE TRIGGER reserve_cli_submission AFTER INSERT ON public.cli_contributions
  FOR EACH ROW EXECUTE FUNCTION public.reserve_cli_operation_id();
CREATE TRIGGER reserve_cli_turn AFTER INSERT OR UPDATE OF reply_operation_id ON public.cli_director_turns
  FOR EACH ROW EXECUTE FUNCTION public.reserve_cli_operation_id();
