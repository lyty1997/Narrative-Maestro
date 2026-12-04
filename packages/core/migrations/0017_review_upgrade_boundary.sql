-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：对已安装 0014 的库补做审核预检，并暴露旧命令终态重放的发布边界。
DO $$
BEGIN
  IF current_setting('nm.review_upgrade_checked', true) IS DISTINCT FROM '1'
     AND (EXISTS (SELECT FROM rules) OR EXISTS (SELECT FROM chapters WHERE status = 'REVIEWING' AND deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'existing rules and REVIEWING chapters require the db:migrate preflight';
  END IF;
END;
$$;
CREATE VIEW review_basis_upgrade_boundary AS
  SELECT applied_at AS cutoff FROM nm_meta.schema_migrations WHERE version = '0014_review_report_basis';
REVOKE ALL ON review_basis_upgrade_boundary FROM app_user, system_role, PUBLIC;
GRANT SELECT ON review_basis_upgrade_boundary TO app_user;
