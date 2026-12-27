-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅可在所有原件均未署名时恢复旧表结构，阻止有损回退。

DO $down$
BEGIN
  IF to_regclass('public.cli_contributions') IS NULL THEN RETURN; END IF;
  LOCK TABLE public.cli_contributions IN ACCESS EXCLUSIVE MODE;
  -- 不可见不能等同于没有署名。若权限会过滤原件，让数据库直接拒绝检查。
  SET LOCAL row_security = off;
  IF NOT EXISTS (SELECT FROM pg_attribute
                 WHERE attrelid='public.cli_contributions'::regclass
                 AND attname='executor' AND NOT attisdropped) THEN RETURN; END IF;
  IF EXISTS (SELECT FROM public.cli_contributions WHERE executor IS NOT NULL)
  THEN RAISE EXCEPTION 'cannot remove persisted contribution executors'; END IF;
  ALTER TABLE public.cli_contributions DROP COLUMN executor;
END
$down$;
