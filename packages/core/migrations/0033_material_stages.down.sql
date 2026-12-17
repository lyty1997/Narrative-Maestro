-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：历史无阶段点时才允许回退，保留此前的手动留稿与确认。

DO $down$
BEGIN
  IF to_regclass('public.material_stages') IS NOT NULL THEN
    LOCK TABLE public.material_stages IN ACCESS EXCLUSIVE MODE;
    IF EXISTS(SELECT FROM public.material_stages)
    THEN RAISE EXCEPTION 'cannot remove material stages'; END IF;
    CREATE OR REPLACE VIEW public.material_history WITH (security_invoker=true) AS
      SELECT p.id,p.tenant_id,p.user_id,p.project_id,s.kind,s.material_id,p.snapshot_id,
             s.revision,s.chapter_id,s.chapter_revision,s.catalog_revision,p.operation,p.name,p.created_at
        FROM public.material_points p JOIN public.material_snapshots s
          ON (s.tenant_id,s.user_id,s.project_id,s.id)=(p.tenant_id,p.user_id,p.project_id,p.snapshot_id)
      UNION ALL
      SELECT id,tenant_id,user_id,project_id,'chapter_plan',rule_id,NULL,
             revision,chapter_id,chapter_revision,catalog_revision,operation,NULL,created_at
        FROM public.material_versions;
    REVOKE DELETE ON public.material_snapshots FROM app_user;
    DROP TABLE public.material_stages;
    ALTER TABLE public.material_snapshots DROP CONSTRAINT material_snapshot_target;
  END IF;
END
$down$;
