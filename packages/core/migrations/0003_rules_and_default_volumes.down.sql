-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚规则、默认卷及其章节关联数据结构。

ALTER TABLE IF EXISTS chapters DROP CONSTRAINT IF EXISTS chapters_volume_owner_fk;
DROP INDEX IF EXISTS chapters_tenant_project_volume_chapter_idx;
ALTER TABLE IF EXISTS chapters ALTER COLUMN volume_id DROP NOT NULL;

-- 回到 0001 契约：不存在 volumes 表，因此章节列与成功 replay 快照都恢复为可空表示。
DO $$
BEGIN
  IF to_regclass('public.chapters') IS NOT NULL THEN
    EXECUTE 'UPDATE chapters SET volume_id = NULL';
  END IF;
  IF to_regclass('public.idempotency_keys') IS NOT NULL THEN
    EXECUTE $sql$
      UPDATE idempotency_keys
      SET
        response_body = jsonb_set(response_body, '{volume_id}', 'null'::jsonb, true),
        updated_at = now()
      WHERE operation_type = 'chapter.create'
        AND status = 'succeeded'
        AND jsonb_typeof(response_body) = 'object'
        AND response_body ? 'volume_id'
    $sql$;
    -- Rule 行将随表删除；对应 replay 快照不能继续声称资源存在。
    EXECUTE 'DELETE FROM idempotency_keys WHERE operation_type = ''rule.create''';
  END IF;
END
$$;

DROP TABLE IF EXISTS rules;
DROP TABLE IF EXISTS volumes;
DROP INDEX IF EXISTS projects_tenant_id_id_idx;
