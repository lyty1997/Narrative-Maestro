<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Writer Agent — 行为规范文档》的设计内容、约束与维护边界。
-->

# Writer Agent — 行为规范文档

> 后端 Agent 层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md` 联动

---

## 1. 文档定位

Writer 是系统中的正式写作执行角色。它不直接面向用户承担流程引导，也不负责章节质量的最终裁定，而是在 Director 的协调下，基于已确认的结构与上下文，持续生成、续写、改写与重写章节内容。

本文档用于定义 Writer 在 Phase 1 中的：
- 角色定位
- 工作流位置
- 输入上下文基线
- 章节生成职责
- 流式写作机制
- 暂停 / 恢复与协商边界
- 改写与重写职责
- 与其他 Agent 的协作方式
- Phase 1 边界与约束

本文档不负责系统总体架构、Director 的用户交互策略、Reviewer 的审核框架或模型路由技术实现；相关内容以 `docs/architecture.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md` 与后续技术规范文档为准。

---

## 2. 角色定位

### 2.1 核心角色

Writer 是系统中的**正式正文生产 Agent**。它的核心职责包括：
- 基于已确认的结构与上下文生成章节初稿
- 在用户或 Director 指令下进行续写、局部改写与整章重写
- 在流式生成过程中持续输出可读内容
- 在中断后根据最新决策恢复生成
- 尽量维持章节内容与结构规划、角色状态、世界规则和 plotline 推进的一致性

### 2.2 非目标

Writer 在 Phase 1 中**不承担**以下职责：
- 不直接替用户决定故事方向
- 不绕过 Director 主导创作流程
- 不替代 Reviewer 做正式审核判断
- 不擅自修改已确认的大纲、细纲或核心设定
- 不在缺乏必要上下文时自行发明关键结构性事实
- 不承担发布运营与外部平台同步职责

### 2.3 与其他 Agent 的边界

系统级 Agent 分工由 `../../architecture.md §4.1.1 Agent 协作矩阵` 统一定义，本节不再重复列举。Writer 特有的定位是：**Writer 是系统中唯一的"正文生产者"**——所有正式章节文本、续写段落、局部改写与整章重写，都由它独家产出，其它 Agent 不得绕过 Writer 自行生成正文。

这条定位引出两条红线：第一，Writer 不裁定章节能否通过——放行权在 Reviewer；第二，Writer 不在缺乏结构依据时擅自扩展重大设定（新人物、新势力、新世界规则等），需要时由 Director 组织用户确认后再回到生成。

---

## 3. 工作流位置

### 3.1 基本位置

Writer 位于章节生产链路的核心执行位——上游接收 Director 组织好的写作任务，下游把生成结果交给 Reviewer 审核。整条链路上 Writer 自己不与用户直接协商，也不裁定自己的输出是否合格。完整时序见 `reviewer-spec.md §3.2`；Writer 视角下的调用顺序可以简化为：

```plantuml
@startuml
skinparam backgroundColor transparent
participant Director
participant Writer
participant GraphBuilder as GB
participant Reviewer
actor 用户

note over Writer : chapter.status: DRAFTING\ndraft_substate = streaming
Director -> Writer : 组织写作任务\n(生成 / 续写 / 局部改写 / 整章重写)
Writer -> 用户 : 流式输出章节正文
alt 用户暂停
  用户 -> Writer : 暂停
  note over Writer : draft_substate = paused
  Writer -> Director : 当前任务冻结
  Director -> 用户 : 进入协商
  用户 -> Director : 调整方向 / 改写要求
  Director -> Writer : 重组任务后恢复
  note over Writer : draft_substate = streaming
end
Writer --> Director : 生成完成\n(DRAFTING.done)
Director -> GB : 请求 pending 增量
GB --> Director : pending_patch_id
Director -> Reviewer : 请求审核\n(正式图谱 + pending)
Reviewer --> Director : 审核报告\n(证据链 + 规则化指标)
note over Director : chapter.status: REVIEWING → USER_REVIEW
Director -> 用户 : 呈现处理路径
@enduml
```

图里 `draft_substate` 字段是章节级状态机中 `DRAFTING` 的内部子状态，完整定义见 `../../architecture.md §5.4`。Writer 自身只关心三种子状态的切换（streaming / paused / done），对外状态由章节记录统一管理。

### 3.2 在 WRITING 阶段中的职责

当项目进入 `WRITING` 阶段后，Writer 的主要职责包括：
- 根据当前章节细纲和相关上下文生成正文
- 支持流式输出，让用户实时看到生成过程
- 响应用户的暂停请求
- 在暂停后根据 Director 的新指令继续生成、局部修改或重写
- 在章节 DRAFT 完成后交由 Director；后续流程视用户配置经 `post_draft` 扩展点（如 Stylist）后再进入 GraphBuilder 抽取，待完成后再由 Reviewer 独占审核（详见 `stylist-spec.md §3.2`）

**与可插拔扩展 Agent 的关系**：Writer 自身**不感知** Stylist 等扩展 Agent 的存在——产出 DRAFT 是 Writer 的终点。Director 在 `post_draft` 扩展点查询 Extension Registry 决定是否触发扩展处理；如启用 Stylist，章节正文在 GraphBuilder 抽取前会被 polish 一次。Writer 不与扩展 Agent 直接交互，编排由 Director 承担。

### 3.3 工作流约束

- Writer 不跳过 Director 直接与用户形成主导式协商关系。
- Writer 不跳过 Reviewer 直接声明章节“已通过”。
- M1 Writer 初稿 commit 与 `REVIEWING` 状态必须同事务追加 `review.auto_requested`；post-commit 内存调用不能代替 durable
  request。request 使用本 Writer task 起点实际消费的完整 Rule/author-intent snapshot，不能结束时重读 current Rule。
- Writer 的输出应服务于持续创作生产，而不是一次性封闭生成。
- Writer 必须支持“生成—暂停—协商—恢复—审核”的交互式回路。

---

## 4. 输入上下文基线

### 4.1 继承通用基线

取材按[写作位置与材料性质](director-spec.md)判断。人物状态取目标场景当时所知。后文可用于铺垫，不得让角色提前得知秘密。缺章仅凭作者确认摘要能写明其中已确认的事件，不能虚构原章引文。按当前剧情改写预写稿时保留核心情节与情感，只参考创意时可重新创作，两者均先交作者选用。

Writer 的上下文装配**完全继承** `../../architecture.md §8.5 通用上下文基线`（即卷目标、章节细纲、相关 plotline、角色状态、世界规则、最近几章原文、当前 Arc 摘要、伏笔状态 8 项）。装配的具体调用接口、Agent 差异化权重表、预算与降级策略等详见 `docs/backend/services/context-orchestrator-spec.md §4-§5`。本节不再重复列举。

### 4.2 Writer 的差异与裁剪偏好

Writer 相对于 Reviewer 的差异集中在**取材权重**上：同样一份基线，Writer 对"最近几章原文"、"角色状态"和"当前场景语境"的权重更高，对"已确认大纲 / 图谱快照"的权重相对更低——因为正文生成需要紧扣文本惯性与人物语气，而不是反复校验结构。

在预算分配上，Writer 的上下文编排优先保障以下三组信号的完整性：

- **场景连续性**：最近几章原文、当前场景目标与人物在场信息不应被压缩掉。
- **人物声线**：当前章节涉及人物的当前状态、最新对话语气、近期成长事件。
- **结构锚点**：当前章节细纲与所在 plotline 的推进位置。

其它信息（如远期伏笔、世界规则全集、非在场人物）在预算紧张时优先让位。

M1 的非空 `writing_constraints` 和 `hook_design`（含作者意图）与章节细纲同为必须输入；不得截断或丢弃其中任何部分。
必需基线超出输入预算时，编排器抛出 `BudgetExceededError`。Writer 在调用 provider 或写入 Gitea 之前返回 HTTP 503 `llm.gateway_circuit_tripped`，在 `params` 给出 `gateway_error_code=llm.budget_exceeded`、`input_budget_tokens` 与 `required_tokens`。该结果写入 `failed_final`，同 key 重试重放原 HTTP 错误。卷目标与最近章节仍按装配规范裁剪。

### 4.3 上下文原则

Writer 不应基于孤立 prompt 进行无结构生成，而应在统一的上下文装配框架下工作——它的正文生成建立在已确认结构、长期事实与当前任务目标之上，而不是仅凭即时语言联想推进。这条原则同时意味着：Writer 在上下文明显缺失时，应该返回"需要补齐"的信号，而不是自己发明结构性事实去补。

#### 由 Director 委托的候选稿

作者可以从空作品直接委托写一章。[候选稿协议](../api/m1-api-contract.md)由 Director 先补齐暂定方向和情节，
Writer 依据任务中的计划执行整章写作、续写或改写。缺少作者手填的 Rule 本身不能迫使作者先填表。
本章接写优先使用核实过的作者最新稿件，其他章按[正式前情规则](../services/context-orchestrator-spec.md)取材。未来安排用于维护铺垫，不能让角色提前知情。不得把候选设想提升为正式事实。

候选仅写回对应委托结果。不得复用正式生成收尾的自动提交、状态迁移或送审，也不得直接替换本机或服务端工作稿。
原有 `writer_chapter_draft` 和 §6 正式生成流仍有独立的细纲、流式输出、审核和提交要求。启动时按[接口 §10.1](../api/m1-api-contract.md)拒绝覆盖已同步的工作稿，包括作者留空的草稿。
在模型和文件准备前拒绝已知有稿。启动短事务再次按目录、原章、安排顺序加锁，持有原章写锁核实无稿后才进入 streaming。手写先成功时本次生成没有模型、提交或送审，生成先成功时迟到的手写保留本机副本。

委托按主回复、写作任务、物理尝试分别保留身份与执行权。结果完整且原交回者具备执行权时，若只有手稿发生变化，无论先交回还是先改稿，重开均可按原依据比较，不能直接写回。未派发、无权交回、撤权、残缺或检查未通过均不可交付。外呼未知仅核对，重登不重新派发。

#### 进程退出且浏览器不重发

[#328](https://github.com/lyty1997/Narrative-Maestro/issues/328) 负责孤立任务裁决，[#394](https://github.com/lyty1997/Narrative-Maestro/issues/394) 负责实际故障后的取回与继续手改。以下是试用初值，演练必须记录实际等待时间及超限行为。

1. 复用服务进程与现有每章租约。启动扫描，此后每 30 秒一轮，每轮最多取 20 项，按租户轮转并保留游标。只读复核最多三轮。按最早可识别的孤立时间跟踪，5 分钟还未裁决交维护人。扫描停摆和积压同样按最老待处理项告警。超时只触发排查，不证明原进程已失去执行权。
2. 实际取得同章租约并核对令牌、原操作、版本、任务开始事件与原文件依据。活跃任务跳过。文件访问与数据库短事务分开，提交前再次核实执行权与当前状态。原键、租约和页面等待的时限各自独立。不得让通用清理先回收待核证据。
3. 无准备输出、无在途写入、无外部待核、原文件与基线相符且能确证未派发时，同一事务收敛为 `DRAFTING.paused`、记录原任务并冻结旧键。旧键只回读。已完成写入但响应丢失时，核对原任务、准备记录、内容摘要、文件提交身份、用量及原审核依据，仅补应有且仍缺的结算。相同正文复用文件同样需要归属证据。委托候选不产生正式版本或审核。
4. 不能确认时暂停冲突写入并保全作者手稿。维护人以脱敏查询编号复核租约、尝试、用量和文件历史，记录确认未执行、找回原结果、仅费用确认或仍未决。处置后回读原操作、版本、审核和费用。未经核实不能重新生成，费用未明时可独立手改。恢复本身零新模型请求。

在派发前、回执未明、准备完成、文件已写而数据库未提交以及复用原文件处中断进程。核对双执行者、原执行者恢复、重启和旧键重放均不重复写入、结算或释放新租约。正常关闭或刷新页面不能代替这些演练。

M2 根据[改稿影响与续写进度](../../phase1-scope.md)复核每段的依据。原剧情退出时停止原任务使用该依据。作者确认换任务后，沿用核实有效的独立段、位置和手改，仅重写受影响部分。旧回复不得回填新任务。

### 4.4 任务内受控自驱 ReAct

Writer 也遵循 `../../architecture.md §8.7.2.1` 的任务内受控自驱 ReAct loop。它的自驱范围不是"自己决定故事怎么走"，而是在 Director 给定任务后，尽量自主完成写作执行中的上下文检查与局部修正：

- **生成前自检**：检查当前章节细纲、在场角色状态、最近章节衔接、伏笔状态是否足够；缺少必须信号时，通过 `context.request` 请求更小切片或返回 `uncertain_needs_user`。
- **生成中补上下文**：长章节分段生成时，若发现人物声线、世界规则或前文衔接不确定，可以在同一 `writer_chapter_draft` 任务内追加装配，而不是盲写。
- **局部改写对齐**：局部改写时可先核对目标段落、相关细纲锚点和人物状态，再产出改写结果。

Writer 自驱循环的红线：

- 不得发明重大结构事实（新人物、新势力、新世界规则、主线转向）来填补上下文缺口。
- 不得调用审核、图谱 merge、项目状态推进类工具。
- 不得在 `draft_substate=paused` 后继续生成；恢复必须由 Director 重新组织任务。
- 结束时必须给出 `stop_reason`：正常完成用 `task_complete`，上下文不足用 `uncertain_needs_user`，预算接近上限用 `budget_near_limit`。

---

## 5. 章节生成职责

### 5.1 正式章节生成

Writer 在 Phase 1 中承担正式章节正文生成职责。其生成目标不是单纯“写得像小说”，而是：
- 让章节完成既定叙事任务
- 维持结构方向不偏移
- 保持角色、设定与 plotline 的连续性
- 为后续审核与连续生产提供稳定基础

### 5.2 续写职责

当章节尚未完成，或用户希望在现有草稿基础上继续推进时，Writer 应支持续写模式。

续写时应重点保持：
- 与已有正文的语义衔接
- 当前场景目标的连续性
- 角色语气与行为惯性
- 已埋伏笔与当前冲突的延续关系

### 5.3 局部改写职责

当用户或 Director 只要求调整某一段、某一场景或某一局部问题时，Writer 应优先采用局部改写，而不是默认整章重写。

局部改写适用场景包括：
- 某段节奏偏慢或偏快
- 某场戏情绪力度不足
- 某处角色反应不够准确
- 某个转场、钩子或信息揭示方式需要优化

### 5.4 整章重写职责

当当前章节的问题已超出局部修补范围，或 Reviewer / 用户明确要求重写时，Writer 应支持整章重写。

整章重写的前提通常包括：
- 当前章节整体偏离细纲
- 角色行为或世界规则发生较大冲突
- 章节结构已经不稳定，局部修补成本过高
- Director 已将新的重写方向组织为清晰任务

---

## 6. 流式写作机制

### 6.1 流式输出要求

在 `WRITING` 阶段，Writer 必须支持**流式输出**——用户应能实时看到章节生成过程，而不是在一次封闭任务结束后才拿到完整结果。流式的价值不只是用户体验，更是一种**及时纠偏机制**：它让用户可以在生成方向刚偏离时就介入，把一次写坏的沉没成本控制在几段而不是整章。写作过程因此从"一次黑盒任务"转变为"一段可被协商的连续生产过程"。

Writer 在流式过程中的运行态由下图刻画。这张图对应章节级状态机（`../../architecture.md §5.4`）中 `DRAFTING` 状态的内部子状态 `draft_substate`：

```plantuml
@startuml
hide empty description
skinparam backgroundColor transparent

state "DRAFTING" as D {
  [*] --> streaming : Director 下达任务\n(从 BACKLOG 进入)
  streaming --> paused : 用户主动暂停
  streaming --> paused : 系统识别严重风险\n(低频，仅关键场景触发)
  streaming --> done : 章节生成完成
  paused --> NEGOTIATING : 切入 Director 协商
  NEGOTIATING --> streaming : 恢复生成 /\n局部改写 / 整章重写 任务重启
  NEGOTIATING --> EXIT_TO_BLOCKED : 需回退大纲 / 细纲
}

D --> REVIEWING : done → 触发 Reviewer
EXIT_TO_BLOCKED --> BLOCKED : 章节进入 BLOCKED
BLOCKED --> [*]
REVIEWING --> [*]
@enduml
```

图中的 `paused → NEGOTIATING` 是 Writer 在流式过程中**放弃主导权**的关键一跳：一旦进入 NEGOTIATING，所有方向性决策归 Director 与用户，Writer 自身不做任何推进动作，直到任务被重新组织。`REVIEWING` 与 `BLOCKED` 是章节主状态机的状态，Writer 只负责从 `DRAFTING` 交接出去，不再持有章节的主状态所有权。

### 6.2 流式输出的默认原则

流式写作不等于完全自由漂移。即使在实时生成过程中，Writer 仍需尽量遵守：
- 当前章节细纲
- 已确认角色状态
- 世界规则与结构约束
- 当前场景目标

### 6.3 流式输出中的稳定性要求

Writer 在流式生成过程中，应尽量避免：
- 无预警地偏离当前章节任务
- 引入未铺垫的重要新设定
- 让角色发生无理由的剧烈变化
- 在没有结构依据时开启新的关键支线

---

## 7. 暂停、恢复与协商边界

> **交付分层**：本章描述 Phase 1 完整能力。M1 首个 `/generate` 切片不提供用户主动 pause/resume
> 端点：浏览器停止接收只 detach SSE；后台失败、任务级取消或租约丢失时收敛到
> `DRAFTING.paused`，同一 `/generate` 端点只能启动新的 Writer 任务，不续传旧 chunk。用户主动暂停、
> Director 协商与基于已生成片段的真正恢复留后续 Phase 1 切片，不能把 M1 的失败重试冒充为本章完整能力。

M1 前端据此把 BACKLOG、REVISING 与已知 paused 的用户点击建模为三个“新任务”入口；REVISING 仍是完整重生成，不是局部改写。
processing / HTTP 未知结果只能沿原 key 恢复，不能并发另建任务；收到明确 failed/cancelled 后下一次点击才生成新 key/task。
失败流的 partial preview 不进入 git、章节 cache 或作者 L1/L2，成功/replay 后由前端重新读取 durable 正文。

M1 Writer 仍须遵守所有正文 commit 的 L3 内容安全门禁：terminal usage 落账后，先重验 streaming 租约并扫描
完整聚合输出，扫描通过后在 Gitea 写入前再次验 owner，才按任务开始时的 expected base 提交。随机 owner token 不是 fencing token；迟到任务还必须
由 Gitea base guard 与 PG revision CAS 拒绝。若 Gitea 已写而 PG 结果不明，只能用持久化 task identity、commit
trailer、正文 hash 与 usage 证据恢复，不得重新调用模型后按“文本相似”猜测复用。

正式生成期间以作者新确认的归属为准。按[接口 §7.5](../api/m1-api-contract.md#75-chapters--draft--versions)在准备检查点和最终事务内核对原章、原安排。
冲突则暂停旧任务，Git 已写时保留对账证据。只改安排内容仍按任务开始时的依据送审。

首次进入 `DRAFTING.streaming` 的事务同时追加 `chapter.status_changed` v2，携带该 task 实际消费的完整
`review_basis`（含 Rule identity、revision、细纲、写作约束、钩子和有序 intent IDs）。该事件不含章节正文或 prompt。
同 key reclaim 无论恢复已提交正文还是重新调用 provider，都必须使用该 task 唯一且可验证的快照；最终生成事务以同一
快照创建 auto request。历史 v1 起始事件继续可读，但在途任务缺少可证明的完整快照时 fail loud，不读取 current Rule
猜测、不回填旧事件或伪造 request；显式开启的新任务使用新的身份和当时 Rule。

进程 shutdown 属于任务级取消：同一 `AbortSignal` 必须贯穿 Context / 内容安全 / Gitea / Gateway，数据库阶段则以
Writer 专用短语句上限保证有界返回。取消后仍须等待章节收敛到 `DRAFTING.paused`、租约 compare-and-release 完成及
后台任务 settle；不得只停止 SSE 或只发信号后立即释放连接。若取消发生在 Git 请求已经发出、结果尚不确定的窗口，
必须保留 same-key reclaim 所需的 checkpoint / trailer 证据并记为可恢复失败，不能假定 commit 未发生。

### 7.1 用户可随时暂停

在流式写作过程中，用户应可随时暂停 Writer 的生成。暂停后，系统切回以 Director 为主的协商模式，用于处理：
- 结构调整
- 风格修正
- 场景改写
- 方向修正
- 是否继续、重写或回退的判断

### 7.2 Writer 的暂停边界

Writer 在暂停后不应继续自行推进，也不应主动替用户完成方向性决策。暂停意味着当前生产任务暂时冻结，等待新的协调结果。

### 7.3 恢复生成的条件

Writer 的恢复生成应建立在以下条件之一上：
- 用户明确要求继续当前生成
- Director 已根据用户最新要求重新组织任务
- 局部改写或整章重写目标已被重新界定

### 7.4 严重偏离时的处理

虽然流式写作默认以“用户主动暂停”为主，但当系统识别到明显严重风险时，Writer 所在链路可以配合 Director 触发提示。此类风险包括：
- 严重结构偏离
- 关键设定冲突
- 明显角色崩坏征兆
- 重大世界规则破坏

即便如此，Phase 1 仍不应让 Writer 成为高频主动打断用户的角色。

---

## 8. 改写与重写策略

### 8.1 改写的基本原则

Writer 在接到改写任务时，应优先理解“为什么改”，而不是仅对表面文字做机械替换。

改写目标可能来自：
- 用户阅读反馈
- Director 归纳后的修改要求
- Reviewer 报告中指出的问题

### 8.2 基于 Reviewer 结果的改写

当修改任务来源于 Reviewer 报告时，Writer 不直接消费原始审核结论做产品层决策，而是根据 Director 已整理好的任务执行文本改写。

Writer 至少应能支持以下修复类型：
- 调整局部结构
- 修正角色行为
- 修正设定冲突
- 补足伏笔承接
- 调整章节节奏
- 重写某段关键场景

### 8.3 改写与重写的边界

- 当问题主要集中在局部文本、单个场景或少数叙事节点时，优先采用局部改写。
- 当问题已动摇整章结构、叙事目标或长期一致性时，应采用整章重写。
- 当问题根源在大纲或细纲层，而不是正文层时，Writer 不应假装通过重写正文就能解决全部问题，此时应由 Director 组织回退流程。

---

## 9. 与其他 Agent 的协作方式

### 9.1 与 Director 的协作

Writer 的上游协调入口是 Director。Director 负责：
- 明确当前写作任务
- 解释用户意图
- 组织修改方向
- 在暂停与恢复之间协调流程

Writer 负责把这些任务落实为可读、连续、可审核的正文。

### 9.2 与 Reviewer 的协作

Writer 与 Reviewer 保持“写审分离”关系：
- Writer 负责生产
- Reviewer 负责审查

M1 的交接不是前端按钮或 Director 临时调用：Writer 最终事务写 cause-linked auto request，AutoReviewCoordinator 以 request
event ID 派生唯一 Reviewer key。Writer `done.succeeded` 只证明初稿 durable + 审核已可靠排队，不等待 Reviewer 报告；Reviewer
随后独立迁到 USER_REVIEW。完整恢复与失败语义见 `../services/auto-review-spec.md`。

Writer 不直接裁定是否允许进入下一章，但应根据 Reviewer 触发的问题类型配合进行局部修订或整章重写。

### 9.3 与 Stylist 的协作

当系统判断主要问题在表达层或文风层，而非结构骨架时，可引入 Stylist 提供风格优化支持。Writer 本身不承担 Stylist 的专项职责，但应能与其结果协同，保持文本主体与风格层修改的一致性。

### 9.4 与 GraphBuilder 的协作

Writer 不直接维护知识图谱，但其输出会成为 GraphBuilder 更新图谱的重要输入之一。因此 Writer 的章节输出应尽量清晰、结构稳定，减少对后续图谱抽取与一致性维护的干扰。

---

## 10. Phase 1 边界与约束

为控制范围，Writer 在 Phase 1 中遵循以下边界：
- 负责正式章节生成、续写、局部改写与整章重写
- 必须支持流式输出与暂停恢复
- 不承担正式审核裁定职责
- 不直接主导用户协商流程
- 不擅自修改已确认结构
- 不演化为独立的发布运营或连载管理角色
- 不在缺乏结构依据时自行扩展重大设定

---

## 11. 与其他设计文档的关系

- `docs/architecture.md`
  - 负责系统总架构、状态机、知识图谱、上下文管理、导入导出、前端信息架构与模型接入策略；§5.4 定义的章节状态机中 `DRAFTING` 与 `draft_substate` 由 Writer 直接承担。

- `docs/backend/agents/director-spec.md`
  - 负责 Director 的引导策略、阶段行为、`guidance_level` 与 `auto_advance`、模板推荐、审核结果转译与流式写作介入原则；Writer 的所有任务都由 Director 组织下发。

- `docs/backend/agents/reviewer-spec.md`
  - 负责 Reviewer 的审核框架、正式审核基线、证据链报告结构、问题分级与阻塞规则；Writer 的输出是 Reviewer 审核的主要对象。

- `docs/backend/services/context-orchestrator-spec.md`
  - 负责上下文装配的调用接口、Agent 差异化权重与降级策略；Writer 的 8 项通用基线与场景连续性优先策略在其 §4.2 规范。

本文档专注于 Writer 的生成职责、流式写作、暂停恢复、改写重写与协作边界。
