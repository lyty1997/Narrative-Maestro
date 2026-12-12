-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：保留旧版无自动审核请求的在审章节身份，不伪造历史审核依据。

-- 回填与预检必须共享同一事务和锁；直接执行不能绕过旧请求、Rule 与结算校验。
DO $$
BEGIN
  IF current_setting('nm.review_upgrade_checked', true) IS DISTINCT FROM '1'
     AND (EXISTS (SELECT FROM rules)
          OR EXISTS (SELECT FROM chapters WHERE status = 'REVIEWING' AND deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'legacy review backfill requires the db:migrate preflight';
  END IF;
END;
$$;

CREATE TABLE legacy_review_unresolved (
  chapter_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  chapter_revision integer NOT NULL CHECK (chapter_revision > 0),
  git_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT legacy_review_unresolved_chapter_fk
    FOREIGN KEY (tenant_id, project_id, chapter_id)
    REFERENCES chapters(tenant_id, project_id, id) ON DELETE RESTRICT
);

ALTER TABLE legacy_review_unresolved ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_review_unresolved FORCE ROW LEVEL SECURITY;
CREATE POLICY legacy_review_unresolved_current ON legacy_review_unresolved
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 默认权限可能给 system_role 写权限；标记只能由迁移管理连接写入。
REVOKE ALL ON legacy_review_unresolved FROM app_user, system_role;
GRANT SELECT ON legacy_review_unresolved TO app_user, system_role;
CREATE TRIGGER legacy_review_unresolved_no_update
BEFORE UPDATE OR DELETE ON legacy_review_unresolved
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

INSERT INTO legacy_review_unresolved (chapter_id, tenant_id, project_id, chapter_revision, git_ref)
-- 0020 的索引尚未建立。一次归集历史请求的三个归属提示，与旧章节按租户、流键做等值连接。
WITH request_hints AS MATERIALIZED (
  SELECT DISTINCT e.tenant_id, hint.stream, hint.project_id
  FROM event_store e CROSS JOIN LATERAL (VALUES
    (lower(e.stream_id), NULL::uuid),
    ('chapter:' || lower(e.entity_ref->>'id'), e.project_id),
    ('chapter:' || lower(e.payload->>'chapter_id'), e.project_id)
  ) AS hint(stream, project_id)
  WHERE e.kind = 'review.auto_requested' AND hint.stream IS NOT NULL
)
SELECT c.id, c.tenant_id, c.project_id, c.revision, c.git_ref
FROM chapters c
JOIN projects p ON p.id = c.project_id AND p.tenant_id = c.tenant_id
WHERE c.status = 'REVIEWING' AND c.deleted_at IS NULL AND p.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT FROM request_hints h
    WHERE h.tenant_id = c.tenant_id AND h.stream = 'chapter:' || c.id::text
      AND (h.project_id IS NULL OR h.project_id = c.project_id)
  );
