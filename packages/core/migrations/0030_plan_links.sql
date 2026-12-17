-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：保留独立安排的位置提示，按作者确认的原章和准确版本留存不可改写的关联依据。

-- 旧数据没有准确的双方版本和独立关联确认。只释放跨卷同号，不按章号或建章断言回填。
DROP INDEX public.rules_tenant_project_chapter_active_idx;
CREATE UNIQUE INDEX rules_tenant_project_chapter_active_idx
  ON public.rules(tenant_id,project_id,volume_id,chapter_number) WHERE deleted_at IS NULL;

CREATE TABLE public.material_versions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  chapter_revision integer NOT NULL CHECK (chapter_revision > 0),
  catalog_revision integer NOT NULL CHECK (catalog_revision > 0),
  operation text NOT NULL CHECK (operation = 'link'),
  original jsonb NOT NULL CHECK (jsonb_typeof(original)='object'),
  trace_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenant_members(tenant_id,user_id),
  FOREIGN KEY (tenant_id,project_id,rule_id) REFERENCES public.rules(tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,chapter_id) REFERENCES public.chapters(tenant_id,project_id,id)
);
-- 只限制首次建立的关系，后续留稿与旧证据不能互相顶替。
CREATE UNIQUE INDEX material_link_rule_idx
  ON public.material_versions(tenant_id,project_id,rule_id) WHERE operation='link';
CREATE UNIQUE INDEX material_link_chapter_idx
  ON public.material_versions(tenant_id,project_id,chapter_id) WHERE operation='link';

ALTER TABLE public.material_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY material_versions_owner ON public.material_versions
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid
     AND user_id=current_setting('app.user_id',true)::uuid
     AND EXISTS (SELECT FROM public.tenants t WHERE t.id=material_versions.tenant_id
                                            AND t.owner_user_id=material_versions.user_id));
REVOKE ALL ON public.material_versions FROM app_user,system_role;
GRANT SELECT,INSERT ON public.material_versions TO app_user;
