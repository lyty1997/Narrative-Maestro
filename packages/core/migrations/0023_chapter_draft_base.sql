-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：停写后记录 L2 草稿所依据的章节版本和引用，历史草稿不推断来源。

-- D8 仍须在部署端停机并防止旧实例重连。这里拒绝未排空的章节访问和仍连接本库的写入池。
LOCK TABLE public.chapters IN ACCESS EXCLUSIVE MODE NOWAIT;
DO $upgrade$
BEGIN
  IF EXISTS (
    SELECT FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND (usename IN ('app_user', 'system_role')
           OR application_name IN ('nm-app', 'nm-system', 'nm-auto-review', 'nm-auto-review-settlement'))
  ) THEN
    RAISE EXCEPTION 'stop chapter writers before migrating draft bases';
  END IF;
END
$upgrade$;

-- 不更新已有行。0022 已约束正文、会话、时间。历史有稿时二者皆空表示未知，
-- 有版本、无引用则表示确实基于尚无正式版的章节。显式排除 NULL，避免 CHECK 的三值逻辑放行。
ALTER TABLE public.chapters
  ADD COLUMN draft_base_chapter_revision integer,
  ADD COLUMN draft_base_git_ref text,
  ADD CONSTRAINT chapters_draft_base_consistency CHECK (
    (draft_base_chapter_revision IS NULL AND draft_base_git_ref IS NULL)
    OR (draft_content_temp IS NOT NULL AND draft_base_chapter_revision IS NOT NULL
        AND draft_base_chapter_revision > 0
        AND (draft_base_git_ref IS NULL OR draft_base_git_ref ~ '^[0-9a-fA-F]{7,64}$'))
  );
