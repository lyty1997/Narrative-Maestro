<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Stylist Agent + 可插拔扩展 Agent 框架 — 行为规范文档》的设计内容、约束与维护边界。
-->

# Stylist Agent + 可插拔扩展 Agent 框架 — 行为规范文档

> 后端 Agent 层（扩展 Agent 框架）| 真相源 | 与 `docs/architecture.md`、`docs/backend/agents/writer-spec.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/services/context-orchestrator-spec.md`、`docs/backend/services/llm-gateway-spec.md` 联动

---

## 1. 文档定位

本文档定义两件事：

1. **可插拔扩展 Agent 框架**（系统级抽象）：4 核心 Agent 之外，系统支持注册任意数量的扩展 Agent 到固定的扩展点上。本文档定义扩展点、注册机制、生命周期、配置接口
2. **Stylist Agent**（首个扩展实例）：Phase 1 唯一启用的扩展 Agent，注册到 `post_draft` 扩展点；负责 Writer DRAFT 完成后的文风层 polish

未来更多扩展（如 `DialogueStylist` / `HighlightStylist` / `PoeticStylist`）都按本文档定义的框架接入，不需要再修改架构。

本文档不负责：

- 4 核心 Agent 的行为（见 `director-spec.md` / `writer-spec.md` / `reviewer-spec.md` / `graphbuilder-spec.md`）
- 上下文装配（见 `../services/context-orchestrator-spec.md`）
- LLM 调用本身（见 `../services/llm-gateway-spec.md`）

---

## 2. 可插拔扩展 Agent 框架

### 2.1 设计动机

中文与英文的语言风格差异巨大；不同 LLM 模型（DeepSeek / Kimi / GLM 各家中文语感、Phase 2 接入的 Claude / GPT / Gemini）对中文的把握各有特色；同一作品的不同章节可能需要不同的风格强化（高潮要紧绷、对白要个性化、抒情段要诗化）。"一个固定的 Stylist 用一个固定模型" 无法覆盖这些场景。

**框架的价值**：把"扩展 Agent" 设计为**第一公民**——用户可以在项目级注册任意数量的扩展、为每个扩展独立选模型、按扩展点编排执行顺序。

### 2.2 扩展点（Hook Points）

Phase 1 定义 5 个扩展点（仅 `post_draft` 启用，其他预留）：

| 扩展点 | 触发时机 | 输入 | 输出 |
|---|---|---|---|
| **pre_draft** | Writer 启动前 | 章节细纲 + 上下文基线 | 修订过的细纲 / 额外提示词（不修改章节本身） |
| **post_draft** | Writer DRAFT 完成后、GraphBuilder 抽取前 | DRAFT 章节正文 | polish 后的章节正文（仅文本表达层修改，剧情结构与实体不变） |
| **pre_review** | Reviewer 启动前 | 章节正文 + 装配的审核上下文 | 修订过的审核上下文 / 额外的审核维度提示 |
| **post_approval** | 章节 APPROVED 后 | 章节正文 + 审核报告 + 用户决策 | 副作用动作（如同步到外部 / 通知 / 自动备份触发） |
| **pre_export** | 导出前 | 章节集合 + 导出格式 | 修订过的导出内容（如格式美化、章节标题统一） |

每个扩展点接收上一阶段的输出 + 当前上下文，产出可被下一阶段消费的内容。

### 2.3 Agent 注册机制

扩展 Agent 通过 `Extension Registry` 服务注册（`../../architecture.md §4.2`）：

```typescript
interface ExtensionAgentDefinition {
  extension_id: string;                 // 唯一标识，如 'stylist' / 'dialogue_stylist'
  display_name: string;                 // 用户可见名称
  description: string;                  // 用户可见的功能说明
  extension_point: ExtensionPoint;      // 注册到哪个扩展点
  default_model: ModelId;               // 默认推荐模型
  config_schema: JSONSchema;            // 该扩展可配置的参数 schema
  capabilities: ExtensionCapability[];  // 声明能力（见 §2.5）
  prompt_template_id: string;           // 内置 prompt 模板的 ID
}

type ExtensionPoint = 'pre_draft' | 'post_draft' | 'pre_review' | 'post_approval' | 'pre_export';

interface ExtensionCapability {
  kind: 'modifies_text' | 'modifies_structure' | 'side_effect_only';
  scope: string[];      // 影响的字段范围
}
```

Phase 1 的内置扩展定义：

```typescript
const builtInExtensions: ExtensionAgentDefinition[] = [
  {
    extension_id: 'stylist',
    display_name: '文风润色',
    description: '在章节生成完成后做文风层 polish——人物声线对齐、用词调整、叙事语气一致性',
    extension_point: 'post_draft',
    default_model: 'sonnet-4-6',
    config_schema: { /* 见 §3.4 */ },
    capabilities: [
      { kind: 'modifies_text', scope: ['chapter_body'] },
    ],
    prompt_template_id: 'stylist_polish_v1',
  },
];
```

### 2.4 用户配置流程

用户在项目设置里：

1. 浏览可用扩展列表（系统内置 + 未来用户自定义）
2. 选择启用某扩展 → 该扩展自动绑定到声明的扩展点
3. 为该扩展选择模型（可覆盖 `default_model`）
4. 配置 `config_schema` 中的参数（如 Stylist 的风格偏好程度）
5. 同扩展点多个扩展时设置执行顺序（`priority` 字段）

配置持久化到 `extension_agent_configs` 表（`../data/data-model.md`），每个项目独立。

### 2.5 能力声明（Capability）约束

每个扩展声明能做什么、不能做什么，系统强制约束：

| Capability | 含义 | 系统约束 |
|---|---|---|
| `modifies_text` | 可修改文本内容 | 输出必须是合法 UTF-8 文本；按 scope 限制只能改指定字段 |
| `modifies_structure` | 可修改结构化数据（大纲 / 实体属性） | Phase 1 不允许在 `post_draft` / `pre_review` 扩展点声明此能力 |
| `side_effect_only` | 仅触发副作用，不修改数据 | 适合 `post_approval` 扩展（如通知、备份） |

Stylist 的能力是 `{ kind: 'modifies_text', scope: ['chapter_body'] }`——只能改章节正文，不能改大纲、不能改图谱、不能改实体属性。系统在 Stylist 输出后做**结构对比校验**：如果发现实体引用变化、新增/删除段落超过阈值，则拒绝该次 polish 并告警。

### 2.6 执行管线

Director 在每个扩展点处统一询问 Extension Registry："这个项目在这个扩展点启用了哪些扩展？"，按 `priority` 顺序逐个执行：

```plantuml
@startuml
skinparam backgroundColor transparent
start
:进入扩展点 (如 post_draft);
:Director 查询 ExtensionRegistry\n获取启用的扩展列表 (按 priority);
if (列表为空?) then (是)
  :跳过该扩展点;
else (否)
  while (还有扩展未执行?)
    :取下一个扩展;
    :Director 装配该扩展的上下文\n(含用户配置参数);
    :执行扩展 Agent\n(独立 LLM 调用 + 用户指定模型);
    if (执行成功且能力校验通过?) then (是)
      :将输出作为下一个扩展的输入;
    else (否)
      :熔断该扩展\n写入 EventStore extension_failed 事件;
      :走兜底——跳过本扩展继续后续;
    endif
  endwhile
endif
:扩展点结束，把最终输出送入下一个核心阶段;
stop
@enduml
```

### 2.7 失败处置

任一扩展失败不影响主流程——核心 Agent 的输出仍然是流程的"最低保证"：

- `post_draft` 扩展失败 → 用 Writer 原 DRAFT 进入 GraphBuilder
- `pre_review` 扩展失败 → 用默认审核上下文进入 Reviewer
- `post_approval` 扩展失败 → 章节仍然 APPROVED，副作用未触发（写 EventStore 后由用户手动重试或忽略）

#### 2.7.1 两类失败模式

扩展执行可能在两个不同层面失败，处置链路**不同**：

| 失败类型 | 触发条件 | 处置链 |
|---|---|---|
| **F1 LLM 调用失败** | 网络 / 限流 / `AUTH_FAILED` / `CONTENT_FILTERED` / `SCHEMA_VALIDATION_FAILED` / `EMPTY_RESPONSE` / `OUTPUT_TRUNCATED` 等 | **由 LLM Gateway 五层兜底承担**（重试 → 切 provider → 降级 → 切片 → 用户介入），耗尽后扩展层判失败 |
| **F2 能力校验失败** | 扩展输出违反契约（如 Stylist 字数差异超限、段落顺序变化等，详见 §3.5） | **扩展层自管**：自动收紧参数重试 1 次 → 仍失败则降级用上游原始输入 |

F2 是确定性失败（参数不变重试结果同质），所以重试时**必须收紧参数**才有意义；F1 是非确定性失败（与网络 / provider 状态相关），重试由 Gateway 用同一参数即可。

#### 2.7.2 F2 收紧重试策略（扩展层默认行为，可被具体扩展 override）

以 Stylist 为例（其他扩展按各自能力契约定义自己的"收紧"语义）：

- 第 1 次失败 → 自动收紧参数重试 1 次：
  - `preserve_original_strength` 提一档（low→medium / medium→high）
  - `max_word_change_ratio` × 0.5
  - 不动 `emphasis` / `genre_style`（保留用户偏好）
- 第 2 次仍失败 → 降级用 Writer 原 DRAFT，写 EventStore `stylist_polish_rejected` 事件（含 `reason` ∈ `word_count_diff` / `paragraph_count` / `entity_drift` / `order_swap`，`retry_attempts: 2`）
- 不再继续重试（避免无限循环 + 浪费 token）

#### 2.7.3 用户通知方式

- 前端 toast：「Stylist polish 校验失败（原因：XX 超限），已使用原 DRAFT 继续。详情可在项目设置 → polish 历史查看」
- 用户审核界面正常显示原 DRAFT（无差别），**不阻塞主流程**
- **不弹用户介入对话框**——与 LLM Gateway 五层兜底的"层 5"区分：那是阻塞性失败（LLM 完全跑不动），这是降级性失败（主流程仍可推进）
- billing 视图为该次调用标注 `polish_failed: true`，让用户能审计成本归属

#### 2.7.4 熔断器粒度

| 项目 | 规则 |
|---|---|
| **计数粒度** | 本项目内最近**连续**失败次数（任意 polish 调用，不分章节，不跨项目） |
| **失败定义** | F1（Gateway 五层兜底耗尽）+ F2（能力校验拒绝）**都算 1 次失败** |
| **重置条件** | 任意 1 次成功立即重置 counter；用户手动重新启用扩展也重置 |
| **触发动作** | 连续 3 次失败 → 自动禁用本项目该扩展 + 写 EventStore `extension.disabled_by_circuit_breaker` 事件 + 前端弹横幅「Stylist 因连续失败已禁用，前往项目设置重新启用」 |
| **不跨项目** | 一个项目的失败不影响同用户其他项目（避免单点故障扩散） |

#### 2.7.5 失败的 polish 是否消耗配额

**消耗**，且按 `../../cross-cutting/quota-billing.md` 计费规则正常计入：

- 第 1 次 polish + 收紧重试都消耗 token + 计入 `cost_microunits` / `currency`
- 哲学与"自动降级实价计费"一致：token 已经被 LLM 烧掉，无法退还
- billing 视图为失败的调用标注 `polish_failed: true` 让用户能审计成本
- F1 路径上 Gateway 内部的重试 / 切 provider 也按 Gateway 的计量规则累计

### 2.8 与 LLM Gateway 的协作

每个扩展 Agent 的 LLM 调用走标准 `LLMGateway`，使用扩展配置的模型：

- 默认 `task_kind`: `extension_<extension_id>`（如 `extension_stylist`）
- 路由优先级：扩展配置的 `model_override` > 默认路由表的 `extension_<extension_id>` 默认值
- 走完整五层兜底（重试 / 切 provider / 降级 / 切片 / 用户介入）

`../services/llm-gateway-spec.md §6.2` 路由表为 Phase 1 的 Stylist 加默认值 `extension_stylist → sonnet-4-6`。

### 2.9 扩展运行状态机

每个 `(project_id, extension_id)` 组合有独立的运行态。状态字段存储在 `extension_agent_configs.status`（见 `../data/data-model.md`），由用户操作（§2.4）和熔断器（§2.7.4）驱动迁移。机器可读真相源如下：

```typescript
type ExtensionStatus = 'enabled' | 'disabled_by_user' | 'disabled_by_circuit_breaker';

/**
 * 扩展 Agent 运行状态机合法转移（机器可读真相源）。
 * 字段定义见 ../data/data-model.md `extension_agent_configs.status`。
 *
 * 迁移驱动方：
 * - enabled → disabled_by_user：用户在项目设置里关闭扩展（§2.4）
 * - enabled → disabled_by_circuit_breaker：连续 3 次失败触发熔断（§2.7.4），同时写 EventStore `extension.disabled_by_circuit_breaker` 事件
 * - disabled_by_user → enabled：用户在项目设置里重新启用；同时 `consecutive_failures` 重置为 0
 * - disabled_by_circuit_breaker → enabled：用户手动重启（前端横幅入口，§2.7.4）；同时 `consecutive_failures` 重置为 0
 * - disabled_by_circuit_breaker → disabled_by_user：用户决定永久关闭而非重启
 *
 * 不允许的迁移：
 * - 任何状态 → enabled 自动发生（无系统级自动恢复，必须用户显式动作，避免坏扩展循环失败）
 * - disabled_by_user → disabled_by_circuit_breaker（用户已禁用的扩展不会被熔断器进一步降级，熔断器只对 enabled 状态计数）
 */
const ALLOWED_EXTENSION_TRANSITIONS: Readonly<Record<ExtensionStatus, ReadonlyArray<ExtensionStatus>>> = {
  enabled: ['disabled_by_user', 'disabled_by_circuit_breaker'],
  disabled_by_user: ['enabled'],
  disabled_by_circuit_breaker: ['enabled', 'disabled_by_user'],
};

/** 扩展首次注册时的初始状态（用户在 §2.4 启用扩展时 INSERT） */
const EXTENSION_INITIAL_STATE: ExtensionStatus = 'enabled';
```

---

## 3. Stylist Agent（首个扩展实例）

### 3.1 角色定位

Stylist 是注册在 `post_draft` 扩展点的扩展 Agent，承担**文风层 polish** 职责：

- 人物声线对齐（同一人物在不同章节保持稳定的对话语气、用词偏好）
- 叙事语气一致性（避免章节内出现风格突兀变化）
- 用词层面优化（消除过度重复、丰富词汇、契合题材风格）
- 节奏微调（紧凑场景的句长调整、抒情段的节奏感）

**Stylist 不做**：

- 不改剧情结构（不增删情节、不调整场景顺序）
- 不改实体内容（不改人物名字、不改地点、不改物品属性）
- 不做内容合规审核（那是 ContentSafetyService，详见 `../../cross-cutting/content-safety.md`）；不做质量审核（那是 Reviewer）
- 不做事实修正（那是 Reviewer + 用户决策）
- 不修改大纲 / 细纲 / 图谱

输出是 polish 后的章节正文，文本之外的所有结构化数据不变。

### 3.2 工作流位置

```
Writer DRAFT → Stylist polish → GraphBuilder pending → Reviewer 审核 → 用户决策
```

详细时序见 `reviewer-spec.md §3.2`（已更新含 Stylist 步骤）。

**为什么在 GraphBuilder 之前**：审核必须基于用户最终看到的文本；如果 polish 在审核后做，会出现"审核到的文本 ≠ 用户看到的文本"的信息差。把 Stylist 放在 GraphBuilder 之前，让所有后续抽取与审核都基于 polish 后的版本。

**用户禁用 Stylist 时**：流程退化为 `Writer DRAFT → GraphBuilder pending → Reviewer 审核`，对其他 Agent 完全透明。

### 3.3 输入上下文基线

Stylist 通过 Context Orchestrator 装配上下文，差异化权重：

- **本章 DRAFT 原文**（最高权重，必须项）
- **当前项目的风格配置**（用户在项目设置里指定的题材风格、语气偏好等）
- **角色声线样本**（在场角色的历史对话片段，用于声线对齐）
- **最近 N 章原文**（保持文风延续性，N 默认为 3）
- **题材模板的风格指南**（如玄幻题材的"热血爽文"基线）

不需要装配：

- 大纲 / 细纲（Stylist 不应理解结构层）
- 知识图谱（Stylist 不应触碰图谱事实）
- pending 增量（Stylist 不参与图谱抽取）
- 完整伏笔状态（Stylist 不做伏笔判断）

Context Orchestrator §4.2 的差异化权重表加 Stylist 行（详见对应 spec）。

### 3.4 配置 schema

用户在项目设置里可调的参数：

```typescript
interface StylistConfig {
  enabled: boolean;                      // 启用 / 禁用
  model_override?: ModelId;              // 覆盖默认模型（默认 deepseek-chat，详见 llm-gateway-spec.md §6.2）
  
  // 风格偏好
  preserve_original_strength: 'low' | 'medium' | 'high';  // 保留原文程度，high=轻改 low=深度重写
  emphasis: ('dialogue_voice' | 'narrative_tone' | 'word_diversity' | 'pacing')[];  // 强化方向
  
  // 题材调性
  genre_style?: 'xuanhuan' | 'xianxia' | 'urban' | 'historical' | 'romance' | 'custom';
  custom_style_prompt?: string;          // 用户自由输入的风格指引
  
  // 节奏限制
  max_word_change_ratio: number;         // 默认 0.15，输出与原文字数差异不得超过此比例
}
```

### 3.5 输出契约

Stylist 输出经过 Director 的**结构对比校验**：

- **字数差异**：输出与输入的字数变化不得超过 `max_word_change_ratio`（默认 ±15%）
- **段落数对比**：段落数变化不得超过 ±10%
- **实体名称稳定**：所有人物名、地名、物品名必须与输入一致（基于规则化命名实体识别）
- **段落顺序稳定**：段落级别的顺序不能调整（句内 polish OK，跨段重组不允许）

校验失败属于 F2 能力校验失败 → 走 §2.7.2 收紧重试 1 次链路：参数收紧后再调一次，若仍失败则使用 Writer 原 DRAFT 继续流程，写 EventStore `stylist_polish_rejected` 事件（`reason` + `retry_attempts: 2`）。详细处置链 + 用户通知 + 熔断器规则见 §2.7。

### 3.6 与 Reviewer 的协作

Reviewer 在 textual 轮的 `style` 维度仍然可以审核 Stylist 输出——这是双层校验：Stylist 主动 polish + Reviewer 被动审核。如果 Reviewer 发现 Stylist 引入了新的风格问题（如人物声线偏离过远），仍可标记为 issue 让用户决策。

Reviewer 不知道也不需要知道这是 Stylist polish 后的版本还是 Writer 原 DRAFT——对 Reviewer 来说就是"当前章节正文"。

### 3.7 模型选择能力（重点）

**用户可在项目设置里为 Stylist 独立指定模型**——这是用户强调的关键诉求。

理由：

- 不同模型对中文文学风格各有特色（DeepSeek 偏紧凑直接 / Kimi 偏文学语感丰富 / GLM 偏端庄稳健；Phase 2 接入后 Claude / GPT / Gemini 各有特色）
- 同一作者在不同作品中可能想用不同的"风格调味"
- Phase 2 跨家族接入后，用户可以混搭——主创作用 Kimi、文风 polish 用 Claude / GPT

**模型选择粒度**（Phase 1）：项目级（用户设一次，所有章节统一用）。章节级粒度留 Phase 2。

---

## 4. Phase 1 边界与约束

- **可插拔框架**：Phase 1 完整建框架（注册中心 + 5 个扩展点的抽象基类 + 5 个扩展点的执行管线 + 配置接口）；仅 `post_draft` 注册具体实例（Stylist），其他 4 个扩展点 Phase 1 不注册任何实例，执行时直接 noop 通过
- **Stylist 是首个扩展实例**：默认配置 + 用户可启用 / 禁用 / 选模型 / 调风格参数
- **不开放用户自定义扩展**：Phase 1 用户只能启用 / 禁用 / 配置内置扩展，不能自己上传扩展定义。Phase 2 评估
- **不允许改结构**：扩展声明 `modifies_structure` 能力的不准注册到 `post_draft` / `pre_review`（防止扩展乱改图谱）
- **执行串行**：同扩展点多个扩展 Phase 1 串行执行；并行留 Phase 2
- **失败兜底**：F1（LLM 调用失败）走 Gateway 五层兜底；F2（能力校验失败）走扩展层"收紧重试 1 次 → 降级用上游原始输入"；连续 3 次失败（F1+F2 合并计数）自动禁用本项目扩展 + 前端横幅。详见 §2.7

---

## 5. Phase 2 演进路径

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 启用更多扩展点（pre_draft / pre_review / post_approval / pre_export） | 注册具体扩展实例到对应扩展点 | Phase 1 已建 5 个扩展点的抽象基类 + 执行管线，仅缺实例注册 |
| 内置更多扩展实例（DialogueStylist / HighlightStylist / PoeticStylist） | 注册到对应扩展点 | 注册机制 + capability 系统已建好 |
| 用户自定义扩展上传 | 扩展市场 + 沙箱执行 | 注册接口已存在 |
| 跨扩展点串联工作流 | 扩展间消息总线 | EventStore 已具备事件传递能力 |
| 跨家族模型选择（Stylist 用 GPT / Gemini） | LLM Gateway 多 provider 适配 | 模型路由表与 BYOK 内部接口已支持 |

---

## 6. 与其他设计文档的关系

- `../../architecture.md §4.1`：4 核心 + N 扩展编制——本文档展开 N 部分
- `../../architecture.md §4.1.1`：协作矩阵 Stylist 列已填充（"post_draft 扩展点"）
- `../../architecture.md §4.2`：Extension Registry 服务声明——本文档展开行为规约
- `../data/data-model.md`：`extension_agent_configs` 表 schema——本文档的配置持久化对应
- `writer-spec.md`：Writer 完成 DRAFT 后交接 Stylist——交接契约由本文档 §3.2 定义
- `reviewer-spec.md §3.2`：sequence diagram 含 Stylist 步骤——审核基于 Stylist 输出
- `../services/context-orchestrator-spec.md §4.2`：Stylist 的差异化装配权重——本文档 §3.3 是上游需求
- `../services/llm-gateway-spec.md §6.2`：默认路由表加 `extension_stylist → sonnet-4-6`——本文档 §2.8 是上游需求
- 本文档：Stylist 自身行为 + 可插拔扩展 Agent 框架规约
