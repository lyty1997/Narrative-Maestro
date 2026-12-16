-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：拒绝通过回退丢弃配对占用记录或恢复旧权限。

DO $down$
BEGIN
  IF to_regclass('public.cli_grants') IS NOT NULL THEN
    LOCK TABLE public.cli_grants IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.cli_grants) THEN
      RAISE EXCEPTION 'cannot remove persisted CLI grants';
    END IF;
  END IF;
END
$down$;
DROP FUNCTION IF EXISTS public.cli_session_deadline(text);
DROP FUNCTION IF EXISTS public.cli_principal(text);
DROP TABLE IF EXISTS public.cli_grants;
