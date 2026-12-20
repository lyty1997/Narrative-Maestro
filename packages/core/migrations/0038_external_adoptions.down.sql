-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不丢失现有业务证据时撤销 0038。

DO $down$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
      AND table_name='draft_adoptions' AND column_name='cli_contribution_id') THEN
    LOCK TABLE public.draft_adoptions IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.draft_adoptions WHERE cli_contribution_id IS NOT NULL)
    THEN RAISE EXCEPTION 'cannot remove external adoptions'; END IF;
    DROP FUNCTION public.lock_draft_adoption_owner();
    ALTER POLICY adoption_candidate ON public.draft_adoptions
      WITH CHECK (EXISTS (
        SELECT FROM public.director_writings w WHERE w.id=draft_adoptions.writing_id AND w.status='ready'
      ));
    ALTER TABLE public.draft_adoptions DROP COLUMN cli_contribution_id, ALTER COLUMN writing_id SET NOT NULL;
  END IF;
END
$down$;
