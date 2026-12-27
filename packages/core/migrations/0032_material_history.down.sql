-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：空库可重入回退，已有原件和来源时拒绝有损降级。

DO $down$
BEGIN
  IF to_regclass('public.material_snapshots') IS NOT NULL THEN
    LOCK TABLE public.chapters,public.material_snapshots,public.material_points IN ACCESS EXCLUSIVE MODE;
    IF EXISTS(SELECT FROM public.material_snapshots) OR EXISTS(SELECT FROM public.chapters WHERE draft_sources IS NOT NULL)
    THEN RAISE EXCEPTION 'cannot remove material history'; END IF;
    DROP VIEW public.material_history;
    DROP TABLE public.material_points;
    DROP TABLE public.material_snapshots;
    ALTER TABLE public.chapters DROP COLUMN draft_sources;
    DROP FUNCTION public.valid_material_ranges(text,jsonb);
  END IF;
END
$down$;
