-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：独立委托主动退出按实际授权周期复核，沿用原委托与回执的事务边界。

-- 0049 保留外层协议检查，原位替换仅供其调用的内部函数，授权与锁序不变。
CREATE OR REPLACE FUNCTION public.cli_end_pair_0048(ref uuid,device uuid,code text,proof_hash text,book uuid,grant_ref uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $finish$
DECLARE
  tenant uuid := nullif(current_setting('app.tenant_id',true),'')::uuid;
  author uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  locked_grant public.cli_grants%ROWTYPE;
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
    SELECT g.* INTO locked_grant FROM public.cli_grants g
      WHERE g.tenant_id=tenant AND g.user_id=author AND g.project_id=book AND g.id=grant_ref
        AND g.pair_session_id=ref AND g.pair_code=code AND g.revoked_at IS NULL AND g.retired_at IS NULL FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;

  -- 与单书读写共用锁后裁决。创作期不依赖原登录行，显式注销已撤销相应授权。
  IF book IS NOT NULL AND locked_grant.period_kind='creation' THEN
    observed := clock_timestamp();
    IF public.cli_project_state(locked_grant,observed) IS DISTINCT FROM 'active' THEN RETURN false; END IF;
  ELSE
    -- 旧书目及旧单书仍须锁定原登录，等待结束后再取裁决时间。
    IF book IS NOT NULL THEN
      login_digest := locked_grant.session_digest;
      expires := locked_grant.expires_at;
    END IF;
    deadline := public.cli_session_deadline(login_digest);
    observed := clock_timestamp();
    IF deadline IS NULL OR deadline<=observed OR expires<=observed THEN RETURN false; END IF;
  END IF;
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
