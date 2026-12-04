-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回退自动审核扫描及唯一结算索引。

DROP INDEX IF EXISTS event_store_auto_review_settlement_idx;
DROP INDEX IF EXISTS event_store_auto_review_scan_idx;
