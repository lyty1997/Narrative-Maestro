-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不丢失现有业务证据时撤销 0036。

DO $down$
BEGIN
  IF to_regclass('public.writing_attempts') IS NOT NULL THEN
    LOCK TABLE public.director_writings,public.writing_attempts IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.writing_attempts) OR EXISTS
      (SELECT FROM public.director_writings WHERE generation>0 OR status<>'queued')
    THEN RAISE EXCEPTION 'cannot remove writing executions'; END IF;
    DROP VIEW public.pending_writing_jobs;
    DROP TRIGGER check_proposal_usage ON public.llm_usage_events;
    DROP TRIGGER check_writing_transition ON public.director_writings;
    DROP TABLE public.writing_attempts;
    DROP FUNCTION public.check_proposal_usage(),public.check_writing_transition(),public.check_writing_attempt();
    REVOKE UPDATE(status,generation,lease_expires_at,failure_code,result_text) ON public.director_writings FROM app_user;
    ALTER TABLE public.director_writings DROP CONSTRAINT writing_owner_key;
  END IF;
END
$down$;
