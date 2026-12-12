-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除章节历史检索键与索引，保留原始事件和物理流。

DROP INDEX IF EXISTS event_store_tenant_stream_ci_idx;
ALTER TABLE IF EXISTS event_store DROP COLUMN IF EXISTS chapter_stream_key;
