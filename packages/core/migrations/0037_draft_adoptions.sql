-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：按作者、章稿与所选建议保留独立且不可改的采纳记录。

ALTER TABLE public.director_writings ADD CONSTRAINT writing_chapter_key
  UNIQUE (tenant_id,user_id,project_id,chapter_id,id);

-- 原文只在已登记的写作结果与操作前留稿中取，不复制进采纳回执。
CREATE TABLE public.draft_adoptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  chapter_id uuid NOT NULL,
  writing_id uuid NOT NULL UNIQUE,
  before_version_id uuid NOT NULL UNIQUE REFERENCES public.material_points(id),
  chapter_revision integer NOT NULL CHECK (chapter_revision>0),
  draft_revision integer NOT NULL CHECK (draft_revision>0),
  result_revision integer NOT NULL CHECK (result_revision=draft_revision+1),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenants(id,owner_user_id),
  FOREIGN KEY (tenant_id,project_id,chapter_id) REFERENCES public.chapters(tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,user_id,project_id,chapter_id,writing_id)
    REFERENCES public.director_writings(tenant_id,user_id,project_id,chapter_id,id),
  UNIQUE (tenant_id,user_id,project_id,chapter_id,result_revision)
);

ALTER TABLE public.draft_adoptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.draft_adoptions FORCE ROW LEVEL SECURITY;
CREATE POLICY adoption_owner ON public.draft_adoptions
  USING (tenant_id=current_setting('app.tenant_id',true)::uuid AND user_id=current_setting('app.user_id',true)::uuid);
CREATE POLICY adoption_original ON public.draft_adoptions AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (
    SELECT FROM public.material_points p JOIN public.material_snapshots s ON s.id=p.snapshot_id
      WHERE p.id=draft_adoptions.before_version_id AND p.operation='before_replace'
        AND s.project_id=draft_adoptions.project_id AND s.chapter_id=draft_adoptions.chapter_id
        AND s.revision=draft_adoptions.draft_revision AND s.chapter_revision=draft_adoptions.chapter_revision
  ));
CREATE POLICY adoption_candidate ON public.draft_adoptions AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (
    SELECT FROM public.director_writings w WHERE w.id=draft_adoptions.writing_id AND w.status='ready'
  ));
REVOKE ALL ON public.draft_adoptions FROM app_user,system_role;
GRANT SELECT,INSERT ON public.draft_adoptions TO app_user;
