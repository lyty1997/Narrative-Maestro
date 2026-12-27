-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按稳定材料保留准确原文与独立用途，使用同一作者身份查询关联历史。

-- 码点采用 PostgreSQL UTF-8 的字符长度。空串和从未保存分开。历史来源缺证时保持 NULL。
CREATE FUNCTION public.valid_material_ranges(body text, spans jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  part jsonb;
  cursor_at int := 0;
BEGIN
  IF jsonb_typeof(spans) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  FOR part IN SELECT value FROM jsonb_array_elements(spans) LOOP
    IF (jsonb_typeof(part)='object' AND part->'start'=to_jsonb(cursor_at)
        AND jsonb_typeof(part->'end')='number' AND (part->>'end') ~ '^[1-9][0-9]{0,8}$'
        AND part->>'source' IN ('author','unknown','writer','external_cli')) IS NOT TRUE THEN RETURN false; END IF;
    IF part->>'source' IN ('writer','external_cli') THEN
      IF (jsonb_typeof(part->'sourceId')='string'
          AND (part->>'sourceId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND jsonb_typeof(part->'sourceStart')='number' AND (part->>'sourceStart') ~ '^[0-9]{1,9}$'
          AND part-ARRAY['start','end','source','sourceId','sourceStart']='{}'::jsonb) IS NOT TRUE
        THEN RETURN false; END IF;
    ELSIF part-ARRAY['start','end','source']<>'{}'::jsonb THEN RETURN false; END IF;
    IF (part->>'end')::int<=cursor_at THEN RETURN false; END IF;
    cursor_at := (part->>'end')::int;
  END LOOP;
  RETURN cursor_at=coalesce(char_length(body),0);
END
$fn$;

ALTER TABLE public.chapters ADD COLUMN draft_sources jsonb,
  ADD CONSTRAINT draft_sources_consistent CHECK(draft_sources IS NULL OR
    (draft_content_temp IS NOT NULL AND public.valid_material_ranges(draft_content_temp,draft_sources)));

CREATE TABLE public.material_snapshots (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('manuscript','outline','chapter_plan')),
  material_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  chapter_revision integer CHECK (chapter_revision>0),
  catalog_revision integer NOT NULL CHECK (catalog_revision>0),
  original jsonb NOT NULL,
  source_ranges jsonb NOT NULL,
  chapter_id uuid GENERATED ALWAYS AS (CASE WHEN kind='manuscript' THEN material_id END) STORED,
  outline_id uuid GENERATED ALWAYS AS (CASE WHEN kind='outline' THEN material_id END) STORED,
  rule_id uuid GENERATED ALWAYS AS (CASE WHEN kind='chapter_plan' THEN material_id END) STORED,
  version_id uuid GENERATED ALWAYS AS ((original->>'versionId')::uuid) STORED,
  git_ref text GENERATED ALWAYS AS (original->>'gitRef') STORED,
  CHECK ((kind='manuscript')=(chapter_revision IS NOT NULL)),
  CHECK (version_id IS NULL OR (kind='manuscript' AND git_ref IS NOT NULL)),
  CHECK ((jsonb_typeof(original)='object' AND original->>'kind'=kind
     AND original->>'id'=material_id::text AND original->>'projectId'=project_id::text
     AND original->'revision'=to_jsonb(revision) AND
     CASE kind WHEN 'manuscript' THEN original->'chapterRevision'=to_jsonb(chapter_revision)
       AND jsonb_typeof(original->'content') IN ('null','string')
     WHEN 'chapter_plan' THEN jsonb_typeof(original->'detailedOutline')='string'
     WHEN 'outline' THEN jsonb_typeof(original->'body')='string' END) IS TRUE),
  CHECK (public.valid_material_ranges(CASE kind WHEN 'manuscript' THEN original->>'content'
      WHEN 'outline' THEN original->>'body' ELSE original->>'detailedOutline' END,source_ranges)),
  FOREIGN KEY(tenant_id,user_id) REFERENCES public.tenants(id,owner_user_id),
  FOREIGN KEY(tenant_id,user_id) REFERENCES public.tenant_members(tenant_id,user_id),
  FOREIGN KEY(tenant_id,project_id,chapter_id) REFERENCES public.chapters(tenant_id,project_id,id),
  FOREIGN KEY(tenant_id,project_id,outline_id) REFERENCES public.outlines(tenant_id,project_id,id),
  FOREIGN KEY(tenant_id,project_id,rule_id) REFERENCES public.rules(tenant_id,project_id,id),
  FOREIGN KEY(tenant_id,project_id,chapter_id,version_id,git_ref)
    REFERENCES public.chapter_versions(tenant_id,project_id,chapter_id,id,git_ref),
  UNIQUE NULLS NOT DISTINCT (tenant_id,user_id,project_id,kind,material_id,revision,chapter_revision),
  UNIQUE (tenant_id,user_id,project_id,id)
);
CREATE TABLE public.material_points (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  operation text NOT NULL CHECK(operation IN ('manual','before_replace','before_discard')),
  name text CHECK (name IS NULL OR (operation='manual' AND char_length(btrim(name))>0)),
  trace_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK(operation<>'manual' OR trace_id IS NOT NULL),
  FOREIGN KEY(tenant_id,user_id,project_id,snapshot_id)
    REFERENCES public.material_snapshots(tenant_id,user_id,project_id,id)
);
CREATE INDEX material_points_snapshot_idx ON public.material_points(tenant_id,user_id,project_id,snapshot_id,created_at DESC,id DESC);

ALTER TABLE public.material_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY material_snapshots_owner ON public.material_snapshots
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
ALTER TABLE public.material_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_points FORCE ROW LEVEL SECURITY;
CREATE POLICY material_points_owner ON public.material_points
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);

-- 只展示留稿摘要。关联原件仍由 0030 保管，普通留稿不产生关联。
CREATE VIEW public.material_history WITH (security_invoker=true) AS
  SELECT p.id,p.tenant_id,p.user_id,p.project_id,s.kind,s.material_id,p.snapshot_id,
         s.revision,s.chapter_id,s.chapter_revision,s.catalog_revision,p.operation,p.name,p.created_at
    FROM public.material_points p JOIN public.material_snapshots s
      ON (s.tenant_id,s.user_id,s.project_id,s.id)=(p.tenant_id,p.user_id,p.project_id,p.snapshot_id)
  UNION ALL
  SELECT id,tenant_id,user_id,project_id,'chapter_plan',rule_id,NULL,
         revision,chapter_id,chapter_revision,catalog_revision,operation,NULL,created_at
    FROM public.material_versions;
REVOKE ALL ON public.material_snapshots,public.material_points,public.material_history FROM app_user,system_role;
GRANT SELECT,INSERT ON public.material_snapshots,public.material_points TO app_user;
GRANT SELECT ON public.material_history TO app_user;
