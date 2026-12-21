-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：允许受信写作服务核对预登记设备，只新增完全匹配的公开身份，不签发作品权限。

-- 旧预设没有申请，必须已能识别，不能把缺失的旧设备当成新申请。
CREATE FUNCTION public.cli_device_state(ref uuid, key_hash text, label text, hello text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $state$
  SELECT CASE
    WHEN EXISTS(SELECT FROM public.cli_devices d WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash
      AND d.disabled_at IS NULL AND
      (label IS NULL OR (d.display_name=label AND d.hello_public_key IS NOT DISTINCT FROM hello)))
      THEN 'connected'
    WHEN label IS NOT NULL AND NOT EXISTS(
      SELECT FROM public.cli_devices d WHERE d.id=ref OR d.ssh_key_fingerprint=key_hash)
      THEN 'pending'
    ELSE NULL END
$state$;

-- 并发重试只读取相同身份已完成的激活。原设备不能改名、换公钥或恢复启用。
CREATE FUNCTION public.cli_activate_device(ref uuid, key_hash text, label text, hello text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $activate$
BEGIN
  IF ref IS NULL OR label IS NULL OR btrim(label)='' OR length(label)>100
    OR key_hash IS NULL OR key_hash !~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    OR (hello IS NOT NULL AND hello !~ '^[A-Za-z0-9_-]+$') THEN RETURN false; END IF;
  INSERT INTO public.cli_devices(id,ssh_key_fingerprint,display_name,hello_public_key)
    VALUES (ref,key_hash,label,hello) ON CONFLICT DO NOTHING;
  PERFORM FROM public.cli_devices d WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash
    AND d.disabled_at IS NULL AND d.display_name=label AND d.hello_public_key IS NOT DISTINCT FROM hello
    FOR SHARE;
  RETURN FOUND;
END
$activate$;
REVOKE ALL ON FUNCTION public.cli_device_state(uuid,text,text,text),public.cli_activate_device(uuid,text,text,text)
  FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_device_state(uuid,text,text,text),public.cli_activate_device(uuid,text,text,text)
  TO system_role;
