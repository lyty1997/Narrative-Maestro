<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《数据模型》的设计内容、约束与维护边界。
-->

# 数据模型

> 后端数据层 | 真相源 | 与 `../../architecture.md §12` 顶层指针 + `../../cross-cutting/git-governance.md` Gitea 治理 联动
>
> 本文档承载 Phase 1 三类存储的完整 schema：**PostgreSQL**（关系 + JSONB，含认证表、业务表、计量流水与月度聚合）+ **Apache AGE 图**（节点 + 边定义，与 PG 同实例）+ **Git 仓库布局**（每项目一仓库）。架构层只保留指针；本文档为单一真相源。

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
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

每个 request 在 NextAuth / Auth.js 确认登录态后，由业务层解析出 `TenantContext = { tenantId, userId }`，再在 Repository 事务边界设置 `app.tenant_id` / `app.user_id`。PG 自动给所有查询注入 tenant filter。后续 schema 列举中**省略 `tenant_id` 字段**避免重复，但实际所有业务表都必须包含。完整 RLS policy 应用清单见 §7。

### 1.0. 身份与多租户表

```text
users                   # NextAuth / Auth.js 用户表（认证真相源由成熟方案维护）
├── id (PK)
├── name
├── email               # 唯一索引
├── email_verified      # timestamptz NULL
├── image
├── timezone            # 默认 Asia/Shanghai，配额 period 计算用
├── created_at / updated_at

accounts                # NextAuth / Auth.js 第三方账号 / credentials 绑定
├── user_id (FK → users)
├── type
├── provider
├── provider_account_id
├── refresh_token / access_token / expires_at / token_type / scope / id_token / session_state

sessions                # NextAuth / Auth.js session
├── session_token       # 唯一
├── user_id (FK → users)
├── expires

verification_tokens     # NextAuth / Auth.js 验证 token（如启用 magic link / email provider）
├── identifier
├── token
├── expires

tenants                 # 租户（Phase 1 一用户一租户，Phase 2 可扩展为多人协作）
├── id (PK)
├── name
├── owner_user_id (FK → users)
├── plan                # 'free' | 'paid'（Phase 1 仅 free）
├── created_at

tenant_members          # 租户成员（Phase 1 默认仅 owner，Phase 2 协作时扩展）
├── tenant_id (FK)
├── user_id (FK)
├── role                # M1 仅 'owner'；完整 RBAC 后移，Phase 2 再扩 collaborator/read_only
├── joined_at

llm_usage_events        # LLM 用量不可变流水（计量真相源，详见 ../../cross-cutting/quota-billing.md）
├── id (PK)
├── tenant_id (FK)
├── user_id (FK)
├── project_id (FK → projects, nullable)
├── chapter_id (FK → chapters, nullable)
├── call_id             # 本次 provider 调用唯一 ID（追溯具体 LLM 调用）
├── task_id             # Orchestrator 任务边界 ID（Layer C，追溯到发起任务）
├── task_kind           # writer_chapter_draft / chapter_review / director_inspiration / director_side_query /
│                         director_translate / director_verify / graphbuilder_extract / import_analysis / extension_*
├── provider            # deepseek / kimi / glm / mock
├── model_requested
├── model_used
├── status              # succeeded | failed | partial_failed
├── is_byok             # 是否用户自带 key；M1 BYOK 不开放、恒 false（Phase 2 计费归属预留）
├── input_tokens / output_tokens / cache_hit_tokens / cache_creation_tokens
├── cost_microunits     # 单次成本，整数微货币单位（1 CNY = 1_000_000 microunits），不使用 float
├── currency            # currency_code enum，Phase 1 默认 CNY
├── trace_id            # 跨 API / LLM / 计量链路定位
├── error_code          # nullable，失败或 partial 失败时记录稳定错误码
├── period_month        # date，按 user.timezone 对齐到当月 1 日，方便月度 reset
├── occurred_at

quota_monthly_buckets   # 月度配额聚合缓存（可由 llm_usage_events 重算，不是真相源）
├── id (PK)
├── tenant_id (FK)
├── user_id (FK)
├── project_id (FK → projects, nullable)
├── scope               # user | project
├── period_month        # date，当月 1 日
├── input_tokens_consumed / output_tokens_consumed / cache_hit_tokens_consumed / cache_creation_tokens_consumed
├── cost_consumed_microunits
├── currency
├── token_limit_input / token_limit_output
├── cost_limit_microunits
├── warn_threshold_reached
├── hard_limit_reached
├── recomputed_at / updated_at

idempotency_keys       # 写请求幂等保护真相源（防重复创建 / 重复 commit / 重复 LLM 任务）
├── id (PK)
├── tenant_id (FK)
├── user_id (FK)
├── operation_type      # 传输无关业务操作标识，如 project.create / chapter.publish（替代旧 method + route_scope）
├── idempotency_key     # 前端传入，格式 <scope>:<uuidv7>，scope 须等于 operation_type
├── request_hash        # sha256(operation_type + canonical_json(command_input))
├── operation_context   # nullable jsonb；跨存储重试所需的服务端生成恢复上下文（严格版本化、首次 begin 后不可变）
├── status              # processing | succeeded | failed_retryable | failed_final
├── response_status     # succeeded 或 failed_final 时可回放的 HTTP status
├── response_body       # succeeded 或 failed_final 时可回放的响应 body（不含 cookie / CSRF / provider key）
├── resource_type       # project / chapter / chapter_version / agent_task / ...
├── resource_id         # nullable；成功后实际写入的主资源 ID，不承担 processing 阶段的意图身份
├── error_code          # nullable，failed_* 时记录稳定错误码
├── expires_at          # TTL 清理边界；M1 默认保留 7 天
├── created_at / updated_at

extension_agent_configs # 可插拔扩展 Agent 注册（项目级配置）
├── id (PK)
├── project_id (FK)
├── extension_id        # 如 'stylist' / 'dialogue_stylist' / ...
├── extension_point     # 'pre_draft' | 'post_draft' | 'pre_review' | 'post_approval' | 'pre_export'
├── status              # 'enabled' | 'disabled_by_user' | 'disabled_by_circuit_breaker'  （运行状态机；转移规则见 ../agents/stylist-spec.md §2.9）
├── consecutive_failures # int default 0；F1+F2 合并的最近连续失败计数，任 1 次成功重置为 0，达到 3 触发熔断（见 ../agents/stylist-spec.md §2.7.4）
├── model_override      # 用户为该扩展指定的模型 ID（覆盖默认路由）
├── config              # jsonb（扩展特定配置，如 Stylist 的风格偏好）
├── priority            # int（同扩展点多个扩展时的执行顺序）
├── deleted_at          # timestamptz NULL；soft delete 标记，普通查询默认 where deleted_at is null（详见 §5 删除策略 + §6.2 partial unique index）
├── created_at / updated_at
```

### 1.1. 项目与结构性实体

```text
projects
├── id (PK)
├── title
├── template_id          # 创建时使用的内置题材模板 ID；M1 由 service 校验，不建数据库 enum，便于后续增减模板
├── status              # INSPIRATION / OUTLINE / RULES / KNOWLEDGE_GRAPH / WRITING / COMPLETED / ONBOARDING / IMPORT_ANALYSIS
├── guidance_level      # guided | balanced | autonomous   （纯话术档位）
├── auto_advance        # boolean                          （流程控制开关, 独立于 guidance_level）
├── model_preferences   # jsonb
├── style_config        # jsonb
├── monthly_cost_limit_microunits  # 项目月度成本上限，默认 30_000_000（¥30）；用户可自助调整 0-300_000_000（¥0-¥300）；详见 ../../cross-cutting/quota-billing.md §3
├── currency            # currency_code enum，Phase 1 默认 CNY
├── git_repo_path       # 章节正文 Gitea 仓库路径（如 'gitea-internal/<tenant_uuid>/<project_uuid>.git'）
├── deleted_at          # timestamptz NULL；soft delete 标记，普通查询默认 where deleted_at is null（详见 §5 删除策略 + §6.2 partial unique index）
├── created_at / updated_at

outlines                # 大纲节点，支持嵌套树
├── id (PK)
├── tenant_id (FK → tenants)
├── project_id (FK → projects)
├── parent_id (FK → outlines)    # null = 根节点
├── order_index         # 同级排序
├── node_type           # act | volume_scope | plotline_anchor | ...
├── title
├── body                # text
├── metadata            # jsonb (自由字段: 主题 / 风格倾向 / 注记)
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）
├── created_at / updated_at

volumes                 # 卷结构（一等结构对象）
├── id (PK)
├── project_id (FK)
├── volume_number       # integer > 0；M1 每个项目创建时同步创建 volume_number=1 的真实默认卷
├── title
├── goal / conflict / climax / hook    # 均 text
├── chapter_range       # int4range [first, last)；默认卷初始为 [1,100001)，覆盖 M1 允许的章节号 1..100000
├── related_plotlines   # jsonb (plotline_id 列表)
├── metadata            # jsonb
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）

rules                   # 章节级细纲与写作规则
├── id (PK)
├── project_id (FK)
├── volume_id (FK → volumes, NOT NULL)
├── chapter_number
├── detailed_outline    # text
├── writing_constraints # jsonb
├── hook_design         # jsonb；保留强类型 author_intents（悬念/伏笔/情节/角色变化），其它受控 hook key 兼容
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）

chapters                # 章节元数据（正文走 git，不落这张表）
├── id (PK)
├── project_id (FK)
├── volume_id (FK → volumes, NOT NULL)
├── chapter_number
├── title
├── status              # BACKLOG | DRAFTING | REVIEWING | USER_REVIEW | APPROVED | REVISING | BLOCKED
├── draft_substate      # null | streaming | paused | done   （仅 DRAFTING 有意义）
├── git_ref             # 当前正文对应的 commit SHA
├── story_arc_id (FK → story_arcs)
├── summary             # 章节摘要
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?（含 status / draft_substate / git_ref 切换）
├── draft_content_temp  # text NULL，作者编辑中的未提交草稿（../../frontend/editor-and-author-mode.md L2 层）；为 null 表示无未提交改动
├── draft_revision      # int NOT NULL DEFAULT 1，draft_content_temp 自己的乐观锁版本号（与 chapters.revision 分离，避免高频草稿 PATCH 影响主行）
├── draft_session_id    # uuid NULL，最后写入草稿的会话 ID
├── draft_updated_at    # timestamptz NULL，服务端权威草稿更新时间
├── draft_base_chapter_revision  # integer NULL，保存本稿时的章节主版本（#329）
├── draft_base_git_ref           # text NULL，同一时刻的 Git 引用，可为合法空引用
├── deleted_at          # timestamptz NULL；soft delete 标记（详见 §5 删除策略 + §6.2 partial unique index）
├── created_at / updated_at
```

**M1 Rule author intent**：`hook_design.author_intents` 最多 20 条，每条使用 UUIDv7 稳定身份、受限 kind、1..500 字符 summary，
可选关联同项目 active Outline 与预计回收章节；完整 schema 见 `../services/auto-review-spec.md §3`。增删改 intent 都推进 Rule
revision，不另建时间戳胜负或隐式 merge。ReviewReport 冻结的 `reviewed_rule_revision / intent_ids` 用于判断后续 L3 操作是否必须
重审；正式 foreshadowing / plotline 图谱事实仍由后续 GraphBuilder 提升，不能把 Rule JSONB 冒充知识图谱。

**M1 Outline 建模与演进不变量（#178）**：底层从第一版就使用上述规范化邻接表，不把整棵树塞进 JSONB；节点 UUID
是稳定身份，`order_index` 只是可重编号的排序键，不能进入业务引用或充当路径。项目创建不预生成模板节点，空树合法。
`parent_id / node_type` 在 M1 公开 PATCH 中不可改、删除只允许 active 叶子，是**当前命令面限制**而非永久数据不变量；
后续跨 parent move、批量 reorder、subtree delete / restore、模板批量初始化及结构级 revision 均以新增命令/字段演进，
不重写既有节点。`node_type` 使用受格式约束的开放 text key，不建 PostgreSQL enum。

`outlines` 必须用 `(tenant_id, project_id, id)` 唯一键承接 `(tenant_id, project_id, parent_id)` 复合自外键，
从数据库层阻止跨 tenant/project 挂父节点；根节点 `parent_id IS NULL` 也必须参与同级 order 唯一性，不能直接依赖 PostgreSQL
默认把多个 NULL 视为不同值。实现使用 `NULLS NOT DISTINCT`（或语义等价的受控表达式索引），确保 active 根层与子层都满足
`(tenant_id, project_id, parent_id, order_index)` 唯一。

**一章一份 L2（M1.C.07 D2、D8）**。沿用 `chapters` 行，不增加平行工作稿。#329 要求保留草稿原始依据。
`0023` 新增两列与来源约束。既有 `0022` 对正文、会话、时间三列全空或全有的约束继续生效。

| 情形 | 正文 / 会话 / 时间 | `draft_base_chapter_revision` | `draft_base_git_ref` |
|---|---|---|---|
| 无草稿 | 全 NULL | NULL | NULL |
| 历史有稿，来源未知 | 全有 | NULL | NULL |
| 已知来源，当时章节无 Git 引用 | 全有 | 正整数 | NULL |
| 已知来源，当时已有正式版 | 全有 | 正整数 | 合法 GitRef |

空串是有稿。新增 CHECK 排除无稿带基线、无原始 revision 却有引用、非正 revision 及非法引用。
不得要求原始依据永远等于当前章节。回退或审核决定推进章节后仍要能读回旧稿及其真实来源。
`draft_revision` 独立、非空、单调递增。成功保存从锁内当前行取依据，仅推进草稿版本。
真实丢弃、普通发布和无变化发布原子清空正文、会话、时间和两项依据并推进草稿版本。无稿丢弃不推进。
时间戳只供展示和排障。写入与竞争见[仓储契约](repository-and-transaction-contract.md)。

**迁移**。新增可空列，无默认当前值。存量稿保留正文、时间、会话和版本，缺证据时两项均为 NULL。
禁止按当前引用、时间或内容相同推断来源。迁移不改变正式版、不触发审核。协调升级与安全降级按[部署规约 §8](../../cross-cutting/deployment-and-operations.md)执行。

**M1 默认卷不变量**：`ProjectService.createProject` 必须在创建 `projects` 行的同一 PG 事务内创建一条真实 `volumes` 行：`volume_number=1`、`title='第一卷'`、`chapter_range='[1,100001)'::int4range`，其余文本为空字符串、`related_plotlines=[]`、`metadata={}`。它不是全局占位 UUID，也不在 `volume_id` 中保存 `default` / 全零 UUID 等哨兵值；每个项目拥有自己的默认卷 ID。M1 不提供删除或改号默认卷的接口；后续正式分卷切片可调整 `chapter_range`。

创建 Chapter / Rule 时，`volume_id` 省略或为 `null` 仅表示“使用当前项目的默认卷”；service 必须在事务内按当前 tenant、active project 与 active `volume_number=1` 解析出真实 UUID 后再写入，数据库中的 `chapters.volume_id` / `rules.volume_id` 永远非空。显式 UUID 必须命中同 tenant、同 project、未软删的 Volume，否则返回 `volume.not_found`。创建 Chapter 时如带 `rule_id`，该 Rule 还必须同 tenant、同 project、同 `chapter_number`、同解析后的 `volume_id` 且未软删；任一不符统一返回 `rule.not_found`，避免泄露跨租户或跨项目资源。

**既有数据迁移顺序**：先创建 `volumes` / `rules` 表；再为每个既有项目补一条上述默认卷，并把该项目所有 `chapters.volume_id` 回填为其真实 ID；最后为 `chapters.volume_id` 增加 FK 与 `NOT NULL`。迁移不改写 append-only 历史事件，也不为回填状态伪造 `volume.created`；旧事件缺少 `volume_id` 时按其 `project_id` 对应的默认卷解释，缺少 `rule_id` 时只表示当时没有可验证的规则断言，不得伪造 Rule。仍保留且可回放、`resource_id` 可确认指向真实章节的旧 `chapter.create` 成功幂等快照，无论 `expires_at` 或原 `volume_id` 如何，都随迁移覆盖为该章节归属的真实默认卷 ID，确保 replay 继续符合新的非空 wire schema。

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
├── deleted_at          # timestamptz NULL；soft delete 标记（详见 §5 删除策略 + §6.2 partial unique index）

plot_events             # 剧情事件
├── id (PK)
├── project_id (FK)
├── chapter_id (FK → chapters)
├── summary
├── primary_plotline_id (FK → plotlines)
├── primary_plotline_provenance       # 'direct_text' | 'inferred_from_context'  (source=auto_inferred 时有意义)
├── primary_plotline_alignment_status # 'exact_match' | 'candidate_match' | 'ambiguous' | 'new'
├── primary_plotline_source           # 'auto_inferred' | 'user_overridden'  (记录来源，不能据此开放图谱编辑或跨版本继承确认)
├── primary_plotline_evidence_ref     # jsonb (证据指针)
├── flags               # jsonb ({is_climax, is_highlight, is_reward, is_twist})
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）

plotlines               # 叙事线
├── id (PK)
├── project_id (FK)
├── type                # main | character | romance | subplot | mystery | thematic  （主线 / 角色线 / 爱情线 / 支线 / 真相线 / 主题线；存储用英文 key，中文做文案翻译）
├── description
├── revision            # int，行级乐观锁版本号（W+ 方案，§8.8）；UPDATE 必须 WHERE revision = ?
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）

foreshadowings          # 伏笔
├── id (PK)
├── project_id (FK)
├── status              # setup | developing | paid_off | forgotten  （埋设 / 延续 / 兑现 / 遗忘；与 setup_event_id / payoff_event_id 命名对齐，存储用英文 key，中文做文案翻译）
├── setup_event_id (FK → plot_events)
├── payoff_event_id (FK → plot_events, nullable)
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）

conflicts               # 冲突
factions                # 势力
locations               # 地点（轻量结构化）
items                   # 关键物品
world_rules             # 世界规则
power_systems           # 力量体系
-- 字段结构参见 §6 对应扩展结构对象描述；最小字段：id / project_id / name / description + 必要扩展
-- 所有图谱事实表统一带 `deleted_at timestamptz NULL`（与 §5 soft delete 策略 + §6.2 partial unique index 对齐）
```

上述实体均以 PK 作为证据指针的 `id`，支持跨实体懒加载。

### 1.3. 证据链 / pending / 事件溯源 / 快照

```text
review_reports          # 审核报告落盘
├── id (PK)
├── tenant_id (FK)
├── project_id (FK)
├── chapter_id (FK)
├── reviewed_chapter_revision  # Reviewer 实际读取的 chapters.revision；positive integer
├── reviewed_git_ref    # Reviewer 实际读取的正文 git ref；用户决策时校验报告未过期
├── reviewed_rule_id    # uuid NULL only for legacy；新 Reviewer 必填冻结 Rule ID
├── reviewed_rule_revision # int NULL only for legacy；新 Reviewer 必填实际消费的 Rule revision
├── reviewed_author_intent_ids # uuid[] NULL only for legacy；新 Reviewer 必填完整 ID 集（可为空数组）
├── conclusion          # pass | proceed_with_issues | must_revise | must_rollback
├── overall_recommendation  # continue | local_revise | rewrite_chapter | rollback_outline
├── issues              # jsonb (ReviewIssue[] - 见 reviewer-spec.md §9.1)
├── cross_chapter_signals  # jsonb array；M1 textual 可为 []，不伪造 structural 信号
├── deleted_at          # timestamptz NULL；soft delete 标记（详见 §5 删除策略）
├── created_at          # timestamptz；同章历史与 id 共同稳定排序

-- reviewed_rule_* 三列只为 migration 前历史报告允许 NULL；新写入三项必须 all-present，intent_ids 可为 []。
-- legacy NULL 表示无法证明审核过当前 Rule basis，后续 L3 submit_for_review=false 必须按 review.intent_requires_review 拒绝，
-- 不能用 current Rule 猜回历史审核输入。

legacy_review_unresolved # 历史在审章节缺少自动审核依据的只读迁移标记
├── chapter_id (PK)
├── tenant_id / project_id / chapter_id  # 复合 FK → 同租户同项目的章节
├── chapter_revision    # 迁移时章节主 revision
├── git_ref             # 迁移时正文 ref，可为 NULL
├── created_at          # 标记写入时间
-- 0019 在持锁预检后只为活动项目中无 auto request 的 REVIEWING 章节写入；不回填作者内容或猜测的审核基线。
-- RLS 强制租户隔离，运行时角色只读；原章节演进后标记保留为审计但不得替代当前请求。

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
├── deleted_at          # timestamptz NULL；soft delete 标记（同上）
├── created_at / resolved_at
-- 详细 schema 见 graphbuilder-spec.md §7

event_store             # 不可变事件流（版本底座；详见 eventstore-spec.md）
├── event_id (PK)
├── tenant_id (FK)              # 多租户行级 RLS 隔离
├── project_id (FK)
├── stream_id           # 事件流 ID，默认由 entity_ref 规范化得到，如 'chapter:<chapter_id>'
├── stream_revision     # 同一 stream 内单调递增版本，用于 replay 与并发保护
├── kind                # 命名空间形式（{namespace}.{verb}_{past_tense}）：
│                         project.created | project.metadata_updated | project.stage_advanced |
│                         conversation.created | conversation.message_added |
│                         chapter.created | chapter.generated | chapter.published | chapter.metadata_updated | chapter.status_changed |
│                         outline.node_updated | rules.created | rules.updated | volume.created | volume.updated | plotline.updated |
│                         graph.patch_created | graph.patch_merged | graph.patch_discarded |
│                         review.auto_requested | review.auto_failed | review.report_created | review.director_translated | review.user_decided |
│                         agent.task_started | agent.task_completed | agent.task_failed |
│                         llm.stream_completed | llm.error_occurred |
│                         content_safety.blocked | import.analysis_confirmed | ...
│                         （完整目录见 eventstore-spec.md §4，约 45 种 kind）
├── kind_version        # int，该 kind 的 schema 版本号（用于演进 + versioned deserializer）
├── actor_type          # system | user | director | writer | reviewer | graphbuilder | stylist
├── actor_id            # uuid，具体 actor 的 ID（user.id 或 agent_run.id）
├── entity_ref          # jsonb ({ kind, id })
├── payload             # jsonb（写入前 zod 校验，详见 eventstore-spec.md §6）
├── cause_event_id (FK → event_store, nullable)   # 事件因果链
├── git_ref             # 正文 commit SHA（如适用，与 chapters.git_ref 对齐）
├── trace_id            # 关联同一用户操作的多个事件
├── created_at
-- Phase 1 单表，不分区（详见 eventstore-spec.md §7.3 / §10.1-§10.2）。分区触发阈值：表行数 > 50M 时切 HASH(tenant_id, 64) 分区
-- 行级 RLS policy：USING / WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)

snapshots               # EventStore 按需快照（就近快照 + 后续事件重放）
├── id (PK)
├── tenant_id (FK)              # 多租户行级 RLS 隔离
├── project_id (FK)
├── entity_ref          # jsonb
├── entity_ref_hash     # 规范化 entity_ref 后的稳定 hash，用于索引 / 唯一约束
├── at_event_id (FK → event_store)  # 快照对应的事件时间点
├── state               # jsonb (该时间点的完整状态)
├── snapshot_version    # int，快照 schema 版本（独立于事件版本演进）
├── created_at
```

`review_reports` 是审核事实历史，不是可被 wire mapper 或用户决策回写的状态行。数据库只允许
插入新报告与改变 `deleted_at`；`reviewed_chapter_revision` / `reviewed_git_ref` / conclusion /
recommendation / issues / signals / `created_at` 一旦插入不可改写。`tenant_id + project_id + chapter_id`
通过复合外键同时证明归属，不得仅依赖调用方过滤或单列 `chapter_id` 外键阻止同租户串项目。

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

conversations           # Director 持久主会话；M1 每项目恰好一条
├── id (PK，服务端 UUIDv7)
├── tenant_id (FK)
├── project_id (FK → projects)
├── revision            # integer，从 0 起；每成功追加一条消息原子 +1，是持久化 fencing 版本
├── last_message_id     # FK → conversation_messages.id，空会话为 null
├── context_snapshot    # jsonb (最近一次装配结果摘要；不能替代按 anchor 重装)
├── created_at / updated_at

conversation_messages   # 主会话消息行；不用 JSONB 数组承载唯一性、配对和 cursor
├── id (PK，UUIDv7)      # user 行必须等于请求 client_message_id；Director 行由服务端生成
├── tenant_id (FK)
├── project_id (FK → projects)
├── conversation_id     # 与 tenant_id/project_id 组成复合 FK → conversations，禁止跨项目挂消息
├── sequence            # integer；等于该消息提交后的 conversations.revision
├── role                # conversation_message_role enum：user | director
├── content             # text；对话正文只在业务表保存
├── task_id             # UUIDv7；同一 user/director 配对共享同一 Director task
├── reply_to_message_id # 与 tenant/project/conversation 组成复合 FK → conversation_messages；user 必须 null，director 必须指向同 task user
├── created_at

inspirations            # M3 账号级灵感集的原始字段提案，详见 ../../frontend/pwa-offline.md §6
├── id (PK)              # UUIDv7（客户端生成，全局唯一）
├── project_id (FK，nullable)   # 散记可不绑定项目
├── content              # text，自由文本
├── tags                 # jsonb
├── device_id            # text，设备指纹（用于跨端追溯）
├── client_updated_at    # timestamptz，客户端本地修改时间，仅作同设备排序 / UI 辅助弱信号，不参与安全、审计、计费或跨设备强判定
├── revision             # int，行级乐观锁（W+ 方案，§8.8）
├── created_at / updated_at  # timestamptz，服务端权威时间戳
```

**M1 主会话与消息不变量**：API 始终按 `project_id` 寻址，不接受客户端选择 `conversation_id`。新项目必须在创建
`projects` / 默认卷的同一 PG 事务内创建一条服务端生成的主 `conversations` 行；#132 的 forward migration 为既有项目
补齐缺失行，并在加唯一约束前对多行脏数据 fail loud，禁止猜测合并 transcript。数据库
`unique(tenant_id, project_id)` 保证一个项目不能出现第二条持久主会话；#137 的 ephemeral 旁路线程不写这两张表。

`DirectorMessageCreateRequest.client_message_id` 是 user message 的权威 `id`，因此由主键全局去重；GET 仍显式回传
`client_message_id=id` 供 optimistic UI 对账。Director reply 使用幂等 `operation_context` 首次冻结的服务端 ID，并以
`task_id + reply_to_message_id` 与 user 行配对。角色 CHECK、同 conversation 内 `(task_id, role)` 唯一约束和 Director
`reply_to_message_id` partial unique 共同保证“一条 user 最多一条 Director 回复”；Repository 还必须验证 reply 目标为
同 tenant/project/conversation、同 task 的 user 行，不能只相信 FK 存在。

每次消息追加都在同一事务内推进 `conversations.revision`、更新 `last_message_id`、插入
`conversation_messages(sequence=新 revision)` 并追加 `conversation.message_added`。Director 最终回复额外以
`revision == anchor.sequence AND last_message_id == anchor.id` 做 CAS，并在同一事务复核项目仍为 `INSPIRATION`；CAS
失败不得插入回复。这样 Valkey lease 过期后的旧 holder 即使迟到，也不能越过持久化 fence 形成乱序双写。

**Director 委托增量。** 按[确认协议 §10.1](../api/m1-api-contract.md)扩展主会话，保留原始序号和配对。

- `conversation_messages` 新增 `workspace_context jsonb`（user 行的规范动作、范围、阶段和来源引用）及 `proposal jsonb`
  （director 行的结构候选或写作请求引用）。两者均带格式版本，按角色约束。旧行均为 NULL，不根据正文猜测或回填。
- 增加 `director_writings`，主键 `id`，持有租户、发起者、项目、章节、主会话回复和唯一 `writer_task_id`。租户与项目复合关联，
  同一回复最多一条。保存动作、受控的候选计划、来源版本、状态、认领代次与租约到期、脱敏失败码、创建和更新时间。
  交回时有执行权且检查合格的完整 `text` 是不可变结果。就绪可采纳或仅因稿件变化失效可对照时才能读取，不进入工作稿恢复、正式版本、消息列表或审计日志。
  对同一发起者和可见作品执行 RLS 及服务端校验。按状态与到期时间索引待恢复项。按请求、任务、每次实际尝试分别核实，未知外呼不能因租约过期再次执行。
- 任务类型增加 `director_planning`、`writer_proposal`。迁移需同步计量、事件校验、严格旧客户端兼容和任务恢复。
  作者首稿复用现有章节与草稿列，已知来源允许空 Git 引用，不增加第二份活动工作稿。

#### 1.4.1 #137 Director ephemeral 旁路线程（Valkey，不建 PG 表）

旁路线程不是第二条 `conversations`：PostgreSQL、EventStore 与 `idempotency_keys` 均不得保存 question/answer、active
input 或完整 prompt。共享 Valkey 是正文唯一 owner，M1 使用以下带版本前缀 key；所有 key 都含 `tenant_id`，因为 Valkey
没有 RLS：

```text
nm:v1:director-side:meta:{tenant_id}:{side_thread_id}
  immutable owner/project/conversation/anchor identity + anchor_snapshot_hash
  created_at / hard_expires_at / tombstone status；绝不含问答正文

nm:v1:director-side:state:{tenant_id}:{side_thread_id}
  revision / messages[] / operations[] / active_turn / last_activity_at / expires_at
  问答正文唯一副本；idle TTL 30m，且不得超过 meta hard TTL 2h

nm:v1:director-side:open:{tenant_id}:{conversation_id}
  side_thread_id + owner_user_id；与 state 同 TTL，保证每条主 conversation 最多一个 open side

nm:v1:lease:director-side:{tenant_id}:{side_thread_id}
  当前 attempt owner_token；TTL 30s / 10s renew，只协调 side 内串行与关闭取消
```

`meta` 固定包含 `tenant_id / owner_user_id / project_id / conversation_id / anchor_message_id / anchor_sequence`，以及
`anchor_snapshot_hash / created_at / hard_expires_at / status`；`state` 固定包含：

- `revision`：从 0 起，每发布一组成功 pair 加 1；`messages` 必须恰有 `revision * 2` 条、sequence 从 1 连续递增，最多
  8 pair；
- `operations`：最多 8 个不同 `client_message_id`，每项保存 canonical request hash、attempt count、状态、冻结错误或
  成功 message IDs；blocked snapshot 可按内容安全幂等契约短期保存，不能复制进 PG；
- `active_turn`：至多一个，安全扫描通过后才可含 user content；同时保存
  `client_message_id / task_id / director_message_id`，以及 `attempt_no / owner_token / expected_revision / started_at`；
- `expires_at = min(last_activity_at + 30m, hard_expires_at)`。GET 不改变 last_activity；PUT create、logical operation
  claim/reclaim 和成功 pair publish 才刷新。

创建/重放、claim、freeze failure、publish、close 与 stale-pointer cleanup 必须各由单条 Lua `EVAL` 同时校验/修改相关 key，
不能用多条 GET/SET 在 API 进程里拼原子性。创建脚本先清理 `open` 指向但 `state` 已不存在的 stale pointer；若另一个有效
state 仍 open，返回 `director.side_thread_already_open`。同 owner 的 path ID 被不同 project/anchor envelope 复用返回 ID
conflict；owner 不同或 meta 相同但 state 已消失统一返回 side-thread not-found，禁止泄漏或 PUT 复活。

close 脚本先删除 state 正文与 open pointer、使 active lease 失权，再把 meta 改为不含正文的 tombstone 并保留到 hard
TTL。Valkey 配置为 `noeviction + appendonly no + save ""`：API 进程重启通常可继续读外部 Store，但 Valkey 重启/数据丢失
必然使旁路不可恢复；服务端只能返回 `director.side_thread_not_found`，不得从主消息、usage 或 audit 猜测重建。持久层只
保留 `agent.task_* / llm.* / llm_usage_events` 的脱敏关联字段，详见 `eventstore-spec.md §4.5`。

## 2. Apache AGE 图 schema

在同一 PostgreSQL 实例内开启 AGE 扩展，建立单张项目级图（或按 project_id 分图）。节点与边定义：

> **多租户安全硬约束**（2026-05-28 review 后新增）：AGE 内部表（`ag_catalog.ag_label_*`）是 PG 系统表，**不在 §7 RLS policy 作用域内**。要求：
>
> ① **所有 AGE 节点 properties 必须冗余 `tenant_id`（uuid）和 `project_id`（uuid）字段**；写入节点时由 `KnowledgeGraphService` 强制注入，业务代码不暴露 setProperty。
>
> ② **所有 Cypher 查询必须以 `WHERE n.tenant_id = $tenant_id` 起头**；`KnowledgeGraphService` 内部封装 wrapper，禁止业务代码或其它 service 直接构造 raw Cypher。详见 `repository-and-transaction-contract.md §9` raw SQL 白名单。
>
> ③ **节点 / 边的写入与 PG 事实表写入必须在同一 `withTenantTransaction` 事务内**（详见 `eventstore-spec.md §7.1` 写入归属），否则会出现 PG 落了节点 / AGE 没落（或反之）的双写不一致。
>
> ④ Phase 2 多人协作启用 project-level RLS 后，AGE 节点同样需要冗余 `project_id` 并在 Cypher 上强制 filter。
>
> 这条约束的存在是因为 AGE 把图数据存在 `ag_catalog` 内部 schema 里，PG `CREATE POLICY ... ON ag_catalog.ag_label_*` 不会生效；如果 service 单点写错 / 忘记 filter，就会跨租户读到其它租户的图谱。RLS 在 PG 业务表上是"硬兜底"，在 AGE 上是**没有兜底**——只能由应用层显式纪律保证。

**节点标签**（与 §12.1 的事实表一一对应，通过主键互相引用，properties 含 `tenant_id` / `project_id` 冗余字段）：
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

**租户隔离落地骨架**（service 内部）：

```typescript
class KnowledgeGraphService {
  // 唯一对外 cypher 入口；业务代码禁止绕过它直接执行 Cypher
  private async cypher(query: string, params: Record<string, unknown>): Promise<Row[]> {
    const { tenantId, projectId } = getTenantContext();           // 从 AsyncLocalStorage 取
    // 静态校验（启动期 + lint）：query 必须含 "n.tenant_id = $tenant_id"
    assertTenantFilter(query);                                    // 缺失 → throw（启动期 fail-fast）
    return ageDriver.execute(query, { ...params, tenant_id: tenantId, project_id: projectId });
  }

  // 写入节点必走 createNode，自动注入 tenant_id / project_id
  async createCharacter(input: CharacterInput): Promise<Character> {
    return withTenantTransaction(async (tx) => {
      await tx.execute(/* INSERT into PG characters table */);
      await this.cypher(
        `MATCH (n:Character {tenant_id: $tenant_id, project_id: $project_id})
         WHERE n.tenant_id = $tenant_id  -- 形式化校验通过
         CREATE ... RETURN n`,
        { ... }
      );
      await eventStore.append({ kind: 'graph.entity_created', ... });
    });
  }
}
```

**禁止反模式**：业务 handler / 其它 service / Agent 工具直接调 `ageDriver.execute(...)` 或拼 Cypher 字符串绕过 `KnowledgeGraphService.cypher` —— 这是单点泄漏的唯一可能路径。`ageDriver` 作为底层依赖只在 `infra/graph/` 内部可见，业务层不能 import。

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

> **适用边界。** 下方为现行物理存储契约。[章节编排 #357](../../frontend/editor-and-author-mode.md)要求稳定章节身份、有效目录顺序与显示编号分开。不同卷可显示相同章号，改号不能复用旧路径或改变历史引用。已有章的细纲和迟到建议跟随原章。未建章的计划需要独立归属，明确关联后才随章移动，禁止按显示位置自动绑定。存储与目录的迁移依据见 §8。

- #424 迁移 0029 保留同作品内全量唯一的 `chapter_number`（含软删除）。库内生成并持久化 `file_path`，按已有写入实现固定为 `chapters/v01/ch{内部章号，至少三位}.md`，长号不截断。正文、历史与取材直接取该列。目标卷和显示号都不改变旧文件。目录示意里的其他卷目录仅供布局参考。
- `chapters.id`、租户、作品、内部章号不可改。禁止物理移除后复用。历史版本按这本书的租户、作品、原章联合约束。升级遇到错配会回滚，已变更目录拒绝有损降级。
- `chapters.git_ref` 字段保存当前正文对应的 commit SHA
- 版本历史 = `git log`；版本对比 = `git diff`
- TypeScript 端通过 `simple-git` 或 `isomorphic-git` 封装操作
- **git 操作对用户完全不可见**——所有 git lifecycle（init / commit / tag / branch / clone）由系统封装；用户视角只有"保存版本 / 版本历史 / 回退"等业务概念
- §9.1 的"必须可直接获取原始文本"约束由 §9.5 导出能力（M1 的 Markdown、TXT 和创作资料 ZIP，后续的项目恢复包与 DOCX）满足，不依赖用户 git clone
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
  reviewed_chapter_revision
  reviewed_git_ref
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
  stream_id
  stream_revision
  kind
  entity_ref : jsonb
  cause_event_id FK
  git_ref
}

class snapshots {
  id PK
  entity_ref : jsonb
  entity_ref_hash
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
chapters "1" --> "*" review_reports
chapters "1" --> "0..1" graph_pending_patches
story_arcs "1" --> "*" chapters
event_store "1" <-- "*" snapshots : at_event_id
event_store "1" <-- "*" event_store : cause_event_id
@enduml
```

图谱实体（`characters / plotlines / foreshadowings / ...`）不画在 ERD 里——它们之间的关系主体在 AGE 图而非 PG 外键。

## 5. 建模原则

- **实体独立可寻址**：一对多关系优先独立表；任何需要被证据指针引用的实体必须有稳定主键
- **UUIDv7 应用层生成**：所有主键默认使用 UUIDv7，PostgreSQL 字段类型统一为标准 `uuid`，不依赖数据库 UUIDv7 扩展。后端通过统一 `createUuidV7()` 生成服务端 ID；前端仅在离线 / 幂等场景生成 UUIDv7（如 `inspirations.id`、`draft_session_id`、`DirectorMessageCreateRequest.client_message_id`、`Idempotency-Key`）。TypeScript 中所有业务 ID 使用 branded type，避免 `project_id` / `chapter_id` / `tenant_id` 等跨域混用。
- **幂等真相源落 PG**：所有带 `Idempotency-Key` 的写请求在进入业务副作用前写入 `idempotency_keys`，唯一作用域为 `(tenant_id, user_id, operation_type, idempotency_key)`。key 是客户端重放保护号，`request_hash` 是服务端按 `operation_type + command_input` 计算的参数 checksum；同 key 不同 hash 必须拒绝。Valkey 只能做短期加速缓存，不能作为幂等真相源。`operation_type` 列刻意是 `text + shape CHECK` 而非 PG enum，便于向前演进；当前应用允许的精确语义闭集唯一由 `repository-and-transaction-contract.md §8` 指向的 `packages/shared/src/idempotency.ts` 定义，业务 migration/feature 不复制枚举。
- **跨副作用恢复上下文不可变（#73）**：仅当一次操作需要在副作用前冻结执行身份或不可重建输入、且 retryable reclaim 必须复用首次值时，才写 `operation_context`。该列只收严格版本化 JSON object，不得放用户 body、章节正文、cookie、token 或 provider key；首次 `begin` 插入后，reclaim / markSucceeded / markFailed 均不得改写或清空。`project.create` v1 固定为 `{ v:1, project_id, default_volume_id }`，`git_repo_path` 始终由其中的 `project_id` 推导；`director.message.create` v1 固定为 `{ v:1, conversation_id, user_message_id, director_message_id, task_id }`，其中 `user_message_id` 必须等于已进入 request hash 的 `client_message_id`。历史 succeeded/final 行可在 context 为空时照常 replay；processing/failed_retryable 行若缺少或损坏本 operation 所需 context，必须 fail closed 为可观测的 final `system.unknown`，不得重新生成身份后继续副作用。
- **恢复上下文字节上限**：以 PostgreSQL `octet_length(operation_context::text)` 计量，默认上限 4 KiB。仅 `chapter.publish` / `chapter.revert` 携带对象型 `review_basis` 时整个上下文可达 3 MiB，移除基线后的身份字段仍限 4 KiB。该空间容纳 20,000 字符细纲的 JSON 转义、32/16 KiB 两个 Rule 对象中科学计数值的十进制展开，以及完整意图 ID。应用层字段上限见 `FrozenReviewBasisV1`。降级到 4 KiB 前须检查既有快照，超限时回滚迁移失败并保留原值。
- **幂等终态不可逆（#94）**：Repository 的成功 / 失败落点只能以 CAS 从 `processing` 转移到 `succeeded` / `failed_retryable` / `failed_final`；`succeeded` 与 `failed_final` 一旦提交不可被迟到的 tx2、tx3 或 reclaim 覆盖。tx2 commit 结果不明确时，失败 CAS 未命中必须在同一事务重读终态并 replay，不能把连接异常等同于回滚。历史上已被降级成 `failed_retryable`、但 `operation_context` 对应业务结果实际存在的记录不做批量猜测迁移；仅在同 key retry 时严格验证项目、默认卷和创建事件后补回成功，任何不匹配均 fail closed 并交人工对账。
- **有限集合字段使用 PostgreSQL enum**：状态、角色、阶段、任务类型等有限集合字段统一使用 PostgreSQL enum，而不是裸 `text`。这让数据库像 C/C++ enum 一样在持久化层直接拒绝非法值。TypeScript / zod enum 与 PostgreSQL enum 必须双向对齐；migration 中新增 enum value 必须显式写 `ALTER TYPE ... ADD VALUE`，不得直接改旧值或删除旧值。注意：enum 只保证“值合法”，不保证“状态迁移合法”；章节 / 项目等状态流转仍必须在 service 层用显式 transition function 校验。
- **字段类型规范**：服务端权威时间统一 `timestamptz` 且由服务端生成；客户端时间字段必须带 `client_` 前缀，只能作为同设备排序、UI 提示和排障弱信号，不参与安全、审计、计费、quota reset、EventStore 顺序或跨设备强判定。金额 / 成本禁止 float，统一用 `*_microunits bigint` + `currency_code` enum（Phase 1 默认 `CNY`）；token / bytes / count 用 `bigint`；revision 通常用 `integer not null default 1`，唯一例外是空主 conversation 的消息计数 revision 从 0 起；配置类 JSONB 默认 `{}`，列表类 JSONB 默认 `[]`；创作文本默认 `text`，只有 username / email / git_ref 等硬边界字段使用 `varchar(n)`；boolean 必须 `not null` 并给默认值。
- **删除策略默认 soft delete**：凡与 Gitea 正文版本、项目结构、审核报告、图谱事实、EventStore 因果链有关的数据，Phase 1 一律不 cascade 物理删除；删除只写 `deleted_at timestamptz` 或 status 标记，并追加 EventStore 事件。`projects` / `chapters` / `outlines` / `rules` / `volumes` / `conversations` / `conversation_messages` / 图谱事实表 / `review_reports` / `graph_pending_patches` / `extension_agent_configs` 默认保留。`event_store` 永不删除。Gitea repo Phase 1 不删除。恢复项目 / 回撤章节正文必须事件化：更新 `deleted_at` 或 `chapters.git_ref` 的同时写 `project.restored` / `chapter.reverted` 等事件。
- **外键删除语义**：soft delete 不会制造野指针，被删除行的主键和外键关系仍然存在，只是普通业务查询默认过滤 `deleted_at is null`。核心业务外键默认 `ON DELETE RESTRICT` / `NO ACTION`，禁止用户请求直接触发 `ON DELETE CASCADE`。未来如需 hard purge，必须先设计独立后台清理任务：确认无运行中任务、无恢复窗口、无审计 / 计费 / 法务保留要求后，按“附属数据 → 主体数据 → Gitea repo / 附件 / 缓存”的顺序物理清理；EventStore 至少保留元数据或脱敏审计记录。
- **JSONB 承载半结构化**：大纲节点的自由文本、风格配置、置信度/证据指针等用 JSONB 灵活承载；但**强约束字段**（外键、状态枚举、时间戳）仍用原生列以利索引与查询优化
- **ORM + SQL 边界**：Phase 1 选用 Drizzle ORM + drizzle-kit 作为默认数据访问与 migration 工具；常规关系表 CRUD、schema 定义、migration、类型派生统一走 Drizzle。AGE Cypher、多租户 RLS session setup（如 `SET LOCAL app.tenant_id`）和少量 Drizzle 无法清晰表达的 PostgreSQL 特性，允许使用受控 raw SQL，但只能封装在 `infra/db`、Repository 或 `KnowledgeGraphService` 等白名单模块中；业务 handler、Agent 和普通 service 不得直接拼写 raw SQL。业务层统一调用 typed Repository / Service 方法，不感知底层是 Drizzle 还是 raw SQL。
- **关系查询走 service 层**：Knowledge Graph Service 内部选 SQL 还是 Cypher 对业务透明；业务代码不直接写 Cypher 或跨表 join
- **正文走 git，结构化走 EventStore**：两者通过 `git_ref` 对齐，不造第二套版本系统
- **事件不可变 + 按需快照**：EventStore 是版本的单一真相源；快照只是性能优化层
- **保留必要文本空间**：长篇结构化不是目的，是为 LLM 决策提供基线；避免过度结构化伤害创作自由

## 6. M1 索引与唯一约束

索引按真实访问路径建立，不因为字段存在就建索引。索引可以理解成数据库维护的“目录项”：读取更快，但写入时也要更新目录，所以 M1 只建列表、详情、冲突检测、事件回放和后台任务扫描明确需要的索引。

### 6.1 全局规则

- 多租户业务表索引默认以 `tenant_id` 开头，配合 RLS 先缩小扫描范围。
- soft delete 表的唯一约束使用 partial unique index：`unique (...) where deleted_at is null`，只约束未删除数据。
- cursor pagination 默认使用 `(tenant_id, updated_at desc, id desc)`；append-only 表默认使用 `(tenant_id, created_at desc, id desc)`。`conversation_messages` 的业务顺序由 conversation revision 决定，明确例外为 `(tenant_id, project_id, conversation_id, sequence desc, id desc)`。
- `revision` 不单独建索引；乐观锁更新走 `where id = ? and revision = ?`，主键先定位单行，`revision` 只负责单行内版本校验。
- M1 以 B-tree 索引为主。JSONB GIN / 全文索引暂缓，等搜索、报表或图谱查询有真实压力后按查询计划补充。

### 6.2 约束清单

| 表 | M1 索引 / 唯一约束 | 说明 |
|---|---|---|
| `users` | `unique(email)` | 账号生命周期交给 NextAuth / Auth.js；M1 不维护 username / password_hash。 |
| `accounts` | `unique(provider, provider_account_id)`；`index(user_id)` | NextAuth / Auth.js adapter 通过 provider 身份反查用户。 |
| `sessions` | `unique(session_token)`；`index(user_id)`；`index(expires)` | NextAuth / Auth.js session 查询与过期清理。 |
| `verification_tokens` | `unique(token)`；`unique(identifier, token)` | NextAuth / Auth.js 邮件或 magic link provider 需要。 |
| `tenant_members` | `primary key (tenant_id, user_id)`；`index(user_id, tenant_id)` | 支持查租户成员，也支持反查用户属于哪些租户。 |
| `llm_usage_events` | `index(tenant_id, user_id, period_month, occurred_at desc, id desc)`；`index(tenant_id, project_id, period_month, occurred_at desc, id desc)`；`index(tenant_id, trace_id, occurred_at desc)`；`index(tenant_id, task_id, chapter_id, occurred_at, id)` | 用量流水是计量真相源，按用户 / 项目 / trace 排查和重算；Writer 按 task + chapter 稳定恢复完整 usage journal。 |
| `quota_monthly_buckets` | `unique index on (tenant_id, user_id, scope, period_month, coalesce(project_id, '00000000-0000-0000-0000-000000000000'))` | 同一用户或项目同一月只有一条聚合缓存；可由 `llm_usage_events` 重算。 |
| `idempotency_keys` | `unique(tenant_id, user_id, operation_type, idempotency_key)`；`index(tenant_id, user_id, status, updated_at desc)`；`index(expires_at)` | 支持写请求 replay、processing 并发检测和 TTL 清理；`request_hash` 用于拒绝同 key 不同 body。 |
| `projects` | `index(tenant_id, updated_at desc, id desc) where deleted_at is null`；`index(tenant_id, status, updated_at desc, id desc) where deleted_at is null`；`unique(tenant_id, title) where deleted_at is null`；`unique(git_repo_path)`；未来如加 `slug`，加 `unique(tenant_id, slug) where deleted_at is null` | 同一租户下未删除项目标题不允许重复；标题写入前必须 `trim`，软删除项目不继续占用标题。`git_repo_path` 全局唯一，确保一个项目只绑定一个 Gitea 仓库路径。 |
| `outlines` | `unique(tenant_id, project_id, id)`；`index(tenant_id, project_id, parent_id, order_index, id) where deleted_at is null`；`unique nulls not distinct(tenant_id, project_id, parent_id, order_index) where deleted_at is null`；复合自 FK `(tenant_id, project_id, parent_id) → outlines(tenant_id, project_id, id)` | 同一父节点下排序不能撞车，根层 NULL 同样唯一；复合 FK 从结构上禁止跨项目挂父节点；同级标题允许重复。 |
| `volumes` | `unique(tenant_id, project_id, volume_number) where deleted_at is null`；`unique(tenant_id, project_id, id)`（供同项目复合 FK） | 同一项目内卷号唯一；active `volume_number=1` 是项目默认卷。partial unique 索引同时承载默认卷与按卷号查询，不再维护列、顺序和谓词完全相同的普通索引。 |
| `rules` | `unique(tenant_id, project_id, volume_id, chapter_number) where deleted_at is null`；`index(tenant_id, project_id, chapter_number, id) where deleted_at is null`；`index(tenant_id, project_id, volume_id, chapter_number, id) where deleted_at is null` | 卷内同一原位置只建一份活动计划。两个索引分别支持全项目与按卷的 keyset 列表。 |
| `chapters` | `unique(tenant_id, project_id, chapter_number)`（**全量、含软删行**，code review #2：chapter_number 永不复用，使按号拼的 git 文件路径稳定、且 rules↔chapter_number 关联不被软删复用号串台）；`unique(tenant_id, project_id, id)`（供 review report 同项目复合 FK）；`index(tenant_id, project_id, status, chapter_number) where deleted_at is null`；`index(tenant_id, project_id, volume_id, chapter_number) where deleted_at is null`；`index(tenant_id, project_id, draft_updated_at desc, id desc) where draft_content_temp is not null and deleted_at is null` | 支持章节号唯一（永不复用）、按状态筛选、卷内排序、恢复未提交草稿，并从结构上阻止审核报告串接同租户另一项目的章节。 |
| `characters` / `locations` / `items` / `factions` | `unique(tenant_id, project_id, name) where deleted_at is null`；`index(tenant_id, project_id, name) where deleted_at is null` | 强命名实体在同一项目内不允许同名，降低图谱合并歧义。 |
| `plotlines` | `index(tenant_id, project_id, type) where deleted_at is null` | 叙事线按类型筛选，不按名称唯一。 |
| `world_rules` / `power_systems` | `index(tenant_id, project_id, name) where deleted_at is null`；是否唯一由具体字段语义决定 | 世界规则和力量体系可能需要人工合并或改名，M1 先不强行统一为唯一。 |
| `plot_events` | `index(tenant_id, project_id, chapter_id) where deleted_at is null`；`index(tenant_id, project_id, primary_plotline_id) where deleted_at is null` | 支持章节事件列表和按叙事线查事件。 |
| `foreshadowings` | `index(tenant_id, project_id, status) where deleted_at is null`；`index(tenant_id, setup_event_id) where deleted_at is null`；`index(tenant_id, payoff_event_id) where deleted_at is null` | 伏笔常按状态、埋设事件、兑现事件追踪，不按标题唯一。 |
| `review_reports` | `index(tenant_id, project_id, chapter_id, created_at desc, id desc)`；`index(tenant_id, project_id, reviewed_rule_id, reviewed_rule_revision)` | 每章可保留多份审核历史；Rule/intent 基线与 reviewed git ref 一起冻结。 |
| `graph_pending_patches` | `index(tenant_id, project_id, status, created_at desc, id desc)`；`index(tenant_id, project_id, chapter_id, status)` | 支持后台扫描 pending patch 和章节页展示待处理图谱增量。[规划和无同次报告的候选](../agents/graphbuilder-spec.md)所需的来源、版本及作者采纳范围尚待确认，不能以章节外键代替核对。 |
| `event_store` | `primary key(event_id)`；`unique(tenant_id, project_id, stream_id, stream_revision)`；`index(tenant_id, project_id, created_at desc, event_id desc)`；`index(tenant_id, project_id, kind, created_at desc, event_id desc)`；`index(kind, created_at, event_id)`（system auto-review scan）；`index(tenant_id, cause_event_id)`；`index(tenant_id, trace_id, created_at desc)` | EventStore 是审计和 replay 底座；同一 stream 的 revision 不能重复，system scan 只枚举 durable intent 后再回 tenant transaction。 |
| `event_store` 章节历史检索 | 只读生成列 `chapter_stream_key` 保存章节物理流的归一化名称；部分索引 `index(tenant_id, chapter_stream_key) where chapter_stream_key is not null` | 在租户 RLS 内定位章节规范流和大小写不同的历史物理流；不改变原始流名或 revision 身份。新增存储生成列会持表锁并重写既有行，升级应选择合适的维护窗口。 |
| `event_store` 审核请求检索 | 0020 添加只读生成列 `review_stream_key`、`review_entity_key`、`review_payload_key`。部分索引分别使用租户与流键、租户与项目及实体键、租户与项目及载荷键 | 仅存储可匹配章节标识长度的归一化归属提示，原始事件保留完整内容。普通角色仍按原表 RLS 读取。 |
| `auto_review_scan_workset` | `primary key(request_id)`；`index(created_at, request_id)`；`request_id` 引用 `event_store`；包含 `tenant_id`、请求时间与变更代次 | 自动审核候选的可重建派生工作集。事件追加同事务标记候选，合法结算经租户事务复核后按代次移除，损坏事实保留供扫描诊断。完整规则见 `../services/auto-review-spec.md §6.1.1`。 |
| `legacy_review_unresolved` | `primary key(chapter_id)`；复合 FK `(tenant_id, project_id, chapter_id)` 引用章节 | 历史审核依据缺失标记；只读匹配原 revision 和可空 Git ref，详见 `../services/auto-review-spec.md §4.1`。 |
| `snapshots` | `unique(tenant_id, project_id, entity_ref_hash, snapshot_version, at_event_id)`；`index(tenant_id, project_id, entity_ref_hash, created_at desc)` | `entity_ref` 是 JSONB，唯一约束使用规范化 JSON 后的稳定 hash。 |
| `story_arcs` | `index(tenant_id, project_id)`；如范围查询成为热点，再加 `gist(chapter_range)` 或启用 `btree_gist` 后建组合 GiST | 支持按章节范围查 story arc；M1 先不为低频范围查询引入额外扩展。 |
| `conversations` | `unique(tenant_id, project_id)`；`unique(tenant_id, project_id, id)`（供消息复合 FK） | M1 每项目恰好一个服务端主会话；API 不接受客户端选择 conversation。`revision` 从 0 起按消息单调递增，CAS 先由主键定位单行，无需为 revision 另建索引。 |
| `conversation_messages` | `unique(tenant_id, project_id, conversation_id, id)`（供同会话 reply 复合 FK）；`unique(tenant_id, project_id, conversation_id, sequence)`；`unique(tenant_id, project_id, conversation_id, task_id, role)`；`unique(tenant_id, project_id, conversation_id, reply_to_message_id) where role='director'`；`index(tenant_id, project_id, conversation_id, sequence desc, id desc)` | 主键去重 client message；复合 FK 阻止跨 tenant/project/conversation reply；每个 task 最多一条 user 与一条 Director 消息，每条 user 最多被回复一次；sequence 支持稳定 anchor 与 keyset。 |
| `inspirations` | `index(tenant_id, project_id, updated_at desc, id desc)`；`index(tenant_id, updated_at desc, id desc)`；`index(tenant_id, device_id, updated_at desc, id desc)` | 支持项目内灵感、全部灵感、跨端同步排障。 |
| `extension_agent_configs` | `unique(tenant_id, project_id, extension_id, extension_point) where deleted_at is null`；`index(tenant_id, project_id, extension_point, priority) where deleted_at is null` | 同一项目同一扩展点同一扩展只配置一次，执行时按 priority 排序。 |

`volumes_tenant_project_number_active_idx` 是 active 卷号唯一约束，也是
`tenant_id + project_id + volume_number + deleted_at IS NULL` 查询的唯一访问路径。前向迁移 `0006` 只删除
`0003` 曾同时创建、但不增加任何查询能力的 `volumes_tenant_project_number_idx`；不得改写已应用的 `0003`，
回滚 `0006` 时才恢复该普通索引。

## 7. M1 RLS policy 应用清单

RLS（Row-Level Security）是数据库层的“兜底权限检查”。后端业务代码仍然必须显式校验权限，但即使某条 SQL 忘了带 `tenant_id` 条件，PostgreSQL 也会在执行计划里自动追加租户过滤，避免跨租户读写。

### 7.1 请求内 session 设置

所有普通 API request 必须在 Repository 事务边界设置 RLS session 变量：

```sql
BEGIN;
SET LOCAL app.tenant_id = '<tenant_id>';
SET LOCAL app.user_id = '<user_id>';
-- 后续 SELECT / INSERT / UPDATE / DELETE
COMMIT;
```

`SET LOCAL` 只在当前事务内有效，像函数栈里的临时变量，事务结束后自动清空，不会污染连接池里的下一次请求。禁止在业务 handler、Agent 或普通 service 中直接拼写这些 SQL；它们只能由 `infra/db` 的事务 helper 统一设置。

### 7.2 默认 policy 模板

除特殊表外，所有带 `tenant_id` 的业务表默认使用同一个 tenant-level policy：

```sql
ALTER TABLE <table_name> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <table_name> FORCE ROW LEVEL SECURITY;

CREATE POLICY <table_name>_tenant_select ON <table_name>
  FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);

CREATE POLICY <table_name>_tenant_insert ON <table_name>
  FOR INSERT
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

CREATE POLICY <table_name>_tenant_update ON <table_name>
  FOR UPDATE
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

CREATE POLICY <table_name>_tenant_delete ON <table_name>
  FOR DELETE
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

`USING` 管“能不能看到 / 修改已有行”，`WITH CHECK` 管“能不能插入或改成这个租户”。`FORCE ROW LEVEL SECURITY` 用来避免表 owner 绕过 policy，migration / maintenance 必须使用单独的受控角色。

### 7.3 表级应用清单

| 表类别 | 表 | M1 RLS 策略 |
|---|---|---|
| 顶层身份 | `users` | 不启用 tenant RLS；登录阶段需要按 `email_normalized` / `username_normalized` 查用户。用户资料 API 必须在 service 层校验 `user_id`。 |
| 租户根表 | `tenants` | Phase 1 一用户一租户，普通 API 只能读取 / 更新当前 `tenant_id`。实现可使用专用 policy：`id = current_setting('app.tenant_id', true)::uuid`。 |
| 租户成员 | `tenant_members` | 启用 RLS：`tenant_id = app.tenant_id`。Phase 1 只写 owner；Phase 2 协作时在 service 层叠加 role 校验。 |
| 计费 / 配额 | `llm_usage_events` / `quota_monthly_buckets` | 启用 tenant RLS，并在 service 层校验 `user_id = app.user_id` 或后台计费 role。`llm_usage_events` 只追加不更新，`quota_monthly_buckets` 是可重算缓存。 |
| 幂等保护 | `idempotency_keys` | 启用默认 tenant policy，并在 Repository 层额外校验 `user_id = app.user_id`。同租户不同用户不能互相 replay。 |
| 项目主体 | `projects` | 启用默认 tenant policy。Phase 1 不做项目级成员 ACL；Phase 2 增加 project membership policy。 |
| 结构化写作对象 | `outlines` / `volumes` / `rules` / `chapters` / `story_arcs` / `conversations` / `conversation_messages` | 启用默认 tenant policy。项目归属、章节状态流转、revision 乐观锁与 conversation append CAS 仍由 Repository / Service 校验。 |
| 知识图谱事实表 | `characters` / `plot_events` / `plotlines` / `foreshadowings` / `conflicts` / `factions` / `locations` / `items` / `world_rules` / `power_systems` | 启用默认 tenant policy。AGE 图查询必须通过 Knowledge Graph Service，不能绕过 PG 侧 tenant 过滤。 |
| AGE 内部表 | `ag_catalog.*`（AGE 节点 / 边持久化） | **不在 RLS 范围**——AGE 把图数据存在 PG 系统表里，RLS policy 不生效。租户隔离全靠 `KnowledgeGraphService` 应用层兜底：节点 properties 冗余 `tenant_id` + 所有 Cypher 强制 `WHERE n.tenant_id = $tenant_id` filter（详见 §2 多租户安全硬约束）。`ag_catalog` 仅 `KnowledgeGraphService` 内部可访问，业务层禁止 import 底层 `ageDriver`。 |
| 审核与图谱 pending | `review_reports` / `graph_pending_patches` | 启用默认 tenant policy。后台 GraphBuilder / Reviewer 写入时也必须设置 `app.tenant_id`。 |
| 历史审核依据缺失 | `legacy_review_unresolved` | 启用并强制 tenant RLS；运行时 app/system 角色仅可读取，标记只由迁移管理事务写入。 |
| 事件与快照 | `event_store` / `snapshots` | 启用默认 tenant policy。EventStore append / replay / query 都必须在事务中设置 `app.tenant_id`。 |
| 灵感与离线同步 | `inspirations` | #347 要求核实当前登录用户及租户归属。未绑定作品的灵感仍仅属于本人。关联作品时也核实作者权限，不能只靠项目为空、项目编号或租户内可见判断。归属键、分类、归档、检索及同步冲突的数据契约待确认。 |
| 扩展 Agent 配置 | `extension_agent_configs` | 启用默认 tenant policy。启停扩展、模型覆盖、优先级调整必须同时走 service 层权限校验。 |
| 系统字典 / migration 元数据 | enum 类型、内部 schema version 表（**M1 已落地** `nm_meta.schema_migrations`，#36；runner 的 fail-closed 与往返语义见 [`deployment-and-operations.md`](../../cross-cutting/deployment-and-operations.md) §8） | 不启用 tenant RLS。只允许 migration / maintenance role（dev 下超级用户 `narrative`）访问。 |

### 7.4 角色与绕过边界

- `app_user`：普通 API 使用的 DB role，必须受 RLS 约束。
- `app_worker`：后台 worker 使用的 DB role，默认仍受 RLS 约束；处理某个租户任务前必须设置 `app.tenant_id`。
- `app_migrator`：migration 专用 role，可拥有 DDL 权限，不参与普通请求。
- `app_maintenance`：未来 hard purge、归档、修复工具专用 role。所有使用必须有运维任务记录和结构化日志。

**M1.A.05 落地映射**（把上面抽象角色收敛到 M1 实际建的两个 DB role + 两条运行时连接串）：

| 运行时连接 | DB role | 角色属性 | 用途 |
|---|---|---|---|
| `APP_DATABASE_URL` | `app_user` | `NOSUPERUSER NOBYPASSRLS` | 所有业务事务（`withTenantTransaction`），RLS 真生效 |
| `SYSTEM_DATABASE_URL` | `system_role` | `NOSUPERUSER BYPASSRLS` | 默认 tenant bootstrap / maintenance / 测试 fixture（`withSystemTransaction`），按 `user_id` 跨租户查建 |

- migration（`CREATE EXTENSION age` 等 DDL，需超级权限）由超级用户（dev 下 `narrative`）执行，**不**作为运行时连接；`app_user` / `system_role` 由 migration 创建并 GRANT 表权限。
- **启动硬断言**：app 池初始化时查 `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`，断言**两者皆 false**，否则抛错拒启动——把「业务连接绕过 RLS」从编码纪律变成开机即炸的物理门（超级用户 / BYPASSRLS 会让 `FORCE ROW LEVEL SECURITY` 形同虚设，跨租户隔离测试会假绿）。system 池对称断言 `rolbypassrls = true`，保证 bootstrap 能按 `user_id` 查 membership。

禁止业务 handler、Agent、普通 service 使用 `BYPASSRLS` role 或 `ALTER TABLE ... DISABLE ROW LEVEL SECURITY`。需要跨租户统计或维护时，必须走独立 maintenance job（M1 即 `system_role` + 运维脚本），并记录 `trace_id` / 操作人 / 任务原因。

### 7.5 Phase 2 扩展点

M1 只做 tenant-level RLS，先防跨租户泄漏。Phase 2 多人协作时再引入更细粒度的 project-level policy，例如：

```sql
EXISTS (
  SELECT 1
  FROM project_members pm
  WHERE pm.project_id = <table_name>.project_id
    AND pm.user_id = current_setting('app.user_id', true)::uuid
    AND pm.role IN ('owner', 'collaborator', 'read_only')
)
```

这条规则先不进入 M1 migration，避免把协作权限提前复杂化。



## 8. M1 原章、原稿与决定的存储契约

2026-12-16 确认。这里规定必须持久化的身份、关系和约束，前文表结构保留已交付基线。迁移随[各项验收](../../implementation-plan.md)实现。新增对象都绑定租户、作品和有权操作的作者，按 §7 执行行级隔离。外键、唯一性和读取同时校验相同归属。业务证据不能由日志或浏览器代替。

| 持久对象 | 身份与不变量 |
|---|---|
| 原章与目录 | `chapters.id` 不随位置变化。旧章号和文件路径作为不可复用的内部定位值保留。另存卷、相邻顺序、目录版本、显示策略和迁入原编号。显示号从目录计算。顺序参与、剧情归属、发生和揭晓位置独立。纯改号不推进剧情顺序版本。删除保留旧目标证据 |
| 计划与历史 | 未建章计划有独立身份。确认关联后才随原章移动，缺少对应证据保持待核。大纲、安排及预写的版本保留未改字段、上游版本、作者意图、原顺序、明确确认和待整理范围。迟到处理结果只结算对应版本 |
| 工作稿和快照 | 一份活动工作稿继续带 #329 的原始依据。`manuscript_snapshot_id` 指向不可改的准确原文、原章、草稿版本、当时章节版本和文件依据。留稿时间及用途独立于正文存储。按[历史留存](../../frontend/editor-and-author-mode.md)处理 30 天清理，仍有引用、手动留稿、重要操作前的原稿、活动及未同步稿一律保留 |
| 正式版本与作者决定 | 当前正式版明确关联 `chapter_versions.id`。按原章、当前准确版本和有效决定统一读取。决定追加记录作者、方式、依据、时间及失效事实，区分审后、自主和旧作确认。未换版可复用原版。同文恢复产生新版本时不复用批准，缺证留待核 |
| 受审原件与报告 | 同一请求只绑定一个受审对象。旧正式版保留准确版本和非空 `reviewed_git_ref`，新工作稿用 `manuscript_snapshot_id`，原文件引用只作来源。两分支互斥，禁止以 A 的文件证明检查了 B。冻结安排、创作意图、实际前情和请求归属。报告的不可改约束随两种原件迁移 |
| 审核与恢复 | 原请求、执行权、物理尝试、唯一业务终态和费用状态分开。重试有新任务和 `retry_of_request_id`，一个终局失败最多一个直接后继。取消进入结算判定、待处理索引及触发器。迟到结果只可作原请求证据，不能抢占当前适用报告 |
| 迁入与阅读 | 原件字节、编码、解码源文、分段区间、预览版本、原编号、目标身份及确认版本可回查。阅读授权绑定所选材料身份与代次。每次实际阅读另存准确版本、范围、覆盖、未读原因及费用授权。裁决保留争议双方与作者选择。缺章摘要不创建正文或虚构引用 |
| 来源与导出 | 仅关联曾采纳的建议与该次原稿。删除、改写或撤销不清除历史，也不跟踪最终有哪些字保留。导出持有有序材料、准确版本、范围、缺口和相应版本的采纳历史快照，不能用文件名猜目标。被覆盖的工作稿无可用快照时拒绝拼接 |
| 模型尝试 | 在外发前持久记录执行身份、原任务、授权上限、价格依据、月份及预留。每次物理尝试有唯一身份，与使用流水及待核状态关联。以[计量规范](../../cross-cutting/quota-billing.md)核对结算和释放，不能靠超时删除未决记录 |

升级需验证旧数据可读、错配归属拒绝、完整性约束、迁移往返和同一原件并发决定。旧记录没有充分证据时保留原文和旧回执，不从章号、最新报告、相同正文或 `APPROVED` 推断批准。当前读取和正式写入遵循[章节版本服务](../services/chapter-publish-spec.md)。

#427 的 0030 迁移沿用 `rules.id` 标识独立计划。调整按原位置防重的索引以保留不同卷的同号安排。`material_versions` 追加作者确认的关联原件，计划和原章用租户、作品复合外键校验，原章与计划各自只能有一次初始关联。记录双方版本、目录版本、原位置、完整约束与意图、操作者、追踪标识和时间。没有独立确认时保持未关联，旧号和建章断言不作回填依据。有跨卷同号或确认原件时阻止有损回退。

#507 的 0031 迁移用租户、作品、原章、文件和版本联合校验 `chapters.current_version_id`。旧写入先更换文件，再在同一事务登记新版本。恢复路径可复用已按同一租户、作品、原章和文件精确登记的唯一版本。没有对应登记时保留引用并待核。`chapter_decisions` 按准确版本追加审后、自主、旧作确认或指向指定决定的失效事实。旧审后决定只认[原事件链](eventstore-spec.md)中同一作者、版本、报告和同一事务的决定、状态变化与批准，缺证不补写。换版、同文恢复和查看历史都不复制批准。只有旧数据能无损重建指针和全部决定时才允许降级。

#432 的 0032 迁移把不可改的 `material_snapshots` 与按用途保留的 `material_points` 分开。同一作者、作品、材料、编辑版本与当时章节版本一致才可复用原件。相同文字不合并不同依据或留稿决定。正文快照 ID 即 `manuscript_snapshot_id`，随原件保留工作稿的最初依据、会话和已有的历史来源字段，有准确正式版时保留其版本及文件引用。大纲保留顺序及元数据，安排保留原位置、约束和意图。旧区间按 Unicode 码点兼容读取，证据不足标未知。替换、丢弃及后续采纳和恢复在同一事务中先保全，失败一起回滚。历史清单并列关联确认与各次留稿，读取仍按原作者和稳定材料身份隔离。已有留稿时拒绝有损降级。

#435 的 0033 迁移用 `material_stages` 记录作者当地的编辑日、留稿用途及服务端时点。和手留点共享准确原件，开写与收尾按材料和日期唯一。首份材料当天继续书写时转为起点。相对开写的每个 15 分钟边界保留当时已保存的最新变化，在下一次实际修改时固定先前仍有效的收尾，不因空闲补写。写入随原操作提交或回滚。仅剩临时收尾引用的中间原件随收尾替换回收。

#438 的 0034 迁移按留存时点逐个清理超过 30 天的阶段点。恰好满 720 小时仍可读。预览只读，过期记录不再出现在清单和详情中。实际编辑后分批清理本材料，也可在受管租户事务中独立清理。手留与操作前原件不计时。审核、批准、迁入、争议和待同步依据通过 `material_references` 按作者、材料、用途与引用身份绑定准确原件，原用途释放时须匹配同一原件。活动稿直接核对材料行。回收前锁住原件后在新语句中复查所有引用和当前版本，忙碌的原件留待下轮。本机未送达的文字仍仅存本机，服务端只保护确已登记的依据。

#443 的 0035 迁移按角色把 `workspace_context` 和 `proposal` 加在原消息上，旧行保持空值。提问保存规范动作、范围和实际版本引用，回复只带候选标识。`director_writings` 按主回复和 `writer_task_id` 分别唯一。写入校验同会话问答、原章、明确动作及冻结依据，提交时反向检查带引用的回复确有对应任务。任务创建端不能指定执行权、状态或结果。历史按原作者回读，原章不可见时隐藏操作引用。已有工作区记录时拒绝有损降级。

#446 的 0036 迁移在 `writing_attempts` 逐次关联发起人、作品、写作任务、认领代次和外呼标识。模拟调用在网关外呼前固定零价预留、令牌上限与作者月份，原执行者仍持有效租约时，流水、月度累计和尝试一起结算。首次收到片段或终态仅记录已响应事实，不记片段。该事实独立于结算留存，冲突的未受理回执不能释放预留。未结算且无未受理证明的尝试保留占用，接手者不能重发或补交旧结果。受信核对必须匹配原任务、渠道及尝试并留唯一回执，最多一次同任务安全重试。`pending_writing_jobs` 仅向维护扫描提供可见目标的待领取身份，执行、续租和交回仍走发起人事务。保留已开始执行的记录时拒绝降级。真实额度与付费授权另验。

#452 的 0037 用 `draft_adoptions` 关联作者、作品、原章、所选建议、操作前留稿及采纳前后的版本。原稿为空、无稿或只有正式版本也按 `before_replace` 保存当时身份。每次选择只产生一条记录，随工作稿在同一事务提交。建议和同一章的同一结果版本各自唯一。选择区间仅用于校验和应用，不落成文字归属。已有 `draft_sources` 和历史范围保留兼容，采纳生成的新稿不写逐字归属。改稿或撤销不抹去采纳事实。

#### 本地候选计价增量（已确认）

[本地候选稿](../services/llm-gateway-spec.md#102-本地候选稿的计价记录已确认)通过 0056 将 `writing_attempts.pricing` 的固定快照扩展为两种。`provider=local_openai` 必须记录 `mode=local`，原模拟记录保留 `mode=mock`。二者均限定 CNY、输入和输出费率为 0、倍率为 1、预留金额为 0。保留 `provider`、`model`、原始 token、任务和账本的真实关联。由数据库据渠道生成或约束快照，业务账号不得任填金额、改写既有快照或开通付费模型。

不修改已上线的 0036，不重写旧流水。回退遇本机尝试记录则拒绝降级，不删除或改标。新旧库、跨租户、伪造计价、未结算和重复交回均列入回归，更新隔离验收的迁移清单。首次仅在 162 隔离库验证，原联调环境、164 和 168 不随之升级。

#### 网关调用尝试增量（已确认）

[#418、#426](../services/llm-gateway-spec.md#103-网关尝试与历史价格已确认)通过 0057 追加 `llm_gateway_attempts`，按作者、租户和逻辑请求标识唯一约束尝试序号，物理调用 ID 唯一。任务、作品、追踪、模型和价格快照不可改，按现有租户事务与本人可见性隔离。登记即占用本次执行机会，未结算时按待核处理。明确未受理与按用量结算互斥，结果不可改，第二次须对应第一次的未受理证明。结算关联相同调用、账号、作品、任务、渠道、模型和月份的唯一流水。复算使用原价格和原流水，不隐式重算历史。旧账缺快照时只读原账，不补造。不得存提示、正文、密钥或原始响应。保留尝试时拒绝降级。

#### 原站认证存储增量（#599 已确认）

仅用于[Linux 生产首登](../../cross-cutting/security-boundary.md#linux-原站生产首登599-已确认)。`invite_codes` 以随机凭据的 SHA-256 摘要作主键，绑定规范化邮箱、用途、有效期、消费时间与使用人。新户邀请不得绑定既有账号，存量激活须同时绑定用户和空间。每个目标每个用途仅一条有效凭据，补发使原值失效。原站凭据独立存放于 `origin_credentials`，每个用户至多一条，保存独立盐和 Argon2id 摘要。两表仅限系统事务，业务角色无访问权，不复用 Windows 首次设密记录。

在同一事务中校验并锁定用途、目标、时效和未使用状态，新户只插入并校验规范化邮箱唯一性，存量重新核实所有权。消费、凭据、默认空间和会话写入一起提交，失败不得残留半个账号或烧掉有效邀请。并发同码只成功一次。原站存量会话按安全规范 §4.1 就地摘要化，识别并保留跨机已摘要键与委托引用，验证既有 Cookie、注销与授权撤回。不可逆摘要迁移回退须还原受保护备份，不伪造明文。

### 8.1 本机外部协作（#348，存储契约已确认）

遵守 §7 的租户隔离与[本机配对规则](../../cross-cutting/security-boundary.md)。[接口 §10.7](../api/m1-api-contract.md)所需记录均有 UUIDv7 主键、租户、作者与创建时间。单书记录还绑定作品和可选原章，跨归属的引用不可写入。

- `cli_grants` 记录唯一配对摘要、签发会话的不可逆标识、过期与撤回时间、允许的提交种类、问题及唯一 `basis_id`。依据清单封存授权时的材料身份、版本、目标章的工作稿及文件依据，区分无稿和空稿。不存配对密钥、登录令牌或订阅信息。现有 `sessions` 的主键就是会话令牌，不能直接作为此表的引用值。认证查询仅可由指定入口按摘要解析有效归属，业务查询仍经租户事务。
- `cli_contributions` 追加原授权、依据、操作号、种类、原文和外部来源。授权与依据必须同属一份授权记录。按授权与操作号唯一，沿用幂等请求摘要和原回执。原授权失效后本人仍可查看已收到的建议，不能恢复外部权限。网页采纳时沿用 #381 的建议引用、原件和采纳记录，不复制为平台任务、收费流水或正式审核报告。
- #409 的 0038 将 `draft_adoptions` 的 `writing_id` 和 `cli_contribution_id` 限为恰有一项且各自唯一。外部建议须为同作者、同书、对应原章的候选，章由交付时的授权和依据确定。最终事务在版本比较前锁定当前作者的成员资格，`lock_draft_adoption_owner()` 只核对该事务本人，业务角色仍无权修改成员表。回退保留既有站内采纳，若已有外部采纳则拒绝降级。
- 同一授权的撤权和提交在事务中串行裁决，写入前核对当前委托与当前依据。提交和幂等成功快照原子落库，原件读取不长持数据库锁。换稿、重放与撤权竞争需以数据库最终事实和网页重登核对。
- 存量书目许可仅保留历史关联、本人核对及撤回，继续约束配对摘要唯一性。新列表由有效单书授权派生，不新增书目授权行。单书授权增加对话开关及批准共享的历史消息对引用。未授权时默认均关闭。新书、未选消息不随时间自动加入。
- **#348 [单次创作授权](../../cross-cutting/security-boundary.md#作者离开后自动收回授权)，已确认。** 增量迁移，不改历史脚本。单书新增不可改绑的 period_kind（legacy 或 creation），存量标 legacy，保留签发登录不可逆关联。creation 以 created_at < expires_at（timestamptz）和撤销状态裁决，解除活动时间加一小时及网页登录截止约束。原活动字段仅作历史，不再更新。签发关联的主动注销标记独立持久化，网页会话删除不得级联删除有效新权。
- 按[事务 §8](repository-and-transaction-contract.md#8-service-facade)锁定指定的一份授权，锁后复核对应策略、撤销状态、范围和截止点。时间由数据库生成。只准专用受限过程变更截止字段，保留 0024、0026 的撤回限制与行级安全。身份解析、0025、0027 的写入策略、材料读取及回执全部重验。
- 旧书目不转 creation，不可因回退重新激活。迁移前后按租户核对授权数量、材料、期限、撤销、委托与未明操作。新权仍存在时禁止回滚到仅识别旧约束的版本，先停止新签发并等待结束或由本人明确撤回。
- 外部轮次绑定原授权、依据、主会话、起始版本、问题、客户端消息 ID 和操作号。问题待答期间与已提交历史分开，不占用站内任务。交回时复用主会话租约和事务版本比较，同一事务连续追加 user 与 director 两行、两个 `conversation.message_added` v2、完成状态和幂等回执。复用服务端生成的轮次 UUID 作为两行 task_id 关联键，不产生平台 Agent 任务。以同归属轮次记录标明 external_cli 来源和声明的执行方，旧行不变。客户端消息、原轮回复和原操作分别防重。CLI 贡献、提问与回复共用授权内的操作号唯一约束，摘要含动作，异参异动作均拒绝。失败回滚两行，禁止孤立答复。未答问题因换版失效可重新提问，过期或撤回后不可继续提交。
- 历史读取按原权限过滤完整问答，按服务端序号排序，分页不拆对。新授权不继承旧授权可见范围。主会话已接受的外部问答只作对话内容，不作为新的操作授权、作者决定或可绕过材料撤权的依据。

**#348 多 Agent 署名纳入 M1，旧版迁移基线。** 依[执行方契约](../api/m1-api-contract.md#多-agent-署名增量)分两项新增迁移。#522 扩展 `cli_director_turns.executor` 的检查约束，增加 `antigravity`、`claude_code` 和 `external_agent`。#523 为 `cli_contributions` 增加可空 `executor text`，非空时只接受同一五值集合。旧贡献为空表示无声明，禁止回填。原件、含声明的摘要与回执同事务持久化，旧摘要及旧回执原样保留。保留待答时为空、已回复字段成组存在、原租户与撤权条件，老记录不改写。降级前如已有新增取值则拒绝降级，不改署名或丢失问答。专用 SSH 账号、主机配置和 Skill 都不写入业务库。

#### 委托与交接增量

以下为 #541–#544 的迁移设计，须新增迁移，历史迁移不改。连接和待授权申请属于写作机的受限登记区，不能假定已经有作者身份。业务授权继续依 §7 隔离。以下 ID 均为 UUID，时间为 timestamptz，除注明外必填。

| 记录 | 字段及约束 |
|---|---|
| cli_devices | id 主键、display_name、唯一 ssh_key_fingerprint、可空 hello_public_key、created_at、可空 disabled_at。只保存识别和本人验证所需的公开信息。系统账号、密钥文件与主机配置留在机器上。本机入口由服务端标识，禁止外部伪造 |
| cli_pair_sessions | id 即 session_id，主键。device_id（本机可空）、entry_id、assistant、mode、pair_code 唯一、proof_digest 唯一、created_at、pending_until、可空 bound_at 与 ended_at。取值见[接口](../api/m1-api-contract.md#单书交接和委托绑定)。申请按原 ID 和相同摘要防重。旧码和新码共用唯一保留机制，不因过期重用 |
| cli_grants 与 cli_catalog_grants | 各增加可空 pair_session_id，旧前台为空。新记录通过 session_id 与 pair_code 的组合外键绑定同一申请。沿用 0026 跨表配对唯一性。每份申请只允许从未绑定到已绑定一次，不得改绑。原登录、租户和作者不可变 |
| cli_renewal_challenges | 旧制历史记录，迁移时使未消费挑战失效，不再签发或接受 |

**#348 按书共享，v2 配对与 v3 分次业务已确认。** 上表是 v2 基线。只追加迁移，旧会话保留原类型、归属和署名。不得根据现有设备、入口或历史贡献推断并补发共享授权。

- P02 在 0053 中增加 `cli_web_owner(uuid,text)`。仅系统池可凭受管设备号和实际公钥指纹查询。关联 `cli_devices`、`cli_device_accounts` 和当前 `tenant_members`，只返回已启用且仍有 owner 资格的一对账号及租户编号。无匹配返回空，不能枚举或推断身份。回退仅删除函数，不删除登记。此查询没有作者会话或作品权限。
- H01 [已有作者自设密码](../../cross-cutting/security-boundary.md#自部署已有作者登录)使用 `0054_web_author`。按账号和租户唯一保存待设置码摘要及截止，或保存加盐后的密码摘要和算法参数，二者互斥。校验、消费和写入在同一事务内重新核实归属。不得将配对信息作为密码，也不从原开发环境迁移密码。
- **H05 #599 已确认。** 在 `0054_web_author` 之后追加迁移 `0055_author_setup`，保留原表和主键。为未消费记录增加独立随机 UUID `setup_version`，仅用于并发比较。存量待设密记录逐行补版本，保留摘要和原截止，已设密记录版本为空。版本与设置码摘要同生同灭，禁止从版本推导设置码。回退前先停新签发，保留原密码与有效期，不复活已消费的码。
- Web 与应急脚本共用一条受限的签发事务。按账号与空间核验所有者，首发按唯一键插入，补发在持锁后比较预期版本并确认尚未设密。由调用方在内存生成独立随机码，仅把摘要交给数据库。用数据库时钟生成 30 分钟截止，原子替换摘要和版本。消费时再比对有效期和当前摘要，成功一并清空设置字段。补发与消费竞争仅一方成功，失败回滚保留原记录。脚本确认前读版本，确认时也须比较。旧脚本不得跳过版本控制。
- 保留强制行级安全，普通应用角色无凭据表访问权。限定签发函数的执行角色、固定对象解析路径，收回公共执行权。只处理既有本人账号和工作空间，不授予通用插入、账密查询或更改密码的权限。管理资格来自部署配置，不能由请求或成员角色单独推导。

- 登记区单独保存设备与已核验账号、租户的关联。自建版每个设备登记只绑定一个租户及用户，设备与关联不可重绑。新增关联须由已登录本人确认，旧登记未经确认不能创建共享委托。服务实例由服务端部署界定，客户端跨实例索引必须显式分区。每份新申请绑定唯一已确认的关联。激活时检查原登录及成员关系，未完成登记或无归属时拒绝业务。一个设备关联不能代表整个租户。
- `cli_pair_sessions` 区分旧专属和新共享版本。旧行仍需原入口与助手，新共享行固定分次模式，保留设备关联，入口及助手为空。版本、关联、模式和证明摘要不可改绑。绑定授权时以组合约束或同事务受限校验保证设备关联、租户、用户、申请和原登录一致。书目与单书互斥消费申请。持久化仅保存证明摘要。
- **Windows 浏览器入口修订已确认，决定留存不变。** [专用工作台](../api/m1-api-contract.md#windows-浏览器跨机工作台)作者会话另绑登记与实例，不以设备身份替代登录。写作机按实例、登记、账号、空间、来源和通道代次隔离浏览器上下文。每个上下文另有独立的不透明引用，仅保留其校验摘要及内存会话映射。待登录与已登录上下文隔离，轮换、断线、注销或撤销时删除映射。不得由设备号查回登录态。通道和视图按代次短暂保存，失联或重启不恢复旧视图。申请决定单独持久化，以原申请为唯一键，锁定同一归属、决定时间、终态、幂等请求摘要和批准时的原授权引用。只允许待批进入一个终态，旧行不补造批准记录。清理待批入口不得同时删掉查回依据。回执至少保留至待批截止后 24 小时，已批准者至少至原授权结束后 24 小时，随后按既有留存规则清理。查不到不推定拒绝，不复用申请。不得另存明文证明、登录令牌、浏览器请求体或未分享书目。
- 沿用原授权、贡献、回执及单书唯一约束，不按设备或助手放宽唯一性。版本和内容依据继续归属原作品。新增共享记录允许执行方声明为空，保留既有枚举检查及历史行。来源只作展示。授权和业务表的 RLS 仍限制租户及用户，受限登记区不得向普通角色开放枚举。

客户端本地登记独立于业务库。旧的一条 `entry` 和单个 `skill_sha256` 仅作迁移输入。新版采用独立格式版本。

| 归属 | 持久内容 | 不变量 |
|---|---|---|
| 用户安装 | 稳定安装编号、受管根、当前版本、绝对路径、清单与摘要 | 一套当前程序。版本替换只切一次登记，旧客户端拒读未知格式 |
| MCP 登记与角色模板 | 每个宿主的受管配置项、模板版本、来源安装与写入摘要 | 只改受管项，禁止写授权、端口、书稿及密钥 |
| Skill 位置 | 规范化路径、所属安装、选择该位置的宿主集合、最近写入摘要 | 多个宿主可共用一份说明，最后一个移除且原件未改时才清理 |
| 设备连接 | 写作机身份、设备编号、原始公开核对记录、已批准的入口清单及本机密钥引用 | 设备与写作机成对核验，禁止按显示名去重，目标变更不改写旧委托 |
| 临时设备配对（提案） | 仅内存保存原作者登录关联、截止、尝试计数、所选接口和必要的协议状态。认证后沿用原设备申请记录 | 同一窗口只接受一台设备，关闭即清除临时状态。设备码不入库，禁止作为作品配对码或委托证明 |
| 登录配置 | 已核验服务实例、租户、用户、设备、配置版本和安全存储引用 | 同一系统用户只激活一份。切换需本人确认，按激活代次隔离迟到结果，禁用或注销后不得回退到其他配置 |
| 委托 | 完整配置归属、原登录关联、版本、模式、作品 ID、session_id、授权编号、任务、执行代次和操作号的恢复索引和最近核实的截止 | 证明只保存在本机安全存储。按配置及会话隔离，不按助手存储。收尾与未明回执仍关联原委托，禁止按截止清除。不保存书稿。切换后不得把原操作号或回执带入其他配置 |

迁移须先核对旧安装根、版本清单和原登记摘要。拒绝混用新旧格式。涉及旧凭据归属变化时按[迁移步骤](../services/agent-tools-spec.md#351-安装一次各入口分别验证)结束后重配，不能复制同一证明给两个绑定。

#### 外部任务与章节事实

**#348 已确认设计，追加迁移。** 复用现有授权、贡献、回执、版本和事件。下列是关系与约束。统一以租户、作者和作品作用域校验复合外键，启用行级隔离，授权行另绑定原设备、登录和会话。查询和后台重建不得省略归属。M1 只使用 PostgreSQL，M2 的 AGE 扩展读取同一批事实及决定，不另设采纳权威。

| 记录 | 最小持久字段及约束 |
|---|---|
| 单书授权扩展 | 保存不可变的 [workflow](../api/m1-api-contract.md#外部写作工具契约)、截止章及选定材料依据。存量记录缺省无扩展权限。目录授权禁止该字段 |
| `external_tasks` | 服务端 UUID、原授权和依据、目标章、角色、可空执行方式声明及说明版本、冻结输入版本清单、可选母稿与意见引用、图修订、状态、创建与结束时间、结果引用。只存所需引用，不保存宿主私有推理或线程。一个任务至多一个结果。原授权到期且仍持有执行权时派生 `finish_only=true`，状态仍为 `open`，不另设到期终态。贡献沿用原类型，新增可空任务关联，旧行不回填 |
| 作品角色执行记录（M1b） | 作品内单调分配执行代次，记录任务、角色、入口、轮次、开始、终态及原因。外部角色无执行截止字段，不复制原委托到期时间。保留原授权、签发来源和撤销关联，重启可恢复，未结束不得按时间清除。站内与外部共用[准入事务](repository-and-transaction-contract.md#作品级审核互斥)。同作品至多一个有效审核持有者。不能只靠审核行唯一索引排斥其他角色 |
| 审核依据（M1b） | 任务关联受审版本、正文摘要、原章、抽取轮次、候选 ID 与内容修订、正式基线、目录、意图及授权材料版本。原始结果不可变，独立记录是否仍适用。外部意见和站内报告保留原来源 |
| `graph_pending_patches` | 沿用 §7，外部章节任务唯一，来源类型为 `chapter_extract`，另存外部任务、稿件与原章版本、轮次、内容修订、决定修订、覆盖区间、完成类型、空增量理由、冻结差异、条目和证据。外部路径的 `extraction_model` 可空。每任务一份，同章可有多个历史版本，取代原示意中每章至多一份的限制 |
| 三种时间依据 | 每项事实分别预留叙事揭示（原章、原稿位置）、故事发生（可空事件或相对次序）、角色知情（角色、所知事实和时点，可多条）及各自来源证据。未知保持未知，禁止由章号推断故事日期或全员知情 |
| `graph_patch_decisions` | 不可变决定 ID、提案和条目、原修订、对齐目标、作者、正文批准依据、时间、操作号。按条记录接受、拒绝或搁置。终局条目禁止再次决定 |
| `graph_facts` 与 `graph_fact_sources` | 作品内稳定实体或关系标识、类型、版本、内容、两端引用、起止修订。每条来源关联决定、条目、原章、批准版本和原文区间。每次接受至多写入一次来源。同一明确对齐对象的相同断言共用事实，独立证据分开保留。作品图修订在锁内递增 |
| 写入与审计 | 新增任务开立、取消、交回及图谱提案操作纳入原授权操作号唯一域，摘要包含任务、角色、原件、可选来源声明及原样内容。网页决定独立走网页幂等。除用户有权查看的原件和候选外，诊断只存脱敏结果 |
| 本机操作日志（M1a） | 按当前配置归属、委托与操作号唯一。索引业务目标及未明状态，独立保存请求摘要、预期回执、核对状态和回执摘要，不存原文。替代每委托一个 outstanding，迁移和撤销遵循[逐操作恢复](repository-and-transaction-contract.md#逐操作恢复) |

索引覆盖任务的授权与状态、提案的原章和版本、事实的作用域与端点、来源的原章和批准版本。空库和已有 v2/v3 数据分别升级、回退。旧读者不认识扩展时拒绝处理新任务。存在新决定或任务历史时阻止有损降级，保留原程序与数据供核对。

1. 专用入口管理设备和申请，普通业务角色无跨租户枚举权限。0026 的 cli_pair_codes 在新迁移补唯一可空 session_id 和 consumed_at，存量码视为已消费。申请时先保留公开码，签发时触发器仅允许绑定匹配且未消费的预留行，旧码路径仍须新插入且当场消费。两个授权表竞争同码只能成功一次。到期申请仅留防重摘要，不释放旧码。受信入口按凭据摘要匹配并验证设备，绑定后才解析租户作者。旧身份函数排除 v2。关闭、禁用或撤权不得进入业务事务。自然到期仅可进入原任务收尾和最小回执核对分支，不得恢复通用权限。已收历史不得级联删除。挑战到期后保留原操作号的防重记录，不允许旧号换新挑战。
2. 单书按 `(tenant_id,user_id,project_id)` 建未撤回记录的部分唯一索引，为保留自然到期和会话结束的历史状态，另加可空 `retired_at`，最终索引谓词为 `revoked_at IS NULL AND retired_at IS NULL`。重发前只归档已确定失效且无收尾任务的行，原操作最小回执核对仍按原绑定和撤权记录裁决，不能据此执行新工作，归档行永久不可再授权。迁移在停写窗口锁表，先按原会话与时钟归档失效旧行，遇同书多个仍有效授权时整笔回滚并给出脱敏数量，请作者先收回，不能按最新时间代选。
3. 行级写入策略只放行锁后判定的授权，普通角色无直接改期、改归属或恢复失效记录权限。休眠和无流量时也按时钟拒绝。降级若会丢掉绑定、恢复禁用设备或权限、损失署名或缩短有效期则拒绝。空库往返和含旧数据升级分别验证。

## 关联文档

- `../../architecture.md §12` — 架构级摘要指针
- `../../cross-cutting/concurrency-w-plus.md` — 4 张表（chapters/outlines/rules/plotlines）revision 行级乐观锁
- `../../cross-cutting/git-governance.md` — Gitea 治理（lifecycle / commit / tag / 备份）
- `../../cross-cutting/quota-billing.md` — `llm_usage_events` / `quota_monthly_buckets` / `projects.monthly_cost_limit_microunits` 字段语义
- `eventstore-spec.md` — `event_store` / `snapshots` 表 schema 详细规约
