-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：保留交稿时声明的助手身份，旧稿保持无署名。

ALTER TABLE public.cli_contributions
  ADD COLUMN executor text CONSTRAINT cli_contribution_executor CHECK (
    executor IN ('codex','codex_subagent','antigravity','claude_code','external_agent')
  );
