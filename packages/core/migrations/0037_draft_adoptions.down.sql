-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不丢失现有业务证据时撤销 0037。

DO $down$
BEGIN
  IF to_regclass('public.draft_adoptions') IS NOT NULL THEN
    LOCK TABLE public.director_writings,public.draft_adoptions IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.draft_adoptions)
    THEN RAISE EXCEPTION 'cannot remove draft adoptions'; END IF;
    DROP TABLE public.draft_adoptions;
    ALTER TABLE public.director_writings DROP CONSTRAINT writing_chapter_key;
  END IF;
END
$down$;
