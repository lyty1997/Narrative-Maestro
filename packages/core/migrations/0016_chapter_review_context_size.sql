-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为发布和回退的首次审核基线预留有界空间，保留其他恢复身份的字节上限。

-- jsonb::text 会展开科学计数法。最短的 3 位指数如 5e-324 用 6 字节表示，展开至 326 字节。
-- 两个 JSON 对象按 56 倍的保守展开界计，再加细纲最坏 20,000 × 6 字节、20 个意图 ID 和身份字段，仍小于 3 MiB。
ALTER TABLE idempotency_keys
  DROP CONSTRAINT idempotency_keys_operation_context_shape_check,
  ADD CONSTRAINT idempotency_keys_operation_context_shape_check CHECK (
    operation_context IS NULL OR (
      jsonb_typeof(operation_context) = 'object' AND
      CASE WHEN operation_type IN ('chapter.publish', 'chapter.revert')
                AND jsonb_typeof(operation_context->'review_basis') = 'object'
        THEN octet_length(operation_context::text) <= 3 * 1024 * 1024
         AND octet_length((operation_context - 'review_basis')::text) <= 4096
        ELSE octet_length(operation_context::text) <= 4096
      END
    )
  );
