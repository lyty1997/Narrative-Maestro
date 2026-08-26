-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：创建不可改写、严格 JSON 校验且按租户隔离的 Reviewer 报告历史表。

-- #133：Reviewer 完整 internal report 的持久化地基。
-- 两个顶层有限集用 PG enum 硬拒未知值；issues 内层结构用 immutable CHECK helper 校验。

CREATE TYPE review_conclusion AS ENUM (
  'pass',
  'proceed_with_issues',
  'must_revise',
  'must_rollback'
);

CREATE TYPE review_overall_recommendation AS ENUM (
  'continue',
  'local_revise',
  'rewrite_chapter',
  'rollback_outline'
);

CREATE FUNCTION review_jsonb_uuid_is_valid(candidate jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    jsonb_typeof(candidate) = 'string'
    AND (candidate #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    false
  );
$$;

CREATE FUNCTION review_entity_ref_is_valid(candidate jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    jsonb_typeof(candidate) = 'object'
    AND candidate ?& ARRAY['kind', 'id']
    AND candidate - ARRAY['kind', 'id']::text[] = '{}'::jsonb
    AND jsonb_typeof(candidate->'kind') = 'string'
    AND char_length(candidate->>'kind') > 0
    AND review_jsonb_uuid_is_valid(candidate->'id'),
    false
  );
$$;

CREATE FUNCTION review_evidence_refs_are_valid(candidate jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  evidence_ref jsonb;
  evidence_kind text;
  evidence_id_key text;
  paragraph_range jsonb;
BEGIN
  IF candidate IS NULL OR jsonb_typeof(candidate) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  IF jsonb_array_length(candidate) = 0 THEN
    RETURN false;
  END IF;

  FOR evidence_ref IN SELECT value FROM jsonb_array_elements(candidate)
  LOOP
    IF jsonb_typeof(evidence_ref) IS DISTINCT FROM 'object'
       OR jsonb_typeof(evidence_ref->'kind') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    evidence_kind := evidence_ref->>'kind';
    IF evidence_kind = 'chapter_paragraph' THEN
      IF NOT (evidence_ref ?& ARRAY['kind', 'chapter_id', 'paragraph_range'])
         OR evidence_ref - ARRAY['kind', 'chapter_id', 'paragraph_range']::text[] <> '{}'::jsonb
         OR NOT review_jsonb_uuid_is_valid(evidence_ref->'chapter_id') THEN
        RETURN false;
      END IF;
      paragraph_range := evidence_ref->'paragraph_range';
      IF jsonb_typeof(paragraph_range) IS DISTINCT FROM 'array' THEN
        RETURN false;
      END IF;
      IF jsonb_array_length(paragraph_range) <> 2
         OR jsonb_typeof(paragraph_range->0) IS DISTINCT FROM 'number'
         OR jsonb_typeof(paragraph_range->1) IS DISTINCT FROM 'number'
         OR (paragraph_range->>0) !~ '^[1-9][0-9]*$'
         OR (paragraph_range->>1) !~ '^[1-9][0-9]*$'
         OR (paragraph_range->>0)::numeric > 2147483647
         OR (paragraph_range->>1)::numeric > 2147483647
         OR (paragraph_range->>0)::numeric > (paragraph_range->>1)::numeric THEN
        RETURN false;
      END IF;
      CONTINUE;
    END IF;

    evidence_id_key := CASE evidence_kind
      WHEN 'plot_event' THEN 'plot_event_id'
      WHEN 'plotline' THEN 'plotline_id'
      WHEN 'character' THEN 'character_id'
      WHEN 'outline_node' THEN 'outline_node_id'
      WHEN 'world_rule' THEN 'world_rule_id'
      WHEN 'foreshadowing' THEN 'foreshadowing_id'
      WHEN 'pending_patch' THEN 'pending_patch_id'
      ELSE NULL
    END;
    IF evidence_id_key IS NULL
       OR NOT (evidence_ref ?& ARRAY['kind', evidence_id_key])
       OR evidence_ref - ARRAY['kind', evidence_id_key]::text[] <> '{}'::jsonb
       OR NOT review_jsonb_uuid_is_valid(evidence_ref->evidence_id_key) THEN
      RETURN false;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

CREATE FUNCTION review_issues_are_valid(candidate jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  issue jsonb;
  dimension_value text;
  expected_layer text;
  required_keys text[] := ARRAY[
    'issue_id',
    'dimension',
    'severity',
    'layer',
    'round',
    'summary',
    'evidence_refs',
    'reasoning_summary',
    'suggestion',
    'blocks_next_chapter'
  ];
  allowed_keys text[] := ARRAY[
    'issue_id',
    'dimension',
    'severity',
    'layer',
    'round',
    'summary',
    'evidence_refs',
    'metrics',
    'baseline_ref',
    'reasoning_summary',
    'suggestion',
    'blocks_next_chapter'
  ];
BEGIN
  IF candidate IS NULL OR jsonb_typeof(candidate) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;

  FOR issue IN SELECT value FROM jsonb_array_elements(candidate)
  LOOP
    IF jsonb_typeof(issue) IS DISTINCT FROM 'object'
       OR NOT (issue ?& required_keys)
       OR issue - allowed_keys <> '{}'::jsonb
       OR NOT review_jsonb_uuid_is_valid(issue->'issue_id')
       OR jsonb_typeof(issue->'dimension') IS DISTINCT FROM 'string'
       OR jsonb_typeof(issue->'severity') IS DISTINCT FROM 'string'
       OR jsonb_typeof(issue->'layer') IS DISTINCT FROM 'string'
       OR jsonb_typeof(issue->'round') IS DISTINCT FROM 'string'
       OR jsonb_typeof(issue->'summary') IS DISTINCT FROM 'string'
       OR char_length(issue->>'summary') NOT BETWEEN 1 AND 1000
       OR jsonb_typeof(issue->'reasoning_summary') IS DISTINCT FROM 'string'
       OR char_length(issue->>'reasoning_summary') = 0
       OR jsonb_typeof(issue->'suggestion') IS DISTINCT FROM 'string'
       OR char_length(issue->>'suggestion') = 0
       OR jsonb_typeof(issue->'blocks_next_chapter') IS DISTINCT FROM 'boolean'
       OR NOT review_evidence_refs_are_valid(issue->'evidence_refs') THEN
      RETURN false;
    END IF;

    dimension_value := issue->>'dimension';
    expected_layer := CASE
      WHEN dimension_value IN ('style', 'character_behavior', 'consistency_textual') THEN 'textual'
      WHEN dimension_value IN (
        'structure',
        'consistency_structural',
        'pacing',
        'foreshadowing',
        'world_rules',
        'plotline_progress'
      ) THEN 'structural'
      ELSE NULL
    END;
    IF expected_layer IS NULL
       OR issue->>'layer' <> expected_layer
       OR issue->>'round' <> expected_layer
       OR issue->>'severity' NOT IN ('normal', 'important', 'blocking') THEN
      RETURN false;
    END IF;

    IF issue ? 'metrics' THEN
      IF jsonb_typeof(issue->'metrics') IS DISTINCT FROM 'object'
         OR EXISTS (
           SELECT 1
           FROM jsonb_each(issue->'metrics') AS metric
           WHERE char_length(metric.key) = 0
              OR jsonb_typeof(metric.value) IS DISTINCT FROM 'number'
         ) THEN
        RETURN false;
      END IF;
    END IF;

    IF issue ? 'baseline_ref' AND NOT review_entity_ref_is_valid(issue->'baseline_ref') THEN
      RETURN false;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

CREATE FUNCTION review_jsonb_array_of_objects_is_valid(candidate jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN jsonb_typeof(candidate) = 'array' THEN NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(candidate) AS item
      WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
    )
    ELSE false
  END;
$$;

-- 复合 chapter 外键的父键：报告不能把本租户的 project A 与 project B 的 chapter 拼成伪归属。
CREATE UNIQUE INDEX chapters_tenant_project_id_idx ON chapters(tenant_id, project_id, id);

CREATE TABLE review_reports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  reviewed_chapter_revision integer NOT NULL CHECK (reviewed_chapter_revision > 0),
  reviewed_git_ref text NOT NULL CHECK (char_length(reviewed_git_ref) BETWEEN 7 AND 64),
  conclusion review_conclusion NOT NULL,
  overall_recommendation review_overall_recommendation NOT NULL,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  cross_chapter_signals jsonb NOT NULL DEFAULT '[]'::jsonb,
  deleted_at timestamptz,
  -- JS Date / cursor 只有毫秒精度；新表直接存 timestamptz(3)，使索引顺序与 keyset 比较无损对齐。
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT review_reports_project_owner_fk
    FOREIGN KEY (tenant_id, project_id)
    REFERENCES projects(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT review_reports_chapter_owner_fk
    FOREIGN KEY (tenant_id, project_id, chapter_id)
    REFERENCES chapters(tenant_id, project_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT review_reports_issues_schema_check CHECK (review_issues_are_valid(issues)),
  CONSTRAINT review_reports_cross_chapter_signals_schema_check
    CHECK (review_jsonb_array_of_objects_is_valid(cross_chapter_signals))
);

CREATE INDEX review_reports_tenant_project_chapter_created_idx
  ON review_reports(tenant_id, project_id, chapter_id, created_at DESC, id DESC);

-- 报告内容是审计事实：允许软删除标记，禁止 system_role 或未来误增的 UPDATE 路径改写其余字段。
CREATE FUNCTION prevent_review_report_fact_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.chapter_id IS DISTINCT FROM OLD.chapter_id
     OR NEW.reviewed_chapter_revision IS DISTINCT FROM OLD.reviewed_chapter_revision
     OR NEW.reviewed_git_ref IS DISTINCT FROM OLD.reviewed_git_ref
     OR NEW.conclusion IS DISTINCT FROM OLD.conclusion
     OR NEW.overall_recommendation IS DISTINCT FROM OLD.overall_recommendation
     OR NEW.issues IS DISTINCT FROM OLD.issues
     OR NEW.cross_chapter_signals IS DISTINCT FROM OLD.cross_chapter_signals
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'review_reports facts are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER review_reports_facts_immutable
BEFORE UPDATE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();

ALTER TABLE review_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY review_reports_current ON review_reports
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT ON review_reports TO app_user;
GRANT UPDATE (deleted_at) ON review_reports TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON review_reports TO system_role;
