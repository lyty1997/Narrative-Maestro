-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅部署者签发原站邀请或存量激活凭据，原站与设备密码独立。

CREATE TABLE public.invite_codes (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  email citext NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  purpose text NOT NULL CHECK (purpose IN ('register','activate')),
  target_user uuid REFERENCES public.users(id),
  target_space uuid REFERENCES public.tenants(id),
  expires_at timestamptz NOT NULL,
  used_by uuid REFERENCES public.users(id),
  used_at timestamptz,
  CHECK ((purpose='register' AND target_user IS NULL AND target_space IS NULL) OR
         (purpose='activate' AND target_user IS NOT NULL AND target_space IS NOT NULL)),
  CHECK ((used_at IS NULL) = (used_by IS NULL)),
  CHECK (target_user IS NULL OR used_by IS NULL OR used_by=target_user)
);
CREATE UNIQUE INDEX one_origin_invitation ON public.invite_codes(email,purpose) WHERE used_at IS NULL;

CREATE TABLE public.origin_credentials (
  user_id uuid PRIMARY KEY REFERENCES public.users(id),
  owner_space uuid NOT NULL REFERENCES public.tenants(id) DEFERRABLE INITIALLY DEFERRED,
  salt text NOT NULL CHECK (salt ~ '^[0-9a-f]{32}$'),
  password_digest text NOT NULL CHECK (password_digest ~ '^[0-9a-f]{64}$'),
  algorithm text NOT NULL DEFAULT 'argon2id-v19-m19456-t2-p1' CHECK (algorithm='argon2id-v19-m19456-t2-p1')
);
REVOKE ALL ON public.invite_codes,public.origin_credentials FROM PUBLIC,app_user,system_role;
GRANT SELECT,UPDATE(used_at,used_by) ON public.invite_codes TO system_role;
GRANT SELECT,INSERT ON public.origin_credentials TO system_role;

-- 部署者显式提供目标。API 只能消费，不能自行生成、续期或改绑。
CREATE FUNCTION public.issue_origin_invite(address text, proof text, account uuid, space uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (account IS NULL) <> (space IS NULL) THEN RETURN false; END IF;
  IF account IS NULL THEN
    IF EXISTS(SELECT FROM public.users u WHERE u.email OPERATOR(public.=) address::public.citext) THEN RETURN false; END IF;
  ELSE
    PERFORM FROM public.users u JOIN public.tenant_members m ON m.user_id=u.id
      JOIN public.tenants t ON t.id=m.tenant_id
      WHERE u.id=account AND u.email OPERATOR(public.=) address::public.citext AND t.id=space
        AND t.owner_user_id=u.id AND m.role='owner'
        AND NOT EXISTS(SELECT FROM public.origin_credentials o WHERE o.user_id=u.id)
      FOR SHARE OF u,m,t;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  INSERT INTO public.invite_codes(digest,email,purpose,target_user,target_space,expires_at)
    VALUES(proof,address,CASE WHEN account IS NULL THEN 'register' ELSE 'activate' END,
           account,space,clock_timestamp()+interval '30 minutes')
    ON CONFLICT(email,purpose) WHERE used_at IS NULL DO UPDATE
      SET digest=EXCLUDED.digest,target_user=EXCLUDED.target_user,target_space=EXCLUDED.target_space,
          expires_at=EXCLUDED.expires_at;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.issue_origin_invite(text,text,uuid,uuid) FROM PUBLIC,app_user,system_role;
