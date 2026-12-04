-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为 Reviewer 报告追加不可改写的 Rule 与作者意图审核基线。

-- db-migrate 在同一事务锁定历史数据、用运行时 v1 schema 核验后再执行 DDL。
DO $$
BEGIN
  IF current_setting('nm.review_upgrade_checked', true) IS DISTINCT FROM '1'
     AND (EXISTS (SELECT FROM chapters WHERE status = 'REVIEWING' AND deleted_at IS NULL)
          OR EXISTS (SELECT FROM rules)) THEN
    RAISE EXCEPTION 'existing rules and REVIEWING chapters require the db:migrate preflight';
  END IF;
END;
$$;

CREATE UNIQUE INDEX rules_tenant_project_id_idx ON rules(tenant_id, project_id, id);

ALTER TABLE review_reports
  ADD COLUMN reviewed_rule_id uuid,
  ADD COLUMN reviewed_rule_revision integer,
  ADD COLUMN reviewed_author_intent_ids uuid[];

CREATE FUNCTION review_intent_ids_are_valid(candidate uuid[])
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  unique_count bigint;
BEGIN
  IF candidate IS NULL OR cardinality(candidate) > 20 OR COALESCE(array_ndims(candidate), 1) <> 1 THEN
    RETURN false;
  END IF;
  IF array_position(candidate, NULL) IS NOT NULL THEN
    RETURN false;
  END IF;
  SELECT count(DISTINCT value) INTO unique_count FROM unnest(candidate) AS value;
  RETURN unique_count = cardinality(candidate);
END;
$$;

ALTER TABLE review_reports
  ADD CONSTRAINT review_reports_rule_basis_consistent CHECK (
    (reviewed_rule_id IS NULL AND reviewed_rule_revision IS NULL AND reviewed_author_intent_ids IS NULL)
    OR
    (reviewed_rule_id IS NOT NULL AND reviewed_rule_revision IS NOT NULL
      AND reviewed_rule_revision > 0 AND reviewed_author_intent_ids IS NOT NULL
      AND review_intent_ids_are_valid(reviewed_author_intent_ids))
  ),
  ADD CONSTRAINT review_reports_rule_owner_fk
    FOREIGN KEY (tenant_id, project_id, reviewed_rule_id)
    REFERENCES rules(tenant_id, project_id, id) ON DELETE RESTRICT;

CREATE INDEX review_reports_rule_basis_idx
  ON review_reports(tenant_id, project_id, reviewed_rule_id, reviewed_rule_revision);

CREATE OR REPLACE FUNCTION prevent_review_report_fact_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reviewed_rule_id IS NULL OR NEW.reviewed_rule_revision IS NULL
       OR NEW.reviewed_author_intent_ids IS NULL THEN
      RAISE EXCEPTION 'new review reports require a complete rule basis';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'review_reports facts are immutable';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.chapter_id IS DISTINCT FROM OLD.chapter_id
     OR NEW.reviewed_chapter_revision IS DISTINCT FROM OLD.reviewed_chapter_revision
     OR NEW.reviewed_git_ref IS DISTINCT FROM OLD.reviewed_git_ref
     OR NEW.reviewed_rule_id IS DISTINCT FROM OLD.reviewed_rule_id
     OR NEW.reviewed_rule_revision IS DISTINCT FROM OLD.reviewed_rule_revision
     OR NEW.reviewed_author_intent_ids IS DISTINCT FROM OLD.reviewed_author_intent_ids
     OR NEW.conclusion IS DISTINCT FROM OLD.conclusion
     OR NEW.overall_recommendation IS DISTINCT FROM OLD.overall_recommendation
     OR NEW.issues IS DISTINCT FROM OLD.issues
     OR NEW.cross_chapter_signals IS DISTINCT FROM OLD.cross_chapter_signals
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'review_reports facts are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER review_reports_facts_immutable ON review_reports;
CREATE TRIGGER review_reports_facts_immutable
BEFORE INSERT OR UPDATE OR DELETE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
