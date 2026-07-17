-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：创建规则与默认卷数据结构并迁移既有项目和章节数据。

-- M1.A.13：真实默认卷 + Rules 数据地基。
--
-- 迁移顺序刻意固定为：建表 → 为全部既有项目（含软删）补默认卷 → 覆盖回填全部旧章节 →
-- 规范化全部仍保留的成功幂等快照 → 收紧 chapters.volume_id NOT NULL + 复合归属 FK → RLS/授权。
-- 这样既不信任 0001 时期无 FK 的历史 volume_id，也不会在收紧约束时留下悬空值。

-- 复合归属 FK 的父键：project.id 虽全局唯一，仍显式带 tenant_id，防子表把别租户 ID 与本租户拼接。
CREATE UNIQUE INDEX projects_tenant_id_id_idx ON projects(tenant_id, id);

CREATE TABLE volumes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  volume_number integer NOT NULL CHECK (volume_number > 0),
  title text NOT NULL,
  goal text NOT NULL DEFAULT '',
  conflict text NOT NULL DEFAULT '',
  climax text NOT NULL DEFAULT '',
  hook text NOT NULL DEFAULT '',
  chapter_range int4range NOT NULL,
  related_plotlines jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT volumes_project_owner_fk
    FOREIGN KEY (tenant_id, project_id)
    REFERENCES projects(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT volumes_related_plotlines_array_check
    CHECK (jsonb_typeof(related_plotlines) = 'array'),
  CONSTRAINT volumes_metadata_object_check
    CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT volumes_chapter_range_nonempty_check
    CHECK (NOT isempty(chapter_range))
);

-- 子表以 (tenant_id, project_id, volume_id) 引用，数据库层硬挡跨租户/跨项目卷。
CREATE UNIQUE INDEX volumes_tenant_project_id_idx ON volumes(tenant_id, project_id, id);
CREATE UNIQUE INDEX volumes_tenant_project_number_active_idx
  ON volumes(tenant_id, project_id, volume_number)
  WHERE deleted_at IS NULL;
CREATE INDEX volumes_tenant_project_number_idx
  ON volumes(tenant_id, project_id, volume_number)
  WHERE deleted_at IS NULL;

CREATE TABLE rules (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  volume_id uuid NOT NULL,
  chapter_number integer NOT NULL CHECK (chapter_number BETWEEN 1 AND 100000),
  detailed_outline text NOT NULL,
  writing_constraints jsonb NOT NULL DEFAULT '{}'::jsonb,
  hook_design jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rules_project_owner_fk
    FOREIGN KEY (tenant_id, project_id)
    REFERENCES projects(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rules_volume_owner_fk
    FOREIGN KEY (tenant_id, project_id, volume_id)
    REFERENCES volumes(tenant_id, project_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT rules_writing_constraints_object_check
    CHECK (jsonb_typeof(writing_constraints) = 'object'),
  CONSTRAINT rules_hook_design_object_check
    CHECK (jsonb_typeof(hook_design) = 'object')
);

CREATE UNIQUE INDEX rules_tenant_project_chapter_active_idx
  ON rules(tenant_id, project_id, chapter_number)
  WHERE deleted_at IS NULL;
CREATE INDEX rules_tenant_project_chapter_id_idx
  ON rules(tenant_id, project_id, chapter_number, id)
  WHERE deleted_at IS NULL;
CREATE INDEX rules_tenant_project_volume_chapter_id_idx
  ON rules(tenant_id, project_id, volume_id, chapter_number, id)
  WHERE deleted_at IS NULL;

-- 迁移期派生 ID：沿用项目 UUIDv7 的 48-bit 时间戳，剩余位来自带命名空间的 md5；显式写入 version=7、variant=RFC 4122。
-- 它只用于既有数据回填，保证每个项目得到独立、确定、可重放的 UUIDv7-shaped ID；不复用 project_id，也不用哨兵 UUID。
WITH derived AS (
  SELECT
    p.id AS project_id,
    p.tenant_id,
    p.created_at,
    replace(p.id::text, '-', '') AS project_hex,
    md5(p.id::text || ':default-volume') AS digest
  FROM projects AS p
), default_volumes AS (
  SELECT
    (
      substr(project_hex, 1, 8) || '-' ||
      substr(project_hex, 9, 4) || '-' ||
      '7' || substr(digest, 1, 3) || '-' ||
      '8' || substr(digest, 4, 3) || '-' ||
      substr(digest, 7, 12)
    )::uuid AS volume_id,
    tenant_id,
    project_id,
    created_at
  FROM derived
)
INSERT INTO volumes (
  id,
  tenant_id,
  project_id,
  volume_number,
  title,
  goal,
  conflict,
  climax,
  hook,
  chapter_range,
  related_plotlines,
  metadata,
  created_at,
  updated_at
)
SELECT
  volume_id,
  tenant_id,
  project_id,
  1,
  '第一卷',
  '',
  '',
  '',
  '',
  '[1,100001)'::int4range,
  '[]'::jsonb,
  '{}'::jsonb,
  created_at,
  created_at
FROM default_volumes;

-- 0001 的 volume_id 无 FK，任何旧非空值都不可验证；全部覆盖为该项目的真实默认卷，而非只填 NULL。
UPDATE chapters AS c
SET volume_id = v.id
FROM volumes AS v
WHERE v.tenant_id = c.tenant_id
  AND v.project_id = c.project_id
  AND v.volume_number = 1
  AND v.deleted_at IS NULL;

-- 成功快照会在记录仍存在期间无条件 replay；规范化 resource_id 确认指向章节的全部 chapter.create 快照。
-- 旧非空 volume_id 与旧章节行一样未经 FK 验证，也必须覆盖，不能 replay 一个已被迁移丢弃的悬空 UUID。
UPDATE idempotency_keys AS i
SET
  response_body = jsonb_set(i.response_body, '{volume_id}', to_jsonb(c.volume_id::text), true),
  updated_at = now()
FROM chapters AS c
WHERE i.tenant_id = c.tenant_id
  AND i.resource_id = c.id
  AND i.operation_type = 'chapter.create'
  AND i.status = 'succeeded'
  AND jsonb_typeof(i.response_body) = 'object';

ALTER TABLE chapters
  ALTER COLUMN volume_id SET NOT NULL;
ALTER TABLE chapters
  ADD CONSTRAINT chapters_volume_owner_fk
  FOREIGN KEY (tenant_id, project_id, volume_id)
  REFERENCES volumes(tenant_id, project_id, id)
  ON DELETE RESTRICT;
CREATE INDEX chapters_tenant_project_volume_chapter_idx
  ON chapters(tenant_id, project_id, volume_id, chapter_number)
  WHERE deleted_at IS NULL;

ALTER TABLE volumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE volumes FORCE ROW LEVEL SECURITY;
CREATE POLICY volumes_current ON volumes
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE rules FORCE ROW LEVEL SECURITY;
CREATE POLICY rules_current ON rules
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

-- 0001 的 default privilege 只给新表 SELECT；业务写权限仍逐表显式最小授权。
GRANT SELECT, INSERT, UPDATE ON volumes, rules TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON volumes, rules TO system_role;
