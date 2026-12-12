-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在不存在历史审核缺失标记时允许安全回退。

DO $$
BEGIN
  IF to_regclass('public.legacy_review_unresolved') IS NOT NULL THEN
    LOCK TABLE public.legacy_review_unresolved IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM public.legacy_review_unresolved) THEN
      RAISE EXCEPTION 'cannot remove preserved legacy review markers';
    END IF;
  END IF;
END;
$$;

DROP TABLE IF EXISTS public.legacy_review_unresolved;
