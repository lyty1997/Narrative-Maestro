-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅暴露本库已知采用旧 Rule JSON 解析器的时间边界，供终态重放判断。

-- 0011 随 #193 发布，保留 JSON 自有键的解析器随其后的 #194 引入。
-- 不向业务角色开放整个迁移账本，也不改写任何用户的幂等记录。
CREATE VIEW rule_create_legacy_json_boundary AS
  SELECT applied_at AS cutoff FROM nm_meta.schema_migrations WHERE version = '0011_outlines';
REVOKE ALL ON rule_create_legacy_json_boundary FROM app_user, system_role, PUBLIC;
GRANT SELECT ON rule_create_legacy_json_boundary TO app_user;
