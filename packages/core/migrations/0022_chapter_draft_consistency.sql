-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：归一旧发布残留并约束章节 L2 草稿正文、会话与更新时间同时存在。

-- 迁移器用同一事务执行清理、校验和账本写入。提前取得 DDL 所需锁，避免清理后并发写入或锁升级。
LOCK TABLE chapters IN ACCESS EXCLUSIVE MODE;
UPDATE chapters
SET draft_session_id = NULL, draft_updated_at = NULL
WHERE draft_content_temp IS NULL
  AND (draft_session_id IS NOT NULL OR draft_updated_at IS NOT NULL);

-- 空串也是草稿。正文存在却缺少来源时由具名 CHECK 拒绝升级并回滚，不能猜测会话或时间。
ALTER TABLE chapters ADD CONSTRAINT chapters_draft_consistency
  CHECK (num_nonnulls(draft_content_temp, draft_session_id, draft_updated_at) IN (0, 3));
