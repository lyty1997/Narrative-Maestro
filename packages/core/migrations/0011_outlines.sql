-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：创建具有租户归属、同项目父子关系和同级排序约束的大纲节点表。

CREATE TABLE outlines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  parent_id uuid,
  order_index integer NOT NULL CHECK (order_index BETWEEN 0 AND 1000000),
  node_type text NOT NULL CHECK (char_length(node_type) <= 64 AND node_type ~ '^[a-z][a-z0-9_]*$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 20000),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outlines_project_owner_fk
    FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT outlines_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object')
);

-- 非部分唯一键用于自引用 FK；根节点的 NULL parent 按默认 MATCH SIMPLE 不要求父行。
CREATE UNIQUE INDEX outlines_tenant_project_id_idx ON outlines(tenant_id, project_id, id);
ALTER TABLE outlines ADD CONSTRAINT outlines_parent_owner_fk
  FOREIGN KEY (tenant_id, project_id, parent_id)
  REFERENCES outlines(tenant_id, project_id, id) ON DELETE RESTRICT;

-- 根节点和非根节点均在 active 范围内占用同级排序；历史软删行不占用。
CREATE UNIQUE INDEX outlines_active_sibling_order_idx
  ON outlines(tenant_id, project_id, parent_id, order_index) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL;
CREATE INDEX outlines_active_tree_idx
  ON outlines(tenant_id, project_id, parent_id, order_index, id)
  WHERE deleted_at IS NULL;

ALTER TABLE outlines ENABLE ROW LEVEL SECURITY;
ALTER TABLE outlines FORCE ROW LEVEL SECURITY;
CREATE POLICY outlines_current ON outlines
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE ON outlines TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON outlines TO system_role;
