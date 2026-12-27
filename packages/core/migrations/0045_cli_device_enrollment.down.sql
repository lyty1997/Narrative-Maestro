-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：关闭设备预登记核对和激活入口，原设备身份及禁用状态不变。

DROP FUNCTION IF EXISTS public.cli_activate_device(uuid,text,text,text);
DROP FUNCTION IF EXISTS public.cli_device_state(uuid,text,text,text);
