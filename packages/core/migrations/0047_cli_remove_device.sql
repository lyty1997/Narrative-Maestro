-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按原设备和实际指纹先禁用再清理，禁用独立提交，历史交回不随设备删除。

-- 不更改 0045 的启用判断。即使磁盘上仍有旧公钥，禁用记录也永远不能再激活。
CREATE FUNCTION public.cli_disabled_device(ref uuid, key_hash text, cleaned boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $state$
  SELECT EXISTS (SELECT FROM public.cli_devices d
    WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash AND d.disabled_at IS NOT NULL
      AND (NOT cleaned OR (
        d.hello_public_key IS NULL AND d.display_name='已移除'
        AND NOT EXISTS(SELECT FROM public.cli_pair_sessions s WHERE s.device_id=d.id AND s.ended_at IS NULL)
        AND NOT EXISTS(SELECT FROM public.cli_grants g JOIN public.cli_pair_sessions s ON g.pair_session_id=s.id
          WHERE s.device_id=d.id AND g.retired_at IS NULL AND g.revoked_at IS NULL)
        AND NOT EXISTS(SELECT FROM public.cli_catalog_grants g JOIN public.cli_pair_sessions s ON g.pair_session_id=s.id
          WHERE s.device_id=d.id AND g.revoked_at IS NULL)
      )))
$state$;

-- 首次启用和移除待核对设备都由同一行和唯一指纹串行化。原管理员预设不得补造身份。
CREATE FUNCTION public.cli_disable_device(ref uuid, key_hash text, enrolled boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $disable$
BEGIN
  IF ref IS NULL OR key_hash IS NULL OR key_hash !~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    THEN RETURN false; END IF;
  IF enrolled THEN
    INSERT INTO public.cli_devices(id,ssh_key_fingerprint,display_name,disabled_at)
      VALUES (ref,key_hash,'已移除',clock_timestamp()) ON CONFLICT DO NOTHING;
  END IF;
  PERFORM FROM public.cli_devices d WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.cli_devices SET disabled_at=clock_timestamp()
    WHERE id=ref AND disabled_at IS NULL;
  RETURN public.cli_disabled_device(ref,key_hash,false);
END
$disable$;

-- 只处理已持久禁用的身份。另起事务依次锁作品、设备、委托、两类授权。
-- 先按 ID 取得同类的行锁，避免与同书交接或作者收回形成逆序等待。
CREATE FUNCTION public.cli_clear_device(ref uuid, key_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $clear$
DECLARE t timestamptz;
BEGIN
  IF NOT public.cli_disabled_device(ref,key_hash,false) THEN RETURN false; END IF;
  PERFORM FROM public.projects p WHERE EXISTS(
    SELECT FROM public.cli_grants g JOIN public.cli_pair_sessions s ON g.pair_session_id=s.id
    WHERE s.device_id=ref AND g.project_id=p.id AND g.tenant_id=p.tenant_id
      AND g.retired_at IS NULL AND g.revoked_at IS NULL
  ) ORDER BY p.id FOR SHARE;
  PERFORM FROM public.cli_devices d WHERE d.id=ref AND d.ssh_key_fingerprint=key_hash
    AND d.disabled_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM FROM public.cli_pair_sessions s WHERE s.device_id=ref AND s.ended_at IS NULL
    ORDER BY s.id FOR UPDATE;
  PERFORM FROM public.cli_grants g JOIN public.cli_pair_sessions s ON g.pair_session_id=s.id
    WHERE s.device_id=ref AND g.retired_at IS NULL AND g.revoked_at IS NULL
    ORDER BY g.id FOR UPDATE OF g;
  PERFORM FROM public.cli_catalog_grants g JOIN public.cli_pair_sessions s ON g.pair_session_id=s.id
    WHERE s.device_id=ref AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE OF g;
  t := clock_timestamp();
  UPDATE public.cli_pair_sessions SET ended_at=t WHERE device_id=ref AND ended_at IS NULL;
  UPDATE public.cli_grants g SET revoked_at=t FROM public.cli_pair_sessions s
    WHERE g.pair_session_id=s.id AND s.device_id=ref AND g.retired_at IS NULL AND g.revoked_at IS NULL;
  UPDATE public.cli_catalog_grants g SET revoked_at=t FROM public.cli_pair_sessions s
    WHERE g.pair_session_id=s.id AND s.device_id=ref AND g.revoked_at IS NULL;
  UPDATE public.cli_devices SET hello_public_key=NULL,display_name='已移除' WHERE id=ref;
  RETURN public.cli_disabled_device(ref,key_hash,true);
END
$clear$;
REVOKE ALL ON FUNCTION public.cli_disabled_device(uuid,text,boolean),public.cli_disable_device(uuid,text,boolean),
  public.cli_clear_device(uuid,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_disabled_device(uuid,text,boolean),public.cli_disable_device(uuid,text,boolean),
  public.cli_clear_device(uuid,text) TO system_role;
