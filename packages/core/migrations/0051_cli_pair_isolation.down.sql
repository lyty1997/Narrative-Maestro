-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回退至 0049 的内部表权限，保持角色直连禁用。

REVOKE ALL ON public.cli_device_accounts,public.cli_pair_sessions FROM PUBLIC,app_user,system_role;
DROP POLICY cli_pairs_internal ON public.cli_pair_sessions;
ALTER TABLE public.cli_pair_sessions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cli_pair_sessions DISABLE ROW LEVEL SECURITY;
DROP POLICY cli_accounts_internal ON public.cli_device_accounts;
ALTER TABLE public.cli_device_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cli_device_accounts DISABLE ROW LEVEL SECURITY;
