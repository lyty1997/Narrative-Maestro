-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：撤销跨机连接核对，保留已有设备与委托。

DROP FUNCTION IF EXISTS public.cli_connected_device(text,uuid);
