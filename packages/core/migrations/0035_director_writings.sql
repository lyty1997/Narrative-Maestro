-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：把章节范围冻结在主消息，并由同一事务登记一份仅作者可读的写作请求。

ALTER TABLE public.conversation_messages
  ADD COLUMN workspace_context jsonb,
  ADD COLUMN proposal jsonb,
  ADD CONSTRAINT workspace_role CHECK (workspace_context IS NULL OR
    (role='user' AND workspace_context @> '{"v":1,"workspace":{"kind":"chapter"}}'::jsonb
     AND (workspace_context#>>'{workspace,chapterId}')::uuid IS NOT NULL
     AND (workspace_context->>'stage' IN ('INSPIRATION','OUTLINE')) IS TRUE)),
  ADD CONSTRAINT proposal_role CHECK (proposal IS NULL OR
    (role='director' AND proposal @> '{"v":1,"kind":"writing"}'::jsonb
     AND (proposal->>'writingId')::uuid IS NOT NULL));

CREATE TABLE public.director_writings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  reply_id uuid NOT NULL UNIQUE,
  writer_task_id uuid NOT NULL UNIQUE,
  trace_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('draft','continue','rewrite')),
  plan jsonb NOT NULL CHECK (jsonb_typeof(plan)='object' AND plan-'chapterPlan'-'outline'='{}'),
  basis jsonb NOT NULL CHECK ((basis->>'action'=action AND (basis#>>'{workspace,chapterId}')::uuid=chapter_id
    AND basis @> '{"v":1,"workspace":{"kind":"chapter"}}'::jsonb) IS TRUE),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','outcome_unknown','ready','failed','superseded')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation>=0),
  lease_expires_at timestamptz(3),
  failure_code text,
  result_text text,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status='running')=(lease_expires_at IS NOT NULL)),
  CHECK (status<>'ready' OR result_text IS NOT NULL),
  CHECK (result_text IS NULL OR (status IN ('ready','superseded') AND char_length(result_text) BETWEEN 1 AND 500000)),
  CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_.]{0,99}$'),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenants(id,owner_user_id),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenant_members(tenant_id,user_id),
  FOREIGN KEY (tenant_id,project_id,chapter_id) REFERENCES public.chapters(tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,conversation_id,reply_id)
    REFERENCES public.conversation_messages(tenant_id,project_id,conversation_id,id)
);
CREATE INDEX director_writings_pending ON public.director_writings(status,lease_expires_at,created_at)
  WHERE status IN ('queued','running','outcome_unknown');
ALTER TABLE public.director_writings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.director_writings FORCE ROW LEVEL SECURITY;
CREATE POLICY writing_owner ON public.director_writings
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid
    AND EXISTS (SELECT FROM public.projects p JOIN public.chapters c ON c.project_id=p.id
          JOIN public.volumes v ON v.id=c.volume_id AND v.deleted_at IS NULL
         WHERE p.id=director_writings.project_id AND c.id=director_writings.chapter_id
           AND p.deleted_at IS NULL AND c.deleted_at IS NULL));
REVOKE ALL ON public.director_writings FROM app_user,system_role;
GRANT SELECT, INSERT(id,tenant_id,user_id,project_id,chapter_id,conversation_id,reply_id,writer_task_id,trace_id,action,plan,basis)
 ON public.director_writings TO app_user;

-- 同时约束两个方向。写作行需命中成对消息，全程不能留下指向空任务的回复。
CREATE FUNCTION public.check_writing_pair() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_TABLE_NAME='director_writings' THEN
    IF NOT EXISTS (
      SELECT FROM public.conversation_messages d JOIN public.conversation_messages u
        ON u.id=d.reply_to_message_id AND u.task_id=d.task_id AND u.role='user'
      WHERE d.id=NEW.reply_id AND d.role='director' AND u.workspace_context=NEW.basis
        AND u.workspace_context#>>'{workspace,action}' IN ('auto',NEW.action)
        AND d.proposal=jsonb_build_object('kind','writing','v',1,'writingId',NEW.id)
    ) THEN RAISE EXCEPTION 'writing does not match authorized turn' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS (
    SELECT FROM public.director_writings w WHERE w.reply_id=NEW.id AND w.id=(NEW.proposal->>'writingId')::uuid
  ) THEN RAISE EXCEPTION 'missing writing for reply' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER check_writing_anchor BEFORE INSERT ON public.director_writings
  FOR EACH ROW EXECUTE FUNCTION public.check_writing_pair();
CREATE CONSTRAINT TRIGGER check_reply_proposal AFTER INSERT ON public.conversation_messages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.proposal IS NOT NULL)
  EXECUTE FUNCTION public.check_writing_pair();
