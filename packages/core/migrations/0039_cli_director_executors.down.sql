-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：持锁确认旧版可读每一轮署名，拒绝修改或删除历史来迁就降级。

DO $down$
BEGIN
  IF to_regclass('public.cli_director_turns') IS NULL THEN RETURN; END IF;
  LOCK TABLE public.cli_director_turns IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.cli_director_turns'::regclass
                 AND conname='cli_director_executor_v2') THEN RETURN; END IF;
  IF EXISTS (SELECT FROM public.cli_director_turns WHERE executor NOT IN ('codex','codex_subagent'))
  THEN RAISE EXCEPTION 'cannot remove persisted Director executors'; END IF;
  ALTER TABLE public.cli_director_turns
    DROP CONSTRAINT cli_director_executor_v2,
    ADD CONSTRAINT cli_director_turns_executor_check CHECK (executor IN ('codex','codex_subagent'));
END
$down$;
