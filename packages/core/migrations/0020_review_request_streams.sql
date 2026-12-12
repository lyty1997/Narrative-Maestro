-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按章节索引审核请求归属，恢复旧校验曾排除的跨流结算诊断。

DO $$
BEGIN
  IF current_setting('nm.review_upgrade_checked', true) IS DISTINCT FROM '0020_review_request_streams' THEN
    RAISE EXCEPTION '0020 requires the db:migrate preflight in this transaction';
  END IF;
END;
$$;

-- ALTER TABLE 持有的排他锁覆盖整个迁移事务，直到索引、工作集修复和账本一起提交。
-- 生成列使租户 RLS 内的索引条件只需文本等值比较，保留对原始 JSON 和流名的独立核验。
ALTER TABLE event_store
  ADD COLUMN review_stream_key text GENERATED ALWAYS AS
    (CASE WHEN kind = 'review.auto_requested' AND octet_length(stream_id) = 44 THEN lower(stream_id) END) STORED,
  ADD COLUMN review_entity_key text GENERATED ALWAYS AS
    (CASE WHEN kind = 'review.auto_requested' AND octet_length(entity_ref->>'id') = 36 THEN lower(entity_ref->>'id') END) STORED,
  ADD COLUMN review_payload_key text GENERATED ALWAYS AS
    (CASE WHEN kind = 'review.auto_requested' AND octet_length(payload->>'chapter_id') = 36 THEN lower(payload->>'chapter_id') END) STORED;

CREATE INDEX event_store_review_stream_idx ON event_store (tenant_id, review_stream_key)
  WHERE kind = 'review.auto_requested';
CREATE INDEX event_store_review_entity_idx ON event_store (tenant_id, project_id, review_entity_key)
  WHERE kind = 'review.auto_requested';
CREATE INDEX event_store_review_payload_idx ON event_store (tenant_id, project_id, review_payload_key)
  WHERE kind = 'review.auto_requested';

-- 0018 旧校验可能在不同物理流之间比较 revision。工作集按请求恢复，与章节当前状态无关。
INSERT INTO auto_review_scan_workset(request_id, tenant_id, created_at)
SELECT r.event_id, r.tenant_id, r.created_at FROM event_store r
WHERE r.kind = 'review.auto_requested' AND EXISTS (
  SELECT FROM event_store s WHERE s.tenant_id = r.tenant_id AND s.cause_event_id = r.event_id
    AND s.kind IN ('review.report_created', 'review.auto_failed') AND s.stream_id <> r.stream_id
)
ON CONFLICT (request_id) DO NOTHING;
