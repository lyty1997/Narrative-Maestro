<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Narrative Maestro — 产品架构设计文档》的设计内容、约束与维护边界。
-->

# Narrative Maestro — 产品架构设计文档

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 关联文档：`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md`

---

## 1. 文档定位与范围

本文档是 Narrative Maestro 的**总架构设计文档**，用于定义 Phase 1 的系统级设计与核心模块边界。

本文档重点覆盖：
- 产品定位与 Phase 1 边界
- 系统总览与模块分层
- 多 Agent 协作关系
- 创作流程与状态机
- 知识图谱与叙事结构模型
- 审核体系总架构
- 上下文管理与记忆系统
- 导入 / 导出与语义重建总流程
- 前端信息架构总骨架
- 模型接入、BYOK 与成本策略
- 数据模型概览

本文档**不展开**各核心 Agent 的详细行为规范。相关细节由专项文档承接：
- `docs/backend/agents/director-spec.md`：Director 的引导策略、阶段行为与用户交互边界
- `docs/backend/agents/reviewer-spec.md`：Reviewer 的审核框架、报告结构与阻塞规则
- `docs/backend/agents/writer-spec.md`：Writer 的生成策略、流式写作与协作边界

---

## 2. 产品定位与 Phase 1 边界

Narrative Maestro 是一款面向长篇创作的 AI 辅助创作平台。用户通过与 Agent 协作，将灵感逐步推进为大纲、细纲、知识图谱与稳定产出的章节内容。

### 2.1 Phase 1 核心目标用户与产品形态

Phase 1 以**通用长篇作者**为首要服务对象，**优先以 SaaS 形态交付**——内测期面向邀请用户开放免费访问，后续再做收费 / 订阅 / 双轨定价测试（详见 `docs/phase1-scope.md` 的商业化时间轴）。

**为什么 SaaS 优先**：

- 商业化路径完整，验证 PMF 后可直接进入收费
- 集中收集用户行为数据，为 Phase 2 决策提供依据（埋点工具自托管 PostHog，数据完全在手）
- SaaS → 单机版的迁移成本低（数据库、事件溯源、上下文治理已经按 project / tenant 隔离；只需关闭 Auth 与多租户层）

补充：中文网文作者在第一阶段也可使用系统，但其连载发布运营相关需求暂不作为第一优先级能力。

### 2.2 Phase 1 创作工作流定位

Phase 1 采用**偏连载型生产流**。

系统应支持：
- 章节持续推进
- 按卷组织创作
- backlog 管理
- 逐章审核
- 连续产出

但第一阶段不承担：
- 发布排期管理
- 外部平台同步
- 平台运营节奏后台

同一 SaaS 可服务多位作者。每人一次创作一部作品，允许提前完结后开新书。作品生命周期、正式前情、暂停与补写边界由[交付范围 §2](phase1-scope.md)约束。M2 质量、容量和预算各有[独立验收](implementation-plan.md)，不能从图谱页面可用推定长篇一致。

### 2.3 Phase 1 核心目标与非目标

Phase 1 的核心目标是：
- **稳定输出完本作品**
- **提供强辅助创作能力**

第一阶段明确不优先建设：
- 多人协作
- 封面生成
- 复杂社区能力
- 重型发布运营后台

### 2.4 项目模式与扩展策略

系统长期将支持：
- **通用长篇模式**
- **中文网文特色能力**

其中，Phase 1 以通用长篇写作系统为统一底座；中文网文相关能力以**题材模板族 + 规则包 + 节奏模块**的形式接入，而不是复制一套独立状态机、知识图谱与 Agent 体系。

### 2.5 手机、外部 Agent 和可选本地服务

网页是可独立使用的创作入口。M1 把[本机 CLI](backend/services/agent-tools-spec.md)纳入交付，先由当前助手调用工具进行开发验证，再接入真实模型服务。M3 手机端的[账号级灵感集](frontend/pwa-offline.md)不要求桌面安装或在线。常驻服务单独跟踪。

| 作者动作 | 允许的行为 | 必须排除的行为 |
|---|---|---|
| 在手机上记灵感或添加待办 | 保存、同步、提醒。作者可主动使用平台 AI 或自行打开厂商官方远程入口 | 从笔记、待办、重连或文件变化推断模型调用授权 |
| [作者主动使用外部 Agent #348](https://github.com/lyty1997/Narrative-Maestro/issues/348) | 作者按书授权，助手仅检索有效分享并阅读获准材料。MCP 主入口支持宿主分配角色、共享主会话、取材和交回候选，作者在网页决定 | 产品直接启动、反向调度或控制第三方 Agent，代管个人订阅登录态，自动批准，隐性追加平台审核费用 |
| [可选本地常驻服务 #349](https://github.com/lyty1997/Narrative-Maestro/issues/349) | 监听作者选定的 Markdown，双向同步、本地缓存与索引、提醒。可配合 Obsidian、VS Code、Typora | 静默覆盖别处新稿、跨账号索引、擅自切换作品、因文件内容执行指令 |

- 网页、外部客户端和文件同步共享同一份作品及服务端授权与版本检查。断线重传、换书、换账号、撤权、旧任务迟到均要复核。M1 先验当前 Codex 主动调用项目 CLI 及网页回读。外部建议注明来源，不能替代正式审核、作者批准或真实模型计量。[配对和权限](cross-cutting/security-boundary.md)与[业务接口](backend/api/m1-api-contract.md)分别定义。会员权益另定。
- **#348 MCP 主入口（已确认设计）。** [宿主](backend/services/agent-tools-spec.md#mcp-主入口与角色分工)创建子代理。主助手经本地 stdio 调用单份原生程序，程序复用 v2 已配对设备、系统安全存储和 v3 受限业务通道。写作机按[接口](backend/api/m1-api-contract.md#外部写作工具契约)调用原领域服务，网页读取同一组任务、稿件与章节事实。协议进程不持有唯一业务状态。CLI 保留管理及兼容能力，Skill 与角色模板按需安装。M1a 独立安装，M1b 按[同书独占审核](backend/agents/reviewer-spec.md#同书独占审核)交外部整章流程，M1c 正式章节事实由 PostgreSQL 承载，AGE 多跳与可视化仍属 M2。
- **#348 按书共享，产品方向已确认。** [客户端](backend/services/agent-tools-spec.md#按书共享委托与租户隔离)按系统用户安装一次，Skill 可多选、后装或不装。一个服务实例可有多个租户，一个租户可有多个成员。M1 沿用一用户一租户和自建写作机，固定一个空间时仍从登录解析租户及用户。模型、宿主和助手名称均不作为权限主体。
- **#348 设备登录体验已确认。** 在[首次登录](backend/services/agent-tools-spec.md#用-auth-登录写作机)期间，拟按作者请求临时开放仅处理设备配对的私网入口，由本机受限组件完成登记。写作业务继续走原有受限 SSH。
- 设备登记只建立连接。网页按当前工作空间、账号、设备和作品批准材料与操作。同一作者在该租户下对每本书至多一份有效授权。[分次调用](backend/services/agent-tools-spec.md#有效委托期间无感调用)允许更换助手及重启后继续。[交接](backend/api/m1-api-contract.md#单书交接和委托绑定)只在替换授权时发生。逐条保留客户端自报来源，未声明显示“外部助手”。
- **SaaS 演进边界。** 自建与未来云服务共用租户、成员、单书授权和审计语义，连接与登录适配分开。[公网前置条件](cross-cutting/security-boundary.md#saas-开放前的隔离条件)另验。#348 不开放公网 CLI、不交付团队管理或商业计费。
- [单次创作授权](cross-cutting/security-boundary.md#作者离开后自动收回授权)按书指定截止，独立于网页会话自然过期。仅本人可延长，取消周期性验证和提醒驻留。 自然到期关闭取材与新工作，已登记的外部任务可[不限时收尾](backend/services/agent-tools-spec.md#创作授权到期时的在途任务)。主动撤权立即终止。
- **#348 M1a Windows 体验已确认，网关修订已确认。** [轻量托盘](frontend/director-and-author.md#windows-托盘与作品授权管理348-已确认)在默认浏览器打开[完整现有工作台](frontend/m1-frontend-contract.md#windows-跨机工作台验收)或指定申请。[Windows 仅回环 Web 网关](cross-cutting/security-boundary.md#windows-浏览器专用-web-入口)处理网页明文，经配对 SSH 专用通道承载同源页面、资源、API 和事件流。自部署无须域名或证书，云端独立，保留 Linux 回环与禁止通用转发。设备准入、作者登录、单书 MCP 权限分开。工作台连接随管理界面退出而关闭，MCP 独立运行。完整图谱可视化仍属 M2。
- 后台若要进一步处理手机发起的任务，可另评估按 Token 计费的正式模型 API。尚未确定付费主体、授权和上限。不得自动切换到收费路径。平台调用继续遵守[模型网关](backend/services/llm-gateway-spec.md)与[用量规则](cross-cutting/quota-billing.md)。
- 本地推理由用户自备服务，写作机经同一模型网关调用。首个目标为 llama.cpp 的 OpenAI 兼容接口，见[网关 §10.1](backend/services/llm-gateway-spec.md#101-自部署本地推理已确认)。能力缺失时明确提示，禁止静默改用云端。不承诺安装、托管、逐模型适配、硬件支持或调优。

补充：Phase 1 的模板与引导能力优先服务于通用长篇创作场景；中文网文相关能力在第一阶段主要以可扩展接口与少量兼容性结构预留为主，而不作为独立主模式完整落地。

---

## 3. 系统总览

系统自上而下分为四层：前端交互层、API 网关层、Agent 编排与核心服务层、数据层。前端只通过 REST 与 WebSocket 与后端对话；API 网关是所有入站请求的单一入口，承担鉴权、限流与会话、多租户上下文注入；Agent 编排层只包含业务角色，不直接落盘；所有持久化、模型接入、图谱访问、上下文装配、版本与事件溯源都收敛到核心服务层，由它统一与数据层交互。这样的分层让"业务角色"与"基础设施"解耦，Agent 侧换模型、换实现不影响数据一致性与版本能力。

**SaaS 形态的多租户隔离**：所有业务表带 `tenant_id UUID NOT NULL` 字段，启用 PostgreSQL Row-Level Security (RLS)；M1 每个 request 先由 Hono `auth-boundary` 调后端 `AuthService` 校验 PostgreSQL session，Phase 2 再替换为 NextAuth/Auth.js OAuth，随后统一解析 `TenantContext = { tenantId, userId }` 并在 Repository 事务边界设置 `app.tenant_id` / `app.user_id`。**双重防御**：数据库层 RLS（硬约束）+ Repository 层强制注入 tenant_id（业务层显式约束）。即使代码 bug 漏写 filter，PG 也会兜底。

数据层采用 **PostgreSQL + Apache AGE + Valkey + Git 仓库（Gitea）**的组合：PostgreSQL 承担关系、文档（JSONB）与图（AGE 扩展）三种形态的持久化，是唯一的单主数据库；Valkey 作为缓存；每个项目的章节正文则落在 Gitea 服务的独立 git 仓库里，与 PostgreSQL 通过 `git_ref`（commit SHA）对齐。该组合的许可全部商业友好（PostgreSQL License / Apache 2.0 / BSD-3 / Gitea Apache 2.0），SaaS 与自托管两条路径都打开，同时单主库显著简化了运维与跨实体事务。

```plantuml
@startuml
skinparam componentStyle rectangle
skinparam backgroundColor transparent

package "用户浏览器" as Browser {
  [Next.js 前端 (React)] as Frontend
  note right of Frontend
    对话引导 / 故事结构工作台 /
    时间线 / 知识图谱 / 章节审阅 /
    审核报告 / 版本历史
  end note
}

package "Hono 后端 (TypeScript)" as Backend {
  [API Gateway\n后端自管 Session / Rate Limit\n+ tenant_id 注入] as Gateway

  package "核心 Agent (4)" as CoreAgents {
    [Director]
    [Writer]
    [Reviewer]
    [GraphBuilder]
  }

  package "可插拔扩展 Agent (N)" as ExtAgents {
    [Stylist\n(post_draft hook)]
    note bottom of ExtAgents
      Phase 1 唯一实例：Stylist
      Phase 2 可注册更多扩展
      (DialogueStylist /
       HighlightStylist / ...)
    end note
  }

  package "核心服务层" as CoreServices {
    [Auth Service\n(Hono + PostgreSQL session)] as Auth
    [Tenant Service\n(多租户 + RLS 上下文)] as Tenant
    [Extension Registry\n(可插拔 Agent 注册)] as ExtReg
    [Project Service]
    [Context Orchestrator /\nMemory Service] as Context
    [Knowledge Graph Service\n(SQL + AGE Cypher)] as KGSvc
    [LLM Gateway\n(平台 key 池)] as LLM
    [Import / Export Service]
    [Versioning Service\n(git + EventStore)] as Versioning
    [Analytics Service\n(PostHog 自托管)] as Analytics
  }
}

database "数据层" as DataLayer {
  [PostgreSQL\n(关系 / JSONB / AGE 图\n+ RLS 多租户)]
  [Valkey\n(缓存)]
  [Gitea\n(章节正文 git 仓库)]
  [对象存储\n(项目数据包 + 备份)]
  [PostHog\n(用户行为事件)]
}

Frontend --> Gateway : REST / WebSocket / SSE
Gateway --> Auth : 鉴权
Gateway --> Tenant : 注入 tenant_id
Gateway --> CoreAgents
Gateway --> ExtAgents
CoreAgents --> CoreServices
ExtAgents --> ExtReg : 通过注册表调度
ExtAgents --> CoreServices
CoreAgents --> LLM : 统一模型调用
ExtAgents --> LLM : 用户配置的模型
CoreServices --> DataLayer
@enduml
```

### 3.1 核心原则

系统的长期价值并不来自单点模型能力，而来自以下六项**相互支撑**的结构性能力：结构化的创作流程让写作过程可被干预与恢复；多 Agent 分工下的写审分离保证质量判断不被生产逻辑污染；知识图谱驱动的一致性维护让长篇作品的设定稳定性可被系统性校验；Story Arc 驱动的上下文管理让长文写作在有限预算下仍能保持连续性；导入与语义重建让用户可以无缝迁入既有素材；多模型与可控成本策略让质量与预算可以按任务分层。

### 3.2 开源能力复用原则

Phase 1 不引入不成熟的 TypeScript LLM SDK，也不把 LiteLLM Proxy 作为默认依赖；LLM Gateway 以本系统自研的 TypeScript 原生 OpenAI-compatible ProviderAdapter 承接多模型接入、统一调用与基础路由能力。团队将研发重点放在 Agent 编排、任务策略、上下文装配、知识图谱与创作流程上。LiteLLM Proxy 可作为后续外部 OpenAI-compatible provider adapter 预留。

---

## 4. 核心模块与职责划分

### 4.1 Agent 层（4 核心 + N 可插拔扩展）

系统采用 **4 个核心 Agent + N 个可插拔扩展 Agent** 的编制：核心 Agent 是创作流程的不可缺失组成（无之则流程断），扩展 Agent 是可选增强（用户在项目设置里启用 / 配置 / 选模型）。

**内层运行范式**：核心 Agent 在外层状态机与 Director 编排之内，采用**任务内受控自驱 ReAct loop**。这里的 ReAct 指“推理 → 工具调用 → 观察结果 → 再决策”的任务内循环，不是跨任务常驻记忆，也不是无限自动执行。Agent 可以在单个 `task_id` 内自主决定是否继续查证据、计算指标、请求补充上下文或重试子步骤；但每一轮都必须受 Agent Runtime 的工具权限、token / tool 预算、最大 tool round、无新增信息停止条件、Layer B 上下文治理与熔断器约束。跨越 Layer C 任务边界后，live context 仍然完全丢弃，长期事实只通过结构化产出与 EventStore 保留。

**4 个核心 Agent**（不可禁用、固定参与每章流程）：

| Agent | 系统级职责 |
|------|-----------|
| **Director** | 唯一面向用户的协调入口，负责引导流程、理解意图、调度其他 Agent、归纳审核结果 |
| **Writer** | 负责正式章节生成与按要求重写，不直接承担审核职责 |
| **Reviewer** | 负责多维度章节审核（9 维分 textual / structural 两轮），输出结构化审核报告，并在必要时阻塞后续推进 |
| **GraphBuilder** | 负责从结构与文本中提取实体、关系与叙事结构，构建并更新知识图谱（产 pending → 审核后 merge） |

**N 个可插拔扩展 Agent**（用户可启用 / 禁用 / 切换模型，注册到具体扩展点）：

| Agent | 扩展点 | 职责 |
|---|---|---|
| **Stylist**（Phase 1 首个实例） | `post_draft` | Writer DRAFT 完成后做文风层 polish——人物声线对齐、用词调整、叙事语气一致性。详见 `docs/backend/agents/stylist-spec.md` |

**Phase 2 候选扩展**（已预留扩展点，工程量极低）：`DialogueStylist`（专精对白润色）/ `HighlightStylist`（高潮场景强化）/ `PoeticStylist`（诗化风格）/ 题材专项 Stylist 等。

**扩展点清单**（5 个扩展点的抽象基类 + 执行管线 Phase 1 全建；仅 `post_draft` 注册具体实例，其他 4 个 noop 通过）：

- `pre_draft`：Writer 启动前。Phase 1 无实例（noop 通过）
- `post_draft`：Writer DRAFT 完成后。**Phase 1 唯一注册位置（Stylist）**
- `pre_review`：Reviewer 启动前。Phase 1 无实例（noop 通过）
- `post_approval`：章节 APPROVED 后。Phase 1 无实例（noop 通过）
- `pre_export`：导出前。Phase 1 无实例（noop 通过）

**扩展 Agent 注册机制**：由 `Extension Registry` 服务统一管理，用户在项目设置里配置启用哪些扩展、每个扩展走什么模型。详细规约见 `docs/backend/agents/stylist-spec.md`（首个实例 + 框架规约）。

#### 4.1.1 Agent 协作矩阵（单一真相源）

下表是系统级的 Agent 分工约定。各 Agent 的专项 spec 不再重复"与其他 Agent 的边界"，统一回引本表；spec 只负责展开**本 Agent 特有约束**。

| 动作 \ Agent | Director | Writer | Reviewer | GraphBuilder | Stylist |
|---|---|---|---|---|---|
| 与用户直接对话 | ✅ 唯一 | ❌ | ❌ | ❌ | ❌ |
| 解释用户意图、组织任务 | ✅ | 消费任务 | ❌ | ❌ | ❌ |
| 生成章节正文 / 续写 / 改写 | ❌ | ✅ 唯一 | ❌ | ❌ | ❌ |
| 多维质量审核与阻塞决策（9 维分 textual / structural 两轮） | 消费结论 | ❌ | ✅ 唯一（内部两轮对外一份报告） | ❌ | ❌ |
| 图谱抽取与更新 | ❌ | ❌ | 消费图谱 | ✅ 唯一 | ❌ |
| 图谱 pending 增量产出 | 协调授权范围 | ❌ | 审核时消费 pending + 正式图谱 | ✅ 只出候选 | ❌ |
| 正式图谱合并（merge pending） | 组织作者确认，发起合并 | ❌ | ❌ | ❌ 由图谱服务写入 | ❌ |
| 文风层优化 | ❌ | 基础稳定 | 低权重识别 | ❌ | ✅ 专项（post_draft 扩展点；用户可启用 / 禁用 / 选模型） |
| 审核结果转译与处理路径 | ✅ 唯一 | ❌ | 提供证据指针 | ❌ | ❌ |
| 独立核验（按指针读原件 / 规则化度量 / 反质询） | ✅ 唯一 | ❌ | 响应反质询 | ❌ | ❌ |
| 宏观节奏 / 风险提醒 | ✅ 聚合转译 + 规则化独立度量 | ❌ | 产出节奏信号（章内 + 跨章） | ❌ | ❌ |
| 修改已确认大纲 / 细纲 / 图谱 | ❌ 需用户确认 | ❌ | ❌ | ❌ 只提供待核候选 | ❌ |

这张表是三份 spec 之间所有"边界条款"的唯一真相源。任何新 Agent 接入、任何职责搬迁，都应先更新这张表，再反向同步到各 spec。

**六条关键时序约束**（由本矩阵派生）：
1. **GraphBuilder 只产出候选**。生成送审时 Reviewer 联合核对正式图谱和 pending，作者批准后仅合并其明确采纳的范围。REVISING / BLOCKED 丢弃本次 pending。无同次报告的来源见 [GraphBuilder §3.1、§7.4](backend/agents/graphbuilder-spec.md)。
2. **Director 保留独立核验权**：Director 不盲信 Reviewer 结论，需要时可按证据指针读原件、运行规则化度量做代码侧对照，或触发 Reviewer 反质询。
3. **节奏职责**：Reviewer 统一产出章内 + 跨章节奏信号（带证据指针 + 规则化指标，归属 structural 轮）；Director 做跨时间窗口聚合、独立规则化度量对照、转译给用户。Director 不独立做文本层节奏判断。
4. **Reviewer 分层两轮**：Phase 1 中一次章节审核 = 一次任务（Layer C 任务边界），任务内部先 textual 轮（3 维）后 structural 轮（6 维）。两轮 context 差异化装配、共享 `task_id`、由 Layer B 运行齿轮管理跨轮 tool_result；Reviewer 合并两轮 issues 产出一份 `ReviewReport`，Director 不感知内部两轮。Phase 2 `NARM-3` 继续从"2 路"拆到"9 路并行"。
5. **Stylist 在 GraphBuilder 之前介入**：当用户启用 Stylist 扩展时，章节流程为 `Writer DRAFT → Stylist polish → GraphBuilder 抽取 → Reviewer 审核`。Stylist 仅修改文本表达层，不修改剧情结构与实体内容。`post_draft` 是 Stylist 的注册扩展点；其他 4 个扩展点（`pre_draft` / `pre_review` / `post_approval` / `pre_export`）Phase 1 执行管线已建但无实例注册，调用时直接 noop 通过。

   **#348 修订案。** 同书 Reviewer 启动和交回均核对已完成的抽取轮次与版本。其他角色全部结束才可开始，结束后 Director 才能汇总。此条件涵盖所有章节、站内调度和多个外部宿主。作者仍可手动编辑，其他作品继续执行。
6. **自驱 ReAct 只存在于任务边界内**：Director / Writer / Reviewer / GraphBuilder 可以在自己的 `task_kind` 内自主决定工具调用次数与顺序，但不得跨任务保留隐式状态，不得绕过 Tool Registry 扩权，不得用工具循环直接推进用户确认、正式图谱 merge 或章节状态流转；达到预算、无新增信息或熔断条件时必须停止并产出结构化 `stop_reason`。

专项行为规范见：
- Director：`docs/backend/agents/director-spec.md`
- Reviewer：`docs/backend/agents/reviewer-spec.md`
- Stylist：`docs/backend/agents/stylist-spec.md`（首个扩展 Agent + 可插拔框架规约）
- Writer：`docs/backend/agents/writer-spec.md`

### 4.2 服务层

| 服务 | 职责 |
|------|------|
| **Auth Service** | M1 由 Hono + PostgreSQL 自管 dev-only session、cookie/CSRF 与 tenant bootstrap；不自研公开密码注册/邮箱验证，Phase 2 接 NextAuth/Auth.js OAuth |
| **Tenant Service** | 多租户隔离的核心载体：每 request 注入 `app.tenant_id` PG session 变量，配合 PostgreSQL Row-Level Security policy 实现行级隔离；ORM Repository 层强制注入 tenant_id 作为业务层防御 |
| **Extension Registry** | 可插拔扩展 Agent 的注册中心：定义 `pre_draft` / `post_draft` / `pre_review` / `post_approval` / `pre_export` 等扩展点；用户在项目设置里注册 / 启用 / 配置扩展 Agent；Phase 1 仅 Stylist 注册到 `post_draft`。失败兜底分两层（F1 走 Gateway 五层兜底 / F2 收紧重试 1 次后降级原始输入）+ 项目级熔断器（连续 3 次失败禁用），详见 `docs/backend/agents/stylist-spec.md §2.7` |
| **Project Service** | 管理项目状态、阶段推进、项目配置与基础元数据 |
| **AutoReviewCoordinator** | 以 `review.auto_requested` + PG idempotency 可靠触发 Reviewer；post-commit 通知只降延迟，startup/周期扫描恢复漏唤醒。M1 专用，不替代 #153 通用 Managed Jobs；详见 `docs/backend/services/auto-review-spec.md` |
| **Context Orchestrator / Memory Service** | 管理长期事实、Arc 摘要、上下文装配、结构化裁剪、证据指针解析。详细行为规范见 `docs/backend/services/context-orchestrator-spec.md` |
| **Agent Tool Registry / Toolbox** | 按 `agent_type + task_kind` 授权工具箱：L1 公共 Agent 工具、L2 Agent 独有工具、L3 Context Orchestrator 私有工具。上下文装配不等于工具发放；工具权限真相源见 `docs/backend/services/agent-tools-spec.md` |
| **Knowledge Graph Service** | 封装图谱的统一查询接口：一跳 / 属性查询走 SQL，多跳关系查询走 Apache AGE 的 Cypher。业务层只看 service 方法，不直接写底层查询。同时承担 pending 增量的 merge / reject 流转 |
| **LLM Gateway** | 统一 LLM 调用入口（流式 SSE + 五层兜底恢复 + 平台 key 池路由）；内部用 TypeScript 原生 OpenAI-compatible ProviderAdapter + fetch 适配多 provider。Phase 1 接入 DeepSeek + Kimi + GLM 三家中文优化模型，Anthropic Claude 留 Phase 2；详见 `docs/backend/services/llm-gateway-spec.md` |
| **Import / Export Service** | 负责导入解析、导入分析、语义重建、项目数据包导出与作品导出 |
| **Versioning Service** | **分为两个子服务**：**Git Service**（基于 Gitea HTTP 协议）管理章节正文的 git 仓库；**EventStore Service** 管理结构化数据（大纲节点、细纲、卷结构、图谱实体、审核报告等）的不可变事件流与按需快照。两者通过 `git_ref` 对齐 |
| **Analytics Service** | 自托管 PostHog 集成层：用户行为埋点上报、漏斗分析、留存分析、A/B 测试、Feature Flags。**仅记录元数据**（事件类型、时间、用户 ID、章节字数等数字），不包含用户内容本身（章节正文、大纲文本） |
| **Quota Service** | M1 先消费 `llm_usage_events` 不可变流水并维护 `quota_monthly_buckets` 月度聚合；用户日配额、完整账单 UI、复杂告警后移。具体计费粒度、降级计价、占位数值详见 §11.5 |
| **ContentSafetyService** | 内容合规检查（非 Agent）：维护核心黑名单 YAML（启动加载内存），提供同步 `check()` 接口（Aho-Corasick 多模式匹配 < 5ms），返回命中位置 + 分级 + 类目；被 API middleware（L1 用户输入）/ git commit hook（L3 章节 commit）/ LLM Gateway（L2 辅助判定）调用。详见 §8.9 |

---

## 5. 创作流程与状态机

项目的生命周期由两层状态机共同描述：**项目级状态机**刻画一部作品从立项到完稿的主阶段推进；**章节级状态机**刻画 `WRITING` 阶段每一章从排期到定稿的微观生产循环。两者相互独立又相互嵌套——项目级状态只有在进入 `WRITING` 后才会频繁触发章节级状态流转。

### 5.1 项目级状态机

常规从零立项的项目从 `INSPIRATION` 直接起步；只有携带历史素材导入的项目，才会显式经历 `ONBOARDING` 与 `IMPORT_ANALYSIS`。`IMPORT_ANALYSIS` 是一个**必经确认关卡**——系统在此阶段向用户展示重建结果、缺失项与建议，用户确认后才能跳入后续任意阶段（不必一定从 `INSPIRATION` 重新走一遍）。

```plantuml
@startuml
hide empty description
skinparam backgroundColor transparent

[*] --> INSPIRATION : 常规新项目
[*] --> ONBOARDING : 携带历史素材
ONBOARDING --> IMPORT_ANALYSIS : 素材解析完成
IMPORT_ANALYSIS --> INSPIRATION : 用户确认后\n按建议阶段进入
IMPORT_ANALYSIS --> OUTLINE
IMPORT_ANALYSIS --> RULES
IMPORT_ANALYSIS --> KNOWLEDGE_GRAPH
IMPORT_ANALYSIS --> WRITING

INSPIRATION --> OUTLINE
OUTLINE --> RULES
RULES --> KNOWLEDGE_GRAPH
KNOWLEDGE_GRAPH --> WRITING
WRITING --> COMPLETED
COMPLETED --> [*]
@enduml
```

### 5.2 项目级状态说明

| 状态 | 含义 |
|------|------|
| `ONBOARDING` | 仅导入场景显式出现，用于识别用户方式、接收素材与准备分析 |
| `IMPORT_ANALYSIS` | 系统完成导入解析与语义重建后，向用户展示识别结果、缺失项、风险提示与建议进入阶段 |
| `INSPIRATION` | 灵感发散与核心设定定型 |
| `OUTLINE` | 大纲构建与卷级结构组织 |
| `RULES` | 细纲、章节规划、写作规则与约束 |
| `KNOWLEDGE_GRAPH` | 图谱构建、审核与确认 |
| `WRITING` | 章节生产、审核、修改与连续推进 |
| `COMPLETED` | 完成主要创作流程并进入收尾导出 |

`INSPIRATION` 的后续结构化交付物预留为经用户确认的 `InspirationBrief`：Director 只生成草案或增量建议，确认后的稳定 revision 才能成为后续阶段输入。M1 在该对象完成独立设计与迁移前，暂以“一次成功的用户消息 / Director 回复对”作为允许显式推进到 `OUTLINE` 的操作门槛；两套门槛不得长期并存。详细边界见 `docs/backend/agents/director-spec.md §6.1.3`。

### 5.3 项目级约束

- 常规新项目不经过显式 `ONBOARDING`，直接从 `INSPIRATION` 开始。
- `IMPORT_ANALYSIS` 是独立状态，用户确认前不得跳过。
- 第一阶段暂不引入 `SERIAL_PLANNING`、`RELEASE_PLANNING`、`VOLUME_REVIEW` 等额外主状态。
- **M1 普通创建路径只交付 `INSPIRATION → OUTLINE`**：进入 `OUTLINE` 后，用户可以在同一工作台维护 Outline / Rules、
  创建章节并跑 Writer / Reviewer 最短链，但这些模块入口不等于项目阶段命令，服务端 `projects.status` 在 M1 仍保持
  `OUTLINE`。完整 `OUTLINE → RULES → KNOWLEDGE_GRAPH → WRITING` 推进由后续 Phase 1 任务按各阶段门槛扩展；M1 UI、测试
  和文案不得因用户进入 Rules / Chapters 页面就伪造 `RULES / WRITING` 状态或 `project.stage_advanced` 事件。

### 5.4 章节级状态机

> 起稿、保存和讨论不会推进项目阶段。[独立送审](backend/api/m1-api-contract.md)检查准确快照，不推进当前定稿。作者选定新稿后，按[定稿与目录顺序](frontend/editor-and-author-mode.md)核对决定和前序。

本节描述章节生成、审阅与作者决定的闭环。作者可提前写后文，主线顺序限制新增定稿。展示编号与章节身份分开，跨卷重排保留历史。按 [Director 取材规则](backend/agents/director-spec.md)区分前情与未来约束。M1 预写保存在大纲或细纲中，M2 完成图谱与只读时间线后再交付[场景卡片](frontend/director-and-author.md)。

已有流程保留七个主状态 `BACKLOG / DRAFTING / REVIEWING / USER_REVIEW / APPROVED / REVISING / BLOCKED`。其中 APPROVED、REVISING 和 BLOCKED 是作者决定的分支。DRAFTING 通过 `draft_substate` 表示 `streaming / paused / done`。下图保留原生成与审阅流程。新增独立送审的进度按请求记录，当前正式版本及其有效作者决定另行判断。一个主状态不能同时代替这三种信息。

```plantuml
@startuml
hide empty description
skinparam backgroundColor transparent

[*] --> BACKLOG
BACKLOG --> DRAFTING : Director / 用户选中\ndraft_substate = streaming
DRAFTING --> DRAFTING : 用户暂停\ndraft_substate = paused
DRAFTING --> BACKLOG : 用户放弃本次生成
DRAFTING --> REVIEWING : draft_substate = done\n触发 Reviewer
REVIEWING --> USER_REVIEW : Reviewer 报告 + Director 转译完成
USER_REVIEW --> APPROVED : 用户确认通过
USER_REVIEW --> REVISING : 局部改写 / 整章重写
USER_REVIEW --> BLOCKED : 上游结构问题\n(细纲/大纲/图谱基线需修)
REVISING --> DRAFTING : 任务重组后重新生成
BLOCKED --> [*] : 章节冻结\n等待上游结构调整后重新规划
APPROVED --> [*] : 进入下一章 BACKLOG 选择
@enduml
```

`BLOCKED` 替代早期设计的 `NEEDS_OUTLINE_CHANGE`，语义更泛：任何"上游结构问题导致当前章节无法在本地修补完成"的情况都走这里（不仅限于大纲/细纲，也包括图谱基线冲突、上游卷结构需要调整等）。章节进入 `BLOCKED` 后，必须由用户回到上游阶段修好结构，系统才会把当前章节重新放回 `BACKLOG` 并重新规划。

`DRAFTING` 的 `draft_substate` 子状态对接流式写作机制：
- `streaming`：Writer 正在流式输出正文
- `paused`：用户主动暂停，或系统识别到严重风险建议暂停（详见 `writer-spec.md §6.1`）
- `done`：本次生成完成，等待 Reviewer 触发

M1 首个 `/generate` 切片只实现 `streaming → done` 成功链与失败 / 任务级取消后的
`streaming → paused` 安全收敛；`paused → streaming` 通过同一端点启动新任务，不续传旧 chunk。浏览器“停止接收”
只 detach SSE，后台继续生成。进程崩溃留下的 orphan streaming 仅能在下一次新任务成功取得已过期租约后收敛并重启；
用户主动暂停、Director 协商后续写的完整交互仍属于 Phase 1，但不塞进该 M1 最小切片。

M1 UI 在 BACKLOG 显示首次生成，在 REVISING / `DRAFTING.paused` 显示完整“重新生成”；streaming 只允许停止本地接收，
REVIEWING / USER_REVIEW / APPROVED / BLOCKED 不开放 generate。未知结果沿原幂等 key 对账，明确 failed/cancelled 后的新点击才
创建新 task。失败 partial 只作临时 preview，durable 版本不变；成功/replay 后以 include_content 重新读取正文。

原版 M1 进入 REVIEWING 不等待用户点“开始审核”：Writer generated，以及 submit_for_review=true 的 publish/revert，都在同一最终
事务追加冻结 chapter/git + Rule/author-intent snapshot 的 `review.auto_requested`。AutoReviewCoordinator 以 request event ID
派生唯一 Reviewer key，页面只显示 queued/running/retrying/failed。正常/重启/重复唤醒最终至多一份报告；failed-final 不无限
调用模型，章节保持 REVIEWING 并显示稳定失败。M1 UI 只做最长 5 分钟的 GET-only 观察与错误/request/task 披露，不伪造 trace或
当前状态机不存在的修改或重试入口。#162 维持该验收边界。#251 负责另行设计终局失败后的操作，#354 验证 M1 作者可以找回已存文字、继续手改并决定是否重试。原自动审核机制见
`backend/services/auto-review-spec.md`。 M1b 起[送审请求与执行分离](backend/services/auto-review-spec.md#送审请求与执行分离)。自动请求须等本稿抽取完成和作品空闲，不能直接启动 Reviewer。

章节状态机的并发与一致性约束（多 tab / 多设备同时操作的处理）详见 §8.8。

现行生成送审路径中，作者在 USER_REVIEW / APPROVED 下可手动编辑。审核决定针对已加载的正式版本，保留未发布工作稿。保存版本默认保留状态，
作者选择重审或 Rule 策略要求重审时进入 REVIEWING。保留状态不能证明替换的正式版已定稿。新增自主定稿、旧作确认与跨卷顺序复核均按[当前定稿判据](frontend/editor-and-author-mode.md)及[接口 §10.4](backend/api/m1-api-contract.md)执行。详见[章节页面](frontend/m1-frontend-contract.md)与[作者编辑](frontend/editor-and-author-mode.md)。

作者临时加入悬念、伏笔或结构调整时，通过编辑器“本章创作意图”侧栏修改当前 Rule 的版本化 `author_intents`。Reviewer 对冻结
intent 不以“旧 Outline 未出现”单因子判错，但仍审查硬冲突与执行质量。安排晚于报告时旧发布入口要求重审。作者可另选自主定稿，明确标明“本次未送审”。意图本身的图谱提升归后续 #185。M1b 本章正文候选与 M1c 事实采纳分别验收。

**决定由作者作出。** 旧式自动检查的成功只把 REVIEWING 推向 USER_REVIEW，后续决定核对准确报告。独立检查不切换正式版本。继续手改、停止指定审核、用检查过的稿件定稿和直接定稿分别按[审核恢复](backend/services/auto-review-spec.md)及[章节服务](backend/services/chapter-publish-spec.md)执行。审核与手写可以并行。批准当前准确版本时才允许定稿，并重查作品前序。Director 转述、自动推进、模型判断或请求重放均不具有批准权。

### 5.5 WRITING 阶段交互约束

在 `WRITING` 阶段：
- Writer 必须支持**流式输出**
- 用户可以在流式写作过程中**随时暂停生成**
- 暂停后可切回与 Director 的协商模式，提出结构调整、风格修正、局部重写或回退需求
- 写作流程必须支持**中断、恢复、改写**，而不是一次性封闭生成

### 5.6 Volume 作为一等结构对象

`Volume` 在 Phase 1 中是独立结构对象，而不是大纲中的普通文本字段。它至少承载：
- 卷目标
- 卷冲突
- 卷高潮
- 卷尾钩子
- 章节范围
- 相关 plotline 汇总

第一阶段暂不为卷级结构设计复杂状态流转。

---

## 6. 知识图谱与叙事结构模型

知识图谱是长篇写作一致性维护的事实底座。它把故事中散落在文本里的"谁、在哪里、做了什么、因为什么、引发了什么"显式化，让 Writer 写作有据可依，让 Reviewer 审核有迹可循，让用户在图谱页可以一眼看清作品的结构骨架。

Phase 1 的图谱划分为两层：**核心结构层**包含参与长期一致性校验的五类对象；**扩展结构层**服务于世界观、势力、规则等长篇支撑能力。两层通过 ID 相互引用，不重复建模。

### 6.0 派生性原则（果不能倒因）

知识图谱从大纲、细纲、章节正文和获准的迁入材料派生。GraphBuilder 负责抽取，Director 组织核对，作者决定采纳范围。

由此派生的硬约束：
- **图谱视图 Phase 1 完全只读**：不开放任何手动编辑入口（既不做拖拽编辑器，也不做实体属性表单 PATCH）。任何对图谱内容的"调整诉求"，必须回到大纲 / 细纲 / 章节正文这些**真相源**修改，经授权重新抽取并由作者核对采纳后更新图谱。
- **不允许"改图谱让正文对齐"**：违背派生方向。如果作者认为图谱里某个人物动机不对，正确的处理是回到角色卡 / 大纲 / 已写章节修改源头描述，而不是直接改图谱节点字段。
- **图谱实体表不加手动编辑用的并发字段**：与 W+ 方案的"图谱实体表暂不加 revision"决议一致（详见 `cross-cutting/concurrency-w-plus.md §1`）——既然图谱不可手动编辑，没有用户级并发问题；GraphBuilder 的 pending 机制（§6.6）已经覆盖机器抽取层的并发。 #348 的作品图快照与候选决定各有修订号，用于读一致性及核对竞争，不提供实体编辑接口。

M2 的只读图谱和多轨时间线支持定位原件。修改在源头工作台完成，候选裁决回核对流程。

### 6.1 核心结构层

Phase 1 的核心结构层由五类对象构成：`characters`（人物）、`plot_events`（剧情事件）、`foreshadowing`（伏笔）、`conflicts`（冲突）与 `plotlines`（叙事线）。其中 `plotlines` 在本阶段被正式提升为图谱核心层，与人物、剧情事件、伏笔、冲突并列——长篇作品的结构问题有相当比例来自叙事线失衡，把 plotline 留在自由文本里会让审核失焦。

```plantuml
@startuml
hide empty members
skinparam classAttributeIconSize 0
skinparam backgroundColor transparent

class Character {
  id
  name
  goal / motivation / conflict
  want / need / misbelief
  personality (MBTI / 九型)
  role_function (导师/对手/镜像/...)
}

class Plotline {
  id
  type : main/character/romance/subplot/mystery/thematic
  description
}

class PlotEvent {
  id
  summary
  chapter_ref
  flags : 高潮/高光/奖励/反转
}

class Foreshadowing {
  id
  status : setup/developing/paid_off/forgotten
}

class Conflict {
  id
  description
}

class Faction
class Location
class Item
class WorldRule
class PowerSystem

PlotEvent "*" --> "1" Plotline : 主归属
PlotEvent "*" --> "*" Plotline : 附属关联
PlotEvent "*" --> "*" Character : 参与
PlotEvent "*" --> "*" Location : 发生于
PlotEvent "*" --> "*" Conflict : 触发 / 推进
Foreshadowing "*" --> "1" PlotEvent : setup
Foreshadowing "*" --> "0..1" PlotEvent : payoff
Character "*" --> "*" Faction : 归属
Conflict "*" --> "*" Character : 卷入
PowerSystem "1" --> "*" WorldRule : 约束
@enduml
```

这张关系图同时解释了两个 Phase 1 的关键约定：`plot_event` 必须有且只有一个主归属 `plotline`，再按需附属关联其它线（便于审核时判断"这章主要推进了哪条线"）；伏笔必须锚定到 `setup` 事件，`payoff` 事件在兑现前可为空——这对应于伏笔的 `setup` / `developing` / `paid_off` / `forgotten`（埋设 / 延续 / 兑现 / 遗忘）状态机。

### 6.2 扩展结构对象

在上述核心层之外，Phase 1 还扩展以下结构对象：
- `factions`
- `locations`（轻量结构化）
- `items`
- `world_rules`
- `power_system`

这些扩展用于增强系统对长篇世界观、关键物品、势力关系与规则一致性的理解与校验能力。

### 6.3 角色模型增强

Phase 1 的角色结构优先纳入以下维度：
- Goal / Motivation / Conflict
- Want / Need / Misbelief
- 人格模型（如 MBTI / 九型人格）
- 角色功能定位（导师、对手、镜像角色等）

### 6.4 世界观建模策略

世界观采用“**核心结构化 + 细节文本保留**”的混合模型：
- 核心骨架结构化，服务于系统理解与一致性检查
- 细节、氛围与作者自由表达以文本形式保留

### 6.5 plotline 模型

Phase 1 的 `plotline`：
- 不限于主线 / 支线二分
- 支持 `main` / `character` / `romance` / `subplot` / `mystery` / `thematic`（主线 / 角色线 / 爱情线 / 支线 / 真相线 / 主题线）六种类型
- 单个 `plot_event` 必须有一个**主归属 `plotline`**
- 同时允许附属关联多个其他 `plotline`
- Phase 1 不引入按卷汇总的复杂推进状态

#### 6.5.1 主归属判定流程

`plot_event` 的主归属 plotline 由 **GraphBuilder 在抽取阶段做规则化候选推断**，不出 LLM 自评置信度数值——避免系统性过度自信偏差。推断输出三类规则化标签 + 证据指针进入 pending 增量：

- `primary_plotline_provenance`：`'direct_text'`（章节文本明确陈述）或 `'inferred_from_context'`（细纲与上下文推断）
- `primary_plotline_alignment_status`：`'exact_match'` / `'candidate_match'` / `'ambiguous'` / `'new'`（与 §6.6 的实体对齐状态共用枚举）
- `primary_plotline_evidence_ref`：支撑此推断的章节段落指针 + 候选 plotline 描述指针

Reviewer 在 structural 轮的 `consistency_structural` 维度重点核对主归属，优先呈现 `requires_review: true` 的条目。作者在核对流程中选择对齐目标。图谱页只读，历史选择随证据变化重新核对。

完整推断 / 审核 / 用户覆盖流程挂在 §6.6 的 pending 增量机制与 §7.0 的证据链原则之上，不新增独立路径。具体规则化对齐算法、四档状态判定逻辑见 `docs/backend/agents/graphbuilder-spec.md §6`。

### 6.6 图谱 pending 增量机制

所有抽取结果先进入待核范围，未经作者采纳不得成为正式图谱事实。已批准正文可依取材规则直接引用，正文批准不代替对模型推断的核对。

以下为正常生成送审路径。

1. **Writer DRAFT → GraphBuilder 产出 pending**。GraphBuilder 从新章节中抽取候选实体（新人物、新地点、新物品、新 plot_event 等）与候选关系（人物参与事件、伏笔 setup、plotline 推进等），连同**证据指针**（章节段落范围）与**规则化结构化标签**（`provenance` / `alignment_status` / `requires_review`）一起写入 `graph_pending_patches` 表，**不动正式图谱**。GraphBuilder 不出 LLM 自评置信度数值——对齐判定走规则化算法（名字 / 别名 / 外观 / 上下文匹配），Reviewer 提示风险，作者决定。
2. **Reviewer 审核**。Context Orchestrator 为 Reviewer 装配"**正式图谱 + 对应 pending patch**"的联合视图；Reviewer 在 structural 轮的 `consistency_structural` 维度优先审核 `requires_review: true` 的条目。
3. **用户 APPROVED → Director 提交本次明确采纳的候选**。Knowledge Graph Service 负责原子合并（PG 事务 + AGE 图写入），并把合并事件写入 EventStore。`creates` 段直接 INSERT；`updates` 段做合并 update；`candidates` 段需要用户**显式确认对齐目标**后才合并，未确认条目留在 EventStore 作为待解决候选。
4. **REVISING / BLOCKED → 丢弃 pending**。章节进入重写或被阻塞时对应的 pending patch 被标记为 `discarded`，不污染正式图谱；章节重写产生的新 DRAFT 会产出新的 pending。

自主定稿、迁入旧作、规划或事后补跑没有同次报告时，按 [GraphBuilder §7.4](backend/agents/graphbuilder-spec.md)由作者对照原件另行采纳。合并必须可追溯到相应决定，不能补造报告或复用旧批准。

pending patch 内部按实体类型分段（`by_type.characters / .plot_events / ...` 各自包含 `creates / updates / candidates` 三段），关系层独立一段；这是为 Phase 2 NARM-5 的"按实体类型并行子抽取器"预留的结构化口子——届时多个子抽取器各自填充对应段，最终合成一个大 patch 提交，schema 与生命周期不变。详细 schema、对齐算法、异常处置见 `docs/backend/agents/graphbuilder-spec.md`。

### 6.7 高潮 / 高光 / 奖励等节点表达

高潮、高光、奖励兑现、反转等能力优先表达为 `plot_event` 上的属性，而非单独建立独立对象层。这样更利于与 plotline、卷结构、章节与审核逻辑联动。

### 6.8 网文专项接入策略

未来中文网文特色能力接入知识图谱时，采用"**核心对象结构化，其余 metadata / tags**"策略。

优先结构化的网文专项包括：
- 境界体系
- 地图层级
- 金手指机制
- 资源体系
- 爽点 / 奖励节点

补充：`黄金三章`、`打脸 / 奖励循环`、`势力晋升` 等更强题材特征的中文网文专项能力，在 Phase 1 中暂不作为统一底座的强制结构对象落地，但应作为后续题材模板族与规则包扩展时的重要候选能力保留设计空间。

网文特色能力建立在通用长篇写作系统底座之上，不单独复制系统骨架。

---

## 7. 审核体系总架构

### 7.0 证据链驱动的审核转译（架构级原则）

Reviewer 的审核结果不是以"自由文本评论"交给 Director，而是以**证据链**的形式交接——**每一条问题都必须附带可寻址的证据指针，以及尽可能多的规则化可计算指标**。这套机制让 Director 不至于沦为 Reviewer 结论的被动放大器，保留独立核验能力；同时让审核结果可审计、可 replay、可局部回放。

**机制 1：证据指针化**。每个审核问题的结构是：

```
{
  issue_id, dimension, severity,
  evidence_refs: [
    { kind: "chapter_paragraph", chapter_id, paragraph_range },
    { kind: "plot_event", plot_event_id },
    { kind: "plotline", plotline_id },
    { kind: "outline_node", outline_node_id },
    ...
  ],
  metrics: {
    word_density, event_interval, plotline_stagnation_span,
    ...（视维度而定的规则化指标）
  },
  baseline_ref: { kind: "outline_node" | "volume_goal" | ..., id },
  reasoning_summary: "..."
}
```

`evidence_refs` 给 Director 提供"按指针懒加载原件"的能力；`metrics` 让 Director 可以用代码侧的规则化度量做独立对照；`baseline_ref` 说明这条问题参照的是哪个已确认的结构条目。

**机制 2：报告落盘 + 懒加载**。完整的审核报告进独立 PG 表 `review_reports`，Director 主上下文只持有 `report_id` 与结论级摘要；Context Orchestrator 按指针懒加载原件，只在 Director 明确需要时才展开。这是"会议纪要 vs 会议录音"的典型实践——主 session 里只留决策骨架，原件放在外部按需取。

**机制 3：Director 独立核验权**。Director 在三种场景下保留核验底牌：
- **按指针读原件**：用户对审核结论有异议时，Director 直接按 `evidence_refs` 读回原始章节段落、plot_event、outline_node 做二次判断
- **规则化度量对照**：字数密度、事件间距、plotline 停滞跨度这类规则化指标由 Context Orchestrator 的度量引擎独立计算，与 Reviewer 的 LLM 判断做代码侧交叉对照
- **反质询 Reviewer**：当 Director 的规则化度量与 Reviewer 结论矛盾、或证据指针指向的原件不足以支撑结论时，触发 Reviewer 带更详细上下文的二次审核（重判）

这套机制与 §6.6 的 pending 增量机制、§8.6 的事件溯源一起，构成 Phase 1 的三大信息隔离基础设施——**不为解决眼前单点问题，而为防止长篇写作中错误事实的多跳放大**。

### 7.1 Reviewer 的系统角色

Reviewer 对外仍是统一审核角色。M1b 文字审核须对照本轮候选和证据，M2 加入结构审核。两轮各自判断，Director 读取合并后的 `ReviewReport`。子审核器并行化仍归 Phase 2 `NARM-3`。详细分工见 [Reviewer §6.1](backend/agents/reviewer-spec.md)。

### 7.2 审核维度（9 维分层）

Reviewer 覆盖 9 个维度，分到两轮：

**textual 轮（3 维）**以本章和近期原文为主，核对冻结的本章安排及作者意图。跳写或补写仅按 [Reviewer §4.2](backend/agents/reviewer-spec.md)另取明确的揭晓约束，限定在获准的大纲、细纲、前情和冻结候选差异内。

- `style`（文风）
- `character_behavior`（角色行为文本层）
- `consistency_textual`（文本内部前后矛盾、代词指代、短期衔接、有据可查的提前揭晓）

**structural 轮（6 维）**——装配大纲 / 细纲 / 图谱 / pending / 预计算 metrics：
- `structure`（章节是否符合细纲）
- `consistency_structural`（与已确认结构基线的对照，"吃书" 的本质）
- `pacing`（章内 + 跨章节奏，跨章信号走本轮的 `cross_chapter_signals`）
- `foreshadowing`（伏笔系统维护）
- `world_rules`（世界规则、力量体系）
- `plotline_progress`（叙事线推进）

其中 `structure` / `consistency_structural` / `world_rules` / `plotline_progress` 属于核心价值维度，审核失败通常导向 `must_rollback`。

> 关于 `consistency` 的拆分：原单一 `consistency` 维度在 Phase 1 明确拆为 `consistency_textual`（纯文本层）与 `consistency_structural`（需结构基线），分属两轮——拆分的依据是两类判断所需的 context 完全不同，强行放在一起会拖高 prompt 复杂度。

### 7.3 正式审核基线

Reviewer 的正式审核基线包括：
- 已确认的大纲
- 已确认的细纲
- 知识图谱
- plotline 结构

模板不作为 Phase 1 的正式强审核基线。

### 7.4 审核结果的系统作用

Reviewer 输出结构化审核报告，供 Director 进行归纳、分级与转译。报告只形成建议，帮助用户判断：
- 当前章节是否继续推进
- 是否需要局部修改或整章重写
- 是否需要回退大纲 / 细纲
- 是否允许下一章进入生成

报告本身不写 `APPROVED / REVISING / BLOCKED`。一次审核成功固定写入报告并把章节迁到 `USER_REVIEW`；上述三个终态只接受用户显式决策，状态所有权以 §5.4 与 `backend/api/m1-api-contract.md §7.5` 为准。

### 7.5 阻塞性问题

当 Reviewer 发现以下问题时，应在报告中将其标为阻塞性问题并建议暂停下一章推进：
- 吃书剧情
- 违反设定
- 角色崩坏
- 创建了未规划的支线

`blocking` / `blocks_next_chapter` 是报告级风险标签，不等于章节已经进入 `BLOCKED`；用户仍可在 `USER_REVIEW` 明确选择最终处理路径，系统不得根据标签自动迁移终态。

Reviewer 的详细审核框架、报告结构与阻塞规则见 `docs/backend/agents/reviewer-spec.md`。

---

## 8. 上下文管理与记忆系统

### 8.1 独立核心服务

Phase 1 中，**Context Orchestrator**（含 Memory Service 职责）是一个独立核心服务，不是 LLM Gateway 的附属模块。它承担所有 Agent 在 LLM 调用前的上下文装配，同时负责证据指针解析、规则化度量引擎、Story Arc 摘要管理三项底座能力。

详细的调用接口、装配策略、Token 预算与降级齿轮、证据指针解析、度量引擎、Arc 摘要触发规则等完整行为规范见 `docs/backend/services/context-orchestrator-spec.md`。本节只保留系统级定位与核心信号清单。

### 8.2 长期事实层

系统长期稳定保留的事实至少包括：
- 大纲
- 细纲
- 图谱
- 关键用户决策
- 风格配置
- 角色核心设定
- 世界规则
- 伏笔状态

### 8.3 Story Arc 机制

Story Arc 在 Phase 1 中主要由 Reviewer 自动标注，用于支撑上下文压缩、阶段摘要与长篇 continuity 管理。

摘要策略：
- Arc 结束时正式生成摘要
- 必要时允许中途增量更新

### 8.4 统一上下文装配框架

系统采用统一的上下文装配框架，不同 Agent 按任务差异使用不同裁剪策略。各 Agent 不应拥有完全割裂的上下文模型，而应在统一底座上按任务差异调整取材重点与预算分配。

### 8.5 通用上下文基线（单一真相源）

Writer 与 Reviewer 在章节生产与审核时，共享同一组**通用上下文基线**。这组基线是 Context Orchestrator 默认必须装配的最小高价值集合，各 Agent 的 spec 不再重复列举，统一回引本节；spec 只负责说明**本 Agent 相对于通用基线的差异与裁剪偏好**。

通用基线由以下 8 项组成：

1. **当前卷目标**：维持章节推进不脱离卷级叙事任务。
2. **当前章节细纲**：直接约束本章应完成的叙事动作。
3. **相关 plotline**：定位本章属于哪条（或哪几条）叙事线上的推进节点。
4. **角色状态**：当前出场人物的动机、情绪、关系与成长阶段快照。
5. **世界规则**：世界规则、力量体系与势力关系的强约束。
6. **最近几章原文**：用于维持语义衔接、短期节奏与 continuity。
7. **当前 Arc 摘要**：在长篇压缩后仍能让 Agent 理解所处叙事阶段。
8. **伏笔状态**：`setup` / `developing` / `paid_off` / `forgotten`（埋设 / 延续 / 兑现 / 遗忘）的完整状态快照。

不同 Agent 的差异主要体现在**取材权重**与**附加强基线**两个维度：Writer 对"最近几章原文"的权重高于其它项，因为正文生成需要紧扣文本惯性；Reviewer 则额外把"已确认大纲 / 细纲 / 图谱快照"作为强审核基线，在通用基线之上形成更硬的判断依据。具体差异由各 spec 展开。

统一装配不能牺牲 prompt cache 命中率。Context Orchestrator 必须采用缓存友好的确定性装配：稳定系统前缀与项目基线放前面，动态用户输入和 tool_result 放后面；结构化内容固定排序；trace_id / timestamp 等运行时字段不得进入 LLM 可见 prompt；Arc summary 与项目基线摘要按内容 hash 复用。这样才能避免“语义相同但文本抖动”的 prompt 反复打碎 provider 前缀缓存，导致输入 token 成本放大。

详细的调用接口、token 预算、降级策略、prompt cache 友好装配、证据指针解析流程、Story Arc 摘要触发规则等 Context Orchestrator 的专项行为规范见 `docs/backend/services/context-orchestrator-spec.md`。

### 8.6 事件溯源（EventStore）

长篇写作系统对"**历史真实发生了什么**"的审计与回放能力要求远高于一般业务系统——作者会在几十章之后回头检视某条伏笔为何埋设、某个审核结论是否合理、某次大纲调整的动机是什么。Phase 1 以 **EventStore** 作为结构化数据的版本与审计底座。

**架构级原则**：

- **事件不可变 + 一等公民**：对大纲、细纲、卷、图谱、pending 增量、审核报告、Director 转译、用户决策的每次修改写入 `event_store` 表，只追加不修改
- **因果链 + git_ref 双轴**：`cause_event_id` 提供事件因果链（借鉴 MetaGPT `cause_by` 与 OpenHands `Event.cause` 的设计）；`git_ref` 把结构化事件与章节正文 commit 对齐，实现"两套存储用同一逻辑时间线"
- **按需快照**：关键节点（章节 APPROVED / 卷结束 / 用户手动 / Arc 摘要）打快照，查询走"就近快照 + 后续重放"
- **替代独立版本管理**：EventStore 直接承担版本列表 / 回退 / 对比 / 局部提取能力，不另造版本系统；`Versioning Service` 的 EventStore 子服务封装统一查询接口
- **跨存储一致性**：git + PG 用 idempotency_key + content_hash 双层去重，重试不产生孤立 commit；后台 reconciler 月度兜底（详见 eventstore-spec.md §8）

**与其它机制协作**：与证据链（§7.0）、pending 增量（§6.6）、章节正文 git（§4.2）通过事件协议对齐。这个机制是 Phase 1 第三个信息隔离基础设施，与 §6.6 / §7.0 共同构成"防错误事实多跳放大"的三重保障。

**完整规范见 `docs/backend/data/eventstore-spec.md`**——含完整 schema（含 tenant_id / kind_version / actor_id / trace_id 4 字段）、35+ 事件 kind 命名空间目录（chapter / outline / volume / rules / plotline / graph / review / agent / llm / content_safety / import 共 11 命名空间）、Schema 演进策略（双向兼容 + versioned deserializer）、跨存储一致性细则、查询 API、保留期与归档。

### 8.7 上下文治理三层模型

Narrative Maestro 的 Agent 不是"一问一答"式无长度积累的调用——Director 做独立核验、Reviewer 填充规则化指标、GraphBuilder 抽取实体簇、Writer 在生成中发现上下文缺口时，都会进入**任务内受控自驱 ReAct loop**。`resolveEvidence` 返回的章节原件、`computeMetrics` 返回的数值结果、图谱查询返回的节点簇，都会在单次任务内持续堆积。单纯的"装配前选信号"无法治理已运行起来的会话，需要一套三层分工模型承担完整治理。

#### 8.7.1 三分离前提

借鉴通用 coding agent 的工作集治理经验，系统在存储 / 展示 / 推理三个维度独立演化：

- **transcript（事实流）**：系统持久化的全量事件与产出——直接复用 §8.6 的 **EventStore**，作为唯一真相源
- **UI history（浏览视图）**：前端的版本历史页、审核报告页、对话历史区——支持用户滚屏回溯
- **live context（工作集）**：本次 LLM 调用真正送进模型的工作集——由 Context Orchestrator 每次重装产出 `AssembledContext`

三者独立演化：transcript 和 UI 可以无限增长，live context 必须始终控制在 token 预算内。三分离的意义在于：**Agent 的推理工作集不是对话历史的残留，而是每次被主动装配出来的**——这是后续三层模型能成立的前提。

##### 8.7.1.1 Director 主线 / 旁路隔离

Director 主线程是持久、线性的项目对话；M1 每项目由服务端创建且只存在一个主 conversation，公开 API 只按 `project_id` 寻址。同一会话同一时刻只允许一个活跃 turn，消息以规范化 envelope 保存 `sequence / task_id / reply_to_message_id`，user message ID 直接使用客户端 UUIDv7 供重连对账。可续租 lease 只负责协调；Director 回复最终必须以 conversation revision + last-message anchor 与项目仍在 `INSPIRATION` 的 PG CAS 做持久化 fencing，stage advance 也争用同一 lease，因而租约过期后的迟到 holder 不能乱序双写或在推进后补写回复。

旁路线程参考 `/btw`，由用户显式从主线已提交锚点创建临时隔离 fork：服务端解析唯一主 conversation 与 anchor sequence，
并冻结截至 anchor 的规范化 snapshot hash；锚点前历史仅作为只读参考，硬边界后的旁路问题才是当前任务。旁路可以在主线
运行时并发提供检索、解释和问答，但只能使用 L1 / Context Orchestrator 的只读能力，不得写入主线 transcript、
`InspirationBrief`、项目状态或其他业务对象，也不得自动合并回主线。

每个旁路 turn 使用独立 `TaskKind = director_side_query` 计费和审计。问答正文只进入 tenant/user-scoped Valkey Store，
idle TTL 30 分钟、hard TTL 2 小时；持久层仅保留无正文 task/LLM/usage 关联。创建由 client-generated `side_thread_id`
幂等，消息以 Valkey 内 `client_message_id + request hash` 幂等，避免把 ephemeral response 冻结进 PG。M1 只允许每条主线
同时存在一个旁路、旁路内串行且禁止嵌套；HTTP abort 只 detach，显式关闭会先清正文并取消独立 side lease，绝不触碰
main lease。完整规约见 `docs/backend/agents/director-spec.md §6.1.2`、
`docs/backend/api/m1-api-contract.md §7.3` 与 `docs/backend/data/data-model.md §1.4.1`。

#### 8.7.2 三层治理模型

| 层 | 对象 | 触发点 | 主要机制 |
|---|---|---|---|
| **Layer A 装配齿轮** | 进入 LLM 之前的信号选择 | 每次 `assemble()` 调用 | 差异化权重 + 预算档位降级 + 永不降级项 |
| **Layer B 运行齿轮** | 单次任务内多轮 tool-calling 积累的历史 | 每轮 tool round 之间 | 工具结果落盘 + tool_result 折旧 + 按类型折叠 + 重型压缩 + 熔断器 |
| **Layer C 任务边界** | 任务与任务之间 | 任务结束 | live context 完全丢弃；仅结构化产出与过程事件进 EventStore |

#### 8.7.2.1 任务内受控自驱 ReAct loop

所有核心 Agent 的内层运行采用同一条原则：**Agent 自己决定下一步，Runtime 决定能不能做、还能做多久、结果如何进入审计链**。

一次任务内的最小循环如下：

1. Agent Runtime 通过 `assemble()` 开启或追加一个 `task_id`，并按 `agent_type + task_kind + project_config` 取得工具箱。
2. Agent 基于当前上下文输出结构化 `next_action`：调用工具、补充上下文、完成任务或升级给用户。
3. Runtime 校验工具权限、任务状态、预算、最大 tool round、无新增信息计数与内容安全边界。
4. 工具执行后，Layer B 对 `tool_result` 做落盘、折旧、折叠或压缩，必要时触发熔断。
5. Agent 消费裁剪后的 observation，自主决定继续或结束。
6. 任务结束时必须产出结构化结果与 `stop_reason`，调用 `closeTask()`；需要保留的信息写入业务表 / Git / EventStore。

`next_action` 与 `stop_reason` 是审计对象，不是提示词内部私货。每轮继续行动都要说明 `rationale`，每次结束都要说明为什么足够、为什么不确定或为什么需要人工介入。这样可以减少用户交互次数，同时避免 Agent 无限发散。

各 Agent 的典型自驱范围：

| Agent | 允许自驱的任务内行为 | 明确禁止 |
|---|---|---|
| **Director** | 多轮取证、规则化度量、反质询 Reviewer、归纳用户可选路径 | 不替用户做关键确认；不直接写正文 / 图谱事实 |
| **Writer** | 生成前检查上下文缺口；生成中按片段补上下文；局部改写时对齐细纲与人物状态 | 不发明重大结构事实；不自行宣布审核通过 |
| **Reviewer** | 在 textual / structural 两轮内自主补证据、算 metrics、核对 pending 与正式图谱，直到足以出报告或声明不确定 | 不修改正文、pending patch 或正式图谱；不直接面向用户协商 |
| **GraphBuilder** | 抽取后自主查询已有实体快照、做候选对齐、回查章节片段、补关系层证据 | 不直接 merge 正式图谱；不做质量审核或内容合规裁定 |

#### 8.7.3 层间协作原则

- **职责不越界**：Layer A 决定"这次要装什么"，Layer B 决定"运行中挤出去什么"，Layer C 决定"跨任务留下什么"——三者各司其职
- **Layer A 的独立性由 Layer C 倒推保证**：每次 `assemble()` 都从长期事实层 + EventStore 重装基线，不依赖上一次任务的 live context 残留，因此装配结果本身天然无污染
- **Layer B 与证据链同构**：Layer B 的"工具结果落盘"与 §7.0 证据链的"原件懒加载"是同一思想在不同对象上的应用——`resolveEvidence` 返回的大原件写入 EventStore 作为 `tool_result_event`，live context 只留 `event_id` + 少量 preview，Agent 需要时按指针重取
- **熔断器是 Layer B 的认输机制**：连续 N 次同类失败（证据指针持续 missing / 规则化度量与 LLM 判断反复矛盾 / 反质询不收敛）即停止自动循环、告警用户，不让 LLM 陷入无限重试

#### 8.7.4 与 EventStore 的同构映射

通用 coding agent 的 **compact boundary** ≈ 本系统的**任务边界**：每次 Director / Reviewer / Writer / GraphBuilder 任务的起止点都是一次天然的 boundary。跨越边界时：

- live context 全部丢弃
- 要保留的信息必须转成事件进 EventStore（审核报告、Director 转译、独立核验过程、pending 增量的产生与 merge 等全部已是事件）
- 结构化产出（`ReviewReport` / pending patch / 章节 commit）单独持久化，通过事件引用

这让"**无状态 Agent + 事件溯源**"成为长篇写作系统的天然组合：Agent 本身没有跨任务的状态污染风险，历史全部以不可变事件形式保存，任意时刻都可 replay 出当时的推理工作集。

#### 8.7.5 分工与专项引用

- 本节（`architecture.md §8.7`）：定义三层模型与协作原则，作为架构级规约
- `context-orchestrator-spec.md §5`：展开 Layer A / B / C 在 Orchestrator 层的具体接口、预算档位、四档运行机制、熔断阈值与无状态约定
- `agent-tools-spec.md`：定义 L1 公共工具箱、L2 Agent 独有工具箱、L3 Context Orchestrator 私有工具箱；明确“上下文装配不等于工具发放”，并约束 Agent Runtime 的自驱 tool loop 权限检查
- `director-spec.md §9.4`：独立核验过程中 Layer B 运行齿轮与熔断器的具体应用
- `reviewer-spec.md §9`：Reviewer 任务的 Layer C 无状态调用约定
- `writer-spec.md §4`：Writer 任务内受控自驱 ReAct 的上下文自检、分段补装配与生成红线

### 8.8 并发与一致性约束（W+ 方案）

> **完整规约已拆出**：详见 `docs/cross-cutting/concurrency-w-plus.md`
>
> 摘要（5 子节）：
> - **§1 数据分层与并发机制** — 4 张表（chapters / outlines / rules / plotlines）加 revision 行级乐观锁；图谱实体表不加 revision（与派生性原则一致）；章节正文走 git fast-forward
> - **§2 字段级 PATCH** — UPDATE WHERE revision = ?；冲突返 409 + 当前行
> - **§3 冲突处理 UI** — 多 tab 冲突弹窗（`[用本端覆盖] / [接受对端] / [稍后处理]`，详见 `frontend/editor-and-author-mode.md`）
> - **§4 EventStore 与 revision 的关系** — 事件 payload 含 `before_revision` / `after_revision` 完整证据链
> - **§5 Phase 2 演进** — 字段级 OT/CRDT（Yjs/ShareDB；多 tab 同字段不冲突）

### 8.9 内容合规与平台责任

> **完整规约已拆出**：详见 `docs/cross-cutting/content-safety.md`
>
> 摘要（3 子节）：
> - **§1 4 层防御 + ContentSafetyService** — L1 用户输入端 / L2 LLM content_filter / L3 正文 commit（含 Writer 自动 commit）/ L4 用户举报通道；ContentSafetyService 是普通服务（非 Agent，YAML 黑名单 + Aho-Corasick < 5ms）
> - **§2 合规事件流与敏感词高亮 UX** — TipTap 编辑器红色波浪线 + tooltip + EventStore `content_safety.blocked`
> - **§3 法律 / 政策清单** — 用户协议 / 隐私政策 / AI 生成标识 / 举报通道 / **算法备案 P1 阻塞上线**

## 9. 导入 / 导出与语义重建

[迁入与确认规则](backend/agents/director-spec.md)按里程碑生效。M1 交付五类 Markdown 和 TXT 原件、卷章归属、确认版、缺章摘要、分批阅读和跨卷续写。M2 由 [GraphBuilder](backend/agents/graphbuilder-spec.md) 补跑并区分候选与正式事实。M4 扩展格式及完整导入阶段。下图与 §9.1–9.4 描述完整流程，不要求 M1 先建图或开启自动推进。

导入能力在 Phase 1 被定位为"让用户无缝迁入既有素材"的核心能力——不是简单的文件上传，而是要把散落的 Word、Markdown、自有设定文档，转化为可以立刻继续创作的结构化项目状态。整个导入流程可以用下图概括：

[![导入与语义重建流程静态预览](diagrams/import-semantic-rebuild.archify.png)](diagrams/import-semantic-rebuild.archify.html)

[打开交互流程](diagrams/import-semantic-rebuild.archify.html) · [查看 Typed JSON 图表源](diagrams/import-semantic-rebuild.workflow.json)

### 9.1 导入识别策略

外部原稿和 M1 导出的可编辑创作资料按[文件核对规则](backend/agents/director-spec.md)预览、纠正、比较，作者决定类型与采纳版本。后续含 `meta head` 的项目恢复包另走自动识别流程。读者可直接取得原始文字，普通文本导入不继承原系统审批。

### 9.2 导入分析与语义重建

Phase 1 坚持**高价值核心结构优先**原则：优先重建人物/势力/地点/物品、plotline/plot_event/伏笔、大纲骨架与卷结构、世界规则与力量体系，而不追求面面俱到。风格画像在第一阶段不作为优先重建项——风格在审核体系里本身就是低权重维度，迁移时勉强重建意义不大。

### 9.3 IMPORT_ANALYSIS 状态

`IMPORT_ANALYSIS` 阶段至少需要向用户展示并确认：
- 文件类型识别结果
- 系统重建出的项目结构
- 缺失项与风险提示
- 建议进入的下一阶段
- 是否采纳自动抽取出的角色 / plotline / 设定
- 哪些内容进入长期记忆 / 核心知识层

### 9.4 auto_advance 开关与最小可写门槛

Phase 1 把"导入后是否跳过阶段确认直接推进"从 `guidance_level` 中独立出来，作为一个**正交的项目级开关** `auto_advance: boolean`（默认 `false`）。这样做的原因：`guidance_level`（guided / balanced / autonomous）只调节 Director 的话术密度与主动性，而"是否自动推进"是流程控制问题——把两种性质绑在同一字段上会让 autonomous 既像风格又像流程模式，边界含糊。

M1 普通创建路径不消费该开关：无论 `auto_advance` 为何，`INSPIRATION → OUTLINE` 都只能由用户显式调用
`project.stage.advance`。M1 中保留字段是为了未来导入路径兼容，不能被普通 Director 回复或工具调用解释为自动推进授权。

完整交互流程：

1. 导入完成后系统评估素材完整度是否达到**最小可写门槛**（参考 `director-spec.md §5`）。
2. **未达到门槛**：无论 `auto_advance` 是否打开，只进入分析 / 建议模式，不直接进入生产流。
3. **达到门槛 且 `auto_advance = false`**（默认）：Director 在 IMPORT_ANALYSIS 确认页**建议用户打开 auto_advance**，解释含义与收益；由用户显式打开后才跳过后续阶段确认。
4. **达到门槛 且 `auto_advance = true`**：跳过 INSPIRATION / OUTLINE / RULES / KNOWLEDGE_GRAPH 的阶段确认，直接进入 WRITING。

Phase 1 的 `auto_advance` 只用于上述导入阶段推进。它不授权分析、批准正文或采纳图谱候选。保留未来按流程细分开关的扩展点，新增行为另行设计。

### 9.5 导出策略

M1 [创作资料导出](frontend/editor-and-author-mode.md)支持 Markdown、TXT 和可直接解压阅读的 ZIP。M5 项目恢复包包含版本库和结构化数据，两种 ZIP 的用途、内容和回流能力分开验证。

Phase 1 支持以下导出对象
- 纯正文导出
- 按章节导出
- 按卷导出
- 项目数据包导出

导出格式优先级：
- M1 支持 Markdown / TXT，M5 增加 DOCX
- 后续扩展：PDF / EPUB

项目数据包导出既服务于平台内迁移、备份与恢复，也不能妨碍用户直接访问原始文本。

#### 9.5.1 前后端归属

**所有导出走后端 API，前端只触发 + 下载**：

- DOCX 是二进制格式，服务端用稳定 lib（`docx` npm 包或 pandoc 子进程）生成；前端做不可靠
- 服务端按[来源标识要求](cross-cutting/content-safety.md)核实所选版本的建议采纳历史，保留采纳前原稿，不逐字追踪。M1 单章直接取原文，说明在预览页面展示且可另存，完整资料包附说明。
- 项目数据包 zip 含 git bundle + JSON 元数据，前端拿不到 git 数据
- 大型导出（整卷 / 整项目）需 SSE 流式或 chunked transfer，避免内存爆
- 已提交正文沿用提交时检查。未提交工作稿、预写等材料不能假定已走过相同流程，随导出契约核对材料来源、标识与保真。预览与实际下载须对应同一份[导出清单](frontend/editor-and-author-mode.md)。
- 统一计费监控（导出消耗存储与流量，按 §11.5 计费规则记 `cost_microunits`，但 Phase 1 内测期不收导出费）

**既有 Phase 1 导出接口规划。** 下表保留后续格式的规划。M1 的 TXT、Markdown、版本选择和可编辑资料包按[接口 §10.5](backend/api/m1-api-contract.md)执行。

| 接口 | 形式 | 说明 |
|---|---|---|
| `POST /chapters/{id}/export?format=md\|docx` | chunked stream | 单章节，文件名 `{volume}-{chapter}-{title}.{ext}` |
| `POST /volumes/{id}/export?format=md\|docx&pack=zip` | chunked stream | 整卷打包（pack=zip 多文件 zip / 不带 pack 是单大文件拼接） |
| `POST /projects/{id}/export?format=zip` | SSE 流式 | 项目数据包：含 git bundle + 大纲细纲图谱 JSON + meta head 识别头 |

前端实现：`fetch(url) + Blob saveAs` 或 `<a download>` 触发浏览器下载；不在前端做 markdown→docx 转换。

**Phase 2 PDF / EPUB 同样走后端**：用 Pandoc / Puppeteer 渲染引擎；前端无能力做。

---

## 10. 前端信息架构

> M1 前端模块级实现契约已拆出：详见 `docs/frontend/m1-frontend-contract.md`。本节保留产品级信息架构、状态分层与事件传输摘要；M1.C.02-M1.C.07 编码以该前端手册为直接依据。

### 10.1 交互原则

Phase 1 的产品理念是：**聊天是主入口，但不是唯一入口**。

系统仍以 Director 对话为主要交互入口，但复杂结构查看、结构编辑、章节审阅、审核处理与版本恢复等能力应落在结构化工作台中完成。

[作者工作台](frontend/director-and-author.md)细化这一原则。作者点“帮我写第一章”就能从空作品拿到一章，
也可先讨论或直接自己写。Director 管理作者与内部 AI 的对话，按委托读取当前作品并组织 Writer 写作与 Reviewer 审核。
委托起草的候选与作者工作稿分离，直到作者采纳。作者可以随时接手、改稿和决定是否送审。

**M1 Settings 例外**：M1 最短闭环不注册项目 Settings 导航与 `/projects/{id}/settings`，直接访问固定 404，不放占位页；
Project PATCH API 保留。完整 Phase 1 设置面板没有取消，由 #180 在 #160 工作台外壳完成后单独确认字段分组、并发/未知结果与
M3 设置所有权，再增量恢复 route/navigation。

### 10.2 常驻一级工作台

Phase 1 采用中等收敛的信息架构，常驻一级工作台至少包括：
- 对话引导区
- 项目总览 / 进度区
- 统一故事结构工作台
- 时间线工作台
- 知识图谱区
- 章节审阅区
- 审核报告相关入口
- 版本历史区

### 10.3 阶段性工作台

导入分析确认区不是常驻一级工作台，而是仅在导入分析阶段出现的**阶段性工作台 / 状态页**。

### 10.4 统一故事结构工作台

Phase 1 不将大纲工作台与细纲工作台拆成两个独立一级区，而是采用统一的故事结构工作台：
- 以**大纲树**作为核心结构骨架
- 在统一工作台内逐层展开细节
- 提供与之联动的**时间线视窗**
- 让用户可从结构层与时序层双向理解同一故事

补充：时间线视图在 Phase 1 中应支持**只读的多轨时间线表达**，用于展示不同 plotline 在章节或关键结构节点上的分布与推进，而不在第一阶段引入复杂拖拽编辑。

M1 的大纲树采用“完整模型、受限命令面”：底层从第一版保留稳定节点 ID、parent、order、开放 node type、revision 与
soft delete；UI/API 只开放空树起步、根/子节点创建、字段/数字排序 PATCH 和叶子删除。parent/type 修改、跨层拖拽、批量
reorder、subtree delete/restore 与结构级 revision 后续以新增命令/字段演进，不能为赶 M1 把树降成 JSONB 或把 order/path
当节点身份。直接编码契约见 `backend/api/m1-api-contract.md §7.4`。

M1 Outline / Rule PATCH 的 revision 409 采用 reload-only：保留本地快照供查看/复制，旧 revision 保存失效；用户明确加载
服务端 `current` 后手工重做修改，不提供一键覆盖、自动 retry/rebase/merge 或持久化冲突草稿。章节 L2 正文继续使用独立的
三选项围栏流程，不能套用结构字段的收窄策略。

### 10.5 时间线与图谱的定位

时间线工作台与知识图谱区都应作为一级工作台存在。二者都属于系统核心结构能力，不应被降级为附属视图。

其中：
- 时间线视图在 Phase 1 必做，并以只读多轨视图为主要呈现方式
- **知识图谱视图 Phase 1 完全只读**——不开放任何手动编辑入口（不做拖拽编辑器，也不做实体属性表单 PATCH）。图谱是大纲 / 细纲 / 章节正文派生出的结构层（§6.0 派生性原则），作者希望调整图谱内容时应通过图谱视图定位回源头（哪一段大纲 / 细纲 / 正文产生的实体），到对应工作台修改源头，获准重抽并由作者采纳后更新正式图谱

### 10.6 审核报告呈现

审核报告采用双层呈现方式：
- 日常使用中，在章节审阅区侧栏 / 面板中就近展示
- 对复杂问题、跨章节问题或需要集中查看的情况，支持进入独立审核报告页

### 10.7 版本历史

Phase 1 必须有版本历史能力，并提供轻量 UI。最低要求包括：
- 版本列表
- 回退入口
- 基础版本对比能力

补充：版本历史不仅用于恢复旧版，还应支持从旧版中提取局部满意内容并用于新版。

章节版本列表以 PG 排序为分页权威，Git commit message 按 SHA 关联；排序与 Git 历史不一致时对缺失项做有界补查，
细则见 `docs/backend/services/chapter-publish-spec.md §5.1`。

### 10.8 前后端状态同步协议

Phase 1 锁定一组前后端状态同步约定，覆盖（1）状态分层与缓存、（2）事件传输层、（3）章节正文编辑与版本管理。所有前端工作台代码沿用同一套规约。

**M1 同源边界**：浏览器只访问当前页面 origin 下的 `/api/*`，不直接寻址 Hono 端口。开发/Playwright 由 Next.js rewrite
代理，生产部署由 Caddy 分流；两者都必须透明传递 cookie、CSRF、JSON 与 Writer SSE。API 保持 CORS 关闭，前端不得用绝对
API URL 作为代理失败兜底。直接编码契约见 `frontend/m1-frontend-contract.md §5 / §9`，部署边界见
`cross-cutting/deployment-and-operations.md §5`。

**M1 单账号 / 跨 tab 会话边界**：同一 browser origin 可开多 tab，但同时只允许一个登录账号；有效 session 不能被 dev-login
原地覆盖，切换账号必须先全局 logout。login/logout 发请求前把不透明 `auth_epoch` 置 transitioning，所有 tab 立即停止旧
generation、保存可恢复 L1，再轮换 session-scoped QueryClient identity 并清其它敏感内存；auth/me 条件提交 settled 后其它 tab
才 reload，旧 observer/mutation/request 不得写入新 client、refresh/replay 或交付迟到结果。后端 409 守卫与前端
marker/state machine 的直接契约分别见
`backend/api/m1-api-contract.md §1.3a / §7.1`、`frontend/m1-frontend-contract.md §5.2 / §10.1`。

#### 10.8.1 状态分层

前端状态分两类，分别用专门工具：

| 类型 | 例子 | 工具 |
|---|---|---|
| **服务端状态**（Server State）：真相源在服务端 | 章节内容、大纲树、图谱节点、审核报告、用户配置 | **React Query / TanStack Query**——自动缓存 + stale-while-revalidate + 错误重试 + 乐观更新 + 失败回滚 |
| **UI 状态**（Client State）：真相源在前端 | 当前选中章节 ID、弹窗开关、表单未保存内容、过滤器、tab 切换 | **Zustand**（轻量）——不存服务端实体，避免缓存失效复杂度 |

所有服务端查询只能使用统一 query-key 工厂；完整 key 必须包含每个会改变返回集合或响应形状的输入（例如 Chapter detail 的
`include_content`），cursor 只进入 infinite-query `pageParam`。写操作使用 `useMutation`，但是否 optimistic、未知结果如何对账及命中
哪个 invalidation prefix 均由对应 feature 契约显式决定，不存在全局乐观更新。revision 随 query cache item 读取并在对应 PATCH
发送，**禁止**把服务端实体存到 Zustand store——否则会形成第二份无法可靠失效的缓存。

列表 key 必须包含所有会改变返回集合的业务 filter。M1 Rule list 规范为
`[rules,list,projectId,{chapter_number:number|null,volume_id:UUID|null}]`；cursor 只属于 infinite-query pageParam，固定 page size 20
不进 key。任意 Rule/author-intent mutation 按 project prefix 失效全部 filter 变体，不能让不同筛选共享或残留错误 revision。完整
规范化、null/省略与 filter-change 行为见 `frontend/m1-frontend-contract.md §6.1`。

M1 工程所有权进一步收窄为：typed API client 只负责 transport，并且只对 CSRF 失效原样重放一次；transport 只在 fetch 尚未
返回 Response 时输出名义 pre-response 网络错误，React Query 只对该 query 错误最多 retry 一次，mutation 不自动 retry；幂等
key / trace 的生成时机、未知结果对账与 cache invalidation 由对应 feature hook 持有。endpoint policy 在 feature `api.ts` 显式
声明，不能由 client 按 HTTP method 猜测。完整签名和验收以
`frontend/m1-frontend-contract.md §5-§6` 为准。

#### 10.8.2 事件传输层

Phase 1 用 **SSE**（Server-Sent Events）做服务端 → 客户端的所有推送，覆盖：流式 LLM chunk / 状态变更广播 / 任务进度 / 异步通知。客户端 → 服务端走普通 HTTP（PATCH / POST）。

**业务事件层 EventEnvelope 抽象**（与传输协议解耦）：

```typescript
interface EventEnvelope<K extends EventKind, P = unknown> {
  kind: K;                      // 'entity_invalidated' | 'llm_chunk' | 'task_progress' | ...
  payload: P;
  occurred_at: ISODate;
  trace_id?: string;
}
```

业务代码消费 EventEnvelope，不感知 SSE / WebSocket 差异。Phase 1 用 SSE 通道传 envelope；Phase 2 协同编辑场景**新增** WebSocket 通道并存（不替换 SSE），共用同一 envelope 契约。

**典型事件 kind**：
- `entity_invalidated`（payload: `{ entity_type, entity_id, new_revision }`）→ 前端调 `queryClient.invalidateQueries(...)` 触发 refetch
- `llm_chunk`（payload: `{ call_id, sequence, delta }`）→ Writer 流式输出
- `chapter.status_changed`（payload: `{ chapter_id, status, draft_substate }`）→ 多 tab 同步章节状态
- `task_progress`（payload: `{ task_id, percent, stage }`）→ Reviewer / GraphBuilder 进度

每个项目工作台开一个 SSE 长连接（`project_events`），与 LLM 流式 SSE（`llm_stream`）独立 channel。

LLM provider 的上游 SSE 只由 Gateway 消费；Gateway 用 transport-neutral observer 把实时 delta 交给
Writer / API，HTTP 层再分配从 1 开始的 wire `sequence`。客户端断开只 detach 下游订阅，后台继续生成、
计量和落盘。M1 不把正文 chunk 写入 EventStore，也不提供 chunk 重放；刷新读取章节最终状态。
正式生成期间作者确认的章节安排优先，冲突时暂停旧任务，Git 已写时保留对账证据，见[生成接口 §7.5](backend/api/m1-api-contract.md#75-chapters--draft--versions)。

浏览器侧同样分层：typed client 完成 POST SSE 握手与非 2xx `ApiError`；纯 parser 只把 byte stream 变成 typed chunk；纯 Writer
reducer 才处理 sequence / usage / terminal / partial preview；feature hook 最后消费 reducer effect 做 refetch 与页面收敛。parser
不得写 query cache，reducer 不拥有网络重试，transport 也不得解释 Writer 业务终态。直接契约见
`frontend/m1-frontend-contract.md §9`。

#### 10.8.3 章节正文编辑与版本管理

> **完整规约已拆出**：详见 `docs/frontend/editor-and-author-mode.md`
>
> 摘要：
> - [审核决定 D1–D3](frontend/m1-frontend-contract.md)要求取得同章独占权、成功读取正式正文并核对最新报告。通过 A 可保留工作稿 B。
> - [作者编辑 D4–D7](frontend/editor-and-author-mode.md)保留未修改原文，提供草稿逐行对比。超过 50 万字符仅可阅读正文。
> - [三层保护](backend/data/eventstore-spec.md)区分本机工作副本与最近发布备份、服务端单份草稿和 Git 正式版本。发布须先同步，回退与审核决定保留草稿。
> - [跨设备并发](cross-cutting/concurrency-w-plus.md)核对三项版本与原始依据。来源未知或仅章节版本号变化也须重新确认。
> - [D8 协调升级](cross-cutting/deployment-and-operations.md)先停写。接口与数据模型增量见 [#329](https://github.com/lyty1997/Narrative-Maestro/issues/329)。

#### 10.8.4 Phase 2 演进

> 详见 `docs/frontend/editor-and-author-mode.md::Phase 2 演进`

### 10.9 PWA 离线支持

> **完整规约已拆出**：详见 `docs/frontend/pwa-offline.md`
>
> 摘要（6 子节）：
> - **§1 离线支持的能力范围** — 仅 USER_REVIEW 编辑 + 灵感记录 + 只读浏览；不支持新建 / LLM / 图谱编辑
> - **§2 技术栈** — next-pwa + Workbox + IndexedDB（Dexie.js）+ Service Worker + Background Sync API
> - **§3 同步流程** — 网络恢复后遍历 pending_sync 队列按顺序 PATCH L2，幂等保证
> - **§4 与 `frontend/editor-and-author-mode.md` 三层保护协同** — 离线编辑写 IndexedDB pending_sync + L1 localStorage
> - **§5 边界与 Phase 2 演进** — Phase 2 加 CRDT 多端实时合并 + 离线 LLM 队列
> - **§6 灵感离线编辑合并策略** — append-only + 服务端权威时间 + revision 冲突处理，不做复杂手动合并 UI

### 10.10 i18n 系统级策略

> **完整规约已拆出**：详见 `docs/cross-cutting/i18n-and-error-codes.md`
>
> 2026-05-11 业务优先修订：M1 不再预埋完整 i18n 框架。保留稳定错误码与 zh-CN 文案常量；`LanguageProvider`、`TranslationKey` 类型驱动、ESLint 禁中文规则与 locale 切换 UI 后移。

## 11. 模型接入与成本策略

本节定义系统级原则，具体调用链路、流式协议、重试纠错、兜底恢复链、路由表、BYOK 集成、成本监控等完整规约见 `docs/backend/services/llm-gateway-spec.md`。

### 11.1 多模型接入原则

- **Phase 1 LLM 范围（中文优化优先）**：DeepSeek（V3 / R1）+ Moonshot Kimi（v1-8k / 32k / 128k）+ 智谱 GLM（4 / 4-flash / 4-plus）。**主流目标用户为中文创作者**——这三家在中文叙事质量、价格、合规适配上是最优组合
- **Anthropic Claude 留 Phase 2**：Phase 1 不接 Claude（成本不可控、对中文创作非必要、合规审批麻烦）；Phase 2 视用户反馈再评估
- **Gateway 内部使用 TypeScript 原生 OpenAI-compatible ProviderAdapter** 作为多 provider 适配层：DeepSeek / Kimi / GLM / New API 类中转站都支持或基本兼容 OpenAI Chat Completions + stream；Gateway 通过原生 `fetch` 统一 SSE chunk、usage、错误映射、超时和 abort。LiteLLM TS SDK 不作为依赖；LiteLLM Proxy 可作为后续外部 provider adapter 预留
- **M1 模型接入。** 开发与 CI 默认模拟，隔离网页仅在实际试用获准后使用 `deepseek-flash`。以[网关 §10](backend/services/llm-gateway-spec.md)记录实际模型和价格身份，执行前先过[费用保护](cross-cutting/quota-billing.md)。
- **统一走平台 key 池**：所有 LLM 调用经平台维护的 key 池（DeepSeek / Kimi / GLM 官方 + 中转站），通过路由表 + 健康度管理保证稳定；用户层不暴露 BYOK 配置——避免不稳定 key 影响体验 + 调用流量集中便于商业化结算
- **BYOK 仅运维内部使用**：BYOK 作为平台 admin 配置 key 池中多渠道凭证的内部能力保留，不暴露给最终用户。Phase 2 视产品需要再考虑对高级用户开放
- **统一走 LLM Gateway**：所有 Agent 的 LLM 调用都经 Gateway；接口契约由本系统定义，provider adapter / fetch / 可选 LiteLLM Proxy 都是内部实现细节

### 11.2 模型路由（默认 + 用户覆盖）

Phase 1 采用"系统默认路由表 + 用户按 `task_kind` 全局覆盖"的混合方案：

- **默认路由**：内置一张 `task_kind → model` 表（详见 `backend/services/llm-gateway-spec.md §6.2`）
- **用户覆盖**：项目设置里允许用户按 task_kind 全局覆盖默认路由
- **降级开关**：用户可控（默认开启除 `writer_chapter_draft` 外的所有任务降级），见 §11.4

不开放粒度过细的覆盖（按 Agent / 按单次调用）—— UI 复杂度爆炸且使用率低，留 Phase 2 评估。

### 11.3 轻重模型任务分层

Phase 1 默认按下表分层（详细路由表见 `backend/services/llm-gateway-spec.md §6.2`）：

- **重模型**：
  - `writer_chapter_draft` → **kimi-128k**（长文创作 + 超长上下文，Kimi 在中文叙事流畅度上有优势）
  - `reviewer_structural` → **deepseek-reasoner**（R1 推理强 + 价格友好，结构层 6 维 + pending 增量审核）
  - `director_verify` → **deepseek-reasoner**（独立核验需复杂推理 + 反质询）
  - `import_analysis` → **kimi-128k**（多文档语义解析 + 长上下文）
- **中模型**：
  - `reviewer_textual` → **deepseek-chat**（V3，文本层 3 维判断）
  - `graphbuilder_extract`（节点段）→ **deepseek-chat**（多类型结构化输出，schema 严格）
  - `director_translate` → **deepseek-chat**（归纳 + 用户对话风格）
  - 主归属推断 → **glm-4**（语义对照，GLM 在中文实体识别上稳定）
- **轻模型**：
  - `graphbuilder_extract`（关系段）→ **glm-4-flash**（关系层规模小、模式清晰，flash 价格极低）
  - Story Arc 摘要 → **glm-4-flash**
  - 节奏度量解释 → **glm-4-flash**
- **扩展点**：
  - `extension_stylist` → **deepseek-chat**（文风 polish 默认，用户可在项目设置覆盖为 kimi-32k 等）

分层依据：任务的推理深度、上下文规模、结构化输出复杂度、对中文创作风格的契合度、价格。

### 11.4 成本与可见性策略

- **M1 计量优先**：每次调用必须先写 `llm_usage_events`；`quota_monthly_buckets` 是可重算聚合缓存。
- **展示后移**：前端实时成本浮窗、billing / usage 页面、复杂 80% toast 在内测稳定化阶段补。
- **预警阈值**：M1 先实现项目月度成本上限与用户月度 token 上限的阻塞逻辑；更细用户提示后移。
- **Phase 1 启用家族内自动降级**：
  - DeepSeek：`reasoner` → `chat`（价格更低 + 仍可处理中等复杂度）
  - Kimi：`128k` → `32k` → `8k`（按上下文窗口降级）
  - GLM：`4-plus` → `4` → `4-flash`
  - **不跨家族降级**（避免风格突变 + 计费混乱 + 合规行为不同）
  - `writer_chapter_draft` 默认在禁止降级清单里——章节生成质量影响过大，宁可阻塞等用户决策
  - 降级时响应明确标注 `fallback_path`，前端弹"本次使用降级模型"提示 + 标注「实际计费按降级后模型单价」
  - 用户介入路径（手动换模型 / 跳过 / 稍后重试 / 联系客服）由 `backend/services/llm-gateway-spec.md §5.2 层 5` 承担

### 11.5 计量与限额具体策略

> **完整规约已拆出**：详见 `docs/cross-cutting/quota-billing.md`
>
> 摘要（5 子节）：
> - **§1 核心原则** — `meteredLlmCall` 唯一入口；`llm_usage_events` 是不可变流水；`quota_monthly_buckets` 是可重算缓存
> - **§2 Token 计费粒度**。未命中、缓存命中、输出分别按当期价格计量，保留失败时已发生的用量。
> - **§3 月度 reset 与限额** — M1 先做用户月度 token + 项目月度成本
> - **§4 存量保留原则** — 任何上限触发都不删除已生成内容
> - **§5 关联文档** — 数据模型、LLM Gateway 与进度日志

---

## 12. 数据模型概览

Phase 1 的数据落在三类存储上：**PostgreSQL**（事实 / 半结构化 / 图谱节点与关系）、**Apache AGE 图**（跨实体关系查询，与 PG 在同一实例内）、**每项目独立 git 仓库**（章节正文版本）。以下按存储类型分组说明。

### 12.1 ~ 12.5 数据模型详细 schema

> **完整规约已拆出**：详见 `docs/backend/data/data-model.md`
>
> 摘要：
> - **§1 PostgreSQL 表结构**（认证表 + 业务表 + RLS policy + tenant_id 全局约束）
>   - 1.0 身份与多租户表：users / accounts / sessions / verification_tokens / tenants / tenant_members / llm_usage_events / quota_monthly_buckets / extension_agent_configs
>   - 1.1 项目与结构性实体：projects / outlines / volumes / rules / chapters / plotlines / story_arcs / conversations / conversation_messages / inspirations
>   - 1.2 知识图谱节点事实表（10 类实体一一独立表）
>   - 1.3 证据链 / pending / 事件溯源 / 快照：graph_pending_patches / event_store / snapshots / review_reports
>   - 1.4 其它支撑表：story_arcs / conversations / conversation_messages / inspirations
> - **§2 Apache AGE 图 schema** — 节点标签 + 边定义 + 与 PG 事实表 ID 互引
> - **§3 Git 仓库布局** — 每项目一仓库（gitea-internal/<tenant_uuid>/<project_uuid>.git）
> - **§4 实体关系 ERD** — PlantUML 图
> - **§5 建模原则** — 一对多独立表 + JSONB 半结构化字段 + 证据指针 evidence_ref
>
> **M1 Repository / 事务 / 请求管线手册**：详见 `docs/backend/data/repository-and-transaction-contract.md`。该文档定义 M1.A.05 / M1.A.06 编码边界，包括 `withTenantTransaction`、RLS session、Repository interface、Hono middleware 顺序、幂等 Unit of Work、service facade 与集成测试矩阵。

M1 持久幂等的 `OperationType` 闭集不再由某个业务纵切“先触碰者”维护：唯一物理 owner 是
`packages/shared/src/idempotency.ts::OPERATION_TYPES`，#192 独立验收后由 #164/#196/#198/#204 消费。PG `operation_type` 继续用
`text + shape CHECK` 支持向前演进，shared schema 才是当前应用语义 allowlist；Outline/Draft/Review 等 feature 只拥有自身 DTO/error，
不得复制或顺手扩全局 operation union。精确 13 项清单见 `backend/data/repository-and-transaction-contract.md §8`。

### 12.6 Git 仓库治理

> **完整规约已拆出**：详见 `docs/cross-cutting/git-governance.md`
>
> 摘要（7 子节）：
> - **§1 仓库 lifecycle** — POST /projects 同步建仓 + uuid 命名 + 不随项目改名
> - **§2 分支与 commit 规约** — Phase 1 仅 main 分支；commit message `[source] action: subject`（5 source × 5 action）
> - **§3 tag 规约** — 系统自动打（章节 APPROVED + 卷 COMPLETED），用户不可见
> - **§4 写入权限与用户访问** — 服务端唯一写入方；用户不能 push；不暴露 access token
> - **§5 容量与 git 维护** — git gc / pack 策略
> - **§6 备份策略** — 每日 git bundle 增量 + 每周 git clone --mirror 全量；RPO 24h / RTO 4h
> - **§7 仓库异常修复** — 受损 / 误删 / 容量爆 三类应急流程

## 13. 与专项文档的映射关系

文档体系按 **前后端分离 / 层级分离 / 模块分离** 三个维度组织。本架构文档保持系统级总设计地位；具体规约下沉到对应模块 / 横切 / 数据层文档。

### 13.1 顶层文档（`docs/`）

- `phase1-scope.md` — Phase 1 范围硬边界（要做 / 不做 / 留 Phase 2）
- `implementation-plan.md` — Phase 1 实施路线图（M1 任务粒度 + M2-M5 PoR + sprint 模板）
- `archive/design-discussions.md` — 历史讨论归档
- `archive/progress.md` — 进度日志

### 13.2 后端（`docs/backend/`）

**Agent 智能层**（`docs/backend/agents/`）：
- `director-spec.md` — 引导策略 + guidance_level / auto_advance + 模板推荐 + 独立核验
- `writer-spec.md` — 输入上下文 + 流式生成 + 暂停恢复 + 改写
- `reviewer-spec.md` — 9 维分层两轮（textual + structural）+ 证据链报告 + 阻塞规则
- `graphbuilder-spec.md` — 抽取职责（10 类节点）+ 规则化对齐（4 档）+ pending patch
- `stylist-spec.md` — 文风层 polish + 可插拔扩展框架规约 + F1/F2 失败兜底 + 熔断器

**平台服务层**（`docs/backend/services/`）：
- `context-orchestrator-spec.md` — 装配 / 证据指针解析 / token 预算 / Layer A/B/C 治理
- `auto-review-spec.md` — M1 自动审核 durable intent / Coordinator 恢复 / 作者创作意图 / 冻结 Rule basis
- `llm-gateway-spec.md` — 流式 SSE / 五层兜底 / 路由表 / Provider 池 / Token 监控

**数据层**（`docs/backend/data/`）：
- `eventstore-spec.md` — 完整 schema（含 tenant_id / kind_version / actor_id / trace_id）+ 40+ 事件 kind 命名空间目录 + Schema 演进 + 跨存储一致性
- `data-model.md` — PostgreSQL 业务表 + Apache AGE 图 schema + Git 仓库布局 + ERD + 建模原则
- `repository-and-transaction-contract.md` — M1 Repository / 事务 / RLS session / Hono 请求管线 / 幂等 Unit of Work 编码手册

### 13.3 前端（`docs/frontend/`）

- `m1-frontend-contract.md` — M1 路由 / 模块 / API client / React Query key / SSE / 错误与冲突处理
- `editor-and-author-mode.md` — TipTap 编辑器 + 三层草稿保护（L1/L2/L3）+ A1-A6 决议
- `pwa-offline.md` — PWA 离线 + IndexedDB pending_sync + 灵感离线合并

> 前端产品级信息架构保留在本文件 §10；M1 编码级路由 / API client / 缓存 / SSE / 错误处理以 `docs/frontend/m1-frontend-contract.md` 为准。

### 13.4 横切关注点（`docs/cross-cutting/`）

跨前后端、跨模块的统一规约：

- `concurrency-w-plus.md` — W+ 并发方案（4 张表 revision 行级乐观锁 + git fast-forward）
- `content-safety.md` — 4 层内容合规防御（L1-L4）+ ContentSafetyService（Aho-Corasick）
- `quota-billing.md` — 计量与限额（4 类 token 系数 / 4 类配额 / 内测期占位）
- `security-boundary.md` — 认证/session/CSRF/cookie、单账号跨 tab epoch 与网络信任边界
- `git-governance.md` — Gitea 治理（lifecycle / commit / tag / 备份 RPO 24h / RTO 4h）
- `i18n-and-error-codes.md` — i18n 类型驱动 + 全栈错误码契约（堵住业务/API 层 + 后端 detail 两个架构裂缝）

### 13.5 维护原则

- **架构层只保留指针 + 摘要**，避免内容重复
- **每份专项 spec 顶部声明真相源** + 与 architecture 的关联章节
- **跨文档引用用相对路径**（同目录直接 `xxx.md`，跨目录 `../target/xxx.md`）
- **新决议落地原则**：先改对应 spec（真相源），再回 architecture 同步摘要 + progress 追加时间线
