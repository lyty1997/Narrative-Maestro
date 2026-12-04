-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：建立可恢复的自动审核扫描工作集。

DO $$
BEGIN
  IF current_setting('nm.review_workset_backfill', true) IS DISTINCT FROM '1'
     AND EXISTS (SELECT FROM event_store WHERE kind = 'review.auto_requested') THEN
    RAISE EXCEPTION 'existing auto review requests require the db:migrate workset backfill';
  END IF;
END;
$$;

CREATE TABLE auto_review_scan_workset (
  request_id uuid PRIMARY KEY REFERENCES event_store(event_id) ON DELETE RESTRICT,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE INDEX auto_review_scan_workset_order_idx ON auto_review_scan_workset(created_at, request_id);
ALTER TABLE auto_review_scan_workset ENABLE ROW LEVEL SECURITY;
ALTER TABLE auto_review_scan_workset FORCE ROW LEVEL SECURITY;
CREATE POLICY auto_review_scan_workset_current ON auto_review_scan_workset
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON auto_review_scan_workset TO app_user;

CREATE FUNCTION mark_auto_review_scan_workset()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'review.auto_requested' THEN
    INSERT INTO auto_review_scan_workset(request_id, tenant_id, created_at)
    VALUES (NEW.event_id, NEW.tenant_id, NEW.created_at);
  ELSIF NEW.kind IN ('review.report_created', 'review.auto_failed') AND NEW.cause_event_id IS NOT NULL THEN
    INSERT INTO auto_review_scan_workset(request_id, tenant_id, created_at)
    SELECT request.event_id, request.tenant_id, request.created_at
    FROM event_store request
    WHERE request.event_id = NEW.cause_event_id AND request.tenant_id = NEW.tenant_id
      AND request.kind = 'review.auto_requested'
    ON CONFLICT (request_id) DO UPDATE SET generation = gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER event_store_auto_review_workset
AFTER INSERT ON event_store FOR EACH ROW EXECUTE FUNCTION mark_auto_review_scan_workset();
