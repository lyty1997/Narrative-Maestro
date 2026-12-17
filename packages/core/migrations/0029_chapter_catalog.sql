-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：锁定原章与历史文件，独立保存可变的目录位置、编号策略和版本。

ALTER TABLE public.projects
  ADD COLUMN catalog_revision integer NOT NULL DEFAULT 1 CHECK (catalog_revision > 0),
  ADD COLUMN story_order_revision integer NOT NULL DEFAULT 1 CHECK (story_order_revision > 0),
  ADD COLUMN chapter_numbering text NOT NULL DEFAULT 'continuous'
    CHECK (chapter_numbering IN ('continuous','per_volume'));

-- 版本原有的三个单列外键不能证明仓库与原章属于同一本书。发现旧错配时整次迁移回滚。
ALTER TABLE public.chapter_versions ADD CONSTRAINT chapter_versions_chapter_owner_fk
  FOREIGN KEY (tenant_id,project_id,chapter_id) REFERENCES public.chapters(tenant_id,project_id,id);

-- 旧代码给所有卷都写 v01，不能从迁移时的卷号推断旧文件。补零只补不足三位，绝不截断长章号。
ALTER TABLE public.chapters
  ADD COLUMN file_path text GENERATED ALWAYS AS (
    'chapters/v01/ch' || repeat('0', greatest(0, 3-length(chapter_number::text))) || chapter_number::text || '.md'
  ) STORED NOT NULL,
  ADD COLUMN catalog_position integer,
  ADD COLUMN imported_number text,
  ADD COLUMN in_main_order boolean NOT NULL DEFAULT true,
  ADD COLUMN in_story boolean NOT NULL DEFAULT true;
UPDATE public.chapters SET catalog_position = chapter_number;
ALTER TABLE public.chapters ALTER COLUMN catalog_position SET NOT NULL;
-- 含已删除章节的全量唯一约束 chapters_tenant_project_number_idx 同时保证派生路径唯一。
CREATE INDEX chapters_catalog_order_idx
  ON public.chapters(tenant_id,project_id,volume_id,catalog_position,id) WHERE deleted_at IS NULL;

CREATE FUNCTION public.protect_chapter_locator() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.catalog_position := coalesce(NEW.catalog_position, NEW.chapter_number);
  ELSIF TG_OP='DELETE' OR
    (NEW.tenant_id, NEW.project_id, NEW.id, NEW.chapter_number) IS DISTINCT FROM
    (OLD.tenant_id, OLD.project_id, OLD.id, OLD.chapter_number) THEN
    RAISE EXCEPTION 'cannot reassign chapter locator' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER chapter_locator_guard BEFORE INSERT OR DELETE OR UPDATE OF tenant_id,project_id,id,chapter_number
  ON public.chapters FOR EACH ROW EXECUTE FUNCTION public.protect_chapter_locator();

-- 旧建章入口和固定目录变更都必须使旧目录失效。编辑正文不会触发，纯显示设置不会推进剧情。
CREATE FUNCTION public.advance_chapter_catalog() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF TG_TABLE_NAME='projects' THEN
    IF NEW.chapter_numbering IS DISTINCT FROM OLD.chapter_numbering THEN
      NEW.catalog_revision := OLD.catalog_revision + 1;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='volumes' THEN
    IF (NEW.volume_number,NEW.deleted_at) IS NOT DISTINCT FROM (OLD.volume_number,OLD.deleted_at)
      OR NOT EXISTS (SELECT FROM public.chapters WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id
        AND volume_id=NEW.id AND deleted_at IS NULL)
    THEN RETURN NULL; END IF;
  ELSIF TG_OP='UPDATE' THEN
    IF (NEW.volume_id, NEW.catalog_position, NEW.deleted_at, NEW.in_main_order, NEW.in_story)
      IS NOT DISTINCT FROM (OLD.volume_id, OLD.catalog_position, OLD.deleted_at, OLD.in_main_order, OLD.in_story)
    THEN RETURN NULL; END IF;
  END IF;
  UPDATE public.projects SET catalog_revision=catalog_revision+1,story_order_revision=story_order_revision+1
    WHERE tenant_id=NEW.tenant_id AND id=NEW.project_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing chapter catalog owner' USING ERRCODE='23503'; END IF;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER chapter_catalog_changed AFTER INSERT OR UPDATE OF volume_id,catalog_position,deleted_at,in_main_order,in_story
  ON public.chapters FOR EACH ROW EXECUTE FUNCTION public.advance_chapter_catalog();
CREATE TRIGGER chapter_volume_order_changed AFTER UPDATE OF volume_number,deleted_at
  ON public.volumes FOR EACH ROW EXECUTE FUNCTION public.advance_chapter_catalog();
CREATE TRIGGER chapter_numbering_changed BEFORE UPDATE OF chapter_numbering
  ON public.projects FOR EACH ROW EXECUTE FUNCTION public.advance_chapter_catalog();
