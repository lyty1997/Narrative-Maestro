-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回退移除操作入口，不恢复已停用设备、已结束委托或已撤销授权。

DROP FUNCTION IF EXISTS public.cli_clear_device(uuid,text);
DROP FUNCTION IF EXISTS public.cli_disable_device(uuid,text,boolean);
DROP FUNCTION IF EXISTS public.cli_disabled_device(uuid,text,boolean);
