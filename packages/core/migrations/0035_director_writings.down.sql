-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不丢失现有业务证据时撤销 0035。

DO $down$
BEGIN
  IF to_regclass('public.director_writings') IS NOT NULL THEN
    LOCK TABLE public.conversation_messages,public.director_writings IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.director_writings) OR EXISTS
      (SELECT FROM public.conversation_messages WHERE workspace_context IS NOT NULL OR proposal IS NOT NULL)
    THEN RAISE EXCEPTION 'cannot remove director workspace'; END IF;
    DROP TRIGGER check_reply_proposal ON public.conversation_messages;
    DROP TABLE public.director_writings;
    DROP FUNCTION public.check_writing_pair();
    ALTER TABLE public.conversation_messages DROP COLUMN workspace_context, DROP COLUMN proposal;
  END IF;
END
$down$;
