-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为自动审核的系统扫描与请求唯一结算建立数据库索引。

CREATE INDEX event_store_auto_review_scan_idx ON event_store(kind, created_at, event_id);

-- 新审核成功和最终失败共享一条 settlement 槽；并发写入不得生成两种终态。
CREATE UNIQUE INDEX event_store_auto_review_settlement_idx
  ON event_store(tenant_id, cause_event_id)
  WHERE cause_event_id IS NOT NULL AND kind IN ('review.report_created', 'review.auto_failed');
