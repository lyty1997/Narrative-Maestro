-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在迁移至 0048 的一次性空库用 psql -X -f 执行，所有样本及 DDL 最后回滚。
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
SET LOCAL app.cli_protocol='2';
DO $legacy$
DECLARE
  device uuid := gen_random_uuid();
  ref uuid := '00000000-0000-7000-8000-000000000001';
BEGIN
  ASSERT NOT EXISTS(SELECT FROM public.cli_devices);
  PERFORM set_config('test.device',device::text,true);
  SET LOCAL ROLE system_role;
  ASSERT cli_activate_device(device,'SHA256:'||repeat('A',43),'fixture',NULL);
  ASSERT cli_begin_pair(ref,device,gen_random_uuid(),'codex','independent',
    repeat('A',43),repeat('B',42)||'A') IS NOT NULL;
END
$legacy$;
RESET ROLE;

\ir ../../packages/core/migrations/0049_cli_shared_pairs.sql
DO $upgrade$
BEGIN
  ASSERT (SELECT protocol=2 AND assistant='codex' AND entry_id IS NOT NULL FROM cli_pair_sessions);
  ASSERT NOT EXISTS(SELECT FROM cli_device_accounts);
END
$upgrade$;
\ir ../../packages/core/migrations/0049_cli_shared_pairs.down.sql
DO $rollback$
BEGIN
  ASSERT to_regclass('public.cli_device_accounts') IS NULL;
  SET LOCAL ROLE system_role;
  ASSERT (SELECT assistant='codex' FROM cli_preview_pair(repeat('A',43)));
END
$rollback$;
RESET ROLE;
\ir ../../packages/core/migrations/0049_cli_shared_pairs.sql

DO $test$
DECLARE
  d uuid := current_setting('test.device')::uuid;
  t uuid := gen_random_uuid(); u uuid := gen_random_uuid();
  other_t uuid := gen_random_uuid(); other_u uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); c uuid := gen_random_uuid();
  ref uuid := '00000000-0000-7000-8000-000000000002';
  ref2 uuid := '00000000-0000-7000-8000-000000000003';
  code text := repeat('C',42)||'A'; proof text := repeat('D',42)||'A';
  code2 text := repeat('E',42)||'A'; proof2 text := repeat('F',42)||'A';
  login text := gen_random_uuid()::text; other_login text := gen_random_uuid()::text;
  digest text := encode(sha256(convert_to(login,'UTF8')),'hex');
  other_digest text := encode(sha256(convert_to(other_login,'UTF8')),'hex');
  old_ref uuid := '00000000-0000-7000-8000-000000000001';
  old_gid uuid := gen_random_uuid(); old_basis uuid := gen_random_uuid();
  gid uuid := gen_random_uuid(); basis uuid := gen_random_uuid();
  old_conv uuid := gen_random_uuid(); old_q uuid := gen_random_uuid(); old_a uuid := gen_random_uuid();
  old_turn uuid := gen_random_uuid();
  conv uuid := gen_random_uuid(); turn_id uuid := gen_random_uuid();
  question_id uuid := gen_random_uuid(); answer_id uuid := gen_random_uuid();
  deadline timestamptz;
BEGIN
  INSERT INTO users(id,email) VALUES(u,'u@example.invalid'),(other_u,'v@example.invalid');
  INSERT INTO tenants(id,name,owner_user_id) VALUES(t,'one',u),(other_t,'two',other_u);
  INSERT INTO tenant_members(tenant_id,user_id) VALUES(t,u),(other_t,other_u);
  INSERT INTO sessions(session_token,user_id,expires) VALUES
    (login,u,now()+interval '1 hour'),(other_login,other_u,now()+interval '1 hour');
  INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES
    (a,t,'A','test','test/a'),(b,t,'B','test','test/b'),(c,other_t,'C','test','test/c');
  INSERT INTO conversations(id,tenant_id,project_id) VALUES(conv,t,a),(old_conv,t,b);
  INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,reply_to_message_id)
    VALUES(question_id,t,a,conv,1,'user','Q',turn_id,NULL),(answer_id,t,a,conv,2,'director','R',turn_id,question_id),
      (old_q,t,b,old_conv,1,'user','Q',old_turn,NULL),(old_a,t,b,old_conv,2,'director','R',old_turn,old_q);
  SET LOCAL ROLE system_role;
  ASSERT NOT has_table_privilege(current_user,'cli_device_accounts','SELECT');
  ASSERT NOT has_function_privilege(current_user,'cli_end_principal_0048(uuid,uuid,text,text,uuid)','EXECUTE');
  ASSERT cli_begin_shared_pair(ref,d,code,proof) IS NULL;
  SET LOCAL app.cli_protocol='3';
  ASSERT cli_begin_shared_pair(ref,d,code,proof) IS NULL;
  ASSERT NOT cli_bind_device_account(d,t,u,other_digest);
  RESET ROLE;
  UPDATE sessions SET expires=now()-interval '1 minute' WHERE user_id=u;
  SET LOCAL ROLE system_role;
  ASSERT NOT cli_bind_device_account(d,t,u,digest);
  RESET ROLE;
  UPDATE sessions SET expires=now()+interval '1 hour' WHERE user_id=u;
  SET LOCAL ROLE system_role;
  ASSERT cli_bind_device_account(d,t,u,digest);
  ASSERT cli_bind_device_account(d,t,u,digest);
  ASSERT NOT cli_bind_device_account(d,other_t,other_u,other_digest);
  deadline := cli_begin_shared_pair(ref,d,code,proof);
  ASSERT deadline IS NOT NULL AND cli_begin_shared_pair(ref,d,code,proof)=deadline;
  ASSERT cli_begin_shared_pair(ref,d,code,proof2) IS NULL;
  ASSERT cli_begin_shared_pair(ref2,d,code2,proof2) IS NOT NULL;
  ASSERT NOT EXISTS(SELECT FROM cli_preview_pair(code));
  ASSERT NOT EXISTS(SELECT FROM cli_preview_shared_pair(code,other_t,other_u));
  ASSERT NOT EXISTS(SELECT FROM cli_preview_shared_pair(code,t,other_u));
  ASSERT (SELECT assistant IS NULL FROM cli_preview_shared_pair(code,t,u));
  ASSERT NOT EXISTS(SELECT FROM cli_pair_principal(ref,d,code,proof2));
  ASSERT (SELECT entry_id IS NULL AND assistant IS NULL AND pending_until=deadline
    FROM cli_pair_principal(ref,d,code,proof));
  RESET ROLE;
  BEGIN
    UPDATE cli_pair_sessions SET proof_digest=repeat('I',43) WHERE id=ref;
    RAISE EXCEPTION 'mutable identity';
  EXCEPTION WHEN check_violation THEN NULL; END;

  SET LOCAL ROLE app_user;
  ASSERT NOT has_function_privilege(current_user,'cli_bind_device_account(uuid,uuid,uuid,text)','EXECUTE');
  PERFORM set_config('app.tenant_id',other_t::text,true),set_config('app.user_id',other_u::text,true);
  ASSERT cli_pending_pair(ref,code)='invalid';
  ASSERT cli_prepare_handoff(c,NULL,ref,code,other_digest)='invalid';
  BEGIN
    INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,
      created_at,last_author_activity_at,expires_at,pair_session_id)
      VALUES(gen_random_uuid(),other_t,other_u,code,other_digest,ARRAY[c],now(),now(),now()+interval '30 min',ref);
    RAISE EXCEPTION 'foreign account';
  EXCEPTION WHEN check_violation THEN NULL; END;
  PERFORM set_config('app.tenant_id',t::text,true),set_config('app.user_id',u::text,true);
  SET LOCAL app.cli_protocol='2';
  ASSERT cli_pending_pair(ref,code)='invalid';
  SET LOCAL app.cli_protocol='3';
  ASSERT cli_pending_pair(ref,code)='pending';
  ASSERT cli_prepare_handoff(a,NULL,ref,code,digest)='ready';
  BEGIN
    INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,
      created_at,last_author_activity_at,expires_at,pair_session_id)
      VALUES(gen_random_uuid(),t,u,code,other_digest,ARRAY[a],now(),now(),now()+interval '30 min',ref);
    RAISE EXCEPTION 'foreign login';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,question,
    materials,allowed,created_at,last_author_activity_at,expires_at,pair_session_id,director_chat)
    VALUES(gid,t,u,a,code,digest,basis,'Q','[]','{discussion}',now(),now(),now()+interval '30 min',ref,true);
  ASSERT cli_pending_pair(ref,code)='used';
  BEGIN
    INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,
      created_at,last_author_activity_at,expires_at,pair_session_id)
      VALUES(gen_random_uuid(),t,u,code,digest,ARRAY[a],now(),now(),now()+interval '30 min',ref);
    RAISE EXCEPTION 'double claim';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,
    created_at,last_author_activity_at,expires_at,pair_session_id)
    VALUES(gen_random_uuid(),t,u,code2,digest,ARRAY[b],now(),now(),now()+interval '30 min',ref2);
  ASSERT (SELECT scope='catalog' FROM cli_renewal_status(ref2,d,code2,proof2));
  ASSERT (SELECT scope='project' AND assistant IS NULL FROM cli_renewal_status(ref,d,code,proof));
  SET LOCAL app.cli_protocol='2';
  ASSERT NOT EXISTS(SELECT FROM cli_renewal_status(ref,d,code,proof));
  ASSERT NOT cli_end_pair(ref,d,code,proof,a,gid);
  ASSERT cli_pending_pair(old_ref,repeat('A',43))='pending';
  BEGIN
    INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,question,
      materials,allowed,created_at,last_author_activity_at,expires_at,pair_session_id)
      VALUES(old_gid,t,u,a,repeat('A',43),digest,old_basis,'Q','[]','{}',now(),now(),now()+interval '30 min',old_ref);
    RAISE EXCEPTION 'two active grants on one book';
  EXCEPTION WHEN unique_violation THEN
    ASSERT cli_pending_pair(old_ref,repeat('A',43))='pending';
  END;
  INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,question,
    materials,allowed,created_at,last_author_activity_at,expires_at,pair_session_id)
    VALUES(old_gid,t,u,b,repeat('A',43),digest,old_basis,'Q','[]','{}',now(),now(),now()+interval '30 min',old_ref);
  ASSERT (SELECT binding->>'assistant'='codex' AND NOT binding?'sharing' FROM cli_owned_pair(old_ref));
  RESET ROLE;
  BEGIN
    INSERT INTO cli_director_turns(id,tenant_id,user_id,project_id,grant_id,basis_id,conversation_id,
      expected_revision,client_message_id,question,operation_id,reply_operation_id,user_message_id,
      assistant_message_id,answered_at)
      VALUES(old_turn,t,u,b,old_gid,old_basis,old_conv,0,old_q,'Q',ref,ref2,old_q,old_a,now());
    RAISE EXCEPTION 'legacy reply without executor';
  EXCEPTION WHEN check_violation THEN ASSERT SQLERRM='missing CLI executor'; END;
  INSERT INTO cli_director_turns(id,tenant_id,user_id,project_id,grant_id,basis_id,conversation_id,
    expected_revision,client_message_id,question,operation_id,reply_operation_id,user_message_id,
    assistant_message_id,answered_at,executor)
    VALUES(old_turn,t,u,b,old_gid,old_basis,old_conv,0,old_q,'Q',ref,ref2,old_q,old_a,now(),'codex');
  SET LOCAL ROLE app_user;
  ASSERT cli_grant_writable(b,old_gid) AND NOT cli_grant_writable(a,old_gid);
  ASSERT (SELECT assistant='codex' FROM cli_renewal_status(old_ref,d,repeat('A',43),repeat('B',42)||'A'));
  ASSERT (SELECT binding->>'sharing'='device' AND NOT binding?'assistant' AND enabled FROM cli_owned_pair(ref));
  ASSERT cli_grant_writable(a,gid) AND NOT cli_grant_writable(b,gid) AND NOT cli_grant_writable(c,gid);
  PERFORM set_config('app.tenant_id',other_t::text,true),set_config('app.user_id',other_u::text,true);
  ASSERT NOT EXISTS(SELECT FROM cli_owned_pair(ref));
  ASSERT NOT EXISTS(SELECT FROM cli_grants WHERE id=gid);
  ASSERT NOT cli_grant_writable(a,gid);
  PERFORM set_config('app.tenant_id',t::text,true),set_config('app.user_id',u::text,true);

  INSERT INTO cli_director_turns(id,tenant_id,user_id,project_id,grant_id,basis_id,conversation_id,
    expected_revision,client_message_id,question,operation_id)
    VALUES(turn_id,t,u,a,gid,basis,conv,0,question_id,'Q',ref);
  UPDATE cli_director_turns SET reply_operation_id=ref2,user_message_id=question_id,
    assistant_message_id=answer_id,answered_at=clock_timestamp() WHERE id=turn_id;
  ASSERT (SELECT executor IS NULL AND answered_at IS NOT NULL AND source='external_cli'
    FROM cli_director_turns WHERE id=turn_id);
  RESET ROLE;
  SET LOCAL ROLE system_role;
  ASSERT (SELECT assistant='codex' AND user_id=u FROM cli_pair_principal(old_ref,d,repeat('A',43),repeat('B',42)||'A'));
  ASSERT NOT EXISTS(SELECT FROM cli_pair_principal(ref,d,code,proof));
  ASSERT NOT EXISTS(SELECT FROM cli_end_principal(ref,d,code,proof,ref2));
  SET LOCAL app.cli_protocol='3';
  ASSERT NOT EXISTS(SELECT FROM cli_pair_principal(old_ref,d,repeat('A',43),repeat('B',42)||'A'));
  ASSERT (SELECT tenant_id=t AND user_id=u FROM cli_pair_principal(ref,d,code,proof));
  ASSERT (SELECT grant_id=gid FROM cli_end_principal(ref,d,code,proof,ref2));
  RESET ROLE;
  SET LOCAL ROLE app_user;
  ASSERT NOT cli_end_pair(ref,d,code,proof,b,gid);
  ASSERT cli_end_pair(ref,d,code,proof,a,gid);
  ASSERT NOT cli_grant_writable(a,gid);
  RESET ROLE;
  UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=d;
  SET LOCAL ROLE system_role;
  ASSERT NOT EXISTS(SELECT FROM cli_pair_principal(ref2,d,code2,proof2));
  ASSERT NOT cli_bind_device_account(d,t,u,digest);
  RESET ROLE;
  UPDATE cli_devices SET disabled_at=NULL WHERE id=d;
  ASSERT EXISTS(SELECT FROM cli_pair_principal(ref2,d,code2,proof2));
  DELETE FROM sessions WHERE user_id=u;
  SET LOCAL ROLE system_role;
  ASSERT NOT EXISTS(SELECT FROM cli_pair_principal(ref2,d,code2,proof2));
END
$test$;
RESET ROLE;
-- 指定 -v check_guard=1 时预期拒绝回退，SQLSTATE 55000。断开连接回滚。
\if :{?check_guard}
\set VERBOSITY verbose
\ir ../../packages/core/migrations/0049_cli_shared_pairs.down.sql
\endif
ROLLBACK;
\echo CLI_SHARED_PAIRS_OK
