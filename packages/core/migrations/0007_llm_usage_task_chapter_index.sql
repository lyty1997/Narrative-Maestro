-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为 Writer 按任务与章节恢复完整 LLM usage journal 增加匹配索引。

CREATE INDEX llm_usage_task_chapter_idx
  ON llm_usage_events(tenant_id, task_id, chapter_id, occurred_at, id);
