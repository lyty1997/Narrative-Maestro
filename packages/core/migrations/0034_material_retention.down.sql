-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不丢失现有业务证据时撤销 0034。

DO $down$
BEGIN
  IF to_regclass('public.material_references') IS NOT NULL THEN
    LOCK TABLE public.material_references IN ACCESS EXCLUSIVE MODE;
    IF EXISTS(SELECT FROM public.material_references)
    THEN RAISE EXCEPTION 'cannot remove material references'; END IF;
    ALTER POLICY material_stage_provisional ON public.material_stages USING (operation='day_end');
    REVOKE UPDATE(id) ON public.material_snapshots FROM app_user;
    DROP POLICY material_snapshots_immutable ON public.material_snapshots;
    DROP INDEX public.material_stage_expiry;
    DROP TABLE public.material_references;
  END IF;
END
$down$;
