-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为章节规范流及历史大小写流提供租户隔离下的统一检索键。

-- 存储生成列使普通租户角色可用文本等值索引；直接查询 lower(stream_id) 在 RLS 下无法使用表达式索引。
-- 此 DDL 会重写现有事件表并持有表锁，升级应在维护窗口执行。
ALTER TABLE event_store ADD COLUMN chapter_stream_key text GENERATED ALWAYS AS (
  CASE WHEN octet_length(stream_id) = 44 AND lower(left(stream_id, 8)) = 'chapter:'
    THEN lower(stream_id) END
) STORED;

CREATE INDEX event_store_tenant_stream_ci_idx ON event_store (tenant_id, chapter_stream_key)
  WHERE chapter_stream_key IS NOT NULL;
