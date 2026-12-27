-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：编辑日收尾和十五分钟留稿共享不可变原件，长期决定仍只能追加。

ALTER TABLE public.material_snapshots ADD CONSTRAINT material_snapshot_target
  UNIQUE(tenant_id,user_id,project_id,kind,material_id,id);
CREATE TABLE public.material_stages (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL,
  material_id uuid NOT NULL,
  edit_day date NOT NULL,
  created_at timestamptz(3) NOT NULL,
  snapshot_id uuid NOT NULL,
  operation text NOT NULL CHECK(operation IN ('day_start','day_end','checkpoint')),
  FOREIGN KEY(tenant_id,user_id,project_id,kind,material_id,snapshot_id)
    REFERENCES public.material_snapshots(tenant_id,user_id,project_id,kind,material_id,id)
);
CREATE UNIQUE INDEX material_day_edges ON public.material_stages(tenant_id,user_id,project_id,kind,material_id,edit_day,operation)
  WHERE operation IN ('day_start','day_end');
CREATE INDEX material_stage_snapshot ON public.material_stages(snapshot_id);
ALTER TABLE public.material_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_stages FORCE ROW LEVEL SECURITY;
CREATE POLICY material_stage_owner ON public.material_stages
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY material_stage_freeze ON public.material_stages AS RESTRICTIVE FOR UPDATE
  USING (operation='day_end') WITH CHECK (operation IN ('day_start','checkpoint'));
CREATE POLICY material_stage_provisional ON public.material_stages AS RESTRICTIVE FOR DELETE
  USING (operation='day_end');

CREATE OR REPLACE VIEW public.material_history WITH (security_invoker=true) AS
  SELECT p.id,p.tenant_id,p.user_id,p.project_id,s.kind,s.material_id,p.snapshot_id,
         s.revision,s.chapter_id,s.chapter_revision,s.catalog_revision,p.operation,p.name,p.created_at
    FROM public.material_points p JOIN public.material_snapshots s
      ON (s.tenant_id,s.user_id,s.project_id,s.id)=(p.tenant_id,p.user_id,p.project_id,p.snapshot_id)
  UNION ALL
  SELECT id,tenant_id,user_id,project_id,'chapter_plan',rule_id,NULL,
         revision,chapter_id,chapter_revision,catalog_revision,operation,NULL,created_at
    FROM public.material_versions
  UNION ALL
  SELECT p.id,p.tenant_id,p.user_id,p.project_id,p.kind,p.material_id,p.snapshot_id,
         s.revision,s.chapter_id,s.chapter_revision,s.catalog_revision,p.operation,NULL,p.created_at
    FROM public.material_stages p JOIN public.material_snapshots s
      ON (s.tenant_id,s.user_id,s.project_id,s.id)=(p.tenant_id,p.user_id,p.project_id,p.snapshot_id);
REVOKE ALL ON public.material_stages FROM app_user,system_role;
GRANT SELECT,INSERT,UPDATE(operation),DELETE ON public.material_stages TO app_user;
-- 长期决定和阶段点的复合外键均禁止删除被引用的原件。
GRANT DELETE ON public.material_snapshots TO app_user;
