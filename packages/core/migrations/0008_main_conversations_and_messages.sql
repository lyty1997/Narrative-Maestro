-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：创建项目唯一主会话与规范化消息表，并为既有项目回填主会话。

-- #132：主 conversation 身份、消息 exactly-once envelope 与持久化 fencing 地基。
-- 历史项目只回填业务行，不伪造 conversation.created / conversation.message_added 事件。

CREATE TYPE conversation_message_role AS ENUM ('user', 'director');

CREATE TABLE conversations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  last_message_id uuid,
  context_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversations_project_owner_fk
    FOREIGN KEY (tenant_id, project_id)
    REFERENCES projects(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT conversations_context_snapshot_object_check
    CHECK (jsonb_typeof(context_snapshot) = 'object'),
  CONSTRAINT conversations_empty_tail_check
    CHECK (
      (revision = 0 AND last_message_id IS NULL)
      OR (revision > 0 AND last_message_id IS NOT NULL)
    )
);

-- 消息复合 FK 以此父键同时证明 tenant/project/conversation 归属。
CREATE UNIQUE INDEX conversations_tenant_project_id_idx
  ON conversations(tenant_id, project_id, id);

CREATE TABLE conversation_messages (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  role conversation_message_role NOT NULL,
  content text NOT NULL,
  task_id uuid NOT NULL,
  reply_to_message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_messages_project_owner_fk
    FOREIGN KEY (tenant_id, project_id)
    REFERENCES projects(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT conversation_messages_conversation_owner_fk
    FOREIGN KEY (tenant_id, project_id, conversation_id)
    REFERENCES conversations(tenant_id, project_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT conversation_messages_role_reply_shape_check
    CHECK (
      (role = 'user' AND reply_to_message_id IS NULL)
      OR (role = 'director' AND reply_to_message_id IS NOT NULL)
    )
);

-- last_message / reply 均使用复合归属 FK，不能把另一 tenant、project 或 conversation 的消息串进来。
CREATE UNIQUE INDEX conversation_messages_owner_id_idx
  ON conversation_messages(tenant_id, project_id, conversation_id, id);
ALTER TABLE conversation_messages
  ADD CONSTRAINT conversation_messages_reply_owner_fk
  FOREIGN KEY (tenant_id, project_id, conversation_id, reply_to_message_id)
  REFERENCES conversation_messages(tenant_id, project_id, conversation_id, id)
  ON DELETE RESTRICT;
ALTER TABLE conversations
  ADD CONSTRAINT conversations_last_message_owner_fk
  FOREIGN KEY (tenant_id, project_id, id, last_message_id)
  REFERENCES conversation_messages(tenant_id, project_id, conversation_id, id)
  ON DELETE RESTRICT;

CREATE UNIQUE INDEX conversation_messages_sequence_idx
  ON conversation_messages(tenant_id, project_id, conversation_id, sequence);
CREATE UNIQUE INDEX conversation_messages_task_role_idx
  ON conversation_messages(tenant_id, project_id, conversation_id, task_id, role);
CREATE UNIQUE INDEX conversation_messages_director_reply_idx
  ON conversation_messages(tenant_id, project_id, conversation_id, reply_to_message_id)
  WHERE role = 'director';
CREATE INDEX conversation_messages_sequence_cursor_idx
  ON conversation_messages(tenant_id, project_id, conversation_id, sequence DESC, id DESC);

-- 迁移期派生 ID：沿用 project UUIDv7 的 48-bit 时间戳，余位来自带命名空间的 md5。
-- 只用于既有项目回填；新项目仍由应用层 createUuidV7 生成主会话 ID。
WITH derived AS (
  SELECT
    p.id AS project_id,
    p.tenant_id,
    p.created_at,
    replace(p.id::text, '-', '') AS project_hex,
    md5(p.id::text || ':main-conversation') AS digest
  FROM projects AS p
), main_conversations AS (
  SELECT
    (
      substr(project_hex, 1, 8) || '-' ||
      substr(project_hex, 9, 4) || '-' ||
      '7' || substr(digest, 1, 3) || '-' ||
      '8' || substr(digest, 4, 3) || '-' ||
      substr(digest, 7, 12)
    )::uuid AS conversation_id,
    tenant_id,
    project_id,
    created_at
  FROM derived
)
INSERT INTO conversations (
  id,
  tenant_id,
  project_id,
  revision,
  last_message_id,
  context_snapshot,
  created_at,
  updated_at
)
SELECT
  conversation_id,
  tenant_id,
  project_id,
  0,
  NULL,
  '{}'::jsonb,
  created_at,
  created_at
FROM main_conversations;

-- 加唯一约束前先显式审计；任何多会话脏数据都 fail loud，禁止猜测 transcript 合并。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM conversations
    GROUP BY tenant_id, project_id
    HAVING count(*) <> 1
  ) THEN
    RAISE EXCEPTION '每个项目必须恰有一个主 conversation，检测到重复行';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM projects AS p
    LEFT JOIN conversations AS c
      ON c.tenant_id = p.tenant_id
     AND c.project_id = p.id
    WHERE c.id IS NULL
  ) THEN
    RAISE EXCEPTION '主 conversation 回填不完整，存在零会话项目';
  END IF;
END
$$;

CREATE UNIQUE INDEX conversations_tenant_project_main_idx
  ON conversations(tenant_id, project_id);

-- transcript 是 append-only 业务事实；app_user 不获 UPDATE/DELETE，system_role 也由触发器硬挡篡改。
CREATE TRIGGER conversation_messages_no_update
BEFORE UPDATE OR DELETE ON conversation_messages
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY conversations_current ON conversations
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE conversation_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY conversation_messages_current ON conversation_messages
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE ON conversations TO app_user;
GRANT SELECT, INSERT ON conversation_messages TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON conversations, conversation_messages TO system_role;
