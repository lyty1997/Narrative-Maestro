-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只对受信连接核对已激活设备、不可变归属及当前作者成员关系。

CREATE FUNCTION public.cli_web_owner(ref uuid, key_hash text)
RETURNS TABLE(tenant_id uuid,user_id uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $owner$
  SELECT a.tenant_id, a.user_id
  FROM public.cli_devices AS d
  JOIN public.cli_device_accounts AS a ON a.device_id=d.id
  JOIN public.tenant_members AS m ON m.tenant_id=a.tenant_id AND m.user_id=a.user_id
  WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash AND d.disabled_at IS NULL AND m.role='owner'
$owner$;
REVOKE ALL ON FUNCTION public.cli_web_owner(uuid,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_web_owner(uuid,text) TO system_role;
