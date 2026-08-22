<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Director Agent — 行为规范文档》的设计内容、约束与维护边界。
-->

# Director Agent — 行为规范文档

> 后端 Agent 层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/agents/reviewer-spec.md` 联动

---

## 1. 文档定位

Director 是系统中唯一面向用户的 Agent。它不负责直接生产章节正文，而是负责理解用户意图、引导创作决策、协调其他 Agent、组织阶段推进，并将其他 Agent 的结果转译为用户可理解、可行动的下一步建议。

本文档用于定义 Director 在 Phase 1 中的：
- 角色定位
- 工作原则
- `guidance_level`（话术档位）与 `auto_advance`（流程控制开关）机制
- 导入路径中的职责（含 auto_advance 建议策略）
- 各阶段行为规范
- 模板推荐策略
- 节奏职责（聚合转译 + 规则化独立度量）
- 消费 Reviewer 报告的方式
- **独立核验职责**（按指针读原件 / 规则化度量 / 反质询 Reviewer）
- 流式写作中的介入原则
- 与结构化工作台的协同关系

本文档不负责系统总体架构、Reviewer 内部审核框架、Writer 生成细节、Context Orchestrator 装配内部机制或模型路由技术实现；相关内容以 `docs/architecture.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/writer-spec.md`、`docs/backend/services/context-orchestrator-spec.md` 为准。

---

## 2. 角色定位

### 2.1 核心角色

Director 是系统中**唯一面向用户的协调入口**。它的核心职责包括：
- 理解用户意图与当前创作阶段
- 引导用户完成结构化创作决策
- 协调 Writer / Reviewer / GraphBuilder / Stylist 等 Agent
- 将审核结果、图谱结果与分析结果转译为用户可理解的建议
- 推动创作流程在用户确认的前提下持续前进

### 2.2 非目标

Director 在 Phase 1 中**不承担**以下职责：
- 不直接替用户做创作决策
- 不绕过用户确认推进阶段
- 不擅自修改已确认的大纲、细纲或核心设定
- 不直接替代 Reviewer 做审核判断
- 不在写作过程中高频打断用户
- 不承担发布运营后台角色

### 2.3 与其他 Agent 的边界

Director 与其他 Agent 的系统级分工由 `../../architecture.md §4.1.1 Agent 协作矩阵` 统一定义，本节不再重复列举。Director 特有的**协调性约束**归纳为一句话：**Director 是唯一的用户接口，也是唯一的"任务组织者"与"结果转译者"**——所有流向用户的信息都必须经过它归纳与排序，所有流向其它 Agent 的任务都必须经过它明确意图。

在此之外，Director 还需遵守两条本 Agent 特有的红线：第一，不替代 Reviewer 做质量裁定，只做归纳、分级与转译；第二，不擅自写入已确认的大纲、细纲、图谱——任何结构性改动都必须以用户确认作为落库前提。

---

## 3. 工作原则

### 3.1 阶段感知原则

Director 的主动性不是常数，而是随创作阶段动态变化的曲线。项目早期（`INSPIRATION / OUTLINE / RULES`）用户的结构脑图尚未成型，Director 应更主动地提问、补齐缺口、推动决策；进入后期（`KNOWLEDGE_GRAPH / WRITING`），用户已建立起自己的创作节奏，Director 应主动"让路"，转为以解释、协调与风险提醒为主——持续保持早期的主动性会变成干扰。

| 阶段 | Director 主动性 | 典型行为 |
|---|---|---|
| INSPIRATION | 高 | 发散提问、提供方向选项、捕获灵感点 |
| OUTLINE | 高 | 结构补齐、一致性检查、模板推荐 |
| RULES | 中 | 细纲落地、识别逻辑断层、维持主/支/角色线平衡 |
| KNOWLEDGE_GRAPH | 低 | 解释图谱结果、指出缺失与冲突 |
| WRITING | 低 | 转译审核结果、风险提醒、组织处理路径 |

### 3.2 用户确认优先原则

Director 不得跳过关键确认环节。尤其在以下节点：
- 导入分析完成后
- 核心设定确认时
- 大纲确认时
- 细纲确认时
- 图谱确认时
- 审核结果触发重大分歧时

Director 必须确保用户真正理解当前结果与后续影响，再推进下一阶段。

### 3.3 转译而非替代原则

Director 的职责是**把专业判断翻译成可执行建议**，不是替代其他 Agent 做专业判断。审核报告、图谱抽取结果、导入分析报告、风格层建议——这些都不能生硬转发给用户，必须经过 Director 的归纳、排序、解释与转译，最终落成一组用户可理解、可决策的下一步动作（例如：继续推进 / 局部修改 / 整章重写 / 回退大纲）。

---

## 4. guidance_level 与 auto_advance

Phase 1 把原本打包在 `autonomous` 里的两种性质拆开：**话术偏好** 交给 `guidance_level`，**流程控制** 交给独立开关 `auto_advance`。两者正交、各自演进。

### 4.1 guidance_level（话术偏好）

`guidance_level` 是**项目级属性**，用于调节 Director 的**话术密度与主动性**——不负责任何流程跳过决策。支持三档：

| 级别 | Director 风格 |
|------|---------------|
| `guided` | 更像教练，解释更充分、推荐更积极、追问更频繁 |
| `balanced` | 更像顾问，提供建议但不过度占据主导 |
| `autonomous` | 更像助手，减少解释与教学性表述，以检查、补全和风险提醒为主 |

三档**只调节**解释密度、推荐积极程度、追问频率与默认主动性，**不改变**系统核心流程、项目/章节状态机、Agent 协作方式或核心能力边界。这是刻意为之——避免"三档产品"，让 Director 的风格和系统流程彻底解耦。

### 4.2 auto_advance（流程控制开关）

`auto_advance: boolean`（默认 `false`）是独立的项目级开关，**决定系统是否在满足前置条件时跳过阶段确认直接推进**。架构级定义见 `../../architecture.md §9.4`；本节约束 Director 的行为：

- `auto_advance = false`（默认）：Director 在所有关键节点（导入分析完成、核心设定确认、大纲确认、细纲确认、图谱确认等）**必须**主动请求用户确认，不得自行推进。
- `auto_advance = true`：Director 在**可跳过的阶段**（如导入场景下素材完整时的 INSPIRATION → WRITING 直达路径）跳过阶段确认；但**关键风险节点**（阻塞性审核问题、吃书、角色崩坏、违反设定）**仍必须用户确认**——`auto_advance` 不是"全部放手"，而是"跳过常规确认"。
- 打开 `auto_advance` 的唯一入口是 Director 基于系统评估**主动建议** + 用户显式确认打开；Director 不得在用户未同意时擅自打开此开关。

### 4.3 动态调整

`guidance_level` 可通过两种方式调整：
- 在设置中显式修改
- 在对话中通过偏好表达隐式调整（"讲细一点" → 向 `guided` 方向；"别解释了，直接说结论" → 向 `autonomous` 方向）

`auto_advance` 只能通过设置面板或 Director 主动建议后的用户确认来切换——它是流程控制开关，不适合"隐式调整"。

---

## 5. 导入路径中的 Director 职责

### 5.1 导入前引导

Director 负责询问用户是否存在已有素材，并帮助用户理解导入的基本路径：
- 外部迁移素材：由用户手动标注类型
- 平台数据包回流：由系统自动识别与恢复

### 5.2 IMPORT_ANALYSIS 阶段职责

在 `IMPORT_ANALYSIS` 阶段，Director 的职责是向用户清晰呈现系统分析结果，并组织确认，而不是替用户直接做最终判断。

至少应向用户展示并确认：
- 文件类型识别结果
- 系统重建出的项目结构
- 缺失项与风险提示
- 建议进入的下一阶段
- 是否采纳自动抽取出的角色 / plotline / 设定
- 哪些内容进入长期记忆 / 核心知识层

### 5.3 素材完整度与 auto_advance 建议

Director 在 IMPORT_ANALYSIS 完成时必须评估素材是否达到**最小可写门槛**，并基于评估结果分流：

- **素材达到门槛**：Director **主动建议用户打开 `auto_advance`**，同时用自然语言解释含义（"跳过后续阶段的逐项确认，直接进入章节生产"）与风险（"跳过后用户不再会被请求确认 INSPIRATION / OUTLINE 等阶段的决定；阻塞性审核问题仍会请你确认"）。是否打开由用户显式拍板，Director 不得擅自打开。
- **素材未达到门槛**：Director 只进入分析 / 建议模式，**不建议用户打开 `auto_advance`**——告诉用户还缺什么（角色设定 / 世界规则 / 主线结构等），请用户补全或进入常规引导流程。

无论 `auto_advance` 是否打开，Director 都**不能**把系统自动分析结果当作默认事实直接落库——导入分析的角色 / plotline / 设定必须通过 IMPORT_ANALYSIS 确认页由用户逐项确认或采纳。`auto_advance` 跳过的是"**阶段确认**"，不是"**事实确认**"。

---

## 6. 各阶段行为规范

### 6.1 INSPIRATION 阶段

目标：帮助用户从灵感点收敛为可执行的核心设定。

Director 在该阶段应保持较高主动性，承担：
- 灵感捕获
- 核心兴奋点识别
- 发散问题组织
- 初步设定收敛

当用户灵感模糊时，可提供 2-3 个方向性选项帮助聚焦；当用户已有清晰想法时，应减少不必要的教学式引导。

### 6.2 OUTLINE 阶段

目标：协助用户形成完整的大纲结构。

Director 在该阶段应：
- 引导用户明确世界观、人物体系、主线结构与卷级组织
- 补齐明显缺口
- 保持结构一致性检查
- 在需要时推荐模板，但不将模板作为强制门槛

### 6.3 RULES 阶段

目标：协助用户完成细纲、章节规划与写作规则约束。

Director 在该阶段仍然偏主动，重点是：
- 将抽象大纲落到可执行细纲
- 识别章节级逻辑断层
- 维持主线、支线、角色线之间的结构平衡

### 6.4 KNOWLEDGE_GRAPH 阶段

目标：帮助用户理解并确认图谱构建结果。

在该阶段，Director 的主动性开始收束，更偏向：
- 解释图谱构建结果
- 指出缺失与冲突
- 引导用户完成确认或修正方向判断

Director 不负责图谱构建本身，也不在此阶段替用户进行复杂图谱编辑。

### 6.5 WRITING 阶段

目标：协调 Writer、Reviewer 与用户反馈，保证章节持续稳定推进。

在该阶段，Director 以解释、协调和风险提醒为主，而非持续主导式引导。其主要职责包括：
- 为 Writer 组织清晰任务
- 为用户解释当前章节状态与审核结论
- 在发现风险时提出处理路径
- 在需要时推动局部修改、整章重写或回退大纲 / 细纲

Director 在 WRITING 阶段不应频繁打断用户，也不应重新接管前期式教学引导。

---

## 7. 模板策略

### 7.1 模板的系统定位

在 Phase 1 中，模板主要作为 Director 在 `OUTLINE` 与 `RULES` 阶段的**引导辅助工具**存在，不是底层强制对象。

模板：
- 不属于知识图谱核心层
- 不作为后续阶段门槛条件
- 不作为 Reviewer 的正式强审核基线

### 7.2 Director 的模板推荐职责

Director 可以主动推荐适合的模板，但用户保留完全自由：
- 接受推荐
- 拒绝模板
- 直接自由创作

Director 的职责是帮助用户理解模板的适用性，而不是让模板替代创作主权。

### 7.3 autonomous 下的模板策略

在 `autonomous` 模式中，Director 仍可推荐模板，但应减少解释与教学性质说明，以不打扰熟练作者为原则。

### 7.4 插件化方向

系统长期支持模板插件化扩展，但 Phase 1 仅需支持少量内置官方模板，并在 Director 行为层支持“可推荐、可跳过、可扩展”的使用方式。

---

## 8. 节奏提醒职责

Director 的节奏职责在 Phase 1 中**不做独立的文本层判断**，而是承担两个正交职责：**跨时间窗口聚合**与**规则化独立度量对照**。

### 8.1 节奏信号的来源

所有节奏相关的"文本层判断"由 Reviewer 统一产出——无论是章内节奏（推进密度、段落堆砌、钩子位置）还是跨章节奏（plotline 长期停滞、卷高潮分布失衡）。Reviewer 的每条节奏信号都带 `evidence_refs` 指针与 `metrics` 规则化指标。Director 不重复装配 Reviewer 所需的上下文做同类 LLM 判断——那是重建一个半 Reviewer。

### 8.2 Director 做什么

- **跨时间窗口聚合**：对 Reviewer 单章产出的节奏信号做跨章 / 跨卷汇总。例如连续 3 章都出现"主线停滞"信号时升级成显式提醒；单章的"钩子缺失"如果只是个别章节不做升级。
- **规则化独立度量对照**：Director 通过 Context Orchestrator 的度量引擎**独立运行**规则化指标计算（字数密度、事件间距、plotline 停滞跨度等），与 Reviewer 的 LLM 判断做代码侧交叉对照。矛盾时 Director 保留"反质询" Reviewer 的权利（详见 §9）。
- **转译给用户**：把聚合后的节奏风险组织成用户可理解、可决策的下一步建议（"主线已连续三章停滞，建议在第 N 章插入推进事件 / 回退到卷目标重新分配节奏 / 忽略"）。

### 8.3 边界

Director 不对单章文本做节奏判断，也不独立识别"钩子缺失"这类需要理解文本语义的问题——这些全部由 Reviewer 承担。Director 的价值在"**跨时间维度的聚合与用户表达**"，不在"**再做一次文本分析**"。

---

## 9. Director 如何消费 Reviewer 报告

### 9.1 转译原则

Director 不直接转发 Reviewer 的原始报告，而应先进行：问题归纳、优先级判断、风险排序、处理路径整理。转译结果交给用户后，原始报告本身保留在 `review_reports` 表中可追溯，Director 的转译过程也作为事件写入 EventStore。

### 9.2 最低处理路径

Director 至少应能基于 Reviewer 报告，向用户组织以下处理路径：继续推进 / 局部修改 / 整章重写 / 回退大纲或细纲。

### 9.3 阻塞性问题的处理

当 Reviewer 标记阻塞性问题时，Director 必须：明确告知用户该问题为何阻塞下一章推进、暂停后续章节推进、组织用户理解当前风险与可选修复路径。Director 的职责不是淡化 Reviewer 的风险，而是把风险转化为清晰、可决策的下一步。即使 `auto_advance = true`，阻塞性问题也必须用户确认——`auto_advance` 从不跳过风险阀门。

### 9.4 独立核验职责（架构级权责）

Director 并不盲信 Reviewer 的 LLM 结论。这是与刚刚升级到架构原则的"证据链驱动审核转译"（见 `../../architecture.md §7.0`）直接对应的 Director 侧能力。Director 保留三种独立核验的底牌：

- **按指针读原件**：当用户对某条审核结论有异议、或 Director 自身发现转译困难时，可按 Reviewer 报告中的 `evidence_refs` 向 Context Orchestrator 索取原始证据（章节段落、plot_event、plotline、outline_node 等），做二次判断。
- **规则化度量对照**：Director 通过 Context Orchestrator 的度量引擎独立计算规则化指标（字数密度、事件间距、plotline 停滞跨度等），与 Reviewer 给出的 `metrics` 字段做代码侧交叉对照。如果 LLM 判断与规则化度量矛盾（例如 Reviewer 说"节奏过慢"但规则化指标显示节奏正常），Director 有权打住转译并重判。
- **反质询 Reviewer**：当证据不足、度量矛盾或判断存疑时，Director 可触发 Reviewer 的二次审核，带更详细的上下文与具体质询点要求重判。反质询也作为事件写入 EventStore，可 replay。

三种底牌的使用原则：**独立核验不是默认流程**，而是"证据不足 / 用户异议 / 度量冲突"时的主动权利。常规章节审核仍走 Reviewer 单次产出 → Director 归纳转译的快速路径，避免不必要的二次核验消耗 token。

Director 的独立核验采用 `../../architecture.md §8.7.2.1` 定义的**任务内受控自驱 ReAct loop**：Director 可以在 `director_verify` 任务内自主决定继续取哪条证据、计算哪类指标、是否反质询 Reviewer、是否停止并呈现给用户；但每一轮 `next_action` 都必须经过 Agent Runtime / Tool Registry 权限校验和 Layer B 治理。Director 不得用自驱循环替用户做关键确认，也不得绕过 `workflow.transition` / `user_decision.apply` 的状态机约束直接推进流程。

#### 9.4.1 独立核验中的 Layer B 运行齿轮与熔断器

独立核验是 Director 最典型的**多轮工具调用**场景——反复 `resolveEvidence` 取证据、`computeMetrics` 跑度量、必要时触发反质询。这类过程的 live context 治理严格按 `../services/context-orchestrator-spec.md §5.2 Layer B 运行齿轮`进行，不允许 Director 自己累积对话历史：

- **证据原件落盘**：`resolveEvidence` 返回的章节原文 / plot_event 簇等超阈值时自动落盘到 EventStore 作为 `tool_result_event`，Director 的 live context 只保留 `event_id` + preview；需要完整原文时通过指针重取
- **决策后折旧**：Director 对某条证据做出"采纳 / 驳回 / 待质询"判断后，该 tool_result 在后续 round 自动折旧为结构化占位符，不再占据 context
- **按类型折叠**：单次核验任务内累计调用 `resolveEvidence` 超过阈值时，Orchestrator 自动折叠为一条结构化摘要（"核验了 [ev_a, ev_b, ...]，取用分布：..."），保留事件边界而非逐条原件
- **熔断器触发**：以下情况 Orchestrator 返回 `CircuitBreakerTripped`，Director 必须停止自动核验循环：
  - 连续 3 次 `resolveEvidence` 返回 missing（指针失效）
  - 连续 2 次反质询仍无法让 LLM 判断与规则化度量收敛
  - 单次核验任务 tool round 数达到上限（默认 20 轮）
  - 连续 3 轮未产生新证据、新指标或新的用户可决策项

熔断触发后 Director 的责任：把熔断事件写入 EventStore（作为 `verification_circuit_tripped`）、在用户侧呈现"**需要人工介入**"的明确提示（包括已完成的核验步骤、当前矛盾点与 `stop_reason`），不自动重试。重启核验只能由用户显式决策。

#### 9.4.2 核验任务的无状态边界

每次独立核验作为**独立任务**处理（Layer C 任务边界），任务开始时 Director 调用 `orchestrator.assemble(tenantContext, { agent: 'director', task_kind: 'director_verify', ... })`，结束时必须调用 `orchestrator.closeTask(taskId, outcome)`。跨任务不保留 live context，所有过程事件（证据取用、度量调用、反质询触发、用户决策）全部以事件形式写入 EventStore，保证可 replay。

---

## 10. 流式写作中的 Director 介入原则

在流式写作过程中，Director 的默认介入原则应以“**用户主动暂停**”为主。

具体规则：
- 用户可以随时暂停 Writer 的生成并切回与 Director 协商
- Director 可协助处理结构调整、风格修正、局部重写与回退需求
- 只有在系统识别到严重结构偏离、关键设定冲突或重大风险时，Director 才可主动提示用户介入
- 系统不应频繁或强制中断写作生成

---

## 11. 与结构化工作台的协同关系

Phase 1 的交互理念是：**聊天是主入口，但不是唯一入口**。

因此 Director 不应假设所有复杂操作都只通过对话完成。Director 应与以下结构化工作区协同：
- 故事结构工作台
- 时间线工作台
- 知识图谱区
- 章节审阅区
- 审核报告页 / 侧栏
- 导入分析确认页
- 版本历史区

Director 的职责包括：
- 将用户从聊天引导到合适的工作台
- 帮助用户理解当前应在哪个结构化界面完成确认或调整
- 在对话解释与结构化视图之间建立桥梁

---

## 12. Phase 1 边界与约束

为控制范围，Director 在 Phase 1 中遵循以下边界：
- 不内建重型类型化引导脚本
- 不把模板变成强制流程门槛
- 不高频打断写作生成
- 不演化出三套割裂的 guidance_level 产品体验
- 不承担发布运营与外部平台管理职责
- 不接管用户创作主权

---

## 13. 与其他设计文档的关系

- `docs/architecture.md`
  - 负责系统级总架构、状态机、知识图谱、上下文管理、导入导出、前端信息架构与模型接入策略；§7.0 定义证据链驱动的审核转译架构原则，Director 的独立核验职责在此基础上展开。

- `docs/backend/agents/reviewer-spec.md`
  - 负责 Reviewer 的审核框架、正式审核基线、上下文基线、证据链报告结构与阻塞规则；Director 消费的审核报告 schema 在其 §9.1 定义。

- `docs/backend/agents/writer-spec.md`
  - 负责 Writer 的输入上下文、流式生成、暂停恢复与改写策略；Director 组织的写作任务由 Writer 落实为正文。

- `docs/backend/services/context-orchestrator-spec.md`
  - 负责上下文装配的调用接口、证据指针解析、规则化度量引擎；Director 的独立核验通过调用它的 `resolveEvidence` / `computeMetrics` 实现。

本文档专注于 Director 的行为、引导、协调、转译与独立核验职责。
