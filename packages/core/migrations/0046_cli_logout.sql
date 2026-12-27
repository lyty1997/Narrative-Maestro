-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只允许原独立委托结束自己的授权，短时复核同一结束操作不会恢复其他权限。

-- 普通业务仍用 cli_pair_principal 和 cli_connected_device 的未结束判定。
-- 这里只解析退出所需的原作者与授权。短时核对只允许原操作查成功快照，不给作品访问权。
CREATE FUNCTION public.cli_end_principal(ref uuid,device uuid,code text,proof_hash text,operation uuid)
RETURNS TABLE(tenant_id uuid,user_id uuid,entry_id uuid,assistant text,grant_id uuid,project_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $principal$
  SELECT g.tenant_id,g.user_id,p.entry_id,p.assistant,g.id,g.project_id
    FROM public.cli_pair_sessions p
    LEFT JOIN public.cli_devices d ON d.id=p.device_id
    JOIN (
      SELECT c.tenant_id,c.user_id,c.id,c.pair_session_id,c.pair_code,c.project_id
        FROM public.cli_grants c WHERE c.pair_session_id=ref
      UNION ALL
      SELECT a.tenant_id,a.user_id,a.id,a.pair_session_id,a.pair_code,NULL::uuid
        FROM public.cli_catalog_grants a WHERE a.pair_session_id=ref
    ) g ON p.id=g.pair_session_id AND p.pair_code=g.pair_code
    WHERE p.id=ref AND p.mode='independent' AND p.bound_at IS NOT NULL
      AND p.device_id IS NOT DISTINCT FROM device AND d.disabled_at IS NULL
      AND p.pair_code=code AND p.proof_digest=proof_hash AND (
        (p.ended_at IS NULL AND EXISTS (
          SELECT FROM public.cli_issued_principal(code) a WHERE a.tenant_id=g.tenant_id AND a.user_id=g.user_id
        )) OR
        (p.ended_at+interval '60 seconds'>clock_timestamp() AND EXISTS (
          SELECT FROM public.idempotency_keys i WHERE i.tenant_id=g.tenant_id AND i.user_id=g.user_id
            AND i.operation_type='cli.grant.end' AND i.idempotency_key='cli.grant.end:'||operation::text
            AND i.resource_id=g.id AND i.status='succeeded' AND i.response_status=200
        ))
      )
$principal$;
REVOKE ALL ON FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.cli_end_principal(uuid,uuid,text,text,uuid) TO system_role;

-- 委托要独占，不能先拿共享锁再升级。作品、设备、委托、授权、原登录依次锁定。
CREATE FUNCTION public.cli_end_pair(ref uuid,device uuid,code text,proof_hash text,book uuid,grant_ref uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $finish$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  login_digest text;
  expires timestamptz;
  deadline timestamptz;
  observed timestamptz;
BEGIN
  IF book IS NOT NULL THEN
    PERFORM FROM public.projects p WHERE p.tenant_id=tenant AND p.id=book AND p.deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  IF NOT public.cli_lock_pair(ref,true) THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT FROM public.cli_pair_sessions p WHERE p.id=ref AND p.mode='independent'
    AND p.pair_code=code AND p.proof_digest=proof_hash AND p.device_id IS NOT DISTINCT FROM device
    AND p.ended_at IS NULL AND p.bound_at IS NOT NULL) THEN RETURN false; END IF;
  IF book IS NULL THEN
    SELECT c.session_digest,c.expires_at INTO login_digest,expires FROM public.cli_catalog_grants c
      WHERE c.tenant_id=tenant AND c.user_id=author AND c.id=grant_ref AND c.pair_session_id=ref
        AND c.pair_code=code AND c.revoked_at IS NULL FOR UPDATE;
  ELSE
    SELECT g.session_digest,g.expires_at INTO login_digest,expires FROM public.cli_grants g
      WHERE g.tenant_id=tenant AND g.user_id=author AND g.project_id=book AND g.id=grant_ref
        AND g.pair_session_id=ref AND g.pair_code=code AND g.revoked_at IS NULL AND g.retired_at IS NULL FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;
  deadline := public.cli_session_deadline(login_digest);
  observed := clock_timestamp();
  IF deadline IS NULL OR deadline<=observed OR expires<=observed THEN RETURN false; END IF;
  IF book IS NULL THEN
    UPDATE public.cli_catalog_grants SET revoked_at=observed WHERE id=grant_ref;
  ELSE
    UPDATE public.cli_grants SET revoked_at=observed WHERE id=grant_ref;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.cli_pair_sessions SET ended_at=observed WHERE id=ref;
  RETURN FOUND;
END
$finish$;
REVOKE ALL ON FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) FROM PUBLIC,system_role;
GRANT EXECUTE ON FUNCTION public.cli_end_pair(uuid,uuid,text,text,uuid,uuid) TO app_user;
