-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：将原件用途独立于阶段稿计时，限制回收权限并允许受控行锁。

CREATE TABLE public.material_references (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL,
  material_id uuid NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('review','approval','import','dispute','unsynced')),
  reference_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,user_id,project_id,kind,material_id,purpose,reference_id),
  FOREIGN KEY(tenant_id,user_id,project_id,kind,material_id,snapshot_id)
    REFERENCES public.material_snapshots(tenant_id,user_id,project_id,kind,material_id,id)
);
CREATE INDEX material_reference_snapshot ON public.material_references(snapshot_id);
CREATE INDEX material_stage_expiry ON public.material_stages(tenant_id,user_id,project_id,kind,material_id,created_at,id);
ALTER TABLE public.material_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_references FORCE ROW LEVEL SECURITY;
CREATE POLICY material_references_owner ON public.material_references
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
REVOKE ALL ON public.material_references FROM app_user,system_role;
GRANT SELECT,INSERT,DELETE ON public.material_references TO app_user;
-- 行锁要求一个列的 UPDATE 权限。允许选取符合原归属的行，但拒绝写回任何修改。
CREATE POLICY material_snapshots_immutable ON public.material_snapshots AS RESTRICTIVE FOR UPDATE
  USING (true) WITH CHECK (false);
GRANT UPDATE(id) ON public.material_snapshots TO app_user;
ALTER POLICY material_stage_provisional ON public.material_stages
  USING (operation='day_end' OR created_at < clock_timestamp() - interval '720 hours');
