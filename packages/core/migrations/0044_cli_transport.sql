-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只核对实际登录的公钥与已启用设备，跨连接访问限定为独立委托。

-- ref 为空仅核实连接。跨连接恢复时仍需在原业务事务逐次验证委托证明和作品权限。
CREATE FUNCTION public.cli_connected_device(key_hash text, ref uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $device$
  SELECT d.id FROM public.cli_devices d
  WHERE d.ssh_key_fingerprint=key_hash AND d.disabled_at IS NULL
    AND (ref IS NULL OR EXISTS (
      SELECT FROM public.cli_pair_sessions p WHERE p.id=ref AND p.device_id=d.id
        AND p.mode='independent' AND p.ended_at IS NULL
    ))
$device$;
REVOKE ALL ON FUNCTION public.cli_connected_device(text,uuid) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_connected_device(text,uuid) TO system_role;
