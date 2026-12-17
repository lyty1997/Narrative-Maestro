-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在旧事件和版本足够无损恢复时回退作者决定。

DO $down$
BEGIN
  IF to_regclass('public.chapter_decisions') IS NOT NULL THEN
    LOCK TABLE public.chapters,public.chapter_versions,public.review_reports,public.event_store,
      public.chapter_decisions IN ACCESS EXCLUSIVE MODE;
    -- 旧库只能复原完整三联事件链及当时登记的版本。两方向都核对，不能在下次升级时增加批准。
    IF EXISTS (SELECT * FROM public.chapter_decisions EXCEPT SELECT * FROM public.chapter_reviewed_proofs)
       OR EXISTS (SELECT * FROM public.chapter_reviewed_proofs EXCEPT SELECT * FROM public.chapter_decisions)
       OR EXISTS (SELECT FROM public.chapters c JOIN public.chapter_versions v
                   ON (c.tenant_id,c.project_id,c.id,c.git_ref)=(v.tenant_id,v.project_id,v.chapter_id,v.git_ref)
                   WHERE c.current_version_id IS DISTINCT FROM v.id)
    THEN RAISE EXCEPTION 'cannot remove chapter decisions'; END IF;
    DROP TRIGGER chapter_approval_recorded ON public.event_store;
    DROP FUNCTION public.record_chapter_approval();
    DROP TABLE public.chapter_decisions;
    DROP FUNCTION public.verify_chapter_decision();
    DROP VIEW public.chapter_reviewed_proofs;
    DROP INDEX public.tenants_decision_owner_idx;
    DROP TRIGGER chapter_version_switched ON public.chapters;
    DROP TRIGGER chapter_version_registered ON public.chapter_versions;
    DROP FUNCTION public.track_chapter_version();
    ALTER TABLE public.chapters DROP COLUMN current_version_id;
    DROP INDEX public.chapter_versions_identity_idx;
  END IF;
END
$down$;
