-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：只允许在旧目录可无损复现时回退原章定位迁移。

DO $down$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='projects' AND column_name='catalog_revision') THEN
    LOCK TABLE public.projects,public.chapters IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.projects WHERE catalog_revision<>1 OR story_order_revision<>1 OR chapter_numbering<>'continuous')
      OR EXISTS (SELECT FROM public.chapters WHERE catalog_position<>chapter_number OR imported_number IS NOT NULL OR NOT in_main_order OR NOT in_story)
    THEN RAISE EXCEPTION 'cannot remove changed chapter catalog'; END IF;
    ALTER TABLE public.chapter_versions DROP CONSTRAINT chapter_versions_chapter_owner_fk;
    DROP TRIGGER chapter_volume_order_changed ON public.volumes;
    DROP TRIGGER chapter_numbering_changed ON public.projects;
    DROP TRIGGER chapter_catalog_changed ON public.chapters;
    DROP TRIGGER chapter_locator_guard ON public.chapters;
    DROP FUNCTION public.advance_chapter_catalog();
    DROP FUNCTION public.protect_chapter_locator();
    ALTER TABLE public.chapters DROP COLUMN file_path, DROP COLUMN catalog_position, DROP COLUMN imported_number,
      DROP COLUMN in_main_order, DROP COLUMN in_story;
    ALTER TABLE public.projects DROP COLUMN catalog_revision, DROP COLUMN story_order_revision, DROP COLUMN chapter_numbering;
  END IF;
END
$down$;
