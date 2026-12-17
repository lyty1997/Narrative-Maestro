-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只在没有关联依据且卷内安排仍符合旧约束时恢复全书防重。

DO $down$
BEGIN
  IF to_regclass('public.material_versions') IS NOT NULL THEN
    LOCK TABLE public.rules,public.material_versions IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.material_versions) OR EXISTS (
      SELECT FROM public.rules WHERE deleted_at IS NULL
      GROUP BY tenant_id,project_id,chapter_number HAVING count(*)>1
    ) THEN
      RAISE EXCEPTION 'cannot remove plan links or cross-volume plans';
    END IF;
    DROP TABLE public.material_versions;
    DROP INDEX public.rules_tenant_project_chapter_active_idx;
    CREATE UNIQUE INDEX rules_tenant_project_chapter_active_idx
      ON public.rules(tenant_id,project_id,chapter_number) WHERE deleted_at IS NULL;
  END IF;
END
$down$;
