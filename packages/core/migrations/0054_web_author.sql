-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅为既有作者成员保留一次性设密摘要或 Argon2id 凭据。

CREATE TABLE public.web_author_credentials (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  setup_digest text,
  setup_until timestamptz,
  salt text,
  password_digest text,
  algorithm text,
  PRIMARY KEY (tenant_id,user_id),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenant_members(tenant_id,user_id) ON DELETE CASCADE,
  CHECK ((
    (setup_digest ~ '^[a-f0-9]{64}$' AND setup_until IS NOT NULL AND
     salt IS NULL AND password_digest IS NULL AND algorithm IS NULL)
    OR
    (setup_digest IS NULL AND setup_until IS NULL AND salt ~ '^[a-f0-9]{32}$' AND
     password_digest ~ '^[a-f0-9]{64}$' AND algorithm='argon2id-v19-m19456-t2-p1')
  ) IS TRUE)
);
ALTER TABLE public.web_author_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_author_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY credentials_default_deny ON public.web_author_credentials USING(false) WITH CHECK(false);
REVOKE ALL ON public.web_author_credentials FROM PUBLIC,app_user,system_role;
GRANT SELECT,UPDATE ON public.web_author_credentials TO system_role;
