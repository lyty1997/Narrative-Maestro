-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：使活动树的物理索引顺序匹配根节点优先的读取契约。

DROP INDEX outlines_active_tree_idx;
CREATE INDEX outlines_active_tree_idx
  ON outlines(tenant_id, project_id, parent_id ASC NULLS FIRST, order_index, id)
  WHERE deleted_at IS NULL;
