-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚 Reviewer 报告硬删除守护，恢复 0009 的仅更新事实不可变触发器。

DROP TRIGGER IF EXISTS review_reports_facts_immutable ON review_reports;

CREATE OR REPLACE FUNCTION prevent_review_report_fact_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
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
BEFORE UPDATE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
