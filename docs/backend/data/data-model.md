# 数据模型

> 后端数据层 | 真相源 | 与 `../../architecture.md §12` 顶层指针 + `../../cross-cutting/git-governance.md` Gitea 治理 联动
>
> 本文档承载 Phase 1 三类存储的完整 schema：**PostgreSQL**（关系 + JSONB，含 14 张业务表）+ **Apache AGE 图**（节点 + 边定义，与 PG 同实例）+ **Git 仓库布局**（每项目一仓库）。架构层只保留指针；本文档为单一真相源。

---

## 1. PostgreSQL 表结构（关系 + JSONB）

采用"**一对多关系独立表 + 半结构化字段 JSONB 化**"的原则。所有长篇结构对象都是独立可寻址实体，支持证据指针（`evidence_ref: { kind, id }`）直接定位。

**多租户全局约束**：以下所有业务表（除 `users` / `tenants` 等顶层身份表）默认包含：

```sql
tenant_id  UUID NOT NULL REFERENCES tenants(id)
```

并启用 PostgreSQL Row-Level Security policy：

```sql
ALTER TABLE <table_name> ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON <table_name>
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

每个 request 在 Auth Service 鉴权后由 API Gateway 设置 session 变量 `app.tenant_id`，PG 自动给所有查询注入 tenant filter。后续 schema 列举中**省略 `tenant_id` 字段**避免重复，但实际所有表都必须包含。

### 1.0. 身份与多租户表

```text
users                   # 用户账户
├── id (PK)
├── email               # 唯一索引
├── username            # 唯一索引（与 email 任一作为登录标识）
├── password_hash       # bcrypt / argon2
├── email_verified      # boolean
├── created_at / last_login_at

tenants                 # 租户（Phase 1 一用户一租户，Phase 2 可扩展为多人协作）
├── id (PK)
├── name
├── owner_user_id (FK → users)
├── plan                # 'free' | 'paid'（Phase 1 仅 free）
├── created_at

tenant_members          # 租户成员（Phase 1 默认仅 owner，Phase 2 协作时扩展）
├── tenant_id (FK)
├── user_id (FK)
├── role                # 'owner' | 'collaborator' | 'read_only'
├── joined_at

quota_records           # 用量限额跟踪（详见 §11.5）
├── id (PK)
├── tenant_id (FK)
├── user_id (FK)
├── period              # 'daily' | 'monthly'
├── period_start        # 该周期开始时刻（按 user.timezone 对齐到 00:00）
├── input_tokens_consumed   # 计费维度（与 cache_read/cache_creation 分项统计）
├── output_tokens_consumed
├── cache_read_tokens_consumed
├── cache_creation_tokens_consumed
├── cost_consumed_usd   # 累计 cost_estimate（按 ../../cross-cutting/quota-billing.md §1 计费系数加总）
├── projects_count      # 项目数（仅 period='monthly' 维护）
├── storage_bytes       # 占用存储（仅 period='monthly' 维护）
├── warn_threshold_reached  # boolean（80% 触发，仅一次 toast）
├── hard_limit_reached      # boolean（100% 触发，阻塞 LLM 调用 + 弹对话框）
├── updated_at

extension_agent_configs # 可插拔扩展 Agent 注册（项目级配置）
├── id (PK)
├── project_id (FK)
├── extension_id        # 如 'stylist' / 'dialogue_stylist' / ...
├── extension_point     # 'pre_draft' | 'post_draft' | 'pre_review' | 'post_approval' | 'pre_export'
├── enabled             # boolean
├── model_override      # 用户为该扩展指定的模型 ID（覆盖默认路由）
├── config              # jsonb（扩展特定配置，如 Stylist 的风格偏好）
├── priority            # int（同扩展点多个扩展时的执行顺序）
├── created_at / updated_at
```

### 1.1. 项目与结构性实体

```text
projects
├── id (PK)
├── title
├── status              # INSPIRATION / OUTLINE / RULES / KG / WRITING / COMPLETED / ONBOARDING / IMPORT_ANALYSIS
├── guidance_level      # guided | balanced | autonomous   （纯话术档位）
├── auto_advance        # boolean                          （流程控制开关, 独立于 guidance_level）
├── model_preferences   # jsonb
├── style_config        # jsonb
├── monthly_cost_limit_usd  # 项目月度成本上限（默认 20，用户可自助调整 0-200，>200 联系客服；详见 ../../cross-cutting/quota-billing.md §3）
├── git_repo_path       # 章节正文 Gitea 仓库路径（如 'gitea-internal/<tenant_uuid>/<project_uuid>.git'）
├── created_at / updated_at

outlines                # 大纲节点，支持嵌套树
├── id (PK)
├── project_id (FK → projects)
├── parent_id (FK → outlines)    # null = 根节点
├── order_index         # 同级排序
├── node_type           # act | volume_scope | plotline_anchor | ...
├── title
├── body                # text
├── metadata            # jsonb (自由字段: 主题 / 风格倾向 / 注记)
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?

volumes                 # 卷结构（一等结构对象）
├── id (PK)
├── project_id (FK)
├── volume_number
├── title
├── goal / conflict / climax / hook    # 均 text
├── chapter_range       # int4range [first, last]
├── related_plotlines   # jsonb (plotline_id 列表)
├── metadata            # jsonb

rules                   # 章节级细纲与写作规则
├── id (PK)
├── project_id (FK)
├── volume_id (FK → volumes)
├── chapter_number
├── detailed_outline    # text
├── writing_constraints # jsonb
├── hook_design         # jsonb
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?

chapters                # 章节元数据（正文走 git，不落这张表）
├── id (PK)
├── project_id (FK)
├── volume_id (FK)
├── chapter_number
├── title
├── status              # BACKLOG | DRAFTING | REVIEWING | USER_REVIEW | APPROVED | REVISING | BLOCKED
├── draft_substate      # null | streaming | paused | done   （仅 DRAFTING 有意义）
├── git_ref             # 当前正文对应的 commit SHA
├── story_arc_id (FK → story_arcs)
├── summary             # 章节摘要
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?（含 status / draft_substate / git_ref 切换）
├── draft_content_temp  # text NULL，作者编辑中的未提交草稿（../../frontend/editor-and-author-mode.md L2 层）；为 null 表示无未提交改动
├── draft_revision      # int NULL，draft_content_temp 自己的乐观锁版本号（与 chapters.revision 分离，避免高频草稿 PATCH 影响主行）
├── draft_session_id    # uuid NULL，最后写入草稿的会话 ID
├── draft_updated_at    # timestamp NULL，草稿最后更新时间
├── created_at / updated_at
```

### 1.2. 知识图谱节点事实表（每类实体独立表）

```text
characters              # 人物
├── id (PK)
├── project_id (FK)
├── name
├── goal / motivation / conflict     # text
├── want / need / misbelief          # text
├── personality         # jsonb (MBTI / 九型 / ...)
├── role_function       # 导师 | 对手 | 镜像 | ...
├── profile             # jsonb (其它自由字段)

plot_events             # 剧情事件
├── id (PK)
├── project_id (FK)
├── chapter_id (FK → chapters)
├── summary
├── primary_plotline_id (FK → plotlines)
├── primary_plotline_provenance       # 'direct_text' | 'inferred_from_context'  (source=auto_inferred 时有意义)
├── primary_plotline_alignment_status # 'exact_match' | 'candidate_match' | 'ambiguous' | 'new'
├── primary_plotline_source           # 'auto_inferred' | 'user_overridden'
├── primary_plotline_evidence_ref     # jsonb (证据指针)
├── flags               # jsonb ({is_climax, is_highlight, is_reward, is_twist})

plotlines               # 叙事线
├── id (PK)
├── project_id (FK)
├── type                # 主线 | 角色线 | 爱情线 | 支线 | 真相线 | 主题线
├── description
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?

foreshadowings          # 伏笔
├── id (PK)
├── project_id (FK)
├── status              # 埋设 | 延续 | 兑现 | 遗忘
├── setup_event_id (FK → plot_events)
├── payoff_event_id (FK → plot_events, nullable)

conflicts               # 冲突
factions                # 势力
locations               # 地点（轻量结构化）
items                   # 关键物品
world_rules             # 世界规则
power_systems           # 力量体系
-- 字段结构参见 §6 对应扩展结构对象描述；最小字段：id / project_id / name / description + 必要扩展
```

上述实体均以 PK 作为证据指针的 `id`，支持跨实体懒加载。

### 1.3. 证据链 / pending / 事件溯源 / 快照

```text
review_reports          # 审核报告落盘
├── id (PK)
├── project_id (FK)
├── chapter_id (FK)
├── conclusion          # pass | proceed_with_issues | must_revise | must_rollback
├── overall_recommendation
├── issues              # jsonb (ReviewIssue[] - 见 reviewer-spec.md §9.1)
├── cross_chapter_signals  # jsonb
├── created_at

graph_pending_patches   # GraphBuilder 的 pending 增量
├── id (PK)
├── project_id (FK)
├── chapter_id (FK)
├── source              # 'chapter_extract' | 'import_analysis'
├── status              # 'pending' | 'merged' | 'discarded'
├── by_type             # jsonb，按实体类型分段
│                       # {
│                       #   characters: { creates: [...], updates: [...], candidates: [...] },
│                       #   plot_events: { creates, updates, candidates },
│                       #   foreshadowings: ..., conflicts: ..., factions: ...,
│                       #   locations: ..., items: ...,
│                       #   plotlines?: ..., world_rules?: ..., power_systems?: ...
│                       # }
│                       # 每条 EntityDelta 含 alignment_status / provenance /
│                       # evidence_refs / requires_review 等结构化标签
├── relationships       # jsonb (RelationshipDelta[] - 跨实体关系增量)
├── metadata            # jsonb (extraction_model / extraction_event_id /
│                       #         requires_review_count / partial_segments? /
│                       #         alignment_warning? / dropped_relationships?)
├── created_at / resolved_at
-- 详细 schema 见 graphbuilder-spec.md §7

event_store             # 不可变事件流（版本底座；详见 eventstore-spec.md）
├── event_id (PK)
├── tenant_id (FK)              # 多租户行级 RLS 隔离
├── project_id (FK)
├── kind                # 命名空间形式（{namespace}.{verb}_{past_tense}）：
│                         chapter.published | chapter.metadata_updated | chapter.status_changed |
│                         outline.node_updated | rules.updated | volume.updated | plotline.updated |
│                         graph.patch_created | graph.patch_merged | graph.patch_discarded |
│                         review.report_created | review.director_translated | review.user_decided |
│                         agent.task_started | agent.task_completed |
│                         llm.stream_completed | llm.error_occurred |
│                         content_safety.blocked | import.analysis_confirmed | ...
│                         （完整目录见 eventstore-spec.md §4，11 个命名空间约 35 种 kind）
├── kind_version        # int，该 kind 的 schema 版本号（用于演进 + versioned deserializer）
├── actor_type          # system | user | director | writer | reviewer | graphbuilder | stylist
├── actor_id            # uuid，具体 actor 的 ID（user.id 或 agent_run.id）
├── entity_ref          # jsonb ({ kind, id })
├── payload             # jsonb（写入前 zod 校验，详见 eventstore-spec.md §6）
├── cause_event_id (FK → event_store, nullable)   # 事件因果链
├── git_ref             # 正文 commit SHA（如适用，与 chapters.git_ref 对齐）
├── trace_id            # 关联同一用户操作的多个事件
├── created_at
-- 按 created_at 月分区（pg_partman）
-- 行级 RLS policy：USING (tenant_id = current_setting('app.tenant_id')::uuid)

snapshots               # EventStore 按需快照（就近快照 + 后续事件重放）
├── id (PK)
├── tenant_id (FK)              # 多租户行级 RLS 隔离
├── project_id (FK)
├── entity_ref          # jsonb
├── at_event_id (FK → event_store)  # 快照对应的事件时间点
├── state               # jsonb (该时间点的完整状态)
├── snapshot_version    # int，快照 schema 版本（独立于事件版本演进）
├── created_at
```

### 1.4. 其它支撑表

```text
story_arcs              # Story Arc 摘要
├── id (PK)
├── project_id (FK)
├── chapter_range       # int4range
├── narrative_summary   # text
├── structured_summary  # jsonb (key_events / character_state_deltas / ...)
├── status              # ongoing | completed
├── updated_at

conversations           # 对话会话
├── id (PK)
├── project_id (FK)
├── messages            # jsonb
├── context_snapshot    # jsonb (最近一次装配结果摘要)

inspirations            # 灵感记录（append-only 数据流，详见 ../../frontend/pwa-offline.md §6）
├── id (PK)              # UUIDv7（客户端生成，全局唯一）
├── project_id (FK，nullable)   # 散记可不绑定项目
├── content              # text，自由文本
├── tags                 # jsonb
├── device_id            # text，设备指纹（用于跨端追溯）
├── client_updated_at    # timestamp，客户端本地修改时间（last-write-wins 比较基准）
├── revision             # int，行级乐观锁（W+ 方案，§8.8）
├── created_at / updated_at  # 服务端时间戳
```

## 2. Apache AGE 图 schema

在同一 PostgreSQL 实例内开启 AGE 扩展，建立单张项目级图（或按 project_id 分图）。节点与边定义：

**节点标签**（与 §12.1 的事实表一一对应，通过主键互相引用）：
- `Character` / `PlotEvent` / `Plotline` / `Foreshadowing` / `Conflict` / `Faction` / `Location` / `Item` / `WorldRule` / `PowerSystem`

**边类型**：

| 边类型 | 方向 | 说明 |
|---|---|---|
| `PARTICIPATES_IN` | Character → PlotEvent | 人物参与事件 |
| `PRIMARY_IN` | PlotEvent → Plotline | 事件主归属 plotline |
| `AUXILIARY_IN` | PlotEvent → Plotline | 事件附属关联 plotline |
| `OCCURS_AT` | PlotEvent → Location | 事件发生地点 |
| `TRIGGERS` | PlotEvent → Conflict | 事件触发 / 推进冲突 |
| `SETUP_OF` / `PAYOFF_OF` | Foreshadowing → PlotEvent | 伏笔的 setup / payoff 锚点 |
| `BELONGS_TO` | Character → Faction | 人物势力归属 |
| `INVOLVED_IN` | Character → Conflict | 人物卷入冲突 |
| `CONSTRAINED_BY` | WorldRule → PowerSystem | 世界规则受力量体系约束 |

Knowledge Graph Service 对外暴露查询方法，内部决定走 SQL（一跳 / 属性查询）还是 Cypher（多跳关系查询）。业务层不需要感知分流。

## 3. Git 仓库布局

每个项目一个独立 git 仓库，存放于 `$PROJECT_DATA_ROOT/<project_id>/novel.git/`：

```text
novel.git/
├── chapters/
│   ├── v01/
│   │   ├── ch001.md
│   │   ├── ch002.md
│   │   └── ...
│   └── v02/
│       └── ...
└── README.md           # 可选，项目元信息人类可读版本
```

- 章节正文按 `chapters/v{volume_number}/ch{chapter_number:03d}.md` 组织
- `chapters.git_ref` 字段保存当前正文对应的 commit SHA
- 版本历史 = `git log`；版本对比 = `git diff`
- TypeScript 端通过 `simple-git` 或 `isomorphic-git` 封装操作
- **git 操作对用户完全不可见**——所有 git lifecycle（init / commit / tag / branch / clone）由系统封装；用户视角只有"保存版本 / 版本历史 / 回退"等业务概念
- §9.1 的"必须可直接获取原始文本"约束由 §9.5 导出能力（.md 单章 / .zip 项目数据包 / .docx）满足，不依赖用户 git clone
- 详细治理规约（仓库 lifecycle / 分支 / commit / tag / 备份 / HA / 用户 access）见 §12.6

## 4. 实体关系 ERD

```plantuml
@startuml
hide empty members
skinparam classAttributeIconSize 0
skinparam backgroundColor transparent

class projects {
  id : uuid PK
  title
  status
  guidance_level
  auto_advance : bool
  git_repo_path
}

class outlines {
  id PK
  project_id FK
  parent_id FK
  node_type
  body
}

class volumes {
  id PK
  project_id FK
  volume_number
  chapter_range
}

class rules {
  id PK
  project_id FK
  volume_id FK
  chapter_number
}

class chapters {
  id PK
  project_id FK
  volume_id FK
  status
  draft_substate
  git_ref
  story_arc_id FK
}

class plot_events {
  id PK
  chapter_id FK
  primary_plotline_id FK
  flags : jsonb
}

class review_reports {
  id PK
  chapter_id FK
  conclusion
  issues : jsonb
}

class graph_pending_patches {
  id PK
  chapter_id FK
  source
  status
  by_type : jsonb
  relationships : jsonb
  metadata : jsonb
}

class event_store {
  event_id PK
  project_id FK
  kind
  entity_ref : jsonb
  cause_event_id FK
  git_ref
}

class snapshots {
  id PK
  entity_ref : jsonb
  at_event_id FK
  state : jsonb
}

class story_arcs {
  id PK
  project_id FK
  chapter_range
}

projects "1" --> "*" outlines
projects "1" --> "*" volumes
projects "1" --> "*" chapters
projects "1" --> "*" story_arcs
volumes "1" --> "*" rules
volumes "1" --> "*" chapters
chapters "1" --> "*" plot_events
chapters "1" --> "0..1" review_reports
chapters "1" --> "0..1" graph_pending_patches
story_arcs "1" --> "*" chapters
event_store "1" <-- "*" snapshots : at_event_id
event_store "1" <-- "*" event_store : cause_event_id
@enduml
```

图谱实体（`characters / plotlines / foreshadowings / ...`）不画在 ERD 里——它们之间的关系主体在 AGE 图而非 PG 外键。

## 5. 建模原则

- **实体独立可寻址**：一对多关系优先独立表；任何需要被证据指针引用的实体必须有稳定主键
- **JSONB 承载半结构化**：大纲节点的自由文本、风格配置、置信度/证据指针等用 JSONB 灵活承载；但**强约束字段**（外键、状态枚举、时间戳）仍用原生列以利索引与查询优化
- **关系查询走 service 层**：Knowledge Graph Service 内部选 SQL 还是 Cypher 对业务透明；业务代码不直接写 Cypher 或跨表 join
- **正文走 git，结构化走 EventStore**：两者通过 `git_ref` 对齐，不造第二套版本系统
- **事件不可变 + 按需快照**：EventStore 是版本的单一真相源；快照只是性能优化层
- **保留必要文本空间**：长篇结构化不是目的，是为 LLM 决策提供基线；避免过度结构化伤害创作自由



## 关联文档

- `../../architecture.md §12` — 架构级摘要指针
- `../../cross-cutting/concurrency-w-plus.md` — 4 张表（chapters/outlines/rules/plotlines）revision 行级乐观锁
- `../../cross-cutting/git-governance.md` — Gitea 治理（lifecycle / commit / tag / 备份）
- `../../cross-cutting/quota-billing.md` — `quota_records` / `projects.monthly_cost_limit_usd` 字段语义
- `eventstore-spec.md` — `event_store` / `snapshots` 表 schema 详细规约
