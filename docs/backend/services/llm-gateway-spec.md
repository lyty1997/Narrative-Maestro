<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《LLM Gateway — 服务规范文档》的设计内容、约束与维护边界。
-->

# LLM Gateway — 服务规范文档

> 后端服务层 | 真相源 | 与 `docs/architecture.md`、`docs/backend/services/context-orchestrator-spec.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/writer-spec.md`、`docs/backend/agents/graphbuilder-spec.md` 联动

---

## 1. 文档定位

LLM Gateway 是 Narrative Maestro 中**所有 LLM 调用的唯一入口**——所有 Agent 在 Context Orchestrator 装配完上下文之后，都通过 Gateway 完成 LLM 调用。本文档定义 Gateway 在 Phase 1 的完整行为规范：调用接口、流式协议、重试与主动纠错策略、熔断与兜底恢复链、模型路由、Provider 池与 BYOK 集成、Token 与成本监控、异常事件契约。

**实现层选型**：Gateway 内部使用 TypeScript 原生 `OpenAICompatibleProviderAdapter` 作为多 provider 适配层，通过 Node.js 原生 `fetch` 调用 DeepSeek / Kimi / GLM 官方 OpenAI-compatible API 及中转站。Adapter 统一封装 URL、鉴权、SSE 解析、usage 提取、错误映射、timeout 与 abort。LiteLLM TS SDK 不作为 Phase 1 依赖；LiteLLM Proxy Server 与 New API 类中转站仅作为后续可选外部 provider adapter 预留。

本文档不负责：

- 上下文装配（见 `context-orchestrator-spec.md`）
- 业务判断与 prompt 模板（见各 Agent spec）
- 知识图谱事实数据（见 `../../architecture.md §6 / §12`）
- LLM 自身的能力边界（由各模型 provider 的官方文档定义）

---

## 2. 服务定位

### 2.1 核心角色

LLM Gateway 是**业务无关的 LLM 调用执行层**——它不知道这次调用是审核、生成还是抽取，只负责：

- 接收装配好的 prompt（messages 数组）+ 路由提示（task_kind）+ 任务标识（task_id）
- 解析路由配置选定模型与 provider
- 执行 LLM 调用（同步或流式）
- 处理重试、熔断与兜底恢复
- 记录每个物理 attempt 的 Token / 成本流水，并返回类型化异常终态
- 把结果（同步响应或流式 chunk 序列）返回调用方

### 2.2 非目标

LLM Gateway **不承担**以下职责：

- 不做上下文装配（那是 Context Orchestrator）
- 不知道业务语义（不解析 prompt 内容、不理解结构化输出含义）
- 不维护 Agent 间的逻辑（不做 task_id 跨任务关联——那是 Orchestrator 与各 Agent）
- 不管 prompt 模板与 schema 设计（各 Agent spec 定义）
- 不做模型能力探测（capability map 由路由表静态配置）
- 不做提示词缓存优化（Phase 1 留待 Provider 端能力）

### 2.3 与其他服务的边界

| 协作方 | Gateway 承担 | 协作方承担 |
|---|---|---|
| **Context Orchestrator** | 提供模型 / 任务对应的纯预算规划；接收已装配 `messages` 后执行 LLM | 依据 `input_budget_tokens` 装配并返回可直接调用的 `messages` + 输入 token 估算 |
| **Writer / Reviewer / Director / GraphBuilder** | 执行 LLM 调用并返回结果（含流式） | 提供 prompt template + 业务级解析 |
| **EventStore / Writer / Agent** | 返回 `attempts / usage_event_ids / 类型化终态`，供业务层组装聚合事件 | Writer / Agent 在最终业务事务 append `llm.stream_completed` 或 `llm.error_occurred`；EventStore 持久化与查询 |
| **前端** | 通过 SSE 推送流式 chunk + Token 使用面板 | 渲染流式输出 + 用户操作 |

---

## 3. 调用接口

### 3.1 主要方法

```typescript
interface LLMGateway {
  // 纯进程内规划：不访问 provider、不消耗 token；编排方先取计划，再驱动 Orchestrator。
  planCall(input: {
    task_kind: TaskKind;
    model_override?: ModelId;
  }): LlmCallBudgetPlan;

  // 同步调用（一次性返回完整响应）
  call(request: LLMRequest): Promise<LLMResponse>;

  // Gateway 持有并完整消费 provider 流；observer 只接收实时事件。
  // Promise 在 terminal usage 已成功落账后才 resolve。
  callStream(
    request: LLMRequest,
    observer: LLMStreamObserver,
    options?: { execution_signal?: AbortSignal }
  ): Promise<LLMStreamResult>;

  // Token 使用与成本查询
  getUsage(scope: UsageScope): Promise<UsageReport>;
}

interface LLMRequest {
  task_id: string;                  // 来自 Orchestrator 的任务 ID（Layer C 任务边界）
  task_kind: TaskKind;              // 路由 hint，决定默认模型选择
  messages: Message[];              // 装配好的对话消息（system / user / assistant / tool）
  input_tokens_estimate: number;    // Orchestrator 的确定性估算；只用于 context window fail-fast
  response_format?: 'text' | 'json' | { schema: JSONSchema };  // 输出格式约束
  model_override?: ModelId;         // 用户级或调用级显式指定（覆盖路由）
  provider_override?: ProviderId;   // 用户级或调用级显式指定 provider
  max_output_tokens: number;        // provider completion 上限；DeepSeek 映射为 max_tokens
  
  metadata?: Record<string, unknown>;  // 透传字段（项目 ID、章节 ID 等，用于成本归因）
}

interface LlmCallBudgetPlan {
  model: ModelId;
  input_budget_tokens: number;      // 仅供 Orchestrator 裁剪输入 prompt
  max_output_tokens: number;        // 仅供 provider 限制 completion
  context_window_tokens: number;
}

interface LLMResponse {
  call_id: string;                  // 本次调用的唯一 ID
  model_used: ModelId;              // 实际使用的模型（可能因兜底降级而非默认）
  provider_used: ProviderId;        // 实际使用的 provider
  content: string | StructuredOutput;  // 响应内容
  usage: TokenUsage;                // 输入 / 输出 / 缓存 token 数
  cost_microunits: bigint;          // 整数微货币单位成本，不使用浮点数
  currency: 'CNY';                  // Phase 1 默认 CNY
  attempts: AttemptLog[];           // 重试历程（每次尝试的状态、错误、耗时）
  fallback_path?: FallbackStep[];   // 如经历了兜底降级，记录降级路径
}

type LLMStreamEvent =
  | { type: 'content'; text: string; content_offset: number }
  | { type: 'thinking'; text: string; redacted: boolean }
  | { type: 'progress'; stage: 'calling_provider' | 'streaming'; attempt_no: number }
  | { type: 'usage'; provider_family: LlmProviderFamily; attempt: MeteredLLMCallResult };

interface LLMStreamObserver {
  on_event(event: LLMStreamEvent): void | Promise<void>;
}

interface LLMStreamResult {
  content: string;
  final_attempt: MeteredLLMCallResult;
  attempts: AttemptLog[];
  usage_event_ids: string[];
}
```

`input_budget_tokens` 与 `max_output_tokens` 是两个物理量，禁止再用同一个 `budgetTokens` 字段承载。
`planCall()` 必须保证二者加安全余量不超过 `context_window_tokens`；调用时 Gateway 复核
`input_tokens_estimate + max_output_tokens`，超限返回 `llm.prompt_too_long`，但不重排、不截断
Orchestrator 产出的 `messages`。实现统一使用 `LlmGatewayRequest.maxOutputTokens`、
`LlmProviderRequest.maxOutputTokens`、`MeteredLlmCallInput.maxOutputTokens`；旧的双义
`budgetTokens` 已在 #102 移除，DeepSeek adapter 只把输出上限映射到 `max_tokens`。

`callStream` 刻意不返回裸 `AsyncIterable`。如果 HTTP 消费者提前结束 `for await`，生成器会执行
`return()` 并把 provider 读取链一起取消，最后一帧 usage 可能永远到不了计量层。M1 的所有权固定如下：

1. **ProviderAdapter** 只执行一个物理 attempt，消费 provider SSE，向内部 sink 推送
   `content / thinking` delta，并用 Promise 返回含 terminal usage 的 `LlmProviderResult`。
2. **`meteredLlmStream`** 独占 provider 流的消费权；收到终态结果后先提交
   `llm_usage_events + quota_monthly_buckets`，再返回 `MeteredLlmCallResult`。
3. **Gateway** 驱动 retry；observer 失败或客户端断开只让订阅者 detach，Gateway 继续消费、计量并完成业务调用。
4. **HTTP / Writer 层**把 Writer 的 Gateway event 映射为 `../api/m1-api-contract.md §4` 的 wire SSE，负责
   `sequence / request_id / trace_id / task_id / occurred_at / error / done`。Gateway 不提前宣告业务 `done`，因为后面还有 git commit 与 chapter 更新。

`director_inspiration` 是同一流式计量入口的非 SSE 消费者：Director service 必须调用 `callStream`，向其传入只在
服务端内存聚合 content 的 observer，并等待 Promise 的 terminal usage / ledger commit 后才持久化完整回复、一次性返回
HTTP JSON。它不能为了“HTTP 是 sync”改走 `call()` / `meteredLlmCall`，也不能把内部 delta 或 `stream_url` 暴露给 M1
客户端；HTTP waiter 断开只 detach，Gateway 仍由受管任务完整消费 provider stream。

标识所有权：`task_id` 来自 Agent Runtime，`trace_id` 来自请求管线；Gateway 在每个物理 attempt
外呼前生成新的 UUIDv7 `call_id` 与递增 `attempt_no`。provider 响应 request ID 只作诊断，不能替代系统 `call_id`，也不得进入 prompt。

[直接起草候选](../api/m1-api-contract.md)拟使 `director_planning` 与 `writer_proposal` 分别使用 Director 与 Writer 的路由和预算，
各有自己的任务身份与计量。父子任务在服务端协调。候选写作消费内部流并独立校验输出，通过后才登记完整结果，不能提前宣告正式生成成功。
每次物理调用照常计量，明确区分演示与真实调用。未配置真实模型时不能将预设文本声称为针对作者作品的实际生成。

### 3.2 流式协议（SSE）

ProviderAdapter 用原生 `fetch` 消费上游 SSE；Gateway 与 Agent 之间使用 transport-neutral observer，
只有 API 层负责序列化下游 SSE。Writer generate 是带 CSRF 与幂等 header 的 POST，前端用
`fetch + ReadableStream` 消费，不使用 `EventSource`。

**成功路径顺序**：

```
progress(calling_provider)
→ content / thinking ...
→ usage（本物理 attempt 的 ledger 事务已提交）
→ progress(committing_git / updating_chapter / completed，由 Writer 层追加)
→ done（由 Writer 层追加）
```

**心跳**：每 30 秒发送 `: keepalive` 注释行，防止中转站和前端代理超时关闭连接。

**客户端断开（M1）**：

- 客户端断开只终止下游订阅，不把 HTTP request abort signal 传给 provider；服务端继续拉取、计量并完成章节落盘。
- M1 不把正文 chunk 或完整正文写入 EventStore，也不按 `call_id` 重放 chunk；用户刷新后读取章节状态与最终正文。
- Gateway 只接受任务执行层持有的 `execution_signal`（进程 shutdown、任务级超时或未来显式取消）。
- chunk 持久化与按 sequence 断点续传留 Phase 2。

**错误中断**：Gateway 抛出类型化错误，Writer/API 层映射为一个 `error`，随后必须追加
`done.failed`。失败 attempt 已返回准确 usage 时，必须先完成该 attempt 的 ledger 事务并发送对应
`usage`；terminal usage 前断流时不得伪造零 token / 零成本流水，由 Writer / Agent 在最终业务事务记录
`llm.error_occurred { usage_available: false }`。

---

## 4. 重试与主动纠错策略

Gateway 的重试不是盲目"再试一次"——按错误类型走**针对性纠错路径**。每次重试前必须分析上一次失败的具体原因，调整请求内容或路由后再发。

### 4.1 错误分类与对应策略

| 错误类型 | 信号 | 处理策略 | 最大重试次数 |
|---|---|---|---|
| **网络抖动 / 超时** | 连接 reset / timeout 无响应 | 指数退避（1s / 2s / 4s）后重试同 provider | 3 |
| **限流 (429)** | HTTP 429 + `Retry-After` header | 按 `Retry-After` 等待后重试；若 header 缺失则退避 5s | 5 |
| **认证失败 (401 / 403)** | 鉴权错误 | 立即切换备用 key，不重试同 key | 切 key 后重试 1 次 |
| **服务端错误 (5xx)** | provider 故障 | 切换备用 provider（中转站轮换） | 切 provider 后重试 2 次 |
| **prompt_too_long** | 输入超模型上下文窗口 | 向**编排方**（Director / Agent Runtime）返回 `prompt_too_long` 结构化信号；由编排方按更小预算重新调用 `Orchestrator.assemble()` 后重发。Gateway **不直接回调 Orchestrator**（单向依赖约定见 `context-orchestrator-spec.md §5.1.3`） | 1（重装后再发不再重试） |
| **content_filter / safety_block** | provider 安全策略拦截 | **不重试**——直接返回错误，由 Director 按 `../../cross-cutting/content-safety.md` 转译给用户（"本段无法生成，建议调整大纲 / 细纲"）；ContentSafetyService 辅助判定具体敏感类目 | 0 |
| **schema 解析失败** | 期望 JSON 但返回非法 JSON / 字段缺失 | **主动纠错**：把校验错误附加到 prompt 重发，明确指出哪条字段不齐 | 2 |
| **空响应** | 输出为空字符串 | 重试同模型同 provider 一次；仍空则降级模型 | 1 |
| **token 超出 max_output** | provider 截断 | 提示调用方分段或换更大模型；不自动重试 | 0 |

> **M1.A.12 实施切片。** 上表是后续完整策略。M1 只允许明确未受理的 429、能证明没有实际执行的网络故障或超时共享一次安全重试。同一逻辑请求最多两次物理尝试。已收到正文或思考片段禁止拼接第二次结果。首字前断线也可能已经被执行，无法核实时保留原尝试、停止派发并对账。不能以无文字、租约已过、页面刷新、原键过期或已取消推定零费用。
>
> 确认安全后仍遵守原等待规则。429 的有效 `Retry-After` 超过 5 秒不自动重试，缺失时等待 1 秒。其他可安全重试的传输错误等待 1 秒。重试前重新检查执行权、费用授权和额度，取消优先。自动纠错、切换渠道和多级降级留到 M3。

### 4.2 主动纠错的重试 prompt 增强

针对 `schema 解析失败`，重试时在原 prompt 末尾追加：

```
[校验错误反馈]
你上一次的输出没有通过 JSON schema 校验。具体错误：
- 字段 "issues[0].evidence_refs" 缺失
- 字段 "conclusion" 不是合法枚举值（你输出了 "ok"，应为 'pass' | 'proceed_with_issues' | 'must_revise' | 'must_rollback'）

请按以下要求重新输出，不要包含任何解释文字，只输出 JSON：
[原始 schema 描述]
```

这种纠错路径明显优于"原 prompt 再发一次"——后者经常重复同一错误，前者大幅提高一次重试就成功的概率。

### 4.3 重试日志

每次尝试都进入逻辑调用返回的 `attempts`；准确 token / 成本只写对应 `llm_usage_events`，M1 不为物理
attempt 在 EventStore 复制第二份明细：

```typescript
interface AttemptLog {
  call_id: string;
  attempt_no: number;
  reason: ProviderAttemptReason;
  model: ModelId;
  provider: ProviderId;
  started_at: string;
  ended_at: string;
  outcome: 'succeeded' | 'failed' | 'partial_failed' | 'retriable_error';
  error_code: LLMGatewayErrorCode | null;
  usage_event_id: string | null;
}
```

M1 单次 `LLMRequest` 最多 2 个物理 attempt；M3 完整策略的总重试次数硬上限仍为 5 次（跨所有错误类型累计），超限进入 §5 兜底恢复链。

---

## 5. 熔断与兜底恢复链

仅靠重试不够——重试穷尽后必须有**兜底恢复**让任务能继续，不能告警就完事。Gateway 实现按代价升序的兜底链，每一层都是上一层失败时的接管路径。

### 5.1 五层兜底（按代价升序）

[![LLM Gateway 五层兜底链静态预览](../../diagrams/llm-five-layer-fallback.archify.png)](../../diagrams/llm-five-layer-fallback.archify.html)

[打开交互流程](../../diagrams/llm-five-layer-fallback.archify.html) · [查看 Typed JSON 图表源](../../diagrams/llm-five-layer-fallback.workflow.json)

### 5.2 各层细节

**层 1：同模型同 provider 重试**——§4 已展开。

**层 2：同模型切 provider**

- 官方 key 池内多渠道路由（详见 §7）：官方 → 中转 A → 中转 B → ...
- 切 provider 时保留模型选择不变；只改路由路径
- 单次调用最多切换 3 个 provider；全部失败则进层 3
- 切换原因记入 `provider_switched` 事件

**层 3：家族内降级模型**

- 降级阶梯（**仅在同一 provider 家族内降级，不跨家族**——避免不同家族的 prompt 风格差异引入额外失败）：
  - DeepSeek 家族：`deepseek-reasoner` → `deepseek-chat` → 进层 4
  - Kimi 家族：`kimi-v1-128k` → `kimi-v1-32k` → `kimi-v1-8k` → 进层 4
  - GLM 家族：`glm-4-plus` → `glm-4` → `glm-4-flash` → 进层 4
- 跨家族切换不通过本层——若需要切换家族（例如 DeepSeek 整家族失败），用户介入路径走层 5 手动改路由
- **必须在用户允许降级时才执行**——项目设置默认 `allow_model_downgrade: true`，用户可关闭
- 降级时在响应中明确标注 `fallback_path: [{ from: 'kimi-v1-128k', to: 'kimi-v1-32k', reason: '...' }]`，前端弹"本次使用降级模型"提示
- 仅适用于"质量损失可接受"的任务——`writer_chapter_draft` 默认**不允许**降级（章节生成质量影响大）；`reviewer_textual` / `director_translate` / `graphbuilder_extract` 等可降级

**层 4：任务切片**

- Gateway 向**编排方**（Director / Agent Runtime）返回 `task_slice_required` 信号："本次调用无法在单次内完成，请切片"；切片由编排方驱动 Orchestrator 重新装配，Gateway **不反向调用 Orchestrator**（单向依赖见 `context-orchestrator-spec.md §5.1.3`）
- 切片策略由调用方决定：
  - Writer：长章节按 6.6 流式 tool 调用切多段
  - Reviewer：9 维拆 9 次单维调用，最后由 Reviewer 自己合并
  - GraphBuilder：10 类按段单独调用
  - Director 独立核验：单次 verify 拆为多次 sub-verify
- 切片调用走新的 LLMRequest，每个独立走重试链
- 任一切片彻底失败则整体失败进层 5

**层 5：持久化失败 + 用户介入**

- 章节状态机：DRAFTING → BLOCKED；或独立任务直接终止
- EventStore 写 `llm_call_blocked` 事件，包含完整 `attempts` 与 `fallback_path` 历程
- 前端弹用户介入对话框，至少提供四个出口：
  - **手动换模型**：覆盖路由表把当前 task_kind 切到其他模型（仅本次或永久）
  - **跳过本次任务**：放弃当前章节生成 / 审核，回到上一稳定状态
  - **稍后重试**：保持任务 BLOCKED，等待平台 key 池恢复（用户可在通知中心查看进展）
  - **联系客服**：触发支持工单，附带 `attempts` 与 `fallback_path` 上下文

### 5.3 熔断器

熔断器与重试上限分开：

- **重试熔断**：单次 `LLMRequest` 累计重试 5 次仍失败 → 进层 2
- **provider 熔断**：单 provider 在 5 分钟内连续 3 次失败 → 该 provider 标记为 `degraded`，10 分钟内不路由到它（健康检查恢复后解除）
- **任务级熔断**：单任务（Layer C 边界内）所有兜底层穷尽 → 进层 5

熔断状态记入 EventStore，前端 Token 监控面板可展示当前 provider 健康度。

---

## 6. 模型路由

### 6.1 路由方案

Phase 1 采用**默认 + 覆盖（混合方案）**：

- 系统内置默认路由表（见 §6.2），按 `task_kind` 选模型
- 用户可在项目设置里**按 task_kind 全局覆盖**默认
- 单次调用可通过 `LLMRequest.model_override` 临时覆盖（主要用于 §5 兜底降级与用户介入路径）

### 6.2 Phase 1 默认路由表

> **M1 接线基线。** 隔离网页实测使用 `deepseek-flash`。通常开发和 CI 默认只使用模拟模型。保留旧请求的原始名称与价格版本。下表供后续多模型路由使用。

> 模型选型原则：长文本生成走 Kimi 128k（128k 上下文 + 中文文学语感）；复杂推理走 DeepSeek reasoner（R1 系列推理能力强）；中等结构化任务走 DeepSeek chat（V3，速度 + 性价比）；轻量任务走 GLM-4-flash（最便宜）。

> **路由 key 语义**（与 `context-orchestrator-spec.md §3.1` `TaskKind` / `AssemblyTemplate` 对齐）：默认按 `task_kind` 查路由；对于 `chapter_review` 任务，**按 `assembly_template` 查**（即两轮分别走 `reviewer_textual` / `reviewer_structural` 行）；对于 `graphbuilder_extract` 任务，按子段（节点段 / 关系段）查；Orchestrator 内部 LLM（主归属推断 / Story Arc 摘要 / 节奏度量解释）由 Orchestrator 在调用 Gateway 时显式传入对应 `task_kind`。详细分配规则见各 Agent spec。

| 任务类型 | 默认模型 | 分层 | 理由 |
|---|---|---|---|
| `writer_chapter_draft` | **kimi-v1-128k** | 重 | 长 context + 中文文学语感 + 风格保持 |
| `reviewer_textual` | deepseek-chat | 中 | 文本层 3 维判断，不需长结构基线，速度优先 |
| `reviewer_structural` | **deepseek-reasoner** | 重 | 结构层 6 维判断 + 跨章节奏 + pending 增量审核，需复杂推理 |
| `graphbuilder_extract`（节点段） | deepseek-chat | 中 | 多类型结构化输出，schema 严格，V3 JSON 模式稳 |
| `graphbuilder_extract`（关系段） | glm-4-flash | 轻 | 关系层规模小、模式清晰，单价低 |
| `director_inspiration` | deepseek-chat | 中 | INSPIRATION 多轮引导；与审核转译分账、分路由 |
| `director_side_query` | deepseek-chat | 中 | 隔离旁路的项目内检索问答；单独计量且不污染主线程 |
| `director_translate` | deepseek-chat | 中 | 归纳 + 用户对话风格 |
| `director_verify` | **deepseek-reasoner** | 重 | 独立核验需复杂推理 + 反质询 |
| `import_analysis` | **kimi-v1-128k** | 重 | 多文档语义解析 + 跨章关联，需长 context |
| 主归属推断（plotline） | glm-4 | 中 | 语义对照，规模小但精度要求高，GLM-4 中文语义强 |
| Story Arc 摘要生成 | glm-4-flash | 轻 | 章节摘要类，结构化提示充分 |
| 节奏度量解释 | glm-4-flash | 轻 | 解释规则化数值，不做判断 |
| `extension_stylist`（首个可插拔扩展） | deepseek-chat | 中 | 文风 polish 的默认模型；用户可在项目设置覆盖（详见 `../agents/stylist-spec.md §3.7`） |

### 6.3 路由配置 schema

```typescript
interface ModelRoutingConfig {
  // 系统默认（不可改，由 §6.2 定义）
  defaults: Record<TaskKind, ModelId>;

  // 用户全局覆盖（按 task_kind）
  user_overrides: Partial<Record<TaskKind, ModelId>>;

  // 模型降级开关
  allow_model_downgrade: boolean;        // 默认 true
  blocked_downgrade_tasks: TaskKind[];   // 默认 ['writer_chapter_draft']，不允许降级的任务
}

// 用户层不出现 BYOK 配置——所有 LLM 调用统一走平台 key 池。
// 平台运维侧通过 §7.3 的内部接口管理 key 池中的多渠道凭证（官方直连 + 多个中转站）。
```

### 6.4 路由解析流程

每次 `LLMRequest` 进入 Gateway：

1. **模型选择**：`request.model_override > user_overrides[task_kind] > defaults[task_kind]`
2. **Provider 选择**：所有调用统一走**平台 key 池**——按健康度 + 限流余量 + 价格在多渠道（官方直连 + 多个中转站）间路由（详见 §7）。用户层不指定 provider；`request.provider_override` 仅用于平台运维侧调试与五层兜底中切换 provider 的内部传参
3. 进入调用执行流程（§4 / §5）

---

## 7. 平台 Key 池

### 7.1 设计原则

所有 LLM 调用**统一走平台维护的官方 key 池**——用户层不再暴露 BYOK 配置。这个决策的目的：

- **稳定性可控**：避免用户从各种渠道获取的不稳定 key 影响产品体验
- **成本归集**：所有调用计费集中在平台账单，便于成本控制与商业化结算
- **支持收集用户行为数据**：调用流量集中后可统一做使用模式分析（不涉及内容隐私的元数据层）

BYOK 作为一种**内部能力**保留，仅供平台运维侧管理 key 池中的多渠道凭证使用，不暴露给最终用户（Phase 2 可视产品需要再考虑对高级用户开放）。

### 7.2 多渠道 Key 池

**池结构**：

- 平台运维在 key 池中配置多个渠道：DeepSeek 官方 + Moonshot 官方 + 智谱 GLM 官方 + 多个中转站
- 中转站可同时承载多家族 API（OpenAI 兼容协议大多数中转站都已支持 DeepSeek / Kimi / GLM）
- 每次调用按健康度 + 限流余量 + 价格在多渠道间路由
- 单 provider 失败时自动切换（与 §5 层 2 协作；同家族跨 provider，不同家族不互切）

**健康度管理**：

```typescript
interface ProviderHealth {
  provider_id: string;
  status: 'healthy' | 'degraded' | 'down';
  last_success_at: string;
  recent_failures: number;          // 5 分钟窗口内
  rate_limit_remaining?: number;    // 来自 provider 的 X-RateLimit headers
  avg_latency_ms?: number;          // 滑动平均
}
```

健康度信息持久化到 `provider_health` 表（Phase 2 可考虑做成内存缓存 + 持久化双写）。

### 7.3 内部 Key 配置接口（仅运维侧）

平台运维通过内部 admin 接口管理 key 池——不暴露给最终用户：

```typescript
interface InternalProviderConfig {
  provider_id: string;                  // 渠道唯一标识（如 'deepseek_official' / 'moonshot_official' / 'glm_official' / 'transit_a'）
  family: 'deepseek' | 'moonshot' | 'glm';  // 家族归属（中转站若多家族支持则注册多条记录）
  api_compatibility: 'openai_chat_completions'; // Phase 1 provider 统一走 OpenAI-compatible Chat Completions + stream
  base_url: string;                     // 渠道 API 基地址
  api_key_encrypted: string;            // 用平台主密钥加密
  enabled: boolean;
  weight: number;                       // 路由权重
  cost_multiplier: number;              // 相对于官方定价的加价系数（中转站可能更便宜或更贵）
  added_at: string;
  last_validated_at: string;
}
```

**安全约束**：

- 所有 API key 用平台主密钥加密存储，不明文落库
- 内部接口仅供运维 admin 角色访问，普通用户与项目级别都无访问权限
- 平台密钥轮换有标准流程，渠道切换不影响业务调用（用 provider_id 抽象）

### 7.4 健康检查与失败切换

- 后台定时任务（每 1 分钟）对 healthy / degraded provider 发心跳请求确认存活
- 调用时若 provider 标记为 `down` 直接跳过
- 切换链（同家族内）：`DeepSeek 官方 → 中转 A (DeepSeek) → 中转 B (DeepSeek) → ...`（Kimi / GLM 同理），按健康度降序
- 不跨家族切换 provider——跨家族切换通过 §5 层 5 用户介入路径手动改路由

---

## 8. Token 与成本监控

### 8.1 监控对象

M1 起，Gateway 对外只暴露 `meteredLlmCall(input)`（同步）与 `meteredLlmStream(input, observer)`
（流式）两条同源计量入口。所有 Agent、脚本和 API handler 禁止绕过它们直接调用 provider；两条入口
共享预检、成本计算与 ledger finalizer，保证 token 消耗最终进入同一份可重算流水。

每次成功、失败、partial 失败的 LLM 调用都写入 `llm_usage_events`：

```typescript
interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens?: number;        // DeepSeek `prompt_cache_hit_tokens`（缓存命中，按命中单价）
                                    // Kimi / GLM 当前无 prompt cache 公开接口，此字段为 0
}

interface LlmUsageEvent {
  id: string;                       // usage_event_id（UUIDv7）
  call_id: string;
  task_id: string;
  task_kind: TaskKind;
  tenant_id: string;
  user_id: string;
  project_id: string;
  chapter_id?: string;
  
  model_requested: ModelId;
  model_used: ModelId;
  provider_used: ProviderId;
  status: 'succeeded' | 'failed' | 'partial_failed';
  is_byok: boolean;                 // Phase 1 仅运维内部使用；用户走平台 key 池
  
  usage: TokenUsage;
  cost_microunits: bigint;          // 按 cross-cutting/quota-billing.md §2 的分项价和倍率折算
  currency: 'CNY';                  // 金额字段统一整数化，禁止 float
                                    // 未命中输入、输出、命中输入分别按当时模型价格计算
                                    // 失败 partial token 仍计入；家族内降级按实际执行模型计价（quota-billing.md §2）
  
  context_capacity: {                // 实时 context 容量（用于前端右上角显示）
    used: number;
    limit: number;                   // 当前模型的 context window
    utilization: number;             // used / limit
  };

  prompt_cache_diagnostics?: {        // Orchestrator 装配侧的缓存诊断；不进入 LLM prompt
    assembly_fingerprint: string;     // 装配结构指纹，定位模板或排序抖动
    stable_prefix_hash: string;       // 稳定前缀 hash；源内容不变时应保持不变
    dynamic_suffix_hash: string;      // 动态后缀 hash；随用户输入 / tool_result 变化
    cache_eligible_tokens_estimate: number; // 估算可复用前缀 token 数
  };
  
  trace_id: string;
  error_code?: string;
  period_month: string;              // YYYY-MM-01，按用户 timezone 对齐，供月度 reset 使用
  occurred_at: string;
}
```

`llm_usage_events` 是不可变流水；`quota_monthly_buckets` 只是聚合缓存，可以从流水重算。若 provider 已返回但流水写入失败，本次调用对上层视为失败，避免“用了但没记账”。

#### 8.1.1 Provider attempt 执行边界

Gateway 在任何 provider 外呼前先生成一次不可变执行计划：

```typescript
type ProviderAttemptReason = 'primary' | 'retry' | 'provider_switch' | 'model_downgrade';

interface ProviderAttemptPlan {
  callId: string;                  // Gateway 外呼前生成的 UUIDv7；一物理 attempt 一个
  providerId: ProviderId;           // 本次物理请求的 canonical provider id
  model: ModelId;                   // 本次实际执行、实际计价的 canonical model id
  attemptNo: number;                // 同一 LLMRequest 内从 1 递增
  reason: ProviderAttemptReason;
}
```

- `model_requested` 始终保留最初路由 / 用户选择；`model_used` 与 `provider_used` 来自本 attempt 的预选计划。
- concrete adapter 一次只能执行计划中的一个物理请求，且其 canonical `providerId` 必须与计划一致；adapter 内禁止重试、切 provider 或降级。Gateway 驱动这些动作，并让每个可能消耗 token 的 attempt 按实际 transport 独立经过 `meteredLlmCall` 或 `meteredLlmStream`。
- 外呼前必须校验 `attemptNo >= 1`、实际模型价格存在且有效、provider `cost_multiplier` 为有限非负数。任何校验失败都不得调用 provider。
- 同步调用走 `meteredLlmCall`，流式调用走对称的 `meteredLlmStream`；二者共享预检与 ledger finalizer，禁止复制两套成本公式或事务逻辑。
- provider 流式 `usage` 是 adapter Promise 的**唯一终态结果**，不是普通 delta；`meteredLlmStream` 提交 ledger 并取得 `usage_event_id` 后，Gateway 才能向 observer 发 `usage`。
- provider 失败但返回准确 usage 时仍独立落 usage event；terminal usage 前的传输 / 协议失败不允许估算或写零值流水，由业务层记录 `llm.error_occurred { usage_available: false }` 后，Gateway 按 §4 决定是否 retry。
- DeepSeek adapter 必须发送 `stream_options.include_usage=true`；缺 terminal usage 的“成功”响应属于协议错误。`inputTokens` 取 `prompt_cache_miss_tokens`，`cacheHitTokens` 取 `prompt_cache_hit_tokens`，并校验 `prompt_tokens = miss + hit`。
- 适配器核验同一流内的请求身份。响应模型须与执行计划一致或符合 §10 明确允许的对应关系。未知名称停止交付，保留待核证据，不套计划价格。
- 路由与适配器选择不额外调用模型。归属和时区等不变信息可以在一次逻辑请求内复用。每次物理尝试必须重新核对价格时段、授权和可用额度，持久预留后才可外发。按[费用保护](../../cross-cutting/quota-billing.md)结算或转待核。

#### 8.1.2 成本归因校验（调用前 fail-fast）

`meteredLlmCall` 与 `meteredLlmStream` 在**调用 provider 之前**共享同一成本归因校验，避免把钱花在归错账的请求上（A.04 落地）：

1. **结构性**：`chapter_id` 非空 ⟹ `project_id` 必须非空（章节成本必须能归属到某项目）。
2. **`chapter ∈ project` 强校验**：经注入的 `resolveChapterProjectId(ctx, chapterId)` 钩子解析章节**实际所属** `project_id`，与归因 `project_id` 比对——**跨项目**（章节实属 B 却归因 A）、章节不存在 / 跨租户不可见（解析返回 null）、带 `chapter_id` 却未注入解析钩子，一律抛 `AttributionError` 拒绝，**不发起 provider 调用、不写流水**。

> 分层：计量层**拥有不变量**（解析出的 project 必须等于归因 project），但把章节归属的 **DB 查询委托给注入钩子**（通常由已持 chapter repo 的 `chapter-service` 实现），两个 metered 入口自身保持 DB 无关。

#### 8.1.3 账期 period_month 按用户时区对齐

`period_month`（`YYYY-MM-01`，记账归属月）必须按**用户时区**对齐，而非 UTC——否则 UTC+8 用户在月初前 8 小时内的调用会被错配进上月桶，月度限额在每个月界失准。两个 metered 入口用注入的 `resolveUserTimezone(ctx)` 钩子取 `users.timezone`（IANA 名；DB 查询同样委托调用方，与 `resolveChapterProjectId` 对称），再用 `Intl` 把调用时刻投影到该时区取年月。时区查询在 provider 外呼前完成，查询失败直接 fail-fast；钩子未注入或时区非法（DB 脏数据）时回退默认时区 `Asia/Shanghai`（与 `users.timezone` DB 默认一致），绝不让账期计算抛错阻断计费。

### 8.2 聚合维度

- 项目级：从 `llm_usage_events` 聚合累计 token / 累计成本 / 按 task_kind 分布
- 用户级：跨项目累计，M1 先按月聚合
- 时间级：M1 先按月；按日 / 按周报表后移
- Agent 级：哪个 Agent 消耗最多
- Cache 级：按 provider / model / task_kind 聚合 `cache_hit_tokens / input_tokens`；DeepSeek 命中率异常下降时，用 `stable_prefix_hash` 与 `assembly_fingerprint` 判断是 Orchestrator 装配抖动，还是 provider / 中转站缓存能力不足

### 8.2.1 Prompt Cache 计量约束

Gateway 不负责重排 messages，也不为了提高缓存命中修改 Orchestrator 的装配结果；它只做三件事：

1. **透传诊断字段**：把 Orchestrator metadata 中的 `assembly_fingerprint`、`stable_prefix_hash`、`dynamic_suffix_hash`、`cache_eligible_tokens_estimate` 写入 `llm_usage_events.prompt_cache_diagnostics`。
2. **记录实际命中**：从 provider usage 中提取 `cache_hit_tokens`。DeepSeek 使用 `prompt_cache_hit_tokens`；Kimi / GLM 当前无公开 prompt cache 字段，按 0 记录。
3. **成本归因**：成本计算仍以 provider 实际返回 usage 为准。估算字段只用于诊断，不参与账单。

若同一 `stable_prefix_hash` 在连续调用中保持不变，但 `cache_hit_tokens / input_tokens` 明显低于预期，Gateway 只记录监控信号，不自动改写 prompt；修复入口在 `context-orchestrator-spec.md §4.4` 的确定性装配规则。

### 8.3 前端展示接口

```typescript
interface UsageReport {
  scope: 'project' | 'user' | 'session';
  scope_id: string;
  
  current_session: {
    tokens_used: number;
    cost_microunits: string;         // API JSON 中以十进制字符串传输 bigint
    currency: 'CNY';
    context_utilization: number;     // 当前 task_id 的 context 使用率
  };
  
  history: {
    by_day: Array<{ date: string; tokens: number; cost_microunits: string; currency: 'CNY' }>;
    by_task_kind: Record<TaskKind, { tokens: number; cost_microunits: string; currency: 'CNY' }>;
    by_model: Record<ModelId, { tokens: number; cost_microunits: string; currency: 'CNY' }>;
  };
}
```

**M1 前端展示**：暂不做实时成本浮窗和 WebSocket 推送；先保证流水完整、可查、可重算。`/billing` 和实时浮窗进入内测稳定化阶段。

### 8.4 预警与限额

Quota Service（`../../architecture.md §4.2`）按 §11.5 规则消费 `llm_usage_events` 与 `quota_monthly_buckets`，Gateway 在每次调用前后做配额检查：

**用户月度 token 软上限**（`quota_monthly_buckets(scope='user')`）：
- M1：超过占位上限后阻塞新 LLM 调用。
- 后续：补 80% toast、日配额和更细的用户提示。

**项目月度成本上限**（`projects.monthly_cost_limit_microunits` + `currency`，默认 ¥30）：
- 80%：前端 toast 提示
- 100%：阻塞所有 LLM 调用 + 弹用户介入对话框（增加上限 / 暂停项目）；用户可自助调整 ¥0-¥300 区间，超 ¥300 联系客服

**项目数 / 存储上限**：M1 先保留 schema 与常量，完整阻塞链后移。

**存量保留**：任何上限触发都不删除已生成内容（详见 `../../cross-cutting/quota-billing.md`）。

预警事件写 EventStore（`cost.threshold_reached`），含 scope（user_monthly_tokens / project_monthly_cost / project_count / storage）+ scope_id + threshold + current。

---

## 9. 异常路径与事件契约

### 9.1 EventStore 事件类型

| 事件类型 | 触发时机 | payload 关键字段 |
|---|---|---|
| `llm.stream_completed` | 逻辑流及后续业务落盘完成 | task_id / final_call_id / usage_event_ids[] / total_chunks / completion_status / cost_microunits / currency |
| `llm.error_occurred` | 逻辑流失败，尤其是无准确 usage 的传输 / 协议错误 | task_id / call_id? / attempt_no / usage_event_ids[] / error_kind / retry_count / usage_available |
| `cost.threshold_reached` | 成本预警 | scope / scope_id / threshold / current |

`llm_usage_events` 已是物理 attempt 的 append-only 计量 journal，M1 不在 EventStore 再复制每次 attempt 的
token / 成本明细，避免双真相源和两个独立事务的成功窗口。`llm.stream_completed` 是业务聚合事件，由
Writer / Agent 在最终状态更新事务里写入并引用全部 `usage_event_ids`；正文 chunk 与完整 prompt 不进 EventStore。

M3 五层兜底接入时再增加 `llm.provider_switched / llm.model_downgraded / llm.task_sliced /
llm.call_blocked / llm.provider_health_changed` 等过程事件；命名统一使用 `llm.*` namespace。

### 9.2 错误码标准

```typescript
type LLMGatewayErrorCode =
  | 'llm.network_error'
  | 'llm.provider_timeout'
  | 'llm.rate_limited'
  | 'llm.auth_failed'
  | 'llm.provider_error'
  | 'llm.provider_protocol_error'
  | 'llm.model_mismatch'
  | 'llm.prompt_too_long'
  | 'llm.content_filtered'
  | 'llm.schema_validation_failed'
  | 'llm.empty_response'
  | 'llm.output_truncated'
  | 'llm.provider_unsupported'
  | 'llm.budget_exceeded'
  | 'llm.cost_threshold_blocked'
  | 'llm.metering_write_failed'
  | 'llm.cancelled'
  | 'llm.gateway_circuit_tripped';
```

这是流内稳定错误码集合，与 HTTP 建连前的 `ErrorCode` 分层维护；内部异常类、provider 原始 message 和
HTTP body 不进入 wire。每个错误对应明确处理建议，调用方据此决定是否 retry 或进入 §5 兜底层。

---

## 10. Phase 1 边界与约束

- **开发顺序。** [#408](https://github.com/lyty1997/Narrative-Maestro/issues/408) 由作者主动使用的助手运行[本机 CLI](agent-tools-spec.md)并核对网页结果。该路径不进入模型网关，平台模型派发、预留和用量增量均为零。#17 单独真实试调与 #369 网页真实接入等这项联验完成。#366–#368 的本地回放、计价和保护验证各按现有前置推进。

- **M1 模型。** 模拟模型与 DeepSeek 官方接口并存。新试调用 `deepseek-flash`，按[官方更新](https://api-docs.deepseek.com/zh-cn/updates/)和[计价表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)核对实际服务版本。历史 `deepseek-v4-flash` 只接受明确允许的映射，不放开任意模型。分别留存请求名、实际响应名、调用时间与计价版本。其他供应商及完整路由后移。
- **流式结束。** 按[官方示例](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)兼容最后一个选择与用量同帧、用量单独一帧两种格式。只提交一次有证据的用量。缺失、重复或冲突数据、未知模型、请求身份变化和提前断流都不能宣告成功。`aborted` 属中断，有用量照实归属，没有回执标待核。零正文不代表零费用。
- **隔离网页。** [#366](https://github.com/lyty1997/Narrative-Maestro/issues/366) 验响应及安全重试，[#367](https://github.com/lyty1997/Narrative-Maestro/issues/367) 验价格，[#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) 验调用前保护，[#369](https://github.com/lyty1997/Narrative-Maestro/issues/369) 验本机网页配置及用量回读。实测要求独立作者与材料、仅本机可达、明确启用、有效凭据和当次预算。缺少任何条件都不发真实请求，禁止静默换模拟回复。#17 的单独试调和 #355 的真实网页另留证据。
- **ProviderAdapter 适配**：Gateway 内部用 TypeScript 原生 OpenAI-compatible ProviderAdapter + fetch 封装多 provider 差异；不依赖 LiteLLM TS SDK。LiteLLM Proxy / New API 仅作为外部 OpenAI-compatible provider adapter 预留，避免与本文档 §5 兜底链 / §6 路由表重复实现冲突
- **BYOK 不暴露给用户**：Phase 1 所有 LLM 调用走平台 key 池；BYOK 仅作为平台运维侧的内部 key 管理能力
- **官方 key 池规模**：M1 只要求 DeepSeek 官方配置入口；Moonshot / 智谱与多家族中转站随 M3 路由任务接入
- **M1 配置装配**：以下说明 DeepSeek 和模拟渠道，本机独立装配见 §10.1。provider 凭据（`DEEPSEEK_API_KEY` / base URL / 超时）与缺省模型经 `packages/llm/src/env.ts` 的 `loadLlmConfigFromEnv` 在系统边界 zod 校验（key **可选**：缺则无真实 provider，本地可注入 mock 跑通链路）；`createLlmGateway`（`packages/llm/src/gateway-factory.ts`）是 Gateway **唯一装配点**——注册 provider、钉死 M1 极简路由、注入计量依赖，缺 key 且不注入 mock 时**装配期 fail-fast**（不静默降级到假流）。同一 Gateway 内 `providerId` 必须唯一，真实 adapter 与注入 mock 等任意重复 ID 均在装配期 fail-fast，禁止后注册实例覆盖既有 provider 后仍沿用旧路由 family / 计量身份。模型**单价表**是官方定价配置数据、不进 env loader，由组合根注入（`cost.ts`「不内置假价」）；完整多渠道路由 / §6.3 `ModelRoutingConfig` 落地留 M3
- **流式断线恢复**：M1 断线后服务端继续拉取并完成业务，但不持久化 / 重放 chunk；刷新读取章节最终状态。chunk 持久化与 sequence 续传留 Phase 2
- **多实例流式路由**：Phase 1 用 sticky session 让 SSE 连接绑定到处理它的实例；消息总线模式留 Phase 2
- **成本预警。** 用户月输入、月输出、项目月费用和本次授权共同约束，保留余量提示，达到硬限不得新增外呼。日配额和跨项目月成本上限后移。
- **健康检查**：provider pool 健康窗口随 M3 完整路由接入；M1 只记录单次调用结果与可观测错误
- **重试。** M1 受 §4 的执行证据、输出、授权和次数共同约束。完整降级与任务切片留 M3。
- **缓存**：Phase 1 仅自动消费 DeepSeek `prompt_cache_hit_tokens` 折扣；不主动做 provider-specific `cache_control` 优化（Kimi / GLM 当前无公开 prompt cache 接口）。但 Orchestrator 必须按 `context-orchestrator-spec.md §4.4` 做 prompt-cache-friendly 确定性装配，Gateway 必须记录 cache 诊断字段；高级显式缓存策略留 Phase 2

---

### 10.1 自部署本地推理（已确认）

**使用方式。** 写作机管理员显式选用本机模型后，作者仍在原工作台对话、起草和审核。Windows 端无需安装模型或修改助手配置。首轮在 162 的隔离开发实例验证，沿用现有生产配额准入和内容安全检查。已部署的写作服务、164 与 168 的零计费模拟回归不自动切换。这里的本地推理独立于 #17、#369 的付费服务验收。

**配置和边界。** 由 `loadLlmConfigFromEnv` 校验，`createLlmGateway` 统一装配。未选择本地模式时，API 和既有测试保持原行为。仅设置默认模型名或放入云端密钥不能启用本地推理。

| 写作机配置 | 本轮取值 | 用途 |
|---|---|---|
| `LLM_PROVIDER` | `local` | 显式选择本地渠道，拒绝未知模式 |
| `LOCAL_LLM_BASE_URL` | `http://127.0.0.1:18081/v1` | 本机回环服务，须为固定 IPv4 回环、显式端口和该路径 |
| `LLM_DEFAULT_MODEL` | `qwen4-35b-a3b` | 必填，按原名请求、验证和记账 |
| `LOCAL_LLM_CONTEXT_TOKENS` | `131072` | 必填，按实际服务配置，可用 32K、128K、256K、512K 或 1M 等单槽窗口 |

浏览器、作品、MCP 和模型输出均不能指定地址或改写模型。拒绝域名、其他地址、用户信息、查询、片段、额外路径和重定向。直连回环，不转发平台密钥、作者登录态或设备凭据。管理员负责信任本机服务及其日志策略。不可用、超时、模型不符、协议异常或预算不足均明确失败，不切换云端或模拟回复。正式调用不依赖管理端点 `/props`。

**调用和取材。** 经现有 Director、Writer、Reviewer 的服务入口和上下文编排器，按 [llama.cpp 的 Chat Completions 接口](https://github.com/ggml-org/llama.cpp/tree/master/tools/server)支持同步与流式请求。首个实测配置关闭思考输出，推理字段不得混入正文、历史或报告。结构化任务沿用各自输出契约和服务端校验，Reviewer 可随请求提供从现有校验器导出的 JSON Schema。禁止修剪非法输出后冒充成功。新增渠道不改变审核顺序、署名、快照及作品权限。

仅为本地路由调整调用计划。保留 4,096 token 余量，窗口足够时保留原预算，128K 下 Writer 为 100,000 输入与 16,000 输出，审核为 80,000 输入与 8,000 输出。窗口不足时才将最大输出收至原任务上限与 4,096 中较小值。输入上限取原任务上限与剩余窗口中较小值。例如 32,768 的窗口为起草和审核各保留最多 24,576 输入、4,096 输出。按调整后的计划组装上下文和执行，不能先按云端窗口取材再截字符串。必需材料放不下时沿用 `llm.budget_exceeded` 等既有异常路径。不能伪造容量或把截断结尾当完整结果。

**计量和流式终态。** 写作机账本 `llm_usage_events.provider` 记录渠道 ID `local_openai`，工作台流式用量事件的 `provider` 记录渠道类别 `local`。只对显式配置的本机模型按外部 API 支出零元结算，实际 token 仍按尝试计入原账本。流式请求设置 [include_usage](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)。校验同一响应标识、精确模型名、单一结束原因、唯一用量和结束标记。支持用量随最后一个选择返回或独立空选择帧。输入总量已含缓存，不能重复计入。缺失、冲突、断流和取消沿用已有失败及计量规则，未知消耗不得补零，已输出后不得自动重发。日志不留正文、原始响应或思考内容。

**验收。** 先验证配置、窗口边界、请求与响应、取消及故障反例，再用 162 的独立虚构作者和作品验证工作台到模型的实际调用。分别核对 Director 对话、Writer 候选、Reviewer 证据与报告、流式回读和账本。模型输出不合格要记录为失败。停用本地模式后复跑默认模拟路径。验证错误模型、错误地址、异常终帧、超预算、断线及本地服务离线均不调用付费渠道。窗口扩容另用 128K 与 256K 实例测速度、稳定性和审核质量，百万字样书作为后续系统验收，保留 120 章快速回归。单独的 HTTP 探测、外部助手、模拟回归和 120 章质量实验不能代替应用接入验收。

### 10.2 本地候选稿的计价记录（已确认）

从编辑器点「起草一版」会产生 `director_planning` 和 `writer_proposal` 两次独立调用。后者必须先登记 `writing_attempts`。0036 仅允许模拟计价快照，直接生成章节的 `writer_chapter_draft` 不经过这张表。0056 及后续版本同时适配网关与[计价快照约束](../data/data-model.md#本地候选计价增量已确认)。

只允许组合根登记的本机适配器与精确模型使用 `local` 计价。保留已确认的零外部支出、实际用量、月份、租约、未明结果不得重发和按书隔离。未登记的渠道、仿冒同名的模拟渠道、有价调用、BYOK 和旧库均拒绝本机候选外呼。验收时从网页发起，逐项核对尝试与流水，先确认原稿未改，再对比、采用并重开。拒绝和断线反例也要核实未擅自覆盖原稿。

### 10.3 网关尝试与历史价格（已确认）

#417、#423 的流式校验和按时计价按 §10 的已确认规则在本地回放。#418、#426 在[独立尝试记录](../data/data-model.md#网关调用尝试增量已确认)中保留重启后的执行证据与可复算的价格。仅接入 DeepSeek 渠道，隔离验收用本机 HTTP 替身，不打开网页付费渠道。候选稿仍按 §10.2 单独处理。

以服务端逻辑请求标识关联同一任务的一至两次物理调用。派发前冻结请求名、模型、渠道、作者月份、计价版本、时段、各项单价、倍率及币种。使用明确覆盖所选北京日期的节假日表。计价配置和日历均由部署者提供，样例不作线上默认。只有受信渠道明确返回未受理的限流响应、未收到任何内容、首个尝试已持久释放且重试条件仍成立，才允许再发一次。裸断线、超时、取消、未知响应与结算失败保留待核。未决调用不能因重启再发。有效终态的原始计数、流水、月累计和尝试完成一次提交。无相应存储能力的真实渠道在发出请求前终止。#368 另验完整配额和当次费用授权，#511 另经本人授权后才可发真实请求。

**本轮回放约定**

- 同一业务任务只有一次模型请求时，服务端可复用任务 ID 作为 `requestId`。一个任务需要多次独立请求时，由编排方为每次请求保留不同且稳定的 ID。恢复时只用原编号查询 `gatewayAttempts.listByRequest`，也可按物理调用 ID 查询 `read`。未明结果不能改编号转发。本文不增加面向作者的网络接口。
- 0057 记录每次派发。结算和未受理两列均空表示待核。对账按原流水和冻结的十进制费率复算，命中、未命中和输出分开，先合计再乘倍率，最后四舍五入一次。部署者在 `flashTariff` 中提供计价版本、两档单价及北京自然日逐日标记。缺日、缺价或未知模型在派发前停止。
- 本机计数替身的未受理反例采用 HTTP 429 和严格匹配的 JSON 错误对象，类型为 `rate_limit_error`，代码为 `request_not_accepted`。这是回放证据格式，尚无官方实测可证明普通 429 具备相同语义。真实渠道无明确证明时一律待核。仅使用测试密钥占位，回放不接入任何计费账号。

---

## 11. Phase 2 演进路径

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| Anthropic Claude 家族接入 | 新增 AnthropicProviderAdapter，或通过 LiteLLM Proxy 作为外部 OpenAI-compatible adapter 接入 | Gateway adapter 边界 + `LLMRequest.family` 字段已支持 |
| 其他英文家族接入（GPT / Gemini） | GPT 可直接走 OpenAICompatibleProviderAdapter；Gemini 可新增专用 adapter 或通过 LiteLLM Proxy 接入 | 同上 |
| 高级流式断线续传 | sequence-based 续传协议 | wire sequence 已保留；M1 不持久化 chunk |
| 多实例消息总线流式路由 | 替换 sticky session 为 pub/sub 消息总线 | Phase 1 流式协议与事件契约不变 |
| 智能成本优化 | prompt cache 主动管理 / 动态路由 / batch 调用 | cost monitoring 已记录详细 token 使用 |
| 用户级跨项目预警 | 用户级 cost aggregation | CostRecord 已含 user 维度 |
| 高级用户 BYOK 入口（按产品需要决定） | 把 §7.3 内部接口的能力面向高级用户开放 | 内部 BYOK 能力已实现，仅是开关与 UI 改造 |

整体演进只是扩展，不动 Phase 1 的接口契约与事件协议。

---

## 12. 与其他设计文档的关系

- `../../architecture.md §11`：模型接入、BYOK、成本策略——本文档展开 Phase 1 的具体实现规约
- `../../architecture.md §8.7 / §5`：上下文治理三层模型——Gateway 是 Layer A 装配后的执行层，与 Layer B 运行齿轮的"prompt_too_long 触发重型压缩"协作
- `context-orchestrator-spec.md §3.1 §5`：Gateway 规划输入 / 输出双预算并接收 Orchestrator 装配的 messages；不二次裁剪，超限返回编排方处理
- `../agents/writer-spec.md §3.1`：Writer 通过 Gateway 流式调用 LLM；流式 chunk 直接转发前端
- `../agents/reviewer-spec.md §3.2`：Reviewer 两轮 LLM 调用都走 Gateway；schema 校验失败走 §4.2 主动纠错路径
- `../agents/director-spec.md §9.4`：Director 独立核验任务的多轮调用都走 Gateway；熔断与 Layer B 熔断器协同
- `../agents/graphbuilder-spec.md §10.1`：GraphBuilder 抽取失败的处置链对应本文档 §5 兜底恢复链
- 本文档：专注 LLM 调用链路本身，业务无关
