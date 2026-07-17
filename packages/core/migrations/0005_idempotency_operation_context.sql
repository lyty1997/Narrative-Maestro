-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为幂等操作增加不可变的跨存储身份上下文。

-- #73：跨存储操作在外部副作用前持久化服务端生成的稳定身份，retryable reclaim 必须复用首次值。
ALTER TABLE idempotency_keys
  ADD COLUMN operation_context jsonb;

ALTER TABLE idempotency_keys
  ADD CONSTRAINT idempotency_keys_operation_context_shape_check
  CHECK (
    operation_context IS NULL
    OR (
      jsonb_typeof(operation_context) = 'object'
      AND octet_length(operation_context::text) <= 4096
    )
  );

-- operation_context 是首次 begin 的执行身份，不是可更新状态。DB 级守卫避免维护脚本或未来 Repository
-- 在 reclaim / markSucceeded / markFailed 时误覆盖，令外部副作用重试换 identity。
CREATE OR REPLACE FUNCTION prevent_idempotency_operation_context_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.operation_context IS DISTINCT FROM OLD.operation_context THEN
    RAISE EXCEPTION 'idempotency_keys.operation_context is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER idempotency_keys_operation_context_immutable
BEFORE UPDATE OF operation_context ON idempotency_keys
FOR EACH ROW EXECUTE FUNCTION prevent_idempotency_operation_context_mutation();
