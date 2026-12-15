-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在没有持久草稿来源时撤下两列，保留历史草稿。

DO $rollback$
BEGIN
  IF to_regclass('public.chapters') IS NULL THEN
    RETURN;
  END IF;
  -- 必须先等并发写提交，再检查全表，持锁至账本一同回滚。权限不足不能把不可见的行当作无稿。
  LOCK TABLE public.chapters IN ACCESS EXCLUSIVE MODE;
  SET LOCAL row_security = off;
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.chapters'::regclass
             AND attname IN ('draft_base_chapter_revision', 'draft_base_git_ref') AND NOT attisdropped) THEN
    IF EXISTS (SELECT FROM public.chapters
               WHERE draft_base_chapter_revision IS NOT NULL OR draft_base_git_ref IS NOT NULL) THEN
      RAISE EXCEPTION 'cannot remove persisted chapter draft bases';
    END IF;
    ALTER TABLE IF EXISTS public.chapters
      DROP CONSTRAINT IF EXISTS chapters_draft_base_consistency,
      DROP COLUMN IF EXISTS draft_base_git_ref,
      DROP COLUMN IF EXISTS draft_base_chapter_revision;
  END IF;
END
$rollback$;
