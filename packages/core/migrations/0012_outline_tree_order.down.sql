-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：恢复 0011 的活动树索引顺序。

DO $$
BEGIN
  IF to_regclass('public.outlines') IS NOT NULL THEN
    DROP INDEX IF EXISTS public.outlines_active_tree_idx;
    CREATE INDEX outlines_active_tree_idx
      ON public.outlines(tenant_id, project_id, parent_id, order_index, id)
      WHERE deleted_at IS NULL;
  END IF;
END;
$$;
