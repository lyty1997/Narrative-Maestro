-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：安全回退尚无新审核基线事实的 Reviewer 报告 schema。

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM review_reports WHERE reviewed_rule_id IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot remove persisted review rule basis';
  END IF;
END;
$$;

DROP TRIGGER review_reports_facts_immutable ON review_reports;
ALTER TABLE review_reports DROP CONSTRAINT review_reports_rule_owner_fk;
ALTER TABLE review_reports DROP CONSTRAINT review_reports_rule_basis_consistent;
DROP INDEX review_reports_rule_basis_idx;
ALTER TABLE review_reports
  DROP COLUMN reviewed_rule_id,
  DROP COLUMN reviewed_rule_revision,
  DROP COLUMN reviewed_author_intent_ids;
DROP FUNCTION review_intent_ids_are_valid(uuid[]);
DROP INDEX rules_tenant_project_id_idx;

CREATE OR REPLACE FUNCTION prevent_review_report_fact_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'review_reports facts are immutable';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.chapter_id IS DISTINCT FROM OLD.chapter_id
     OR NEW.reviewed_chapter_revision IS DISTINCT FROM OLD.reviewed_chapter_revision
     OR NEW.reviewed_git_ref IS DISTINCT FROM OLD.reviewed_git_ref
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

CREATE TRIGGER review_reports_facts_immutable
BEFORE UPDATE OR DELETE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
