-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除幂等操作上下文列及其不可变守卫。

DO $migration_0005_trigger$
BEGIN
  IF to_regclass('public.idempotency_keys') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS idempotency_keys_operation_context_immutable ON idempotency_keys;
  END IF;
END
$migration_0005_trigger$;
DROP FUNCTION IF EXISTS prevent_idempotency_operation_context_mutation();
ALTER TABLE IF EXISTS idempotency_keys DROP COLUMN IF EXISTS operation_context;
