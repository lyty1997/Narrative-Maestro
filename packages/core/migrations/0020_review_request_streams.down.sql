-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除章节审核查找索引，保留待诊断的扫描事实。

DROP INDEX IF EXISTS event_store_review_payload_idx, event_store_review_entity_idx, event_store_review_stream_idx;
ALTER TABLE IF EXISTS event_store DROP COLUMN IF EXISTS review_stream_key,
  DROP COLUMN IF EXISTS review_entity_key, DROP COLUMN IF EXISTS review_payload_key;
