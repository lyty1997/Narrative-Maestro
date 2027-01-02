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

**M1 普通创建路径例外**：`auto_advance` 无论当前值为何，都不作用于普通项目的
`INSPIRATION → OUTLINE`。#129 只允许用户点击独立的 `project.stage.advance` 命令推进；本开关在 M1 中仅保留配置与
未来导入路径语义，不能被 Director service、模型文本或 tool call 当作跳过本次确认的条件。

### 4.3 动态调整

`guidance_level` 可通过两种方式调整：
- 在设置中显式修改
- 在对话中通过偏好表达隐式调整（"讲细一点" → 向 `guided` 方向；"别解释了，直接说结论" → 向 `autonomous` 方向）

`auto_advance` 只能通过设置面板或 Director 主动建议后的用户确认来切换——它是流程控制开关，不适合"隐式调整"。

---

## 5. 导入路径中的 Director 职责

### 5.0 M1 迁入后的继续创作

产品验收归 [#352](https://github.com/lyty1997/Narrative-Maestro/issues/352) 和 [#353](https://github.com/lyty1997/Narrative-Maestro/issues/353)。本节约束作者可见结果。下文完整导入阶段与自动推进机制仍须单独确认，不要求 M1 实现完整阶段跳转。

1. **点清原稿**。Markdown 和 TXT 都可迁入设定集、人物小传、大纲、分章细纲和正文。保留原件、卷章结构与版本。列明已接收、待核对、失败和缺失的材料。重号、缺章、多稿和归类歧义由作者单独处理，不拼接、不覆盖。仅有大纲也可从这里开始。
2. **确认哪些是前情**。已有定稿默认不选。作者可批量勾选并明确确认，逐章核实对应原文版本。确认前换稿须重新核对，确认后换版不得继承旧批准。无需平台逐章补审，不伪造报告。未完章保留工作稿，供本章接写。授权阅读、批准正文、采纳推断是三个独立决定。
3. **读完整理**。展示预计费用和允许分析的范围。对获准材料分批完整阅读，可核对各文件、卷章及范围的版本和处理结果。显示已读、未读、失败、待更新部分。裁剪、空结果、部分失败均不能冒充已读完整。中断后核对已完成批次再继续，修改后只更新变化及受其影响的部分。旧结果不得覆盖新依据，费用不明时先对账。
4. **建立有出处的作品档案**。覆盖全书和分卷进展、人物小传、关系和当前状态、世界观约束、关键事实、已埋和已回收及待回收伏笔、已写到哪里、下一步计划、缺口与矛盾。每条记录可定位原文、版本及位置。分清人物所知、台词、正文事实、计划与推断。新会话按需查回相关依据，保留未能读取的范围。M1 不声称已更新正式图谱。
5. **请作者裁决**。主动对照矛盾两端原文，让作者选择依据、自定解释或暂时搁置。后续采用最新有效决定，依据变化时重新核对。解释不改原稿，改原文另经作者确认。未决矛盾不擅定，不影响无关段落。
6. **接着写**。作者无需重新介绍作品。第二卷可追溯第一卷的原句并据此续写半章或起草下一章。Writer 必须实际收到相关依据，不能仅在 Director 的说明中出现。保留原稿，候选由作者选择。详见[实施路线 §4.5](../../implementation-plan.md)。

#### 5.0.1 文件核对与旧作缺章

M1 新建迁入用普通可写作品加材料，也允许给已有作品补充资料。预览绑定原件字节、解码方式、分段边界、目标身份和版本，换原件或目标先展示差异。按项采纳和回读，拒绝覆盖时保留双方。重放不能重复建章。无需进入付费分析阶段才能手写，完整导入阶段的自动推进不适用于此入口。

**选了哪些材料。** 选第一卷时锁定当时选中的章节身份。原章改名、改号和调卷都跟随原章。作者重新定稿后，下次主动请求可取该章的新定稿，直到收回权限。后插章节、同名重建的章节和新增材料都须另选。允许阅读、选择定稿、采纳推断和同意本次分析费用分别记录。编辑和定稿都不自动花钱重读全书。

**实际读了哪一稿。** 每次调用核对授权代次、正式前情和故事位置，另存实际版本与范围。送审未替换时保持原定稿。旧档案未更新时按权限取新原句或说明缺证，不能继续引用旧结局。收回授权后停止后续调用和再次取用，历史对话、摘要、缓存、失败重试和迟到结果都不能恢复权限。已发出的调用如实核对费用。作者本人查看与下载权利单独判断。见[阅读接口](../api/m1-api-contract.md)。

- TXT 支持 UTF-8、带 BOM 的 UTF-8 和 GB18030。支持单章、整书，识别卷名、章标题和分界。编码、归类或切分不确定时展示预览，允许作者修正后采用。已有同章先比较版本差异，由本人决定。重复导入不能静默覆盖或重复建章。不同卷同号、作者原有编号习惯与实际缺稿分别核对。
- 迁入已发表 100 章、独缺第 37 章时，作者可以明确确认其余 99 章，继续写第 101 章。缺失处显示“原文缺失”，未补齐前按[主线定稿规则](../../frontend/editor-and-author-mode.md)处理新增定稿。不得虚构中间经过。
- 仅对旧作缺失章节，作者可亲自补充并确认主要事件、人物变化和伏笔摘要。确认后可据此续写并通过该处顺序检查。始终显示“作者补充摘要，原文缺失”，只引用摘要明确记载的内容，标出版本和出处。不能声称已读原章、引用不存在的原句、生成定稿正文或审核记录。不能用摘要越过平台内新章的顺序或 M2 受影响源章的整章重审。
- 找回原文先比对。矛盾按 §5.0 请作者选择依据、自定解释或搁置。保留原稿、摘要与已写后文，禁止自动改写。采用原文作正式前情须明确批准准确版本。新会话、导出和再迁入仍能分辨两类来源。
- 选“稍后处理”时，仍有效的已确认摘要保留顺序占位，未决的分歧点两边都不可当作事实，提示作者核对。若撤销摘要且原件尚未获批，顺序缺口立即恢复。重登、换卷、导出或取回历史稿均不改变这些决定。

#### 5.0.2 非线性写作的取材

以本次写作位置区分已发生事实、角色所知、读者已知和未来安排。前序正文仅采纳作者明确批准且当前有效、属于本书剧情的版本。当前半稿只供本章接写。独立故事和未归类番外不作主线前情。真实往事还须核对发生和揭晓位置。缺章摘要按 §5.0.1 独立列明。

允许跳章手写或请 AI 根据已有大纲、细纲、获准正文和未来安排协助创作。缺失前情、不可核实之处应明示。补写第 30 章时，已写的第 80 章及[预写](../../frontend/director-and-author.md)可以约束未来走向。Director 可提议埋伏笔，Writer 不得让角色提前知道真相，Reviewer 按[有限揭晓检查](reviewer-spec.md)指出有明确依据的提前泄露和破坏后续安排风险。补齐后核对受影响剧情。验收检查三者实际使用的材料和用途。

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

无论 `auto_advance` 如何设置，阶段推进均不能替作者作出事实判断。直接对应原句的摘录可以自动建索引，使用时核对原文和权限，无须逐条再批。对关系归纳、动机推测、伏笔解释等标注“待采纳”，允许按组查看并明确勾选。歧义和冲突单独处理。未采纳的推断不能成为事实，采纳解释也不能使未批准正文成为前情。

例如，阿岚说“我已归还钥匙”只能证明她说过这句话。把原文换成旁白明确交代归还，其他材料不变，核对档案、回答、引用和后续写作是否随证据改变。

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

#### 6.1.1 M1 对话任务边界与确认推进（#129）

M1 的 INSPIRATION 对话使用专用 `task_kind: 'director_inspiration'`。不复用
`director_translate`：前者归属用户灵感引导，后者只归属 Reviewer 报告转译；混用会让 Gateway 路由、
`llm_usage_events.task_kind` 与 `agent.task_*` 审计失去真实语义。

- M1 每项目恰好一条由服务端在项目创建事务中生成的持久主 conversation，数据库以
  `unique(tenant_id, project_id)` 兜底；API 只按 `project_id` 寻址，不接受客户端选择 `conversation_id`。既有项目由
  #132 migration 补齐，发现多会话脏数据时 fail loud，不能猜测合并。
- 认证 / CSRF / schema 与资源可见性通过后，`idempotency.begin` 必须先于 L1 安全扫描。首次 begin 冻结
  `conversation_id / user_message_id=client_message_id / director_message_id / task_id`；L1 命中不启动 Agent、不写消息、
  不调用 provider，但把 blocked 快照冻结为 `failed_final`。每个新的安全用户意图开启一个 `task_id`；同 key
  retry/reclaim 复用原 task 与全部消息身份，绝不能新建 task 来掩盖重复执行。
- `client_message_id` 就是 user message 的 UUIDv7 主键。持久消息 envelope 必须含 `task_id`；Director reply 还必须含
  `reply_to_message_id=user.id`。同 conversation 的 `(task_id, role)` 与 Director `reply_to_message_id` 唯一，GET 显式
  回传这些字段供前端按 client ID 对账。成功消息对只按 reply/task 关联判定，不能按相邻位置或时间猜测。
- Context Orchestrator 必须以 `conversation_id + anchor_message_id` 装配截至本次 user message 的稳定历史快照；anchor
  行携带提交时的 `sequence == conversation.revision`。同 key reclaim 可复用该 anchor；后到消息不能改变既有快照。
  `guidance_level` 只进入提示策略，不改变工具权限、状态机或确认门槛。
- M1 HTTP 入口只接受 `response_mode: 'sync'`，完整返回已持久化的 user/director 消息和必填 `task_id`。
  Director 固定调用 `Gateway.callStream`，由服务端 observer 完整消费 provider stream 并聚合文本，计量走
  `meteredLlmStream`；HTTP 不暴露 SSE。`stream` 请求在共享 schema 边界拒绝；
  Gateway 成功返回的聚合文本还必须在 service 边界通过 PostgreSQL text 且 `trim()` 后非空；纯空白与空串都按
  `llm.provider_protocol_error` 失败，不得持久化为 Director 消息或计入成功 pair。
  流式 Director transport 与 UI 由 #134 一次性扩展请求/响应联合，避免半实现。user message 已落库且 Agent task 已启动后，
  客户端断开只 detach HTTP 等待者，不能取消 provider、提前释放租约或制造重复计量；后台受管任务继续到持久化终态。
- 主线程以 `tenant_id + conversation_id` 获取可续租 turn lease。相同幂等键的执行中 replay 仍走
  `request.idempotency_in_progress`；不同幂等键争用活租约返回 `director.turn_in_progress`，且该条消息不落库。该协调冲突
  在幂等表收敛为 `failed_retryable`：refetch 后用户显式重试必须复用原 key/client/task 身份；禁止自动循环，也不能把
  一次暂时争用冻结成永久 failed-final。
  取得 lease 后，user message 事务必须锁定 project/conversation 并重新确认项目仍为 `INSPIRATION`；早期校验后若
  stage 已先推进，则返回 `project.invalid_transition` 且不写 user，不能等最终 reply CAS 才发现。
  owner token 只用于 renew/release，不是 fencing token。Director 最终回复必须在 PG transaction 内以
  `conversation.revision == anchor.sequence AND last_message_id == anchor.id` 做 CAS，并复核项目仍为 `INSPIRATION`；
  CAS 未命中不得追加回复，task 以 `director.turn_superseded` failed-final 收敛。成功、失败、取消与 shutdown 都必须等待
  任务收敛后释放自己的 owner token；进程崩溃才由 TTL 回收。
- 同一操作只有完全匹配的用户消息且确认上次未执行时，才可按[安全重试条件](../services/llm-gateway-spec.md)在同一任务下重试。未确认执行或用量时先对账。不重复
  `conversation.message_added / agent.task_started`；若完整 reply 与成功事件已提交则严格恢复 success。任何部分证据、身份
  不符或多义状态 fail closed。一个 task 只允许一个 `agent.task_started` 和一个 terminal
  `agent.task_completed | agent.task_failed`；每个真实 provider attempt 的 usage 仍分别记账。
- `director_inspiration` 的 Agent 可见工具只有 L1 公共工具，不授予任何 Director L2 工具，尤其不暴露
  `workflow.transition` / `user_decision.apply`。模型文本、tool call 与 Director service 都不能写 `projects.status`。
- `INSPIRATION → OUTLINE` 只能由独立的 `project.stage.advance` 用户命令触发。M1 的**操作性最小门槛**固定为：
  当前项目已存在至少一组已成功持久化的 user/director 消息对；它只防止空项目直接跳阶段，不声称已判断创意质量。
  只有 user 输入但尚无按 `task_id + reply_to_message_id` 配对的安全 Director 回复时返回
  `project.minimum_structure_missing`。`project.stage.advance` 与主 turn 争用同一个 conversation lease；活跃 turn 时拒绝
  推进，取得 lease 后仍在 PG transaction 内锁 project/conversation 并复核门槛。旧 turn 即使租约过期，也会被上述
  project-status CAS fence 拒绝迟到写入。
- `user_decision_id` 是前端在用户点击确认时生成的 UUIDv7 审计关联 ID，不是模型产出的 capability token；真正授权来自
  已认证 session + CSRF + 独立 HTTP 请求。它进入幂等 request hash 与 `project.stage_advanced` 事件；相同
  `Idempotency-Key` 重放不得再次推进或追加第二条事件。

#### 6.1.2 主线程与旁路线程（参考 `/btw` 的隔离 fork）

Director 对话采用两条并发车道，而不是允许同一 transcript 乱序追加：

- **主线程**是 durable、线性的创作决策流；同一时间只运行一个 `director_inspiration` turn，只有主线程消息可以作为
  `InspirationBrief`、用户确认和阶段推进的来源。
- **旁路线程**由用户显式从一个已提交的主线程 anchor fork，使用独立
  `task_kind: 'director_side_query'`。它可以在主线程任务运行时独立提供项目资料检索、术语解释和只读问答，不争用主线程
  turn lease，也不阻塞主线程、阶段推进或其它业务命令完成。同项目 Director reply 或仍在运行主 turn 已提交的 user
  message 都可以作为 anchor；服务端只接受属于该项目唯一主 conversation 的持久消息，并从消息行解析权威 sequence。
- fork 继承的主线程历史只作 reference context；系统必须在上下文中插入不可绕过的 side boundary，明确只有 boundary
  之后的旁路问题是当前指令。旁路不得续做继承历史里的任务、确认、tool call 或待执行计划。
- 旁路线程只获得 L1 与只读 Context facade，不获得任何 Director L2 工具；不得修改项目、消息主 transcript、
  `InspirationBrief`、大纲、图谱或状态机，也不得调度其它 Agent。旁路答案不会自动回灌主线程；M1 仅允许用户手工复制，
  后续若增加“采纳到主线”，必须作为新的显式、可审计用户命令设计。
- 旁路线程是 ephemeral：运行期可在主/旁路间切换，但关闭、idle TTL 或 hard TTL 到期后丢弃旁路 transcript，不支持
  rename / resume。LLM usage 与脱敏 task/安全审计仍按法规和计量要求持久化，正文与问答原文不复制进 EventStore、
  `idempotency_keys` 或任何 PostgreSQL 业务表。
- M1 每个主 conversation 最多打开一个旁路线程，旁路线程内部同样逐 turn 串行，禁止 side-of-side 嵌套。旁路只能从
  PostgreSQL 主消息 ID 创建；旁路 message ID 永远不能成为另一个旁路的 anchor。

##### 6.1.2.1 公开身份、快照与所有权

- 客户端生成 UUIDv7 `side_thread_id`，以幂等 `PUT` 从 `anchor_message_id` 创建旁路。公开 API 继续只按
  `project_id` 寻址主会话，不接受或返回 `conversation_id`；service 在 RLS 读取中解析唯一主 conversation、anchor
  sequence，并把二者作为内部冻结身份贯穿 Store、Context、Gateway task 与审计。
- 创建时服务端对 `sequence <= anchor.sequence` 的规范化主消息 envelope 计算 `anchor_snapshot_hash`。后续每个 turn
  都按同一 anchor 从 PostgreSQL 重装并复核该 hash；anchor 后主线继续追加消息、完成正在运行的主 turn 或推进阶段，都不
  能改变旁路继承的 reference context。创建只允许项目当时处于 `INSPIRATION`；创建后项目阶段变化不取消只读旁路，
  因为旁路不拥有任何状态写能力。
- 旁路归创建它的 `tenant_id + user_id` 私有所有；所有 route 先复核当前项目与唯一主 conversation 可见，再校验 Store
  owner。PUT/GET/message 对跨 tenant/project/user、已关闭或过期统一返回 `director.side_thread_not_found`，不得泄漏资源
  是否曾存在；幂等 DELETE 对同样情形统一返回 204。
  “每条主 conversation 一个打开旁路”是全 conversation 约束，不因同 tenant 内更换用户而另开第二条。

##### 6.1.2.2 Ephemeral Store 与有界生命周期

- 正文唯一 Store 是共享 Valkey，不使用进程内 `Map`，使正常 API 进程重启不会丢失已完成旁路。key schema、TTL 与原子
  脚本以 `data-model.md §1.4.1` 为真相源；正文 state 的 idle TTL 固定 30 分钟、hard TTL 固定为创建后 2 小时，取两者
  较早者为 `expires_at`。创建、turn claim/reclaim 与成功发布刷新 idle TTL；GET 不刷新，避免轮询把临时线程永久保活。
- 旁路最多接纳 8 个不同 `client_message_id`，同一 logical message 最多 3 个 provider attempt；只保留最多 8 组成功
  user/director pair。达到任一上限返回 `director.side_thread_limit_reached`，不静默裁掉 transcript，也不自动新开线程。
- 显式关闭先原子清除全部问答正文、operation snapshot 与主 conversation 的 open pointer，再把无正文 closing/tombstone
  元数据保留到 hard TTL。DELETE 幂等返回 204；本机在途 task 立即 abort，跨实例 holder 最迟在下一次 10 秒续租检查时
  发现 owner/state 丢失并停止。关闭后迟到 provider 结果只能形成真实 usage/task 审计，Store owner-token CAS 必须拒绝
  发布答案。
- API 进程 graceful shutdown 必须停止接单、abort 全部在途旁路 task、等待 terminal audit 与 Store 收敛，再释放 timer；
  HTTP client abort 只 detach waiter，受管 task 继续到可由 GET/同 ID replay 对账的终态。Valkey 断线或重启会让在途 holder
  立即失效；由于 Valkey 明确关闭 AOF/RDB，数据丢失后 route 必须返回 `director.side_thread_not_found`，不得凭 EventStore
  或主 transcript 重建、猜测恢复旁路正文。

##### 6.1.2.3 旁路 turn 串行、幂等与任务审计

- 旁路接口故意不使用持久 `Idempotency-Key`：把成功响应冻结进 PostgreSQL 会永久保存旁路问答，破坏 ephemeral
  边界。创建由 path 中的 client-generated `side_thread_id` 幂等；每个消息由 `client_message_id + canonical request_hash`
  在 Valkey operation ledger 内幂等。该保证只覆盖旁路尚存的生命周期，线程消失后客户端必须生成新的 thread/message ID。
- 同 `client_message_id + hash` 正在执行时返回 `request.idempotency_in_progress`，已成功则恢复同一消息 pair，
  failed-final 则恢复冻结错误；同 ID 不同 hash 返回 `director.side_thread_message_id_conflict`。不同 message 争用活跃 turn
  返回 `director.side_thread_turn_in_progress`。retryable 失败允许同 logical message 显式重试，但每个真实 attempt 新建
  `task_id` 与 Director message ID、最多 3 次；这样每次 provider 成本与 `agent.task_*` 生命周期保持真实，不把多次计算
  冒充一次任务。
- 固定顺序为：schema/可见性 → Valkey existing-operation inspect → 新 operation 的 L1 `chat_input` → 原子
  begin/freeze blocked 或 claim 安全 attempt/task identity → `agent.task_started` → Context 固定快照 →
  `Gateway.callStream`/`meteredLlmStream` → L1 `inspiration` 输出检查 →
  `llm.stream_completed + agent.task_completed` terminal audit → Store owner/revision CAS 发布 pair。L1 输入命中只在临时
  operation snapshot 冻结 blocked response，不保存消息、不启动 task、不调用 provider；冻结后仍须按
  `side_thread_id + client_message_id` 幂等收敛一条持久脱敏 `content_safety.blocked` 审计。Valkey freeze 回包歧义、进程在
  freeze 与审计之间退出或 shutdown 竞态，都由同一 operation replay 先补齐该审计再恢复冻结的 422，不能改写为 503。
  inspect 先恢复既有 operation；
  对全新 ID，L1 是无副作用的 4,000 字符有界扫描，随后 begin Lua 必须重新验证 active turn/limit，因此不需要在安全扫描前
  留一个可能因进程崩溃永久卡住的半成品 claim。
  Gateway 聚合答案必须通过 PostgreSQL text 且 `trim()` 后非空；纯空白按 post-call protocol failure 收敛，不能发布消息 pair。
- 每个成功 pair 使用旁路内单调 `sequence`、共同 `task_id` 与 `reply_to_message_id`；`side_thread.revision` 每发布一组 pair
  加 1。Gateway 结果、模型文本或伪造 tool call 都没有业务 Repository capability；service 只注入只读 anchor source、
  ephemeral Store、Gateway、内容安全、quota 与受限 audit port，绝不注入 conversation/project/Brief 写端口。
- `agent.task_started` 对 side query 使用 v2 payload，持久记录 `side_thread_id / anchor_message_id / anchor_sequence /
  client_message_id / attempt_no`，不记录 question、answer、prompt 或 blocked term 明文；成功/失败、`llm.*` 与
  `llm_usage_events` 继续以 `task_id` 串联。终态 audit 在公开答案前完成；若 audit 或最终 Store CAS 失败，答案不得返回或
  回写主线，已发生的 provider usage 仍逐 attempt 真实记账。

旁路线程拥有“隔离只读 fork”这一独立主要不变量，必须建立独立 issue 与验收证据；它不与 #129 主线程消息闭环混入
同一原子实现提交。后端 API、ephemeral store/TTL 与关闭收敛由 #137 交付；UI 切换仍属于后续 Track C issue，不在
#137 偷跑。#129 已提供的 TaskKind、静态权限和主线程快照语义继续作为前置地基。

#### 6.1.3 后续结构化产出：InspirationBrief

`InspirationBrief` 有必要成为后续一等业务对象，用来承载用户确认后的核心设定，而不是从聊天长度、关键词或 LLM
`ready=true` 推测“结构已完成”。后续设计必须满足：

- Director 只能提出 draft / patch；只有用户显式确认的 revision 才能成为 OUTLINE 的结构化输入与阶段门槛。
- 保存稳定 revision、确认人/时间与 source message refs；不把整段 transcript 复制进对象或 EventStore。
- 旁路线程结果默认不能成为 source ref；必须先经用户显式采纳进入主线程，避免旁路事实污染主线。
- 表结构、字段集、revision 状态机、API 与既有项目的迁移/回填需在独立设计 issue 中确认；在其落地前，#129 继续使用
  “至少一组成功主线程消息对”的诚实操作性门槛。落地后再把 `project.minimum_structure_missing` 升级为
  “缺少已确认 InspirationBrief”，不得保留两套并行判定。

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

Reviewer 报告提示高风险时，Director 在 `USER_REVIEW` 暂停后续自动推进，解释影响、依据和选择。例如“前文说钥匙已经归还，这里却还在阿岚手里。可以改这里，也可以回去改前面的情节。”报告和说明不直接写 `BLOCKED`，即使开启 `auto_advance` 仍由作者明确决定。按[创作自由原则](../../phase1-scope.md)，不得将风险建议变成禁止作者手写、保存或定稿的条件。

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

**M1 外部接管（#348，接口已确认）。** 作者可在网页、MCP（已确认设计）或原 CLI 继续同一本书的讨论。支持分工的宿主 可创建专职 Director 子代理，交给它获准的历史与材料，自己负责取回和提交。一次只接受与原问题配对的一份答复。换助手时从服务端已接受的问答继续，不依赖某个子代理常驻。网页标明执行来源，普通讨论不派发 Writer、不改稿。站内模式沿用原有模型授权，外部模式按[角色分工](../services/agent-tools-spec.md#mcp-主入口与角色分工)与[接口 §10.7](../api/m1-api-contract.md)执行。 [M1b 同书审核](reviewer-spec.md#同书独占审核)开始前结束 Director 主任务和旁路，期间不得新开或恢复，结束后才可拿本轮意见汇总。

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

### 11.1 由 Director 管理作者与内部 AI 的协作

[作者工作台](../../frontend/director-and-author.md)沿用 §2 的分工。作者可委托完整创作，也可自己动笔后随时交给 Director。
Director 是作者唯一要打交道的 AI。识别目标、读取作品依据、调度、跟进、解释结果都由它组织。作者无需替各助手传话。

- 作者点“帮我写第一章”时即使没有任何输入，也要自行提出临时故事方向和本章计划并派给 Writer。整章候选返回前无需作者补字、逐项采纳或手动启动 Writer。
  这是针对当次作品的有限委托。候选中的临时设定须能与已确认的事实区分。采纳书稿不连带确认其他结构。
- 作者说“照着我的稿子接下去”，自动参考当前稿与必要前文。选段是缩小范围的可选操作。先核对本人最新内容，
  不要求复制正文。只在有实际分歧时给可点选的选择。当前手改优先于旧对话，未采用候选不能冒充作品事实。
- 大纲、人物和本章安排由 Director 组织提案。涉及正文创作、续写或改写时派给 Writer。提问只解释，审核由 Reviewer 完成。
  作者收到一份可读的成稿或明确的下一步，不接收内部助手的指令和数据。稿件与审核报告各保留实际来源。
- 代拟期间可以接手手写。旧任务不得覆盖新稿。用户采纳、保存为正式版本、送审、通过和推进项目阶段的边界不因委托而消失。
  只读旁路、灵感阶段推进、创作意图维护和完整审核流程仍各自独立。

[接口 §10.1](../api/m1-api-contract.md)定义本轮委托与 Writer 子任务的身份、权限、结果和恢复。旧灵感任务不新增派发能力。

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
