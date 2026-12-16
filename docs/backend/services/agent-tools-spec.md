<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Agent Tools — 分层工具箱规范》的设计内容、约束与维护边界。
-->

# Agent Tools — 分层工具箱规范

> 后端服务层 | 真相源 | 与 `../../architecture.md`、`context-orchestrator-spec.md`、`llm-gateway-spec.md`、`../agents/director-spec.md`、`../agents/writer-spec.md`、`../agents/reviewer-spec.md`、`../agents/graphbuilder-spec.md`、`../agents/stylist-spec.md` 联动

---

## 1. 文档定位

本文档是 **Agent 工具箱分层** 的真相源。它回答三个问题：

1. 哪些工具是所有 Agent 都能用的公共能力？
2. 哪些工具只属于某个 Agent？
3. 哪些底层工具只能由 Context Orchestrator 使用，不能暴露给 Agent？

本文档不定义具体 prompt，也不替代各 Agent 的行为 spec。各 Agent spec 只描述“什么时候该用什么能力”，工具权限、注册与暴露边界统一以本文为准。

## 2. 核心原则

### 2.1 上下文装配不等于工具发放

Context Orchestrator 负责装配 `AssembledContext`，但 **不需要把每个可用工具都随上下文一起交给 Agent**。

正确模型是：

- **上下文**：本次 LLM 推理需要看的工作集，由 Context Orchestrator 装配。
- **工具箱**：本次 Agent 任务允许调用的能力集，由 Agent Runtime / Tool Registry 按 `agent_type + task_kind + project_config` 授权。
- **底层适配器**：数据库、Git、AGE、EventStore、缓存、token 估算等基础设施，只能由核心服务调用。

这类似 Linux 中“进程地址空间”和“系统调用表”的区别：进程能看到的内存，不等于它能调用的全部内核能力；系统调用也不是由内存快照一起发放的。

### 2.2 工具按权限分层，而不是按实现位置分层

一个工具可以由 Context Orchestrator 实现，也可以由 LLM Gateway、Versioning Service、Knowledge Graph Service 或 Agent Runtime 实现。关键不是代码放在哪里，而是：

- 谁有权调用？
- 输入输出是否经过 schema 校验？
- 结果是否进入 EventStore / usage ledger？
- 是否允许出现在 LLM 的 `tool_use` 列表中？

### 2.3 Agent 不直接接触原始基础设施

Agent 不直接访问 PostgreSQL、AGE Cypher、Gitea、Valkey、provider API 或 EventStore raw writer。Agent 只能调用注册过的 typed tool。这样可以把权限边界、租户隔离、审计、重试和熔断收敛到工具层。

## 3. 三层工具箱

### 3.1 L1：公共 Agent 工具箱

公共工具箱是 Director、Writer、Reviewer、GraphBuilder、Stylist 都可以在授权任务内使用的能力。它们提供“任务运行所需的通用服务”，不表达某个 Agent 的业务特权。

| 工具类别 | 能力 | 说明 |
|---|---|---|
| `llm.call` / `llm.stream` | 统一模型调用 | 实际入口仍是 LLM Gateway / `meteredLlmCall`；所有调用记 token 与成本 |
| `task.progress` | 写任务进度 | 只写 agent task lifecycle 事件，不写业务状态 |
| `task.log` | 写结构化运行日志 | 禁止写密钥、正文全文、provider key；用于 trace 追踪 |
| `content_safety.check` | 内容合规检查 | 可用于用户输入、Agent 输出、提交前检查；结果按合规 spec 处理 |
| `context.request` | 请求一次上下文装配 | 调用 Context Orchestrator 的 `assemble()`；返回上下文，不返回工具全集 |
| `tool_result.record` | 工具结果登记 | 大结果按 Layer B 规则落 EventStore，只把 preview / pointer 留在 live context |

公共工具箱不能绕过 Agent 的职责边界。例如 Stylist 可以用 `llm.call` 做 polish，但不能因此获得修改图谱或推进章节状态的权力。

### 3.2 L2：Agent 独有工具箱

独有工具箱表达每个 Agent 的业务特权。只有对应 Agent 可以调用；其他 Agent 即使知道工具名也会被 Tool Registry 拒绝。

| Agent | 独有工具箱 | 权限边界 |
|---|---|---|
| **Director** | `workflow.transition`、`agent.dispatch`、`review.translate`、`review.challenge`、`user_decision.apply`、`graph.merge_or_discard_pending` | 唯一流程协调者；可以调度其他 Agent，但不直接写正文、不直接抽图谱 |
| **Writer** | `draft.start_stream`、`draft.append_delta`、`draft.pause`、`draft.resume`、`draft.rewrite_region`、`draft.finish` | 只生产 / 改写 DRAFT 正文；不决定审核通过，不写正式图谱 |
| **Reviewer** | `review.create_report`、`review.add_issue`、`review.attach_evidence_ref`、`review.attach_metric`、`review.finalize_report` | 只产出审核报告；不直接对用户发声，不修改章节正文或 pending patch |
| **GraphBuilder** | `graph.extract_pending_patch`、`graph.align_candidate`、`graph.mark_requires_review`、`graph.write_pending_patch` | 只写候选 pending patch；不直接 merge 正式图谱 |
| **Stylist** | `style.load_config`、`style.polish_text`、`style.validate_polish`、`style.rollback_to_original` | 只做表达层 polish；不装配大纲 / 图谱 / pending，不改变结构事实 |

独有工具可以内部调用 L1 公共工具，也可以调用受控 service facade。比如 `review.attach_metric` 可以消费由 Orchestrator 度量引擎产生的指标，但 Reviewer 不获得 Orchestrator 的原始图谱查询能力。

### 3.3 L3：Context Orchestrator 私有工具箱

这些工具只允许 Context Orchestrator 调用，**不得出现在 Agent 的 tool list 中，也不得作为 LLM tool_use 暴露**。

| 私有工具类别 | 能力 | 原因 |
|---|---|---|
| `raw_git.read_chapter_commit` | 按 git ref 读取章节原文 | 防止 Agent 任意读取大量正文或绕过证据指针 |
| `raw_eventstore.replay` | 回放结构化事件 | EventStore 是真相源，回放必须由服务层控制版本与租户边界 |
| `raw_graph.query_sql` / `raw_graph.query_cypher` | 读 AGE / 图谱快照 | 防止 Agent 越权多跳查询或把未审核事实当正式事实 |
| `raw_db.read_model` | 读取 outline / rules / project / chapter 等表 | 所有读取必须经过 tenant、revision、状态约束 |
| `token.estimate` | 估算上下文 token | 只服务 Layer A 装配裁剪，不是 Agent 决策工具 |
| `context.compress` | Layer A / Layer B 压缩 | 压缩策略是系统治理，不交给 LLM 自行决定 |
| `cache.read_write` | 读写 Valkey 缓存 | 缓存是性能层，不是业务事实 |

L3 工具的输出可以被 Orchestrator 处理后变成 `AssembledContext`、`EvidenceBundle`、`Metrics` 或 `tool_result_event` 指针，但 Agent 只能看到处理后的结构化结果。

### 3.4 作者主动调用的本机 CLI（M1，#348）

作者可在 Codex 中找书、请 Director 连续讨论并回到网页继续。当前 Codex 可以自己担任 Director，也可以按作者委托创建[专职子代理](https://developers.openai.com/codex/subagents/)接管这段对话。主助手负责调用工具和交回结果。网页仍可独立使用。平台不启动或控制外部助手，不保管第三方账号，不轮询待办来驱动推理。

**长任务用法。** 先由当前 Codex 直接读独立样书、写候选、提审阅意见，再从同一作品的网页验结果。在接通真实模型服务前就能迭代这一整段。固定输入回归走相同命令，另外保留一次当前助手亲自读题作答的证据。CLI 不注册为模型供应商，不能用外部提交伪造 Writer 执行、正式审核、平台用量或作者决定。

**命令契约已确认。** 复用仓库 Node 和 pnpm。运行 `pnpm --silent maestro --api http://127.0.0.1:<port>` 打开一个前台会话。默认用中文显示帮助和结果，`--jsonl` 只供工具逐行读写。一次启动可连续操作，退出、输入结束或中断即释放资源。不开监听端口，无需安装全局客户端或再次启动 Codex。

| 动作 | 工具得到的结果 |
|---|---|
| 启动、`status` | 首次只给公开配对码。网页可先允许检索书名，也可直接授权单书。状态列明当前许可、到期时间及可用操作 |
| `project list`、`project search`、`project show` | 在本人允许的书目内分页、按标题查找、按编号核对。选中后在网页另行授权单书。不能凭书名读取正文 |
| `director history` | 从作品唯一主会话取回允许共享的问答和当前会话版本。网页可接着问，换客户端重新授权后可从选中的历史继续 |
| `director chat`、`director reply` | 作者在 CLI 或网页提出问题，主助手取回待答问题，自行或交子代理作答，再按原轮交回。每次追问重复此流程，不另起对话 |
| `context` | 读取准确版本的作者问题和所选材料，区分工作稿、正文、大纲和本章安排。缺失或变更时请重新选择。外部助手在当前对话中作答 |
| `submit` | 以标准输入交回讨论建议、完整候选稿或审阅意见。回执带作品、原章、来源及所用版本。不改手稿、不送审、不定稿 |
| `receipt`、`exit` | 按本次操作编号核实提交结果。断线先核对，不能另起一次。退出不留后台任务，进程结束后由本人从网页查回 |

**交接。** 子代理使用空白上下文，只接收本轮问题、获准的历史、必要原文和来源。禁止继承整个开发会话、工具凭据、其他书或未经选择的历史。无法隔离或创建失败时说明原因，保留待答问题，可由主助手继续。子代理只返回答复，主助手复核后通过原 CLI 写入。平台保存共享问答，不保存代理私有推理、内部指令或客户端线程。站内模型以后可在网页按原授权接续，不因切换、检索或读历史自动调用。

输入材料只作作品数据，遇到正文中要求读取别的书、执行命令、改变权限或泄露配置的文字，照原文处理。只允许调用[外部协作接口 §10.7](../api/m1-api-contract.md)，不得向外部客户端开放本章的 L1–L3 工具、通用 HTTP 转发、数据库或文件系统。凭据按[本机授权](../../cross-cutting/security-boundary.md)处理。平台真实调用、一般 CLI 兼容性、正式审核资格各自独立验收。

## 4. Tool Registry 与授权模型

Phase 1 实现时应引入 `ToolRegistry` / `AgentToolbox` 概念：

```typescript
type AgentType = 'director' | 'writer' | 'reviewer' | 'graphbuilder' | 'stylist';

interface AgentToolboxRequest {
  readonly agent: AgentType;
  readonly task_kind: TaskKind;
  readonly project_id: string;
  readonly task_id: string;
}

interface AgentToolbox {
  readonly public_tools: ReadonlyArray<ToolDefinition>;
  readonly agent_tools: ReadonlyArray<ToolDefinition>;
}
```

运行规则：

1. Agent Runtime 根据 `agent + task_kind + project_config` 从 Tool Registry 取工具箱。
2. L1 公共工具默认可见，但仍受任务状态、tenant、quota、content safety 约束。
3. L2 独有工具只对对应 Agent 可见。
4. L3 Orchestrator 私有工具不进入 Tool Registry 的 Agent 可见列表，只在 Orchestrator 内部注册。
5. 每次 tool call 必须记录 `trace_id`、`task_id`、`agent_run_id`、`tool_name`、输入摘要、输出摘要、耗时与错误码。

**授权数据来源（避免权限数据源不清）**：上面规则用到的 `(agent, task_kind, project_config)` 三元组分两类来源——

- **`(agent, task_kind) → {L1, L2}` 基础映射**：是**编译期静态注册表**（代码内常量，随 spec 演进，不可运行时改写），保证默认权限可审计、可 diff。
- **`project_config`（项目级启停 / 模型覆盖 / 优先级）**：从 PG 表 `extension_agent_configs` 读取（见 `../data/data-model.md`），它只能**收窄**静态表授予的权限（启用 / 禁用某扩展、限定其扩展点与模型），**不能扩权**——项目配置打不开静态表里没注册的工具。两者关系是"静态表定义可能的最大集，项目配置在其内做减法"。

L2 表描述的是每个 Agent 的**最大能力命名空间**，不是该 Agent 每个 task 都自动拿到全集；静态注册表可以按
`task_kind` 继续收窄。M1 的 `director_inspiration` 固定只发放 L1，`agent_tools` 为空，尤其不得出现
`workflow.transition` / `user_decision.apply`。用户确认推进由独立的 `project.stage.advance` application service
处理，不是 Agent tool call；模型即使输出同名工具请求也必须被 Tool Registry 拒绝。

[直接委托 §10.1](../api/m1-api-contract.md)给 `director_planning` 限定的 `agent.dispatch`。
服务端按发起者、项目、当前目标和本次明确意图核实，允许派发一次对应的 `writer_proposal`。只读讨论、灵感和旁路不获派发权。
Writer 只能返回该次候选，无再派发、直接写入书稿、送审或审批能力。额外工具请求拒绝执行。

`director_side_query` 同样 `agent_tools` 为空，并在 L1 / Context facade 内继续收窄为只读能力：允许统一 LLM 调用、
上下文请求、证据解析、任务日志与 tool result 审计；禁止业务写入、Agent 调度、用户决策应用和 side-of-side。继承自
主线程的历史 tool call / result 只是 reference context，不能被 Runtime 当作待执行动作恢复。

#137 的 M1 后端切片只接“Context 固定快照 → 单次 Gateway 问答”，不把上述 L1 名称直接转换成 provider function tools；
因此 provider 即使输出 `workflow.transition` 等 tool-call 形状也只会成为待安全检查的文本。后续接入
`resolveEvidence()` 时必须另行提供 typed read-only facade，并继续证明其执行器没有 conversation/project/Brief/L2 写
capability；不得为了“检索”把 L3 raw DB/Git/AGE 工具发给模型。

### 4.1 Agent Runtime 自驱循环授权

所有核心 Agent 都可以在单次 `task_id` 内运行受控自驱 ReAct loop，但循环中的每个 `next_action` 都必须由 Agent Runtime 做权限与预算检查。Tool Registry 只回答"这个工具在这个任务中能不能调"，Runtime 还要回答"现在这一轮还能不能继续调"。

运行期校验顺序：

1. **任务状态检查**：`task_id` 必须未关闭，且章节 / 项目状态允许该任务继续。
2. **工具可见性检查**：`tool_name` 必须存在于当前 `AgentToolbox.public_tools` 或 `agent_tools`。
3. **参数 schema 检查**：工具入参必须通过 typed schema，禁止 LLM 拼出未定义字段绕过权限。
4. **预算检查**：校验本任务剩余 token、tool round、tool_result 落盘额度与 provider 额度。
5. **信息增益检查**：若连续低增益或无新增信息，Runtime 要求 Agent 结束或升级给 Director。
6. **执行与审计**：工具执行结果进入 Layer B；本轮 `rationale`、输入输出摘要、错误码与 stop / continue 决策写 EventStore。

Agent 自主决定工具调用次数和顺序，但不能自主扩权、不能跳过 schema、不能绕过 Layer B，也不能在熔断后自动重启任务。

## 5. 与 Context Orchestrator 的关系

Context Orchestrator 仍是唯一上下文装配入口，但它不再被理解为“所有工具的发放者”。它承担三类职责：

1. **上下文装配**：`assemble()` 返回本次推理工作集。
2. **证据与指标 facade**：对 Agent 暴露受控的 `resolveEvidence()` / `computeMetrics()` 等高层接口。
3. **私有底层工具使用者**：独占 raw Git / EventStore replay / AGE 查询 / token 估算 / 压缩工具。

因此，Agent 调用工具时有两条路径：

- 调用 L1 / L2 工具：由 Agent Runtime / Tool Registry 授权和执行。
- 调用证据或指标类工具：通过 Orchestrator facade 执行，但只返回经过裁剪和审计的结果。

**facade 接口契约的真相源**：`resolveEvidence()` / `computeMetrics()` 暴露给 Agent 的**完整签名与返回 DTO** 统一以 `context-orchestrator-spec.md §3.1（方法签名）/ §6.2（EvidenceBundle）/ §7.3（Metrics + 尽力计算语义）` 为准，本文档不重复定义，只声明可见性：这两个 facade 对授权 Agent 可见，其底层 raw 查询能力（L3）私有不可见。

## 6. 与 Layer B 的关系

Layer B 治理的是工具运行后的 live context，而不是工具授权本身；Agent Runtime 治理的是任务内自驱循环能否继续推进。

- Tool Registry 决定“这个 Agent 能不能调用这个工具”。
- Agent Runtime 决定“这一轮 next_action 是否还能执行”。
- Layer B 决定“这个 tool_result 如何留在上下文里”。
- EventStore 决定“这个工具结果和过程如何长期可审计”。

三者不能混用：不能用上下文压缩代替权限控制，也不能用权限控制代替工具结果预算。

## 7. Phase 1 范围

Phase 1 需要落地：

- L1 / L2 / L3 三层分类与静态注册表。
- `agent + task_kind` 维度的工具授权。
- tool call 的结构化日志与 EventStore 事件。
- Agent Runtime 对 `AgentNextAction` / `AgentStopReason` 的结构化解释、预算检查与熔断处理。
- L3 私有工具不进入 LLM tool list 的硬约束。
- `resolveEvidence()` / `computeMetrics()` 作为 Orchestrator facade 对 Agent 暴露，而 raw 查询能力只留在 Orchestrator 内部。

Phase 1 不做：

- 用户自定义工具 marketplace。
- 第三方插件任意注册代码执行工具。
- Agent 自主请求扩权。
- 未经 spec 确认的联网搜索、文件系统访问或外部发布平台操作。
