-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除自动审核扫描工作集及事件触发器。

DO $$
BEGIN
  IF to_regclass('public.event_store') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS event_store_auto_review_workset ON event_store;
  END IF;
END;
$$;
DROP FUNCTION IF EXISTS mark_auto_review_scan_workset();
DROP TABLE IF EXISTS auto_review_scan_workset;
