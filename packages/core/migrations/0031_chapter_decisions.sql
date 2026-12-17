-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：精确定位正式版本并从可核实的旧事件链回填不可变作者决定。

LOCK TABLE public.chapters,public.chapter_versions,public.review_reports,public.event_store IN SHARE ROW EXCLUSIVE MODE;

-- 旧账本已有 (tenant_id,project_id,chapter_id,git_ref) 唯一性。同一提交可以包含许多章。
CREATE UNIQUE INDEX chapter_versions_identity_idx ON public.chapter_versions(tenant_id,project_id,chapter_id,id,git_ref);
ALTER TABLE public.chapters ADD COLUMN current_version_id uuid,
  ADD CONSTRAINT current_version_requires_file CHECK (current_version_id IS NULL OR git_ref IS NOT NULL),
  ADD CONSTRAINT current_version_owner_fk FOREIGN KEY(tenant_id,project_id,id,current_version_id,git_ref)
    REFERENCES public.chapter_versions(tenant_id,project_id,chapter_id,id,git_ref);
UPDATE public.chapters c SET current_version_id=v.id FROM public.chapter_versions v
 WHERE (v.tenant_id,v.project_id,v.chapter_id,v.git_ref)=(c.tenant_id,c.project_id,c.id,c.git_ref);

-- 旧写链先改文件引用再登记版本，两步在一个事务。切换时清除旧指针，迟到的历史不能改变当前版。
CREATE FUNCTION public.track_chapter_version() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF TG_TABLE_NAME='chapters' THEN
    IF NEW.git_ref IS DISTINCT FROM OLD.git_ref AND NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id
    THEN
      -- Writer 的恢复路径可能已登记本章的准确版本。只复用完整唯一键，未登记时为 NULL。
      SELECT v.id INTO NEW.current_version_id FROM public.chapter_versions v
        WHERE (v.tenant_id,v.project_id,v.chapter_id,v.git_ref)=(NEW.tenant_id,NEW.project_id,NEW.id,NEW.git_ref);
    END IF;
    RETURN NEW;
  END IF;
  UPDATE public.chapters SET current_version_id=NEW.id
    WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND id=NEW.chapter_id
      AND git_ref=NEW.git_ref AND current_version_id IS NULL;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER chapter_version_switched BEFORE UPDATE OF git_ref ON public.chapters
  FOR EACH ROW EXECUTE FUNCTION public.track_chapter_version();
CREATE TRIGGER chapter_version_registered AFTER INSERT ON public.chapter_versions
  FOR EACH ROW EXECUTE FUNCTION public.track_chapter_version();

CREATE UNIQUE INDEX tenants_decision_owner_idx ON public.tenants(id,owner_user_id);
CREATE TABLE public.chapter_decisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  user_id uuid NOT NULL,
  version_id uuid NOT NULL,
  git_ref text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('reviewed','direct','imported','invalidated')),
  review_report_id uuid REFERENCES public.review_reports(id),
  approved_event_id uuid UNIQUE REFERENCES public.event_store(event_id),
  invalidates_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((mode='reviewed')=(review_report_id IS NOT NULL) AND (mode='reviewed')=(approved_event_id IS NOT NULL)),
  CHECK ((mode='invalidated')=(invalidates_id IS NOT NULL) AND invalidates_id IS DISTINCT FROM id),
  FOREIGN KEY(tenant_id,user_id) REFERENCES public.tenants(id,owner_user_id),
  FOREIGN KEY(tenant_id,user_id) REFERENCES public.tenant_members(tenant_id,user_id),
  FOREIGN KEY(tenant_id,project_id,chapter_id,version_id,git_ref)
    REFERENCES public.chapter_versions(tenant_id,project_id,chapter_id,id,git_ref),
  UNIQUE (version_id,id),
  FOREIGN KEY(version_id,invalidates_id) REFERENCES public.chapter_decisions(version_id,id)
);

-- 旧接口在同一事务依次追加三条事件。只接受正确作者、报告、文件、章节、顺序、因果与版本均一致的完整链。
-- 对未知 JSON 不作 UUID 强转，畸形历史只保留原记录。审后又改正文时，原决定仍属于当时的版本。
CREATE VIEW public.chapter_reviewed_proofs WITH (security_invoker=true) AS
SELECT d.event_id AS id, v.tenant_id, v.project_id, v.chapter_id, d.actor_id AS user_id,
       v.id AS version_id, v.git_ref, 'reviewed'::text AS mode, r.id AS review_report_id,
       a.event_id AS approved_event_id, NULL::uuid AS invalidates_id, d.created_at
FROM public.event_store d
JOIN public.event_store s ON s.cause_event_id=d.event_id AND s.tenant_id=d.tenant_id
  AND s.project_id=d.project_id AND s.stream_id=d.stream_id AND s.entity_ref=d.entity_ref
  AND s.stream_revision=d.stream_revision::bigint+1 AND s.actor_id=d.actor_id AND s.git_ref=d.git_ref
  AND s.trace_id=d.trace_id AND s.created_at=d.created_at
JOIN public.event_store a ON a.cause_event_id=d.event_id AND a.tenant_id=d.tenant_id
  AND a.project_id=d.project_id AND a.stream_id=d.stream_id AND a.entity_ref=d.entity_ref
  AND a.stream_revision=d.stream_revision::bigint+2 AND a.actor_id=d.actor_id AND a.git_ref=d.git_ref
  AND a.trace_id=d.trace_id AND a.created_at=d.created_at
JOIN public.tenants t ON t.id=d.tenant_id AND t.owner_user_id=d.actor_id
JOIN public.tenant_members m ON m.tenant_id=t.id AND m.user_id=d.actor_id
JOIN public.review_reports r ON r.tenant_id=d.tenant_id AND r.project_id=d.project_id
  AND r.id::text=lower(d.payload->>'review_report_id') AND r.reviewed_git_ref=d.git_ref
JOIN public.chapter_versions v ON v.tenant_id=r.tenant_id AND v.project_id=r.project_id
  AND v.chapter_id=r.chapter_id AND v.git_ref=r.reviewed_git_ref AND v.created_at<=d.created_at
JOIN public.chapters c ON c.tenant_id=v.tenant_id AND c.project_id=v.project_id AND c.id=v.chapter_id
WHERE d.kind='review.user_decided' AND s.kind='chapter.status_changed' AND a.kind='chapter.approved'
  AND d.kind_version=1 AND s.kind_version=1 AND a.kind_version=1
  -- 既有三张表只限制租户。业务角色还须核实当前作者，维护事务按其原有可见性回填。
  AND (NOT pg_catalog.row_security_active('public.chapters'::regclass)
       OR d.actor_id::text=current_setting('app.user_id',true))
  AND d.actor_type='user' AND s.actor_type='user' AND a.actor_type='user'
  AND d.entity_ref->>'kind'='chapter' AND lower(d.entity_ref->>'id')=c.id::text
  AND d.chapter_stream_key='chapter:'||c.id::text AND lower(d.payload->>'chapter_id')=c.id::text
  AND lower(a.payload->>'review_report_id')=r.id::text
  AND d.payload->>'decision'='APPROVED' AND s.payload->>'from_status'='USER_REVIEW'
  AND s.payload->>'to_status'='APPROVED'
  AND s.payload->'before_revision'=d.payload->'before_chapter_revision'
  AND s.payload->'after_revision'=d.payload->'after_chapter_revision'
  AND CASE WHEN jsonb_typeof(s.payload->'before_revision')='number'
             AND (s.payload->>'before_revision') ~ '^[1-9][0-9]{0,9}$'
           THEN (s.payload->>'before_revision')::bigint BETWEEN r.reviewed_chapter_revision AND c.revision-1
            AND s.payload->'after_revision'=to_jsonb((s.payload->>'before_revision')::bigint+1)
           ELSE false END;
REVOKE ALL ON public.chapter_reviewed_proofs FROM app_user,system_role;
GRANT SELECT ON public.chapter_reviewed_proofs TO app_user,system_role;

INSERT INTO public.chapter_decisions SELECT * FROM public.chapter_reviewed_proofs;
-- 保持旧决策入口和回填使用同一判据。缺版本或缺链时不构造决定，也不改旧事件与回执。
CREATE FUNCTION public.record_chapter_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  INSERT INTO public.chapter_decisions SELECT p.* FROM public.chapter_reviewed_proofs p
    JOIN public.chapters c ON c.id=p.chapter_id AND c.current_version_id=p.version_id
    WHERE p.approved_event_id=NEW.event_id;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER chapter_approval_recorded AFTER INSERT ON public.event_store
  FOR EACH ROW WHEN (NEW.kind='chapter.approved') EXECUTE FUNCTION public.record_chapter_approval();

CREATE FUNCTION public.verify_chapter_decision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NEW.mode='reviewed' AND NOT EXISTS (
    SELECT FROM public.chapter_reviewed_proofs p WHERE p.id=NEW.id AND ROW(p.*) IS NOT DISTINCT FROM ROW(NEW.*)
  ) THEN RAISE EXCEPTION 'unproven chapter approval' USING ERRCODE='23514'; END IF;
  IF NEW.mode='invalidated' AND NOT EXISTS (
    SELECT FROM public.chapter_decisions d WHERE d.id=NEW.invalidates_id AND d.mode<>'invalidated'
      AND d.user_id=NEW.user_id AND d.version_id=NEW.version_id
  ) THEN RAISE EXCEPTION 'missing original approval' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER chapter_decisions_validate BEFORE INSERT ON public.chapter_decisions
  FOR EACH ROW EXECUTE FUNCTION public.verify_chapter_decision();
CREATE TRIGGER chapter_decisions_immutable BEFORE UPDATE OR DELETE ON public.chapter_decisions
  FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation();

ALTER TABLE public.chapter_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY chapter_decision_owner ON public.chapter_decisions
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
REVOKE ALL ON public.chapter_decisions FROM app_user,system_role;
GRANT SELECT,INSERT ON public.chapter_decisions TO app_user,system_role;
