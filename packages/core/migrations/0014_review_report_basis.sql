-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为 Reviewer 报告追加不可改写的 Rule 与作者意图审核基线。

-- 旧 REVIEWING 若没有同章同版本的 durable request，无法据 current Rule 反推曾经的审核输入。
-- 交给操作者显式处理，不能迁移后伪造一份已冻结的事实。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM chapters AS chapter
    WHERE chapter.status = 'REVIEWING' AND chapter.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM event_store AS request
        WHERE request.tenant_id = chapter.tenant_id
          AND request.project_id = chapter.project_id
          AND request.kind = 'review.auto_requested' AND request.kind_version = 1
          AND request.actor_type = 'system' AND request.actor_id IS NULL
          AND request.stream_id = 'chapter:' || chapter.id::text
          -- 详情投影以 stream_revision 选择最新请求；不能让较早的合法事实掩盖后来的损坏事实。
          AND NOT EXISTS (
            SELECT 1 FROM event_store AS later
            WHERE later.tenant_id = request.tenant_id AND later.project_id = request.project_id
              AND later.stream_id = request.stream_id AND later.kind = 'review.auto_requested'
              AND later.stream_revision > request.stream_revision
          )
          AND request.cause_event_id IS NOT NULL
          AND request.entity_ref->>'kind' = 'chapter'
          AND request.entity_ref->>'id' = chapter.id::text
          AND jsonb_typeof(request.payload) = 'object'
          AND request.payload ?& ARRAY['chapter_id','chapter_revision','git_ref','round','source','requested_by_user_id','review_basis']
          AND request.payload - ARRAY['chapter_id','chapter_revision','git_ref','round','source','requested_by_user_id','review_basis'] = '{}'::jsonb
          AND request.payload->>'chapter_id' = chapter.id::text
          AND jsonb_typeof(request.payload->'chapter_revision') = 'number'
          AND request.payload->>'chapter_revision' = chapter.revision::text
          AND jsonb_typeof(request.payload->'git_ref') = 'string'
          AND request.payload->>'git_ref' = chapter.git_ref
          AND request.git_ref = chapter.git_ref
          AND request.payload->>'round' = 'textual'
          AND request.payload->>'source' IN ('writer_generated','author_publish','chapter_revert')
          AND EXISTS (
            SELECT 1 FROM tenant_members AS member
            WHERE member.tenant_id = chapter.tenant_id
              AND member.user_id::text = lower(request.payload->>'requested_by_user_id')
          )
          AND EXISTS (
            SELECT 1 FROM event_store AS origin
            WHERE origin.event_id = request.cause_event_id
              AND origin.tenant_id = request.tenant_id AND origin.project_id = request.project_id
              AND origin.stream_id = request.stream_id AND origin.stream_revision < request.stream_revision
              AND origin.kind_version = 1 AND origin.git_ref = chapter.git_ref
              AND origin.actor_id::text = lower(request.payload->>'requested_by_user_id')
              AND (
                (request.payload->>'source' = 'writer_generated' AND origin.kind = 'chapter.generated' AND origin.actor_type = 'writer')
                OR (request.payload->>'source' = 'author_publish' AND origin.kind IN ('chapter.published','chapter.review_resubmitted') AND origin.actor_type = 'user')
                OR (request.payload->>'source' = 'chapter_revert' AND origin.kind IN ('chapter.reverted','chapter.review_resubmitted') AND origin.actor_type = 'user')
              )
          )
          AND jsonb_typeof(request.payload->'review_basis') = 'object'
          AND (request.payload->'review_basis') ?& ARRAY['v','rule_id','rule_revision','detailed_outline','writing_constraints','hook_design','author_intent_ids']
          AND (request.payload->'review_basis') - ARRAY['v','rule_id','rule_revision','detailed_outline','writing_constraints','hook_design','author_intent_ids'] = '{}'::jsonb
          AND jsonb_typeof(request.payload->'review_basis'->'v') = 'number'
          AND request.payload->'review_basis'->>'v' = '1'
          AND jsonb_typeof(request.payload->'review_basis'->'rule_id') = 'string'
          AND request.payload->'review_basis'->>'rule_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND jsonb_typeof(request.payload->'review_basis'->'rule_revision') = 'number'
          AND CASE WHEN request.payload->'review_basis'->>'rule_revision' ~ '^[1-9][0-9]{0,9}$'
            THEN (request.payload->'review_basis'->>'rule_revision')::numeric <= 2147483647
            ELSE false END
          AND jsonb_typeof(request.payload->'review_basis'->'detailed_outline') = 'string'
          AND char_length(request.payload->'review_basis'->>'detailed_outline') <= 20000
          AND jsonb_typeof(request.payload->'review_basis'->'writing_constraints') = 'object'
          AND jsonb_typeof(request.payload->'review_basis'->'hook_design') = 'object'
          AND CASE WHEN jsonb_typeof(request.payload->'review_basis'->'author_intent_ids') = 'array'
            THEN jsonb_array_length(request.payload->'review_basis'->'author_intent_ids') <= 20
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(request.payload->'review_basis'->'author_intent_ids') AS ids(value)
                WHERE jsonb_typeof(ids.value) <> 'string'
                  OR ids.value #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              )
              AND (
                SELECT count(DISTINCT lower(ids.value #>> '{}'))
                FROM jsonb_array_elements(request.payload->'review_basis'->'author_intent_ids') AS ids(value)
              ) = jsonb_array_length(request.payload->'review_basis'->'author_intent_ids')
              AND CASE WHEN (request.payload->'review_basis'->'hook_design') ? 'author_intents'
                THEN CASE WHEN jsonb_typeof(request.payload->'review_basis'->'hook_design'->'author_intents') = 'array'
                  THEN (
                    SELECT COALESCE(array_agg(lower(intent.value->>'id') ORDER BY intent.ord), ARRAY[]::text[])
                    FROM jsonb_array_elements(request.payload->'review_basis'->'hook_design'->'author_intents') WITH ORDINALITY AS intent(value, ord)
                  ) = (
                    SELECT COALESCE(array_agg(lower(ids.value #>> '{}') ORDER BY ids.ord), ARRAY[]::text[])
                    FROM jsonb_array_elements(request.payload->'review_basis'->'author_intent_ids') WITH ORDINALITY AS ids(value, ord)
                  )
                  ELSE false END
                ELSE jsonb_array_length(request.payload->'review_basis'->'author_intent_ids') = 0 END
            ELSE false END
      )
  ) THEN
    RAISE EXCEPTION 'REVIEWING chapters without a frozen auto-review request require explicit repair';
  END IF;
END;
$$;

CREATE UNIQUE INDEX rules_tenant_project_id_idx ON rules(tenant_id, project_id, id);

ALTER TABLE review_reports
  ADD COLUMN reviewed_rule_id uuid,
  ADD COLUMN reviewed_rule_revision integer,
  ADD COLUMN reviewed_author_intent_ids uuid[];

CREATE FUNCTION review_intent_ids_are_valid(candidate uuid[])
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  unique_count bigint;
BEGIN
  IF candidate IS NULL OR cardinality(candidate) > 20 OR COALESCE(array_ndims(candidate), 1) <> 1 THEN
    RETURN false;
  END IF;
  IF array_position(candidate, NULL) IS NOT NULL THEN
    RETURN false;
  END IF;
  SELECT count(DISTINCT value) INTO unique_count FROM unnest(candidate) AS value;
  RETURN unique_count = cardinality(candidate);
END;
$$;

ALTER TABLE review_reports
  ADD CONSTRAINT review_reports_rule_basis_consistent CHECK (
    (reviewed_rule_id IS NULL AND reviewed_rule_revision IS NULL AND reviewed_author_intent_ids IS NULL)
    OR
    (reviewed_rule_id IS NOT NULL AND reviewed_rule_revision IS NOT NULL
      AND reviewed_rule_revision > 0 AND reviewed_author_intent_ids IS NOT NULL
      AND review_intent_ids_are_valid(reviewed_author_intent_ids))
  ),
  ADD CONSTRAINT review_reports_rule_owner_fk
    FOREIGN KEY (tenant_id, project_id, reviewed_rule_id)
    REFERENCES rules(tenant_id, project_id, id) ON DELETE RESTRICT;

CREATE INDEX review_reports_rule_basis_idx
  ON review_reports(tenant_id, project_id, reviewed_rule_id, reviewed_rule_revision);

CREATE OR REPLACE FUNCTION prevent_review_report_fact_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reviewed_rule_id IS NULL OR NEW.reviewed_rule_revision IS NULL
       OR NEW.reviewed_author_intent_ids IS NULL THEN
      RAISE EXCEPTION 'new review reports require a complete rule basis';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'review_reports facts are immutable';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.chapter_id IS DISTINCT FROM OLD.chapter_id
     OR NEW.reviewed_chapter_revision IS DISTINCT FROM OLD.reviewed_chapter_revision
     OR NEW.reviewed_git_ref IS DISTINCT FROM OLD.reviewed_git_ref
     OR NEW.reviewed_rule_id IS DISTINCT FROM OLD.reviewed_rule_id
     OR NEW.reviewed_rule_revision IS DISTINCT FROM OLD.reviewed_rule_revision
     OR NEW.reviewed_author_intent_ids IS DISTINCT FROM OLD.reviewed_author_intent_ids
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

DROP TRIGGER review_reports_facts_immutable ON review_reports;
CREATE TRIGGER review_reports_facts_immutable
BEFORE INSERT OR UPDATE OR DELETE ON review_reports
FOR EACH ROW EXECUTE FUNCTION prevent_review_report_fact_mutation();
