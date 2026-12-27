-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：登记原写作任务每次模拟预留和执行权，在同一事务核对候选与用量。

-- 一份请求可以有多次认领。只有已确认未受理的尝试才允许同一任务进入下一次外呼。
ALTER TABLE public.director_writings ADD CONSTRAINT writing_owner_key
  UNIQUE(tenant_id,user_id,project_id,writer_task_id);
CREATE TABLE public.writing_attempts (
  call_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  writer_task_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation>0),
  attempt_no integer NOT NULL CHECK (attempt_no BETWEEN 1 AND 2),
  provider text NOT NULL CHECK (length(provider)>0),
  model text NOT NULL CHECK (length(model)>0),
  period_month date NOT NULL CHECK (extract(day from period_month)=1),
  max_input_tokens integer NOT NULL CHECK (max_input_tokens>0),
  max_output_tokens integer NOT NULL CHECK (max_output_tokens>0),
  pricing jsonb NOT NULL DEFAULT '{"mode":"mock","currency":"CNY","input":0,"output":0,"multiplier":1}'
    CHECK (pricing='{"mode":"mock","currency":"CNY","input":0,"output":0,"multiplier":1}'::jsonb),
  reserved_microunits bigint NOT NULL DEFAULT 0 CHECK (reserved_microunits=0),
  usage_id uuid UNIQUE REFERENCES public.llm_usage_events(id),
  finish_reason text,
  unexecuted_receipt uuid UNIQUE,
  response_seen boolean NOT NULL DEFAULT false,
  CHECK ((usage_id IS NULL OR response_seen) AND (unexecuted_receipt IS NULL OR NOT response_seen)),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz(3),
  CHECK (num_nonnulls(usage_id,unexecuted_receipt)=(resolved_at IS NOT NULL)::int),
  CHECK ((finish_reason IS NULL)=(usage_id IS NULL)),
  CHECK (finish_reason IN ('stop','length','content_filter','tool_calls','insufficient_system_resource','error')),
  FOREIGN KEY (tenant_id,user_id,project_id,writer_task_id)
    REFERENCES public.director_writings(tenant_id,user_id,project_id,writer_task_id),
  UNIQUE(writer_task_id,generation),
  UNIQUE(writer_task_id,attempt_no)
);
CREATE UNIQUE INDEX one_possible_execution ON public.writing_attempts(writer_task_id) WHERE unexecuted_receipt IS NULL;
ALTER TABLE public.writing_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writing_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY attempt_owner ON public.writing_attempts
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid
     AND EXISTS (SELECT FROM public.director_writings w WHERE w.writer_task_id=writing_attempts.writer_task_id));
REVOKE ALL ON public.writing_attempts FROM app_user,system_role;
GRANT SELECT, INSERT(call_id,tenant_id,user_id,project_id,writer_task_id,generation,attempt_no,provider,model,
                     period_month,max_input_tokens,max_output_tokens), UPDATE(usage_id,finish_reason,unexecuted_receipt,response_seen)
  ON public.writing_attempts TO app_user;
GRANT UPDATE(status,generation,lease_expires_at,failure_code,result_text)
  ON public.director_writings TO app_user;

-- 维护扫描只有待处理项的身份。扫描池没有书稿、问题、临时计划或执行状态的直接访问权。
CREATE VIEW public.pending_writing_jobs WITH (security_barrier=true) AS
  SELECT w.tenant_id,w.user_id,w.writer_task_id FROM public.director_writings w
    JOIN public.conversations m ON m.id=w.conversation_id AND m.deleted_at IS NULL
    JOIN public.chapters c ON c.id=w.chapter_id AND c.deleted_at IS NULL
    JOIN public.volumes v ON v.id=c.volume_id AND v.deleted_at IS NULL
    JOIN public.projects p ON p.id=w.project_id AND p.deleted_at IS NULL
  WHERE (w.status='queued' OR (w.status='running' AND w.lease_expires_at<=statement_timestamp()));
REVOKE ALL ON public.pending_writing_jobs FROM PUBLIC,app_user,system_role;
GRANT SELECT ON public.pending_writing_jobs TO system_role;

CREATE FUNCTION public.check_writing_attempt() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  task public.director_writings%ROWTYPE;
BEGIN
  SELECT * INTO STRICT task FROM public.director_writings WHERE writer_task_id=NEW.writer_task_id FOR UPDATE;
  IF NEW.generation<>task.generation THEN
    RAISE EXCEPTION 'attempt owner changed' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.resolved_at IS NOT NULL THEN RAISE EXCEPTION 'attempt already resolved' USING ERRCODE='23514'; END IF;
    IF NEW.response_seen IS DISTINCT FROM OLD.response_seen THEN
      IF NEW.response_seen AND NEW.usage_id IS NULL AND NEW.unexecuted_receipt IS NULL
         AND task.status='running' AND task.lease_expires_at>clock_timestamp() THEN RETURN NEW; END IF;
      RAISE EXCEPTION 'cannot change response evidence' USING ERRCODE='23514';
    END IF;
    NEW.resolved_at:=clock_timestamp();
    IF NEW.unexecuted_receipt IS NOT NULL AND task.status='outcome_unknown' THEN RETURN NEW; END IF;
    IF NOT EXISTS (
      SELECT FROM public.llm_usage_events u
      WHERE u.id=NEW.usage_id AND u.tenant_id=task.tenant_id AND u.user_id=task.user_id AND u.project_id=task.project_id
        AND u.chapter_id=task.chapter_id AND u.task_id=task.writer_task_id::text AND u.trace_id=task.trace_id::text
        AND u.call_id=NEW.call_id::text AND u.task_kind='writer_proposal' AND u.provider=NEW.provider
        AND u.model_used=NEW.model AND u.model_requested=NEW.model AND u.period_month=NEW.period_month
        AND u.currency='CNY' AND NOT u.is_byok AND u.cost_microunits=NEW.reserved_microunits
        AND u.input_tokens::bigint+u.cache_hit_tokens+u.cache_creation_tokens<=NEW.max_input_tokens
        AND u.output_tokens<=NEW.max_output_tokens
    ) THEN RAISE EXCEPTION 'usage does not match attempt' USING ERRCODE='23514'; END IF;
  ELSIF NEW.attempt_no<>(SELECT count(*)+1 FROM public.writing_attempts WHERE writer_task_id=NEW.writer_task_id) THEN
    RAISE EXCEPTION 'invalid attempt sequence' USING ERRCODE='23514';
  END IF;
  IF task.status<>'running' OR task.lease_expires_at<=clock_timestamp() THEN
    RAISE EXCEPTION 'attempt lease expired' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER check_writing_attempt BEFORE INSERT OR UPDATE ON public.writing_attempts
  FOR EACH ROW EXECUTE FUNCTION public.check_writing_attempt();

-- 同一事务的最后一道检查。即使计量方漏调结算回调或在写月度累计时失权也不能留下孤立流水。
CREATE FUNCTION public.check_proposal_usage() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.writing_attempts a JOIN public.director_writings w USING (writer_task_id,generation)
     WHERE a.usage_id=NEW.id AND w.status='running' AND w.lease_expires_at>clock_timestamp()
  ) THEN RAISE EXCEPTION 'unowned writer usage' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$fn$;
CREATE CONSTRAINT TRIGGER check_proposal_usage AFTER INSERT ON public.llm_usage_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.task_kind='writer_proposal')
  EXECUTE FUNCTION public.check_proposal_usage();

-- 手里持有 Valkey 令牌仍需通过数据库代次与实时租期校验。终态不可再写。
CREATE FUNCTION public.check_writing_transition() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  a public.writing_attempts%ROWTYPE;
  live boolean;
BEGIN
  NEW.updated_at:=clock_timestamp();
  live:=OLD.status='running' AND OLD.lease_expires_at>NEW.updated_at;
  SELECT * INTO a FROM public.writing_attempts WHERE writer_task_id=OLD.writer_task_id ORDER BY attempt_no DESC LIMIT 1;
  IF NEW.status='running' AND NEW.lease_expires_at>NEW.updated_at AND NEW.failure_code IS NULL THEN
    IF live AND NEW.generation=OLD.generation THEN RETURN NEW; END IF;
    IF OLD.status IN ('queued','running') AND NOT live AND NEW.generation=OLD.generation+1
       AND (a.call_id IS NULL OR (a.unexecuted_receipt IS NOT NULL AND a.attempt_no<2
         AND a.resolved_at<=NEW.updated_at-interval '1 second')) THEN RETURN NEW; END IF;
  ELSIF NEW.generation=OLD.generation THEN
    IF OLD.status='outcome_unknown' AND a.unexecuted_receipt IS NOT NULL
       AND ((a.attempt_no=1 AND NEW.status='queued') OR (a.attempt_no=2 AND NEW.status='failed')) THEN RETURN NEW; END IF;
    IF OLD.status='running' THEN
      IF a.call_id IS NOT NULL AND a.resolved_at IS NULL THEN
        IF NEW.status='outcome_unknown' THEN RETURN NEW; END IF;
      ELSIF NEW.status='failed' AND (live OR a.usage_id IS NOT NULL) THEN RETURN NEW;
      ELSIF live AND NEW.status IN ('ready','superseded') THEN
        IF NEW.status='superseded' AND NEW.result_text IS NULL THEN RETURN NEW; END IF;
        IF a.generation=OLD.generation AND a.finish_reason='stop' AND NEW.failure_code IS NULL
           AND EXISTS (SELECT FROM public.llm_usage_events u WHERE u.id=a.usage_id AND u.status='succeeded')
        THEN RETURN NEW; END IF;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'invalid writing transition' USING ERRCODE='23514';
END
$fn$;
CREATE TRIGGER check_writing_transition BEFORE UPDATE ON public.director_writings
  FOR EACH ROW EXECUTE FUNCTION public.check_writing_transition();
