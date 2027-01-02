<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Reviewer Agent — 行为规范文档》的设计内容、约束与维护边界。
-->

# Reviewer Agent — 行为规范文档

> 后端 Agent 层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/agents/director-spec.md` 联动

---

## 1. 文档定位

Reviewer 是系统中的统一审核角色。它不负责创作推进，不直接主导与用户的协商，而是以结构化、多维度的方式，对章节内容进行质量审查，并向 Director 提供可转译、可执行的审核结果。

本文档定义 Reviewer 在 Phase 1 中的：
- 角色定位
- 触发时机与工作流位置
- 输入上下文基线（含 pending 增量联合装配）
- 正式审核基线
- 多维审核框架
- 结论等级与问题分级
- 阻塞性问题定义
- 证据链驱动的审核报告输出结构（证据指针 + 规则化指标 + 基线引用）
- 与 Director 的交接边界（含反质询响应）

本文档不负责展开系统总体架构、知识图谱完整数据模型、前端信息架构与模型路由策略；相关内容以 `docs/architecture.md` 为准。

---

## 2. 角色定位

### 2.1 核心角色

Reviewer 是系统中的**统一审核角色**。对外，它以单一 Agent 身份参与创作流程；对内，它采用**多维审核框架**对章节内容进行综合审查。

Reviewer 的核心目标是：
- 检查章节是否符合已确认的结构规划
- 检查长期一致性是否被破坏
- 发现会影响后续创作推进的关键风险
- 输出结构化报告，供 Director 归纳与转译
- 在必要时标记阻塞风险并建议暂停下一章推进，防止错误继续扩散

### 2.2 非目标

Reviewer 在 Phase 1 中**不承担**以下职责：
- 不直接替用户做创作决策
- 不直接修改章节正文、大纲或细纲
- 不直接与用户展开长篇协商式解释
- 不将模板作为正式强审核基线
- 不拆分为多个对外独立的审核子 Agent
- 不把风格优化作为核心阻塞目标

### 2.3 与其他 Agent 的边界

系统级 Agent 分工由 `../../architecture.md §4.1.1 Agent 协作矩阵` 统一定义，本节不再重复列举。Reviewer 特有的定位可以用一句话概括：**Reviewer 是系统中唯一的"质量裁定者"**——它不生成、不协调、不转译，只负责在结构化基线之上独立判断章节质量、给出处理建议并标记阻塞风险，但不拥有章节终态决策权。

这条定位引出两条红线：第一，Reviewer 不直接面向用户展开长篇解释，所有对用户的表达都经由 Director 转译；第二，Reviewer 只消费图谱作为审核基线，不承担图谱构建本身——避免"审核者同时维护自己的判断依据"造成的闭环污染。

第三条状态红线是：Reviewer 的 `conclusion`、问题 `severity` 与 `blocks_next_chapter` 都只属于报告事实。一次审核成功固定触发 `REVIEWING → USER_REVIEW`，Reviewer 不得直接选择或写入 `APPROVED / REVISING / BLOCKED`；三个终态只能由用户通过独立决策接口授权。

---

## 3. 触发时机与工作流位置

### 3.1 基本触发时机

在 Phase 1 中，Reviewer 的默认触发时机包括：
- 每章初稿生成完成并进入 REVIEWING 后自动触发；
- 作者 publish / revert 且 `submit_for_review=true` 后自动触发；
- 旧式发布或回退时若安排或创作意图变化，沿用原命令的重审约束。独立自主定稿另走[接口 §10.4](../api/m1-api-contract.md)，无需报告，更不能给新稿套用旧结论。

M1 不要求用户点击“开始审核”。进入 REVIEWING 与 `review.auto_requested` 同事务，AutoReviewCoordinator 用 request event ID
派生唯一幂等 key，浏览器断开/多 tab/进程重启都不能漏审或重复 provider。完整协调契约见
`../services/auto-review-spec.md`。旧自动审核最终失败后保留失败事实。[新增独立送审和恢复](../services/auto-review-spec.md)冻结送去的准确原件，作者能继续手改、单独停止审核或在安全条件下按原件重试。审核交回只产生对应报告，不能切换当前定稿。旧报告与安排不符时仅供对照。

### 3.2 在章节工作流中的位置

#### 同书独占审核

**#348 修订已确认。** M1b 起，任何 Reviewer 任务先有本轮 GraphBuilder 成功结果，再取得作品独占，最后才可开始审核。下文旧版文字审核的触发条件只说明历史基线。新规则覆盖站内、外部、人工发起和自动恢复入口。自主定稿不触发审核，也不产生审核通过结论。

- **冻结对象。** 用同一作品、原章、轮次、正文版本及摘要、候选 ID 和内容修订、基线图快照、目录与材料版本定位。锁内核对本轮完成凭据，匹配内容但来源不同仍拒绝。证据、候选、正式前情和计划分栏。正式旧稿、当前工作稿、本轮候选互不替代。
- **读什么。** 按授权读取本章创作意图、大纲、细纲、正式前情、受审稿全文、候选增量、对照差异和原句定位。未创作的计划明确记为缺项。确无前情时使用可核实的空基线。缺少访问权、已选原件丢失、抽取失败或只完成部分时不得启动。不能用空数组冒充无变化。完整抽取且有[空增量凭据](graphbuilder-spec.md#外部章节抽取)时允许查漏。
- **怎样审核。** 从正文回查候选是否漏提人物、变化与伏笔，再逐项反查原句、端点、时间与归因。分别核对故事发生顺序、读者获知时点和角色所知，检查提前泄露、误归因、无依据推断及与已确认事实的矛盾。允许指出抽取错漏并提出质疑，必须写明材料缺口和不确定性。不得修改正文、候选或正式图，不得批准、合并或代为修复。
- **执行边界。** [作品级互斥](../data/repository-and-transaction-contract.md#作品级审核互斥)覆盖从成功占用到终态提交或失效。外部 Reviewer 不设执行时长，失联时作者仍可从网页停止。审核中不得启动 Director 核验、另一章审阅或其他角色。作者仍能编辑，已保存的新版本立即使相关旧任务失效，未同步编辑由网页先标待核对。版本变动后原报告只留历史。要复核修订稿时先完成新抽取，再发起新审核。仅重试未改稿且未变更任何审核依据的失败审核，可复用同轮有效抽取，新任务不得复用旧执行权。
- **创作授权自然到期。** [已准入的外部审核](../services/agent-tools-spec.md#创作授权到期时的在途任务)仅用已获材料完成同轮审核，无独立时限。原持有者在失联、重启和两轮检查之间持续独占，禁止换人、补读证据、启动其他任务或由 Director 抢先汇总。证据不足时报告局限或明确失败，不得伪造通过。一次有效交回、失败、取消、本人强制停止、撤权或依据失效才释放对应代次。作者始终可手改、停止审核或结束本次创作。旧代次迟到不能写入或释放后来审核。
- **结果。** 外部逐项意见按[工具契约](../api/m1-api-contract.md#外部写作工具契约)交回，记录执行方式。无法独立时不标独立复核。站内报告仍按本规范留证。结束后 Director 才能解读，作者保留最终决定。下图中的 Director 发起和收取仅表示交接，等待期间无活跃 Director 任务。

#### 站内分层审核

Reviewer 坐落在章节生成与用户确认之间，是整条生产链上**唯一的质量关卡**。一次章节审核对外是**一个任务**（Layer C 任务边界），但任务内部由 Reviewer 自行编排两轮 LLM 调用——textual 轮与 structural 轮（见 §6.1）。两轮对 Director 透明，Director 只看到一份合并后的 `ReviewReport`。完整时序如下：

下图描述完整 Phase 1 目标链。原自动请求持久化与启动审核分开，旧版 M1 直接调用文字审核的行为只保留为迁移基线。新调度按[审核启动约束](../services/auto-review-spec.md#送审请求与执行分离)执行。

```plantuml
@startuml
skinparam backgroundColor transparent
actor 用户
participant Director
participant Writer
participant GraphBuilder as GB
participant Reviewer
database Context as "Context\nOrchestrator"
database KG as "Knowledge\nGraph\n(正式)"
database Pending as "Pending\nPatches"

用户 -> Director : 触发章节生成
Director -> Context : 装配 Writer 上下文
Context --> Director
Director -> Writer : 组织写作任务
Writer -> 用户 : 流式输出章节正文
Writer --> Director : 生成完成 (DRAFTING.done)

Director -> Director : 查询 ExtensionRegistry\npost_draft 扩展点
alt 启用 Stylist
  Director -> Context : 装配 Stylist 上下文
  Context --> Director
  Director -> Director : 调 Stylist (用户选定模型)\npolish 章节正文
  Director -> Director : 结构对比校验\n字数/段落/实体名稳定
end

Director -> GB : 请求图谱抽取 (基于 polish 后正文)
GB -> Pending : 写入候选增量\n(带置信度 + 证据指针)
Pending --> GB
GB --> Director : pending_patch_id

Director -> Reviewer : 发起章节审核任务\n(chapter_id, pending_patch_id)

== 第 1 轮：textual 审核 ==
Reviewer -> Context : assemble(task_kind=chapter_review,\nassembly_template=reviewer_textual)\n本章原文、最近几章、角色声线、Arc 摘要
Context --> Reviewer : AssembledContext (task_id)
Reviewer -> Reviewer : LLM 调用 1\n产出 textual issues\n(style、consistency_textual、character_behavior)

== 第 2 轮：structural 审核（同 task_id）==
Reviewer -> Context : assemble(task_kind=chapter_review,\nassembly_template=reviewer_structural,\ntask_id)\n大纲、细纲、图谱+pending、预计算 metrics
Context -> KG : 读取正式审核基线
Context -> Pending : 读取对应 pending
KG --> Context
Pending --> Context
Context --> Reviewer : AssembledContext
Reviewer -> Reviewer : LLM 调用 2\n产出 structural issues\n(structure、pacing、foreshadowing、\nworld_rules、plotline_progress、\nconsistency_structural)\n+ cross_chapter_signals

Reviewer -> Reviewer : 合并两轮 issues\n生成 ReviewReport
Reviewer -> Context : closeTask(task_id, outcome)
Reviewer --> Director : 结构化 ReviewReport\n(证据指针 + 规则化指标 + baseline_ref)

Director -> Director : 归纳、分级、转译\n(必要时按指针读原件或规则化对照)
Director -> 用户 : 呈现处理路径
用户 -> Director : 决策

alt APPROVED
  Director -> GB : 合并 pending 进正式图谱
  GB -> KG : 原子写入
  GB -> Pending : 标记 merged
else REVISING 或 BLOCKED
  Director -> Pending : 丢弃 pending\n(标记 discarded)
end
@enduml
```

既有生成送审路径由持久审核请求触发。Reviewer 从冻结的依据装配上下文，报告由 UI 或 Director 展示和解释。结构审核同时读取正式图谱和待确认候选，既能核对本章新增实体，也不会把未经批准的抽取结论写入正式图谱。无同次报告的已确认正文和规划另按 [GraphBuilder §7.4](graphbuilder-spec.md)核对抽取候选，无须补造报告。

[自主定稿](../../frontend/editor-and-author-mode.md)本次不触发送审或生成报告，保留同版已有报告及其原依据。审核跳写或补写章节时按 [Director §5](director-spec.md)核对未来剧情、揭晓时点与人物所知，指出提前泄露或破坏铺垫的风险，不能要求角色提前履行未来计划。

**两轮的独立性与合并。** 先完成候选与差异冻结并取得独占。需要两轮时，在同一独占内先 textual 后 structural，禁止在两轮间插入其他角色。两轮通过 `task_id` 共享任务上下文，Layer B 管理跨轮工具结果的预算与折旧。合并问题时保留各自的 `dimension`，只在 `ReviewReport` 顶层综合评估 `conclusion` 与 `overall_recommendation`。

**两轮内部允许自驱查证**：textual / structural 是装配模板与审核层次，不是固定死的工具轮次。Reviewer 在同一个 `chapter_review` 任务内可以根据当前证据自主决定是否继续调用 `resolveEvidence`、`computeMetrics`、pending patch 对照或补充上下文，直到足以产出报告、达到预算 / tool round 上限，或触发 `uncertain_needs_user` / `circuit_breaker`。这一自驱循环必须遵循 `../../architecture.md §8.7.2.1` 与 `../services/context-orchestrator-spec.md §5.2`，每轮继续查证都要有结构化 `rationale`。

**审核成功的唯一状态收敛**：报告通过 schema 校验并与对应章节快照一起持久化后，章节无条件从 `REVIEWING` 进入 `USER_REVIEW`，与内部 `conclusion` 及 wire summary 的映射结果无关。随后由 Director 转译报告、用户明确决策；Director 文本或 Reviewer 建议不能替代用户决策 API。

### 3.3 工作流约束

- Reviewer 不跳过审核直接放行章节。
- Reviewer 不绕过 Director 直接主导后续创作决策。
- Reviewer 的报告应服务于后续流程推进，而不是停留在抽象评论层。
- 对于阻塞性问题，Reviewer 必须明确标记风险等级与建议处理路径。
- Reviewer 审核成功只允许 `REVIEWING → USER_REVIEW`；禁止按 conclusion 直接写 `APPROVED / REVISING / BLOCKED`。

---

## 4. 输入上下文基线

### 4.1 继承通用基线

Reviewer 的上下文装配**完全继承** `../../architecture.md §8.5 通用上下文基线`（即卷目标、章节细纲、相关 plotline、角色状态、世界规则、最近几章原文、当前 Arc 摘要、伏笔状态 8 项）。装配的具体调用接口、Agent 差异化权重表、预算与降级策略等详见 `docs/backend/services/context-orchestrator-spec.md §4-§5`。本节不再重复列举。

### 4.2 Reviewer 的差异与附加强基线

Reviewer 的两轮审核（见 §6.1）各自有**不同的附加强基线**——这是分层设计的系统级体现，装配差异由 Context Orchestrator 按 `task` 参数自动切换。

**取材权重的共同差异**：Reviewer 相对于 Writer 更看重"已确认的规划与事实"，而 Writer 更看重"文本延续性"。例如"最近几章原文"对 Writer 是贴着节奏写下去的依据，对 Reviewer 则主要用于识别 continuity 问题与短期重复。

**textual 轮的附加强基线**（`assembly_template: 'reviewer_textual'`，在 `task_kind: 'chapter_review'` 任务下）：
- 最近几章原文（用于识别前后文矛盾、代词指代、对话连贯性）
- 在场角色的声线样本（对话语气、用词偏好）
- 当前 Arc 摘要
- auto request 冻结的当前章 `review_basis`：Rule detailed outline、writing constraints、hook design 与 author intents；它只用于解释
  用户明确意图和 textual consistency，不提前执行 structural 六维
- M1 跳写、补写新增一项有限例外。只从获准且当前适用的已确认计划、可引用的后文中选取与本章相关的揭晓约束。逐项保留原句、稳定出处、版本、适用位置，以及哪名角色或读者在何时可以知道什么。未来安排只能用于对照。M1b 起只补充与本轮相关且已授权的大纲、细纲、正式前情、候选与差异，禁止扩展为全书任意查询。
- 本次请求首次取材时固定上述依据，后续分段和恢复沿用同一份。核对裁剪后实际进入审核的内容。计划改动或撤回后，旧报告只说明当时所查，新请求重新取材。授权不足、证据缺失、互相冲突或被裁掉时明确提示无法核实。新增装配和持久化契约另行确认。

**structural 轮的附加强基线**（`assembly_template: 'reviewer_structural'`，同一 `chapter_review` 任务的第 2 轮）：
- 已确认大纲 + 已确认细纲（提供结构真相）
- 当前正式图谱快照
- 本次审核对应的 **pending 增量**——由 Context Orchestrator 通过 `pending_patch_id` 联合装配（见 `../../architecture.md §6.6`）。pending patch 已按 `by_type` 分段（`creates` / `updates` / `candidates` 三段），装配时优先呈现 `requires_review: true` 的条目（含 `candidate_match` / `ambiguous` / 主归属新推断 / 跨卷出场人物等）；具体 schema 见 `graphbuilder-spec.md §7`
- 预计算的规则化指标（字数密度、事件间距、plotline 停滞跨度等，由 Context Orchestrator §7 度量引擎一次性算好）
- 最近 N 章的 plot_event 事实列表（用于跨章节奏判断）

**为什么这样拆**：structural 基线（大纲 + 图谱 + pending + metrics）占装配 token 的主体；textual 审核不需要这些，让第 1 轮 prompt 体量降到本章文本量级，能大幅降低 8 维度并列输出的压力。两轮合起来的 token 总量约为"原单次 8 维方案"的 120-130%，换来的是结构化输出的显著稳定性提升（详见 §6.1 的 Phase 1 可行性说明）。

### 4.3 上下文原则

Reviewer 的判断不能建立在单章孤岛之上。它每次审核都必须由 Context Orchestrator 统一装配上下文，把当前章节放进"结构规划、历史事实、当前叙事任务"三层坐标系里综合判断——任何脱离这三层的审核都只是风格评论，不具备流程决策价值。

---

## 5. 正式审核基线

Reviewer 在 Phase 1 中的正式审核基线包括：
- 已确认的大纲
- 已确认的细纲
- 知识图谱
- plotline 结构

这四类基线共同构成 Reviewer 的正式判断依据。

M1b 即使只执行 textual 轮，也要对照冻结候选及证据，并核对 auto request 内冻结的当前章 Rule + author intents。Intent 表示用户授权的变化，不等于
通过：Reviewer 不得只因旧 Outline 未出现就判错，但仍应检查人物/世界规则/因果冲突、正文是否真正执行 intent，并可建议同步
上游。Rule 在 request 后修改不能改写本次基线。

### 5.1 审核基线的意义

如果 Reviewer 只对文本本身进行自由评论，就难以稳定识别长期结构问题、连续性问题与设定破坏问题。因此，Reviewer 必须以结构化基线为前提进行审查。

### 5.2 模板的地位

模板在 Phase 1 中**不作为正式强审核基线**。

原因：
- 模板主要服务于 Director 在前期阶段的引导
- 一旦用户已经确认大纲、细纲与图谱，这些用户确认过的结构应优先于模板
- 避免模板反客为主，削弱用户已确认创作结构的权威性

---

## 6. 多维审核框架

Reviewer 在 Phase 1 中采用**统一角色、分层两轮**的审核框架——对外仍是一个审核角色（Director 只看到一份合并报告），内部按 `textual` / `structural` 分两轮 LLM 调用完成 9 个维度的判断。

### 6.1 分层两轮总览

#### 6.1.1 为什么分层

单次 LLM 调用覆盖 9 个维度时会遇到三类稳定性问题：模型漏维度、结构化 JSON schema 不齐、维度之间判断互相串味。分层后每轮专注的维度数砍半，prompt 复杂度和 context 体量都下来了，结构化输出稳定性显著提升。`layer` 字段早在 §9.1 `ReviewIssue` schema 里就存在（`'textual' | 'structural'`），分层两轮是把这个字段从"描述影响层"升级为"同时约束装配路径与调用轮次"。

#### 6.1.2 维度分配

| 轮次 | 维度 | 规则化 metrics 来源 | 需要的结构基线 |
|---|---|---|---|
| **textual** | `style` | — | 本章 + 最近几章原文、角色声线 |
| **textual** | `character_behavior` | `behavior_consistency_score`（若有） | 角色状态快照（基础项，不需要图谱全量） |
| **textual** | `consistency_textual` | — | 本章 + 最近几章原文（前后矛盾、代词指代、对话连贯性），跳写或补写另见 §4.2 的揭晓约束 |
| **structural** | `structure` | — | 已确认细纲、卷目标 |
| **structural** | `consistency_structural` | — | 已确认大纲 + 细纲 + 正式图谱 + pending 增量 |
| **structural** | `pacing` | `word_density` / `event_interval` / `hook_position_score` | 细纲 + Arc 结构 + 最近 N 章 plot_event |
| **structural** | `foreshadowing` | `setup_payoff_span` / `dangling_count` | 伏笔全局状态 + 图谱伏笔子图 |
| **structural** | `world_rules` | — | 世界规则表 + 力量体系 |
| **structural** | `plotline_progress` | `stagnation_span` / `primary_plotline_coverage` | plotline 列表 + 主归属判定结果 |

跨章节奏信号（`cross_chapter_signals`）归属 **structural 轮**——它依赖 plot_event 事实列表与 plotline 停滞度量，天然属于结构层。

#### 6.1.3 两轮的执行关系

- **顺序**：先 textual 后 structural（结构层有更多 metrics 要装配，让 textual 先走可以减少首 token 延迟）
- **独立性**：textual 轮的结果不作为 structural 轮的输入——两轮各自从同一份章节原文独立判断，结果在 Reviewer 内部合并
- **合并后的 `conclusion` 与 `overall_recommendation`**：
  - 任一轮出现 `severity: blocking` 问题 → `conclusion = must_revise` 或 `must_rollback`
  - structural 轮的 blocking 问题通常导向 `must_rollback`（需要回退大纲 / 细纲）
  - textual 轮的 blocking 问题通常导向 `must_revise`（局部修改 / 整章重写）
  - 无 blocking 但有多条 `severity: important` → `conclusion = proceed_with_issues`

#### 6.1.4 Phase 2 演进路径

`NARM-3 Reviewer 多维子审核器并行化` 的 Phase 2 迁移路径是从 "2 路" 继续拆到 "9 路并行"——每个维度独立 LLM 调用、独立 context 装配、并发返回。Phase 1 的两轮实现为 Phase 2 提供了天然的中间态，不需要从"1 路"跳到"9 路"。

### 6.2 textual 轮维度

#### 6.2.1 style 审核

目标：识别文风层面的明显偏移与失稳。

重点关注：
- 叙事语气是否明显偏离既有风格
- 用词、句式、视角是否失稳
- 文本是否出现与作品整体调性相悖的突兀变化

约束：风格审核在 Phase 1 中**权重较低**，一般不作为主要阻塞项。

#### 6.2.2 character_behavior 审核

目标：检查人物行为是否符合角色设定与当前状态（**文本层判断**——从对话、动作描写、内心独白等文本表达中识别角色失真）。

重点关注：
- 人物动机是否在本章对话、动作中自然体现
- 行为描写是否符合当前角色状态与成长弧线
- 是否出现无铺垫的性格突变（从文本描写判断，不是从图谱）
- 是否出现角色崩坏的文本表现

> 说明：character_behavior 的**结构层判断**（与角色设定的长期偏离、跨章成长弧线异常等）由 structural 轮的 `consistency_structural` 承担；本维度只负责本章文本层的失真识别。

#### 6.2.3 consistency_textual 审核

目标是识别文本内部和近期衔接的矛盾。M1 跳写与补写另核对 §4.2 中有明确依据的揭晓时点。

重点关注：
- 本章内前后段落是否出现逻辑自相否定
- 代词指代是否清晰一致
- 对话前后语气、称呼是否连贯
- 本章时间顺序、场景切换是否出现文本层错乱
- 与最近几章原文的 continuity 衔接（人物位置、物品持有、伤势状态等短期事实）

> 除当前章已冻结的写作意图和有限揭晓约束外，跨大纲节点、完整图谱和长期设定的系统对照归 M2 的 `consistency_structural`。建议须能定位原句和适用依据，允许作者改变计划，不阻断手写、保存或自主定稿。

固定第 30 章“她叫出了父亲的真名”、最近三章和本章安排。若她到第 80 章才知真名，应指出角色提前知情。若她第 20 章已知真名、读者第 80 章才知亲属关系，应另核读者是否提前获知关系，不能再指称角色提前知情。只露出一枚刻字戒指不单凭物件出场判泄露。验收对照原始依据、审核实际输入和展示给作者的建议。

### 6.3 structural 轮维度

#### 6.3.1 structure 审核

目标：检查章节是否符合既定叙事规划。

重点关注：
- 当前章节是否符合已确认细纲
- 是否出现明显偏离大纲方向的推进
- 是否引入不合理的新剧情分支
- 是否正确承担当前章节应完成的叙事任务

#### 6.3.2 consistency_structural 审核

目标：检查章节是否破坏作品的长期稳定性——与已确认结构基线（大纲、细纲、图谱、角色设定）的对照判断。

重点关注：
- 是否与已确认设定冲突（"吃书"的本质）
- 是否与历史章节事实冲突（通过 plot_event 历史、图谱追溯判断）
- 是否与人物长期设定、成长弧线冲突
- 是否引入未在结构中存在的新实体却未进 pending 增量
- 是否把 pending 增量中的候选事实当成已确认事实使用

**pending 增量的消费规则**（与 GraphBuilder 的对齐契约对应，详见 `graphbuilder-spec.md §6 / §7`）：

- `by_type.<type>.creates` 段（新实体）：判断是否合理、是否真为新实体、命名是否冲突
- `by_type.<type>.updates` 段（`exact_match` 自动对齐）：判断更新内容是否与既有事实矛盾
- `by_type.<type>.candidates` 段（`requires_review: true` 的 `candidate_match` / `ambiguous`）优先核对建议目标与证据，在 `suggestion` 说明歧义。对齐目标由作者明确选择，Reviewer 的建议不能代替采纳。
- `relationships` 段：检查关系两端的节点引用是否合理、`rel_type` 是否符合本章语境
- `metadata.partial_segments`（GraphBuilder 抽取不齐）：在审核报告里标明"图谱抽取不完整"作为一条 `severity: important` 的 issue
- `metadata.alignment_warning`（对齐冲突过多）：触发更高敏感度的人物 / plotline 一致性核查

> 与 `consistency_textual` 的边界：本维度必须引用**结构基线**（大纲、图谱、pending）才能判断；凡纯粹从本章文本 + 最近几章原文就能看出的前后矛盾，归 textual 轮。

#### 6.3.3 pacing 审核（章内 + 跨章）

目标：**统一产出**所有节奏相关判断——章内节奏与跨章节奏都由 structural 轮承担。

**章内节奏信号**：
- 推进密度是否过低或过高（参照预计算的 `word_density`）
- 情节是否拖沓、跳跃或堆砌
- 钩子是否缺失或位置失衡（参照 `hook_position_score`）
- 当前章节在卷结构与 Arc 内的节奏位置是否合理

**跨章节奏信号**（以 `cross_chapter_signals` 形式输出）：
- plotline 长期停滞（参照 `stagnation_span`）
- 卷高潮分布失衡
- 主线、支线、角色线的跨章推进节律异常（参照 `event_interval`）

所有节奏信号**必须带上规则化指标**——指标由 Context Orchestrator 的度量引擎预先计算并随 structural 轮装配一并下发，Reviewer 只做"指标解释 + 证据指针关联"，不做数值判断。

Director 负责做跨时间窗口聚合、独立规则化度量对照与用户表达（详见 `director-spec.md §8`），Reviewer 不越权做"这条跨章信号到底该不该提醒用户"的判断。

这是 Phase 1 的重要分工：**Director 不再独立做文本层节奏判断**，Reviewer 是节奏问题的唯一产出点。分工边界通过"**节奏信号的种类** + **是否带规则化指标**"清晰划定。

#### 6.3.4 foreshadowing 审核

目标：检查伏笔系统是否被正确维护。

重点关注：
- 已埋伏笔是否被持续承接（参照 `setup_payoff_span`）
- 是否提前、错误或无准备地兑现伏笔
- 是否遗忘应被维持的伏笔（参照 `dangling_count` 与伏笔状态表）
- 是否引入无后续承接价值的新伏笔

#### 6.3.5 world_rules 审核

目标：检查世界规则、力量体系与设定边界是否被破坏。

重点关注：
- 世界规则是否被无理由突破
- 力量体系是否出现越阶、越权或逻辑断裂
- 社会结构、势力关系、关键规则是否前后矛盾

#### 6.3.6 plotline_progress 审核

目标：检查相关叙事线是否得到合理推进。

重点关注：
- 当前章节是否推进了应推进的 plotline（参照 `primary_plotline_coverage`）
- 某些关键 plotline 是否长期停滞（与 pacing 的跨章信号互补——pacing 关注"节律"，plotline_progress 关注"该推的推了没"）
- 是否错误创建了未规划的支线
- 不同叙事线之间是否存在推进失衡

---

## 7. 结论等级与问题分级

### 7.1 结论等级

Reviewer 的审核结论至少应包含明确等级，用于支撑后续流程决策。Phase 1 建议使用以下等级：

- **通过**：章节整体符合要求，可正常进入下一步。
- **可继续推进**：存在问题，但不影响当前章节整体成立，也不阻塞下一章推进。
- **必须修改**：章节存在明显问题，需要先修复再继续推进。
- **必须回退**：章节问题已超出局部修补范围，需要回退到大纲或细纲层重新调整。

这四个内部结论都是**报告建议**，不对应章节状态的自动写入。M1 wire summary 的三值 conclusion 只做确定性压缩展示，映射真相源见 `../api/m1-api-contract.md §8.4`；无论映射结果为何，审核成功状态都固定为 `USER_REVIEW`。

### 7.2 问题分级

为便于 Director 归纳与排序，Reviewer 应对问题进行分级：

- **一般问题**：对体验有影响，但不破坏结构骨架。
- **重要问题**：会削弱章节质量或后续稳定性，需要优先处理。
- **阻塞问题**涉及长期一致性或既定结构，报告应醒目指出风险、出处与受影响的剧情。

---

## 8. 阻塞性问题定义

出现下列问题时，Reviewer 应建议先处理，是否接受由作者决定。报告不限制作者手写、保存或定稿。M2 受影响的 AI 续写另按[源章重审规则](../../phase1-scope.md)暂停与恢复。
- 吃书剧情
- 违反设定
- 角色崩坏
- 创建了未规划的支线

### 8.1 阻塞问题的共性

这些问题的共同特征是：
- 会破坏作品的长期一致性
- 会动摇用户已确认的结构基础
- 如果继续推进，后续修复成本会明显放大

### 8.2 阻塞后的处理建议

当识别到阻塞性问题时，Reviewer 应在报告中明确建议后续路径，例如：
- 局部修改后再审
- 整章重写
- 回退细纲
- 回退大纲 / 细纲并重新对齐图谱

这里的“阻塞”是报告级建议：`severity: 'blocking'` 与 `blocks_next_chapter: true` 负责让 UI / Director 在 `USER_REVIEW` 强提示风险，不授权 Reviewer 把章节写成 `BLOCKED`。是否进入 `BLOCKED` 仍由用户显式决策。

---

## 9. 审核报告输出结构

Reviewer 的输出是**证据链驱动的结构化报告**——不是"自由文本评论"，也不是"文字结论 + 文本引用"，而是**每条问题都附带可寻址证据指针 + 规则化可计算指标 + 已确认基线引用**。这套结构的目的见 `../../architecture.md §7.0`（架构级证据链原则）。

### 9.1 报告 schema（Phase 1）

```typescript
interface ReviewReport {
  report_id: string;
  chapter_id: string;
  reviewed_chapter_revision: number;  // Reviewer 实际读取的章节主 revision
  reviewed_git_ref: string;           // Reviewer 实际读取的正文版本；用户决策时与当前正文比对
  reviewed_rule_id: string;
  reviewed_rule_revision: number;
  reviewed_author_intent_ids: string[];
  conclusion: 'pass' | 'proceed_with_issues' | 'must_revise' | 'must_rollback';
  issues: ReviewIssue[];
  overall_recommendation: 'continue' | 'local_revise' | 'rewrite_chapter' | 'rollback_outline';
  cross_chapter_signals?: CrossChapterSignal[];  // 跨章节奏 / plotline 停滞等
}

interface ReviewIssue {
  issue_id: string;
  dimension: 'style' | 'character_behavior' | 'consistency_textual'   // textual 轮 3 维
           | 'structure' | 'consistency_structural' | 'pacing'
           | 'foreshadowing' | 'world_rules' | 'plotline_progress';   // structural 轮 6 维
  severity: 'normal' | 'important' | 'blocking';
  layer: 'textual' | 'structural';        // 与 dimension 所属轮次一致，冗余保留用于快速过滤与向后兼容
  round: 'textual' | 'structural';        // 由哪一轮 LLM 调用产出（用于追溯与 Phase 2 并行化迁移）
  summary: string;                         // 一句话问题描述

  // === 证据链三要素 ===
  evidence_refs: EvidenceRef[];            // 可寻址证据指针
  metrics?: Record<string, number>;        // 规则化可计算指标（适用时，由 Context Orchestrator 度量引擎计算）
  baseline_ref?: EntityRef;                // 所对比的已确认结构条目

  reasoning_summary: string;               // LLM 判断的简要理由（当 metrics 缺失或需要解释时必填）
  suggestion: string;                      // 修复建议
  blocks_next_chapter: boolean;            // 是否阻塞下一章推进
}

type EvidenceRef =
  | { kind: 'chapter_paragraph'; chapter_id: string; paragraph_range: [number, number] }
  | { kind: 'plot_event'; plot_event_id: string }
  | { kind: 'plotline'; plotline_id: string }
  | { kind: 'character'; character_id: string }
  | { kind: 'outline_node'; outline_node_id: string }
  | { kind: 'world_rule'; world_rule_id: string }
  | { kind: 'foreshadowing'; foreshadowing_id: string }
  | { kind: 'pending_patch'; pending_patch_id: string };
```

合法空正文仍是一次审核输入，而不是来源损坏：Orchestrator 以 `body_status=empty` 明示且不生成伪段落。此时 provider 输出必须
固定为 `conclusion='must_revise' + overall_recommendation='rewrite_chapter' + issues=[]`。该组合由 Reviewer service 在解析
JSON 后依据冻结的 `current_chapter_slice.total_paragraphs=0` 强制校验；prompt 只负责引导，不能充当可信校验边界。

### 9.2 规则化指标示例

不同维度的 `metrics` 字段应尽量包含可计算指标，供 Director 做代码侧独立对照：

- **节奏维度**：`word_density`（本章每千字推进的叙事动作数）、`event_interval`（相邻 plot_event 的章节跨度）、`hook_position_score`（钩子位置偏离理想分布的程度）
- **伏笔维度**：`setup_payoff_span`（setup 与 payoff 的章节跨度）、`dangling_count`（未兑现伏笔计数）
- **plotline 推进**：`stagnation_span`（该 plotline 未出现推进事件的章节跨度）、`primary_plotline_coverage`（本章是否覆盖了预期推进的主归属 plotline）
- **角色行为**：`behavior_consistency_score`（与角色设定的偏离度，如果能度量）

指标计算由 **Context Orchestrator 的规则化度量引擎**统一承担（详见 `docs/backend/services/context-orchestrator-spec.md §7`）——度量引擎是共享组件而非 Reviewer 私有。Reviewer 在产出报告时调用该引擎填充 `metrics` 字段，Director 在独立核验时调用同一引擎做代码侧对照，保证两侧看到同一套客观数字。某些维度（如风格、角色行为细节）暂无有效规则化指标时 `metrics` 字段可省略；此时 `reasoning_summary` 字段必须给出 LLM 判断的简要理由，不得仅凭一句话结论了事。

### 9.3 报告持久化

完整报告连同 `reviewed_chapter_revision + reviewed_git_ref + reviewed_rule_id + reviewed_rule_revision +
reviewed_author_intent_ids` 写入独立 PG 表 `review_reports`；它们共同证明 Reviewer 实际审核的正文与用户意图快照，不能由 wire
mapper 或后续用户决策改写。`review.report_created.task_id` 指向该任务唯一的 `agent.task_started` v2，事件 cause 再指向
`review.auto_requested`，从而可追到冻结的最近章 ID/ref 与完整 Rule snapshot，不靠 trace、时间或 current Rule 猜测。Director
主上下文只持有 `report_id` 与结论级摘要（conclusion / overall_recommendation / 问题数量 / 阻塞问题数量）。Director 需要具体
问题细节时通过 `report_id` 向 Context Orchestrator 懒加载。这是"**会议纪要 vs 会议录音**"模式的典型实践。

### 9.4 任务的无状态性（Layer C）

Reviewer 每次审核是一次**独立、无状态**的调用，严格遵循 `../../architecture.md §8.7` 定义的 Layer C 任务边界：

- **任务起止清晰**：每次审核由 Director 通过 `orchestrator.assemble(tenantContext, { agent: 'reviewer', task_kind: 'chapter_review', assembly_template: 'reviewer_textual', chapter_id, ... })` 显式开启第 1 轮；Reviewer 内部再调一次 `assemble(tenantContext, { assembly_template: 'reviewer_structural', task_id, pending_patch_id, ... })` 完成第 2 轮；产出合并的 `ReviewReport` 后由 Director 调用 `orchestrator.closeTask(taskId, outcome)` 关闭（详见 `../services/context-orchestrator-spec.md §3.2`）
- **跨任务零残留**：审核章 N 的 live context（对话历史、tool_result 缓存、推理片段）在任务关闭时完全丢弃，不会影响章 N+1 的审核基线——下一次审核的所有上下文由 Orchestrator 从长期事实层 + EventStore 重新装配
- **事实只走持久化渠道**：跨越任务边界需要保留的信息全部走结构化渠道——`ReviewReport` 进 `review_reports` 表、证据指针写入 `evidence_refs` 字段、规则化指标写入 `metrics` 字段、整份报告作为 `review.report_created` 事件进 EventStore
- **任务内来源只冻结一次**：`review.auto_requested` 先冻结 chapter/git + Rule/intent snapshot，`agent.task_started(kind_version=3)`
  再固定 auto request ID、当前章 revision/ref 与最近章 ID/ref；textual continuation 和 retryable reclaim 都只按该 snapshot 重装，
  禁止每片重新选择“最近三章”或重读 current Rule 后把不同基线合入同一报告。§4.2 的揭晓约束也须随请求冻结，现行快照的扩展契约另行确认。
- **与多轮工具调用的关系**：Reviewer 若在单次审核内调用 `computeMetrics` 填充 `metrics`、或调用 `resolveEvidence` 对 pending 增量做交叉核验，这些多轮过程的 live context 治理由 `../services/context-orchestrator-spec.md §5.2 Layer B` 承担
- **自驱停止条件**：Reviewer 结束审核时必须给出 `stop_reason`。证据足够时使用 `enough_evidence` 或 `task_complete`；证据不足但继续查证已无新增信息时使用 `no_new_information`；预算或熔断触发时使用 `budget_near_limit` / `circuit_breaker` 并交由 Director 转译。

**为什么必须无状态**：长篇写作中，Reviewer 若携带历史会话，前一章的误判（例如对某人物行为的错误解读）会污染后续章节的审核基线——这是典型的"**错误事实多跳放大**"。无状态 + 事件溯源共同切断了这条放大链路。

### 9.5 报告要求

- 必须可供 Director 做归纳、优先级判断与独立核验
- 必须指出问题是"文本层问题"（`layer: 'textual'`）还是"结构层问题"（`layer: 'structural'`）——结构层问题通常导向 `must_rollback` 回退大纲 / 细纲
- 必须尽量给出修复方向，而不是只指出错误
- 涉及阻塞问题时显式标明 `blocks_next_chapter: true`
- **不允许**只给文字结论而不给 `evidence_refs`——缺少证据指针的问题会被 Director 拒收（或触发反质询）

---

## 10. 与 Director 的交接接口

### 10.1 交接原则

Reviewer 不直接向用户转发原始审核报告，而是将结构化审核结果交由 Director 归纳、分级与转译。

### 10.2 角色分工

- **Reviewer** 负责：
  - 识别问题
  - 给出证据
  - 说明影响
  - 提出修复建议
  - 标记是否阻塞下一章

- **Director** 负责：
  - 对问题进行优先级判断
  - 结合当前创作阶段与用户意图组织表达
  - 向用户给出清晰的处理路径
  - 推动继续推进、局部修改、整章重写或回退大纲/细纲的实际流程

- **用户** 负责：
  - 在章节进入 `USER_REVIEW` 后，基于当前报告显式选择 `APPROVED / REVISING / BLOCKED`
  - 通过幂等、带章节 revision 与报告身份校验的独立接口授权最终状态迁移

### 10.3 至少覆盖的处理路径

Director 基于 Reviewer 报告，至少应向用户组织以下处理路径：
- 继续推进
- 局部修改
- 整章重写
- 回退大纲 / 细纲

---

## 11. Phase 1 边界与约束

为控制范围，Reviewer 在 Phase 1 中遵循以下约束：
- 对外仍作为一个统一审核角色存在，不拆分为多个独立审核 Agent
- 不将模板作为正式强审核基线
- 风格审核纳入范围，但权重较低
- 不承担直接自动改稿职责
- 不根据报告 conclusion / severity 直接推进章节终态；审核成功统一进入 `USER_REVIEW`
- 不发展为重型网文专项独立审核系统，而是在统一审核框架中吸收必要的节奏、规则与 plotline 推进检查

---

## 12. 与其他设计文档的关系

- `docs/architecture.md`：负责系统总架构、状态机、知识图谱、上下文管理、导入导出与前端信息架构等系统级设计；§7.0 定义证据链驱动的审核转译架构原则。
- `docs/backend/agents/director-spec.md`：负责 Director 的引导策略、用户交互方式、模板推荐、审核结果消费、独立核验与反质询流程。
- `docs/backend/agents/writer-spec.md`：负责 Writer 的生成职责、流式写作、暂停恢复与改写边界——Reviewer 审核的对象主要来自 Writer 的输出。
- `docs/backend/services/context-orchestrator-spec.md`：负责上下文装配的调用接口、Agent 差异化权重、证据指针解析与规则化度量引擎——Reviewer 的 `metrics` 字段由该引擎计算。
- `docs/backend/agents/graphbuilder-spec.md`：负责 GraphBuilder 的抽取职责与 pending patch schema——Reviewer 的 `consistency_structural` 维度按 §6.3.2 的消费规则解读 pending；两份 spec 的 `alignment_status` / `requires_review` / `provenance` 字段语义共享。
- `docs/backend/agents/stylist-spec.md`：负责 Stylist Agent 的文风层 polish 职责与可插拔扩展 Agent 框架——当用户启用 Stylist 时，Reviewer 审核的章节正文是 Stylist polish 后的版本（对 Reviewer 透明）；Reviewer 仍可在 `style` 维度审核 polish 引入的新问题。若 Stylist 触发 F2 能力校验失败兜底（详见 `stylist-spec.md §2.7`），主流程降级用 Writer 原 DRAFT 进入 GraphBuilder + Reviewer，Reviewer 照常审核该 DRAFT，不感知失败链路。
- 本文档：专注 Reviewer 的审核职责、审核框架、报告结构与交接边界。

本文档应作为后续技术规范中 Reviewer 模块设计、审核报告数据结构与上下文装配策略的上游真相源。
