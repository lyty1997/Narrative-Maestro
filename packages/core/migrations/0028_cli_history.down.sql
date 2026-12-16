-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在没有记录过历史授权时回退共享选择。

DO $down$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='cli_grants'
      AND column_name='history_message_ids') THEN
    LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.cli_grants WHERE cardinality(history_message_ids)>0) THEN
      RAISE EXCEPTION 'cannot remove persisted CLI history permissions';
    END IF;
    DROP INDEX public.cli_director_messages_idx;
    DROP POLICY cli_history_pairs ON public.cli_grants;
    ALTER TABLE public.cli_grants DROP COLUMN history_message_ids;
  END IF;
END
$down$;
