-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：拒绝在回退中丢失凭据或已发邀请。
LOCK TABLE public.invite_codes,public.origin_credentials IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT FROM public.invite_codes) OR EXISTS(SELECT FROM public.origin_credentials) THEN
    RAISE EXCEPTION 'restore the protected backup before downgrade' USING ERRCODE='23514';
  END IF;
END $$;
DROP FUNCTION public.issue_origin_invite(text,text,uuid,uuid);
DROP TABLE public.invite_codes,public.origin_credentials;
