<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Narrative Maestro — Phase 1 交付范围（Scope）》的设计内容、约束与维护边界。
-->

# Narrative Maestro — Phase 1 交付范围（Scope）

> 版本：v1.0 | 日期：2026-04-25 | 状态：已确认（用户决议落地）
>
> 本文档是 Phase 1 编码阶段的**硬边界**——任何加 feature、改范围都必须先更新本文档。

---

## 0. 文档定位

本文档汇总 Phase 1 的全部决策——**要做什么 / 明确不做 / 留 Phase 2**——作为：

- 编码阶段的范围裁定基准
- 内测期 PMF 验证的对照清单
- Phase 2 优先级排序的输入

**本文档不取代专项 spec**：架构细节去 `architecture.md`；Agent 行为去对应 `*-spec.md`。本文档是范围与里程碑的单一真相源。

---

## 1. 产品形态与目标

### 1.1 形态

**SaaS 优先**——内测期面向邀请用户开放；后续做收费 / 订阅 / 双轨定价测试。

**一个账号、一位作者、同一时间至多一部在创作品。** 不同用户可以同时写各自的书。作品归属和访问权限由服务端核实，正文、历史、图谱、草稿、索引、任务与用量均按用户隔离。M1 以单作者单书验收，M2 落实在创数量与完结规则。账号级灵感不占用在创名额。

**为什么 SaaS 优先**：
- 商业化路径完整
- 集中收集用户行为数据为 Phase 2 决策提供依据
- SaaS → 单机版的迁移成本低（已按 tenant 隔离 + 事件溯源；只需关闭 Auth + 多租户层）

### 1.2 内测目标

- **验证 PMF**：用户是否真的用 Narrative Maestro 完成了一部完整作品
- **收集真实使用模式**：哪些功能被高频使用 / 哪些被忽略 / 在哪一步用户流失
- **打磨核心流程**：INSPIRATION → OUTLINE → KNOWLEDGE_GRAPH → WRITING → APPROVED 的端到端流畅度
- **校准成本模型**：粗略生成大纲 + 细纲 + 单章的 token 消耗，为收费定价提供依据

### 1.3 不做的事

- ❌ 上线即收费（先免费收集用户数据，定价测试在 MVP 后）
- ❌ 多人协作编辑
- ❌ 移动端 native app（PWA 离线已 Phase 1，详见 §5.17）
- ❌ M1 预埋完整 i18n 框架（先用 zh-CN 常量与稳定错误码；多语言与类型驱动 i18n 验证后再补，详见 §5.19）
- ❌ Anthropic Claude 接入（Phase 1 仅中文优化模型 DeepSeek / Kimi / GLM；Claude 留 Phase 2 评估）
- ❌ M1 自研公开注册 / OAuth / 支付 / 订阅框架（M1 只用后端自管 dev session 打通真实 cookie/CSRF；NextAuth/Auth.js OAuth 与收费能力后移）

### 1.4 业务优先实施原则（2026-05-11 修订）

Phase 1 编码顺序调整为：先把**改动代价最高的业务地基**固定住，再接成熟 SaaS 能力，最后补验证后才需要的工程化能力。

**第一层：第一天必须做对**
- 数据库 schema：用户、租户、作品、章节、版本、LLM 用量流水、月度配额桶。
- 用量计费埋点：所有 LLM 调用必须经过 `meteredLlmCall`，记录 token / 成本 / provider / model / task_kind / trace_id。
- 多租户基础隔离：所有业务表从第一版带 `tenant_id`；业务代码必须显式传 `TenantContext = { tenantId, userId }`。

**第二层：成熟方案直接接**
- M1 登录只用 Hono `AuthService` + PostgreSQL session 接受环境变量 dev credentials，不自研公开密码、邮箱验证或找回；NextAuth/Auth.js OAuth 留 Phase 2。
- 支付后续如需接入，微信支付 / 支付宝直接用官方 SDK，不做通用 Payment Gateway 抽象。
- 订阅计费 Phase 1 不接 Stripe；先用数据库月度 period + reset 逻辑记录配额与成本。

**第三层：验证后再补**
- 多语言 i18n、完整 RBAC、管理后台、完善监控告警、完整自动化测试体系、复杂 CI/CD 与完整运维面板后移。

---

## 2. 端到端流程切分

Phase 1 按**端到端流程**切里程碑（不按"功能完整度"切）——每个里程碑都能跑通完整 INSPIRATION → APPROVED 闭环，只是覆盖度递进。

### M1：新书创作和已有作品迁入

作者能在网页里从灵感写到第一章定稿，也能迁入已有长篇，继续手写或请 Director 协助。两条路径都在隔离的本地网页实际登录、创作并核对模型用量。费用保护独立验收，公开登录与限流监控另在对外开放前把关。真实调用须先确认独立材料和费用上限。详见[实施路线 §4.5](implementation-plan.md)及 [M1 总项 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72)。

**作者对剧情有最终决定权。** 可以改变设定、放弃伏笔、拒绝建议或明确接受偏离。保留作者决定，相同依据下不重复打扰。AI 发现剧情分歧时可说明后果、提出调整，但不能以此限制手写、保存或自主定稿。主线顺序检查与 M2 受影响 AI 续写的恢复条件分别适用。

| 场景 | M1 必须交付 |
|---|---|
| 模型接入前协作 | [本机 CLI #348](backend/services/agent-tools-spec.md)由当前助手主动调用，检索授权书目、读取所选材料，由 Codex 或其子代理接管 Director，多轮讨论与网页共享主会话历史。候选和审阅意见由网页核对。开发联调用独立样书。作者明确采纳才改工作稿。不能自动调起第三方客户端或追加平台费用。 |
| 外部助手接入（#348，M1 主入口已确认，周期修订已确认） | Windows 与 Linux [原生程序](backend/services/agent-tools-spec.md#按书共享委托与租户隔离) 安装一次，MCP 为主要业务入口，Skill 多选和后装。验 Windows 原生及 Linux 交叉构建、Antigravity 自然发现、Codex 复用、自建写作机 [auth 配对](backend/services/agent-tools-spec.md#用-auth-登录写作机)、同书跨助手分次与重启后无感调用、跨书与跨租户拒绝、版本一致性、逐条自报来源、按书指定截止、本人延长与主动结束。保留前台。公网登录和团队协作另验 |
| 外部创作闭环（#348，M1 已确认设计） | [分阶段交付](implementation-plan.md#三次可安装交付)。M1a 交 MCP、授权及双宿主实测。M1b 由 Director 明确任务，Writer 起草，可选 Stylist 润色，GraphBuilder 完成本轮候选，Reviewer 同书独占审核结束后 Director 汇总，作者决定。M1c 交逐项采纳、正式事实及下章读回。 | Windows 增量已确认，M1a 要求普通用户从双击安装、配对到 Windows 浏览器使用[完整已有 Web 工作台](frontend/m1-frontend-contract.md#windows-跨机工作台验收)、本人批准及首次 MCP 调用全程零终端。配对后不切回 Linux。自部署采用 Windows 本地网关和 SSH 专用通道，无需用户提供域名或证书。云端开发测试不计入本次签收。完整图谱可视化保留在 M2。轻量托盘可退出，MCP 独立运行。
| 开始和接手 | [Director 陪写与手写](frontend/director-and-author.md)。讨论能直接产出可编辑大纲和分章细纲，也能从空白保存手稿。写到一半可随时换方式。 |
| 退回修改与恢复 | 用作者听得懂的话指出改哪里，不加解锁步骤。[三类材料历史](frontend/editor-and-author-mode.md)支持每日首尾和有变化时每 15 分钟留稿，阶段稿 30 天、主动留稿长期可恢复。保留准确确认版和待整理范围。 |
| 规划及预写 | 支持[渐进式规划](frontend/director-and-author.md)。预写随大纲或细纲走，正文改变可反向提议调整。 |
| 编排和定稿 | [章节编排与定稿](frontend/editor-and-author-mode.md)覆盖两种编号、跨卷移动、独立篇章、自由跳写、按顺序定稿。作者可不调模型直接定稿，也可请 AI 审阅后决定。审核中继续写、保存、定稿，并可主动停止指定审核。 |
| 迁入和续写 | [Director §5](backend/agents/director-spec.md)规定五类 Markdown 与 TXT 迁入、分卷和半章、批量确认、缺章摘要、全量阅读、带出处档案与冲突裁决、按版本从前卷取材。已选章节的新定稿沿用阅读授权，新增材料另选。 |
| 导出 | [创作资料导出](frontend/editor-and-author-mode.md)提供 Markdown 和 TXT、最新工作稿、已定稿版本及分开保存两者的创作资料包。 |
| 正式前情 | 只有作者明确批准且仍是当前有效版本的正文可作正式前情。另存、留历史、送审和收到报告都沿用旧定稿，作者明确用新版定稿才切换。旧数据已换版但未批准时保留缺口。半稿只供本章接写。迁入缺章的作者确认摘要单列来源。按写作位置区分未来约束、已发生事实、角色认知、读者已知与推断。 |
| 故障 | 写作进程中断、审核最终失败后能找回已存内容并继续手改。是否再次生成或检查由作者决定。费用未知时停止重发并核对。 |

M1b 起文本审核也必须先核对当前稿的候选图谱。同书其他角色不得与审核重叠。2026-12-16 已确认本轮增量的[接口与错误 §10](backend/api/m1-api-contract.md)、[存储 §8](backend/data/data-model.md)、[审核与恢复 §11](backend/services/auto-review-spec.md)和[费用保护 §3.1](cross-cutting/quota-billing.md)，实施与验收分别跟踪。按 [#348 增量](implementation-plan.md#348-m1-增补验收)，M1 增加外部章节候选、正式事实存储及有界查询。内置全类型抽取、结构审核、可视化时间线、场景卡片及全书一致性在 M2，内置 Stylist 与账号级灵感集在 M3。后续里程碑的新增契约另行确认。

### M2：长篇一致性、完整审核与作品生命周期

**长篇一致性是硬性验收条件。** 作者在后卷写作时能追溯前卷证据。调整早期章节后，系统从提交后的首次读取起隔离失效依据。图谱页面或九维报告单独通过无法证明续写质量。验收分档及证据见[实施路线 §5](implementation-plan.md)和 [#330](https://github.com/lyty1997/Narrative-Maestro/issues/330)。

- **作品生命周期**。作者可正常完结，也可在任一创作阶段明确提前完结。无需写完、补缺或解决审核问题。完结保留原作身份、历史、手稿及进度，并允许开始下一部。本人没有在创作品时才可显式重新激活原作。重新激活时，仍有效的定稿和作者决定继续适用，无须整书重签。完结与删除分开，旧窗口、旧任务、未生效请求与消费授权均不得复活。并发新建或激活也不能产生两部在创作品。
- **依据与作者决定**。接续 M1 的准确版本和待整理记录。[GraphBuilder](backend/agents/graphbuilder-spec.md)经授权生成待核候选，仅合并作者明确采纳的内容。自主定稿和旧作确认可无报告接入。提供只读图谱工作台和多轨时间线，可回到对应原文。跨卷写作、故事弧摘要、两轮九维审核和 Director 独立核验须区分规划、已发生事实、人物所知与推断。保留冲突双方证据。允许用户选择换模型、跳过或稍后重试，跳过不授予批准。
- **场景卡片**。[情节编排与进展确认](frontend/director-and-author.md)在 GraphBuilder、作者确认合并和只读时间线之后交付。作者可继续使用纯文本。卡片可跨章，计划不直接改变正式事实，剧情推演仍归 #314。
- **改稿影响**。暂不重审时只暂停依赖变化事实的 AI 续写，独立段和作者手写继续。沿用原依据继续时，每个受影响且仍取用的源章都须以最新有效全文整章重审并获作者明确批准。勾卡、摘要、自主定稿或恢复旧批准均不能代替。只改显示编号不暂停。调卷、重排、恢复或改变剧情归属时重算可用性，移回不自动解除已触发的暂停。
- **更换续写依据（#339、#340、#342）**。源章删除、改成独立故事等导致其退出本次剧情，首次新读起隔离旧事实。依赖它的部分不能按原任务继续。作者可以明确放弃这部分旧计划，选定新依据并发起新任务，无须恢复已退出的源章。逐段核对仍需使用的来源，其他仍受影响的源章继续遵守整章重审和批准要求。
  - 交接前保留原进度。确认换任务后同章仍只有一份未完成进度，保留经核实独立段的原文、位置与作者后续手改。只补失去依据的部分。无法核实则保留文字请作者核对，禁止覆盖或整章重写。
  - 旧任务停止新增外呼，自动补写和消费授权不得转移。旧回复迟到不能写回或计入新任务，原尝试单独对账。新任务默认手动。只改卡片计划也须核对依据及授权，见[场景卡片](frontend/director-and-author.md)。
- **续写进度**。每章仅一份未完成进度，独立于手稿，已完成段和待核实位置不设过期。关页后重新核对版本，仅补仍缺的段落。同章串行，其他章节可独立执行。交付核实成功或作者主动放弃后才清理。空间紧张先停新增 AI 暂存，保护手稿和正式保存，已有进度仍可读、按原条件交付或放弃。具体容量待测。多分支剧情推演归 [#314](https://github.com/lyty1997/Narrative-Maestro/issues/314)。
- **补写费用**。默认手动。本次任务开始时作者可主动选择批准后自动补写，从勾选起最长 24 小时，单任务累计最多 ¥2，可调低。包括补写、相关编排、抽取、审核、工具和重试。到期、预算不足、撤销、完结、权限变化、改计划或再改源章均停止自动补写。请求结果或扣费不明时保留原尝试和费用待核记录，避免自动重发。作者知悉风险并明确确认后才可另试一次。此上限与评测经费分开。


### M3：扩展 Agent、Stylist 与账号级灵感集

**新增**：
- 可插拔扩展 Agent 框架（Extension Registry）
- Stylist 注册到 `post_draft` 扩展点
- 项目设置面板含 Stylist 启用 + 模型选择
- 五层兜底恢复链完整实现
- [账号级灵感集](frontend/pwa-offline.md)支持手机即时记录、离线保存、跨设备同步、分类、标签、搜索、归档和选择素材用于作品。与 M1 作品内讨论分开。

作者可把尚未决定归属的创意留给未来作品。[外部协作 #348](architecture.md)已列入 M1。可选常驻服务 #349 单独跟踪，未列入 M3 必交范围。

### M4：扩展导入格式与移动端审阅

**新增**：
- 在 M1 已有 Markdown 和 TXT 迁入基础上扩展 DOCX 和完整导入分析流程。
- GraphBuilder 导入语义重建
- 移动端章节阅读、审核报告和 Director 决策，复用 M3 灵感集
- 项目操作日志页

**目标**：覆盖既有作者迁入 + 随时随地交互

### M5：成本与运维齐备

**新增**：
- 完整成本监控（实时浮窗 + 聚合视图 + 月度预警）
- Quota Service 用量限额
- PostHog 埋点接入
- Prometheus + Grafana 运维监控
- 数据备份（PG dump + git 增量 → 对象存储）
- 项目恢复包（含版本历史和结构化数据）及 DOCX 导出。
- CI/CD（GitHub Actions）

**目标**：进入内测就绪状态

---

## 3. Agent 编排（4 核心 + N 扩展）

| 层 | 包含 |
|---|---|
| **4 核心 Agent**（不可禁用，固定参与每章流程） | Director / Writer / Reviewer / GraphBuilder |
| **N 可插拔扩展 Agent**（用户可启用 / 禁用 / 选模型） | Phase 1 仅 Stylist（注册到 post_draft 扩展点） |

**扩展点清单**（5 个扩展点的抽象基类 + 执行管线 Phase 1 全建；仅 `post_draft` 注册具体实例，其他 4 个 noop 通过）：

- `pre_draft`：管线已建，无实例（noop 通过）
- **`post_draft`**：管线已建，**Stylist 注册**
- `pre_review`：管线已建，无实例（noop 通过）
- `post_approval`：管线已建，无实例（noop 通过）
- `pre_export`：管线已建，无实例（noop 通过）

详细行为规约见 `stylist-spec.md`。

---

## 4. 技术栈与基础设施

### 4.1 后端

- **语言**：TypeScript
- **框架**：Hono（M1 只做薄业务 API；核心逻辑先沉到 `packages/core`，避免先造服务框架）
- **存储**：PostgreSQL + JSONB + Apache AGE + Valkey
- **图谱**：AGE 在 PG 内承担多跳查询
- **章节正文**：Gitea（Apache 2.0）每项目一仓库
- **事件溯源**：EventStore（PG 表 + 按需快照）
- **多租户隔离**：行级 RLS + ORM Repository 双重防御
- **鉴权**：M1 后端自管 dev-only PostgreSQL session；Phase 2 才接 NextAuth/Auth.js OAuth。项目内租户隔离、作品权限和计量归属由业务表控制

### 4.2 前端

- **框架**：React + Next.js (App Router)
- **状态**：Zustand（UI 状态）+ React Query / TanStack Query（服务端状态缓存 + 乐观更新 + 失败回滚）
- **样式**：Tailwind CSS
- **图谱可视化**：sigma.js + graphology（WebGL 渲染 + 前端图数据结构；M2 先做静态力导向图、节点点击、邻居高亮、搜索定位、回跳大纲/章节，不做用户手动画图编辑）
- **章节正文编辑器**：TipTap（基于 ProseMirror，WYSIWYG markdown，类 Word 体验，详见 `frontend/editor-and-author-mode.md`）
- **PWA 离线**：next-pwa（应用 shell）+ Workbox（缓存策略）+ IndexedDB（用 Dexie.js 封装大体量数据、本地 schema、索引查询和 pending_sync 队列）+ Service Worker + Background Sync API；覆盖高铁 / 航班创作场景（详见 `frontend/pwa-offline.md`）
- **i18n**：M1 暂不做完整 i18n 框架；保留稳定错误码与 zh-CN 文案常量，多语言和类型驱动翻译系统验证后再补（详见 §5.19）
- **桌面优先**；移动端响应式最低限度 + 灵感记录 + review 决策

### 4.3 LLM 接入

- **Phase 1 中文优化优先**：DeepSeek（V3 / R1）+ Moonshot Kimi（v1-8k / 32k / 128k）+ 智谱 GLM（4 / 4-flash / 4-plus）
- **Anthropic Claude 留 Phase 2**：Phase 1 不接 Claude（成本高 + 中文场景非首选）
- **Gateway 内部用 TypeScript 原生 OpenAI-compatible adapter + fetch 适配**：统一走 OpenAI Chat Completions 兼容协议，封装多 provider 差异；LiteLLM TS SDK 不作为依赖，LiteLLM Proxy 仅作为后续可选外部 adapter 预留
- **统一走平台 key 池**（DeepSeek / Kimi / GLM 官方 + 中转站健康度路由）
- **BYOK 仅运维内部使用**，不暴露给最终用户
- **流式 SSE + 五层兜底恢复**（家族内降级：DeepSeek reasoner→chat / Kimi 128k→32k→8k / GLM plus→4→flash）

### 4.4 运维

- **CI/CD**：GitHub Actions（PR → lint+tsc+测试；merge 自动部署 staging；prod 手动）
- **环境**：Phase 1 仅 staging 一套（内测期）
- **数据库 migration**：自动 + 失败回滚 + 写 EventStore
- **部署**：Phase 1 docker-compose；K8s 留实现阶段
- **监控**：M1 先保证 LLM 用量流水可重算；Prometheus + Grafana 完整告警后移到内测稳定化阶段
- **埋点**：PostHog 自托管（数据完全在手 + 国内访问稳定）
- **备份**：PG 每日 pg_dump + 每周全量；Gitea 每日 `git bundle` 增量 + 每周 `git clone --mirror` 全量；上传对象存储；RPO 24h / RTO 4h（详见 `cross-cutting/git-governance.md §6`）
- **Gitea 隔离**：dev / staging / prod 各独立 Gitea 实例；通过 `GITEA_BASE_URL` 环境变量配置；数据不跨环境拷贝
- **Gitea HA**：Phase 1 单实例 + 备份兜底（docker-compose）；Phase 2 上线前评估主备方案

---

## 5. 已确定要做的需求（按端到端流程组织）

### 5.1 用户与租户

- [x] M1 dev 登录 / Session：Hono 后端自管 PostgreSQL session，不开放注册或账号热切换；有效 session 不能被 login 覆盖，切换必须全局 logout。NextAuth/Auth.js OAuth 留 Phase 2
- [x] 多租户行级隔离（tenant_id + RLS + ORM 双重防御）
- [x] 用量埋点与月度配额桶（`llm_usage_events` 不可变流水 + `quota_monthly_buckets` 可重算聚合，详见 §5.18）
- [x] 用户中心后移；M1 只保留当前用户 / 当前租户的最小上下文

### 5.2 项目生命周期

- [x] 项目状态机（INSPIRATION / OUTLINE / RULES / KNOWLEDGE_GRAPH / WRITING / COMPLETED / ONBOARDING / IMPORT_ANALYSIS）
- [x] 章节状态机 6 态 + draft_substate
- [x] guidance_level（话术档位 guided/balanced/autonomous）+ auto_advance（流程开关）正交
- [x] M1 普通项目的 INSPIRATION → OUTLINE 不受 auto_advance 影响，只接受显式用户推进；auto_advance 仅为后续导入路径保留
- [x] 项目模板系统：硬编码 5 个默认模板（玄幻 / 仙侠 / 都市 / 历史穿越 / 现代言情甜宠），不开放编辑
- [x] 项目设置面板：guidance_level / auto_advance / 路由覆盖 / 降级开关 / 成本预警 / 风格偏好 / Stylist 启用 + 模型选择 + 扩展 Agent 注册；M1 不注册入口，完整 Phase 1 由 #180 分批恢复并避免与 M3.C.01 重复

### 5.3 创作前期阶段

- [x] INSPIRATION 阶段：用户与 Director 对话组织灵感
- [x] Director 主线保持持久串行；M1 后端支持从已提交主消息开启一个 ephemeral 只读旁路做检索问答，旁路不回写业务事实；主/旁路切换 UI 留 Track C 后续 issue
- [x] OUTLINE 阶段：用户与 Director 共同确认大纲
- [x] RULES 阶段：世界规则与力量体系定义
- [x] KNOWLEDGE_GRAPH 阶段：图谱搭建（卷结构、plotline、人物、势力）
- [x] IMPORT_ANALYSIS 阶段：导入既有素材 + GraphBuilder 抽取 + 用户确认

### 5.4 章节生成（WRITING 阶段）

- [ ] [Director 组织起草](frontend/director-and-author.md)产出可选候选，保留作者手稿。作者选择送审时才检查所选原件。下方进入 REVIEWING 即自动检查的规则沿用 #162 既有入口。
- [x] Writer 流式 SSE 输出
- [x] M1 状态入口：BACKLOG 首次生成；REVISING / DRAFTING.paused 以新 key/task 完整重生成；streaming 只停止本地接收；
  未知结果沿原 key 对账，失败 partial 不覆盖 durable 正文
- [x] M1 Writer 初稿、author publish/revert 重审都在进入 REVIEWING 的同事务写 durable auto-review request；Reviewer 无人工
  “开始”按钮。重启或重复唤醒按原请求核对，最终失败可见且不无限外呼。#162 不提供无效按钮，恢复设计由 #251 负责，#354 验证作者实际恢复。
- [x] Writer 暂停 / 恢复
- [x] Writer 局部改写 / 整章重写
- [x] 章节细纲消费

### 5.5 文风 polish（可插拔扩展）

- [x] 可插拔扩展 Agent 框架（Extension Registry + 5 扩展点定义）
- [x] Stylist 注册到 `post_draft`
- [x] Stylist 模型选择（项目级粒度，用户在项目设置选）
- [x] 结构对比校验（字数 / 段落 / 实体名 / 段落顺序）
- [x] Stylist 失败兜底（详见 `stylist-spec.md §2.7`）：
  - F1 LLM 调用失败 → Gateway 五层兜底
  - F2 能力校验失败 → 自动收紧参数（preserve_original_strength +1 档 + max_word_change_ratio × 0.5）重试 1 次 → 仍失败用 Writer 原 DRAFT
  - 前端 toast「Stylist polish 校验失败，已使用原 DRAFT 继续」+ billing 标注 `polish_failed: true`（不阻塞主流程，不弹用户介入对话框）
  - 熔断器：本项目内连续 3 次失败（F1+F2 合并计数）→ 自动禁用 + 前端横幅 + 用户手动重启
  - 失败的 polish 调用照常计费（与降级实价计费哲学一致）
- [x] EventStore 事件（新命名规范见 `eventstore-spec.md §4.7` 与 §5）：`stylist.polish_rejected`（reason + retry_attempts）/ `extension.disabled_by_circuit_breaker`

### 5.6 图谱抽取（GraphBuilder）

- [ ] 章节、导入和已确认大纲或分章细纲变更的抽取。M2 补跑规则见 [GraphBuilder §3.1](backend/agents/graphbuilder-spec.md)。不开放手动全量重建。
- [x] 抽取 10 类节点 + 关系层
- [x] prompt 内部按实体类型分段（Phase 2 NARM-5 留口）
- [x] 主归属 plotline 候选推断（规则化标签，不出 LLM 自评置信度）
- [x] 规则化候选对齐（4 档 alignment_status）
- [x] pending patch（单章一大 patch + by_type 分段）
- [x] 证据指针（每条抽取至少 1 条 chapter_paragraph 指针）
- [x] 异常处置（LLM 失败 / schema 不齐 / 对齐冲突过多 / 关系无法解析）

### 5.7 审核（Reviewer）

- [x] 分层两轮（textual 3 维 + structural 6 维 = 9 维）
- [x] consistency 拆 textual / structural 子维度
- [x] 跨章节奏 cross_chapter_signals（structural 轮）
- [x] 规则化 metrics（Context Orchestrator 度量引擎）
- [x] 证据链报告（evidence_refs + metrics + baseline_ref + reasoning_summary）
- [x] 报告持久化到 review_reports 表
- [x] 一次审核 = 一次任务（Layer C 任务边界），两轮共享 task_id
- [x] 两轮对 Director 透明（合并为一份 ReviewReport）
- [x] 审核成功统一 `REVIEWING → USER_REVIEW`；Reviewer conclusion / severity 只形成报告建议，不直接写三个用户终态

### 5.8 Director 转译与决策

- [x] 归纳转译（report_id 懒加载）
- [x] 独立核验（resolveEvidence + computeMetrics + 反质询）
- [x] 熔断器（连续 N 次矛盾 → 用户介入）
- [x] 节奏聚合转译（含规则化独立度量）
- [x] 阻塞性问题用户介入路径
- [x] 用户通过独立、显式、幂等且校验章节 revision + report 身份的决策进入 `APPROVED / REVISING / BLOCKED`

### 5.9 上下文管理（Context Orchestrator）

- [x] 装配接口（assemble / resolveEvidence / computeMetrics / Arc 摘要）
- [x] Agent 差异化裁剪（含 Stylist + 扩展 Agent）
- [x] Layer A 装配齿轮（4 档预算降级 + 永不降级项）
- [x] Layer B 运行齿轮（B-1 工具结果预算 / B-2 折旧 / B-3 按类型折叠 / B-4 重型压缩 + 熔断器）
- [x] Layer C 任务边界 + 无状态原则
- [x] 任务内多次装配（共享 task_id）
- [x] Story Arc 摘要（Reviewer 自动标注 + Arc 结束生成 + 中途增量）
- [x] 通用基线（8 项）

### 5.10 版本管理

- [ ] M1 新增 [#351](https://github.com/lyty1997/Narrative-Maestro/issues/351) 三类材料的历史及恢复，下面既有章节接口仅覆盖部分需求。

- [x] 章节正文 git（Gitea 服务，每项目一仓库）
- [x] 结构化数据 EventStore（不可变事件 + cause_event_id）
- [x] git_ref 对齐两套存储
- [x] 按需快照（章节 APPROVED / 卷结束 / 用户手动 / Arc 摘要生成时）
- [x] 版本历史前端页面（list / restore / diff）
- [x] 版本历史 API（薄封装 git）：`GET /chapters/{id}/versions`、`GET /chapters/{id}/versions/{sha}`、`GET /chapters/{id}/diff?base=&head=`、`POST /chapters/{id}/revert`
- [x] 章节作者编辑能力（一等公民）：L1 localStorage 暂存 + L2 服务端草稿字段 + L3 用户主动 commit；同浏览器分区同章独占，跨设备验证三项版本和草稿依据，详见[作者编辑](frontend/editor-and-author-mode.md)
- [x] EventStore 跨存储一致性：PG `idempotency_keys` + `request_hash` + `content_hash` 三层保护（重试不产生重复业务记录或孤立 commit）；后台 reconciler 月度兜底；详见 `eventstore-spec.md §8`
- [x] 章节正文草稿 L1 增强：保留所有未同步草稿 + 同步失败永久保留；独立保留最近一份已确认发布备份，超过 7 天后清理；用户主动导出的 .md 文件不在缓存范围
- [x] EventStore 完整 schema（含 tenant_id / kind_version / actor_id / trace_id）+ 35+ 事件 kind 命名空间目录 + Schema 演进策略（双向兼容 + versioned deserializer）+ 查询 API；详见 `eventstore-spec.md`
- [x] **Gitea 治理**（git 操作对用户完全不可见）：仓库 lifecycle（POST /projects 同步建 + uuid 命名 + 不随项目改名）/ Phase 1 仅 main 分支 / commit 规约 `[source] action: subject`（5 source × 5 action）/ 自动 tag（章节 APPROVED 与卷 COMPLETED）/ 用户不能 git push / 备份策略（每日 git bundle 增量 + 每周全量；RPO 24h / RTO 4h）/ Phase 1 单实例 + 备份兜底；详见 `cross-cutting/git-governance.md`

### 5.11 LLM 调用基础设施

- [x] LLM Gateway（同步 + 流式 SSE + sticky session 多实例 + TypeScript 原生 OpenAI-compatible adapter + fetch 适配多 provider）
- [x] 14 项默认模型路由条目（TaskKind + Reviewer 模板 / GraphBuilder 子段 / Orchestrator 内部任务；DeepSeek / Kimi / GLM 三家族 + extension_stylist）
- [x] 9 类错误针对性纠错重试（含 schema 校验失败的主动纠错）
- [x] 五层兜底恢复链（家族内降级，不跨家族）
- [x] 平台官方 key 池（DeepSeek / Kimi / GLM 官方 + 中转站健康度路由）
- [x] BYOK 内部 admin 接口（仅运维使用）
- [x] Token / 成本 / context 容量实时监控
- [x] 项目级月度成本预警（80% 提示，100% 阻塞）
- [x] 模型自动降级（用户可关，writer_chapter_draft 默认禁降）

### 5.12 导入导出

- [ ] M1 按[接口 §10.5](backend/api/m1-api-contract.md)交付 [Markdown / TXT 迁入](backend/agents/director-spec.md)和[可直接编辑的创作资料包](frontend/editor-and-author-mode.md)。单章 TXT 或 Markdown 直接下载正文，页面显示可另存的建议采纳记录，完整资料包附说明。只保留曾采纳的建议与原稿，不认定文字归属。下方为既有高级导出设计。M4 增加 DOCX 迁入，M5 扩展项目恢复包与 DOCX 导出。
- [ ] Phase 1 格式范围含 Markdown、TXT、DOCX（Phase 2 加 PDF / EPUB）
- [x] 项目整体打包导出：项目目录 + git bundle + JSON 数据 → zip
- [x] **导出全后端 API**：前端只触发 + 下载（详见 `architecture.md §9.5.1`）
  - `POST /chapters/{id}/export?format=md|docx` chunked stream
  - `POST /volumes/{id}/export?format=md|docx&pack=zip` chunked stream
  - `POST /projects/{id}/export?format=zip` SSE 流式（含 git bundle + JSON + meta head）
- [x] AI 生成标识由服务端注入元数据。已提交正文沿用既有内容检查，未定稿与规划材料须另行核对，不能假定已通过提交检查。
- [x] 导出操作按 §11.5 计费规则记 `cost_microunits` + `currency`（Phase 1 内测期不实际收费）

### 5.13 前端展示

- [ ] [Director 组织创作与作者手改](frontend/director-and-author.md)。作者可零输入委托写出完整首章、在对话里共同创作或全程手写。大纲和本章安排可交给 Director，作者界面不暴露内部数据结构。

- [x] 项目工作台
- [x] 故事结构工作台；M1 Outline / Rule revision 409 保留本地快照但禁用 stale 保存，仅在用户明确加载服务端 current 后
  恢复编辑并手工重做，不提供一键覆盖、自动 retry/rebase/merge
- [x] #162 章节编辑器“本章创作意图”侧栏将悬念、伏笔、情节、角色意图按版本保存到 Rule。旧发布入口在依据改变时要求重审，Reviewer 使用冻结快照。正式图谱提升后移 GraphBuilder #185。
- [ ] [自主定稿 #358](frontend/editor-and-author-mode.md)允许作者改动安排或意图后自行核对并直接定稿，标明“本次未送审”。旧报告只供回看。
- [x] 章节审阅区（M1.C.07 D1–D3）。取得同章独占权并成功读取与最新报告匹配的正式版才可决定。通过正式版 A 可保留草稿 B，详见 §5.15
- [x] 知识图谱区（静态可视化，**完全只读**——修改入口在大纲 / 细纲 / 章节正文，详见 `architecture.md §6.0 派生性原则`）
- [x] 审核报告区（折叠面板）
- [x] 时间线工作台
- [x] 导入分析确认页
- [x] 版本历史区；M1 全状态可读 list/read/diff，revert 仅 USER_REVIEW / APPROVED，重审默认开启，换版创建前向提交，已登记同正文可复用，完整保留 L2
- [x] 项目设置面板（M1 后移且直接 URL 404；Phase 1 后续 #180）
- [x] 项目操作日志页（基于 EventStore 渲染时间线）
- [x] 用户中心页
- [x] 成本浮窗（右上角）
- [x] 移动端简化 UI：灵感记录（自由文本，离线本地缓存→联网同步）+ 章节阅读 + 审核报告查看 + 操作日志查看 + 与 Director 交互做 review 决策（通过 / 打回 + 输入修改意见）

### 5.14 并发与一致性（W+ 方案）

- [x] 4 张表加 `revision: int` 字段：`chapters` / `outlines` / `rules` / `plotlines`
- [x] 字段级 PATCH 接口（结构化数据，行级乐观锁，`UPDATE WHERE revision = ?`，冲突返回 409 + 当前行）
- [x] 章节正文走 git fast-forward + base SHA 校验（提交时带 base SHA，与最新不一致即 409）
- [x] 章节作者编辑三层保护：L1 前端 localStorage（每 5 秒节流）+ L2 服务端 `draft_content_temp` 字段（静默 5 秒或 60 秒强制）+ L3 用户主动点"保存版本"才 git commit；详见 `frontend/editor-and-author-mode.md`
- [x] `DRAFTING.streaming` 期间 Valkey 章节级短租约（`nm:v1:lease:chapter-stream:{tenant_id}:{chapter_id}`，PX 30s + 10s 滚动续期，唯一悲观锁场景）
- [x] 冲突 UI（弹窗对比对端最新状态，用户选保留哪份 / 接受对端 / 手动合并）
- [x] EventStore 记录 `before_revision` / `after_revision`（事件示例：`chapter.metadata_updated` / `outline.node_updated` / `plotline.updated` / `rules.updated`）

详见 `cross-cutting/concurrency-w-plus.md`。

### 5.15 章节编辑器 UI（作者编辑模式，A1-A6 决议）

- [ ] 从空白独立写第一稿，随时请 Director 讨论，允许自主定稿。下方保留原编辑入口边界。增量见[章节编排、定稿与手写](frontend/editor-and-author-mode.md)，尚未交付。

- [x] **进入入口**。USER_REVIEW 或 APPROVED 在审阅区右上角显示 `[编辑章节正文]`，其他状态无此入口。每章一份工作稿，审核决定不发布、不删除草稿。继续编辑前核对原始依据。
- [x] **保真与上限**。未修改保留原始字节，实际编辑后允许对支持的 Markdown 规范化。超过 50 万字符只读，不截断。
- [x] **编辑器**：TipTap WYSIWYG markdown（默认隐藏源码，作者只见富文本，类 Word 体验）；顶部工具栏 `[B] [I] [H1▾] [• 列表] [❝ 引用] [↶] [↷]` + `[</> 源码]` toggle（默认关闭）；Ctrl+B / Ctrl+I 等快捷键；Word / Docs 粘贴自动转 markdown；编辑器内置字符级 undo / redo（Ctrl+Z/Y），不与 D4 项目级 undo/redo 决议冲突
- [x] **草稿横幅**：进入章节若 `draft_content_temp ≠ null` 顶部黄色横幅"你有未保存草稿（最后修改于 X / 来自另一台设备）" + `[继续编辑] [丢弃] [对比当前版本]`
- [x] **实时指示器**：编辑器右上角 Google Docs 风格 🟢 已保存到云 / ⚪ 保存中… / 🔴 保存失败 [重试] / 🟡 离线 - 已存本机
- [x] **三按钮**：工具栏右侧 `[保存版本]`（主） / `[丢弃]`（次，二次确认） / `[退出编辑]`（有未保存改动弹三选项弹窗：保存为版本 / 保留草稿稍后再编 / 丢弃改动）
- [x] **保存版本弹窗**：版本备注输入框 + 永久 toggle `[ ] 保存后重新提交审核`（默认 off + 启发式自动勾选 + commit 后重置）
- [x] **逐行对比**。本地高亮正式版与草稿的新增、删除和修改。不提供逐段采纳、多份并行草稿或自动合并。
- [x] **恢复与备份**。同一分区同章单写，跨登录本人确认。核对章节版本、Git 引用、草稿版本和 L2 原始依据。
  版本不符或来源未知先比较再明确选择。独立保留本地工作稿与最近一次发布备份，丢弃工作稿不删除发布备份。
- [x] **状态机过渡**：默认 commit 不改 status；toggle 开启时 USER_REVIEW / APPROVED → REVIEWING

详见 `frontend/editor-and-author-mode.md`。

### 5.16 内容合规与平台责任

- [x] `ContentSafetyService`（普通服务，非 Agent）：核心黑名单 YAML（几十个最高敏感词：未成年人 X / 暴恐 / 政治敏感）+ 同步 `check()` 接口（Aho-Corasick，< 5ms）+ 命中位置返回
- [x] L1 用户输入端：API middleware 调 check，4XX 拒绝 + toast + 输入框高亮回填
- [x] L2 LLM 调用层：依赖各 provider 内置内容过滤（DeepSeek / Kimi / GLM 均有合规要求，国内模型过滤更严），由 `llm-gateway-spec §4.2` 统一错误码承接 + Director 转译
- [x] L3 正文 commit：Writer 自动 commit、用户 publish / revert 均在 Gitea 写前调 check；命中零 git 副作用，并按生成 / 编辑 / 历史回退语境返回不同稳定错误码
- [x] L4 用户举报通道：章节阅读区"举报"按钮 → 邮件 + 运营审核队列
- [x] TipTap 编辑器集成 `content-safety-warning` mark（红色波浪线 + tooltip 显示敏感词分级与类目）
- [x] EventStore 记录 `content_safety.blocked` 事件（含 source / blocked_terms 摘要，不记完整原文）
- [x] AI 生成内容标识见[合规要求](cross-cutting/content-safety.md)。M1 文本导出与后续 DOCX、项目恢复包按各自材料核对。
- [x] 用户协议 / 隐私政策（运营 / 法务承接，工程不参与）— **Phase 1 上线前必须完成**
- [x] 算法备案（运营 / 法务承接）— **P1 阻塞 Phase 1 上线**

详见 `cross-cutting/content-safety.md`。

### 5.17 PWA 离线支持（覆盖高铁 / 航班创作场景）

- [x] **PWA 应用 shell**：next-pwa + Workbox 缓存（HTML / JS / CSS / 字体的 stale-while-revalidate）
- [x] **离线数据缓存**：IndexedDB（Dexie.js 封装）—— 进入项目时预缓存最近 N 章正文 + 大纲 + 角色卡 + 审核报告
- [x] **离线编辑能力**：USER_REVIEW + 编辑一章正文（写入 IndexedDB pending_sync 队列 + L1 localStorage）
- [x] **离线只读能力**：阅读已生成章节、大纲 / 细纲 / 图谱 / 审核报告、灵感记录
- [x] **后台同步**：Service Worker + Background Sync API；网络恢复后遍历 pending_sync 队列按顺序 PATCH L2，幂等保证
- [x] **离线限制**：不支持新建章节 / 跑 LLM / 图谱编辑 / 章节状态切换；尝试时 toast"离线状态，此操作需要网络"
- [x] **离线累积内容的服务端检查**：网络恢复后服务端 ContentSafetyService 检查（§8.9）；拦截走多 tab §10.8.3 A5 冲突弹窗流程
- [ ] **M3 账号级灵感集与离线编辑合并**（详见 `frontend/pwa-offline.md §6`）：服务端权威时间 + revision 冲突处理
  - 多端新增 → 各自独立 INSERT（UUIDv7 客户端生成）
  - UPDATE 冲突 → 不信任客户端时间直接裁决；服务端返回当前版本，默认保留服务端版本，必要时用户确认覆盖；败方写 EventStore `inspiration.update_conflict_discarded` 留痕
  - DELETE + 远端有更新 → 一次性 toast 二选一（`[确认删除]` / `[保留远端]`）
  - 不要求逐字合并。发生冲突时保留可找回的原文，让作者决定如何处理。
- [ ] [灵感同步的字段提案](frontend/pwa-offline.md)随 #347 确认账号归属、版本与同步条件。

详见 `frontend/pwa-offline.md`。

### 5.18 计量与限额（LLM 用量流水 + 月度 reset）

- [x] **唯一入口**：所有 LLM 调用必须走 `meteredLlmCall(input)`；业务代码禁止直接调用 provider SDK / fetch。
- [x] **不可变流水**：每次成功、失败、partial 失败都写 `llm_usage_events`；记录 `tenant_id` / `user_id` / `project_id` / `task_kind` / `provider` / `model_requested` / `model_used` / token / `cost_microunits` / `trace_id`。
- [x] **月度聚合**：`quota_monthly_buckets` 是聚合缓存，不是真相源；可从 `llm_usage_events` 重算。M1 只做月度 reset，不接真实支付。
- [x] **既有 Token 分类计量。** 输入、输出和缓存命中分开统计，成本使用整数 `cost_microunits` 和 `currency`。
  - 中转站 `cost_multiplier` 叠加（详见 `llm-gateway-spec.md §7`）
  - 失败 partial token 仍计入；BYOK Phase 1 不开放给客户（运维内部使用），按官方 API 调用模式收费
- [x] **降级模型计价**：自动降级（家族内 reasoner→chat / 128k→32k→8k / plus→4→flash）按实际执行模型计价（不按用户请求模型）；前端弹「本次使用降级模型，按 X 单价计费」提示
- [ ] [#367](https://github.com/lyty1997/Narrative-Maestro/issues/367) 按实际模型、时段及缓存命中、未命中、输出的独立价格验证费用。见[计量规范 §2–3](cross-cutting/quota-billing.md)。
- [ ] [#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) 验证每次外呼前预留、软提示、硬限和未决费用核对。用户月度输入、输出、项目月度费用和本次明确授权共同约束。项目数和存储仅保留扩展点。
- [x] **存量保留原则**：任何上限触发都不删除已生成内容（章节正文 / 草稿 / 大纲 / 图谱 / 版本历史全保留），仅阻塞"产生新消耗"动作
- [x] **内测期占位数值**（MVP 后真实数据校准）：
  - 用户每月输入 50 万 token，输出 10 万 token。真实试用前另核材料、价格与实际限额。
  - 项目数上限：5 个 / 用户
  - 存储上限：500 MB / 用户
  - 每个项目月度成本上限默认 30 元。该值不代表验收消费授权。
- [x] **EventStore 计量事件**：`cost.threshold_reached`（scope / scope_id / threshold / current）
- [x] **前端展示后移**：M1 不做成本浮窗和 `/billing`；先保证后端流水完整、可查、可重算。

详见 `cross-cutting/quota-billing.md` + `llm-gateway-spec.md §8`。

### 5.19 i18n 系统级策略（验证后补完整框架）

- [x] **M1 保留项**：错误码必须稳定，API 不返回中文错误文案；用户可见中文先由页面常量承载。
- [~] **后移项**：LanguageProvider、`TranslationKey` 类型驱动、ESLint 禁中文规则、完整 locale 文件、locale 切换 UI。
- [x] **理由**：当前优先级是业务 schema、租户隔离和计量口径；i18n 属于可替换上层渲染，不应阻塞 Day 1 业务地基。

详见 `cross-cutting/i18n-and-error-codes.md`。

---

## 6. 明确不做的事项

### 6.1 留 Phase 2 的项

| # | 项目 | Phase 2 对应 issue（如有） |
|---|---|---|
| 1 | 完整 subAgent 拆分 | NARM-1 ~ NARM-7 |
| 2 | Anthropic Claude 接入（Opus / Sonnet / Haiku 家族；Phase 1 仅 DeepSeek / Kimi / GLM） | — |
| 2b | 其他英文家族 LLM（GPT / Gemini） | — |
| 3 | Writer 章节内工具调用 | NARM-15 |
| 4 | 多协作编辑 | — |
| 5 | 模板编辑器 | — |
| 6 | 多语言（完整 i18n 框架、locale 切换 UI、第二语言文件、邮件多 locale） | — |
| 7 | 移动端 native app（iOS / Android 原生壳；PWA 离线已在 Phase 1 §5.17 落地） | — |
| 8 | 移动端语音转文字 | — |
| 9 | 完整 AI 调用 replay（时间线播放器） | — |
| 10 | 高级流式断线 sequence 续传 | — |
| 11 | 多实例消息总线流式路由 | — |
| 12 | 智能成本优化（prompt cache 主动管理） | — |
| 13 | 用户级跨项目预警 | — |
| 14 | 高级用户 BYOK 入口 | — |
| 15 | 离线降级（本地小模型 fallback） | — |
| 16 | 用户自定义扩展 Agent 上传 | — |
| 17 | 跨扩展点串联工作流 | — |
| 18 | 题材模板编辑器 + 自定义题材 | — |
| 19 | 导入 PDF | — |
| 20 | 导出 EPUB / PDF | — |
| 21 | 完整 K8s 部署 | — |
| 22 | OAuth 第三方登录 | — |
| 23 | JWT 鉴权 | — |
| 24 | 收费 / 订阅 / 充值 | — |
| 25 | 付费云内容安全 API（阿里云内容安全 / 腾讯云天御） | — |
| 26 | GDPR / 跨境数据合规 | — |
| 27 | 实时编辑期内容合规检查（节流高亮） | — |
| 28 | AI 生成内容隐式水印（zero-width characters） | — |

### 6.2 完全不做（不在路线图）

- 多模型并行对比（同章不同模型并跑）
- 封面生成
- 复杂社区能力
- 重型发布运营后台
- 平台外部同步（起点 / 番茄 / 晋江发布）
- Stylist Agent 之外的"重写型 Agent"

---

## 7. 关键决策回溯（决策时间线）

| 时间 | 决策 | 关联文档 |
|---|---|---|
| 2026-04-22 | 设计文档 A/D 改造（图文 / 去重 / 自然语言化） | progress.md |
| 2026-04-23 | B/C 决议 11 项落地（PG+AGE+Valkey+Git / 证据链 / 事件溯源 / pending 增量） | progress.md / project_bc_refactor_2026-04-23.md |
| 2026-04-24 | Phase 2 subAgent 改造拆为 NARM-1 ~ NARM-7 | project_phase2_linear_tracker.md |
| 2026-04-24 | 上下文治理三层模型（Layer A/B/C） | project_context_governance_2026-04-24.md |
| 2026-04-24 | Reviewer 分层两轮 + consistency 拆子维度（P0-4） | project_reviewer_two_round_2026-04-24.md |
| 2026-04-25 | GraphBuilder spec + 规则化对齐（P0-1） | project_graphbuilder_spec_2026-04-25.md |
| 2026-04-25 | LLM Gateway spec + 五层兜底（P0-2） | project_llm_gateway_spec_2026-04-25.md |
| 2026-04-25 | SaaS 优先 + BYOK 内部化 | progress.md |
| 2026-04-25 | 4 核心 + N 扩展 Agent 编制 | architecture.md §4.1 |
| 2026-04-25 | Stylist 可插拔扩展 + 项目级模型选择 | stylist-spec.md |
| 2026-04-25 | Phase 1 范围与里程碑（本文档） | phase1-scope.md |
| 2026-04-27 | 跨文档一致性审计 + P0 决策缺口闭环（W+ 并发 / D1-D7+A1-A6 状态同步 / 4 层内容合规 / 图谱完全只读 / TipTap 编辑器） | project_p0_closure_2026-04-27.md |
| 2026-04-27 | P1 决策缺口闭环 4/4：EventStore schema 演进 / Gitea 治理 / 计量与限额具体策略 / Stylist 失败兜底 | project_p1_3_metering_quota_2026-04-27.md / project_p1_4_stylist_failure_2026-04-27.md |
| 2026-04-27 | PWA 离线支持加入 Phase 1 范围（覆盖高铁 / 航班创作场景） | phase1-scope.md §5.17 / architecture.md §10.9 |

---

## 8. 范围变更流程

凡 Phase 1 编码阶段需要：

- **加新 feature**（不在 §5 已确定清单）
- **改技术栈选型**（不在 §4 已确定栈）
- **加新 Agent**（核心或扩展）
- **改里程碑边界**

都必须先**更新本文档**，再开始改代码。变更需要：

1. 写明变更项 + 理由 + 影响评估
2. 与已有决策做 trade-off 对比
3. 用户确认
4. 同步更新对应 spec
5. 更新 progress.md 与 memory

---

## 9. 进度追踪

- **任务排期与每周 sprint** 按 `docs/implementation-plan.md` 跟踪（task 粒度 + 工日估算 + 依赖图 + 风险登记）
- **已发生的进度日志** 见 `docs/archive/progress.md` 的对应章节

**Phase 1 完成定义**：
- M1 ~ M5 全部交付
- 内测用户至少 10 人完成各自项目的端到端流程一遍
- 关键路径无 P0 / P1 bug
- 数据备份与恢复演练通过
- 成本模型有真实数据支撑（不再是估算）
