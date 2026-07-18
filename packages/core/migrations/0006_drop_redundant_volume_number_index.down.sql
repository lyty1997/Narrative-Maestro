-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚时恢复 active 卷号普通索引，并允许缺表环境安全空跑。

-- CREATE INDEX IF NOT EXISTS 只保护索引，不保护父表；先做表级守卫，满足 down migration safe-empty 约定。
DO $$
BEGIN
  IF to_regclass('public.volumes') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS volumes_tenant_project_number_idx
      ON public.volumes(tenant_id, project_id, volume_number)
      WHERE deleted_at IS NULL';
  END IF;
END;
$$;
