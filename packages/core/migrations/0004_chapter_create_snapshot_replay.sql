-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：修复已记账数据库中的章节创建成功重放快照。

-- 0003 首次进入 dev 时只修复 expires_at 尚未到期的成功快照；但 succeeded 行在仍保留期间会无条件 replay。
-- 本补丁覆盖已经记账、不会重跑修正版 0003 的数据库。对 fresh install 与重复执行均为幂等数据规范化。
UPDATE idempotency_keys AS i
SET
  response_body = jsonb_set(i.response_body, '{volume_id}', to_jsonb(c.volume_id::text), true),
  updated_at = now()
FROM chapters AS c
WHERE i.tenant_id = c.tenant_id
  AND i.resource_id = c.id
  AND i.operation_type = 'chapter.create'
  AND i.status = 'succeeded'
  AND jsonb_typeof(i.response_body) = 'object'
  AND (i.response_body ->> 'volume_id') IS DISTINCT FROM c.volume_id::text;
