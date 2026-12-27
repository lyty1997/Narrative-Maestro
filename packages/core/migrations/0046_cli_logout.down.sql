-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除退出入口，不重开已结束的委托或已收回的授权。

DROP FUNCTION IF EXISTS public.cli_end_pair(uuid,uuid,text,text,uuid,uuid);
DROP FUNCTION IF EXISTS public.cli_end_principal(uuid,uuid,text,text,uuid);
