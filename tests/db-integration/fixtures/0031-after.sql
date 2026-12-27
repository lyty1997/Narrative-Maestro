-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：核对正式版本指针、审后证据和保留的未批准历史。

DO $check$
DECLARE book uuid:=(SELECT id FROM projects WHERE title='海港');
BEGIN
  IF (SELECT count(*) FROM chapter_versions WHERE project_id=book)<>11 OR (SELECT count(*) FROM review_reports WHERE project_id=book)<>9
    OR (SELECT count(*) FROM event_store WHERE project_id=book)<>23 OR (SELECT count(*) FROM chapters WHERE project_id=book AND current_version_id IS NOT NULL)<>8
    OR (SELECT count(*) FROM chapter_decisions WHERE project_id=book)<>3
    OR (SELECT array_agg(c.chapter_number ORDER BY c.chapter_number) FROM chapters c
         JOIN chapter_decisions d ON d.chapter_id=c.id AND d.git_ref=repeat('a',40) AND d.project_id=book AND d.mode='reviewed')
        IS DISTINCT FROM ARRAY[1,2,3]
    OR (SELECT array_agg(c.chapter_number) FROM chapters c JOIN chapter_decisions d ON d.version_id=c.current_version_id WHERE c.project_id=book)
        IS DISTINCT FROM ARRAY[1]
    OR NOT EXISTS (SELECT FROM chapters WHERE project_id=book AND chapter_number=8 AND current_version_id IS NULL AND git_ref=repeat('a',40))
  THEN RAISE EXCEPTION 'legacy/sibling approval mismatch'; END IF;
END
$check$;
