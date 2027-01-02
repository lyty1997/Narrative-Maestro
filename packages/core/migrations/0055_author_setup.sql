-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为已有作者首次设密增加并发版本。写作机原站与应急终端共用签发事务。

ALTER TABLE public.web_author_credentials ADD COLUMN setup_version uuid;
UPDATE public.web_author_credentials SET setup_version=gen_random_uuid() WHERE setup_digest IS NOT NULL;
ALTER TABLE public.web_author_credentials ADD CONSTRAINT author_setup_version_pair
  CHECK ((setup_digest IS NULL) = (setup_version IS NULL));

-- 首发争用由唯一键裁决。补发只更新同一版待设密记录，绝不能在旧版已经消费后重新插入。
CREATE FUNCTION public.issue_author_setup(space_id uuid, account_id uuid, prior uuid, digest_hex text)
RETURNS TABLE(version_id uuid, deadline timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $issue$
BEGIN
  IF digest_hex IS NULL OR digest_hex !~ '^[a-f0-9]{64}$' THEN RETURN; END IF;
  PERFORM 1 FROM public.tenant_members m JOIN public.tenants t ON t.id=m.tenant_id
    WHERE m.tenant_id=space_id AND m.user_id=account_id AND m.role='owner' AND t.owner_user_id=account_id
    FOR SHARE OF m,t;
  IF NOT FOUND THEN RETURN; END IF;
  IF prior IS NULL THEN
    RETURN QUERY INSERT INTO public.web_author_credentials(tenant_id,user_id,setup_digest,setup_until,setup_version)
      VALUES(space_id,account_id,digest_hex,clock_timestamp()+interval '30 minutes',gen_random_uuid())
      ON CONFLICT (tenant_id,user_id) DO NOTHING RETURNING setup_version,setup_until;
  ELSE
    RETURN QUERY UPDATE public.web_author_credentials SET setup_digest=digest_hex,
      setup_until=clock_timestamp()+interval '30 minutes',setup_version=gen_random_uuid()
      WHERE tenant_id=space_id AND user_id=account_id AND setup_version=prior AND password_digest IS NULL
      RETURNING setup_version,setup_until;
  END IF;
END;
$issue$;
REVOKE ALL ON FUNCTION public.issue_author_setup(uuid,uuid,uuid,text) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.issue_author_setup(uuid,uuid,uuid,text) TO system_role;

-- 拒绝旧脚本直接补发，避免绕过版本比较。消费仍可一次性清空。
CREATE FUNCTION public.check_author_setup_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF NEW.setup_digest IS NOT NULL AND
    (OLD.password_digest IS NOT NULL OR OLD.setup_version=NEW.setup_version) THEN
    RAISE EXCEPTION 'invalid setup transition';
  END IF;
  RETURN NEW;
END;
$guard$;
CREATE TRIGGER author_setup_transition BEFORE UPDATE ON public.web_author_credentials
  FOR EACH ROW EXECUTE FUNCTION public.check_author_setup_version();
