-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：0049 引入租户归属后，设备与配对内部表继续仅供受限函数访问。

-- 两表均未授予业务角色直接权限。即使未来误授，也不允许直接读写或枚举。
ALTER TABLE public.cli_device_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_device_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_accounts_internal ON public.cli_device_accounts AS RESTRICTIVE
  FOR ALL USING (false) WITH CHECK (false);
ALTER TABLE public.cli_pair_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cli_pair_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY cli_pairs_internal ON public.cli_pair_sessions AS RESTRICTIVE
  FOR ALL USING (false) WITH CHECK (false);
