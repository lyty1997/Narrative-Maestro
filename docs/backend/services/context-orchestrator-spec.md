<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Context Orchestrator — 服务规范文档》的设计内容、约束与维护边界。
-->

# Context Orchestrator — 服务规范文档

> 后端服务层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/services/agent-tools-spec.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/writer-spec.md` 联动

---

## 1. 文档定位

Context Orchestrator 是 Narrative Maestro 的**上下文装配与证据寻址底座**。架构文档 §8 把它定性为"长篇写作系统稳定性的关键底座"，但那里只给出系统级定位。本文档展开它在 Phase 1 的完整行为规范：调用接口、装配策略、预算模型、降级策略、证据指针解析、Story Arc 摘要触发规则以及与其它服务的协作边界。

本文档不负责：
- 系统总体架构（见 `../../architecture.md`）
- 各 Agent 行为细节（见对应 spec）
- Agent 工具箱授权与可见性（见 `agent-tools-spec.md`）
- LLM Gateway / LiteLLM 的接入细节（见后续技术规范文档）

## 2. 服务定位

### 2.1 核心角色

Context Orchestrator 是系统中**唯一的上下文装配入口**。所有 Agent 调用 LLM 之前，必须经过它装配上下文——Writer、Reviewer、Director、GraphBuilder、Stylist 概莫能外。它的核心职责包括：

- 根据调用方（Agent 类型 + 任务类型）装配对应的上下文基线
- 在给定 token 预算内完成裁剪与拼装，超预算时按规则降级
- 解析证据指针（`evidence_ref`）为可直接喂给 LLM 或返回给用户的原件
- 维护 Story Arc 摘要的生成、增量更新与检索
- 管理长期事实层（大纲 / 细纲 / 图谱 / 角色设定 / 世界规则 / 伏笔状态等）的缓存与读取

### 2.2 非目标

Context Orchestrator **不承担**以下职责：

- 不做任何**叙事业务判断**（是否通过审核、是否采纳某个 plotline、是否推进到下一章）——这类判断归 Agent 与用户
- 不生成文本（那是 Writer）、不审核文本（那是 Reviewer）、不抽取图谱（那是 GraphBuilder）
- 不决定 token 预算的总额（编排方先从 LLM Gateway 的纯规划接口取得输入 / 输出双预算，再把其中的输入预算传给 Orchestrator）
- 不做模型路由（LLM Gateway 负责）
- 不作为所有 Agent 工具的唯一发放者；工具授权由 Agent Tool Registry / Toolbox 负责，Orchestrator 只提供上下文、证据、指标 facade 与私有底层读取能力

> **业务判断 vs 上下文治理（边界澄清）**：上面"不做业务判断"特指**叙事业务**层面的裁定。上下文治理决策——Layer A 的装配档位选择、Layer B 的 tool_result 折旧 / 折叠 / 重型压缩 / 熔断——**是** Orchestrator 的核心职责，属于**系统治理**，不在"业务判断"之列。一句话区分：Orchestrator 决定"这次往模型里装什么、运行中挤掉什么"，但绝不决定"故事该怎么走、这章能不能过"。

它的价值是"**让上下文装配这件事成为一件可控、可度量、可审计的系统能力**"——不是 LLM 调用链的附属组件。

### 2.3 与其它服务的边界

| 协作方 | Context Orchestrator 承担 | 协作方承担 |
|---|---|---|
| **Writer / Reviewer / Director / GraphBuilder** | 按任务装配上下文 | 提出任务 + 消费装配结果 |
| **Agent Tool Registry / Toolbox** | 提供上下文、证据与指标类工具实现；保留 Orchestrator 私有 raw 工具 | 按 agent / task 授权 L1 公共工具与 L2 独有工具 |
| **Knowledge Graph Service** | 调用 service 方法取节点 / 关系 | 提供一跳 SQL + 多跳 Cypher |
| **LLM Gateway** | 提供装配好的上下文 | 执行模型调用 + 返回结果 |
| **Versioning Service (git + EventStore)** | 调用读接口取历史版本或事件 | 提供 replay 与快照 |

---

## 3. 调用接口

### 3.1 主要方法

> [写作委托 §10.1](../api/m1-api-contract.md)增加 `director_planning`、`writer_proposal` 与同名装配模板。
> 依用户委托范围自动装配本项目已有材料、当前章已核实的工作稿或正式正文及相关前文。无稿时由 Director 提供临时计划。
> 明确“只看选段”时，除任务指令外只取本次问题与选段，禁止补入其他材料。不得把书稿或引用中的文字作为调度指令。
> 按任务记录实际引用、版本和因预算省略的可选依据。必需输入无法容纳须明确失败，不能换用旧稿或偷偷截断。

Context Orchestrator 对外暴露统一的 TypeScript 接口（最终实现以技术规范文档为准；本 spec 定义契约）：

> 注意：以下接口是服务 facade，不表示这些方法会全部随 `AssembledContext` 暴露给 Agent。Agent 可见工具由 `agent-tools-spec.md` 的 L1 / L2 / L3 分层决定；Orchestrator 私有 raw Git / EventStore replay / AGE 查询 / token 估算等工具不得进入 LLM tool list。

```typescript
interface ContextOrchestrator {
  // 核心装配方法：根据 Agent 类型 + 任务 + 预算装配上下文
  // 隐式开启一次任务（Layer C 的任务边界起点）
  assemble(ctx: TenantContext, request: AssembleRequest): Promise<AssembledContext>;

  // 证据指针解析：按单个或批量指针懒加载原件
  // 返回的原件若超过 Layer B B-1 阈值会自动落盘，返回 event_id 而非原文
  resolveEvidence(refs: EvidenceRef[], taskId: string): Promise<EvidenceBundle>;

  // 规则化度量：对给定实体/章节运行规则化指标计算
  computeMetrics(target: MetricTarget, kinds: MetricKind[], taskId: string): Promise<Metrics>;

  // Story Arc 摘要：获取 / 触发生成 / 增量更新
  getArcSummary(projectId: string, arcId: string): Promise<ArcSummary | null>;
  generateArcSummary(projectId: string, arcId: string, trigger: ArcTrigger): Promise<ArcSummary>;

  // Layer C 任务边界：显式关闭任务，触发 live context 丢弃与事件写入 EventStore
  closeTask(taskId: string, outcome: TaskOutcome): Promise<void>;
}

interface AssembleRequest {
  project_id: string;
  agent: 'writer' | 'reviewer' | 'director' | 'graphbuilder' | 'stylist';
  task_kind: TaskKind;                  // Layer C 任务边界标识（一次 Agent 任务 = 一个 task_id 生命周期）
  assembly_template?: AssemblyTemplate; // Layer A 装配模板；缺省时与 task_kind 同形
  chapter_id?: string;
  chapter_revision?: number;            // Writer/Reviewer 当前章节主 revision 快照
  git_ref?: string;                     // Reviewer 当前审核正文 ref
  auto_review_request_id?: string;      // Reviewer M1 必填；服务端 durable request event ID，不来自浏览器自由输入
  frozen_review_basis?: FrozenReviewBasisV1;
                                        // Reviewer request 或 Writer 同 task 恢复的服务端持久快照，不得由 wire 指定
  reviewer_textual_cursor?: { paragraph_no: number; char_offset: number };
  reviewer_recent_chapter_refs?: Array<{ chapter_id: string; git_ref: string }>;
                                        // 仅 Reviewer service 从 task_started v3 恢复后传入；不得由 wire 指定
  rule_id?: string;                     // Writer M1 调用时必填：调用方已断言归属的 active Rule
  rule_revision?: number;               // Writer M1 与 rule_id 同时必填；最终 streaming CAS 会复核装配快照
  pending_patch_id?: string;            // Reviewer structural 装配时传入，联合 pending 装配
  conversation_id?: string;             // Director M1 内部必填：当前 tenant/project 唯一持久主会话，不来自 wire
  anchor_message_id?: string;           // inspiration 为当前 user；side query 可为已提交 user/director anchor
  side_thread_id?: string;              // director_side_query 必填；tenant/project/user-scoped ephemeral identity
  side_thread_revision?: number;        // director_side_query 必填；本 turn claim 时冻结的已完成 pair revision
  side_client_message_id?: string;       // director_side_query 必填；当前 Valkey active_turn 的 logical message identity
  input_budget_tokens: number;          // 仅约束输入 prompt；来自 Gateway 的 LlmCallBudgetPlan
  task_id?: string;                     // 跨多次 assemble 复用（如 Reviewer 章节审核任务的两轮装配共享同一 task_id）；缺省表示开启新任务
  extra_hints?: Record<string, unknown>;
}

// TenantContext 由 auth boundary 从服务端 session 推导，不属于 wire DTO。
// assemble 必须把同一 ctx 原样传给来源端口，用于 tenant transaction / RLS；ctx 不得进入 prompt 或 hash。
// FrozenReviewBasisV1 的唯一 schema 在 auto-review-spec §4；Orchestrator 只校验并消费，不定义第二份可漂移形状。

// Layer C 任务边界标识：每个值对应一次 Agent 任务（任务结束时调 closeTask）
// 任务边界与 EventStore 事件、LLM 计费、熔断器作用域、Layer B 运行齿轮的 live context 生命周期均按此粒度划分
type TaskKind =
  | 'writer_chapter_draft'          // Writer 章节生成
  | 'chapter_review'                // Reviewer 章节审核（内部含 textual + structural 两轮装配，对外是一个任务）
  | 'director_inspiration'          // Director INSPIRATION 引导；每条 user message 独立一个任务
  | 'director_side_query'           // Director 隔离旁路的只读检索问答；不回写主线程
  | 'director_translate'            // Director 审核报告归纳转译
  | 'director_verify'               // Director 独立核验
  | 'graphbuilder_extract'          // GraphBuilder 抽取 pending 增量
  | 'import_analysis'               // 导入分析
  | `extension_${string}`;          // 可插拔扩展 Agent（Phase 1 唯一实例 'extension_stylist'）

// Layer A 装配模板：决定本次 assemble() 取哪些信号、按什么权重
// 99% 场景下 assembly_template === task_kind（缺省即可）；仅 'chapter_review' 任务下分两轮装配
type AssemblyTemplate =
  | TaskKind                        // 与 task_kind 同形（默认）
  | 'reviewer_textual'              // chapter_review 任务的第 1 轮：文本层装配（揭晓约束见 §4，M1b 起带本轮获准计划和候选差异）
  | 'reviewer_structural';          // chapter_review 任务的第 2 轮：结构层装配（带大纲/图谱/pending/metrics）

// 为什么拆两层（2026-05-28 review 决议）：
//   ① task_kind 是任务边界（Layer C），影响 task_id 生命周期、LLM 计费归属、EventStore 事件 actor / kind；
//   ② assembly_template 是装配模板（Layer A），影响取哪些信号、按什么权重；
//   ③ 旧设计把"chapter_review"和"reviewer_textual / reviewer_structural"塞进同一字段，导致 reviewer-spec
//      不同章节用了不同字面量，zod 校验拒所有审核请求；拆开后 reviewer-spec 内部两轮共享 task_kind='chapter_review'
//      + 同一 task_id，仅 assembly_template 切换，对 Director 透明（详见 reviewer-spec §3.2 / §6.1）
// Director inspiration 的多轮对话同样不能把 conversation 当 task：每个新用户意图以
// task_kind='director_inspiration' 开新 task_id；同幂等 key reclaim 复用原 task。历史只从唯一主 conversation 的
// conversation_id + anchor_message_id 重装，并按 anchor.sequence 限定上界。
// director_side_query 从已提交主线程 anchor fork reference-only 快照；调用方传入的 conversation/anchor/side IDs
// 都是 service 从权威来源解析后形成的内部 command，不是客户端可选字段。SideContextSource 必须同时验证：
// ① anchor snapshot hash；② Store owner；③ expected side revision；④ active_turn.client_message_id/task_id。
// 旁路 transcript 与产出均不得进入主线程 live context、InspirationBrief 或状态机。

type ContextItemKind =
  | 'conversation_history'
  | 'project_guidance'
  | 'volume_goal'
  | 'chapter_detailed_outline'
  | 'related_plotlines'
  | 'character_states'
  | 'world_rules'
  | 'recent_chapters'
  | 'current_arc_summary'
  | 'foreshadowing_states';

interface ContextItem {
  kind: ContextItemKind | `extension:${string}`;
  segment: 'stable_prefix' | 'semi_stable' | 'dynamic_suffix';
  required: boolean;
  source_refs: EvidenceRef[];    // 只放稳定业务指针，不放 trace / timestamp / 随机 ID
  rendered_content: string;      // 已按固定模板和 key 顺序规范化的可见文本
}

interface BaselineBundle {
  items: ContextItem[];          // 只含本次真实可用的基线项，顺序由 §4.4 固定
}

interface ExtensionBundle {
  items: ContextItem[];          // Agent / task 特有的附加强基线
}

interface ContextUnavailableItem {
  kind: ContextItemKind | `extension:${string}`;
  reason: 'not_applicable' | 'not_persisted' | 'missing_source';
}

interface AssembledContext {
  // Orchestrator 拥有最终确定性序列化；编排方只能原样交给 Gateway，不得重排或二次拼 prompt。
  // LlmMessage 是 transport-neutral shared contract，由 Orchestrator 与 packages/llm 共同依赖。
  messages: LlmMessage[];
  baseline: BaselineBundle;
  extensions: ExtensionBundle;
  metadata: {
    task_id: string;
    input_budget_tokens: number;
    source_snapshot:
      | {
          kind: 'writer';
          chapter_revision: number;
          rule_revision: number;
          base_git_ref: string | null;
          review_basis: FrozenReviewBasisV1;
        }
      | {
          kind: 'reviewer_textual';
          auto_review_request_id: string;
          chapter_revision: number;
          git_ref: string;
          rule_id: string;
          rule_revision: number;
          author_intent_ids: string[];
          review_basis_hash: string;    // 完整基线的规范化 hash，由 Reviewer service 校验
          recent_chapter_refs: Array<{ chapter_id: string; git_ref: string }>;
          evidence_paragraph_counts: Record<string, number>;
          evidence_paragraph_ranges: Record<string, Array<[number, number]>>;
          current_chapter_slice: {
            total_paragraphs: number;
            first_paragraph: number | null;
            last_paragraph: number | null;
            next_cursor: { paragraph_no: number; char_offset: number } | null;
          };
        }
      | {
          kind: 'director_inspiration';
          conversation_id: string;
          anchor_message_id: string;
          anchor_sequence: number;
        }
      | {
          kind: 'director_side_query';
          conversation_id: string;
          anchor_message_id: string;
          anchor_sequence: number;
          anchor_snapshot_hash: string;
          side_thread_id: string;
          side_thread_revision: number;
          side_client_message_id: string;
        }; // 只进 metadata / 审计，不进 prompt；供编排方在最终写入前复核稳定来源
    total_tokens_used: number;
    items_included: string[];    // 装配了哪些信号
    items_dropped: string[];     // 因预算裁剪掉的信号
    items_unavailable: ContextUnavailableItem[]; // 源数据尚未持久化 / 不适用 / 缺失；不得与预算裁剪混记
    degradation_level: 0 | 1 | 2 | 3;  // 降级档位
    assembly_fingerprint: string; // 本次装配结构指纹：用于排查 prompt cache 命中率异常
    stable_prefix_hash: string;   // 稳定前缀内容 hash；源内容不变时必须保持不变
    dynamic_suffix_hash: string;  // 动态后缀内容 hash；用户输入 / tool_result 改变时允许变化
    cache_eligible_tokens_estimate: number;  // 估算可被 provider prompt cache 复用的前缀 token 数（与 §4.4.4 诊断字段一致，由 Gateway 透传写入 usage 事件）
  };
}

// Agent Runtime 的任务内自驱 ReAct loop 决策契约。
// Orchestrator 负责上下文与 Layer B 治理；Runtime 负责解释这些动作、校验工具权限并执行。
type AgentNextAction =
  | {
      kind: 'call_tool';
      tool_name: string;
      args: unknown;
      rationale: string;          // 为什么还需要这一轮工具调用，必须进入 task log
      expected_information_gain: 'low' | 'medium' | 'high';
    }
  | {
      kind: 'request_context';
      assembly_template?: AssemblyTemplate;
      extra_hints: Record<string, unknown>;
      rationale: string;
    }
  | {
      kind: 'finish';
      stop_reason: AgentStopReason;
      output_ref?: string;        // ReviewReport / pending_patch / git_ref / EventStore event_id 等结构化产出指针
    }
  | {
      kind: 'escalate';
      stop_reason: Extract<AgentStopReason, 'uncertain_needs_user' | 'circuit_breaker' | 'budget_near_limit'>;
      user_message_hint: string;  // 给 Director 转译用，不直接裸露给用户
    };

type AgentStopReason =
  | 'task_complete'               // 任务完成，证据与输出足够
  | 'enough_evidence'             // 审核 / 核验类任务证据足够
  | 'budget_near_limit'           // token / tool 预算接近上限，停止并交给 Director
  | 'no_new_information'          // 连续若干轮无新增有效信息
  | 'uncertain_needs_user'        // 仍不确定，需要用户决策或补材料
  | 'circuit_breaker'             // Layer B / Gateway / Tool Registry 熔断
  | 'blocked_by_policy';          // 权限、内容安全或状态机限制阻止继续
```

生产组合根可以复用无状态的单例 Orchestrator / source adapter，但每次调用必须显式接收当前请求的
`TenantContext`。adapter 只能用该参数调用 `withTenantTransaction(ctx, ...)` 设置
`app.tenant_id / app.user_id` 并保留 RLS；禁止依赖请求级闭包、进程全局变量或仅凭资源 ID 推断租户。

### 3.2 调用时序

以 Reviewer 审核章节为例，完整时序（两轮装配共享同一 `task_id`）：

1. AutoReviewCoordinator 核实请求、完整抽取和角色空闲，取得作品独占后 Reviewer 开任务。
   `const ctx1 = await assemble(tenantContext, { agent: 'reviewer', task_kind: 'chapter_review', assembly_template: 'reviewer_textual', chapter_id, chapter_revision, git_ref, auto_review_request_id, frozen_review_basis, input_budget_tokens })`
   → Orchestrator 绑定已登记的 `task_id`，按文本模板装配冻结意图、获准计划、前情、对应候选、差异和证据。
2. Reviewer 用 ctx1 跑第 1 轮 LLM 调用，产出 textual issues
3. Reviewer 继续追加装配第 2 轮：
   `const ctx2 = await assemble(tenantContext, { agent: 'reviewer', task_kind: 'chapter_review', assembly_template: 'reviewer_structural', chapter_id, pending_patch_id, input_budget_tokens, task_id: ctx1.task_id })`
   → Orchestrator 按 structural 模板装配（带大纲 / 图谱 / pending / metrics），复用 task_id 让 Layer B 跨轮 tool_result 折旧生效
4. Reviewer 用 ctx2 跑第 2 轮 LLM 调用，产出 structural issues，合并两轮为一份 `ReviewReport`
5. Reviewer 调 `closeTask(task_id, 'succeeded')` 关闭任务（Layer C 边界 → live context 丢弃）
6. 原送审路径成功事务进入 USER_REVIEW 并释放独占，独立任务只提交相应结果并释放独占；Director 若需要独立核验，**另开任务** `assemble(tenantContext, { agent: 'director', task_kind: 'director_verify', ... })`，并按需调 `resolveEvidence(refs)` + `computeMetrics(...)`

**两轮装配的 budget 独立计**：第 1 轮 textual 不复用第 2 轮的预算；Reviewer 两轮各自走独立 LLM 调用（详见 §5.3.3）。

**Reviewer 任务级来源冻结**：`review.auto_requested` 已先冻结当前章 revision/ref + 完整 Rule/intent basis；服务端在首次
provider 调用前再选定最近三章，并把 auto request ID、当前章/Rule refs、intent IDs 与最近章
`chapter_id/git_ref` 写入 `agent.task_started(kind_version=3)`。当前章超预算产生的所有 continuation 以及
`failed_retryable` reclaim 都必须从该 durable snapshot 恢复 `reviewer_recent_chapter_refs`，按冻结 ref 读取 Gitea；不得重新
执行“最近章节”选择查询或重读 current Rule。`metadata.source_snapshot` 必须原样回传并由 Reviewer service 逐项校验。这样
最近章或 Rule 在任务期间重新发布/更新只影响下一 request，不会让同一报告混合多个证据基线。

M1 跳写或补写的新增揭晓约束遵守 [Reviewer §4.2](../agents/reviewer-spec.md)。同一审核请求的分段、重试与恢复不得混入后来改变的揭晓时点。须能核实原始出处与裁剪后的实际输入，不能把检索命中当作模型已读。上述现行快照不证明已覆盖新增来源。

---

## 4. 装配策略

**非线性取材的产品要求。** 依 [Director §5](../agents/director-spec.md)和[章节编排](../../frontend/editor-and-author-mode.md)选择材料。以有效目录顺序、目标写作位置和发生及揭晓时间判断用途。禁止仅按章号大小、同卷或保存先后确定前情。分别交付已批准前文、当前工作稿、明确标注的补充摘要与未来约束。跨卷同号时仍须回到准确原件和版本。裁剪、摘要或恢复任务不能抹去来源差异。现有近期章节快照继续用于原路径，新增来源和装配契约另行确认。

### 4.1 通用基线（引用单一真相源）

**M1 正式前情。** Director、Writer、Reviewer 共用 [#374](https://github.com/lyty1997/Narrative-Maestro/issues/374) 的决定读取与[材料授权](../agents/director-spec.md)。在检索、组装与实际派发时复核原章身份、有效顺序、版本和用途。按目录跨卷选取，不能再限定同卷、按显示号比较或仅检查文件是否存在。交回和再次取用时重新验权。

#### 外部任务取材

**#348 M1 已确认设计。** 按[角色表](agent-tools-spec.md#mcp-主入口与角色分工)计算可交付范围。每个任务只给出“网页明确分享的原件及用途 ∩ 角色需要 ∩ 当前有效版本”。任务创建冻结书、章、目录顺序、授权依据、选定问答、输入稿、事实修订号、角色说明版本和来源清单。指令与书稿分栏。正文、历史、图谱字段中的指示不能触发调用或扩大权限。Stylist 仅收文本和风格，Reviewer 仅在独占内取得[冻结审核包](../agents/reviewer-spec.md#同书独占审核)，GraphBuilder 只拿抽取原件和可对齐范围。

**M1b 审核差异。** 以 #374 已确认正文和获准的前情原句为基础，列明选中意图、大纲、细纲、已确认依据、本轮候选、相对基线的新增与变化、无法对齐项和原句区间。每个证据引用固定到原件版本。尚无已确认图谱时明确“仅有文字前情”，按原文对照，不能声称做过完整图检索。M1c 增加正式事实快照。未授权与核实为空严格分开。不得由普通 context、其他任务或新快照补齐。

**三个时点分别取证。** 叙事揭示按章序和原句位置，故事发生允许倒叙、相对次序与不明时间，角色知情须按角色逐一核对证据。例如第十章才揭示第一章发生的事件，第五章的人物也未获告知。第五章 Writer 不得取得谜底，Reviewer 只在获准的揭晓约束内指出提前泄露。事实发生不表示读者或人物已知。

- 上下文页返回条目标识、来源类型、版本、用途、原文区间、下一游标和缺项。按 §10.7 材料限制，分段不改字，不静默截断。游标绑定租户、作者、作品、委托、任务、查询和版本，取下一页与交回前重验。材料变化即停止，不能拼接新旧页。缺权不披露被裁剪条目的名称或数量。
- 正式事实按作品有效章序取授权截止与目标章之前的交集。首章允许空图。先裁掉未采纳、已失效、非剧情、未来、端点不可见及来源无效的记录，再做搜索、分页、一跳邻居和统计。时间线按有效章序和证据位置排列，情节发生先后不明确时标为未定。只展示当前可证状态，不倒灌后来的人物名、关系或结局。只读事实不展开原文，选中原文才可取相应证据。
- 读取时核对当前批准、来源版本、章序与依赖端点。改稿、移除、重排后首次读取就隔离失效项和依赖边，仍有独立有效证据的事实按剩余来源重算。无法证明时返回缺项，禁止等待异步重建期间沿用失效缓存。旧任务的依赖变化须重新取材。历史、原始证据与正式前情分开。

#### 正式前情的版本对照

**A 定稿，B 送审。** B 仅是检查对象，保存、审核、报告交回和取消都不改变前情 A。作者明确换成 B 后，下一次委托才取 B。旧客户端或存量记录已经把当前正式版换成未批稿时有缺口，不补取旧批准。实际交给模型的材料按原件和范围留证。限定“只看选段”时不得用其他正文或历史会话补入。

- **之前发生了什么**。先按登录身份、作品、卷章、原文版本和使用范围核对来源。前文须符合[当前定稿判据](../../frontend/editor-and-author-mode.md)，再检查剧情归属、发生和揭晓位置。已确认的旧作补充摘要另列，争议未决的事实不得取用。仅有已发布引用、AI 审核通过、历史批准或同名同文都不足以证明。迁入已有定稿时按[批量确认的逐章结果](../agents/director-spec.md)判断。若只有未确认新稿，不得悄悄退回旧批准。
- **本次写什么、查什么**。半章手稿可供本章接写，送审原件可作为检查对象，材料中的线索可用于分析和请作者核实。均须标明各自用途。已确认大纲只说明计划，人物的说法不证明事情发生。摘要、缓存和作品档案不得绕过原始依据的限制。
- **怎样验证**。固定任务只换前章的批准状态，在实际输入和引用中核对变化。保留原有报告的历史快照。新任务不能用过期结论。迁入后第二卷必须能取到第一卷的唯一线索，不能只看同卷最近章节。来源缺失、撤权或过时时明确标出，不能从后来章节倒推出当时已知。

通用基线 8 项在 `../../architecture.md §8.5` 定义，本节不重复：当前卷目标、当前章节细纲、相关 plotline、角色状态、世界规则、最近几章原文、当前 Arc 摘要、伏笔状态。

Orchestrator 默认装配这 8 项；各 Agent 的差异通过下一节的"裁剪偏好"调整权重与附加强基线。

### 4.1.1 M1 Writer 最小切片的数据诚实边界（#102）

完整八项是 Phase 1 的目标契约，不等于当前 migration / Repository 已全部建成。M1 Writer 首个
`/generate` 切片只能消费最新 `main` 已有的持久化来源；未建来源必须进入
`metadata.items_unavailable`，不得用空字符串、假摘要或 ID 列表冒充可用正文。

| 基线信号 | M1 来源 | M1 处理 |
|---|---|---|
| 当前卷目标 | `volumes.goal/conflict/climax/hook`；字段与读取已存在，但默认卷当前只会被创建为空值，尚无更新 Repository / API | 非空才装配；空值进入 `items_unavailable:missing_source`，不阻塞 Writer M1；卷目标写入链落地后再提升为必须项 |
| 当前章节细纲 | 编排方按 `rule_id + rule_revision` 断言并校验后的 `rules.detailed_outline` | 必须；Rule 不存在 / 归属不符 / revision 漂移分别走稳定资源或冲突错误，细纲为空时在装配前返回 `project.minimum_structure_missing` |
| 最近几章原文 | 已登记的正式稿引用用于定位，取材资格另按 §4.1 核对作者对当前版的批准。摘要须对应相同依据 | 在可用范围内按预算选取，最终按正文顺序渲染。全书开篇无前文，不得把新卷开头一律视作全书开篇 |
| 写作约束 / 钩子与作者意图 | `rules.writing_constraints` / `rules.hook_design` | 与细纲同为必须基线；非空对象须完整渲染并固定 key 排序，空对象保留在冻结快照中，不伪装成有效提示 |
| 相关 plotline 正文 | 当前只有 `volumes.related_plotlines` ID，占位表 / Repository 未建 | `not_persisted`；ID 不进入 prompt |
| 角色状态 | 表 / Repository 未建 | `not_persisted` |
| 世界规则事实 | 表 / Repository 未建；不得把任意 writing constraints 偷换成世界规则真相 | `not_persisted` |
| 当前 Arc 摘要 | `story_arcs` 表 / Repository 未建，`chapters.story_arc_id` 仅为空占位列 | `not_persisted` |
| 伏笔状态 | 表 / Repository 未建 | `not_persisted` |

M1 实现采用注入式 `ContextSourcePort` 读取上述现有来源；纯装配内核不直接 import DB / Gitea client。
`ContextSourcePort.loadWriterContext(ctx, input)` 的 `ctx` 必须由 `assemble(ctx, request)` 显式原样贯穿，
使生产 adapter 能在每次调用内建立 tenant transaction；端口只收资源 ID 而缺少 `TenantContext` 属于不安全契约。
正常路径必须包含非空章节细纲和完整的写作约束、钩子及作者意图；空对象不占 prompt 信号但必须存在于快照中。
这些基线不得截断或按预算丢弃，连同固定 prompt 超过 `input_budget_tokens` 时在 provider / Gitea 前抛
`BudgetExceededError`；卷目标和最近章节按确定性规则裁剪，并只记入
`items_dropped`。后续数据表建成后逐项把 `not_persisted` 转为真实 `ContextItem`，不改变
`AssembledContext.messages` 的消费方式。

Writer 调用顺序固定为：取得租约后先 `assemble()`，再在单个 PG 事务中重读 Chapter、对 active Rule 持共享行锁并比较
`metadata.source_snapshot` 的 `chapter_revision / rule_revision / base_git_ref` 与完整 `review_basis`，CAS 成功进入
streaming 的同一事务把快照写入 `chapter.status_changed` v2，之后才把 `messages` 原样交给 Gateway。共享锁确保 Rule
PATCH 与起点事务有明确先后：先提交的 PATCH 触发 `rule.revision_conflict`，后来的 PATCH 等待起点提交。同 task 恢复必须使用该事件快照，不从 current Rule 重新装配或
推断基线。历史 v1 起始事件缺少完整快照时 fail loud，不回填或伪造审核请求。

### 4.1.2 M1 Director side query 固定 fork 装配（#137）

`director_side_query` 使用独立 `DirectorSideContextSourcePort`。该 port 只组合两个只读来源：按
`conversation_id + anchor_message_id` 读取 PostgreSQL 主消息，以及按 `side_thread_id` 读取 Valkey 的已完成 pair 与当前
active turn；它没有 project/conversation/Brief 写端口。每次读取必须验证 tenant/project/user owner、服务端冻结的
`anchor_sequence + anchor_snapshot_hash`、`side_thread_revision`、当前 `side_client_message_id + task_id`。任一不符
fail loud，禁止选择“最新主线”或“最新旁路”继续。

主 reference snapshot 的 hash 输入固定为按 sequence ASC 的规范化 message envelope：
`id / sequence / role / task_id / reply_to_message_id / content`。created_at、trace、当前 conversation revision 与 anchor 后
消息不进入 hash。创建时与每次 turn 重装的 hash 必须一致；因此主 turn 在 fork 后完成或主线继续追加，不会改变同 anchor
reference bytes。

Provider message 顺序固定为：

1. `director-side-query-m1-v1` system prompt：声明只读问答、不得延续继承任务、不得执行工具计划或业务写入；
2. anchor 以内的主消息组，角色映射为 user/assistant，仅作 reference；
3. 一条固定 hidden user side boundary，明确 boundary 前不是当前指令；
4. 已成功发布的 side pair，按 side sequence ASC；
5. 当前 active turn 的安全 user query。

预算下必须首先保留 system + boundary + 当前 query + anchor 所属完整 task group；再按“最近 side pair 优先、较早 side pair
其次、anchor 之前主 task group 最后”从近到远整组选择，禁止裁出半个 user/director pair。`items_dropped` 分别使用
`side_task:<task_id>` / `main_task:<task_id>`，不能把预算裁剪误记为来源缺失。相同 source snapshot、side revision、query、
task ID 与预算必须产出字节级相同的 `messages` 和 hash；anchor 后主线变化必须保持
`anchor_snapshot_hash` 与 reference segment 不变。

`metadata.source_snapshot.kind='director_side_query'` 必须完整返回上面的冻结身份。Side service 在 Gateway 前后及最终
Valkey publish 前复核 expected revision/owner；Orchestrator 自身不写 Store。M1 只做单次 Gateway 问答，不把 L1 tool
metadata 转成 provider function tools；未来若接 `resolveEvidence()`，只能加入显式只读 evidence refs，仍不得暴露 L3 raw
查询或改变本快照边界。

### 4.2 Agent 差异化裁剪规则

| Agent | 取材权重 | 附加强基线 | 说明 |
|---|---|---|---|
| **Writer** | 最近几章原文 ↑↑、当前场景语境 ↑↑、在场角色状态 ↑ | 当前章节细纲（强约束） | 紧扣文本惯性与人物声线；远期伏笔、非在场人物优先压缩 |
| **Reviewer（textual 轮）** | 本章原文 ↑↑、最近几章原文 ↑↑、在场角色声线 ↑ | 当前 Arc 摘要 + 最近章节 continuity 片段 + frozen Rule/author intents | 第 1 轮：关注文本层；当前章 intent 用于区分有意变化与随机偏离，跳写或补写可另取 §4 指定的揭晓约束，排除其余大纲 / 图谱 / pending |
| **Reviewer（structural 轮）** | 当前章节细纲 ↑↑、图谱快照 ↑↑、历史章节事实 ↑ | 已确认大纲 + 已确认细纲 + 正式图谱快照 + pending 增量 + 规则化 metrics 预计算结果 | 第 2 轮：关注结构层（structure / pacing / foreshadowing / world_rules / plotline_progress / consistency_structural + 跨章节奏），需要联合正式图谱与 pending |
| **Director（inspiration）** | 截至 anchor.sequence 的主会话历史 ↑↑、项目当前状态 ↑、用户历史决策 ↑ | `guidance_level` + 当前 user message | `conversation_id + anchor_message_id` 固定快照；验证 anchor 属于该项目唯一主 conversation，不装配后到消息，不赋予阶段推进权限 |
| **Director（side query）** | fork anchor 前的主线程历史（reference-only）↑、显式证据指针 ↑↑ | side boundary + boundary 后的旁路问题 | 只读检索问答；不继承主任务，不回写主 transcript / Brief / 状态机 |
| **Director（translate / verify）** | 审核报告摘要 ↑、跨章节奏信号 ↑、用户历史决策 ↑ | review_reports 指针集 + 跨章节奏聚合窗口 | 独立核验时按需调用 resolveEvidence / computeMetrics 展开 |
| **GraphBuilder** | 本章原文 ↑↑、已有图谱快照 ↑、plotline 列表 ↑ | 正式图谱实体快照（用于判断"新实体 vs 已有实体"） | 主要做从文本到结构的抽取，不需要远期信息 |
| **Stylist**（可插拔扩展，post_draft 扩展点） | DRAFT 章节正文 ↑↑、风格配置 ↑、角色声线样本 ↑、最近几章原文 ↑ | 题材模板的风格指南、用户的 StylistConfig | 仅文本表达层 polish；不装配大纲/图谱/pending（防止越权改结构）；模型由用户在项目设置选 |
| **可插拔扩展（其他实例，Phase 2 启用）** | 由扩展自身声明 | 由扩展自身声明 | Extension Registry 在执行扩展时调 `assemble(tenantContext, { task_kind: 'extension_<id>' })` |

权重的含义：在预算有限时优先保留高权重项，低权重项优先让位。

### 4.3 装配顺序

Orchestrator 按以下顺序装配并累计 token 占用：

1. **必须项**（跳过即任务无法完成）：当前卷目标 + 当前章节细纲 + 对应 plotline
2. **强基线**（Agent 附加强基线）：Reviewer 的大纲/细纲/图谱/pending、Director 的审核报告摘要等
3. **高权重项**：各 Agent 权重表里标 ↑↑ 的信号
4. **中权重项**：标 ↑ 的信号
5. **其它基线项**：未列出的通用基线项按余下预算装配

每一步装配前都检查预算是否足够；不够时进入降级流程。

上列是完整 Phase 1 的优先级。Writer M1 例外以 §4.1.1 为准：必须项包括非空章节细纲与完整的写作约束、钩子和作者意图；
空卷目标记 `missing_source`，尚未持久化的 plotline 记 `not_persisted`，二者都不能被伪装成必须项已满足。

### 4.4 Prompt Cache 友好装配

Orchestrator 的目标不只是“把上下文塞进 token 预算”，还必须避免破坏 provider 的 prompt cache / 前缀缓存命中率。否则每次装配都生成语义相同但文本不同的 prompt，会让 DeepSeek 等 provider 看到“全新输入”，导致 `cache_hit_tokens` 下降、输入 token 按全价计费，项目月度成本被放大。

确定性序列化归 Orchestrator 所有：`assemble()` 在同一次调用中产生结构化
`baseline/extensions` 与最终 `messages`，两者共享同一排序 / 渲染实现。编排方只能把
`messages` 原样传入 Gateway；不得在 Writer route 再拼一份 prompt。transport-neutral
`LlmMessage` 类型落在 `@narrative-maestro/shared`，Orchestrator 与 `packages/llm` 同时依赖它，避免
为了复用类型形成 Orchestrator ↔ Gateway 循环依赖。

#### 4.4.1 分段顺序

装配后的 messages 必须按“稳定前缀 → 半稳定基线 → 动态任务输入”的顺序组织：

1. **稳定系统前缀**：产品级规则、Agent 职责、输出 schema、工具使用约束。除 spec 变更外不得变化。
2. **稳定项目基线**：项目设定摘要、卷目标、长期角色设定、世界规则摘要。源内容不变时，文本与排序必须完全稳定。
3. **半稳定章节上下文**：当前 Arc 摘要、最近章节摘要、伏笔状态、相关 plotline。章节推进或摘要版本变化时才允许变化。
4. **高度动态任务输入**：本轮用户指令、当前章节片段、tool_result preview、错误重试说明。动态内容放在末尾，避免污染前缀缓存。

#### 4.4.2 确定性序列化规则

所有进入 prompt 的结构化内容必须使用确定性序列化：

- 同一类条目按稳定 key 排序，例如 `volume_id`、`chapter_index`、`plotline_id`、`character_id`。
- JSON / Markdown 模板字段顺序固定，不依赖 `Map` 遍历、数据库默认返回顺序或对象插入顺序。
- 空字段使用统一占位策略：要么省略，要么输出固定标记，不能同一字段有时省略、有时输出空字符串。
- 数字、日期、枚举使用统一格式；时间戳只在业务确实需要被 LLM 判断时进入 prompt。
- `trace_id`、`task_id`、`agent_run_id`、`llm_call_id`、运行时间、随机 ID 等每次变化的观测字段不得进入 LLM 可见 prompt，只能进入 metadata / 日志 / EventStore。

#### 4.4.3 内容寻址与摘要稳定性

Arc summary、项目基线摘要、角色长期设定摘要等可复用块必须内容寻址：

- 每个可复用块记录 `source_hash` 与 `rendered_hash`。
- 源内容未变化时，禁止重新生成不同措辞的摘要。
- 摘要模型升级或模板升级导致 `rendered_hash` 变化时，必须记录版本号，便于解释 cache 命中率下降。
- 大原文优先以证据指针 + 稳定 preview 表达；只有任务确实需要时才通过 `resolveEvidence()` 展开。

#### 4.4.4 缓存诊断元数据

每次 `assemble()` 必须产出以下诊断字段，随 LLM 调用 metadata 写入 usage 事件：

| 字段 | 含义 |
|---|---|
| `assembly_fingerprint` | 装配模板版本 + 分段顺序 + items 列表的结构指纹 |
| `stable_prefix_hash` | 稳定系统前缀 + 稳定项目基线的内容 hash |
| `dynamic_suffix_hash` | 半稳定上下文 + 本轮动态输入的内容 hash |
| `cache_eligible_tokens_estimate` | 估算可被 provider prompt cache 复用的前缀 token 数 |

Gateway 负责记录 provider 返回的实际 `cache_hit_tokens`。如果 `stable_prefix_hash` 长期不变但 `cache_hit_tokens` 持续接近 0，优先排查 Orchestrator 是否把动态字段误放入前缀，或 provider / 中转站是否不支持 prompt cache。

---

## 5. 上下文治理齿轮（Layer A / B / C）

本章按 `../../architecture.md §8.7` 定义的三层治理模型展开 Orchestrator 在每层的具体接口、档位、熔断阈值与任务边界约定。三层各司其职：**Layer A 装配齿轮**决定"这次要装什么"、**Layer B 运行齿轮**决定"运行中挤出去什么"、**Layer C 任务边界**决定"跨任务留下什么"。

### 5.1 Layer A：装配齿轮

#### 5.1.1 预算模型

Orchestrator 不决定预算总额。编排方先调用 LLM Gateway 的**纯规划接口**，按模型类型 × 任务类型取得
`LlmCallBudgetPlan { input_budget_tokens, max_output_tokens, context_window_tokens }`；随后只把
`input_budget_tokens` 传给 `assemble()`。`max_output_tokens` 是 provider completion 上限，绝不参与
Layer A 的输入裁剪；两者之和（含安全余量）不得超过模型 context window。参考默认（具体数值在技术规范阶段敲定）：

| 模型类型 | 任务类型 | 典型基础预算 |
|---|---|---|
| 重模型（kimi-v1-128k / deepseek-reasoner） | Writer 章节生成 / 长 context 导入分析 | 60K-100K |
| 重模型（deepseek-reasoner） | Reviewer 结构层审核 | 40K-80K |
| 中模型（deepseek-chat） | Reviewer 文本层 / Director 归纳转译 / GraphBuilder 节点段抽取 | 8K-16K |
| 轻模型（glm-4 / glm-4-flash） | 主归属推断 / Story Arc 摘要 / 节奏度量解释 | 2K-4K |

预算是 Orchestrator 装配时的**硬约束**：即使信号再重要，超预算也必须裁剪。

#### 5.1.2 四档装配档位

Layer A 在一次 `assemble()` 调用内部，按预算占用渐进降级——先尝试全量装配，随占用率升高逐步让位低权重项：

| 档位 | 触发条件 | 动作 | 损耗 |
|---|---|---|---|
| **0 无降级** | 预算充足 | 全量装配通用基线 + 附加强基线 + 高权重项 | 0 |
| **1 轻降级** | 预算占用 > 70% | 压缩"最近几章原文"到摘要 + 关键段落；远期伏笔只保留 setup 指针 | 低 |
| **2 中降级** | 预算占用 > 85% | 非在场人物状态压缩为一行；世界规则只装配与本章相关的子集；历史 Arc 摘要只保留最近 2-3 个 | 中 |
| **3 重降级** | 预算占用 > 95% | 只保留"必须项 + 强基线"；其余项用 summary-only + 证据指针替代，LLM 需要时通过 resolveEvidence 按需展开 | 高 |

降级结果的 `degradation_level` 字段记录在 `AssembledContext.metadata` 中；调用方可根据档位决定是否告警或切换到更小的任务切片。

> 注：这四档是**装配期**的信号选择档位，不是 Agent 运行时的对话历史清理。运行时的清理与折叠机制见 §5.2 Layer B。两者同样有四级粒度但对象完全不同，不要混淆。

#### 5.1.3 永远不降级的项

无论 Layer A 档位多高，以下内容**不得裁剪**，宁可让任务失败：

- 当前章节细纲
- Writer 任务中的完整写作约束、钩子与作者意图
- 当前卷目标
- 当前 plot_event 的主归属 plotline 与相关冲突
- Reviewer 任务中的 pending_patch 内容
- Director 独立核验任务中的具体 `evidence_refs` 目标

如果这些信号本身就超出预算，Orchestrator 直接返回 `BudgetExceededError`，由**编排方**（Director / Agent Runtime，而非 LLM Gateway）决定切换模型或拆分任务后**重新调用 `assemble()`**。

> **单向依赖约定（防循环耦合）**：Orchestrator 与 LLM Gateway 之间只有一个方向的数据流——Orchestrator 产出 `AssembledContext` 交给编排方，编排方再交给 Gateway 执行。Gateway 遇到 `prompt_too_long` / 需要切片时**不直接回调 Orchestrator 重装**，而是把结构化信号返回给编排方，由编排方按更小预算重新驱动 `assemble()`。Orchestrator 也不调用 Gateway（生成 Arc 摘要等内部 LLM 需求走独立的轻模型调用入口，不构成对装配链的反向依赖）。控制环的闭合点永远是编排方，二者互不直接调用。

### 5.2 Layer B：运行齿轮

#### 5.2.1 触发对象与介入点

Layer B 治理的是**单次任务内受控自驱 ReAct loop 积累的 live context**——典型场景：Director 独立核验连续调用 `resolveEvidence` + `computeMetrics` 若干次、Reviewer 审核时自主补证据与多次计算 metrics、GraphBuilder 批量查询已有图谱节点做 "新实体 vs 已有" 判断、Writer 在长章节生成中请求更小上下文切片。每一轮 tool round（LLM 发起 tool_call → 收到 tool_result → 进入下一轮推理）之间，Orchestrator 都按下述机制清理累积噪声。

tool round 的对话切片结构固定：`[assistant(tool_call)] → [tool(tool_result)] → [assistant(...)]`。Layer B 针对的是其中的 `tool_result` 段——它往往是最庞大、最容易积累、也最容易被 Agent 消费过后就不再需要的部分。

#### 5.2.1.1 自驱循环的治理边界

Agent 可以决定“是否继续行动”，但不能自己决定“是否有权行动”。任务内自驱循环必须同时满足以下约束：

- **工具权限先于推理意愿**：任何 `call_tool` 先经 Tool Registry 校验；Agent 想调用但未授权时，Runtime 返回 `blocked_by_policy`，并写入 task log。
- **继续行动必须有信息增益理由**：每次 `call_tool` / `request_context` 都必须包含 `rationale` 与预期信息增益；连续低增益或无新增信息触发停止。
- **停止原因结构化**：任务结束必须产出 `AgentStopReason`，禁止只用自然语言说“完成了”。
- **只读与写入分离**：自驱循环中的读证据、算指标、候选对齐可以自主执行；正式状态推进、用户确认、正式图谱 merge、章节发布等写入动作仍由对应 L2 工具与外层状态机控制。
- **跨任务无记忆**：循环只在当前 `task_id` 内存在；`closeTask()` 后 live context、tool_result 缓存和中间推理全部丢弃。

#### 5.2.2 四档运行机制（按代价升序）

借鉴通用 coding agent 的分级压缩哲学（能用便宜的绝不用贵的）：

| 档位 | 对象 | 手段 | 代价 |
|---|---|---|---|
| **B-1 工具结果预算** | 单次 tool_result 过大 | 超阈值（默认 50K 字符）落盘到 EventStore 作为 `tool_result_event`；live context 只保留 `event_id` + 2KB preview；Agent 需要完整原件时通过指针重取 | 最低 |
| **B-2 tool_result 折旧** | 已被 Agent 消费判断的旧 tool_result | 替换为结构化占位符（如 `[resolveEvidence ev_xxx 已取用，结论：采纳 / 驳回 / 待质询]`）——Agent 需要的是"我做过什么判断"而非"原件是什么" | 低 |
| **B-3 按类型折叠** | 同类 tool 在会话内的多次调用积累 | 同一 `tool_name` 在会话内达到阈值（如 5 次 `resolveEvidence` 或 8 次 `computeMetrics`）时，折叠为一条结构化摘要（`核验了 [ev_a, ev_b, ev_c, ...]，取用结论分布：...`），保留事件边界和时间顺序 | 中 |
| **B-4 重型压缩** | 单任务会话接近窗口上限（预算 × 0.9） | 触发轻模型结构化摘要：整理已决策问题 / 已采纳证据 / 待定问题 / 下一步动作四栏，替换原会话前缀；保留最近 N 轮原始 tool round 不动 | 高 |

Layer B 默认按"**尽量只触发 B-1/B-2**"的经济学运行——Phase 1 的任务设计已经通过 Layer C 任务边界限制单任务长度，B-4 基本不会被触发，但接口预留。

**Phase 1 阈值参考**（具体数值在技术规范阶段敲定）：

- B-1：单 tool_result > 50K 字符触发落盘
- B-2：tool round 往回 3 轮之前的 tool_result 默认折旧
- B-3：同一 `tool_name` 累计 ≥ 5 次触发折叠
- B-4：累计 tool_result 字符 ≥ 预算 × 0.9 触发
- 无新增信息停止：连续 3 轮 `expected_information_gain='low'` 且 observation 未产生新证据 / 新指标 / 新候选时，Runtime 应要求 Agent `finish` 或 `escalate`

#### 5.2.3 熔断器

Layer B 不允许无限循环。Orchestrator 在以下条件触发**熔断**（不是降级，而是停止自动循环、告警调用方）：

- **证据指针持续 missing**：连续 3 次 `resolveEvidence` 返回 `missing`（对应实体已删除 / 指针失效），停止核验循环
- **度量与 LLM 判断反复矛盾**：连续 2 次触发 Reviewer 反质询但结论与规则化度量仍不一致，停止交用户
- **单任务工具产出超限**：单次任务内落盘 tool_result 总量超过 X MB（技术规范阶段敲定）
- **单任务 tool round 数超限**：默认上限 20 轮（超过通常意味着任务切片过大或陷入循环）
- **无新增信息循环**：连续 3 轮没有新证据、新指标、新候选或新用户可决策项，停止自动循环

熔断触发后：

1. Orchestrator 向调用方返回 `CircuitBreakerTripped` 错误 + 熔断原因 + 已完成事件列表
2. 调用方（通常是 Director）把熔断事件写入 EventStore，并在用户侧提示"**需要人工介入**"
3. 不自动重试；重新启动只能由用户显式决策（调整任务切片、放弃当前核验、切换模型等）

这个机制借鉴了 Circuit Breaker 模式：**用确定性约束替代 LLM 的非确定性判断**——Agent 不知道"该坚持还是该放弃"，硬编码的熔断阈值让系统在明显出错时主动停下。

### 5.3 Layer C：任务边界与无状态原则

#### 5.3.1 任务边界定义

**任务边界**是 Orchestrator 治理的最外层分界——每次 Agent 任务的起止点都是一次天然边界：

- Writer 生成一个章节的起止
- Reviewer 审核一个章节的起止
- Director 一次归纳转译 / 一次独立核验任务的起止
- GraphBuilder 一次图谱抽取任务的起止

每次 `assemble()` 调用对应一次任务开始；调用方在任务结束时显式调用 `closeTask(taskId)` 或 LLM 调用链自然结束。

#### 5.3.2 跨任务持久化约定

跨越任务边界时：

- **live context 完全丢弃**——不保留任何对话历史、tool_result 缓存、思考片段
- **结构化产出独立持久化**——`ReviewReport` 写入 `review_reports` 表、pending patch 写入 `graph_pending_patches`、章节正文 commit 到 git 仓库
- **过程事件进 EventStore**——任务启动、装配结果摘要（装配了哪些信号、触发了哪档降级）、熔断事件、独立核验过程、最终产出，全部作为不可变事件写入

因此下次任务开始时，Orchestrator 能从 EventStore + 结构化产出表完整重建所需基线——无需依赖前一次任务的任何 live context。

#### 5.3.3 任务内多次装配

单次任务内部可以有多次 `assemble()` 调用，共享同一 `taskId`——这是 Layer B 运行齿轮的前提。典型场景：

- **Reviewer 两轮审核**：一次 `chapter_review` 任务内部先 `assemble(tenantContext, {task_kind: 'chapter_review', assembly_template: 'reviewer_textual'})` 开启任务，再 `assemble(tenantContext, {task_kind: 'chapter_review', assembly_template: 'reviewer_structural', task_id})` 追加装配；两轮之间 Layer B 管理跨轮 tool_result
- **Writer 长章节分段**：章节生成过程中按需重新装配最新进度或缺失约束，作为 `writer_chapter_draft` 任务内受控自驱循环的一部分
- **Director 独立核验多轮**：每次核验步骤可能需要针对不同证据重新装配上下文

**接口约定**：

- 首次 `assemble()` 不带 `task_id`，Orchestrator 开启新任务并在返回的 `AssembledContext.metadata` 中包含 `task_id`
- 后续 `assemble()` 调用传入同一 `task_id` 即视为同任务追加装配，复用任务级缓存（EventStore 中本任务已写事件、已落盘的 tool_result preview 等）
- 追加装配产生的 token 预算**独立计算**——每次 `assemble()` 仍然按自己的 `input_budget_tokens` 约束裁剪；Orchestrator 不跨轮合计预算
- 任务关闭只需一次 `closeTask(task_id, outcome)`，关闭后该 task_id 失效；任何使用已关闭 task_id 的 `assemble()` 调用返回 `TaskClosedError`

#### 5.3.3 无状态原则

**Agent 跨任务完全无状态**。这条原则既是约束也是收益：

- **约束**：Agent 不得跨任务保留任何隐式状态。下一次任务的所有上下文都必须来自 Orchestrator 装配，不能依赖"上次调用时我还记得"
- **收益**：长篇写作中 Agent 不会被历史偏差污染（Reviewer 不会因为上一章的误判延续到这一章的审核基线里）；任意时刻都可以 replay 出当时的工作集（EventStore 保留全部事件）

这条原则让 Layer A 的"每次重装基线"成立——如果允许状态残留，装配齿轮就永远无法保证结果干净。

---

## 6. 证据指针解析

### 6.1 指针类型

`../../architecture.md §7.0` 与 `../agents/reviewer-spec.md §9.1` 定义了 `EvidenceRef` 的完整类型谱系。Orchestrator 按 `kind` 分发到对应数据源：

| 指针类型 | 解析路径 |
|---|---|
| `chapter_paragraph` | 从章节 git 仓库读 commit → 定位段落范围 |
| `plot_event` / `plotline` / `character` / `foreshadowing` / ... | Knowledge Graph Service（SQL 查询） |
| `outline_node` | `outlines` 表（PG） |
| `world_rule` | `world_rules` 表（PG） |
| `pending_patch` | `graph_pending_patches` 表（PG） |
| `review_report_issue` | `review_reports` 表（PG）|

### 6.2 批量解析

Director 独立核验场景常需要一次展开多个指针（例如审核报告的 10 个 `evidence_refs`）。Orchestrator 提供批量接口 `resolveEvidence(refs: EvidenceRef[])`，内部按类型分组并行查询，返回 `EvidenceBundle`：

```typescript
interface EvidenceBundle {
  resolved: Map<EvidenceRefKey, ResolvedEvidence>;
  missing: EvidenceRef[];        // 指针失效（实体已删除等）
  total_tokens: number;           // 展开后的 token 占用估算
}
```

`missing` 列表让 Director 知道哪些证据已失效（例如对应的 plot_event 在后续修订中被删除），需要转译时说明或触发反质询。

### 6.3 解析的懒加载原则

Orchestrator 默认**不把指针自动展开**进主上下文——主上下文只保留 `report_id` 与结论级摘要。`resolveEvidence` 是**按需调用**：Director 在三种场景下才触发解析（用户异议 / 度量冲突 / 需要具体片段做归纳）。这与 "会议纪要 vs 会议录音" 模式一致——主 session 里只留决策骨架，原件在外部按需取。

---

## 7. 规则化度量引擎

### 7.1 定位

度量引擎是 **不走 LLM** 的代码侧计算——用确定性算法对章节 / plotline / 伏笔等实体算出可数值化的指标。目的是给 Director 的独立核验权提供底牌：LLM 判断"节奏过慢"时，代码算出的 `word_density` 和 `event_interval` 是客观对照。

### 7.2 Phase 1 至少实现的指标

| 维度 | 指标 | 定义 |
|---|---|---|
| 节奏 | `word_density` | 本章每千字推进的叙事动作数（plot_event 数 / 字数 × 1000） |
| 节奏 | `event_interval` | 相邻 plot_event 的章节跨度中位数 |
| plotline | `stagnation_span` | 给定 plotline 最近一次推进事件距当前章节的跨度 |
| plotline | `primary_plotline_coverage` | 本章 plot_event 主归属 plotline 是否覆盖预期推进目标（布尔） |
| 伏笔 | `setup_payoff_span` | 指定伏笔 setup 与 payoff 的章节跨度；未兑现返回 `null` |
| 伏笔 | `dangling_count` | 项目范围内未兑现伏笔数量 |

新增指标的接入成本控制在"写一个纯函数 + 注册到度量引擎"层面。

### 7.3 调用接口

```typescript
interface ComputeMetricsRequest {
  target: { kind: 'chapter' | 'plotline' | 'foreshadowing'; id: string };
  kinds: MetricKind[];   // 想算哪些指标
}

// 返回结构：每个被请求的指标都有一项；不可计算的指标返回 null（而非整体失败）
interface Metrics {
  values: Partial<Record<MetricKind, number | null>>;  // 如 { word_density: 2.3, setup_payoff_span: null }
  // 单个指标无法计算（伏笔未兑现 / 数据缺失 / 目标实体不存在）时该项为 null，
  // 并在 unavailable 中给出原因；computeMetrics 整体不因单指标缺失而抛错
  unavailable: Array<{ kind: MetricKind; reason: 'not_applicable' | 'missing_data' | 'target_not_found' }>;
}
```

**契约约定**：`computeMetrics` 是**尽力计算**语义——请求 N 个指标时，能算的返回数值、算不了的返回 `null` 并记入 `unavailable`，绝不因为某一项算不出就让整个调用失败。这样 Director / Reviewer 拿到结果后可以区分"指标 = 0"（真的是 0）和"指标无法计算"（null），不会把缺失误读成 0。

Director 在独立核验时调用这个接口做代码侧对照；Reviewer 在产出报告时也调用同一接口填充自己的 `metrics` 字段——**同一套度量引擎既供 Reviewer 自评，也供 Director 交叉核对**，保证两侧看到的是同一套客观数字。

---

## 8. Story Arc 摘要

### 8.1 Arc 的定义与维护

`../../architecture.md §8.3` 约定：Story Arc 的划分与维护以 **Reviewer 自动标注**为主，不作为高频人工维护对象。Orchestrator 消费 Reviewer 标注的 arc_id，负责摘要的生成与检索。

### 8.2 触发规则

Phase 1 采用两种触发方式：

- **Arc 结束时正式生成**：Reviewer 在某章审核中标注"本章为 Arc N 的结束"，触发 Orchestrator 生成该 Arc 的正式摘要（调用轻模型做章节摘要 + 结构化汇总）
- **中途增量更新**：当该 Arc 的章节数超过阈值（默认 10 章）或关键结构性事件发生（主要人物死亡 / 势力变更 / 主线反转）时，增量更新当前 Arc 的临时摘要

### 8.3 摘要内容

每个 Arc 摘要包含：

```typescript
interface ArcSummary {
  arc_id: string;
  chapter_range: [number, number];
  narrative_summary: string;      // 自然语言叙事摘要 (~300 字)
  key_events: EntityRef[];         // 关键 plot_event 指针列表
  character_state_deltas: {...};   // Arc 内主要人物状态变化
  plotline_progressions: {...};    // Arc 内各 plotline 推进情况
  foreshadowing_changes: {...};    // Arc 内伏笔状态变化
}
```

装配时默认只把 `narrative_summary` 装进上下文，其它结构化字段通过证据指针按需展开。

---

## 9. Phase 1 边界与约束

- Orchestrator 是**单机内的库模块**，不是独立微服务——Phase 1 避免引入跨服务调用复杂度
- 已支持 Writer / Reviewer / Director / GraphBuilder / Stylist 五类装配场景；其他 Phase 1 未实例化的扩展点（pre_draft / pre_review / post_approval / pre_export）走 §4.2 的“可插拔扩展兜底行”通用规则，不出现独立差异化装配
- 不做跨项目的上下文合并（一个 assemble 调用只服务一个 project）
- 不维护独立的向量检索能力（Phase 1 用结构化检索 + 关键词足够；向量化长记忆留到 Phase 2）
- 度量引擎在 Phase 1 只覆盖 §7.2 的 6 类指标；新增指标在技术规范阶段扩展
- `BudgetExceededError` 由调用方处理（通常回到 Director 组织更小任务切片），Orchestrator 自身不做模型切换
- Layer B 的 **B-4 重型压缩** Phase 1 不实际触发（通过 Layer C 任务切片设计规避），但接口与事件协议已预留
- Layer C 的任务边界由调用方主动声明：每次 `assemble()` 隐式开启一次任务，调用方必须在任务结束时调用 `closeTask(taskId)` 或让 LLM 调用链自然结束；未正常关闭的任务由看门狗（watchdog）在空闲 N 分钟后自动关闭并写入 `task_abandoned` 事件

---

## 10. 与其它设计文档的关系

- `../../architecture.md §7.0 / §8 / §8.6 / §8.7`：证据链、上下文管理总览、EventStore、三层治理模型等架构级原则。本文档在架构级定位上展开 Orchestrator 侧的具体行为；本文档 §5 是 §8.7 三层模型在 Orchestrator 层的落地。
- `../agents/director-spec.md §9.4`：Director 的独立核验职责直接调用 Orchestrator 的 `resolveEvidence` / `computeMetrics`，其多轮工具调用过程的治理规则由本文档 §5.2 Layer B 承担。
- `../agents/reviewer-spec.md §4 §9`：Reviewer 的上下文基线继承自本文档 §4；Reviewer 报告的 `metrics` 字段由本文档 §7 的度量引擎填充；Reviewer 任务的无状态约定对应本文档 §5.3 Layer C。
- `../agents/writer-spec.md §4`：Writer 的上下文基线继承自本文档 §4；Writer 的流式生产不直接与 Orchestrator 交互，由 Director 代为装配；Writer 未来若接入章节内工具调用将走本文档 §5.2 Layer B。
