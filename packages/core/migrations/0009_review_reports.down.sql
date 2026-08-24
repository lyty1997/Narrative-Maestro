-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚 Reviewer 报告表、严格 JSON 校验函数与相关枚举。

DROP TRIGGER IF EXISTS review_reports_facts_immutable ON review_reports;
DROP TABLE IF EXISTS review_reports;
DROP FUNCTION IF EXISTS prevent_review_report_fact_mutation();
DROP FUNCTION IF EXISTS review_jsonb_array_of_objects_is_valid(jsonb);
DROP FUNCTION IF EXISTS review_issues_are_valid(jsonb);
DROP FUNCTION IF EXISTS review_evidence_refs_are_valid(jsonb);
DROP FUNCTION IF EXISTS review_entity_ref_is_valid(jsonb);
DROP FUNCTION IF EXISTS review_jsonb_uuid_is_valid(jsonb);
DROP INDEX IF EXISTS chapters_tenant_project_id_idx;
DROP TYPE IF EXISTS review_overall_recommendation;
DROP TYPE IF EXISTS review_conclusion;
