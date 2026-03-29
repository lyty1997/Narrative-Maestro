# Narrative Maestro — 产品架构设计文档

> 版本：v0.2-draft | 日期：2026-03-15 | 状态：讨论中

---

## 1. 产品定位

AI 辅助小说创作平台。用户通过与 Agent 对话，将一点灵感逐步发展为完整的小说作品。

核心价值：**结构化创作流程 + 知识图谱驱动 + 多模型智能辅助**。

---

## 2. 系统总览

```
┌─────────────────────────────────────────────────────┐
│                    用户浏览器                         │
│  ┌───────────────────────────────────────────────┐  │
│  │              Next.js 前端 (React)              │  │
│  │                                               │  │
│  │  ┌──────────┐ ┌──────────┐ ┌──────────────┐  │  │
│  │  │ 对话面板  │ │ 侧边栏   │ │ 知识图谱视图  │  │  │
│  │  │          │ │ 大纲/目录 │ │ (只读展示)    │  │  │
│  │  │          │ │ 人物/进度 │ │              │  │  │
│  │  └──────────┘ └──────────┘ └──────────────┘  │  │
│  └───────────────────┬───────────────────────────┘  │
│                      │ REST + WebSocket              │
└──────────────────────┼──────────────────────────────┘
                       │
┌──────────────────────┼──────────────────────────────┐
│                 Hono 后端 (TypeScript)               │
│                      │                               │
│  ┌───────────────────▼───────────────────────────┐  │
│  │              API Gateway 层                    │  │
│  │         路由 / 认证 / 限流 / WebSocket         │  │
│  └───────────────────┬───────────────────────────┘  │
│                      │                               │
│  ┌───────────────────▼───────────────────────────┐  │
│  │            Agent 编排层 (核心)                  │  │
│  │                                               │  │
│  │  ┌────────────┐ ┌────────────┐ ┌───────────┐ │  │
│  │  │ 创作导演    │ │ 写作引擎   │ │ 审核引擎   │ │  │
│  │  │ Director   │ │ Writer     │ │ Reviewer   │ │  │
│  │  └────────────┘ └────────────┘ └───────────┘ │  │
│  │  ┌────────────┐ ┌────────────┐               │  │
│  │  │ 图谱构建器  │ │ 风格润色器  │               │  │
│  │  │ GraphBuilder│ │ Stylist    │               │  │
│  │  └────────────┘ └────────────┘               │  │
│  └───────────────────┬───────────────────────────┘  │
│                      │                               │
│  ┌───────────────────▼───────────────────────────┐  │
│  │              服务层                             │  │
│  │  ┌──────────┐ ┌──────────┐ ┌──────────────┐  │  │
│  │  │ 项目管理  │ │ LLM 网关  │ │ 知识图谱服务  │  │  │
│  │  │ Service  │ │ Gateway  │ │ KG Service   │  │  │
│  │  └──────────┘ └──────────┘ └──────────────┘  │  │
│  └───────────────────┬───────────────────────────┘  │
│                      │                               │
└──────────────────────┼──────────────────────────────┘
                       │
┌──────────────────────┼──────────────────────────────┐
│                 数据层                                │
│  ┌──────────┐  ┌──────────┐  ┌──────────────────┐  │
│  │ MongoDB  │  │  Redis   │  │ 文件存储 (导出)   │  │
│  │ 主存储    │  │ 缓存/会话 │  │                  │  │
│  └──────────┘  └──────────┘  └──────────────────┘  │
└─────────────────────────────────────────────────────┘
```

---

## 3. 核心模块设计

### 3.1 Agent 编排层

系统的大脑。采用多 Agent 协作模式，每个 Agent 职责单一，拆分原则：**单一职责 + 可独立迭代 + prompt 隔离**。

| Agent | 职责 | 输入 | 输出 | 触发时机 |
|-------|------|------|------|---------|
| **Director（创作导演）** | 唯一面向用户的 Agent。理解意图、引导流程、协调其他 Agent、汇报问题 | 用户消息 + 项目上下文 | 对话回复 + Agent 调度指令 | 用户每次对话 |
| **Writer（写作引擎）** | 纯内容生成。写作前通读大纲、细纲、知识图谱、前文 | 大纲 + 细纲 + 知识图谱 + 章节要求 + 风格配置 | 章节正文 | Director 调度 |
| **Reviewer（审核引擎）** | 独立审核视角。检查剧情偏离、角色崩坏、伏笔遗漏、逻辑漏洞 | 章节正文 + 大纲 + 细纲 + 知识图谱 | 审核报告（通过/打回 + 具体问题） | 每章生成后自动触发 |
| **GraphBuilder（图谱构建器）** | 结构化提取。从文本中提取实体和关系，构建/增量更新知识图谱 | 大纲 + 细纲（初建）/ 新章节（增量） | 结构化 JSON 知识图谱 | 细纲确认后 / 每章完成后 |
| **Stylist（风格润色器）** | 只改文笔不改剧情。按目标风格润色章节 | 章节正文 + 风格模板 + 风格示例 | 润色后的章节 | 用户请求时 |

拆分理由：
- Writer 和 Reviewer 分离：写和审不能是同一个人，Writer 需要创造性 prompt，Reviewer 需要批判性 prompt
- GraphBuilder 独立：图谱构建是"分析提取"任务，输出为结构化 JSON，prompt 策略与创作完全不同
- Stylist 独立：润色是可选步骤，风格 prompt 需要大量示例，与写作 prompt 混合会互相干扰
- Director 独立：如果把"理解意图"和"写作"混在一起，prompt 臃肿，模型容易角色混乱

Agent 协作流程：

```
用户对话 → Director 理解意图
                │
    ┌───────────┼───────────────┐
    ▼           ▼               ▼
 引导构思    生成内容         修改讨论
    │           │               │
    ▼           ▼               ▼
 大纲/细纲   Writer 写作     Director 提出
 逐步完善    → Reviewer 审核  变更建议
    │           │             → 用户确认
    ▼           ▼               │
 GraphBuilder  通过/打回        ▼
 构建图谱      │            更新大纲/细纲
               ▼            → GraphBuilder 重建图谱
           Stylist 润色（可选）
               │
               ▼
           章节完成
```

### 3.2 创作流程状态机

#### 3.2.1 项目级状态

一个小说项目的生命周期：

```
INSPIRATION → OUTLINE → RULES → KNOWLEDGE_GRAPH → WRITING → COMPLETED
     灵感        大纲      细纲      知识图谱         写作       完成
```

每个阶段的进入条件：

| 阶段 | 进入条件 | 可回退到 |
|------|---------|---------|
| INSPIRATION | 用户创建新项目 | — |
| OUTLINE | 用户确认灵感方向 | INSPIRATION |
| RULES | 用户确认大纲 | OUTLINE |
| KNOWLEDGE_GRAPH | 用户确认细纲 | RULES |
| WRITING | 用户确认知识图谱 | RULES（需重建图谱） |
| COMPLETED | 所有章节状态为 APPROVED | WRITING |

#### 3.2.2 章节级状态

WRITING 阶段内部，每个章节有独立的生命周期：

```
PENDING → GENERATING → DRAFT → REVIEWING → REVIEW_DONE
                                                │
                                    ┌───────────┼───────────┐
                                    ▼           ▼           ▼
                                USER_READING  (等待用户阅读和反馈)
                                    │
                        ┌───────────┼───────────┐
                        ▼           ▼           ▼
                    APPROVED    REVISING     NEEDS_OUTLINE_CHANGE
                        │           │           │
                        ▼           ▼           ▼
                    (可选润色)   回到 GENERATING  暂停写作，
                        │                      进入大纲/细纲修改流程
                        ▼
                    STYLING → STYLED → USER_READING(润色版) → APPROVED
```

章节状态说明：

| 状态 | 含义 | 下一步 |
|------|------|--------|
| PENDING | 等待生成（按目录顺序排队） | 前一章 APPROVED 后自动进入 GENERATING |
| GENERATING | Writer 正在生成内容 | 生成完成 → DRAFT |
| DRAFT | 初稿完成 | 自动触发 Reviewer → REVIEWING |
| REVIEWING | Reviewer 审核中 | 审核完成 → REVIEW_DONE |
| REVIEW_DONE | 审核完成，附带审核报告 | 自动进入 USER_READING |
| USER_READING | 用户阅读章节 + 审核报告 | 用户决定 → APPROVED / REVISING / NEEDS_OUTLINE_CHANGE |
| APPROVED | 用户满意，章节定稿 | 触发下一章 GENERATING / 可选 STYLING |
| REVISING | 用户要求修改，附带修改意见 | Writer 根据意见重写 → 回到 GENERATING |
| NEEDS_OUTLINE_CHANGE | 用户认为需要改大纲/细纲 | 暂停写作，Director 引导讨论大纲变更 |
| STYLING | Stylist 润色中 | 润色完成 → STYLED |
| STYLED | 润色完成 | 用户确认 → APPROVED |

关键约束：
- 每个阶段必须经用户确认才能推进到下一阶段
- 章节必须严格按顺序推进：只有当前章 APPROVED 后，下一章才能开始 GENERATING
- 用户必须阅读完章节内容后才能做出决定（APPROVED / REVISING / NEEDS_OUTLINE_CHANGE）
- REVISING 时，用户需提供具体修改意见（改什么、怎么改），Writer 据此重写
- NEEDS_OUTLINE_CHANGE 会暂停整个写作流程，进入大纲/细纲修改讨论，修改确认后 GraphBuilder 重建图谱，再恢复写作
- WRITING 阶段发现问题需修改大纲/细纲时，必须与用户讨论，Agent 无权擅自修改
- 回退时，下游产物（如知识图谱）需要标记为"待更新"

### 3.3 知识图谱结构

四大块（人物、剧情事件、伏笔、矛盾冲突）通过 ID 引用互相关联，形成网状结构：

```
┌──────────────┐     involved_in      ┌──────────────┐
│  characters  │◄────────────────────►│  plot_events  │
│  人物         │                      │  剧情事件     │
└──────┬───────┘                      └──────┬───────┘
       │ relationships                        │ linked_events (因果)
       │ (人物之间)                            │ (事件之间)
       │                                      │
       │ parties                              │ related_events
       ▼                                      ▼
┌──────────────┐    triggers/resolves  ┌──────────────┐
│  conflicts   │◄────────────────────►│foreshadowing │
│  矛盾冲突    │                      │  伏笔         │
└──────────────┘                      └──────────────┘
```

关联规则：
- 每个 plot_event 必须关联至少一个 character（involved_characters）
- 每个 foreshadowing 必须关联至少一个 plot_event（related_events）
- 每个 conflict 的 parties 引用 character，escalation_points 引用 plot_event
- character 的 key_events 引用 plot_event，关系演变节点 evolution 也引用 plot_event
- GraphBuilder 构建/更新图谱时，必须校验所有引用的完整性

```
KnowledgeGraph
├── characters[]                    # 人物
│   ├── id, name, aliases
│   ├── personality_tags[]          # 性格标签
│   ├── key_events[]                # → plot_events[].id（塑造关键事件）
│   └── relationships[]             # 与其他人物的关系
│       ├── target_character_id     # → characters[].id
│       ├── relation_type           # 亲人/朋友/敌人/恋人/...
│       └── evolution[]             # 关系演变节点
│           ├── trigger_event       # → plot_events[].id
│           └── changed_to          # 新关系类型
│
├── plot_events[]                   # 剧情事件
│   ├── id, title, description
│   ├── chapter_ref                 # 所属章节
│   ├── involved_characters[]       # → characters[].id
│   ├── linked_events[]             # → plot_events[].id（因果链）
│   │   ├── target_event_id
│   │   └── link_type               # causes / follows / parallels
│   └── is_key_node: bool           # 是否关键剧情节点
│
├── foreshadowing[]                 # 伏笔
│   ├── id, description
│   ├── planted_at                  # 埋设位置（章节）
│   ├── revealed_at                 # 引爆位置（章节，可为空）
│   ├── related_events[]            # → plot_events[].id
│   └── related_conflicts[]         # → conflicts[].id（伏笔可能指向矛盾引爆）
│
└── conflicts[]                     # 矛盾冲突
    ├── id, description
    ├── parties[]                   # → characters[].id（冲突各方）
    ├── escalation_points[]         # → plot_events[].id（升级节点）
    ├── resolution_point            # → plot_events[].id（解决节点）
    └── related_foreshadowing[]     # → foreshadowing[].id（相关伏笔）
```

### 3.4 LLM 网关

统一封装多模型调用，对上层透明。

```
LLMGateway
├── 模型注册表（Claude / GPT / 其他）
├── 统一请求接口
│   ├── chat()          # 对话
│   ├── generate()      # 长文本生成
│   └── analyze()       # 分析/审核
├── Prompt 模板管理
├── Token 用量追踪
└── 失败重试 + 降级策略
```

支持的模型通过配置文件注册，用户可在前端切换。不同 Agent 可以配置不同的默认模型（如 Writer 用更擅长创作的模型，Reviewer 用推理能力强的模型）。

### 3.5 上下文管理策略

Writer 写作时需要通读大纲、细纲、知识图谱、前文。当小说写到后期，上下文可能超出模型 context window。

策略：**剧情阶段（Story Arc）驱动的滑动窗口 + 分阶段摘要压缩**

剧情阶段标记：Reviewer 审核章节时，根据剧情发展自动标记当前章节所属的 Story Arc（如"序章铺垫"、"第一次冲突"、"高潮决战"等）。Director 在与用户讨论时也可以调整 Arc 划分。Arc 标记存储在章节元数据中。

```
Writer 的 context 构成：

┌─────────────────────────────────────┐
│ 永久保留区                           │
│ · 大纲全文                           │
│ · 细纲全文                           │
│ · 知识图谱（结构化 JSON）             │
│ · 关键决策记录（用户确认的重大剧情决定）│
├─────────────────────────────────────┤
│ 分阶段摘要区                         │
│ · 已结束的 Story Arc → 按 Arc 摘要   │
│ · 每个 Arc 一段摘要，保留关键情节转折  │
├─────────────────────────────────────┤
│ 当前 Arc 原文区（可变长度窗口）        │
│ · 当前 Story Arc 内所有章节的原文      │
│ · Arc 未结束则窗口持续增长             │
│ · Arc 结束后，整段压缩为摘要移入上方   │
├─────────────────────────────────────┤
│ 当前任务区                           │
│ · 当前章节的写作要求                  │
│ · 用户本轮对话内容                    │
└─────────────────────────────────────┘
```

Arc 摘要在 Reviewer 标记 Arc 结束时自动触发生成，存入项目元数据。

### 3.6 章节长度控制

由 Writer Agent 根据剧情节奏自行判断每章长度，不设硬性字数限制。Writer 根据当前章节承载的剧情事件密度、节奏需要自主决定篇幅。

### 3.7 版本管理

大纲、细纲、知识图谱的每次修改都保留历史版本，支持回溯对比。

版本记录内容：
- 修改时间
- 修改原因（用户主动修改 / 写作阶段发现问题）
- 变更内容（diff）
- 触发章节（如果是写作阶段引发的修改）

### 3.8 数据迁入迁出

#### 3.8.1 导入（Import）

支持用户将已有创作素材导入系统，降低迁移门槛。

**Phase 1 支持格式**：

| 优先级 | 格式 | 说明 |
|-------|------|------|
| P0 | Markdown | 最低门槛，支持标准 Markdown 和常见前端编辑器导出格式 |
| P0 | 纯文本 (.txt) | 无格式文本，按空行/标记自动分割章节 |
| P1 | DOCX | Word 文档，解析标题层级和正文 |
| P2 | 其他工具格式 | Scrivener (.scriv)、Plottr JSON 等，后续按需支持 |

**可导入素材**：大纲、细纲、圣经（世界观/力量体系/社会结构等）、人物设定、已完成章节。

**导入流程**（根据 `guidance_level` 分流）：

```
用户上传文件 → 格式解析 → 结构化提取
                              │
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
        guided/balanced    autonomous       autonomous
        （素材不完整）     （素材不完整）    （素材完整）
              │               │               │
              ▼               ▼               ▼
        填充为草稿         填充为草稿      Director 自动分析
        逐阶段引导确认     引导补全缺失    ├ 填充所有阶段
                                           ├ 触发 GraphBuilder
                                           ├ 生成知识图谱
                                           └ 分析写作风格
                                                │
                                                ▼
                                          向用户展示分析结果
                                          用户确认后直接进入续写
```

关键约束：
- `guided`/`balanced` 模式：导入内容作为草稿，Director 逐阶段引导确认
- `autonomous` 模式且素材完整：可跳过逐阶段引导，一次性分析-确认后直接续写
- 任何模式下，用户确认环节不可跳过
- 支持单文件导入（一篇大纲）和批量导入（多个章节文件）

#### 3.8.2 导出（Export）

**作品导出**（Phase 1）：

支持四种格式：Markdown、DOCX、EPUB、PDF。导出时按目录结构组织章节，包含封面信息（书名、作者）和目录页。

**项目数据包导出**（Phase 1）：

导出完整项目数据（JSON/ZIP），包含：
- 大纲、细纲、知识图谱
- 版本历史
- 对话记录（可选）
- 导入后可完整恢复项目状态

用途：备份恢复、迁移到其他实例、多设备同步（未来）。

**单模块导出**（Phase 1）：

支持独立导出项目的部分数据：
- 人物设定（角色卡片）
- 知识图谱（结构化 JSON）
- 某一卷/某几章的细纲
- 世界观设定

---

## 4. 数据模型概览

### 4.1 MongoDB Collections

```
projects                    # 小说项目
├── _id
├── title
├── status                  # 状态机阶段
├── guidance_level          # guided | balanced | autonomous（项目级）
├── style_config            # 文笔风格配置
├── imported_data           # 导入的原始数据引用（如有）
├── import_analysis         # Director 对导入内容的分析摘要（如有）
├── import_entry_stage      # 导入后的实际起始阶段（如有）
├── created_at / updated_at
│
├── inspiration             # 灵感记录
│   └── content, tags
│
├── outline                 # 大纲（嵌入）
│   ├── premise             # 核心设定
│   ├── structure[]         # 卷/篇章结构
│   └── version_history[]   # 版本历史
│       ├── version_number
│       ├── timestamp
│       ├── reason           # 修改原因
│       ├── trigger_chapter  # 触发章节（如有）
│       └── snapshot         # 该版本完整快照
│
└── rules                   # 细纲（嵌入）
    ├── world_setting       # 世界观设定
    ├── power_system        # 力量体系（如有）
    ├── writing_rules       # 写作规则
    └── version_history[]   # 版本历史（结构同上）

chapters                    # 章节内容（独立 collection，内容可能很长）
├── _id
├── project_id
├── volume                  # 卷（可选）
├── chapter_number          # 章节序号（递增，不预设总数）
├── title
├── content                 # 正文
├── status                  # 章节状态机（见 3.2.2）
├── revision_count          # 修改轮次
├── revision_notes[]        # 用户修改意见历史
├── review_notes[]          # Reviewer 审核意见
├── covered_plot_events[]   # 本章覆盖的关键剧情节点 ID（用于计算剧情进度）
├── summary                 # 章节摘要（Arc 结束时批量生成，用于上下文压缩）
├── story_arc               # 所属剧情阶段标识（Reviewer 标记）
└── created_at / updated_at

knowledge_graphs            # 知识图谱（独立 collection）
├── _id
├── project_id
├── characters[]
├── plot_events[]
├── foreshadowing[]
├── conflicts[]
└── version / updated_at

conversations               # 对话历史
├── _id
├── project_id
├── messages[]
│   ├── role, content, timestamp
│   └── agent_type          # 哪个 Agent 回复的
└── context_snapshot        # 对话时的上下文快照
```

### 4.2 Redis 用途

- 会话状态缓存（当前对话上下文）
- Agent 编排中间状态
- WebSocket 连接管理
- 限流计数器

---

## 5. 前端架构

### 5.1 页面布局

```
┌─────────────────────────────────────────────────────────────┐
│  顶部工具栏                                                  │
│  ┌─────────┬──────────────┬──────────┬──────────┬────────┐  │
│  │ 项目名   │ 创作阶段指示器 │ 模型选择  │ 风格选择  │  设置  │  │
│  └─────────┴──────────────┴──────────┴──────────┴────────┘  │
├────────────────┬────────────────────────┬───────────────────┤
│                │                        │                   │
│   左侧边栏     │      主内容区           │   右侧面板        │
│                │                        │                   │
│  · 项目列表    │  [对话模式]             │  · 大纲视图       │
│  · 目录结构    │   用户与 Agent 对话     │  · 人物卡片       │
│  · 写作进度    │                        │  · 知识图谱       │
│  (章节状态列表) │  [阅读模式]             │  · 伏笔追踪       │
│               │   章节内容预览          │  · 审核意见       │
│               │                        │                   │
├────────────────┴────────────────────────┴───────────────────┤
│  底部状态栏                                                  │
│  ┌──────────┬──────────┬───────────────┬─────────────────┐  │
│  │ 总字数    │ 当前章节  │ Agent 状态     │ 剧情进度        │  │
│  │ 12,345字  │ 第3章    │ ● Writer 写作中│ ████░░░░ 4/12  │  │
│  └──────────┴──────────┴───────────────┴─────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

底部状态栏说明：
- 总字数：实时统计已完成章节的总字数
- 当前章节：当前正在处理的章节序号（不显示总章节数，因为写完之前无法确定）
- Agent 状态：当前活跃的 Agent 及其工作状态（空闲 / 写作中 / 审核中 / 构建图谱中 / 润色中）
- 剧情进度：基于知识图谱中"已完成的关键剧情节点 / 总关键剧情节点"计算，反映故事推进程度而非章节数量

### 5.2 核心视图

| 视图 | 功能 |
|------|------|
| 对话面板 | 与 Agent 交互的主界面，支持流式输出 |
| 大纲编辑器 | 树形结构展示大纲，只读（后续迭代加编辑） |
| 知识图谱视图 | 人物关系图（力导向图）、事件时间线、伏笔追踪表 |
| 章节阅读器 | 预览已生成的章节内容 |
| 进度面板 | 各章节状态、整体完成度 |

### 5.3 前端技术选型

| 用途 | 技术 |
|------|------|
| 框架 | Next.js 14+ (App Router) |
| 状态管理 | Zustand |
| 图谱可视化 | D3.js 或 React Flow |
| 富文本展示 | Tiptap（后续可升级为编辑器） |
| 样式 | Tailwind CSS |
| WebSocket | 原生 WebSocket / Socket.IO client |

---

## 6. API 设计概览

### 6.1 REST API

```
# 项目管理
POST   /api/projects                    # 创建项目
GET    /api/projects                    # 项目列表
GET    /api/projects/{id}               # 项目详情
PATCH  /api/projects/{id}               # 更新项目
DELETE /api/projects/{id}               # 删除项目

# 创作流程
POST   /api/projects/{id}/outline       # 保存/更新大纲
POST   /api/projects/{id}/rules         # 保存/更新细纲
POST   /api/projects/{id}/confirm-stage # 确认当前阶段，推进到下一阶段

# 知识图谱
GET    /api/projects/{id}/knowledge-graph          # 获取知识图谱
POST   /api/projects/{id}/knowledge-graph/build    # 触发图谱构建

# 章节
GET    /api/projects/{id}/chapters                 # 章节列表
GET    /api/projects/{id}/chapters/{num}            # 章节详情
POST   /api/projects/{id}/chapters/{num}/generate  # 生成章节
POST   /api/projects/{id}/chapters/{num}/review    # 触发审核
POST   /api/projects/{id}/chapters/{num}/restyle   # 风格润色

# 风格
GET    /api/styles                                 # 可用风格列表
POST   /api/projects/{id}/style                    # 设置项目风格

# 导入导出
POST   /api/projects/{id}/import                   # 导入创作素材（multipart/form-data）
GET    /api/projects/{id}/export                   # 导出作品（query: format=md|docx|epub|pdf）
GET    /api/projects/{id}/export/package           # 导出项目数据包（JSON/ZIP）
GET    /api/projects/{id}/export/module             # 导出单模块（query: module=characters|kg|rules|world）

# LLM 配置
GET    /api/models                                 # 可用模型列表
PATCH  /api/projects/{id}/model-config             # 配置项目使用的模型
```

### 6.2 WebSocket

```
ws://host/ws/projects/{id}/chat

# 客户端 → 服务端
{ "type": "user_message", "content": "..." }
{ "type": "confirm_stage" }
{ "type": "request_review", "chapter": 1 }

# 服务端 → 客户端
{ "type": "agent_message", "agent": "director", "content": "...", "streaming": true }
{ "type": "stage_changed", "from": "OUTLINE", "to": "RULES" }
{ "type": "review_result", "chapter": 1, "passed": false, "notes": [...] }
{ "type": "outline_change_request", "suggestion": "...", "reason": "..." }
```

---

## 7. 扩展性预留

以下功能不在 Phase 1 实现，但架构设计中预留扩展点：

| 未来功能 | 预留方式 |
|---------|---------|
| 联网搜索（MCP） | LLM 网关预留 tool_use 接口，Agent 可调用外部工具 |
| 发文助理 Agent | Agent 编排层支持注册新 Agent，独立的调度服务预留 |
| 灵光乍现 | Director Agent 预留 inspiration 模式，可独立触发 |
| 灵感集 | MongoDB 预留 inspirations collection，API 预留端点 |
| 剧本模式 | 项目类型字段支持 novel / screenplay，章节模型可扩展 |
| 多用户 | 项目模型预留 owner_id / collaborators 字段，API 层预留认证中间件 |
| 手机端 | API 设计 RESTful + WebSocket，天然支持多端 |

---

## 8. 目录结构（初步）

```
Narrative_Maestro/
├── docs/                       # 设计文档
├── backend/
│   ├── src/
│   │   ├── index.ts            # Hono 入口
│   │   ├── config.ts           # 配置
│   │   ├── routes/             # API 路由
│   │   │   ├── projects.ts
│   │   │   ├── chapters.ts
│   │   │   ├── knowledge-graph.ts
│   │   │   └── websocket.ts
│   │   ├── agents/             # Agent 编排层
│   │   │   ├── director.ts
│   │   │   ├── writer.ts
│   │   │   ├── reviewer.ts
│   │   │   ├── graph-builder.ts
│   │   │   └── stylist.ts
│   │   ├── services/           # 业务服务层
│   │   │   ├── project-service.ts
│   │   │   ├── kg-service.ts
│   │   │   └── llm-gateway.ts
│   │   ├── models/             # 数据模型
│   │   │   ├── project.ts
│   │   │   ├── chapter.ts
│   │   │   └── knowledge-graph.ts
│   │   └── core/               # 基础设施
│   │       ├── database.ts
│   │       ├── redis.ts
│   │       └── exceptions.ts
│   ├── tests/
│   ├── package.json
│   ├── tsconfig.json
│   └── Dockerfile
├── frontend/
│   ├── src/
│   │   ├── app/                # Next.js App Router
│   │   ├── components/
│   │   │   ├── chat/           # 对话面板
│   │   │   ├── outline/        # 大纲视图
│   │   │   ├── knowledge-graph/# 知识图谱可视化
│   │   │   ├── chapters/       # 章节阅读器
│   │   │   └── common/         # 通用组件
│   │   ├── stores/             # Zustand 状态
│   │   ├── hooks/              # 自定义 hooks
│   │   ├── services/           # API 调用
│   │   └── types/              # TypeScript 类型
│   ├── package.json
│   └── Dockerfile
└── docker-compose.yml          # 本地开发一键启动
```

---

## 9. 工程度自评

**判定：刚刚好。**

理由：
- 没有过度工程：Phase 1 只实现核心创作流程，未来功能仅预留字段和接口，不提前实现
- 没有欠工程：多 Agent 协作、状态机、知识图谱这些核心复杂度是产品刚需，不能简化
- 知识图谱用 MongoDB 嵌套文档而非引入 Neo4j，是当前阶段的合理选择
- 前端只读展示而非可编辑，控制了 Phase 1 的复杂度
- 预留扩展点的成本很低（多一个字段、多一个接口定义），但为未来省去大量重构
