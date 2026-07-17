<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：记录《Plottr 深度调研 — 对 Director Agent 与知识图谱的设计启示》的市场调研、比较分析与产品启示。
-->

# Plottr 深度调研 — 对 Director Agent 与知识图谱的设计启示

> 调研日期：2026-03-28
> 版本：v0.1
> 依赖文档：`docs/architecture.md` v0.2-draft、`docs/backend/agents/director-spec.md` v0.1-draft

---

## 一、调研目标

Plottr 是传统大纲工具中设计最成熟的产品（无 AI），在大纲模板、可视化时间线、角色卡片三个维度有深厚积淀。本文深入拆解这三个模块的设计细节，提炼可直接融入 Narrative Maestro 的 Director Agent 引导策略和知识图谱结构的设计启示。

---

## 二、Plottr 大纲模板系统

### 2.1 模板全景

Plottr 提供 **40+ 内置情节模板**，按适用范围分为四类：

| 分类 | 代表模板 | 特点 |
|------|---------|------|
| **通用结构** | Three Act Structure (9 beat)、Hero's Journey (12 beat)、Save the Cat (15 beat)、Story Circle (8 beat)、Seven Point (7 beat)、Freytag's Pyramid (7 beat)、Fichtean Curve (6 beat)、W Plot (5 beat)、Snowflake Method | 不限类型，定义故事的骨架节奏 |
| **角色驱动** | Story Genius (16 步)、Character Arc、Michael Hauge Six Stage (6 阶段 + 5 转折点)、Heroine's Journey | 以角色内在弧线而非外在事件驱动结构 |
| **类型专用** | Romancing the Beat (20 beat)、Romance Roadmap Pack (7 子模板)、12 Step Mystery Formula、Sleuth's Journey (4 条并行线)、Cozy Mystery、Horror Beat Sheet (15 beat)、Action-Adventure、Fantasy | 针对特定类型的节拍公式 |
| **短篇/特殊** | Larry Brooks Short Story (7 beat)、Story Spine (Pixar)、Lester Dent Pulp Formula、Children's Book、Nonfiction | 非长篇或非虚构场景 |

### 2.2 模板的内部结构

每个模板本质上是 **预填充的 plotline + scene cards + custom attributes 组合**：

```
Template
├── Plotline(s)              # 一条或多条情节线
│   ├── name + color         # 名称 + 颜色编码
│   └── Scene Cards[]        # 按顺序排列的节拍卡片
│       ├── beat_name        # 节拍名称（如 "Inciting Incident"）
│       ├── description      # 节拍说明/指导文字
│       ├── position_hint    # 建议位置（如 "10%"、"Act 1 末尾"）
│       └── custom_attributes
│           ├── Goals         # 本节拍的目标
│           ├── Key Points    # 关键要点
│           ├── Traps         # 常见错误提醒
│           └── Pivots        # 转折建议
└── Chapter Mapping          # beat 到章节的映射关系
```

**关键发现**：模板不只告诉用户"这里该有什么"，还通过 Traps 和 Pivots 告诉用户"常见错误"和"转折建议"——这正是 Director Agent 引导的核心价值。

### 2.3 模板粒度跨度

从 5 beat（W Plot）到 60 scene（STC 60 Scenes），粒度差异极大。说明 **灵活度比数量更重要**——不同用户/不同阶段需要不同粒度的结构。

### 2.4 多情节线并行

高级模板（如 Sleuth's Journey）同时定义 4 条 plotline：

```
Plotline 1: Sleuth's Journey（侦探主线）
Plotline 2: Victim's Journey（受害者线）
Plotline 3: Villain's Journey（反派线）
Plotline 4: Subplot / Romance（支线）
```

这与我们 architecture.md 中的支线设计不谋而合，但 Plottr 将其可视化为并行轨道，比纯文本的细纲更直观。

---

## 三、Plottr 可视化时间线

### 3.1 核心布局：二维网格

```
              Chapter 1    Chapter 2    Chapter 3    Chapter 4    ...
Main Plot    [Card]       [Card]       [Card]       [Card]
Char A Arc   [Card]                    [Card]
Subplot      [Card]       [Card]                    [Card]
Romance                   [Card]       [Card]
```

- **横轴**：章节/时间单位（可自定义为 Day/Week/Month/Act）
- **纵轴**：情节线（Plotlines），每行一条独立故事线
- **交叉点**：Scene Cards，代表该章节中该情节线的具体场景

### 3.2 Scene Cards 内容

| 字段 | 说明 |
|------|------|
| Title | 场景标题 |
| Description | 富文本描述 |
| Characters | 关联角色（可多选） |
| Places | 关联地点 |
| Tags | 自定义标签 |
| Color | 独立颜色（可覆盖 plotline 颜色） |
| Custom Attributes | 自定义字段（Goals、Conflict、Emotion 等） |

### 3.3 交互模式

| 操作 | 行为 |
|------|------|
| 拖拽 Scene Card | 跨章节、跨 plotline 自由移动 |
| 拖拽 Plotline 行 | 调整上下排序，附属 cards 随行 |
| 拖拽 Chapter 列 | 调整章节顺序 |
| Scene Stacks | 同一格可堆叠多张卡片，支持折叠/展开 |
| Flip | 水平/垂直方向切换 |
| Zoom | 缩放，鸟瞰全局或聚焦局部 |

### 3.4 颜色编码双层系统

- **Plotline 级颜色**：每条情节线一个颜色，贯穿所有 cards
- **Card 级颜色**：单卡可独立设色，覆盖 plotline 颜色

创意用法：
- 场景状态（已写完 / 待写 / 需修改）
- 节奏标记（暖色 = 快节奏，冷色 = 慢节奏）
- POV 角色标记
- 重要性/优先级

### 3.5 筛选系统

Filter 按钮支持按以下维度筛选：Characters / Places / Tags / Colors / Custom Attributes。筛选后只高亮匹配 cards，其余模糊化。

### 3.6 Act Structure 三层嵌套

```
Acts（幕）
└── Chapters（章节）
    └── Scenes（场景）
```

层级名称可自定义。提供 Default View（顺序）、Stacked View（三维堆叠）两种视图。

### 3.7 Timeline ↔ Outline 双向同步

Outline 视图从 Timeline 自动生成，编辑任一视图会同步到另一个。这避免了手动维护两份数据。

---

## 四、Plottr 角色卡片系统

### 4.1 基础字段

| 字段 | 说明 |
|------|------|
| Name | 角色名 |
| Short Description | 简短描述（下拉菜单显示） |
| Category | 分类（Major / Minor / 自定义） |
| Image | 头像 |
| Notes | 自由笔记（富文本） |

### 4.2 内置角色模板（27+ 个）

**心理学/人格类型类：**

| 模板 | 核心字段 |
|------|---------|
| Enneagram（九型人格） | 人格类型、核心欲望、核心恐惧 |
| MBTI | 16 种人格类型 |
| Big 5 Personality（大五人格） | 开放性、尽责性、外向性、宜人性、神经质 |
| Maslow's Hierarchy（马斯洛需求层次） | 角色处于哪个需求层级 |
| Numerology（数字命理） | 5 个核心数字 |
| Rorschach Inkblot（罗夏墨迹） | 10 个投射性问题 |
| Proust Questionnaire（普鲁斯特问卷） | 35 个深度性格问题 |

**写作方法论类：**

| 模板 | 核心字段 |
|------|---------|
| Character Bio（角色传记） | 17 属性：Name / Nickname / Age / Gender / Race / Height / Education / Life Goals / Good Habits / Bad Habits 等 |
| Character Arc（角色弧线） | First Impression → Goal → Flaw → Aha! Moment → Realization |
| Goal, Motivation, Conflict (GMC) | 内外目标、动机、冲突 |
| Story Genius | Misbelief（错误信念）/ Want / Need / Backstory / Desire |
| Snowflake Method | 基于 Randy Ingermanson 的角色步骤 |
| Syd Field's Character Qualities | 4 个变化关键点 |

### 4.3 角色与 Timeline 的关联

- Scene Card 可关联角色
- Filter 按角色筛选 Timeline → 只高亮该角色出现的场景
- 为角色创建独立 Plotline → 在 Timeline 上追踪角色弧线

### 4.4 角色关系管理 — Plottr 的明显短板

- **无原生关系图谱**：没有节点连线的关系可视化
- **仅靠 Tags/Notes/Custom Attributes 管理关系**
- **Community Template "Character Relationships"** 部分弥补，但有跨书限制
- **无关系动态演变追踪**

### 4.5 Series Bible（系列圣经）

- 角色/地点在同一 Project 下的多本书间自动共享
- 确保跨书一致性（如配角的眼睛颜色不会前后矛盾）
- Series View 提供跨书宏观 Timeline，但需手动维护

---

## 五、设计启示 — 对 Director Agent 的优化建议

### 5.1 引入"结构模板"作为 OUTLINE 阶段的引导锚点

**现状**：`director-spec.md` 中 OUTLINE 阶段的引导是开放式的（世界观 → 人物 → 主线结构），但没有参考叙事结构模板。

**建议**：Director 在 OUTLINE 阶段的"主线结构设计"步骤中，应主动向用户推荐适合其故事类型的结构模板：

```
Director 引导流程（增强版）：

1. 确认作品类型和基调（已有）
2. 【新增】推荐 2-3 个适配的叙事结构模板
   - 通用类型 → Three Act / Hero's Journey / Save the Cat
   - 言情类 → Romancing the Beat (20 beat)
   - 推理类 → 12 Step Mystery Formula / Sleuth's Journey
   - 恐怖类 → Horror Beat Sheet
   - 角色驱动型 → Story Genius / Michael Hauge Six Stage
3. 用户选择或混合模板后，Director 按模板的 beat 结构引导填充具体内容
4. 每个 beat 提供 Goals + Key Points + Traps（常见错误提醒）
```

**价值**：
- 降低用户的空白恐惧（"我不知道该写什么"）
- 让 Director 的引导有方法论支撑，而非泛泛而谈
- Traps 机制让 Director 能预防性地提醒用户避免常见错误

### 5.2 支持多情节线并行规划

**现状**：`director-spec.md` 的 RULES 阶段有支线设计，但支线与主线的关系是文本描述，缺乏结构化的并行视图。

**建议**：在知识图谱的 `plot_events` 中增加 `plotline_id` 字段，使事件归属于具体的情节线：

```typescript
// 新增：情节线定义
interface Plotline {
  id: string;
  name: string;          // "主线" / "角色A弧线" / "爱情支线"
  color: string;         // hex 颜色编码
  type: 'main' | 'character_arc' | 'subplot' | 'theme';
  related_characters: string[];  // → characters[].id
}

// plot_events 增强
interface PlotEvent {
  // ...existing fields...
  plotline_id: string;   // → plotlines[].id（事件归属哪条线）
}
```

**价值**：
- 前端可实现类 Plottr 的多轨道时间线视图
- Director 可追踪每条情节线的推进情况，发现空白区间
- Reviewer 可检查支线是否按计划推进

### 5.3 RULES 阶段引入 Beat 级引导

**现状**：细纲粒度是"章节"，每章包含剧情事件、涉及人物、情感曲线等。

**建议**：在章节之上增加一层"Beat 结构"，作为宏观节奏的骨架：

```
rules.beat_structure
├── template_name          # 使用的模板名称（如 "Save the Cat"）
├── beats[]
│   ├── name               # beat 名（如 "Catalyst"）
│   ├── description        # 此 beat 的故事内容（用户填写）
│   ├── position_percent   # 建议位置（如 10%）
│   ├── chapter_range      # 对应章节范围（如 Ch.3-4）
│   ├── key_points[]       # 此 beat 必须达成的要素
│   └── traps[]            # 此 beat 常见的错误
└── pacing_notes           # 整体节奏备注
```

**价值**：
- Director 在 RULES 阶段可以"先填 beat → 再拆章节"，降低细纲构建的认知负荷
- Reviewer 审核时可以对照 beat 结构检查节奏是否偏离
- Writer 写作时知道当前章节在整体结构中的位置

### 5.4 场景级 Traps/Pivots 反馈机制

**现状**：Director 有一致性检查职责，但检查清单是静态的。

**建议**：Director 在每个创作阶段，根据用户选择的模板 beat，主动提供：
- **Key Points**：此阶段必须达成的叙事目标
- **Traps**：此阶段常见的创作错误（如"开局信息倾泻"、"中段支线喧宾夺主"）
- **Pivots**：推荐的转折方向

这不是硬性约束，而是"创作教练"式的软性建议。用户可以忽略，但 Director 必须提出。

---

## 六、设计启示 — 对知识图谱的优化建议

### 6.1 新增 Plotlines 层

**现状**：知识图谱四大块是 characters / plot_events / foreshadowing / conflicts，没有"情节线"的概念。

**建议**：新增第五大块 `plotlines`：

```
KnowledgeGraph
├── characters[]           # （已有）
├── plot_events[]          # （已有，增加 plotline_id）
├── foreshadowing[]        # （已有）
├── conflicts[]            # （已有）
└── plotlines[]            # 【新增】情节线
    ├── id
    ├── name               # 情节线名称
    ├── type               # main / character_arc / subplot / theme
    ├── color              # 前端可视化颜色
    ├── related_characters[]  # → characters[].id
    ├── related_conflicts[]   # → conflicts[].id
    ├── beat_structure     # 此线的节拍结构（可选）
    └── status             # active / resolved / suspended
```

**关联规则**：
- 每个 `plot_event` 必须归属至少一条 `plotline`
- 每条 `plotline` 的 `type: 'subplot'` 必须有 `merge_point`（回归主线的事件 ID）
- `plotline.status` 由 Reviewer 在每卷结束时更新

### 6.2 角色模型增强 — 借鉴 Plottr 的多维角色模板

**现状**：`characters` 模型有 personality_tags / key_events / relationships，但缺乏结构化的心理模型。

**建议**：扩展角色模型，支持可选的心理学维度：

```
characters[]
├── ...existing fields...
├── psychology             # 【新增】心理学画像（可选，按模板选填）
│   ├── template_type      # 使用的模板（enneagram / mbti / gmw / story_genius / custom）
│   ├── core_desire        # 核心欲望
│   ├── core_fear          # 核心恐惧
│   ├── misbelief          # 错误信念（Story Genius 核心概念）
│   ├── wound              # 心理创伤（backstory 中的关键事件）
│   └── custom_fields      # 自定义心理维度
├── arc                    # 【新增】角色弧线结构化
│   ├── initial_state      # 起点状态（First Impression）
│   ├── goal               # 外在目标
│   ├── inner_need         # 内在需求（与 goal 可能矛盾）
│   ├── flaw               # 致命缺陷
│   ├── aha_moment         # 顿悟时刻（→ plot_events[].id）
│   ├── final_state        # 终点状态
│   └── arc_type           # positive_change / negative_change / flat / corruption
└── plotline_id            # 【新增】该角色的专属弧线情节线（可选）
```

**价值**：
- Director 在 OUTLINE 阶段引导人物设计时，可以推荐角色模板（如"你要不要用 GMC 模型来梳理这个角色？"）
- `misbelief + wound` 是 Story Genius 方法论的核心，能帮助用户构建更有深度的角色
- `arc_type` 让 Reviewer 可以检查角色弧线是否按预期走向发展
- GraphBuilder 提取角色信息时有更丰富的结构化字段

### 6.3 前端可视化预留 — 类 Plottr 时间线视图

**现状**：前端有"知识图谱视图"（力导向图 + 事件时间线 + 伏笔追踪表），但没有多轨道时间线。

**建议**：在知识图谱视图中新增"时间线模式"，用 plotlines 驱动：

```
时间线视图设计：

横轴：章节编号（Ch.1, Ch.2, ...）
纵轴：plotlines[]，每条线一行

┌─────────┬──────┬──────┬──────┬──────┬──────┐
│         │ Ch.1 │ Ch.2 │ Ch.3 │ Ch.4 │ Ch.5 │
├─────────┼──────┼──────┼──────┼──────┼──────┤
│ 主线     │ [E1] │ [E3] │ [E5] │      │ [E8] │  ← 蓝色
├─────────┼──────┼──────┼──────┼──────┼──────┤
│ 角色A弧  │ [E2] │      │ [E6] │ [E7] │      │  ← 绿色
├─────────┼──────┼──────┼──────┼──────┼──────┤
│ 爱情线   │      │ [E4] │      │      │ [E9] │  ← 红色
├─────────┼──────┼──────┼──────┼──────┼──────┤
│ 伏笔     │ [F1] │      │      │ [F1→]│      │  ← 灰色虚线
└─────────┴──────┴──────┴──────┴──────┴──────┘

[E1] = plot_event，hover 显示详情
[F1] = 伏笔埋设，[F1→] = 伏笔引爆
空白格 = 该情节线在该章节无推进（Director 可标记为警告）
```

**与 Plottr 的关键区别**：
- Plottr 的时间线是用户手动维护；我们的由 GraphBuilder 从章节内容中自动提取和更新
- Plottr 没有伏笔轨道；我们的 foreshadowing 可作为独立轨道可视化
- Plottr 的筛选是前端操作；我们的 Director 可基于时间线数据主动发现问题（如某条线连续 3 章无推进）

### 6.4 角色关系网络 — 超越 Plottr 的明确方向

Plottr **没有原生关系图谱可视化**，这是其公认短板。我们的知识图谱已经设计了 `relationships[]` + `evolution[]`，天然支持：

- 节点连线的关系网络图（力导向图 / D3.js）
- 关系随剧情演变的动态可视化（按章节/事件筛选，查看关系在不同时间点的状态）
- 阵营图（按 conflict 的 parties 分组）

这是我们相对 Plottr 的**明确优势方向**，应在前端投入足够设计资源。

---

## 七、Director 引导策略增强 — 具体模板映射

### 7.1 INSPIRATION → OUTLINE 的模板推荐矩阵

Director 根据用户在 INSPIRATION 阶段确认的"作品类型 + 核心冲突类型"，推荐适配的叙事结构模板：

| 作品类型 | 冲突类型 | 推荐模板（优先级排序） |
|---------|---------|---------------------|
| 奇幻/冒险 | 外部对抗 | Hero's Journey → Three Act → Action-Adventure |
| 奇幻/冒险 | 内在成长 | Heroine's Journey → Story Genius → Character Arc |
| 言情 | 双主角关系 | Romancing the Beat → Romance Beat Sheet |
| 推理/悬疑 | 谜团驱动 | 12 Step Mystery → Sleuth's Journey → Cozy Mystery |
| 恐怖/惊悚 | 生存威胁 | Horror Beat Sheet → Fichtean Curve |
| 都市/现实 | 角色驱动 | Story Genius → Michael Hauge Six Stage → W Plot |
| 科幻（硬科幻） | 科学推演 | Three Act → Snowflake Method → Story Engines Blueprint |
| 科幻（太空歌剧） | 文明冲突 | Hero's Journey → Three Act → 太空歌剧四阶段模板 |
| 科幻（赛博朋克） | 体制对抗 | Fichtean Curve → 赛博朋克四阶段模板 → Seven Point |
| 科幻（末日废土） | 生存重建 | Three Act → 末日废土四阶段模板 → W Plot |
| 科幻（时间旅行） | 因果悖论 | Story Circle → 时间旅行五模式 → Seven Point |
| 武侠（成长型） | 从弱到强 | Hero's Journey → 武侠成长型五阶段 → Three Act |
| 武侠（复仇型） | 恩仇驱动 | 武侠复仇型四阶段 → Fichtean Curve → Seven Point |
| 武侠（悬疑型） | 江湖悬案 | 12 Step Mystery → 古龙式单元剧结构 → Sleuth's Journey |
| 玄幻/修仙 | 修炼变强 | 修仙四阶段 + 地图循环模板 → Hero's Journey |
| 网文（系统流） | 任务驱动 | 系统流四阶段模板 → 升级流循环结构 |
| 网文（无限流） | 副本通关 | 无限流副本链结构 → 单副本六步模板 |
| 网文（都市重生） | 先知布局 | 都市重生四阶段模板 → Three Act |
| 宫斗/宅斗 | 权谋智斗 | 宅斗→宫斗升级路线模板 → Three Act |
| 短篇 | 任意 | Larry Brooks Short Story → Story Spine |

### 7.2 OUTLINE 阶段增强引导话术示例

```
Director（检测到用户选择了"都市言情"类型）：

"根据你的故事类型，我推荐两种叙事结构供参考：

1. **Romancing the Beat**（20 个节拍）— 专为言情设计，
   四阶段：吸引 → 深化渴望 → 危机/分手 → 和解。
   适合双主角视角，每个阶段有明确的情感节拍。

2. **Save the Cat**（15 个节拍）— 通用但经典，
   特别适合需要强剧情推动的言情（不只是感情线）。

你想用哪种作为骨架？也可以混合使用，或完全自定义。"
```

### 7.3 RULES 阶段的 Beat 检查增强

Director 在 RULES 阶段按 beat 逐步引导时，可以利用模板的 Traps 机制：

```
Director（用户正在填写 "Catalyst / 触发事件" beat）：

"触发事件需要在故事的前 10% 出现。

⚠️ 常见错误：
- 触发事件太弱，读者不觉得主角的生活被真正打破
- 触发事件太突然，缺乏铺垫导致读者无法共情
- 把触发事件和开局混为一谈——开局是展示日常，触发事件是打破日常

你的触发事件是什么？主角的生活会被如何打破？"
```

---

## 八、总结：三层借鉴

| 层次 | 借鉴点 | 落地位置 |
|------|--------|---------|
| **Director 引导策略** | 模板推荐矩阵 + Beat 级引导 + Traps 机制 | `director-spec.md` 的 OUTLINE 和 RULES 阶段 |
| **知识图谱结构** | 新增 plotlines 层 + 角色心理学模型 + arc 结构化 | `architecture.md` 的知识图谱结构 |
| **前端可视化** | 多轨道时间线 + 关系网络图 + 双向同步 | `architecture.md` 的前端视图 |

### Plottr 做得好，我们直接学的：
1. **模板驱动的结构化引导** — 40+ 模板沉淀了大量叙事方法论
2. **多轨道并行的时间线视图** — 比纯文本大纲直观 10 倍
3. **颜色编码双层系统** — plotline 级 + card 级
4. **Scene Card 的 Custom Attributes** — 灵活扩展字段
5. **Filter 筛选** — 按角色/标签/颜色过滤视图

### Plottr 做得差，我们超越的方向：
1. **无角色关系图谱** — 我们的 relationships + evolution 天然支持
2. **无伏笔追踪** — 我们有 foreshadowing 独立模块
3. **无 AI 辅助** — Director 可以主动推荐模板、提醒 Traps、检查一致性
4. **无审核机制** — Reviewer 可以对照 beat 结构检查偏离
5. **无自动图谱更新** — GraphBuilder 从章节文本中自动提取实体和关系
6. **Timeline 手动维护** — 我们的 Timeline 由 GraphBuilder 驱动自动更新

---

## 附录：推荐的 Phase 1 模板优先级

Phase 1 无需实现全部模板，建议先内置以下 **14 个核心模板**（西方 + 中文类型各覆盖）：

**西方经典模板（8 个）：**

| 优先级 | 模板 | Beat 数 | 理由 |
|:------:|------|:-------:|------|
| P0 | Three Act Structure | 9 | 最通用，入门级 |
| P0 | Hero's Journey | 12 | 奇幻/冒险类刚需 |
| P0 | Save the Cat | 15 | 商业小说的标准结构 |
| P1 | Story Circle | 8 | 简洁版英雄旅程，适合短中篇 |
| P1 | Romancing the Beat | 20 | 言情类刚需 |
| P1 | 12 Step Mystery | 12 | 推理类刚需 |
| P2 | Story Genius | 16 | 角色驱动型作品 |
| P2 | Fichtean Curve | 6 | 惊悚/赛博朋克快节奏 |

**中文类型模板（6 个）：**

| 优先级 | 模板 | Beat/阶段数 | 理由 |
|:------:|------|:----------:|------|
| P0 | 玄幻/修仙四阶段 + 地图循环 | 4 阶段 + 卷循环 | 中文网文最大类型，覆盖修仙/玄幻 |
| P0 | 武侠成长型五阶段 | 5 阶段 | 武侠经典结构，金庸式叙事骨架 |
| P1 | 科幻（太空歌剧）四阶段 | 4 阶段 | 硬科幻/太空史诗刚需 |
| P1 | 科幻（赛博朋克）四阶段 | 4 阶段 | 近未来科幻热门类型 |
| P2 | 武侠复仇型四阶段 | 4 阶段 | 武侠第二大经典结构 |
| P2 | 都市重生四阶段 | 4 阶段 | 都市题材热门模板 |

后续通过 Community Templates 机制扩展更多类型（系统流、无限流、宫斗、末日废土等）。
