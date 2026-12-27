-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：在完整旧库构造多章同提交的已批、未批、恢复、跨章、缺证和伪造记录。

DO $fixture$
DECLARE
  owner_id uuid:=gen_random_uuid(); outsider uuid:=gen_random_uuid();
  tenant uuid:=gen_random_uuid(); book uuid:=gen_random_uuid(); volume uuid:=gen_random_uuid();
  chapter uuid; plan uuid; report uuid; chosen uuid; actor uuid; decision uuid; trace text;
  ref_a text:=repeat('a',40); ref_b text:=repeat('b',40); ref_c text:=repeat('c',40);
  stream text; entity jsonb;
BEGIN
  INSERT INTO users(id,email) VALUES (owner_id,'sample@test.local'),(outsider,'other@test.local');
  INSERT INTO tenants(id,name,owner_user_id) VALUES(tenant,'迁移样书',owner_id);
  INSERT INTO tenant_members(tenant_id,user_id) VALUES(tenant,owner_id);
  INSERT INTO projects(tenant_id,id,title,template_id,git_repo_path) VALUES(tenant,book,'海港','xuanhuan',book::text);
  INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
    VALUES(volume,tenant,book,1,'上卷','[1,50)');
  FOR n IN 1..9 LOOP
    chapter:=gen_random_uuid(); plan:=gen_random_uuid(); report:=gen_random_uuid(); decision:=gen_random_uuid();
    actor:=CASE WHEN n=4 THEN outsider ELSE owner_id END;
    trace:=gen_random_uuid()::text; stream:='chapter:'||chapter; entity:=jsonb_build_object('kind','chapter','id',chapter);
    -- 1 为已批 A，2 为 A 批准后换 B，3 为恢复旧文产生 C，8 只有引用且从未登记。
    INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,status,git_ref,revision)
      VALUES(chapter,tenant,book,volume,n,'渡口','APPROVED',CASE n WHEN 2 THEN ref_b WHEN 3 THEN ref_c ELSE ref_a END,6);
    IF n<>8 THEN
      INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
        VALUES(gen_random_uuid(),tenant,book,chapter,ref_a,'author',owner_id);
    END IF;
    IF n IN (2,3) THEN
      INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
        VALUES(gen_random_uuid(),tenant,book,chapter,ref_b,'author',owner_id);
    END IF;
    IF n=3 THEN
      INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
        VALUES(gen_random_uuid(),tenant,book,chapter,ref_c,'revert',owner_id);
    END IF;
    INSERT INTO rules(id,tenant_id,project_id,volume_id,chapter_number,detailed_outline)
      VALUES(plan,tenant,book,volume,n,'救人');
    INSERT INTO review_reports(id,tenant_id,project_id,chapter_id,reviewed_chapter_revision,
      reviewed_git_ref,reviewed_rule_id,reviewed_rule_revision,reviewed_author_intent_ids,conclusion,overall_recommendation)
      VALUES(report,tenant,book,chapter,2,ref_a,plan,1,'{}','pass','continue');
    IF n=1 THEN chosen:=report; END IF;
    IF n=6 THEN CONTINUE; END IF;
    IF n=7 THEN report:=chosen; END IF;
    INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,actor_type,actor_id,
         entity_ref,payload,cause_event_id,git_ref,trace_id)
      VALUES (decision,tenant,book,stream,1,'review.user_decided','user',actor,entity,
         jsonb_build_object('decision','APPROVED','chapter_id',chapter,'review_report_id',report,
           'before_chapter_revision',3,'after_chapter_revision',4),NULL,ref_a,trace),
        (gen_random_uuid(),tenant,book,stream,2,'chapter.status_changed','user',actor,entity,
         jsonb_build_object('from_status','USER_REVIEW','to_status','APPROVED','before_revision',3,'after_revision',4),
         decision,ref_a,trace);
    IF n<>5 THEN
      INSERT INTO event_store(event_id,tenant_id,project_id,stream_id,stream_revision,kind,actor_type,actor_id,
         entity_ref,payload,cause_event_id,git_ref,trace_id)
        VALUES(gen_random_uuid(),tenant,book,stream,3,'chapter.approved','user',actor,entity,
          jsonb_build_object('review_report_id',CASE WHEN n=9 THEN 'malformed' ELSE report::text END),
          decision,ref_a,trace);
    END IF;
  END LOOP;
END
$fixture$;
