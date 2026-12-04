-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：安全回退尚无新审核基线事实的 Reviewer 报告 schema。

DO $rollback$
BEGIN
  IF to_regclass('public.review_reports') IS NULL THEN
    RETURN;
  END IF;
  -- 先等正在提交的报告写完，再检查基线，防止等待 DDL 锁时新事实被删除。
  LOCK TABLE public.review_reports IN ACCESS EXCLUSIVE MODE;
  -- 先检查列，再编译引用该列的查询，允许重复回退。
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.review_reports'::regclass
             AND attname='reviewed_rule_id' AND NOT attisdropped) THEN
    IF EXISTS (SELECT FROM public.review_reports WHERE reviewed_rule_id IS NOT NULL) THEN
      RAISE EXCEPTION 'cannot remove persisted review rule basis';
    END IF;
  END IF;

  DROP TRIGGER IF EXISTS review_reports_facts_immutable ON public.review_reports;
  ALTER TABLE public.review_reports
    DROP CONSTRAINT IF EXISTS review_reports_rule_owner_fk,
    DROP CONSTRAINT IF EXISTS review_reports_rule_basis_consistent,
    DROP COLUMN IF EXISTS reviewed_rule_id,
    DROP COLUMN IF EXISTS reviewed_rule_revision,
    DROP COLUMN IF EXISTS reviewed_author_intent_ids;

  CREATE OR REPLACE FUNCTION prevent_review_report_fact_mutation()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $body$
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
  $body$;
  CREATE TRIGGER review_reports_facts_immutable
    BEFORE UPDATE OR DELETE ON public.review_reports
    FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
END
$rollback$;

DROP INDEX IF EXISTS review_reports_rule_basis_idx;
DROP FUNCTION IF EXISTS review_intent_ids_are_valid(uuid[]);
DROP INDEX IF EXISTS rules_tenant_project_id_idx;
