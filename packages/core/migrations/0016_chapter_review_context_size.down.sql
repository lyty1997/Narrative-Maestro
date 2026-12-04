-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：在既有完整审核快照均可容纳时恢复原幂等上下文约束。

-- 有超限快照时整条 ALTER 失败，保留现行约束和恢复证据，禁止截断或清空快照。
ALTER TABLE IF EXISTS idempotency_keys
  DROP CONSTRAINT IF EXISTS idempotency_keys_operation_context_shape_check,
  ADD CONSTRAINT idempotency_keys_operation_context_shape_check CHECK (
    operation_context IS NULL OR (
      jsonb_typeof(operation_context) = 'object' AND octet_length(operation_context::text) <= 4096
    )
  );
