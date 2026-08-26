-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：回滚项目唯一主会话与规范化消息数据结构。

DO $migration_0008_trigger$
BEGIN
  IF to_regclass('public.conversation_messages') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS conversation_messages_no_update ON conversation_messages;
  END IF;
END
$migration_0008_trigger$;
ALTER TABLE IF EXISTS conversations
  DROP CONSTRAINT IF EXISTS conversations_last_message_owner_fk;
DROP TABLE IF EXISTS conversation_messages;
DROP TABLE IF EXISTS conversations;
DROP TYPE IF EXISTS conversation_message_role;
