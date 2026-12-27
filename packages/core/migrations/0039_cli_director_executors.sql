-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：扩大原轮回答的声明词表，保留待答与已交回字段的成组约束。

ALTER TABLE public.cli_director_turns
  DROP CONSTRAINT cli_director_turns_executor_check,
  ADD CONSTRAINT cli_director_executor_v2 CHECK (
    executor IN ('codex','codex_subagent','antigravity','claude_code','external_agent')
  );
