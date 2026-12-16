-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在没有对话授权和问答时回退，保留原贡献。

DO $down$
BEGIN
  IF to_regclass('public.cli_director_turns') IS NOT NULL THEN
    LOCK TABLE public.cli_grants,public.cli_director_turns,public.cli_contributions IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.cli_grants WHERE director_chat) OR EXISTS (SELECT FROM public.cli_director_turns) THEN
      RAISE EXCEPTION 'cannot remove persisted CLI Director grants or turns';
    END IF;
    DROP TRIGGER reserve_cli_submission ON public.cli_contributions;
    DROP TABLE public.cli_director_turns;
    DROP FUNCTION public.reserve_cli_operation_id();
    DROP TABLE public.cli_operation_ids;
    ALTER TABLE public.cli_grants DROP COLUMN director_chat;
  END IF;
END
$down$;
