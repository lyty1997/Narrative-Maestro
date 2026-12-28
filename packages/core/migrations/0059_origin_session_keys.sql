-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：原站会话只存带域前缀的摘要，保留跨机键、已有委托摘要及锁序。

LOCK TABLE public.sessions IN ACCESS EXCLUSIVE MODE;
-- 历史原站令牌由 base64url 生成，不含冒号。跨机登录已在应用层转换，不重复转换。
UPDATE public.sessions
SET session_token='os:' || encode(sha256(convert_to(session_token,'UTF8')),'hex')
WHERE session_token !~ '^wb:[0-9a-f]{64}$';
ALTER TABLE public.sessions ADD CONSTRAINT sessions_key_format
  CHECK (session_token ~ '^(os|wb):[0-9a-f]{64}$');

-- 只替换五处已知函数的登录摘要表达式。按最终签名重建，保留 OID、权限、
-- SECURITY DEFINER 与 FOR SHARE。若既有定义漂移，整笔迁移失败。
DO $rewrite$
DECLARE
  target regprocedure;
  ddl text;
  original constant text := $expr$encode(sha256(convert_to(s.session_token,'UTF8')),'hex')$expr$;
  replacement constant text := $expr$(CASE WHEN left(s.session_token,3)='os:' THEN substr(s.session_token,4) ELSE encode(sha256(convert_to(s.session_token,'UTF8')),'hex') END)$expr$;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'public.cli_session_deadline(text)'::regprocedure,
    'public.cli_issued_principal_0042(text)'::regprocedure,
    'public.cli_project_state_legacy(public.cli_grants,timestamptz)'::regprocedure,
    'public.cli_prepare_handoff_0048(uuid,uuid,uuid,text,text)'::regprocedure,
    'public.cli_bind_device_account(uuid,uuid,uuid,text)'::regprocedure
  ] LOOP
    ddl := pg_catalog.pg_get_functiondef(target);
    IF length(ddl)-length(replace(ddl,original,'')) <> length(original) THEN
      RAISE EXCEPTION 'unexpected session lookup in %', target;
    END IF;
    EXECUTE replace(ddl,original,replacement);
  END LOOP;
END
$rewrite$;
