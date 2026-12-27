-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：撤销版本和签发函数，保留现有密码、待设密摘要和截止时间。

DROP TRIGGER author_setup_transition ON public.web_author_credentials;
DROP FUNCTION public.check_author_setup_version();
DROP FUNCTION public.issue_author_setup(uuid,uuid,uuid,text);
ALTER TABLE public.web_author_credentials DROP COLUMN setup_version;
