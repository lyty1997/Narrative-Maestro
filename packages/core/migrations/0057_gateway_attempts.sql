-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：在外呼前保存 Flash 物理尝试，终态只接受未受理证明或匹配原价的不可变流水。

CREATE TABLE public.llm_gateway_attempts (
  call_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  user_id uuid NOT NULL REFERENCES public.users(id),
  project_id uuid REFERENCES public.projects(id),
  chapter_id uuid REFERENCES public.chapters(id),
  request_id uuid NOT NULL,
  attempt_no smallint NOT NULL CHECK (attempt_no IN (1,2)),
  task_id uuid NOT NULL,
  task_kind text NOT NULL CHECK (length(task_kind) BETWEEN 1 AND 100),
  trace_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider='deepseek'),
  model_requested text NOT NULL CHECK (model_requested IN ('deepseek-flash','deepseek-v4-flash')),
  model_planned text NOT NULL CHECK (model_planned='deepseek-flash'),
  requested_at timestamptz(3) NOT NULL,
  period_month date NOT NULL CHECK (extract(day from period_month)=1),
  tariff_version text NOT NULL CHECK (tariff_version ~ '^[a-zA-Z0-9._-]{1,64}$'),
  band text NOT NULL CHECK (band IN ('standard','peak')),
  currency text NOT NULL CHECK (currency='CNY'),
  input_rate numeric NOT NULL CHECK (input_rate>0 AND input_rate<'Infinity'),
  hit_rate numeric NOT NULL CHECK (hit_rate>0 AND hit_rate<'Infinity'),
  output_rate numeric NOT NULL CHECK (output_rate>0 AND output_rate<'Infinity'),
  multiplier numeric NOT NULL CHECK (multiplier>0 AND multiplier<'Infinity'),
  rejection text CHECK (rejection='429_not_accepted'),
  usage_id uuid UNIQUE REFERENCES public.llm_usage_events(id),
  CHECK (chapter_id IS NULL OR project_id IS NOT NULL),
  CHECK (num_nonnulls(rejection,usage_id)<=1),
  UNIQUE(tenant_id,user_id,request_id,attempt_no)
);
ALTER TABLE public.llm_gateway_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.llm_gateway_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY gateway_owner ON public.llm_gateway_attempts
 USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid
   AND EXISTS (SELECT FROM public.tenant_members m WHERE m.tenant_id=llm_gateway_attempts.tenant_id
     AND m.user_id=llm_gateway_attempts.user_id));
REVOKE ALL ON public.llm_gateway_attempts FROM app_user,system_role;
GRANT SELECT, INSERT(call_id,tenant_id,user_id,project_id,chapter_id,request_id,attempt_no,task_id,task_kind,
 trace_id,provider,model_requested,model_planned,requested_at,period_month,tariff_version,band,currency,
 input_rate,hit_rate,output_rate,multiplier), UPDATE(rejection,usage_id) ON public.llm_gateway_attempts TO app_user;

CREATE FUNCTION public.validate_gateway_attempt() RETURNS trigger LANGUAGE plpgsql
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.usage_id IS NOT NULL OR NEW.rejection IS NOT NULL
        OR (NEW.project_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.projects p
          WHERE p.id=NEW.project_id AND p.tenant_id=NEW.tenant_id AND p.deleted_at IS NULL))
        OR (NEW.chapter_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.chapters c
          WHERE c.id=NEW.chapter_id AND c.project_id=NEW.project_id AND c.tenant_id=NEW.tenant_id))
        OR (NEW.attempt_no=2 AND NOT EXISTS (SELECT FROM public.llm_gateway_attempts a
          WHERE a.request_id=NEW.request_id AND a.tenant_id=NEW.tenant_id AND a.user_id=NEW.user_id
            AND a.attempt_no=1 AND a.rejection='429_not_accepted' AND a.task_id=NEW.task_id
            AND a.trace_id=NEW.trace_id AND a.task_kind=NEW.task_kind AND a.model_requested=NEW.model_requested
            AND a.project_id IS NOT DISTINCT FROM NEW.project_id AND a.chapter_id IS NOT DISTINCT FROM NEW.chapter_id))
    THEN RAISE EXCEPTION 'invalid gateway reservation' USING ERRCODE='23514'; END IF;
  ELSE
    IF OLD.usage_id IS NOT NULL OR OLD.rejection IS NOT NULL OR num_nonnulls(NEW.usage_id,NEW.rejection)<>1
       OR (to_jsonb(OLD)-'rejection'-'usage_id') IS DISTINCT FROM (to_jsonb(NEW)-'rejection'-'usage_id')
    THEN RAISE EXCEPTION 'gateway outcome already recorded or changed' USING ERRCODE='23514'; END IF;
    IF NEW.usage_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.llm_usage_events u WHERE u.id=NEW.usage_id AND u.call_id=NEW.call_id::text
        AND u.tenant_id=NEW.tenant_id AND u.user_id=NEW.user_id AND u.task_id=NEW.task_id::text
        AND u.trace_id=NEW.trace_id::text AND u.task_kind=NEW.task_kind AND u.provider=NEW.provider
        AND u.project_id IS NOT DISTINCT FROM NEW.project_id AND u.chapter_id IS NOT DISTINCT FROM NEW.chapter_id
        AND u.period_month=NEW.period_month AND u.currency::text=NEW.currency AND NOT u.is_byok
        AND u.model_requested=NEW.model_requested AND u.model_used IN ('deepseek-flash','deepseek-v4-flash')
        AND u.cache_creation_tokens=0 AND u.cost_microunits=round(NEW.multiplier*
          (u.input_tokens*NEW.input_rate+u.cache_hit_tokens*NEW.hit_rate+u.output_tokens*NEW.output_rate))
    ) THEN RAISE EXCEPTION 'gateway receipt or price mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_gateway_attempt BEFORE INSERT OR UPDATE ON public.llm_gateway_attempts
 FOR EACH ROW EXECUTE FUNCTION public.validate_gateway_attempt();
