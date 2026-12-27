-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只允许回退没有外部交稿的空表，避免撤权后丢失已提交结果。

DO $down$
BEGIN
  IF to_regclass('public.cli_contributions') IS NOT NULL THEN
    LOCK TABLE public.cli_contributions IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.cli_contributions) THEN
      RAISE EXCEPTION 'cannot remove persisted CLI contributions';
    END IF;
  END IF;
END
$down$;
DROP TABLE IF EXISTS public.cli_contributions;
