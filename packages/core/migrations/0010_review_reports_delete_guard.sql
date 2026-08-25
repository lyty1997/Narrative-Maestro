-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为已建立的 Reviewer 报告历史表补充数据库级硬删除守护。

-- 0009 只拦截了事实字段 UPDATE；system_role 拥有默认全量 DML，因此须用 BEFORE DELETE
-- 触发器把“只能软删除”固定为表级不变量，不依赖当前 ACL 恰好没有误授权。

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

DROP TRIGGER review_reports_facts_immutable ON review_reports;
CREATE TRIGGER review_reports_facts_immutable
BEFORE UPDATE OR DELETE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
