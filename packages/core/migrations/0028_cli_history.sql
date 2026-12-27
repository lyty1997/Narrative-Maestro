-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只允许共享同一作品主会话内成对的消息，原许可不增加任何权限。

ALTER TABLE public.cli_grants ADD COLUMN history_message_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
  CHECK (cardinality(history_message_ids)%2=0 AND coalesce(array_ndims(history_message_ids),1)=1);

-- 每项都必须是同一作品主会话内的完整问答。按匹配对数核对总长度，同时拒绝重复和拼接。
CREATE POLICY cli_history_pairs ON public.cli_grants AS RESTRICTIVE FOR INSERT WITH CHECK (
  cardinality(history_message_ids)=0 OR cardinality(history_message_ids)=(
    SELECT count(*)*2 FROM public.conversation_messages q JOIN public.conversation_messages a
      ON a.tenant_id=q.tenant_id AND a.project_id=q.project_id AND a.conversation_id=q.conversation_id
      AND a.reply_to_message_id=q.id AND a.task_id=q.task_id AND a.role='director' AND a.sequence=q.sequence+1
    WHERE q.tenant_id=cli_grants.tenant_id AND q.project_id=cli_grants.project_id AND q.role='user'
      AND q.id=ANY(cli_grants.history_message_ids) AND a.id=ANY(cli_grants.history_message_ids)
  )
);
CREATE INDEX cli_director_messages_idx ON public.cli_director_turns(user_message_id) WHERE user_message_id IS NOT NULL;
