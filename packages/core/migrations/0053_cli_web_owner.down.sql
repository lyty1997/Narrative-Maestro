-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：撤下工作台归属核验函数，不修改设备登记、委托或网页登录。

DROP FUNCTION IF EXISTS public.cli_web_owner(uuid,text);
