-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：已有作者配置不能静默降级。请先核对备份。

DO $guard$ BEGIN
  IF EXISTS (SELECT FROM public.web_author_credentials) THEN
    RAISE EXCEPTION 'restore the verified pre-login backup';
  END IF;
END $guard$;
DROP TABLE public.web_author_credentials;
