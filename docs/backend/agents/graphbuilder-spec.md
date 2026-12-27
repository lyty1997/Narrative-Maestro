<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《GraphBuilder Agent — 行为规范文档》的设计内容、约束与维护边界。
-->

# GraphBuilder Agent — 行为规范文档

> 后端 Agent 层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/director-spec.md`、`docs/backend/services/context-orchestrator-spec.md` 联动

---

## 1. 文档定位

本文档定义 GraphBuilder 在 Phase 1 中的完整行为规范：触发入口、抽取职责、规则化候选对齐、pending patch schema、导入路径中的特殊职责、异常处置以及 Phase 2 演进路径。

GraphBuilder 是知识图谱体系（`../../architecture.md §6`）的**唯一抽取入口**——所有"从文本到结构"的转换都收敛到本 Agent，不允许其他 Agent 直接写入正式图谱或绕过 pending 增量机制写入候选事实。

本文档不负责：

- 知识图谱的结构定义（见 `../../architecture.md §6 / §12`）
- pending 增量的系统级机制（见 `../../architecture.md §6.6`）
- 主归属判定与 plot_event 模型本身（见 `../../architecture.md §6.5.1`）
- Reviewer 如何消费 pending 增量（见 `reviewer-spec.md §4.2 / §6.3.2`）

---

## 2. 角色定位

### 2.1 核心角色

GraphBuilder 是**从文本到结构**的转换器——它读章节正文（或导入的素材文档），输出**候选**的结构化实体与关系增量，写入 `graph_pending_patches` 表，按 §7.4 核对来源和作者决定后才可合并进正式图谱。

它的核心职责：

- 抽取本章涉及的人物、事件、伏笔、冲突、地点、物品、势力、世界规则、力量体系节点
- 抽取跨实体关系（人物参与事件、事件推进 plotline、伏笔 setup/payoff、人物归属势力等）
- 推断 `plot_event` 的主归属 plotline 候选
- 对每条抽取结果做**规则化候选对齐**——判断是新实体还是疑似已有实体的更新
- 为每条结果附加**证据指针 + 结构化标签**（不出 LLM 自评置信度数值）

### 2.2 非目标

GraphBuilder **不承担**以下职责：

- 不决定是否采纳。Director 组织核对，有同次报告时一并展示，由作者决定
- 不做 LLM 自评置信度数值（避免系统性过度自信偏差）
- 不直接写入正式图谱。所有候选先隔离，再核对，只有作者明确采纳的有效范围可合并
- 主归属判定只产出规则化候选和证据指针，作者在核对流程中决定，图谱页只读
- 不做"手动全量重建"——Phase 1 不开放此入口（避免新手用户误把全篇炸掉）
- 不做内容合规审核（那是 ContentSafetyService，详见 `../../cross-cutting/content-safety.md`）、不做质量审核（那是 Reviewer）、不生成文本（那是 Writer）、不做前期引导（那是 Director）

### 2.3 与其他 Agent 的边界

GraphBuilder 与其他 Agent 的边界由 `../../architecture.md §4.1.1` 协作矩阵定义。本文档只展开 GraphBuilder 特有约束，不重复矩阵内容。

关键边界：

- 正常生成送审时在 Writer 产出 DRAFT 后抽取。其他入口见 §3.1，Writer 不写图谱
- Reviewer 消费 GraphBuilder 的 pending patch 做一致性审核，**不直接修改 pending 内容**——有异议通过审核报告反馈，最终修改由用户决策
- Director 负责协调章节、导入和确认规划后的抽取。正式合并必须遵守作者决定。
- Stylist 不与 GraphBuilder 交互

---

## 3. 触发时机与工作流位置

### 3.1 触发入口与跨阶段补跑

M1a 保留材料与待整理记录。M1b 完成[外部章节抽取](#外部章节抽取)，M1c 核对并合并。M2 首次接入与后续更新均由 Director 核对本次分析许可、来源和版本，按授权范围组织处理。未获许可不发起模型调用，定稿、迁入、重开或重新激活本身均不授权分析。作者仍可完全手写。

| 入口 | 触发方 | 触发时机 | 输出 |
|---|---|---|---|
| **正常生成送审** | Director | Writer 及可选 Stylist 完成后、Reviewer 执行前 | 关联本次审核的单章候选 |
| **已确认正文** | Director | 首次补跑及后续确认新版本时，含审后定稿、自主定稿和批量迁入旧作 | 按章核对[当前定稿](../../frontend/editor-and-author-mode.md)，即使没有细纲或同次报告也可出候选 |
| **大纲或分章细纲** | Director | 首次补跑待整理内容，之后在作者确认变更时重跑 | 绑定确认版和受影响范围，规划不作已发生事实 |
| **M4 完整导入分析** | Director | 完成 `IMPORT_ANALYSIS` 阶段后 | 多章节、多素材候选，见 §9。M2 接入旧作无须此阶段 |

普通编辑、预览、撤销、重做和自动暂存不能单独触发抽取。恢复旧稿后以本次确认版为准。先核对作者、作品、原件、版本与本次任务，重复处理不产生重复结果。失败或新确认先到时保留当前待整理状态，旧任务不能替新版本结案。由图谱回到原件修订，不开放手动全量重建或直接改图。

迁入的原件与作者已确认的规划须能按准确版本补跑。只处理许可范围，保留材料性质。现有章节和导入的来源类型、段落证据示例未覆盖规划变更、无报告来源及其确认链的持久化契约。[#333](https://github.com/lyty1997/Narrative-Maestro/issues/333) 实施前确认来源标识、证据定位、幂等、计量、任务及状态变更。禁止把规划伪装成正文或导入调用。

补跑时按[迁入与取材规则](director-spec.md)保留原件性质和稳定章节身份。自主定稿不伪造送审证据，缺章摘要不能冒充正文原句，预写和未来约束不能直接变成事实。[场景卡片](../../frontend/director-and-author.md)在 #336、#338 完成后交付。拖动卡片或标记进展不直接改写正式图谱，涉及大纲、细纲的调整仍以作者最终确认的版本为准。补跑不要求给旧作补做整书评审，也不解除 [#339 的续写暂停](../../phase1-scope.md)。

### 3.2 章节抽取的工作流时序

完整章节生产链时序见 `reviewer-spec.md §3.2`；以下展开 GraphBuilder 内部职责的细节：

```plantuml
@startuml
skinparam backgroundColor transparent
actor 用户
participant Director
participant GB as "GraphBuilder"
database Context as "Context\nOrchestrator"
database KG as "Knowledge\nGraph\n(正式)"
database Pending as "graph_pending_patches"
database ES as "EventStore"

Director -> GB : 触发抽取 (chapter_id)
GB -> Context : assemble(task_kind=graphbuilder_extract)\n本章原文 + 正式图谱快照 + plotline 列表

Context -> KG : 读取已有实体快照
KG --> Context
Context --> GB : AssembledContext (task_id)

GB -> GB : LLM 调用：按实体类型分段抽取\ncharacters、plot_events、...\n附 evidence_refs + provenance 标签
GB -> GB : LLM 调用：抽取关系层\n依赖节点抽取结果

GB -> GB : 规则化候选对齐\n名字、别名、外观、上下文匹配\n→ 4 档 alignment_status
GB -> GB : 主归属 plotline 候选推断\n结合细纲 + 已有 plotline 列表

GB -> Pending : 写入 pending_patch\nby_type 分段 + relationships
Pending --> GB : patch_id
GB -> ES : 写入 graph.patch_created 事件
GB -> Context : closeTask(task_id, success)
GB --> Director : pending_patch_id
@enduml
```

### 3.3 工作流约束

- GraphBuilder 不并行处理多个章节——同一项目同一时刻最多一个抽取任务（避免 pending patch 顺序错乱）
- 完成凭据和冻结差异与任务终态一起提交。先结束抽取再允许 Reviewer 启动。审核未结束不得补抽、替换或改写候选。
- 抽取过程中如遇 LLM 失败、输出 schema 不齐、关系层无法解析，按 §10 异常路径处置
- 抽取结果**永远不直接修改正式图谱**——这是系统级硬约束，违反等同于污染图谱

### 3.4 任务内受控自驱 ReAct

GraphBuilder 的抽取任务采用 `../../architecture.md §8.7.2.1` 的任务内受控自驱 ReAct loop。它需要一定自主性，因为"抽实体 → 查已有实体 → 候选对齐 → 抽关系 → 回查证据"天然是多轮过程；固定一两次 LLM 调用容易漏掉同名人物、别名、跨章关系或 pending 中的模糊候选。

允许自驱的行为：

- 抽取节点后，按实体类型自主查询正式图谱快照，做 "新实体 vs 已有实体" 候选对齐。
- 对 `candidate_match` / `ambiguous` 条目回查章节片段、别名、外观、上下文关系，补足 evidence refs。
- 关系层解析不稳定时，回查已抽节点与本章原文片段，再重试关系抽取。
- 主归属 plotline 候选不足时，读取当前章节细纲和 plotline 列表做二次推断。

红线：

- 自驱循环只能产出 pending patch，不得直接写正式图谱。
- 不得把 LLM 自评置信度数值当成合并依据；仍使用规则化候选对齐状态与证据指针。
- 不得并行处理同一项目的多个章节抽取任务。
- 达到 tool round 上限、连续无新增候选或证据不足时，必须以 `no_new_information` / `uncertain_needs_user` / `circuit_breaker` 结束，并把未决项标记为 `requires_review: true`。

---

## 4. 输入上下文基线

### 4.1 继承通用基线

GraphBuilder 的上下文装配**继承** `../../architecture.md §8.5 通用上下文基线`。装配的具体调用接口、Agent 差异化权重、Token 预算等详见 `docs/backend/services/context-orchestrator-spec.md §4-§5`。

### 4.2 GraphBuilder 的差异与附加强基线

GraphBuilder 与 Writer / Reviewer 的差异在于：它**最不需要远期信息**，最需要"本章原文"与"已有实体快照"。

附加强基线：

- **本章 DRAFT 原文**（必须项，最高权重）
- **正式图谱快照**——已有的人物、事件、伏笔、plotline 等实体清单（用于规则化对齐与判定"新 vs 已有"）
- **当前章节细纲**——辅助主归属推断（细纲提示了本章应推进的 plotline）
- **plotline 列表 + 类型**（主线、角色线、爱情线、支线、真相线、主题线）
- **最近 N 章的 plot_event 简表**——辅助跨章关系判断

不需要装配：

- 远期伏笔的全文铺设细节（只需 setup / payoff 状态摘要）
- 历史 Arc 摘要（只需当前 Arc 的关键人物、势力变化）
- 完整世界规则细则（只需本章涉及的子集，由 Orchestrator 按 in-scope 标签裁剪）

---

## 5. 抽取职责

### 5.1 抽取对象

GraphBuilder 抽取 10 类实体节点 + 1 段关系层：

**10 类节点实体**（与 `../data/data-model.md` 一一对应）：

1. `characters` 人物
2. `plot_events` 剧情事件
3. `plotlines` 叙事线（仅当本章引入新 plotline 候选时；通常 plotline 由用户在 OUTLINE 阶段建立，GraphBuilder 不轻易新建）
4. `foreshadowings` 伏笔（含 setup / payoff 候选）
5. `conflicts` 冲突
6. `factions` 势力
7. `locations` 地点
8. `items` 关键物品
9. `world_rules` 世界规则（GraphBuilder 一般不主动新增；新增必须 `requires_review: true`）
10. `power_systems` 力量体系

**关系层**：跨实体关系增量（人物参与事件、事件推进 plotline、伏笔 setup/payoff、人物归属势力等）

### 5.2 prompt 内部按实体类型分段

Phase 1 是单次 LLM 调用产出全部 10 类实体 + 关系层，但 prompt 内部**严格按实体类型分段组织**：

```
[抽取任务总说明]
请从下面的章节正文中按以下 10 类实体抽取...

[节点抽取段 1：characters]
请输出本章涉及的所有人物，按以下 schema...

[节点抽取段 2：plot_events]
...

[节点抽取段 N：power_systems]
...

[关系层]
请基于上述抽取的节点，输出跨实体关系...
```

这种分段组织的目的：

- Phase 1 单 LLM 内部仍然结构清晰，输出 schema 稳定
- **Phase 2 NARM-5 拆并行子抽取器时，每个子抽取器直接复用对应段的 prompt 模板**，不需要从头重写
- 失败粒度可定位（如果 plot_events 段输出 schema 不齐，至少其他段不受影响）

### 5.3 关系抽取（依赖节点抽取先完成）

关系层必须在节点抽取**之后**进行——因为关系需要引用节点的 ID。Phase 1 实现：

- 单 LLM 调用先输出全部节点（含临时 `local_id`），再输出关系（引用 `local_id`）
- 或两次 LLM 调用：第一次抽节点，第二次基于节点结果抽关系

Phase 2 NARM-5 时：10 个节点子抽取器并行 → 全部完成后由 1 个关系子抽取器汇总抽关系——这是 N+1 级并行（不是纯并行）。GraphBuilder 内部要保证关系层引用的节点 `local_id` 在最终 patch 中可解析。

### 5.4 主归属推断

每个新抽取的 `plot_event` 必须推断**主归属 plotline**（`../../architecture.md §6.5.1`）。GraphBuilder 的推断方法：

1. **候选集合**：从已有 plotline 列表中挑出当前章节涉及的候选（参考章节细纲、最近几章 plot_event 的主归属分布）
2. **匹配逻辑**：根据本事件的关键词、参与人物、所在场景与候选 plotline 的描述做语义对照
3. **输出结构化**（不出置信度数值）：
   - `primary_plotline_id`：候选 plotline ID
   - `primary_plotline_provenance`: `'direct_text'` | `'inferred_from_context'`
   - `primary_plotline_alignment_status`: `'exact_match'` | `'candidate_match'` | `'ambiguous'` | `'new'`
   - `primary_plotline_evidence_ref`：支撑此推断的章节段落指针 + 候选 plotline 描述指针

主归属由作者在核对流程中结合原文裁决。图谱页只能定位和回源。换版后重新核对，历史选择不能永久覆盖新证据。

---

## 6. 规则化候选对齐

### 6.1 对齐目标

对每条新抽取的实体，GraphBuilder 必须判断："这是新实体，还是疑似已有实体的更新或别名？"

**关键原则**：判定走**规则化算法**，不让 LLM 自评 `is_new` 或置信度数值。LLM 只负责抽取（这章里出现了谁、干了什么），对齐由代码侧规则确定。

### 6.2 四档对齐状态

| 状态 | 规则 | 处置 |
|---|---|---|
| `exact_match` | 名字完全一致 + 别名集合重叠 ≥ K 项（K 默认 1） | 自动作为 `update` patch 针对现有实体 |
| `candidate_match` | 名字编辑距离低于阈值，或别名部分匹配，或外观/标签重叠度高 | 作为"候选对齐"，`requires_review: true`，建议目标实体 ID |
| `ambiguous` | 匹配到多个现有实体（多个 candidate_match 候选并存） | `requires_review: true`，列出所有候选 |
| `new` | 无任何匹配 | 作为 `create` patch 新建实体 |

### 6.3 对齐算法

对齐算法**纯代码层**实现，不调用 LLM：

- **名字精确匹配**：标准化（去空格、全角半角统一、大小写归一）后做哈希比对
- **名字模糊匹配**：Levenshtein 距离或 Jaro-Winkler 相似度（阈值默认 0.85，可配置）
- **别名集合匹配**：现有实体的 `aliases` 字段（jsonb 数组）与新抽取实体的 `aliases` 做集合交集
- **外观、标签重叠**：人物的 `personality` / `role_function`、地点的 `tags`、物品的 `category` 等字段做规则化重叠度计算
- **出现上下文**：当前 plotline、场景与候选实体的历史出现 plotline 列表做重叠

四档状态由这些子规则的组合判定。每档的具体规则配置在技术规范阶段敲定。

### 6.4 对齐结果的处置规则

- `exact_match` → 直接作为 `update` 写入 patch 的 `by_type.<type>.updates` 段
- `candidate_match` 或 `ambiguous` → 写入 `by_type.<type>.candidates` 段，`requires_review: true`，包含候选列表
- `new` → 写入 `by_type.<type>.creates` 段

Reviewer 在 structural 轮重点核对 `requires_review: true` 的条目，见 `reviewer-spec.md §6.3.2`。有无同次报告均按 §7.4 复核作者实际采纳的范围。

---

## 7. pending patch schema

### 7.1 patch 顶层结构

```typescript
interface PendingPatch {
  patch_id: string;
  project_id: string;
  chapter_id: string;
  source: 'chapter_extract' | 'import_analysis';   // 原有两种来源，新增来源与确认依据的契约待确认
  status: 'pending' | 'merged' | 'discarded';
  created_at: string;
  resolved_at?: string;

  by_type: {
    characters: EntityTypePatch<CharacterDelta>;
    plot_events: EntityTypePatch<PlotEventDelta>;
    plotlines?: EntityTypePatch<PlotlineDelta>;        // 通常为空
    foreshadowings: EntityTypePatch<ForeshadowingDelta>;
    conflicts: EntityTypePatch<ConflictDelta>;
    factions: EntityTypePatch<FactionDelta>;
    locations: EntityTypePatch<LocationDelta>;
    items: EntityTypePatch<ItemDelta>;
    world_rules?: EntityTypePatch<WorldRuleDelta>;     // 通常为空
    power_systems?: EntityTypePatch<PowerSystemDelta>; // 通常为空
  };

  relationships: RelationshipDelta[];

  metadata: {
    extraction_model: string;       // 抽取使用的 LLM 模型 ID
    extraction_event_id: string;    // EventStore 中对应的 graph.patch_created 事件 ID
    requires_review_count: number;  // requires_review=true 的条目总数（供 Reviewer 优先排序）
    partial_segments?: string[];    // 输出 schema 不齐的段（如 ['plot_events']）
    alignment_warning?: boolean;    // 对齐冲突过多时设 true
    dropped_relationships?: number; // 解析失败被丢弃的关系条目数
  };
}

interface EntityTypePatch<TDelta> {
  creates: TDelta[];      // alignment_status = new
  updates: TDelta[];      // alignment_status = exact_match
  candidates: TDelta[];   // alignment_status = candidate_match | ambiguous
}
```

### 7.2 EntityDelta（节点抽取条目）

每条节点抽取条目都遵循统一头部 + 类型特定 payload 结构：

```typescript
interface EntityDeltaBase {
  local_id: string;                    // patch 内临时 ID，merge 时映射为正式 ID
  alignment_status: 'exact_match' | 'candidate_match' | 'ambiguous' | 'new';
  target_entity_id?: string;           // exact_match / candidate_match 时的目标实体 ID
  candidate_entity_ids?: string[];     // ambiguous 时的多候选 ID 列表
  
  provenance: 'direct_text' | 'inferred_from_context';
  evidence_refs: EvidenceRef[];        // 至少 1 条原文段落指针
  requires_review: boolean;            // 由规则决定（如跨卷出场人物一定 true）
  
  payload: unknown;                    // 类型特定字段
}
```

PlotEventDelta 示例（含主归属候选字段）：

```typescript
interface PlotEventDelta extends EntityDeltaBase {
  payload: {
    summary: string;
    primary_plotline_id?: string;
    primary_plotline_provenance?: 'direct_text' | 'inferred_from_context';
    primary_plotline_alignment_status?: 'exact_match' | 'candidate_match' | 'ambiguous' | 'new';
    primary_plotline_evidence_ref?: EvidenceRef;
    flags?: { is_climax?: boolean; is_highlight?: boolean; is_reward?: boolean; is_twist?: boolean };
  };
}
```

### 7.3 RelationshipDelta（关系抽取条目）

```typescript
interface RelationshipDelta {
  local_id: string;
  rel_type:
    | 'character_in_event' | 'event_advances_plotline' | 'event_triggers_conflict'
    | 'foreshadowing_setup' | 'foreshadowing_payoff' | 'character_belongs_to_faction'
    | 'event_in_location' | 'event_uses_item' | 'event_violates_rule'
    | string;

  source_local_id?: string;     // 引用 patch 内 local_id（节点段抽取）
  target_local_id?: string;
  source_entity_id?: string;    // 或直接引用已有实体 ID
  target_entity_id?: string;
  
  alignment_status: 'exact_match' | 'candidate_match' | 'ambiguous' | 'new';
  provenance: 'direct_text' | 'inferred_from_context';
  evidence_refs: EvidenceRef[];
  requires_review: boolean;
  payload?: Record<string, unknown>;     // 关系特定属性
}
```

### 7.4 patch 生命周期

#### 外部章节抽取

**#348 M1 已确认设计。** 通过[任务接口](../api/m1-api-contract.md#外部写作工具契约)接入外部 GraphBuilder，复用证据、对齐与核对规则。M1b 在合并功能上线前即可存候选、版本、差异与证据。M1c 补正式合并和后续读取。仅处理本章已选的原稿或本轮候选稿。下文全类型、内置模型、同次审核和 AGE 合并仍归 M2 #336。预检与写入共用下列校验。

- 输入 `patch={entities[],relationships[]}`，通常合计 1–100 条，零条仅限下述完整空增量，沿用正文写入体积上限。每项有本批唯一 `item_id`、非空 `evidence_refs[]`。证据为同一 `source_id` 的 `{start,end,quote}`，按原文 Unicode 码点从零起、左闭右开，原换行不变。服务端逐字核对版本与范围。证据只能证明原句存在，推断仍待作者判断。
- 实体带 `type:character/location/item/plot_event`、非空 `name` 与 `fact`，关系带 `from`、`to` 与非空 `predicate`。端点为 `{item_id}` 或 `{entity_id}` 之一，指向本批实体项或获准可见的本书实体。各 ID 均为 UUID。文字各至多 1000 码点。任务和来源由服务端绑定。禁止客户端传最终状态、置信度、正式 ID 分配或审定版本。服务端按 §6 对齐，填充 §7 的候选、来源和待确认项，外部来源不用虚构模型名。
- 预检不持久化。无图谱读取权时只允许本批端点，预检与提交回执不返回已有实体的匹配、名称或数量。正式提交逐项复验，悬空关系、越界、混源或无证据整批失败。重名保持待核对，确认时显式指定现有实体或选择新建。关系两端必须已确认或本次一并确认。更新保留旧事实的适用时期，不覆盖旧版。M1 不自动推断角色知情、规划兑现或人物身份。

**完成凭据。** 服务端为每次选定来源的抽取签发唯一轮次，冻结来源版本、摘要和比较基线。提交另传 `coverage:[{start,end}]` 与 `outcome:changes/empty`。区间必须有序、无重叠、无缺口并覆盖非空全文。`changes` 必须有条目。`empty` 要求两数组均空、附非空 `empty_reason`，记录已完成检查而无增量，保留整稿可核对范围和空差异，由 Reviewer 对照正文查漏。覆盖记录只能证明提交的范围，不能证明模型实际理解了每个字。失败、缺段、跳过、权限不足均无完成凭据，不能沿用前一轮成功代替。

提交、冻结只读差异、记录任务成功及回执在同一事务内完成。候选内容不可就地改写，新抽取生成新轮次和候选。新轮开启即停止使用旧审核资格。记录正文、候选内容、核对决定三种独立版本，搁置或拒绝不篡改原内容。作者在 M1c 才能逐项核对，空增量无可采纳条目。
- 提交后固定原章、原文版本及候选谱系。作者确认事实前，须已将该原件确认为有效正文。来源为外部候选时须有从该候选完整采纳到定稿的明确版本链，正文逐字相同也不能替代该链。局部采纳、另存、改字或回退均要求对最终稿重新抽取。撤回分享立即禁止外部再读和迟到提交。此前已收到的提案由本人在网页重新作决定，不能复用撤权前未提交的选择。无同次报告也可核对，不能编造审核。正式图只带入采纳项，搁置可继续，拒绝保留证据。后续来源失效时按[事实读取](../services/context-orchestrator-spec.md#外部任务取材)隔离。

#### 共用核对与后续里程碑

**作者核对的共同规则（#336）。** 获准分析、确认正文、采纳推断是三个决定。原文按[前情规则](../services/context-orchestrator-spec.md)独立取用。未确认推断不得进入正式图、已发生时间线或作为后续事实。Director 在审核流程中展示可回查的原句、位置、版本及关系两端，允许分组采纳、逐项拒绝或搁置。同名、有歧义或端点未决时必须单独明确对齐，不能默认合并。

- 同次审核包含候选时，核对报告、目标正文、上游依据和本次批准所涵盖的具体候选。修改或阻塞不合并本次候选。
- 没有同次报告时，含自主定稿、旧作确认、规划及事后补跑，直接依据有效原件与作者本次对候选的明确选择。不得借旧报告、正文批准或分析许可代签。无需补造审核请求。批准后产生的意图候选另按 #185 核对。
- 合并前再次核对授权、原件、候选版本、对齐对象与作者决定。迟到、撤权、换稿或重放不能多写或错写。拒绝与搁置保留记录，独立有效的既有事实不受影响。

下表为已有同次送审路径的事件映射。无同次报告、部分采纳和搁置需要可追溯到各自决定，具体事件、状态和事务边界另行确认。

| 状态变更 | 触发 | EventStore 事件 |
|---|---|---|
| 创建（pending） | GraphBuilder 完成抽取 | `graph.patch_created` |
| pending → merged | Director 仅提交作者在本次 APPROVED 中明确采纳的有效范围 | `graph.patch_merged`（带 `cause_event_id` 指向 `chapter.approved`） |
| pending → discarded | 章节进入 REVISING / BLOCKED | `graph.patch_discarded` |

Knowledge Graph Service 对已核实获准的范围原子合并（PG 事务 + AGE 图写入）。

- `creates` 段直接 `INSERT`
- `updates` 段对目标实体做合并 update
- `candidates` 段须由作者**显式确认对齐目标**后才能合并。搁置项保留待核记录，拒绝项保留决定，两者均不合并。

### 7.5 实体状态机迁移规则（伏笔）

伏笔状态字段（`foreshadowings.status`）跨章节渐进迁移，由 GraphBuilder 抽取写入（详见 §5 抽取职责）或作者通过源头编辑触发（架构 §6.0 派生性原则）。机器可读真相源如下，"伏笔状态非法跳转"校验器以本表为唯一数据源：

```typescript
type ForeshadowingStatus = 'setup' | 'developing' | 'paid_off' | 'forgotten';

/**
 * 伏笔状态机合法转移（机器可读真相源）。
 * 架构层关系图见 ../../architecture.md §6.1；存储字段定义见 ../data/data-model.md `foreshadowings.status`。
 *
 * 迁移驱动方：
 * - 抽取驱动：GraphBuilder 在后续章节抽取时检测引用 → developing；检测 payoff 事件 → paid_off（同时回填 payoff_event_id）
 * - 源头驱动：作者修改大纲 / 细纲 / 章节正文导致 GraphBuilder 重抽取后状态变化；或作者主动标注遗忘
 * - 修复驱动：作者重新激活被遗忘的伏笔（forgotten → developing），后续章节再抽取走 developing → paid_off
 *
 * - paid_off 是终态：兑现不可逆（要"反兑现"必须通过源头编辑回到上游章节删除 payoff 事件 → GraphBuilder 重抽取触发新一轮状态迁移）
 * - forgotten → paid_off 不直接允许：必须先 developing 再 paid_off，避免跨过"被引用建构"阶段的隐式兑现
 */
const ALLOWED_FORESHADOWING_TRANSITIONS: Readonly<Record<ForeshadowingStatus, ReadonlyArray<ForeshadowingStatus>>> = {
  setup: ['developing', 'paid_off', 'forgotten'],
  developing: ['paid_off', 'forgotten'],
  paid_off: [], // 终态
  forgotten: ['developing'],
};

/** 伏笔新建时的初始状态（GraphBuilder 抽取到 setup 事件时 INSERT） */
const FORESHADOWING_INITIAL_STATE: ForeshadowingStatus = 'setup';
```

---

## 8. 证据链约定

GraphBuilder 的输出严格遵循 `../../architecture.md §7.0 证据链驱动的审核转译`原则：

- 每条 `EntityDelta` 必须有至少 1 条 `evidence_refs`（原文段落指针）
- 每条 `RelationshipDelta` 必须有至少 1 条 `evidence_refs`
- 主归属推断必须有 `primary_plotline_evidence_ref`
- 缺少证据指针的抽取条目**不得写入 patch**——LLM 输出阶段就拒绝

证据指针类型主要是 `chapter_paragraph`（章节段落范围），因为 GraphBuilder 的判断依据来自章节正文。

---

## 9. M4 完整导入路径中的 GraphBuilder 职责

### 9.1 导入触发

导入路径下，GraphBuilder 在 Director 完成 `IMPORT_ANALYSIS` 阶段（详见 `../../architecture.md §9.3`）后被触发，对**全部已识别且获准分析的素材文档**做语义抽取——可能涉及多章节、多设定文档、多人物档案。

### 9.2 导入抽取的特殊性

与章节抽取不同：

- 输入不是单章 DRAFT，而是导入素材集（多份 markdown、docx、自有设定文档等）
- 不依赖 Writer 产出（导入阶段没有 Writer 介入）
- 同一批可能产生多个 pending patch（按文档来源、章节切分）
- 抽取规模大——单次抽取可能产生数百个新实体

### 9.3 导入 patch 的合并策略

导入 patch 的 `source` 字段为 `'import_analysis'`。Phase 1 的合并策略：

- Director 仅对作者已明确采纳、来源仍有效的候选发起合并。确认导入结构、同意分析、批量批准已有正文均不等同于采纳全部推断。未确认或有歧义的候选单独保留。
- 合并失败的 patch（如对齐冲突、跨 patch 引用断裂）保留为 `pending`，提示用户分批处理
- 导入 patch 的 EventStore 事件 `kind = 'graph.patch_merged'`，`cause_event_id` 指向 `import.analysis_confirmed`，该决定须能核实具体采纳范围。M2 的旧作接入按 §7.4 独立核对。

Phase 2 的 NARM-6 会做"导入语义重建的文件级子 agent 并发"——每个文件交给一个子抽取器并行处理，最后合并 patch。Phase 1 的导入 patch schema 已经为此预留（每个 patch 自带 `source` 与文档来源标识）。

---

## 10. 异常路径与失败处置

### 10.1 LLM 抽取失败

LLM 调用失败（超时、网络中断、内容拦截）时：

- 走 Context Orchestrator 的熔断器（`../services/context-orchestrator-spec.md §5.2.3`）：连续 3 次失败 → `CircuitBreakerTripped`
- 已部分产出的 LLM 结果**不写入 patch**（避免半截抽取污染）
- 抽取失败时提示重试、另选获准路径或自主定稿。跳过抽取即跳过本轮审核，禁止继续派发 Reviewer。
- 写入 EventStore 的 `graph_extract_failed` 事件，记录失败原因

### 10.2 输出 schema 不齐 / 段落丢失

某段（如 `plot_events`）输出 schema 不齐时：

- 该段标记 `extraction_status: 'partial'`
- 其他段正常写入 patch
- 在 `metadata.partial_segments` 列出未完成的段
- Reviewer 收到带 `partial` 标签的 patch 后，在审核报告中标注"图谱抽取不完整"，让用户决策是否重抽

### 10.3 对齐冲突过多

如果一个 patch 中 `requires_review: true` 的条目超过阈值（默认 30%），说明本次抽取与现有图谱差异过大——可能是某条人物 / plotline 名字变更导致大量误判：

- 标记 `metadata.alignment_warning: true`
- Director 在用户侧弹出提示"本次抽取与现有图谱差异较大，建议人工审视"
- 不自动 merge，等待用户决策

### 10.4 跨实体关系无法解析

关系层引用的 `local_id` 在节点段中未出现 / 未对齐：

- 该关系条目丢弃
- `metadata.dropped_relationships` 计数 +1
- Reviewer 审核时可参考此信息判断是否需要重抽

---

## 11. Phase 1 边界与约束

- 触发与补跑见 §3.1。作者从原件修订，图谱只读。
- 不出 LLM 自评置信度数值；改用规则化结构化标签（`provenance` / `alignment_status` / `requires_review`）
- 不做实体自动合并的最终判定——`candidate_match` / `ambiguous` 一律 `requires_review: true`
- 单次抽取覆盖 10 类实体 + 关系层（单 LLM 调用，prompt 内部分段）
- 单一项目同一时刻最多一个抽取任务
- 主归属判定走规则化候选 + 用户最终确认（不靠 LLM 自评置信度）
- `world_rules` / `power_systems` / `plotlines` 三类一般不主动新增；新增必须 `requires_review: true`
- GraphBuilder 走 Context Orchestrator 三层治理的 Layer A（装配）+ Layer C（任务边界）；Layer B 运行齿轮在 Phase 1 通常不触发

---

## 12. Phase 2 演进路径

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| **NARM-5 按实体类型子抽取器并行化** | 把单 LLM 调用拆成 10 个节点子抽取器并发 + 1 个关系子抽取器汇总 | Phase 1 的 prompt 已按实体类型分段；patch schema 已按 `by_type` 分段；接口不变 |
| **NARM-6 导入语义重建的文件级子 agent 并发** | 导入路径下每个文件分配一个子抽取器并行 | Phase 1 已有 `source: 'import_analysis'` 标识与多 patch 支持 |

整体演进只是把"串行 LLM 调用"换为"并行 LLM 调用"，schema、对齐算法、生命周期、EventStore 事件契约**全部不变**。

---

## 13. 与其他设计文档的关系

- `../../architecture.md §6.5 / §6.5.1 / §6.6`：知识图谱模型、主归属判定流程、pending 增量机制——本文档展开 GraphBuilder 在这些机制中的具体行为
- `../../architecture.md §4.1.1`：协作矩阵的 GraphBuilder 行——本文档不重复
- `../data/data-model.md`：图谱节点表、`graph_pending_patches` 表 schema——本文档的 EntityDelta / RelationshipDelta 是其抽取期对应物
- `../../architecture.md §7.0`：证据链原则——本文档 §8 严格遵循
- `../../architecture.md §8.7 / §5`：上下文治理三层模型——GraphBuilder 走 Layer A + Layer C，单次抽取通常不涉及 Layer B
- `reviewer-spec.md §4.2 / §6.3.2`：Reviewer 如何消费 pending 增量——本文档保证 patch schema 与 Reviewer 消费契约一致
- `director-spec.md`：Director 是触发与 merge 的唯一入口
- `../services/context-orchestrator-spec.md §3.1 / §4.2`：装配接口 `task_kind: 'graphbuilder_extract'`、Agent 差异化权重表
