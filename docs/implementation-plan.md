<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Narrative Maestro — Phase 1 实施路线图》的设计内容、约束与维护边界。
-->

# Narrative Maestro — Phase 1 实施路线图

> 版本：v0.3 | 日期：2026-05-20 | 状态：M1 任务表已按业务地基路线收口
>
> 本文档承接 `phase1-scope.md` 的范围决议，把它落地为**周级 sprint 可执行的任务清单**。范围争议回 `phase1-scope.md` 翻硬边界；编码迭代看本文档。

> ⚠️ **进度真相源以 `archive/progress.md` 为准。** 本文档下方任务勾选（`[ ]` / `[x]`）冻结于路线规划期、可能滞后于实际编码进度（§9.1 周五同步流程未严格执行）——判断「某任务是否已完成」请查 `archive/progress.md` 的时间线条目与 GitHub Issues 状态，勿以此处勾选为准。任务的**范围与顺序**仍以本文档为规划真相源。

> ✅ **设计已确认（2026-08-20）**：#72 / #101–#103 的 Writer、Context、Valkey 与依赖纠偏已获用户明确确认；
> 本批新增 / 修订契约可作为后续实现依据。编码顺序与完成条件仍以各 issue 的依赖关系和 DoD 为准，确认记录与验证证据记入 `archive/progress.md`。

---

## 0. 文档定位

| 维度 | `phase1-scope.md` | 本文档 `implementation-plan.md` |
|---|---|---|
| 职责 | 做什么 / 不做 / 留 Phase 2 的硬边界 | 怎么做 / 谁先谁后 / 多久能完成 |
| 决策粒度 | 模块级（"做用户中心"） | 任务级（"实现项目创建接口 + 租户隔离测试"） |
| 变更频率 | 极低（范围一旦定就不轻易改） | 每周 sprint 收尾 + 周一计划时迭代更新 |
| 主要受众 | 决策方 / PMF 评估 | 编码者 / sprint 计划 |

**维护节奏**：
- **每周一**：sprint 计划会议时检查上周完成项 + 调整本周排期 + 更新风险登记册
- **每个 M 启动前**：把当前 M 的 PoR 粒度细化到任务粒度（参考 §4 M1 粒度模板）
- **遇到范围变更**：先改 `phase1-scope.md`，再回头更新本文档

---

## 0.5 业务优先修订（覆盖旧 M1 后端框架优先路线）

2026-05-11 用户确认：M1 不再先搭完整服务框架，而是先写不可逆业务地基。旧 §4 中自研 Auth、i18n、完整 CI/监控等任务视为后移或替换；实现时以本节和 `phase1-scope.md §1.4` 为准。

### 0.5.1 第一层：第一天必须做对

- **数据库 schema**：NextAuth / Auth.js 表、`tenants`、`tenant_members`、`projects`、`chapters`、`chapter_versions`、`llm_usage_events`、`quota_monthly_buckets`、`idempotency_keys`。
- **计量入口**：所有 LLM 调用必须走 `meteredLlmCall`；usage 写入失败则本次 LLM 调用失败，避免“用了但没记账”。
- **租户隔离**：业务代码必须显式传 `TenantContext = { tenantId, userId }`；所有业务表第一版带 `tenant_id`。

### 0.5.2 第一周任务表

| 时间 | 任务 | DoD |
|---|---|---|
| Day 1 | 更新 `phase1-scope.md` / 本文档 / `data-model.md` / `quota-billing.md` / `llm-gateway-spec.md` | 真相源明确 NextAuth、usage ledger、monthly bucket、i18n 后移 |
| Day 1-2 | 落核心 schema 与 migration SQL | `llm_usage_events` 为不可变流水；`quota_monthly_buckets` 可由流水重算 |
| Day 3 | 实现最小 `TenantContext` 与租户目录 | 登录用户可映射到默认 tenant；跨租户读取返回空 |
| Day 4 | 实现 LLM 用量流水与 `meteredLlmCall` | mock provider 与真实 provider 后续共用同一计量路径 |
| Day 5 | 实现作品 / 章节最小 CRUD 服务 | 创建作品、创建章节、读取章节均强制 tenant 过滤 |

### 0.5.3 W1-W12 业务地基冲刺路线（覆盖 M1 + 部分 M2/M3）

> ⚠️ **本表非全 Phase 1 工期**——12 周对应 M1（W1-W6）+ 部分 M2 / M3 内容（W7-W12）；完整 Phase 1 累计 22.5 周（含 M4 / M5），详见 §1.2。
>
> 内测期上线还依赖算法备案与用户协议（详见 §3 外部依赖），即使 W12 完成工程也未必能立刻开放真实用户。

| 阶段 | 时间 | 交付 |
|---|---:|---|
| W1 | 2026-05-18 至 05-22 | 业务地基：schema、tenant、usage ledger、NextAuth 接入边界 |
| W2 | 2026-05-25 至 05-29 | 作品/章节核心 CRUD，章节状态字段，基础草稿保存 |
| W3 | 2026-06-01 至 06-05 | LLM metering wrapper，mock/DeepSeek 调用，token 月度配额 |
| W4 | 2026-06-08 至 06-12 | Director 最小对话、作品灵感记录、简化大纲 |
| W5 | 2026-06-15 至 06-19 | Writer 单章生成、章节草稿落库、用量记录闭环 |
| W6 | 2026-06-22 至 06-26 | Reviewer textual、APPROVED 状态、最小端到端演示（**M1 完成**） |
| W7-W8 | 2026-06-29 至 07-10 | 图谱/审核增强：GraphBuilder pending、Reviewer 9 维第一版（属 M2） |
| W9-W10 | 2026-07-13 至 07-24 | Stylist 或导入路径二选一，依据前 6 周验证结果决定（属 M2/M3 部分） |
| W11-W12 | 2026-07-27 至 08-07 | 成本视图、月度 reset、最小运维脚本、内测前稳定化（M2/M3 部分；M4/M5 仍待启动） |

### 0.5.4 明确后移

- 自研 Auth Service、邮箱验证、密码 hash、session 生命周期。
- 完整 i18n 框架、RBAC、管理后台、完善监控告警、完整自动化测试体系。
- 支付 / 订阅：微信支付、支付宝、Stripe 均不进入 M1；收费验证后直接接官方 SDK 或简单月度订阅逻辑。

---

## 1. 整体路线与工期估算

### 1.1 估算前提

- **团队规模假设**：2 名全栈工程师 + 0.5 DevOps（兼） — 实际人数变化时按比例换算
- **单人换算**（2026-05-28 review 后补）：本项目实际为**单人开发**，按 2 人估算的工期需按比例放大约 2× → **完整 Phase 1 单人换算 ≈ 45 周（约 11 个月）**。决定真实交付节奏时以单人换算为准；2 人估算只用于沟通工日规模。
- **工日粒度**：1 人·日（PD = person-day），1 周按 5 PD 算（单人）/ 10 PD 算（2 人团队）
- **缓冲系数**：M1 通过 §附录 A 末尾的 W6 缓冲位吸收（约 1 周 / 10 PD ≈ 16% 缓冲）；M2-M5 PoR 估算数字含 20% 缓冲（即估算数字本身已包括缓冲）
- **不计入工期**：法务任务（算法备案 / 用户协议）—— 由运营 / 法务并行推进，不阻塞编码；但算法备案审批常态 1-3 个月，**即使工程完成也可能延迟内测开放**

### 1.2 里程碑工期估算

> 下表、冲刺示例及原任务工日保留为扩围前的估算基线。M1 新增验收、M2 长篇质量与恢复、M3 灵感集和 M4 剩余迁移均须重估，旧合计不能用于承诺交期。当前交付范围以[产品范围 §2](phase1-scope.md)和下文 §4.5–7 为准。

> M1 估算口径已按 §4 任务清单**逐 task 求和重核**：Track A 28.5 PD + Track B 13 PD + Track C 14 PD + Track D 8 PD = **63.5 PD 裸工日**；#137 作为新增的 M1.B.03b 占 3 PD，W6 仍留 1 周（10 PD）作为缓冲位，因此 M1 计划工日 = 63.5 + 10 = **73.5 PD**，历时按 2 人团队约 7.5 周。M2-M5 仍为 PoR 粒度估算（数字含 20% 缓冲）。

| 里程碑 | 主要交付 | 估算工日（人·日） | 历时（2 人团队） | 历时（单人） | 累计周数（2 人 / 单人） |
|---|---|---|---|---|---|
| **M1** | 单用户单项目最小闭环 | 63.5 PD（裸）+ 10 PD（缓冲）= 73.5 PD | 7.5 周 | 15 周 | 7.5 / 15 |
| **M2** | 完整审核 + 图谱 | 50 PD | 5.0 周 | 10 周 | 12.5 / 25 |
| **M3** | 扩展 Agent + Stylist + 五层兜底完整 | 35 PD | 3.5 周 | 7 周 | 16 / 32 |
| **M4** | 导入路径 + 移动端 review | 40 PD | 4.0 周 | 8 周 | 20 / 40 |
| **M5** | 计量 + 监控 + 备份 + 打包导出 + CI/CD | 35 PD | 3.5 周 | 7 周 | **23.5 / 47** |
| **总计** | Phase 1 内测就绪 | **233.5 PD** | **23.5 周（≈ 5.5 个月）** | **47 周（≈ 11 个月）** | — |

> **估算口径**：本表是技术实现工期，**不含**等待用户内测反馈、PMF 校准、定价迭代、备案审批等业务 / 外部环节。备案审批可能将"内测开放时间"再后推 1-3 个月。
>
> **置信度**：M1 高（已展开任务粒度，重算后求和精确）；M2 中；M3-M5 低（PoR 粒度，临近再细化时大概率上下浮动 ±20%）。
>
> **范围裁剪建议**：当前估算未应用 review 报告 #7（Phase 1 退化策略）建议。若采纳 #7 裁剪三大基础设施 / 三家 LLM / 5 扩展点 / 9 维审核中的部分项，可节省 25-30 PD（详见 review 报告），单人换算下可缩到 ~30 周。该决策属范围级，需用户拍板。

### 1.3 关键路径

> 下游任务必须等上游完成才能启动；同 Track 内多 task 顺序由各 Track 内细化决定。

```
M1 业务地基（schema + tenant + metering + Project/Chapter）
  → M1 API 契约落地（错误码 / trace / Project/Chapter / draft）
  → M1 Agent 骨架（Context Orchestrator + Director + Writer + Reviewer textual）
  → M1 端到端串通（登录态 → 默认租户 → 创建项目 → INSPIRATION → 简化大纲 → WRITING → APPROVED）
  → M2 GraphBuilder pending 增量
  → M2 Reviewer structural 6 维 + cross_chapter_signals
  → M3 Extension Registry + Stylist 实例
  → M4 IMPORT_ANALYSIS（依赖 GraphBuilder + Reviewer 完整能力）
  → M5 Quota + 监控 + 备份 + 打包 + CI/CD
```

**可并行 Track**（M1 内）：
- Track A 后端基座 ↔ Track C 前端基座（前后端通过 mock API 解耦，第 1 周后即可并行）
- Track D DevOps（docker-compose / CI 骨架）从 Day 1 起独立推进

---

## 2. 任务粒度约定

### 2.1 单 task 边界

- **工日上限 ≤ 3 PD**（超过必须拆，否则估算失真）
- **可独立 PR**（每个 task 对应 1 个可 review / merge 的 PR，方便回滚）
- **可独立验收**（DoD 明确，不依赖后续 task 的实现）

### 2.2 任务编号

格式：`{milestone}.{track}.{seq}` 如 `M1.A.03`（M1 / Track A / 第 3 个任务）

Track 标识：
- **A** Backend 后端业务
- **B** Agent 核心智能层
- **C** Frontend 前端
- **D** DevOps / 测试 / 基建
- **E** 跨栈联调（端到端用例 + 前后端协同）

### 2.3 状态标记

```
[ ]  未开始
[→]  进行中（同时记录 owner + 起始日）
[x]  完成（合并主干 + DoD 全过）
[!]  阻塞（必须在阻塞行下注明原因 + 解除条件）
[~]  搁置（明确转入下个 M / Phase 2，或合并到其他 task）
```

### 2.4 任务卡片字段

每个 task 至少给出：

```
- [状态] M1.A.03 任务标题（owner / 工日估算）
  描述：一句话说清楚做什么
  依赖：M1.A.01 / M1.A.02
  DoD：可观测的验收标准（接口 / 测试 / UI）
  风险：已知阻塞或不确定项（无则省略）
```

---

## 3. 外部依赖与 blocker

按下表对应的使用时点准备运营、采购和配置项。作品开发、命令行联验与模拟模型回归均可在没有模型密钥时执行。

| 依赖项 | 阻塞 task | 准备工作 | 责任方 | 截止 |
|---|---|---|---|---|
| **DeepSeek 官方密钥** | #17 单独真实试调及 #369、#355 真实调用 | 核对授权、独立材料、模型、价格和费用上限 | 运维 | #408 后，实际外呼前 |
| **Moonshot Kimi API key + 智谱 GLM API key**（M3 完整路由表用） | M3.A.05 完整路由表 + Provider Pool | 申请 + 充值 + 验证可用 + 至少 1 个多家族中转站 | 运维 | M3 W1 D1 |
| **Gitea 实例**（dev 环境优先） | M1.A.11 Gitea HTTP client | docker-compose 起 + 初始 admin token | DevOps | M1 W1 D1 |
| **GitHub 组织 + 仓库** | M1.D.01 仓库初始化 | 建组织 + 默认分支策略 + 设 main 保护 | 业主 | M1 W1 D1 |
| **域名 + DNS**（staging 环境用） | M5.D.* CI/CD 部署 | 解析到 staging 服务器 | 运维 | M5 启动前 |
| **算法备案** | Phase 1 上线（不阻塞编码） | 法务起草 + 提交 | 法务 / 业主 | Phase 1 上线前 |
| **用户协议 / 隐私政策** | Phase 1 上线（不阻塞编码） | 法务起草 + UI 嵌入入口 | 法务 / 业主 | Phase 1 上线前 |
| **PostHog 自托管实例** | M5.A.* 埋点接入 | docker-compose 起 + 创建 project | DevOps | M5 启动前 |
| **对象存储**（PG / Gitea 备份目标） | M5.D.* 备份脚本 | 申请 + 配 access key | 运维 | M5 启动前 |

**验证顺序。** 先在 [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 下直接调用项目 CLI，模拟模型继续覆盖确定性回归。模型网关的流式协议和计价用本地样例回放。真实试调和网页实测各自核对调用及计费。

---

## 4. M1 详细任务清单

> 新作者从空白进入写作，已有作者迁入 Markdown 和 TXT 后继续创作。保留登录、创建项目、灵感对话、大纲、正文、文本审核到明确批准的基础链路。新增必验场景见 §4.5。
>
> M1 新增 [#348 外部写作闭环](#348-m1-增补验收)，含章节事实确认与外部润色候选。仍不含公开注册、密码和邮件验证、完整结构审核、内置 GraphBuilder 抽取、内置 Stylist、DOCX 迁入、场景卡片、图谱可视化、完整用户中心及完整 i18n 运行时。下方原估算不含增量。
>
> **原任务估算**：63.5 PD 裸工日（Track A 28.5 / Track B 13 / Track C 14 / Track D 8；#137 新增 3 PD）+ 10 PD 缓冲位（§附录 A 末尾 W6）= **73.5 PD**；2 人团队历时约 7.5 周，单人换算约 15 周。已完成项按 2026-05-20 工作区状态标记。

### 4.0 当前 Codex 编码入口

下一批编码优先从以下 6 个 task 进入，顺序不能反过来：

1. **M1.A.05 Drizzle typed schema + PG Repository**：把已确认 SQL 地基映射成可编译的数据库访问层。
2. **M1.A.06 Hono 错误码 / trace / 日志契约**：先把 API 的“系统调用边界”封死，后面 Project / Chapter API 才能复用。
3. **M1.A.07 NextAuth/Auth.js 接入边界 + 默认 tenant bootstrap**：让 API 能稳定拿到 `TenantContext`。
4. **M1.A.10 EventStore 最小 append / list**：章节状态、Agent task、LLM 调用都要落审计事件。
5. **M1.A.11 Gitea HTTP client 的 createRepo 子能力**：`POST /projects` 必须同步建仓；章节 publish / diff / revert 能力仍随 M1.A.11 完整任务落地。
6. **M1.A.08 Project / Chapter HTTP API**：把已存在的 core 业务规则接到 Hono。

M1.A.09 草稿保存 + 章节状态机紧跟这一批之后做；它依赖 Project / Chapter API 与 EventStore 边界先稳定。

### 4.1 Track A — 后端业务地基（28.5 PD）

- [x] **M1.A.01** Monorepo 工程化与质量门禁（1.5 PD）
  描述：pnpm workspace、apps/api、apps/web、packages/core、严格 tsconfig、ESLint、Prettier、Husky、lint-staged、commitlint、CI build、真实 integration test 入口。
  依赖：—
  DoD：`pnpm verify` / `pnpm test:integration` / `pnpm build` 通过；提交格式由 commitlint 校验；PR / issue 模板已落地。
  风险：GitHub 远端 branch protection 仍需在仓库 Settings 手动启用。

- [x] **M1.A.02** Dev services + 业务地基 migration SQL（2 PD）
  描述：`deploy/docker-compose.dev.yml` 提供 PG16+AGE、Valkey、Gitea、Maildev；`0001_business_foundation.sql` 固定 NextAuth/Auth.js 表、tenant、project、chapter、chapter_versions、llm_usage_events、quota_monthly_buckets、idempotency_keys、RLS 与 append-only trigger。
  依赖：M1.A.01
  DoD：dev-up / migrate / rollback / check 脚本存在；migration 明确 `llm_usage_events` 不可变、`quota_monthly_buckets` 可重算、`idempotency_keys` 以 PG 为真相源、业务表带 tenant RLS。
  实测见 [M1.D.03](https://github.com/lyty1997/Narrative-Maestro/issues/362#issuecomment-7758432165)。独立空卷验证了 Gitea 管理令牌初始化、重置失效与重新生成。

- [ ] **M1.A.03** TenantContext + Repository / Service domain contracts 重建（2 PD）
  描述：旧 `InMemoryBusinessStore` 草稿已删除；按 `backend/data/repository-and-transaction-contract.md` 和 `backend/api/m1-api-contract.md` 重建 TenantContext、Project / Chapter domain record、Repository input / output 类型与 service facade 边界。
  依赖：M1.A.01 / 最新设计文档
  DoD：类型契约覆盖 tenant 隔离、UUIDv7、Project / Chapter 字段、跨租户不可见、错误码映射入口；不得重新暴露旧内存 Repository 接口。
  风险：这是 M1.A.05 的前置类型地基，必须以 PG Repository / Unit of Work 为目标，不能回退到内存模拟器口径。

- [ ] **M1.A.04** LLM Gateway 计量契约重建（2 PD）
  描述：旧 `meteredLlmCall` 草稿已删除；按 `backend/services/llm-gateway-spec.md`、`cross-cutting/quota-billing.md` 和 `backend/data/repository-and-transaction-contract.md` 重建 LLM usage DTO、UsageRepository、`meteredLlmCall` 入口与 mock provider 测试样板。
  依赖：M1.A.03
  DoD：核心单测覆盖成功记账、partial_failed 记账、跨项目 chapter 归因拒绝、跨月 bucket、usage ledger 写入失败阻断业务，并对齐真实 PG Repository / service facade 形态。
  风险：真实 provider streaming 与 PG 事务边界仍在 M1.A.12 / M1.A.05 落地。

- [ ] **M1.A.05** Drizzle typed schema + PG Repository（3 PD）
  描述：把 `0001_business_foundation.sql` 映射到 Drizzle typed schema；按 `backend/data/repository-and-transaction-contract.md` 实现 users / tenants / projects / chapters / usage ledger / EventStore / idempotency 的 PG Repository、`withTenantTransaction`、`withSystemTransaction` 与 raw SQL 白名单，并在事务边界设置 `app.tenant_id` / `app.user_id`。
  依赖：M1.A.02 / M1.A.03 / M1.A.04
  DoD：Repository 集成测试在真实 PG 上通过；跨租户查询返空；usage event 禁 UPDATE / DELETE；handler 不直接 import db client；`idempotency_keys` 覆盖同 key 同 hash replay、同 key 不同 hash 冲突、processing 并发检测、failed_retryable 可重试；`pnpm db:migrate && pnpm db:check && pnpm db:rollback` 可验证。
  风险：AGE / RLS / trigger 属于 PG 特性，业务层禁止散写 raw SQL，只允许在 repository 白名单模块封装。

- [ ] **M1.A.06** Hono 错误码 / trace / 日志契约（2 PD）
  描述：在现有 `/healthz` 基础上补 `request_id` / `trace_id` middleware、结构化 JSON logger、HTTP status / `error_code` / 状态枚举分层、`AppError(code, params, httpStatus, logMessage?)`、全局 `app.onError`，并按 `backend/data/repository-and-transaction-contract.md` 固定 Hono 请求管线顺序。
  依赖：M1.A.01
  DoD：成功响应包裹 `data/meta`；错误响应只含 `error_code` / `params` / `request_id` / `trace_id`；HTTP status、业务 status、SSE stage / completion_status 不混用；后端日志含 `api.request_started/completed/failed`；非 GET / HEAD 写请求在 parse 后计算 `request_hash` 并交给 service facade 处理幂等；不把中文 logMessage 返回前端。
  📌 边界注（2026-06-09）：上行“`request_hash` + service facade 处理幂等”子项物理上依赖 zod parse 后的规范化 domain 量。其落点是 **service-facade / 幂等 UoW helper**（`withIdempotentUnitOfWork` + `computeRequestHash`；我们的笔记口头称“A.07 service facade”，实为 A.08 endpoint 复用的独立组件，已先于 A.08 单独落地）与 **A.08**（zod parse + wire→domain）。**注意编号：本 plan §4.1 字面把 A.07 编号给了 NextAuth/Auth.js**，“A.07 service facade”只是工作流里的口头标签，二者勿混（见 `backend/data/repository-and-transaction-contract.md §4.3` 占位决策与 §7.2 UoW 契约）。A.06 仅在请求管线留位置。**A.06 自身验收不含该子项**，勿据此判 A.06 未完成。
  风险：完整 i18n 后移，但错误码稳定与 API 不返回中文从本任务开始强制。

- [ ] **M1.A.07** NextAuth/Auth.js 接入边界 + 默认 tenant bootstrap（2 PD）
  描述：接 Auth.js/NextAuth Drizzle Adapter 与 dev-only Credentials Provider；本项目不接第三方 OAuth，不自研注册、密码 hash、邮箱验证、找回密码或 session 生命周期。Auth boundary 在每次解析 session 后调用 `ensureDefaultTenant(user)`，并把 session user 映射为 `TenantContext`。
  📌 方案甲调整（2026-06-09）：动手前发现「NextAuth Credentials + 数据库 session」不成立（Credentials 强制 JWT、写不了 `sessions` 表）+ `next-auth@4` 与 `@auth/drizzle-adapter@1`(v5) 版本错配 + 与 Next16 不搭。决议 **M1 不跑 NextAuth 运行时，改后端自管 session**（读 cookie→查 `sessions` 表→`ensureDefaultTenant`→`TenantContext`；dev-login 写 session 行）。用上 migration 已建的 `sessions` 表，真相源见 `backend/api/m1-api-contract.md §1.3a`；NextAuth/OAuth 留 Phase 2（表+cookie 保持兼容可平滑替换）。
  依赖：M1.A.05 / M1.A.06
  DoD：dev credentials 只在非生产环境可用，生产检测到开启必须启动失败；真实 session cookie 登录 / 登出可用；`GET /api/v1/auth/me` 返回 user / tenant / features；无效/过期 session 可重新登录，已有有效 session 的 dev-login 固定 409 且不新建 session/改 cookie，默认 tenant 仍幂等；未登录或过期 session 返回 `auth.session_expired`；非 GET / HEAD 写请求缺失或错误 CSRF 返回 `auth.csrf_invalid`；业务 DTO 不接受前端伪造的 `tenant_id` / `user_id`，跨租户资源按 404 处理；集成测试覆盖未登录、session 过期、登录态热切换拒绝、CSRF 失败和伪造 tenant。
  风险：正式生产登录 provider 后移；M1 只用 dev-only credentials 打通真实 cookie / CSRF / tenant 边界。

- [ ] **M1.A.08** Project / Chapter HTTP API（3 PD）
  描述：实现 `/api/v1/projects`、`/api/v1/projects/{id}`、`/api/v1/projects/{project_id}/chapters`、`/api/v1/chapters/{chapter_id}`，复用 PG Repository、service facade / Unit of Work 与统一错误契约。
  依赖：M1.A.05 / M1.A.06 / M1.A.07 / M1.A.10 / M1.A.11 createRepo 子能力
  DoD：创建项目同步创建 Gitea 仓库并写入 `projects.git_repo_path`；创建项目、列项目、创建章节、读章节、列章节 API 集成测试通过；跨租户 GET 像不存在一样返回 404；所有写入带 `TenantContext`。
  风险：M1 不做完整模板编辑，只保留 5 个默认模板常量。

- [x] **M1.A.09** 章节状态机 + L2 草稿保存接口（3 PD）
  描述：实现 6 态章节状态机、`draft_substate`、`PATCH /api/v1/chapters/{id}/draft`、draft_revision 冲突、5s 静默 / 60s 强制 / beforeunload 三类前端保存入口的服务端契约。
  依赖：M1.A.08 / M1.A.10
  DoD：合法 transition 单测全过；非法 transition 返回 `chapter.invalid_transition`；draft revision 冲突返回 409 + current；状态变化写 EventStore。
  风险：高频草稿写入不能影响章节主 `revision`，二者按 data-model.md 分离。

- [ ] **M1.A.10** EventStore 最小 append / list（2 PD）
  描述：落 `event_store` / `snapshots` 表与 `append(event)` / `listEvents(filter)`；M1 不做完整 replay/deserializer，只保证审计流水可查。
  依赖：M1.A.05
  DoD：append `chapter.status_changed` / `llm.stream_completed` / `agent.task_completed` 示例事件；同 stream revision 单调递增；按 entity_ref / project / trace 可查询。
  风险：事件命名必须遵守 eventstore-spec.md；payload 类型先用受控 JSONB，后续再补严格 schema registry。

- [ ] **M1.A.11** Gitea client + 章节版本 publish（3 PD）
  描述：封装 `GiteaClient`（createRepo / commit / tag / listVersions / getVersion / diff / revert）。`createRepo` 子能力必须先供 `POST /projects` 使用；章节 publish 写 commit 并登记 `chapter_versions`。
  依赖：M1.A.02 / M1.A.05 / M1.A.06 / M1.A.10；Gitea admin token ready；publish/list/diff/revert 子能力依赖 M1.A.08
  DoD：创建 project 后 Gitea 自动建仓并写入 `projects.git_repo_path`；发布章节产生 git commit 与 `chapter.published` 事件；版本列表可查询。
  风险：Gitea API 限流和失败重试必须集中在 client 内，不让业务层直接拼 HTTP。

- [→] **M1.A.12** LLM Gateway 简化版 + DeepSeek/mock streaming（2026-07-18 起 / 3 PD）
  `callStream(request, observer)` 流式返回进度，实际用量落账后才完成。开发、CI 默认模拟，隔离网页实测用 `deepseek-flash`。每次物理请求使用独立身份。仅明确未受理或有未执行证据的可重试故障允许安全重试一次。执行或费用不明先核对，已收到文字时不拼接重试结果。详见[网关 §4、§10](backend/services/llm-gateway-spec.md)。
  依赖 M1.A.04 / M1.A.06 / M1.A.10。真实试调另需 [#408 命令行联验](https://github.com/lyty1997/Narrative-Maestro/issues/408)、独立授权与可用密钥。接口与模拟验收无需密钥。
  DoD：Gateway event → SSE DTO 映射符合 m1-api-contract.md；纯 `planCall` 按模型 / task 返回 `input_budget_tokens + max_output_tokens + context_window_tokens`，provider 请求只消费 `max_output_tokens`；每个有准确 usage 的 attempt 独立写 `llm_usage_events`；Gateway 返回 `attempts / usage_event_ids / 类型化终态`，供 Writer / Agent 在最终业务事务分别写 `llm.stream_completed` 或 `llm.error_occurred`（实际业务接线归对应 Track B 任务）；observer detach 不取消 provider；provider 失败返回稳定流错误码；mock provider 可用于 e2e。
  风险：真实 key 未就绪时先用 mock 推进端到端；#102 已把输入预算 / provider 输出上限拆为 `inputBudgetTokens` / `maxOutputTokens`，#101 接线不得重新合并；DeepSeek adapter 必须请求 terminal usage，`input_tokens` 取 `prompt_cache_miss_tokens`、`cache_hit_tokens` 取 `prompt_cache_hit_tokens`，不得用总 `prompt_tokens` 造成重复计费；成功流缺 usage 或响应 model 不符均 fail closed。

### 4.2 Track B — Agent / 工具 / 编排骨架（13 PD）

- [x] **M1.B.01** Context Orchestrator 骨架（2026-08-20 / 2 PD）
  描述：`assemble(tenantContext, { agent, task_kind, project_id, chapter_id?, rule_id?, rule_revision?, input_budget_tokens })` 通过注入式 source port 装配当前可持久化的 Writer 最小基线；`TenantContext` 显式贯穿到 source adapter 以建立 tenant transaction / RLS，Writer M1 调用时 rule_id + rule_revision 必填。返回可直接交给 Gateway 的确定性 `messages`、结构化 bundle、source snapshot 与 token 估算；不把尚无 migration / Repository 的 plotline、角色、世界规则、Arc、伏笔伪装成已建信号。
  依赖：M1.A.08 / M1.A.10
  DoD：返回 `items_included / items_dropped / items_unavailable / total_tokens` 与 Chapter / Rule / base git ref source snapshot；active Rule 细纲与写作约束可从现有 Repository 取到；默认卷目标当前无更新写链，非空时装配、空值准确记为 `missing_source` 且不阻塞 Writer M1；超输入预算返回 `BudgetExceededError`；同输入 messages 字节级一致，输出顺序遵守 prompt-cache-friendly assembly；Writer 在 HTTP 200 前复核 snapshot 后才进入 streaming。
  风险：M1 先用确定性模板 + 简单 token 估算；完整八项基线、复杂压缩与 Layer B/C 留后续数据地基 / M2，不以空串或假摘要兜底。

- [x] **M1.B.02** ToolRegistry 静态骨架（2026-08-22 / 1 PD）
  描述：按 `agent-tools-spec.md` 建 L1/L2/L3 静态注册表与 `AgentToolbox` 类型；M1 先验证 L3 私有工具不会进入 Agent 可见 tool list。
  依赖：M1.A.10 / M1.B.01
  DoD：Director / Writer / Reviewer 取到各自工具箱；GraphBuilder / Stylist 先占位；单测证明 Orchestrator raw 工具不可见。
  风险：只做静态授权，不做 marketplace / 插件动态注册。

- [x] **M1.B.03** Director Agent 骨架（2026-08-23 / 3 PD）
  描述：INSPIRATION 阶段 Director 主线程引导对话；M1 每项目由服务端创建唯一主 conversation，每个新安全 user intent 以 `director_inspiration` 开独立 task，同 key reclaim 复用原 task/消息身份；HTTP 只交付 sync，服务端以 `Gateway.callStream → meteredLlmStream` 聚合 provider stream。同一 conversation 的 turn 以可续租 lease 协调、以 PG anchor/project CAS fencing；进入 OUTLINE 只接受独立、显式、幂等的用户确认，不做独立核验 / 反质询 / 节奏聚合。
  依赖：M1.A.12 / M1.B.01 / M1.B.02 / #132 conversations 持久化地基
  DoD：用户与 Director 多轮对话；`client_message_id=user.id`、`task_id` 与 `reply_to_message_id` 使 GET/retry 可精确对账且每 turn 最多一对消息；`conversation_id + anchor_message_id/sequence` 保证每轮快照确定；不同 key 并发主 turn 在消息落库前稳定返回 `director.turn_in_progress`；租约过期旧 holder、后到 turn 与 stage 先推进均被最终 CAS 拒绝迟到回复；客户端断开后受管任务继续到计量/消息/事件终态；用户主动确认后 project status 只跳一次 OUTLINE；EventStore 新写 `conversation.created/message_added`、`project.stage_advanced` 使用已定义版本且不复制正文。
  风险：`director_inspiration` 只发 L1 工具，不能拿 `workflow.transition` / `user_decision.apply`；流程变更只走 `project.stage.advance` application service，并与主 turn 争用同一 lease。M1 普通路径忽略 `auto_advance`，一组成功消息对只按 task/reply 关联判定且只是操作性门槛，不能冒充结构化创意完整度。
  后续独立任务：`director_side_query` 已拆为下方 M1.B.03b / #137，独立定义 API、TTL 与关闭收敛，前端切换 UI 仍留
  Track C 后续 issue；InspirationBrief 由 #138 独立设计用户确认 revision、source refs 与真正的 OUTLINE 结构门槛。

- [x] **M1.B.03b** Director 隔离旁路线程（2026-08-24 / #137 / 3 PD）
  描述：从项目唯一主 conversation 的已提交 user/director anchor 创建 tenant/user-scoped ephemeral fork；主历史按服务端
  sequence/hash 固定为 reference-only，boundary 后 side query 才是当前指令。问答正文只在 Valkey 保存，主 turn 运行时
  可以并发；旁路内串行、一个主会话最多一个 open side、禁止嵌套与任何业务写入。
  依赖：M1.B.03（含 #132 anchor / #129 TaskKind、Context、ToolRegistry、Gateway 与主线 fencing）。
  DoD：共享 DTO 与 PUT/GET/POST/DELETE route；30m idle / 2h hard TTL、关闭/abort/shutdown/orphan 收敛；
  `client_message_id + request hash` 生命周期内幂等；独立 side lease 与 Valkey revision/owner CAS；固定 anchor snapshot 在主线
  后续追加时字节级不变；task/LLM/usage 持久审计不含正文。真并发测试证明 side 不取消、插队或改序主 turn，权限/伪造
  tool call/跨租户锚点/第二 side/side 内并发/TTL 与 Valkey 重启反例全部 fail loud，`pnpm verify` 与真实 Valkey/PG 集成全绿。
  风险：#137 不实现前端主/旁路切换，不接 provider function tools 或通用 evidence 检索，不把 ephemeral response 放入
  PG idempotency；Valkey 明确无持久化，重启丢失后只返回 not found，不伪造恢复。

- [x] **M1.B.04** Writer Agent 骨架（2026-08-21 / 2 PD）
  描述：`POST /chapters/{id}/generate` 触发 DRAFTING.streaming → SSE chunk → terminal usage → Gitea commit → 章节 / EventStore 最终事务；复用 #102 确定性上下文和 #103 Valkey 短租约。
  依赖：M1.A.09 / M1.A.11；硬 blocked-by #102 / #103。M1.A.12 的 mock + Gateway 工厂已可消费，#17 剩余真 key smoke 与 #38 quota 执行拦截是生产启用门禁，不阻塞 mock 纵切编码。
  DoD：mock 单章全链跑通；客户端断开只 detach，后台继续续租 / 计量 / 落盘；正常终态主动 release，进程崩溃才由 TTL 回收；失败 / 取消收敛为 DRAFTING.paused；新 key 仅在租约确已消失且 Gitea file ref 仍等于 PG git_ref 时审计并恢复 orphan streaming，外部已前进则不改状态；Writer 自动 commit 前通过 L3 内容扫描，并以 expected base git ref 防迟到旧持有者覆盖；Gitea 已成功而 PG 结果不明时，只按持久化 task identity + commit trailer + content hash + usage 证据恢复；同 key processing 与不同 key 租约争用分别返回幂等冲突 / 423，成功 replay 只发 terminal 短 SSE；EventStore 记 `chapter.status_changed / llm.stream_completed / chapter.generated` 或阶段化失败事件。
  风险：M1 不持久化 chunk、不做 sequence 续传或用户主动 pause/resume；刷新后读取 durable 状态，paused 只启动新任务重试。

- [x] **M1.B.05** Reviewer textual 单轮（2026-08-26 / 2 PD）
  描述：仅 textual 3 维（style / character_behavior / consistency_textual）；内部报告保留 paragraph evidence refs 与被审核的 chapter revision / git ref，HTTP 只返回确定性映射后的 summary，不跑 structural 6 维。
  依赖：M1.A.12 / M1.B.01；#131 契约、#133 `review_reports` 数据地基与 #135 用户审核决策 API 均已关闭，#130 已完成 Reviewer → 当前报告 → 显式用户决策的最短真实 PostgreSQL 链并通过目标分支 CI。#127 又以生产组合根在同项目上闭合 Director 多轮→显式阶段推进→Writer→Reviewer→USER_REVIEW→显式 APPROVED 的最短 mock 链，并补齐 stage race、Hono Request abort / GET 对账与跨节点 task / trace / usage / EventStore 证据；M1.B Track 据此闭环。
  DoD：审核成功同事务写 `review_reports`、`review.report_created`、`llm.stream_completed`、`agent.task_completed` 与 `chapter.status_changed(REVIEWING→USER_REVIEW)`；任何 conclusion 都不直达终态。用户另通过显式、幂等、校验当前 revision + report 身份的决策入口进入 `APPROVED / REVISING / BLOCKED`，并写 `review.user_decided` / `chapter.status_changed`，APPROVED 专属写 `chapter.approved`。
  风险：Reviewer conclusion / severity 仅是报告建议；unknown internal 枚举 fail closed，禁止默认映射。Director 文本、`auto_advance` 与 replay 均不能替代用户授权。

### 4.3 Track C — 前端最小闭环（原范围已验收）

> [#157](https://github.com/lyty1997/Narrative-Maestro/issues/157) 汇总原任务树的 7 个直接子项、94 个后代与组合复验。
> 交付覆盖登录建书、Director 灵感对话、明确推进、编写大纲与章节安排、首章生成、作者审核、草稿与版本。
> [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 另验新增创作路径、自助恢复、真实模型与覆盖率。M1 整体仍待签收。

> 与 Track A 并行，但只做服务业务地基的 UI。完整 i18n、复杂设计系统、图谱视图和移动端 review 后移。
> Track C 编码前统一对照 `docs/frontend/m1-frontend-contract.md`；前端不得绕过该手册直接手写 fetch、query key、SSE parser 或错误码渲染逻辑。
> GitHub 原生任务树以 #157 为 tracker；6 个路线图主任务、1 个跨子树 shared ABI 叶子、终端验收节点与 blocked-by DAG 均从该 Issue 导航。
> ✅ **任务拆解已冻结（2026-08-29，用户确认）**：冻结时 #157 含 18 个 tracker、76 个终端叶；现有主要不变量、owner、
> parent / sub-issue 与 `blocks / blocked-by` 作为实现基线。除非实现证据证明出现可独立阻塞、验收、关闭或回滚的边界，否则不再
> 预防性拆分、合并、移动节点或修改依赖；确需调整时先同步相应真相源并取得用户确认。逐叶工期估算、实现方案和不改变边界的
> 验收证据补强不在冻结范围内。
> M1 普通项目只实际推进 `INSPIRATION → OUTLINE`；OUTLINE 后的 Rules / Chapters 是可用工作台模块，不代表项目状态已进入
> `RULES / WRITING`。完整后续项目阶段推进留 Phase 1 增量任务，不隐含塞入 Track C。
> 浏览器只请求同源 `/api/*`：本地/Playwright 由 Next.js rewrite 代理到 API，生产预留 Caddy 分流且 API 保持 CORS 关闭。
> Track C 验收代理契约与浏览器闭环，不承接 Web 生产容器和 Caddy 根路径上线。
> ⚠️ #175/#178 的后端补链、#183 自动审核/创作意图、#158 的 transport/query/parser/reducer/presentation 拆分、
> #176 的 Outline 后端七叶子、#161 的 Auth/Projects 四叶子、#169 的 Chapter 基座四叶子、#168 的 Writer UI 五叶子、#165 的 Reviewer UI 三叶子、#172 的 Outline UI 六叶子、#174 的 Rules UI 五叶子、#179 的 L2 后端六叶子、#166 的作者编辑八叶子、#167 的 Versions 两叶子、#177 的 Director Chat 四叶子与 #206 L3 policy、新增 OperationType shared ABI 叶子，已使原 Track C
> 14 PD、C.02 2 PD、C.05 2 PD、C.06 2 PD、C.07 3 PD 失效；这些数字只保留历史基线，
> 不再用于排期承诺。本次按 76 个终端叶的交付记录验收，不以原始估算反推实际工日。

- [x] **M1.C.01** Next.js App Router smoke shell（1 PD）
  描述：apps/web Next.js App Router、基础 layout / page / styles、生产 build 可通过。
  依赖：M1.A.01
  DoD：`pnpm --filter @narrative-maestro/web build` 通过；首页能作为后续工作台挂载点。
  风险：Tailwind / React Query / Zustand 尚未接入，留给后续 UI task。

- [x] **M1.C.Shared** OperationType 持久幂等 ABI 收口（#192）
  描述：把 transport-neutral `OPERATION_TYPES / OperationTypeSchema / OperationType` 从 `api/common.ts` 收敛到 `packages/shared/src/idempotency.ts`，精确保留 13 个真实持久幂等操作，新增 outline create/delete 与 draft discard，移除 4 个无 key 遗留成员。业务纵切只消费，不能以“先触碰者”身份修改全局闭集。
  依赖：#175 / #178 已确认设计；原生 blocks #164 / #196 / #198 / #204。
  DoD：exact-set golden、新增/移除反例、PG shape-vs-app semantic boundary、mapper fail-loud 与 request-hash 合法样例通过；根包 import 路径不变；不新增 migration 或业务 endpoint。
  风险：未来新增 operation 必须先指定 shared ABI owner；不能为兼容从未落地的 writer 保留假成员。

- [x] **M1.C.02** API client 与前端数据边界（#158，原估 2 PD）
  描述：#158 按独立判定中心拆为 typed JSON/SSE transport（#164）、query/cache policy（#173）、纯 SSE framing/parser（#170）、纯 Writer stream reducer（#190）与通用错误/状态展示基元（#191）。feature `api.ts` 显式声明 endpoint policy，feature hook 持有 operation key/trace、mutation 对账与 invalidation；transport 只允许 CSRF 一次原样重放，query 只对 transport 标记的 pre-response 网络错误最多 retry 一次，mutation 与成功 SSE 均无通用自动 retry。
  依赖：M1.A.06；#164 额外 blocked-by #192。
  DoD：真实代理下 login cookie、CSRF、JSON success/error 与 Writer SSE 首个非终态事件可达；endpoint response/idempotency/CSRF 组合矛盾在出站前 fail loud；parser、reducer、query policy 与通用 presentation 各有独立 normal/counterexample 证据；Writer feature 能消费 reducer effect 做 durable refetch，而 parser/reducer 不越权修改 cache 或发起 retry。
  风险：Rule list key 已冻结为 project + canonical chapter/volume filters，cursor 只走 pageParam、固定 limit=20；未来开放可变 limit 时必须同步进入 key。完整 `TranslationKey` / locale UI 与安全专题 #189 后移且不阻塞 #158；Web 生产部署仍不在本任务，代理失败不得用直连/CORS 兜底。

- [x] **M1.C.03** Auth / Projects（#161，原估 2 PD）
  描述：#161 已转父 tracker：#232 dev auth 单账号 session epoch/route guard/跨 tab `auth_epoch` + Web Locks/cache isolation、#233 Project cursor list、#234 same-key create/unknown settlement、#235 Projects Hub。M1 create UI 只有 title/template/guidance/auto_advance；model/style 不是 Create DTO，monthly cost 省略用服务端默认；Project PATCH/delete/restore 不在 M1 Hub，Settings/Danger Zone 后续归 #180。
  依赖：`#173/#191 → #232`、`#18/#173 → #233/#234`、`#232–#234/#191 → #235 → #160`；#161 不保留宽 blocked-by。
  DoD：anonymous/login/authenticated/logout/expired 与 login/logout unknown 状态机成立；不支持登录态热切换，有效 session 的 409 只 auth/me；login/logout fetch 前推进 transitioning `auth_epoch`，transition-owner exclusive → 写 marker/abort → cookie-barrier exclusive 的双锁顺序保证旧 CSRF load 收敛、无死锁且跨 tab 单 owner，双 tab 旧 generation 即时遮罩/abort/checkpoint L1/轮换 QueryClient identity/清 Zustand/L2、settled 后才 reload，休眠恢复补检且旧 observer/mutation/request 零回填/replay/交付；marker/Storage/Locks 故障 fail closed，auth/me 后才开放新 epoch，next 只接受站内 path。Project 空态/20 条 cursor pages、五模板四字段 create、same-key unknown/processing/Gitea 与 title/template known failure 成立；零 optimistic row，只有精确 success/replay ID 跳 inspiration；无 status filter、advanced create 字段或 delete UI。
  风险：dev login 不是幂等 create，unknown 必须先 auth/me 而非盲重发；logout unknown 不得重新显示缓存应用。L1 草稿不在 logout 无条件删除，仍由版本围栏保护；生产认证与 session/token 安全专题继续由 #189 设计。

- [x] **M1.C.04** 项目工作台外壳（2 PD）
  描述：左侧导航（INSPIRATION / OUTLINE / RULES / WRITING）+ 右侧主区 + 顶部状态指示；M1 隐藏 Settings / KNOWLEDGE_GRAPH / IMPORT_ANALYSIS。
  依赖：M1.C.03
  DoD：路由切换稳定；当前阶段高亮；项目状态来自 API；Settings 无导航且 `/projects/{id}/settings` 固定 404，无占位页。
  风险：不做 landing page，第一屏就是可用工作台；Project PATCH 保留，完整设置面板由 Phase 1 #180 承接且不阻塞 M1。

- [x] **M1.C.05** Director 对话 UI（[#163](https://github.com/lyty1997/Narrative-Maestro/issues/163#issuecomment-7372078741)，原估 2 PD）
  描述：#177 已转 Chat tracker：#217 DESC cursor history→ASC identity projection、#218 optimistic/authoritative pure reconciler、#219 sync turn + 即时及累计 5/11/19/29 秒读取的 bounded unknown controller、#220 Inspiration Chat shell；#171 只在 #220 提供权威成功 pair 且无 pending turn 后允许用户显式进入 OUTLINE。跨页 reply target 未加载时保持 unresolved，全历史耗尽仍缺失才 fail loud；M1 不接 Director SSE。
  依赖：M1.B.03 / M1.C.04
  DoD：多页消息不重不漏且不按相邻配对；optimistic/response/GET 任意排列收敛同一 pair；abort/processing/unknown 只 same-key，30 秒后稳定停止 timer且继续对账仍复用身份；页面卸载无资源泄漏；用户确认后 project status 只跳一次 OUTLINE。
  风险：公开 Director SSE / 流式 UI 留 #134，M1 仅完整同步回复与有界 refetch 对账。

- [x] **M1.C.06** OUTLINE 简化工作台（[#159](https://github.com/lyty1997/Narrative-Maestro/issues/159#issuecomment-7425650144)，原估 2 PD）
  描述：#178 已确认“完整规范化树模型 + M1 受限命令面”：空树起步、根/子节点幂等创建、title/body/metadata/数字 order PATCH、active 叶子幂等 soft-delete；parent/type 修改、跨层 move、批量 reorder、subtree delete/restore 后移。#176 为后端 tracker：#193–#199；#172 为 Outline UI tracker：#221 权威 tree、#222 create、#223 PATCH、#224 delete、#225 conflict、#226 Workbench。#174 已转 Rules UI tracker：#227 canonical cursor list、#228 same-key create、#229 revision PATCH/unknown、#230 reload-only conflict、#231 Workbench。
  依赖：Outline 后端 DAG 为 `#178 → #193/#194`、`#193/#194 → #195/#197`、`#193/#194/#192 → #196/#198`、`#196/#198 → #199`；Outline UI 为 `#194/#195/#173 → #221`、`#194/#196/#173 → #222`、`#194/#197/#173 → #223`、`#194/#198/#173 → #224`、`#194/#191 → #225`、`#221–#225/#160 → #226`。Rules UI 为 `#18/#173/#181 → #227/#228/#229`、`#181/#191 → #230`、`#227–#230/#160 → #231`；#168 只等 #227，#188 等 #227/#229/#230。#172/#174 均不保留宽 blocked-by，#199 不阻塞 UI。
  DoD：Outline 空树/递归树与增删改成立；create/delete unknown 不换 key，PATCH unknown 三分支无自动重发，全部 mutation 零 optimistic tree write。Rules 四种 canonical filter/cursor 不串；默认卷 null 与 filter null 分离；create same-key/chapter-conflict、PATCH full-object/no-op/unknown 三分支成立；create/PATCH 零 optimistic page write且只 prefix-invalidate 本项目全部 filter；hook 更新不擦 author_intents，专用 intent UI 只归 #188。Outline/Rule stale 均冻结 local/current，load current 后才允许手工新操作；后端 has-children 与 create-delete 串行化反例成立。
  风险：`order_index` 只是可重编号排序键，M1 只提供数字输入；metadata 与 Rule JSON 字段仅 object 文本输入。Rule JSON PATCH 是完整字段替换，不能误做 nested merge；Rules 页不得复制 #188 的 AuthorIntent/basis UI。根层 NULL sibling 唯一和复合 parent FK 必须在数据库真实约束；Outline / Rule 不提供一键覆盖或自动 merge，不能与章节 L2 冲突策略混用。

- [x] **M1.C.07** 章节生成 / 审阅 UI（原估 3 PD，仅作历史记录）
  [#162](https://github.com/lyty1997/Narrative-Maestro/issues/162) 归档 dev 单章组合验收、浏览器计数与目标提交 CI。
  已落实 D1.A、D2.B（方案一，单工作稿）、D3.A、D4.A、D5.A、D6.B、D7.B、D8.A。
  A 验证[正式正文和审核决定](frontend/m1-frontend-contract.md)，B 验证[保真与草稿保护](frontend/editor-and-author-mode.md)，
  C 验证保留工作稿、换版和无修改重送，D 在同一 dev 提交跑真实依赖与模拟模型的浏览器回归。四组不新增串行依赖。
  [#329](https://github.com/lyty1997/Narrative-Maestro/issues/329) 单独提供 B/C 所需的真实服务端证据。
  首次采用[停写协调升级](cross-cutting/deployment-and-operations.md)，生产混合版本留待评估。
  具体字段、冲突码和顺序见 [API 契约](backend/api/m1-api-contract.md) §7.5、§8.4。

  描述：#169 为 Chapter 基座 #236–#239；#168 为 Writer UI tracker #240–#244；#165 为 Reviewer UI tracker #245–#247。#186 为 AutoReview 后端 tracker：#252 三源 Trigger、#253 canonical Dispatch、#254 Reviewer settlement/projection、#255 Coordinator runtime。#187 为 AutoReview UI tracker：#248 strict State、#249 GET-only Polling/handoff、#250 Panel；它不复制报告/决策，#250 才阻塞 #247。终局失败在 #162 内只读可见。#251 负责恢复设计，#354 负责 M1 自助恢复验收。其后 Versions 与作者编辑；#179为L2后端#200–#205，#166为作者编辑#207–#214，#167为Versions#215/#216，#206统一review-basis policy。
  依赖：AutoReview后端为`#181/#200 → #252`、`#181 → #253 → #254`、`#252/#254 → #255`。Chapter基座为`#18/#173 → #236`、`#18/#173/#227 → #237`、`#236/#237/#160/#191 → #238`、`#18/#19/#160/#173/#191 → #239`。Writer为`#239/#227/#101 → #240`、`#240/#164/#190 → #241`、`#241/#239/#173 → #242`、`#241/#242/#239/#173/#252/#254 → #243`、`#240–#243/#191 → #244`。AutoReview UI为`#181 → #248`、`#248/#173/#239/#254 → #249`、`#248/#249/#191 → #250`；Reviewer为`#181/#239 → #245`、`#164/#173/#239/#135 → #246`、`#245/#246/#250/#244/#191 → #247`；`#252/#254 → #213/#216`，其余DAG见#162。
  DoD：Chapter list/create/Detail cache mode成立。Writer三入口只冻结合法Chapter/Rule基线；同operation单reader、错task/chapter/trace fail loud、local abort零后台取消；unknown按immediate/1/2/4/8/15秒后每15秒至5分钟GET-first，continue同identity且hard refresh无持久ledger。partial/failed/cancelled/safety blocked零durable写；success/replay失效chapterRoot两mode/list/versions并处理低/同/高revision与快速USER_REVIEW；普通Panel不显示raw thinking。AutoReview strict四态与5分钟GET-only request epoch成立，hidden/unmount收敛，failed零假trace/恢复动作，USER_REVIEW或更高revision current完成handoff。Reviewer三维/basis只读投影不产生决定；三个用户终态仅在同章持锁、USER_REVIEW、正式正文已加载且匹配最新报告时显式授权，unknown只same-key，stale/missing/revision冲突不换报告重放，success以refetch current收敛。单章BACKLOG到APPROVED及其余policy/version/editor/L2证据独立成立。
  风险：`chapter.draft_autosaved` 仍按 #19 的既有决定留独立 follow-up；局部改写、整章重写、复杂 diff 交互与完整 PWA 后移。

#### M1 独立增量 · 从零输入委托到作者手写

[产品方向](frontend/director-and-author.md)、[接口 §10](backend/api/m1-api-contract.md)、[数据模型 §8](backend/data/data-model.md)和[审核恢复 §11](backend/services/auto-review-spec.md)于 2026-12-16 确认。
单列验收，不回写 #162 的历史范围和工期。按依赖组织实施。

1. 启用不需输入书名的新建、确定目标章和恢复。大纲与本章安排用自然语言新建、修改和处理冲突，验证旧作品无损。
2. 打通空白起稿、退出恢复、与正式生成互斥、独立送审和按准确原件回读报告。无模型时也可以手写、保存和自主定稿，见 #358。
   并发验收覆盖侧栏修改与免重审写入共用锁顺序，以及[正式生成期间确认安排](backend/api/m1-api-contract.md)优先、旧任务暂停与已写文件对账。
3. 主会话支持按委托查阅作品、代拟大纲和章节安排、派发写作及恢复结果。核对身份、隔离、来源、预算和失败语义。
4. Director 交回 Writer 完整候选，复用第二步的编辑器采纳、接写、改写和撤销。#381、#409 只记录采纳过的建议并保留原稿。#359 按预览版本提供对应说明，不追踪后续每个字的归属。由 Director 解释审核结果。
5. 从空作品列表零键盘输入、点击一次拿到 Writer 的完整首章候选，另验纯手写、交替接手、并发改稿与恢复。真实模型依赖 #17、#368、#369，模拟与真实效果分别留证。

后续与 [#330](https://github.com/lyty1997/Narrative-Maestro/issues/330) 的职责边界如下。

- 作品列表尊重既有在创作品。引入 [#331](https://github.com/lyty1997/Narrative-Maestro/issues/331) 的单一在创限制后，只从空列表或允许新建时直接建书，不能代替作者完结或重新激活。
- #350 的服务端负责委托唯一派发、尝试记录、执行权核对、结果恢复与费用对账。结果或计费不明时只读核实，禁止重发。#354 验作者可恢复并继续写。可复用 [#153](https://github.com/lyty1997/Narrative-Maestro/issues/153)、[#145](https://github.com/lyty1997/Narrative-Maestro/issues/145) 的原则，M1 独立验收，不等待 M2。缺段暂存、自动补写和正式交付归 [#340](https://github.com/lyty1997/Narrative-Maestro/issues/340)。
- M1 交付目录编排、分卷与基础跨卷续写，M2 在同一原章上扩展跨次审核定位、全书冲突核验、改稿传播与长篇质量。不得让 #72 等待以其为前置的 M2 任务。

### 4.4 Track D — DevOps + 验证（8 PD）

- [x] **M1.D.01** 仓库协作模板 + 本地提交门禁（2 PD）
  描述：PR 模板、bug / feature issue 模板、branch protection checklist、commitlint、Husky pre-commit / commit-msg、lint-staged。
  依赖：M1.A.01
  DoD：提交信息不合规会被 commit-msg 拒绝；staged 文件格式化 / lint；远端 branch protection 有配置清单。
  风险：GitHub Settings 里的保护规则仍需 owner 手动启用。

- [x] **M1.D.02** CI build + 真实 integration 入口（2 PD）
  描述：GitHub Actions 跑 format/typecheck/lint/test/integration/build/runtime smoke；新增 `tests/integration/api-healthz.test.ts` 防止集成测试空跑。
  依赖：M1.A.01 / M1.C.01
  DoD：`pnpm verify`、`pnpm test:integration`、`pnpm build` 本地通过；CI 执行 build。
  Playwright 端到端冒烟已接入 M1.D.04。覆盖率核查见 §4.5。自定义 i18n/raw SQL lint 规则另行跟进。

- [x] **M1.D.03** Dev services 实机验收与 README（1 PD）
  描述：按 [README](../README.md) 安装、启动并等待依赖就绪，再迁移、设置角色与检查。已补 Gitea 管理令牌与重置说明。
  依赖：M1.A.02 / M1.A.05
  DoD：PG / AGE / Valkey / Gitea / Maildev 均可启动；migration 和 rollback 在本地真实服务通过。
  证据：新克隆、独立容器和空卷实跑 23 项迁移往返及重置，见[进度记录](archive/progress.md)。回退和重置不得在保留数据的开发环境练习。

- [x] **M1.D.04** M1 Playwright 端到端冒烟（3 PD）
  描述：dev session 登录 → 创建项目 → Director 对话 → 用户显式进入 OUTLINE → 维护 Outline / Rule → 创建并生成章节 → Reviewer textual → APPROVED；LLM 使用 mock provider。Rules / Chapters 模块可用不等于项目状态已进入 `RULES / WRITING`。
  本项只依赖登录与建书、Director 会话与显式阶段推进、大纲与规则维护、建章与生成、文字审核和作者决策的可用入口。
  本地 dev 可预验，M1 由 CI 的 mock e2e 签收。项目只产生一次 `INSPIRATION → OUTLINE` 推进且后续保持权威 OUTLINE，章节链仍可完成。失败时能定位到 API / SSE / Agent / UI 哪层。#355 另验真实网页和模型。
  入口：[`pnpm test:e2e:m1`](../README.md#浏览器验收)，对应 [#363](https://github.com/lyty1997/Narrative-Maestro/issues/363)。单章对照另跑 `pnpm test:e2e:chapters`。
  [dev CI 实跑](https://github.com/lyty1997/Narrative-Maestro/actions/runs/49712507629/job/153136196830)在桌面与 390px 各通过一次，均为一个阶段推进、三笔模拟调用、一次作者决定。真实模型另验。

### 4.5 M1 验收标准（Definition of Done）

- 所有 task 状态 `[x]`，对应 PR 已合主干
- `pnpm verify && pnpm test:integration && pnpm build` 在 main 分支全绿
- e2e 冒烟用例（M1.D.04）CI 跑通
- 单测覆盖率：核心模块（TenantContext / Project / Chapter / usage ledger / EventStore / Gitea client / Agent 骨架）≥ 70%。[核查结果及文件范围](archive/m1-coverage.md)另列工程规则要求的 80% 核心项。沿用 [#364](https://github.com/lyty1997/Narrative-Maestro/issues/364) 的 12 组范围，行与分支分别按各组 70% 或 80% 的目标验收。由 [#370](https://github.com/lyty1997/Narrative-Maestro/issues/370) 补测并在主干候选重算。默认集和数据库集成不得混入单测分母。
- 手动验收：fresh 环境 docker-compose 起，单人完整跑通登录态 / 默认租户 → APPROVED 路径，无阻塞错误
- `progress.md` 追加 M1 完成条目；本文档更新对应任务状态
- 本次新增必验项为 [#348 MCP 子任务 DAG](#348-m1-增补验收) 全部叶子和父项组合证据。#408 的历史通过记录只用于原依赖。

#### 模型接入前的命令行协作

以下至增补验收前记录原 #408 基线。外部协作新入口和 M1 关闭条件见[下节](#348-m1-增补验收)。

[#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 从独立设计项前移为 [M1 总项 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 的直接子项。先建立[本机 CLI](backend/services/agent-tools-spec.md)，用已有作品与章节走通开发验证。真实模型试调 #17 和网页接入 #369 各自等待首次 CLI 联验。#366、#367 的本地回放及 #368 的费用保护可独立推进。常驻服务 #349 不在本轮。

**自部署本地推理增量（已确认）。** [网关 §10.1](backend/services/llm-gateway-spec.md#101-自部署本地推理已确认)按配置与窗口预算 → 本机流式调用及计量 → 隔离工作台对话、起草和审核的顺序独立验证。仅使用写作机上的自备模型。保留 #348 的确定性跨机回归、双宿主实测和 M05 依赖，另行核验 #17、#369 的外部服务。

2026-12-16 作者已确认 #348 的命令、授权、接口、数据与验收顺序，包括搜书、共享历史和 Director 子代理接管。实现与试用结果按下表分别验收。网页和 CLI 的权限分别核对。开发联验只接触独立测试材料。作者使用自己的书时须主动选择愿意交给外部助手的内容。

| #348 直接子任务 | 直接前置 | 可独立核对的结果 |
|---|---|---|
| [#404 本机配对与撤回](https://github.com/lyty1997/Narrative-Maestro/issues/404) | 无 | 当前会话由作者授权，撤回或换账号后不能继续取用 |
| [#405 读取材料](https://github.com/lyty1997/Narrative-Maestro/issues/405) | #404 | 只读所选版本，另一部同名书与后来的稿件都不能顶替 |
| [#518 共享写操作清单](https://github.com/lyty1997/Narrative-Maestro/issues/518) | 无 | 统一登记本机协作写操作并限制浏览器权限。直接阻塞 #406 下的 [#413](https://github.com/lyty1997/Narrative-Maestro/issues/413)、#512、#513 |
| [#406 交回结果](https://github.com/lyty1997/Narrative-Maestro/issues/406) | #405 | 讨论、候选、意见可查回。重放不重复入库，不改稿或送审 |
| [#407 网页查看](https://github.com/lyty1997/Narrative-Maestro/issues/407) | #406 | 重登可见原依据、外部来源和换稿提醒 |
| [#408 当前助手直接联验](https://github.com/lyty1997/Narrative-Maestro/issues/408) | #407、#512、#515 | 完成 #516 跨端交接并查回结果，平台模型调用为零。#17 和 #369 都依赖此项 |
| [#409 作者采纳](https://github.com/lyty1997/Narrative-Maestro/issues/409) | #407、#381 | 仅明确选择才进入工作稿，可撤销并追溯来源 |
| [#512 作品检索](https://github.com/lyty1997/Narrative-Maestro/issues/512) | #404、#518 | 新版只检索有效单书分享，不增加读稿权 |
| [#513 多轮讨论](https://github.com/lyty1997/Narrative-Maestro/issues/513) | #405、#518 | 逐轮提问、交回答复，版本变化时拒收迟到回答 |
| [#514 共享历史](https://github.com/lyty1997/Narrative-Maestro/issues/514) | #513 | 网页与 CLI 接续唯一主会话，只有获准问答可交给助手 |
| [#515 Director 子代理](https://github.com/lyty1997/Narrative-Maestro/issues/515) | #514 | 当前 Codex 创建隔离子代理接管，换助手可继续，凭据留在主助手 |

1. 直接授权单书，在有效分享中检索。CLI 首问、网页追问、当前 Codex 委派子代理回答，重新授权后从指定问答接续。只读选中的准确版本。交回讨论建议、候选或审阅意见，本人从网页查回。逐项验撤权、换书、迟到提交、同键重放和结果未知时的核对。
2. 首次联验由 `pnpm test:cli:m1` 在现有隔离运行器内用可重复输入检验命令和网页。再以 `--interactive` 让当前 Codex 主动调用同一工具，依据临时样书中的独有线索写一份候选和一条意见，重登核对原文、来源和原稿。只改变线索再做一次。固定答复、助手实际调用与真实网页模型用量分别留证。不得预填答案冒充当前助手参与。
3. 采纳外部候选复用 #381。此项不阻塞更早的 CLI 联验。#348 父项最后独立复核换稿、撤权和采纳组合。#355 仍验真实网页和用量，#402 的通用助手对照组不能接触本产品工具或答案。真实调用的材料和预算仍须单独批准。

交互验证需从实际终端开始。[隔离测试运行器](../scripts/test-db-runner.ts)仅在明确选择 [CLI 交互演练](../README.md#工具接入与隔离演练)并核实输入输出都连接终端后透传输入。#408 独立核对输入确实到达前台工具、退出和中断可回收资源、测试用数据库与登录凭据不传给 CLI。固定浏览器回归与助手实际作答分别留证。

#### #348 M1 增补验收

**MCP 主入口设计已确认，按阶段实施。** [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) → [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 交付一次可恢复的真实外部创作。作者选书选章，助手接续对话、取材、分工、起草、可选润色、完成候选图谱、独占审核、汇总，网页采纳、定稿、确认事实，下一章读回。单助手和真正的独立子代理分别验。保留 v2 设备登录、v3 内部分次业务及原命令兼容。取消逐条新增业务 CLI、每助手重新授权、强制安装 Skill 的前置。旧验收记录不重开，不推定新入口通过。

**边界调整。** M1 前移 M2.A.02 的章节候选、证据对齐及部分采纳，M2.A.05 的有界查询与正式事实存储，M2.B.03 的外部任务材料裁剪。从 M3 只前移外部润色稿交回。M2 [#336](https://github.com/lyty1997/Narrative-Maestro/issues/336) 继续负责跨来源去重、意图候选与真实 AGE 合并，沿用 G04 的逐项决定，不在 M1 关闭 #336。M2 扩展全类型、内置抽取、AGE 多跳、完整时间线、改稿影响与九维报告，M3 交付内置 Stylist 和降级。#349 常驻服务、第三方远程调度、公开 SaaS 及团队计费均不加入 M1。隔离测试是 M1 门槛。原里程碑工期和叶子计数不含新任务，新任务另按各阶段实测签收。

##### 三次可安装交付

每阶段交付自包含版本包、安装与回退说明、协议能力表、隔离样书和独立验收记录。可干净安装或从前一版升级，不要求先装早期包。未交付入口不注册、不显示。兼容检查失败保留旧版，回退禁止丢弃新历史或退回旧授权。阶段签收锁定同一构建、服务和数据版本，升级后复跑此前门槛。

| 交付 | 作者可以完成的事 | 签收条件 |
|---|---|---|
| M1a · MCP 与授权 | 装一次、连接、按书授权、跨宿主续问取材和交普通候选，查原回执。Windows 全程零终端，配对后在本机浏览器跨机创作、批准 | A01。增加 E01–E05 自动验收。11 个工具。M05 双宿主实测必须通过，独立安装不依赖角色系统 |
| M1b · 外部创作 | 明确任务、起稿、可选润色、抽取、独占审核、汇总、网页选稿或自主定稿 | B01。增加 E06 角色回归。21 个工具。候选、版本、差异、空增量和证据均真实持久化。不要求正式图写入 |
| M1c · 正式图谱闭环 | 逐项确认、合并、来源失效、下一章按授权读回 | #526 及父项组合复核。增加 E07 全流程回归。27 个工具。补全跨租户、跨书、双宿主、恢复和升级验证 |

**运行顺序**由[角色流程](backend/services/agent-tools-spec.md#mcp-主入口与角色分工)规定。Director 明确任务 → Writer → 可选 Stylist → GraphBuilder → Reviewer 独占 → Director 汇总 → 作者决定。重写后重走抽取和审核。下表只表达开发顺序，任务编号不代表运行时先后。

##### 子任务 DAG

**单次创作授权修订已确认。** [周期与迁移](cross-cutting/security-boundary.md#作者离开后自动收回授权)替换旧计时。上一版共 44 个节点、76 条直接依赖（内部 57，外部基线 19），M1a 18 个、M1b 20 个、M1c 6 个。原 39 项移出 #543、#544，新增 C01–C04 和[在途任务收尾](backend/services/agent-tools-spec.md#创作授权到期时的在途任务) F01–F03。

**Windows 零终端、托盘与完整 Web 工作台增量已确认。** [用户路径](frontend/director-and-author.md#windows-托盘与作品授权管理348-已确认)新增 U01–U03、D01–D04、P01–P04、H01–H04。前一版 DAG 共 59 个节点、107 条直接依赖（内部 84，外部 23），M1a 33 项，M1b 20 项，M1c 6 项。新增 15 项对应 #582–#596。#543、#544 继续移出，C04 停用旧程序。完整图谱可视化仍属 M2。

**自部署本地 Web 网关修订稿，已确认。** P01 #582 改验本地回环，P02 #583 只负责写作机侧专用 SSH 应用通道。新增 [P05 #597](https://github.com/lyty1997/Narrative-Maestro/issues/597) 验 Windows 网关，[P06 #598](https://github.com/lyty1997/Narrative-Maestro/issues/598) 验浏览器会话隔离。P01 后 P02、P05 可分别用固定夹具验收，P06 汇合。H01 #584 以 P06 替换直接前置 P02，其余前置保留。净增两个节点、三条边。已确认基线共 61 项、110 条直接依赖。原域名只作云端开发预留，不加入依赖图。

**写作机账号管理增量，已确认。** #584 前增加 [H05 #599](https://github.com/lyty1997/Narrative-Maestro/issues/599)、[H06 #600](https://github.com/lyty1997/Narrative-Maestro/issues/600)。#33、#42、#38、#77 的四条外部依赖由 H01 移至 H05，H05 → H06 → H01，P06 → H01 保留。Linux 原站发码与 Windows 通道可分别用夹具开发，最终由 H01 核实两端真实登录。H01 仍阻塞 P03、H02、H03。H04、M05、A01 和 #526 传递依赖本增量。开发顺序不限制已配对设备补做首次设密。本次增量前共 63 项、112 条直接依赖（内部 89，外部 23），M1a 37 项，M1b 20 项，M1c 6 项。

**#348 统一 MCP 与多宿主兼容（已确认）。** M04 仍负责登记，U01 负责界面。新增 M06 统一契约验证、M07 Antigravity 兼容、M08 Codex 兼容。后两项均依赖 M06 与 H04，可独立验收，任一失败阻塞 M05。原 H04 → M05 改为经两项兼容验收汇合，M05 #551 负责真实交接，A01 和 #526 的前置不变。GitHub 已登记基线共 66 项、118 条直接依赖（内部 95，外部 23），M1a 40 项，M1b 20 项，M1c 6 项。

**隔离跨机自动验收增量（已确认）。** [验收矩阵与一次性准备](cross-cutting/cross-machine-automation.md)新增 E01–E07，对应 #604–#610，直属 #348。加入 RF 前的产品图共 73 项、132 条直接依赖（内部 109，外部 23），M1a 45 项、M1b 21 项、M1c 7 项。#72 汇总三期自动化与双宿主实测的独立结果，缺任一证据均不关闭 #348。

**依赖变更。** 先做 E01、E02、E03，随后继续 H02 #593、H03 #594 的跨机验收。H01 改经 E03 到达两项。H04 #595 的原 H02、H03 和 D03 改经 E04、E05 汇入。M06 前移列示，直接前置仍为 M04。M07、M08 → M05 → A01 保持，M05 仍只验 M1a。A01 签收后经 RF 专项进入 T01。W05 后 E06 与 V02 各验一条路径，共同阻塞 B01 #569。V01 #574 改经 E07 到 #526。同步 #72、#348、上述入边变化的叶子及新节点，保留原有测试证据和未通过项。

P01 用最小图形启动器、只服务固定合成内容的受限测试入口与无真实账户的双页夹具验证路径，不要求提前实现 P02、P05、P06、H01 或 D03。先验 P01 的本地网关路线，失败时暂停依赖该方案的实现，报告具体受阻条件并重审技术路径。H01 经 H06、H05 对 #33、#42、#38、#77 只依赖作者登录、会话保护、认证限流和请求大小限制的可验收交付，不引入计费、公开注册和整套 SaaS。H05、E02 与跨机验收均使用生产原站独立登录。开发登录仅作其他开发测试。D03 后分出 D04 对照和 H04 实测，M05 在 H04 后执行，A01 汇合。此处为交付依赖，MCP 运行无需托盘、浏览器或 Web 通道。

父子归属与执行依赖分开。下表每行均为 #348 的直接子项，已关闭的历史基线保留原验收结论，变化部分在新入口及各阶段复验。每项记录正反例、协议字段、检查命令、两轮审查和交接。C01–C04 对应 #575–#578，F01–F03 对应 #579–#581，其余已有编号的任务对应下列 GitHub 任务。直接前置列给出全部入边，反查该列即为阻塞的下游。各阶段按拓扑顺序排列，跨树只依赖列出的交付，不能等待 #72 或 M2 整体完成。

- M1a · [M01 #546](https://github.com/lyty1997/Narrative-Maestro/issues/546)、[J01 #547](https://github.com/lyty1997/Narrative-Maestro/issues/547)、[M02 #548](https://github.com/lyty1997/Narrative-Maestro/issues/548)、[M03 #549](https://github.com/lyty1997/Narrative-Maestro/issues/549)、[M04 #550](https://github.com/lyty1997/Narrative-Maestro/issues/550)、[M06 #601](https://github.com/lyty1997/Narrative-Maestro/issues/601)、[M07 #602](https://github.com/lyty1997/Narrative-Maestro/issues/602)、[M08 #603](https://github.com/lyty1997/Narrative-Maestro/issues/603)、[M05 #551](https://github.com/lyty1997/Narrative-Maestro/issues/551)、[A01 #552](https://github.com/lyty1997/Narrative-Maestro/issues/552)
- M1a · [P01 #582](https://github.com/lyty1997/Narrative-Maestro/issues/582)、[P02 #583](https://github.com/lyty1997/Narrative-Maestro/issues/583)、[H01 #584](https://github.com/lyty1997/Narrative-Maestro/issues/584)、[P03 #585](https://github.com/lyty1997/Narrative-Maestro/issues/585)、[P04 #586](https://github.com/lyty1997/Narrative-Maestro/issues/586)、[U01 #587](https://github.com/lyty1997/Narrative-Maestro/issues/587)、[U02 #588](https://github.com/lyty1997/Narrative-Maestro/issues/588)、[U03 #589](https://github.com/lyty1997/Narrative-Maestro/issues/589)、[D01 #590](https://github.com/lyty1997/Narrative-Maestro/issues/590)、[D02 #591](https://github.com/lyty1997/Narrative-Maestro/issues/591)、[D03 #592](https://github.com/lyty1997/Narrative-Maestro/issues/592)、[H02 #593](https://github.com/lyty1997/Narrative-Maestro/issues/593)、[H03 #594](https://github.com/lyty1997/Narrative-Maestro/issues/594)、[H04 #595](https://github.com/lyty1997/Narrative-Maestro/issues/595)、[D04 #596](https://github.com/lyty1997/Narrative-Maestro/issues/596)
- M1b · [T01 #553](https://github.com/lyty1997/Narrative-Maestro/issues/553)、[T02 #554](https://github.com/lyty1997/Narrative-Maestro/issues/554)、[T03 #555](https://github.com/lyty1997/Narrative-Maestro/issues/555)、[T04 #556](https://github.com/lyty1997/Narrative-Maestro/issues/556)、[W01 #557](https://github.com/lyty1997/Narrative-Maestro/issues/557)、[W02 #558](https://github.com/lyty1997/Narrative-Maestro/issues/558)、[W04 #559](https://github.com/lyty1997/Narrative-Maestro/issues/559)、[G01 #560](https://github.com/lyty1997/Narrative-Maestro/issues/560)、[G03 #561](https://github.com/lyty1997/Narrative-Maestro/issues/561)、[G07 #562](https://github.com/lyty1997/Narrative-Maestro/issues/562)、[R01 #563](https://github.com/lyty1997/Narrative-Maestro/issues/563)、[R02 #564](https://github.com/lyty1997/Narrative-Maestro/issues/564)、[R03 #565](https://github.com/lyty1997/Narrative-Maestro/issues/565)、[W03 #566](https://github.com/lyty1997/Narrative-Maestro/issues/566)、[W05 #567](https://github.com/lyty1997/Narrative-Maestro/issues/567)、[V02 #568](https://github.com/lyty1997/Narrative-Maestro/issues/568)、[B01 #569](https://github.com/lyty1997/Narrative-Maestro/issues/569)
- M1c · [G06 #570](https://github.com/lyty1997/Narrative-Maestro/issues/570)、[G04 #571](https://github.com/lyty1997/Narrative-Maestro/issues/571)、[G05 #572](https://github.com/lyty1997/Narrative-Maestro/issues/572)、[G02 #573](https://github.com/lyty1997/Narrative-Maestro/issues/573)、[V01 #574](https://github.com/lyty1997/Narrative-Maestro/issues/574)

**M1a · 安装、跨机工作台、授权与真实宿主**

| 叶子 | 直接前置 | 可独立验证的结果与失败对照 |
|---|---|---|
| #530 | #521 | 专用入口准备与回退。已有配置不被覆盖 |
| #541 | #524、#527 | v2 登记对应一个已核实账号与空间。旧登记不自动绑定 |
| E01 | #530、#541 | 建立独立测试机、实例、账号空间、两种包和每轮资源清单。按[混合部署](cross-cutting/cross-machine-automation.md#e01-独立-linux-来宾的-docker-部署增量已确认)先验无根 Docker 数据服务，再验原生写作机入口。验证错目标停机、受限准备、零费用、脱敏、回收和中断续清。可在没有作者业务的环境独验 |
| #531 | #530、#541 | 本人一次 auth 登记设备。固定端口只在配对窗开放，失败不切目标 |
| #532 | #531 | 在线移除只终止目标设备，重启不得复活 |
| #542 | #541、#528 | 单书共享。换宿主不换权，显式替换竞争仅成功一次，失败保留原权 |
| #533 | #531、#542 | v3 委托跨进程恢复和原号查回。切配置不串用，旧版不降级 |
| C01 | #527、#528、#542 | 固定周期接口、数据迁移与旧权快照。停发书目许可，存量不转单书。旧客户端不获默认八小时，迁移失败可回退 |
| C02 | C01、#532 | 服务端按指定截止裁决、本人延长和提前结束，验证自然过期、注销、移除、锁等待与普通读写跨截止拒绝。角色任务收尾由 M1b 补齐 |
| C03 | C02、#529 | 网页确认作品、范围、时长，管理延长和结束。移除书目单独授权与活动上报，跨时区回显绝对截止 |
| C04 | C01、#533 | 客户端停用 Hello 续签、提醒唤起和驻留，清理旧调度。只读状态，无新常驻服务 |
| M01 | #518 | [工具契约](backend/api/m1-api-contract.md#外部写作工具契约)与固定清单。两代协议夹具可列工具，未知字段及版本拒绝，发现无远端访问 |
| J01 | #533、#518 | [逐操作恢复](backend/data/repository-and-transaction-contract.md#逐操作恢复)。未明写入只挡相关意图，另一回执与独立读取畅通。换宿主不重投 |
| M02 | M01、J01、C02 | 真实 stdio 与基础工具。按当前有效单书分享列书，逐书撤权与游标失效。续问、交回及丢回执后核对，普通贡献不能伪装任务审核 |
| M03 | M02、#520、C04 | 一套受管原生程序。Windows 原生、Linux 交叉构建 win32-x64 和 Linux 原生三份产物独立验，升级中断可退回，不复制旧委托 |
| M04 | M03 | 各宿主只登记同一受管路径与 mcp 参数，分别验证新增、更新、移除和回退，无 Skill 可发现。冲突与卸载不改用户配置 |
| M06 | M04 | [统一工具契约](backend/api/m1-api-contract.md#外部写作工具契约)。两种 Windows 包分别从两份登记启动，共用两代协议夹具，对照发现、入参、结果、错误、回执与权限隔离 |
| #534 | M04 | Skill 可多选和后装，单独验证真实发现，只有 Skill 不得假报可调用 |
| U01 | M04、#534 | Windows 普通用户双击图形安装，固定展示共用 MCP，去掉按助手启用 MCP 的整组控件，仅 Skill 按助手多选或跳过。[首次自动检测并登记已初始化的兼容助手](frontend/director-and-author.md#windows-托盘与作品授权管理348-已确认)，升级仅更新已有受管入口，后装主动重新检测，验证预览与完成页。验证冲突、取消、升级和后装，无终端和手改配置。须通过 Windows 原生、Linux 交叉包的[高 DPI 实测](cross-cutting/cli-acceptance.md#windows-跨机实测) |
| U02 | U01、#531 | 图形化复用或首次配对，自动发现、手输地址、过期换码、失败重试、跳过后续接。核实设备且零作品可见 |
| P01 | #531、M03 | [本地网关可行性](cross-cutting/security-boundary.md#windows-浏览器专用-web-入口)。干净 Windows 默认浏览器按现有代理设置打开随机本地来源。实测回环独占、隔离样例双页复用与异源拒绝、固定 SSH 入口、脚本、JSON、SSE 和回收。无需公网域名、证书或系统改动。仅 IP 直达、模拟 SSH 或特殊启动参数不通过 |
| P02 | P01、#541 | 写作机只接受已登记设备的 SSH 专用 Web 应用流。验证固定套接字、路由清单、代次、背压、撤销和断线。拒绝自选目标、旧登记及管理路由。原回环服务、禁转发和配对端口不变 |
| P05 | P01 | Windows 网关只服务当前受管来源。用合成上游验证固定本机绑定、端口占用、同源页面与流、明文不落盘、托盘与 MCP 不可读、换机回收和迟到响应拒绝 |
| P06 | P02、P05 | 以隔离登录夹具验证浏览器引用仅限当前来源、上下文和代次，双页复用，异端口、另一个浏览器配置、伪造 Cookie、跨站、失联重开及撤销后均拒绝。保留原站 Cookie 与 CSRF 回归 |
| H05 | #33、#42、#38、#77 | [原站签发与状态](backend/api/m1-api-contract.md#写作机原站设置码接口)。[生产首登和重登](cross-cutting/security-boundary.md#linux-原站生产首登599-已确认)与指定本人资格取交集，验证跨空间、撤销资格、并发、过期、丢响应及应急脚本一致性。不得扩大 SSH 或云端管理面 |
| H06 | H05 | [设置 → 账号管理](frontend/m1-frontend-contract.md#写作机账号管理)。在 Linux 原站核对账号与空间，发码、明文展示一次、补发和已设密停用。验证页面切换、迟到响应及无秘密留存。无需 Windows 或 MCP |
| E02 | E01、H06、#531 | Linux 生产原站激活、退出重登与隔离账号准备。验证两租户本人资格、设置码补发和设备配对窗，单次输入仅交对应测试端，过期或错目标停止。独验时只核对发码和回收 |
| H01 | P06、H06 | #584 从 Linux 原站签发到 Windows 首次设密、退出再登录、打开作品授权入口。核实开发接口不可达、错账号与空间拒绝、登录过期与主动注销差异。脚本应急不能替代正常网页验收 |
| E03 | E02、U02、H01、M06 | 真实两机从零配对、设密重登、MCP 发现、作品分享码申请与网页批准、新进程只读回验。双页与异账号上下文独立。[一次准备后连续调试](cross-cutting/cross-machine-automation.md#e03-一次准备后连续调试已确认)先验限时批次和跨轮禁用记录，再验双包各两轮全自动启动、业务与回收。只读夹具不依赖 H02/H03 或托盘直达 |
| P03 | H01、C02、#542 | [作品申请与结果](backend/api/m1-api-contract.md#windows-浏览器批准作品授权)。决定与换发原子提交。拒绝、取消、超时、双击、旧网页竞争、丢响应、撤权后查回均不扩权 |
| P04 | P03、C03 | 默认浏览器直达本笔申请，登录后回原页。核对设备、范围与时长，批准或拒绝。失效视图与错申请不可提交，管理动作限定原授权 |
| U03 | U02、P04 | 图形申请、打开指定页面、等待与自动核验。重开、断线查原号。配对后不切回 Linux，不复制作品码 |
| D01 | M03 | Windows 原生与 Linux 交叉打包可选管理窗口。验证开关、收至托盘、隐藏图标、Explorer 恢复、升级卸载与无图标回退，Linux 不装。须通过 Windows 原生、Linux 交叉包的[高 DPI 实测](cross-cutting/cli-acceptance.md#windows-跨机实测) |
| D02 | D01 | 逐书核验连接、权限与剩余时间。覆盖同名书、账号及租户切换、离线、休眠、锁屏和迟到状态，禁止旧数据重现 |
| D03 | D02、U03 | 托盘续接配对、打开 Windows 默认浏览器的工作台或指定确认页。核对延长、结束、冲突与失败回读，网关明文不进入托盘，退出前提示保存，不允许自动续期 |
| H02 | E03 | [工作台](frontend/m1-frontend-contract.md#windows-跨机工作台验收)作品、灵感对话、大纲、规则、章节、正文跨机保存与重开。验证版本冲突、离线未保存文本和旧机迟到响应 |
| H03 | E03 | 真实工作台实时输出、审核结果、版本恢复与状态回读。用已有样书验证流中断、服务重启、撤销设备及同名异租户。不得重复生成 |
| E04 | H02、H03 | 无 MCP 分享时自动跑完整网页创作与审核恢复，覆盖冲突、断流、重开及持久结果。仅验已交付的站内能力 |
| E05 | E04、D03 | M1a 两包无人值守复跑。直达批准、普通候选采纳、丢回执、重启、到期、撤权、移除、双书与同名异租户读写拒绝。两轮都须通过 |
| H04 | E05 | 在未配置自有域名及证书的环境，两种 Windows 包分别从托盘打开完整工作台、无 MCP 授权先写作、再直达申请，覆盖关闭和恢复。按发布功能逐项与 Linux 本机比对，只有首页不通过 |
| M07 | M06、H04 | Antigravity 独立实测。无 Skill 自然发现、获准取材、普通候选、按工具记录首次确认与重复审批、重启与子代理边界 |
| M08 | M06、H04 | Codex 独立实测。无 Skill 自然发现、获准取材、普通候选、按工具记录首次确认与重复审批、重启与子代理边界，不依赖 M07 的产物 |
| M05 | M07、M08 | [双宿主实机门槛](cross-cutting/cli-acceptance.md#双宿主前置验收)。干净 Windows 从双击到浏览器创作与批准全程零终端。退出托盘后首次获准 MCP 调用。Antigravity 自然发现、Codex 同权复用。关闭网页超过一小时、网页登录自然过期后仍能继续，授权截止时间不变。每个宿主的每个工具首次调用至多确认一次，跨进程和重启后不重复审批。保留子代理隔离要求 |
| D04 | D03、M04 | 托盘未开、打开、隐藏、退出和崩溃五组 Windows 实机对照。复验可选提醒静默与原授权不变，不启动第三方模型 |
| A01 | M05、D04、#534、#532、#525 | M1a 独立安装与签收。同机双书、异租户同名书、撤权及设备移除后读写均隔离。验到点、主动结束、延长竞争和存量迁移，升级回退不扩大授权 |

**RF · 全仓减熵与防回归专项（规划已确认，暂不实施）**

在 M1a 与 M1b 之间增加 [#615](https://github.com/lyty1997/Narrative-Maestro/issues/615) 和 [RF01–RF29](refactoring-plan.md#41-整体依赖)。#552 正式签收并获实施授权后，RF01 固定 M1a 基线。29 个叶子按专项表的直接前置执行，RF29 汇总两宿主交接。原 A01 → T01 直连由这条路径取代。计入 RF、未计 UAT 时共 103 项、171 条直接依赖（内部 148，外部 23），含 73 个产品节点、29 个专项叶子和 1 个专项签收节点。父子归属不计入依赖。

| 签收节点 | 直接前置 | 可独立验证的结果与失败对照 |
|---|---|---|
| RF | RF29 | 主执行者核对全部叶子的两轮审查及反例，独立复验跨模块组合、最终候选差分、CI、双包实机和双宿主证据。有未解释差异或缺证时不签收，T01 保持阻塞 |

**M1b · 外部创作与作品级独占**

| 叶子 | 直接前置 | 可独立验证的结果与失败对照 |
|---|---|---|
| T01 | RF | 网页批准角色、成果共享和限定读图范围，旧授权不得自动扩权 |
| T02 | T01 | 原子准入并持久登记任务及执行代次。取消和交回竞争只有一个终态，角色名不能扩权 |
| T03 | T02、#374、#373 | 冻结输入清单与分页。改变未选材料、未来秘密不泄露新内容 |
| F01 | T02 | 服务端按截止前已取得的执行权放行一次收尾。无额外时限，排队不算在途。验证锁等待、主动撤权、依据变化和唯一终态 |
| F02 | F01、T03 | v3 与 MCP 按原委托、任务、代次恢复，断线重启后只交回或结束、核对最小回执。排除续读下一页、跨书及新授权替代 |
| T04 | F02、#515 | 主助手最少转交和单助手对照。用真实任务复核 M05 权限，禁止不可隔离的独立复核或直调 |
| W01 | F02、#514 | Director 明确任务、主会话接续与结束。重复回答只成功一次 |
| W02 | W01、#409 | Writer 起草或修订另存候选。截止前延长不中断，自然到期可收原任务一稿，主动撤权拒收，旧稿不被覆盖，错章不可采纳 |
| W04 | W02 | Stylist 对唯一母稿另存润色稿。跳过不改稿，不能改事实或沿用旧审核 |
| G01 | T02、#374 | 章节抽取轮次、候选版本与证据可迁移。混源或部分提交整批失败 |
| G03 | G01、W04 | GraphBuilder 交回本轮选定稿，验证覆盖范围和完成凭据（差异由夹具提供）。完整空增量与失败严格分离。收尾仅可交原轮提案，不再预检或启动审核 |
| G07 | G03、T03 | 以获准前情、选定稿和候选冻结差异及证据，与完成凭据同事务提交。未获读图权时不泄露匹配，不依赖 M1c |
| R01 | F01 | 同一作品所有角色共用[执行权](backend/data/repository-and-transaction-contract.md#作品级审核互斥)。双窗口竞争双向拒绝，自然到期仍独占、终止后拒收、旧代次不能释放新独占，其他书不等待。用已完成抽取夹具独验 |
| F03 | R01 | 网页显示收尾任务，按代次停止失联审核或结束全部，明确确认后才终止旧任务并换发。冲突或回滚不误伤原任务 |
| R02 | R01、G07 | 站内自动、手动、恢复与外部入口只在同稿抽取完成后启动。换稿、错候选与缺权零派发 |
| R03 | R02、F03 | 外部角色不限时，重启保留有效任务。取消、失败、撤权或依据失效后释放，旧代次不可提交或释放新任务 |
| W03 | R03、T04 | Reviewer 只读本轮依据并交回质疑。错归因、人物知情与漏抽样例可定位，越权修改拒绝。到期仅收原版本报告并释放独占 |
| W05 | W03 | 授权有效且审核结束后 Director 汇总。修改重抽重审，旧意见只留历史。作者可手改或自主定稿 |
| V02 | W05、#396 | Codex 真实独立分工与顺序对照，换宿主接续。失联不重复审核，作者决定可回读 |
| E06 | W05 | M1b 自动验收到网页退回、重抽重审及采纳。复验同书审核独占、收尾与撤权。与 V02 分开，不要求正式合并或声明子代理已隔离 |
| B01 | V02、E06 | M1b 干净安装及 A01 升级。关闭正式合并功能仍能完成一章，核对候选差异及意见，审核中双宿主争用不能越权。逐角色复测跨截止收尾、停止与重新授权 |

**M1c · 正式事实与下章使用**

| 叶子 | 直接前置 | 可独立验证的结果与失败对照 |
|---|---|---|
| G06 | B01 | 正式事实、来源和决定的存储与迁移。跨书端点失败，有历史不能有损回退 |
| G04 | G06 | 网页逐项采纳与事实投影。定稿不代签，重放不增写，竞争只接受有效版本 |
| G05 | G04、#372 | 改稿、删章、重排后首次读隔离失效事实，保留独立证据，恢复不自动采纳 |
| G02 | G05 | 下章读正式图、一跳、时序与证据。倒叙、未揭示、未知情及跨书游标不得泄露 |
| V01 | G02 | 两租户同名书、双书交错、撤权与未明结果。任务、事实、证据、回执和费用均不串用 |
| E07 | V01 | M1c 从首次安装和升级复跑全流程。核实逐条事实、拒绝及失效、下章读回、故障恢复与费用归属。缺任一阶段的完整结果均阻塞 #526 |
| #526 | E07 | M1c 从零安装和升级，Windows Antigravity 到 Linux 跑完[验收表](cross-cutting/cli-acceptance.md#mcp-主入口验收)，核对实际独占、网页决定和下一章读回。覆盖在途撤权、自然到期后保持独占、报告交回释放与终止后迟到交回被拒。从干净 Windows 零终端安装、托盘进入完整工作台和本人直达批准起步，配对后全程不切回 Linux。按 H04 增补届时已交付的 Web 功能，复测退出管理界面不释放审核独占 |

**执行与关闭。** M05 未通过不得签收 A01，RF 父级未签收不得开始 M1b。M05 只需 M1a 的真实业务和隔离样本，不能要求尚未交付的任务服务。M1b 再以真实角色验证，B01 不等正式图。M1c 最后回归前两次交付。除明确实机项外可用夹具独验。每项独立保留正反例、两轮审查和交接。#348 关闭前由主执行者复核跨模块链路，旧 CLI 证据不能替代。不得为通过而降低安全设置或超额调用。

**旧任务处置。** #527 保留结束及幂等清单，#528 的锁和范围隔离复用，#529 的活动上报退役。两项旧验收仅作迁移输入。#543 周期性本人验证、#544 强制提醒整项退出交付，标为被替代，不作完成认定。#533 保留设备复用，C04 接管旧组件清退。M05 阻塞 A01，#526 经 V01 传递依赖 M05，不再直接依赖旧计时任务。下方历史表不得用于排程。

**跨树交接。** 复用已验 #404–#409、#512–#515、#518、#520–#525、 #527–#529 的历史部分。原 #408 对 #17、#369 的前置保持不变。#374 交正式前情，#357 的 #372、#373 交稳定目录和顺序，#358 的 #395 → #396 交定稿与前序复核。#355 对站内审核新增按 R02 的已完成抽取夹具核验，#402 通用对照仍不接工具。#348 不反向等待 #355。

##### 长期测试子任务（已确认）

[长期无人值守方案](cross-cutting/cross-machine-automation.md#长期无人值守方案)只使用现有两台来宾。[专项汇总 #645](https://github.com/lyty1997/Narrative-Maestro/issues/645) 的 UAT01–UAT10 对应 #646–#655。增加 10 个测试设施任务和 20 条内部依赖，含 RF 的现行图共 113 项、191 条直接依赖（内部 168，外部 23）。#645 汇总 UAT06、UAT09、UAT10 的组合证据，不另设执行节点。下表只列直接前置，保留 RF 和产品验收条件。

| 叶子 | 直接前置 | 可独立复验的交付 |
|---|---|---|
| UAT01 | E01 | 登记专用实例、受信控制端、允许的构建身份、固定权限及停止方式。核实撤销即时生效，身份或授权代次不符拒绝 |
| UAT02 | UAT01 | 164 受管启动、测试登记及普通业务分权。验证空闲重启可待命，运行中重启关闭旧批次，不复活授权 |
| UAT03 | UAT01 | 两种构建、服务端包及迁移以同一清单准入。只切普通候选，拒绝错来源、错摘要、已撤销及混装，验证双端回退 |
| UAT04 | UAT02、UAT03 | 163 持久队列与 164 跨批扣账。单任务串行，失败计数，验证重发、并发争用和控制中断后按原号查回 |
| UAT05 | UAT01、E02、H01、M06 | 168 无交互会话时验证两个普通身份的配置、凭据、Edge、EXE、MCP 和真实链路。首配与复用分列，缺入口报阻塞 |
| UAT06 | UAT01、U02 | 已有双桌面的图形健康与恢复专项。分别实测桌面可用、缺失、锁定及整机重启。冷启动能力单列，缺证只阻塞该项 |
| UAT07 | UAT02、E02 | 登记、移除与归档容量预检。按归属回收，验证归零、历史禁用、边界容量拒绝和异常保留现场 |
| UAT08 | UAT04、UAT05、UAT07 | 整合双端检查点、有限恢复、熔断、显式停止和脱敏报告。演练中断、未明写入、重启与清理不确定 |
| UAT09 | UAT08、E04 | 72 小时多批次、至少三个候选自动切换，最终版本双包各连续两轮。核对真实零介入、零重复写入、零真实费用及全部回收 |
| UAT10 | UAT01、E02 | 合成 120 章样书、期望事实与证据清单，可重复播种及回收。先核对已知前情与隔离，完整角色链待 E06、E07 分期验收 |

**优先次序。** 先过 UAT01，再并行准备 164 服务、制品核准和 Windows 能力验证。UAT04 只验证调度、限额和状态恢复，不提前要求整轮业务。UAT07 必须在自动清退投入使用前通过。UAT05 先用现行授权的测试环境验证无桌面可行性，不等 E03 的全部拒绝场景。UAT06 与 UAT05 分开，不要求无人登录时已有交互桌面。UAT09 验收日常后台运行，须有 UAT05 的实证和 E04 已交付业务，不能用保留桌面代替。

**与产品 DAG 的关系。** UAT06、UAT09、UAT10 分别交付图形专项、日常无人值守和长篇夹具。UAT10 的准备不等 UAT08 或角色服务，自动执行需再具备 UAT08。三项独立汇总，任何缺证均保留在该专项。未将双桌面冷启动增加为 E01–E07 的前置。保留 E05 → H04 → M07、M08 → M05 → A01、W05 → E06 → B01、V01 → E07 → #526 的既有门槛。真实宿主、角色隔离、正式图谱和模型质量须分别举证。

##### 历史任务关系（仅供追溯）

**2026-12-21 产品与技术契约已确认。** 原 11 项已验收，以下 19 项从 #522 开始按直接前置执行。实时进度见 [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348)。各项维护独立的正常与失败证据、两轮审查、交接和清理记录。#408 只证明本机 Codex，#17、#369 的前置不变。[工具](backend/services/agent-tools-spec.md#35-发现与连接提案) · [授权](cross-cutting/security-boundary.md#作者离开后自动收回授权) · [接口](backend/api/m1-api-contract.md#单书交接和委托绑定) · [存储](backend/data/data-model.md#委托与交接增量) · [事务](backend/data/repository-and-transaction-contract.md#8-service-facade)。

| 直接子项 | 直接前置 | 独立验收与反例 |
|---|---|---|
| [#520 Windows 与 Linux 原生安装 CLI 并在仓库外运行](https://github.com/lyty1997/Narrative-Maestro/issues/520) | #408 | 验两个原生包、离线诊断、安装回退、中文路径及同名假程序。 |
| [#521 限制跨机连接只能运行写作 CLI](https://github.com/lyty1997/Narrative-Maestro/issues/521) | #520 | 隔离预设环境实测专用入口、主机核对、禁止任意命令、文件访问及转发。 |
| [#522 按原轮保存和读回 Director 的执行方](https://github.com/lyty1997/Narrative-Maestro/issues/522) | #514 | 真实库核对五种署名、原轮回执、旧行和混合历史。 |
| [#523 保留候选稿与建议交回时的执行方](https://github.com/lyty1997/Narrative-Maestro/issues/523) | #406 | 三类贡献原件、回执及列表保真。同号换声明拒绝，旧稿不补签。 |
| [#524 从指定客户端入口传递执行方并保持会话](https://github.com/lyty1997/Narrative-Maestro/issues/524) | #520、#522、#523 | 交互和逐行协议保真。Codex 可按原轮声明隔离子代理，其他改签拒绝。 |
| [#525 网页核对不同外部助手的声明来源](https://github.com/lyty1997/Narrative-Maestro/issues/525) | #522、#523 | 桌面与窄屏重登、翻页，混合来源和无署名旧贡献逐条核对。 |
| [#526 Windows Antigravity 与 Linux 写作机实机联验](https://github.com/lyty1997/Narrative-Maestro/issues/526) | #521、#524、#525、#529、#532、#534、#544 | 两台自管机器按下方组合场景实测，Windows 原生 Antigravity、Linux 写作机均留证。 |
| [#527 登记授权活动、本人续期与结束操作的共享清单](https://github.com/lyty1997/Narrative-Maestro/issues/527) | #518 | 清单、摘要、入口和旧键兼容。浏览器不能自签续期，CLI 不能伪报网页活动。 |
| [#528 按作者空闲时间自动收回书目和单书权限](https://github.com/lyty1997/Narrative-Maestro/issues/528) | #512、#513、#527 | 书目与两书分别计时。真实数据库验证迁移、登录上限、锁等待和旧键不续期。 |
| [#529 仅用有效的作者网页操作更新授权期限](https://github.com/lyty1997/Narrative-Maestro/issues/529) | #528 | 前台操作按原授权合并，迟到操作、离线、切书、后台刷新均不能延长其他权限。 |
| [#530 在 Linux 写作机引导准备受限连接](https://github.com/lyty1997/Narrative-Maestro/issues/530) | #521 | 预览、管理员确认、配置核验与回退。缺服务仅指引。 |
| [#531 引导 Windows 与 Linux 首次添加电脑并复用连接](https://github.com/lyty1997/Narrative-Maestro/issues/531) | #530、#541 | 文件和剪贴板两种路径。公钥核对、错误主机、换目录、重启、测试不授予作品。 |
| [#532 移除设备时终止其已有连接和后续访问](https://github.com/lyty1997/Narrative-Maestro/issues/532) | #531 | 两设备同时在线，移除其一，原连接和新连接均拒绝，失败可继续清理。 |
| [#533 让独立 CLI 命令在有效授权内分次执行](https://github.com/lyty1997/Narrative-Maestro/issues/533) | #524、#528、#542 | 跨进程与重启按原委托恢复，不串书、不重投，安全存储不可用时仅前台。 |
| [#534 在仓库外发现并调用官方写作 Skill](https://github.com/lyty1997/Narrative-Maestro/issues/534) | #533 | 向导勾选安装、冲突保护，实际自动发现和调用，普通聊天及伪程序反例。 |
| [#541 绑定配对申请、设备与助手入口，隔离每次委托](https://github.com/lyty1997/Narrative-Maestro/issues/541) | #524、#527 | 受信设备夹具，双窗口交错读写，公开码、错入口或旧路径不能得到内容。 |
| [#542 同一本书交给新助手时原子切换授权](https://github.com/lyty1997/Narrative-Maestro/issues/542) | #541、#528 | 同书并发仅一个交接成功。撤旧后注入失败，原授权仍可用。 |
| [#543 仅凭 Windows 本人确认延长当前委托](https://github.com/lyty1997/Narrative-Maestro/issues/543) | #531、#533 | 真实 Windows 系统验证，拒绝换设备、挑战重放、旧截止点和到期后回报。 |
| [#544 Windows 到期前提醒与退出、重启恢复](https://github.com/lyty1997/Narrative-Maestro/issues/544) | #543 | 临近截止、断网、休眠和重启。不随登录启动，最后一份失效后退出。 |

##### 组合复核

**#526 实机联验。** 原 CLI 连接、前台进程和 Skill 独立回归保留。新关闭依据见 [MCP 主入口验收](cross-cutting/cli-acceptance.md#mcp-主入口验收)。

**时间对照。** 按[逐份计时](cross-cutting/cli-acceptance.md#逐份计时)验证不同截止、关闭网页、延长竞争、过期和终止。旧制试验只作迁移基线。

**父项独立复核。** 双窗口交错读两书、倒序交回。同书从 Antigravity 换到 Codex 时复用原分次授权，页面不复制未选问答。另行更换设备或授权范围时才交接。交接失败仍能继续旧委托，成功后原授权、断线重试、迟到交稿均无权恢复。换稿、主动采纳与撤销后仍可找回原稿。移除在线设备不能影响另一设备的其他作品。核对旧客户端并存、两端系统与版本、真实进程、数据归属、平台费用和清理记录。独立复核 MCP 与兼容入口使用同一份作品授权。

#### 2026-12-16 契约与任务分工

两张表按能力列出直接子项。按 [Issue 拆解规范](../codex-rules/rules/issue-workflow.md)复核时，原有 46 项中 40 项转为组合验收，6 项继续独立验收。首次拆分新增 102 项，后为 #348 增补 #512–#516 五项。沿 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 的子任务和直接前置去重，当时共有 113 个待验收叶子。该历史统计不含后续 #520–#534，不能当作当前剩余数。父子关系表示范围归属，各叶子仅等待自身列出的直接前置。父级另验组合、失败处理与全量回归。以 GitHub 当前任务树和依赖为准。

- **先用 CLI 联验。** [#410](https://github.com/lyty1997/Narrative-Maestro/issues/410) 验本机连接边界，#411、#412 分别验授权裁决和网页操作。#405 取材后，#413、#414 分别验交回和回执，#407 验网页查阅。[#415](https://github.com/lyty1997/Narrative-Maestro/issues/415) 的固定回归通过后，由当前助手实际完成 [#416](https://github.com/lyty1997/Narrative-Maestro/issues/416)。[跨端联验 #516](https://github.com/lyty1997/Narrative-Maestro/issues/516) 在 #416、#512、#515 后实际验证同名搜书、重登续问和子代理接管，三项实测与回归均汇入 #408。技术契约已确认。
- **可独立准备。** #417 验流式结束，#423 验计价，#424 验原章定位，#444 验零输入建书建章，#448 验原件解码，#464 验孤立写作扫描，#489 验离线评分，#251 只验恢复设计。#370 下的 #496–#506 分别补测 11 个未达标组，父项重算全部 12 组。无任务前置不代表已获外呼或交付授权。

| 直接父项 | 直接子项 | 按子任务顺序列出的责任 |
|---|---|---|
| [#17](https://github.com/lyty1997/Narrative-Maestro/issues/17) 模型网关 | [#366](https://github.com/lyty1997/Narrative-Maestro/issues/366)、[#367](https://github.com/lyty1997/Narrative-Maestro/issues/367)、[#511](https://github.com/lyty1997/Narrative-Maestro/issues/511) | 流式终帧和重试、计价版本、授权后的单独真实试调 |
| [#38](https://github.com/lyty1997/Narrative-Maestro/issues/38) 费用保护 | [#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) | 独立预留与核对。生产保护继续由 #38 负责 |
| [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 公共能力 | [#369](https://github.com/lyty1997/Narrative-Maestro/issues/369)、[#370](https://github.com/lyty1997/Narrative-Maestro/issues/370)、[#374](https://github.com/lyty1997/Narrative-Maestro/issues/374) | 本地网页接线、核心覆盖率、有效批准读取 |
| [#357](https://github.com/lyty1997/Narrative-Maestro/issues/357) 原章与目录 | [#371](https://github.com/lyty1997/Narrative-Maestro/issues/371)、[#372](https://github.com/lyty1997/Narrative-Maestro/issues/372)、[#373](https://github.com/lyty1997/Narrative-Maestro/issues/373) | 稳定定位、编排恢复、顺序与剧情归属 |
| [#351](https://github.com/lyty1997/Narrative-Maestro/issues/351) 三类历史 | [#375](https://github.com/lyty1997/Narrative-Maestro/issues/375)、[#378](https://github.com/lyty1997/Narrative-Maestro/issues/378)、[#379](https://github.com/lyty1997/Narrative-Maestro/issues/379) | 留稿、恢复、安排确认与待整理范围 |
| [#350](https://github.com/lyty1997/Narrative-Maestro/issues/350) 作者工作台 | [#376](https://github.com/lyty1997/Narrative-Maestro/issues/376)、[#377](https://github.com/lyty1997/Narrative-Maestro/issues/377)、[#380](https://github.com/lyty1997/Narrative-Maestro/issues/380)、[#381](https://github.com/lyty1997/Narrative-Maestro/issues/381)、[#382](https://github.com/lyty1997/Narrative-Maestro/issues/382)、[#383](https://github.com/lyty1997/Narrative-Maestro/issues/383) | 手写、计划提案、候选、采纳、零输入、交替接手 |
| [#352](https://github.com/lyty1997/Narrative-Maestro/issues/352) 旧作迁入 | [#384](https://github.com/lyty1997/Narrative-Maestro/issues/384)、[#385](https://github.com/lyty1997/Narrative-Maestro/issues/385)、[#386](https://github.com/lyty1997/Narrative-Maestro/issues/386) | 原件、预览后采用、原定稿与缺章摘要 |
| [#353](https://github.com/lyty1997/Narrative-Maestro/issues/353) 档案取材 | [#387](https://github.com/lyty1997/Narrative-Maestro/issues/387)、[#388](https://github.com/lyty1997/Narrative-Maestro/issues/388)、[#389](https://github.com/lyty1997/Narrative-Maestro/issues/389)、[#390](https://github.com/lyty1997/Narrative-Maestro/issues/390) | 授权、分批阅读、裁决、跨卷与揭晓 |
| [#354](https://github.com/lyty1997/Narrative-Maestro/issues/354) 故障恢复 | [#251](https://github.com/lyty1997/Narrative-Maestro/issues/251)、[#328](https://github.com/lyty1997/Narrative-Maestro/issues/328)、[#391](https://github.com/lyty1997/Narrative-Maestro/issues/391)、[#392](https://github.com/lyty1997/Narrative-Maestro/issues/392)、[#393](https://github.com/lyty1997/Narrative-Maestro/issues/393)、[#394](https://github.com/lyty1997/Narrative-Maestro/issues/394) | 设计、写作进程、受审原件、停止、重试与实际演练 |
| [#358](https://github.com/lyty1997/Narrative-Maestro/issues/358) 定稿 | [#395](https://github.com/lyty1997/Narrative-Maestro/issues/395)、[#396](https://github.com/lyty1997/Narrative-Maestro/issues/396) | 按准确版本联动、提交时的顺序复核 |
| [#359](https://github.com/lyty1997/Narrative-Maestro/issues/359) 导出 | [#397](https://github.com/lyty1997/Narrative-Maestro/issues/397)、[#398](https://github.com/lyty1997/Narrative-Maestro/issues/398) | 清单一致、文件和来源保真 |
| [#355](https://github.com/lyty1997/Narrative-Maestro/issues/355) 组合验收 | [#399](https://github.com/lyty1997/Narrative-Maestro/issues/399)、[#400](https://github.com/lyty1997/Narrative-Maestro/issues/400)、[#401](https://github.com/lyty1997/Narrative-Maestro/issues/401)、[#402](https://github.com/lyty1997/Narrative-Maestro/issues/402)、[#403](https://github.com/lyty1997/Narrative-Maestro/issues/403) | 网页新书、旧作续写、大材料、匿名对照、同一候选回归 |

**先解除共同依赖。** #371 稳定原章后，#372、#374、#375 分别交付目录、当前决定读取和准确快照。#374 使用固定决定记录，不等 #395 的写入，避免陪写与定稿互相等待。#375 的 #432 先支持手写与计划，之后 #378 和 #379 分别验证恢复及待整理。#328 可先查孤立任务，其中 #469 等写作尝试 #446 和扫描 #464，避免把未派发、失权和外呼结果未知混为一类。

[共享操作清单 #519](https://github.com/lyty1997/Narrative-Maestro/issues/519) 直属 #72，先于确认关联 #427、主动留稿 #432 和采纳 #452 验收。这三项各自验证业务归属、事务、竞争和重放。

**本地实测。** #408 先验助手主动使用 CLI，#368 独立验每次外发前的费用保护。二者通过后 #369 验隔离配置、网页请求和账本回读。#17 下的 #511 等 #408、#366、#367 通过后单独试调真实服务。网页实测只在隔离的本地网页登录，沿用会话与租户隔离。#38 的一般限流、正式登录保护、安全审计与监控继续把关公开试用，不阻塞本机试用。#343 的门槛不变。真实外呼先提交独立故事、模型与价格版本、调用范围、重试及费用上限，单独确认后再执行。

#### 作者路径与新增必验项

[M1 总项 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 直接跟踪上文的 #348、以下九个功能项，以及 #369、#370、#374。#157、#162 原边界和验收保持不变。模拟回归、命令行联验、单独试调和网页实测分别留证。

| 功能 | 正常路径和反例 |
|---|---|
| [#350 Director 陪写](https://github.com/lyty1997/Narrative-Maestro/issues/350) | [作者交互](frontend/director-and-author.md)覆盖一键拿到完整候选、从讨论起草大纲和细纲、零模型手写、交替接手和局部采纳。预写随大纲或细纲，正文偏离时比较和采纳调整建议，改剧情无需另解锁，迟到回复不能覆盖手稿。 |
| [#351 三类历史](https://github.com/lyty1997/Narrative-Maestro/issues/351) | [正文、大纲、分章细纲](frontend/editor-and-author-mode.md)逐项撤销重做、重开、比较和恢复。大纲改到第 10 章还钥匙，能识别仍写第 8 章的旧细纲，按作者选择使用，核对待整理原件。 |
| [#352 迁入](https://github.com/lyty1997/Narrative-Maestro/issues/352) | 五类 Markdown 与 TXT、单章与整书、三种编码、卷章切分修正、同章差异、半稿、批量确认和缺章摘要。换稿后旧勾选不能批准，换账号不可读。 |
| [#353 作品档案](https://github.com/lyty1997/Narrative-Maestro/issues/353) | 在 #352 上按 [Director §5](backend/agents/director-spec.md) 验证阅读覆盖、来源与冲突。只改变前卷唯一线索，核对答案和续文依据随之变化。漏读、缺证、撤权、旧结果均不得误报完成。 |
| [#354 自助恢复](https://github.com/lyty1997/Narrative-Maestro/issues/354) | [#328](https://github.com/lyty1997/Narrative-Maestro/issues/328) 核对写作进程意外退出。[#251](https://github.com/lyty1997/Narrative-Maestro/issues/251) 交审核失败恢复设计，#391–#394 分别交付受审原件、主动停止、恢复与故障演练。实际演练重新打开、找回已存内容、继续手改与主动重试。两窗口、结果或费用未知时不重复扣费、不误清新稿。 |
| [#357 编排](https://github.com/lyty1997/Narrative-Maestro/issues/357) | [编辑规范](frontend/editor-and-author-mode.md)核对两卷同号、跨卷移动、插入、删除恢复、历史回源。番外是否参与顺序与是否属于剧情分别验证。 |
| [#358 自主定稿与跳写](https://github.com/lyty1997/Narrative-Maestro/issues/358) | 接 #350、#357。关模型后独立定稿，重开核对准确版本与零调用。缺前章可写可存，新增定稿不能抢先。预写与未来章约束后续、不能泄露秘密。 |
| [#359 导出](https://github.com/lyty1997/Narrative-Maestro/issues/359) | 接 #357。核对三种选择、两种格式、章卷全书与 ZIP，缺章和未同步提示。同名同号不串稿。 |
| [#355 实测与对照](https://github.com/lyty1997/Narrative-Maestro/issues/355) | 汇合 #350、#351、#353、#354、#357–#359 和真实模型及费用前置 #17、#368、#369。下述路径缺一不可。 |

**分项和组合验收。** #351 用固定卷章记录验证历史和计划归属，#352 用既定文件验证迁入，#357 给出稳定身份、顺序、独立篇分类与选章结果，#359 核对文件。独立篇真实定稿归 #358，实际下载归 #359。下列需要多入口的往返由 #355 在同一候选上完成，不增加反向前置。

- 两卷同号，先拟后移、插章占号、旧建议迟到和未建章计划均不串章。旧报告仍能回源。双窗口交换插章与批准顺序，自主定稿和审后批准各跑一次。未完成番外不误挡主线。
- A 已定稿，保存 B、送审 B、收到报告仍按 A，作者决定采用 B 后才按 B。审核 A 时写 B 可定稿并选择同时停止 A。分别交换插章、定稿、取消、交回、服务重启的先后。定稿失败不取消 A，取消成功后不重发。送审 B 后写到 C，明确用 B 定稿仍保留 C。修改意图后可直接定稿并保留旧报告。
- 三类材料按编辑日留开头和收尾，持续写作每 15 分钟保留有变化的版本。跨日及 30 天边界核对阶段稿、手动留稿、被引用稿与本机待同步稿。授权第一卷后改定稿、插章、调卷及撤权，检查取材只跟随已授权原章的新定稿。下载正文和另存说明对应同一清单。
- 旧数据兼容组按[定稿判据](frontend/editor-and-author-mode.md)依次另存 B、换正式版、取回历史 A、批准 B。每步重开核对目录、顺序、下一章实际输入和导出，结果依次为 A、缺口、缺口、B。同文回退不继承批准。
- 交换改稿与完整候选返回的先后，重开均可只读对照，旧范围零写入、原委托零重发。另撤权验证不可读。无模型时验手写、恢复和自主定稿。
- 迁入百章缺第 37 章，先确认其余 99 章。按[缺章规则](backend/agents/director-spec.md)补摘要、找回矛盾原件、搁置再撤销摘要，分别核对顺序占位和取材。按 [Reviewer §6.2](backend/agents/reviewer-spec.md)变更角色与读者揭晓时点，另验合理铺垫、撤销、换卷同号及审核中改计划。
- 迁入、修改、导出并重新迁入。单独正文核对清单与原文，完整 ZIP 另核五类归属、同章两稿、预写和摘要。下载期间换稿调卷、空稿、未同步、同名文件和四类来源标识均纳入。确定性回归与下列真实验收分别留证。

#### 真实验收如何判定

- **开跑前**。预先锁定独立测试故事、原文答案、模型、对照任务、统计与判退规则。先报材料范围、授权、预计用量和费用上限，另获项目负责人明确确认后才可运行。不得代用作者私人作品。日常自动化使用模拟模型。
- **新书**。真实网页分别验两条路径。从空列表零键盘一键委托，核对唯一任务和 Writer 的完整首章候选。另从灵感对话起草并定下大纲和分章细纲，完成一章写作、实际审核及作者明确批准。两条路径分别留存模型、调用、计量、作品、章与结果，后一路另核正文版本、审核报告和审批资格。模拟、预设演示或另一条路径不能代签。
- **已有作品**。独立故事含五类 Markdown、至少两卷、30 章完整正文和第 31 章半稿。用真实模型查人物、设定、进展与伏笔，回到前卷唯一证据。保留原文接完半章并起草下一章。修改前文并重新确认，隔日重登无需重述背景，按最新有效证据回答、续写。核对实际写作输入。
- **大材料**。约 50 万正文字符也用真实模型验证分批读取、覆盖清单、中断续读、版本变化和增量更新。核对重试、未读范围与实际费用。此规模不限制作者导入规模，也不能代替 M2 质量试验。
- **通用 Agent 对照**。选定一款常用通用 Agent，直接提供相同测试材料和任务，约束相近资源，不给对照组提供本产品档案或工具。匿名评阅人物状态、伏笔与回收、原文定位、续写遵循程度，记录重复解释和纠正次数。产品漏掉对照找出的预定关键事实即判退。用独立答案预列必要事实，加入产品与对照共同遗漏的反例，双方都漏也判退。保留独立判据、输入版本、原文位置、脱敏结果和费用。另开干净会话，排除 #408 联验历史、答案和工具权限。

---

## 5. M2 长篇一致性、完整审核、图谱与作品生命周期

> [M2 总项 #330](https://github.com/lyty1997/Narrative-Maestro/issues/330) 维护功能树和直接依赖。§5.1 保留原有技术分项，§5.2 是新增的必验范围。完整作者行为见[产品范围 §2](phase1-scope.md)。
>
> 临近启动时（M1 完成 80% 时）按 §4 模板细化到任务粒度

### 5.1 主线任务（PoR 粒度）

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M2.A.01 | GraphBuilder 抽取流水线骨架（10 类节点 + 关系层） | 4 PD | M1 完成 |
| M2.A.02 | 在 M1 章节候选上扩展全类型、分段和四档对齐 | 4 PD | M2.A.01 |
| M2.A.03 | 主归属 plotline 候选推断（规则化标签） | 3 PD | M2.A.01 |
| M2.A.04 | Apache AGE 图 schema 落地（节点 + 边 + Cypher 查询封装） | 3 PD | M2.A.01 |
| M2.A.05 | Knowledge Graph Service（复用 M1 一跳，新增多跳 Cypher 路由） | 2 PD | M2.A.04 |
| M2.B.01 | Reviewer structural 6 维（含 cross_chapter_signals 跨章节奏） | 5 PD | M1 Reviewer textual |
| M2.B.02 | Reviewer 两轮合并（textual + structural → 9 维 ReviewReport）+ task_id 共享 | 3 PD | M2.B.01 |
| M2.B.03 | Context Orchestrator Layer A/B/C 完整（4 档降级 + 4 档运行齿轮 + 熔断） | 5 PD | M1 Orchestrator 骨架 |
| M2.B.04 | 规则化 metrics 度量引擎（节奏 / 一致性等独立度量） | 3 PD | M2.B.03 |
| M2.B.05 | Director 独立核验（resolveEvidence + computeMetrics + 反质询 + 熔断器） | 4 PD | M2.B.04 |
| M2.B.06 | Story Arc 摘要（Reviewer 自动标注 + Arc 结束生成 + 中途增量） | 3 PD | M2.B.03 |
| M2.C.01 | 图谱可视化页（sigma.js + graphology 静态力导向 + 节点点击 / 邻居高亮 / 搜索定位 / 回跳大纲或章节） | 4 PD | M2.A.05 |
| M2.C.02 | KNOWLEDGE_GRAPH 阶段完整工作台（卷结构 / plotline / 人物 / 势力 4 区块）— 完全只读 | 3 PD | M2.A.05 |
| M2.C.03 | Reviewer 9 维报告渲染 + 折叠面板 + 证据点击跳源头 | 3 PD | M2.B.02 |
| M2.C.04 | 用户介入路径 UI（手动换模型 / 跳过 / 稍后重试 + Director 决策入口） | 2 PD | M2.B.05 |
| [#360 场景卡片](https://github.com/lyty1997/Narrative-Maestro/issues/360) | [情节编排和作者确认](frontend/director-and-author.md)，沿用纯文本预写 | 待估 | #336 与 #338 均完成，承接 #333 |
| M2.D.01 | M2 e2e 用例追加（含 KNOWLEDGE_GRAPH 阶段 + 9 维审核） | 2 PD | 全部 |

### 5.2 长篇一致性验收

#### 120 章本机开发对照

复用 `tests/helpers/fog-harbor.ts`，通过 162 的本机 LLM Gateway 跑开发集。上限为 120 章合成正文、一个回环模型，外部费用 0 元。只在隔离进程运行，不接正式书库、对外工具或付费端点。此项验证抽取、取材和复核的衔接。正式盲测、百万字容量、九维质量和 #348 的跨机门槛各自留证。

1. GraphBuilder 按原序读完整段落。每章须有可核对的候选或明确无新增的说明。程序逐字对照版本、原句和段落。历史只取夹具明确认可的原文，模型推断不自动转正。当前稿先抽取再审核，改稿作废旧结果。
2. Context Orchestrator 冻结正文、近三章和可回溯前情。固定模型与末章，分别只取近章和追加远期证据。第 4 章的原件位置是远期唯一事实，问题不带答案。检查检索依据是否真正进入本次审核输入。
3. 独占 Reviewer 串行检查近章交接、远期位置、人物知情与正常对照。明确冲突必须同时引用冲突两端所在原文，角色说谎或转述不直接等同于事实矛盾。通过修改来源或草稿再次抽取和复核，记录旧版本是否仍能混入。分开记录原文命中、判定、证据完整和失败次数。只使用夹具决定演练核对及后续读回，不代签真实作者。

**复跑方式。** 在模型所在 Linux 机器的独立仓库副本内运行。要求已安装仓库固定依赖，本机 `qwen4-35b-a3b` 在 `127.0.0.1:18081/v1` 提供 131072 token 窗口，使用已有服务，不读环境中的云端凭据。第一步每次读完整 120 章，第二步重新核验每章指纹才复用抽取。两步依次执行，不并发占用模型。

```bash
set -eu
umask 077
out=$(mktemp -d)
echo "$out"
pnpm --dir apps/api exec tsx ../../tests/long-story/extract.ts >"$out/chapters.jsonl" 2>"$out/extract.log"
pnpm --dir apps/api exec tsx ../../tests/long-story/run.ts <"$out/chapters.jsonl" >"$out/review.jsonl" 2>"$out/review.log"
tail -n 1 "$out/review.jsonl"
```

审核按当前候选原句和前情原句的汉字二元组交集取证。只从已认可的旧稿取原句，索引不把抽取关系当作已确认事实。近章原文由现有 `reviewer_textual` 组装，补入候选定位和可见段落后才调用本机 Reviewer。每次冲突必须在同一条问题中准确引用两端，结论、证据和检索命中分别记录。当前范围只验证一个虚构项目的单进程串行执行和内存中的版本失效。正式任务调度、跨宿主互斥、图谱持久化与作者确认仍按各自任务验收。

正常回归看进程退出码及末行 `failures`。无效抽取、无效报告、主对照不符或后续读回错误都不能计通过。另跑诊断时在 `run.ts` 后加 `--ablate` 并改用独立日志。标有 `omit` 的结果每次只去掉一个提示成分，不要求去掉后必然变差。无效报告仍导致整轮诊断失败。正文、提示与抽取均为开发样本，不能收作盲测成绩。

#### 正式验收

同一候选版本须同时具备下列证据。按作者实际操作核对图谱候选、两轮九维审核、作者决定、合并、故事弧摘要和下一章取材。运行基础 #134 和后台任务 #153 保持现有职责。

**正式执行前的共同条件（#346 负责核对）。** #343 的开发集小试和 #345 的开发测量可先准备，实际调用遵守各自授权。正式盲测与独立容量复验前，确认 #338、#342、#360 等改变行为的实现已进入同一候选。记录提交、配置和各自的模型或受控输出、材料版本及判据。#344、#345 可分别执行，不等 #346 关闭，容量不等付费质量结果。换版时重核受影响的证据和授权额度，不能用旧成绩签收新行为或自动追加开支。

1. **身份与作品**（#331）。不同作者同时写作，分别尝试读取同名资料。双窗口同时建书或重新激活至多成功一次。提前完结甲、开启乙、完结乙、重新激活甲，原稿、百章仍有效的定稿和历史决定保留，下一章可引用。旧窗口、迟到决定和原任务均不能复活、写回或追加扣费。
2. **全链路取材**（#332–#338、#185）。迁入后首次接入按授权补跑待整理版本。分清计划、正文、人物所知和推断。改变早期唯一事实，验证跨卷实际输入、冲突两端原文、候选归属、作者确认、只读图谱与多轨时间线、Director 解释和下一章写作。过期结果不得冒充新证据。
   - 同文分别经审后批准、无报告自主定稿和批量迁入，先拒绝分析，再授权不采纳，最后只选一条关系。核对调用数、同名对齐、换稿后迟到决定与可用原文，不补造报告。
3. **局部恢复**（#339–#342）。首次新读立即隔离直接、间接依赖及新增事实覆盖的判断，仅暂停相关 AI 段。两窗重开后同章只保留一份进度。继续沿用的受影响源章须逐一用最新有效全文完成两轮重审并获作者批准，之后只补仍缺的段落。核对每段版本，完整交付和整章审核均不重复。验证手稿预留、授权撤销、过期、余额不足、待核费用、修改计划和重启。对照[补写限制](phase1-scope.md)。
   - 第 300 章开库依赖第 220 章归还钥匙，已存雨景独立。分别只改编号、移到后卷、删除、改作独立故事、移回。核对首次新读、旧报告定位和重开进度。失去依据后作者另选新依据并发起新任务，雨景原位不重写、手改不丢，开库仅补一次。旧任务无新增调用，迟到结果不能写回，旧授权不转移。
4. **经费与抽查**（[#343](https://github.com/lyty1997/Narrative-Maestro/issues/343)）。金额未定。先报独立开发集小试预算，确认后小试。按实际费用、人工和失败重试另报正式范围、上限及抽查规则，再次确认才可正式执行。两轮均无预授权。
5. **真实质量**（[#344](https://github.com/lyty1997/Narrative-Maestro/issues/344)）。100 章、300 章分档验证真实写审、跨卷与远距证据及连续创作。事前固定判据并隔离开发材料。程序与独立评测模型分别全查，独立读取原件。先隐藏分组、预期答案和产品报告，人工复核全部疑点并抽查未报错结果。锁定初判后对照作者作决定前可见的报告。对同一主体、时间和条件下无法与原文并存的断言逐项裁决，排除谎言、倒叙、有据转变。包括题外新发现的硬冲突，真实初稿确证漏报一处即判退。保留独立复核证据与共同漏检风险。
   - #334 核实裁剪后实际输入，#343 先用固定答案验计分，#344 按两档及远距、跨卷和事实类别分别交出原始分子分母。冻结全部真实写作题，失败和拒答保留。逐题核对“依据进入最终输入”和“初稿正确使用”，同时报告两项各自及同题均满足的比例。只换受赠人的配对另报两边都满足的对数。植错、合理对照各用独立分母。
   - 手算反例中，100 题有 5 题缺依据却猜对，另 10 题有依据却漏写，取回 95 题、遵循 90 题、两者同时满足 85 题。该样本只验评分器。交集门槛、各层最低样本量和其余分数线均经开发集校准后在盲测前确认。
6. **千章容量**（[#345](https://github.com/lyty1997/Narrative-Maestro/issues/345)）。2 核 2 GiB 单机、同作者同书双窗口、可控模型。第 220 章新增归还钥匙，首次新读起停用第 221–1,000 章的 780 处依赖，另 780 个独立段仍可写。按任务负载分别记录读、存、重算与资源峰值。限值待开发集实测后确认并独立复验。当前未签收容量，不外推千章叙事质量或全站吞吐。
   - #341、#345 在暂停重算时按身份逐一核对 780 个依赖段和 780 个独立段，恢复重算后再次全量比对。注入仅第 887 章误放行的故障，另测只改天气，防止抽样漏错或一律暂停。影响未知时的等待上限在开发集测定后确认。
   - 正确性核对与计时分开。独立的三轮 500 秒负载每轮原文读 250 次、进度读 250 次、保存 100 次，保留实际触达对象。请求次数不能证明全量覆盖。
7. **场景卡片**（#360）。把预写整理为跨六章的情节，同时推进多卡。检查移动、丢失关联、部分完成、作者接受偏离和回改。纯文本仍可用，计划不反写只读图谱或时间线，不能代替正文批准。正文不变，仅将“必须发生”改为“放弃”，确认旧计划停止自动补写、重复提醒和迟到写回。
8. **终验**（[#346](https://github.com/lyty1997/Narrative-Maestro/issues/346)）。汇合 #338、#344、#345、#360 及上游的同版证据，独立复查组合失败。确定性故障回归、分档质量、连续创作、千章传播和场景卡片任一失败、缺证或跳过均不能签收。

---

## 6. M3 扩展 Agent、Stylist、模型恢复与灵感集

> 保留扩展框架、Stylist 和模型恢复。账号级灵感集从 M4.C.03、M4.C.04 前移，本期单独验收。

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M3.A.01 | Extension Registry（注册中心 + 5 扩展点抽象基类 + 执行管线 + capability 系统） | 4 PD | M2 完成 |
| M3.A.02 | extension_agent_configs 表 + 项目级 enable / model_override / config CRUD | 2 PD | M3.A.01 |
| M3.A.03 | Stylist Agent 实例（注册 post_draft + 4 项结构校验 + 模型选择） | 4 PD | M3.A.01 |
| M3.A.04 | Stylist F1/F2 失败兜底（F2 收紧重试 1 次 + 项目级熔断器连续 3 次禁用） | 3 PD | M3.A.03 |
| M3.A.05 | LLM Gateway 五层兜底完整（重试 / 切 provider 同家族 / **家族内**降级 / 切片 / 用户介入） | 5 PD | M1 Gateway 简化版 |
| M3.A.06 | 完整路由表 14 项路由条目（TaskKind + Reviewer 模板 / GraphBuilder 子段 / Orchestrator 内部任务；DeepSeek + Kimi + GLM 三家族）+ user_overrides + provider 健康度路由 + 接入 Kimi/GLM 官方 | 3 PD | M3.A.05 + Kimi/GLM key ready |
| M3.A.07 | BYOK 内部 admin 接口（仅运维，不暴露用户） | 2 PD | M3.A.05 |
| M3.A.08 | 9 类 LLM 错误针对性纠错重试（含 schema 校验失败的主动纠错） | 3 PD | M3.A.05 |
| M3.C.01 | 项目设置面板：Stylist 启用 + 模型选择 + 风格参数 + 路由覆盖 + 降级开关 | 3 PD | M3.A.02 / M3.A.06 |
| M3.C.02 | Stylist 失败 toast + billing polish_failed 标注 + 熔断横幅 | 2 PD | M3.A.04 |
| M3.C.03 | 用户介入对话框（手动换模型 / 跳过 / 稍后重试 / 联系客服） | 2 PD | M3.A.05 |
| M3.C.04 | [账号级灵感集 #347](https://github.com/lyty1997/Narrative-Maestro/issues/347)，手机离线记录、分类、标签、搜索、归档与作者选择素材 | 待估 | 账号与作品归属 |
| M3.C.05 | [灵感同步 §6](frontend/pwa-offline.md)，跨设备重放、版本冲突、离线换书与换账号验证 | 待估 | M3.C.04 |
| M3.D.01 | M3 e2e 追加（启用 Stylist + 故意触发 F2 验证降级 + 熔断） | 2 PD | 全部 |

M3 核验 Stylist 正常润色、F1/F2 降级和五层恢复。另验手机离线记录、跨端取回、账号隔离、未来素材选入和改稿冲突。家里电脑关机仍能记录，不因同步触发 AI。[外部入口 #348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 的独立 CLI、受限跨机与多 Agent 署名归 M1，[常驻服务 #349](https://github.com/lyty1997/Narrative-Maestro/issues/349) 的交付期次另定。

---

## 7. M4 扩展导入格式与移动端审阅

> 复用 M1 Markdown / TXT 原稿与档案、M2 已确认来源的抽取和 M3 灵感集，扩展格式及移动端审阅。原 M4.C.03、M4.C.04 已分别迁到 M3.C.04、M3.C.05。

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M4.A.01 | 在 M1 的 Markdown 和 TXT 基础上增加 DOCX，验证统一表示的保真性 | 待估 | M3 完成 |
| M4.A.02 | 双轨识别（meta head 自动 / 用户手动标注） | 3 PD | M4.A.01 |
| M4.A.03 | IMPORT_ANALYSIS 状态机 + 分析结果落 EventStore | 2 PD | M4.A.01 |
| M4.A.04 | 扩展格式沿用 M2 GraphBuilder 的语义重建、来源核对和候选审批 | 待估 | M4.A.03 |
| M4.A.05 | 将 M1 的 Director 分级采纳和冲突裁决扩到新增格式 | 待估 | M4.A.03 |
| M4.A.06 | 跨阶段跳转能力（IMPORT_ANALYSIS → 任意阶段 + auto_advance 开关） | 2 PD | M4.A.05 |
| M4.A.07 | AI 生成内容标识注入（导出元数据 `Generated with AI assistance`） | 1 PD | M3 完成 |
| M4.C.01 | 导入分析确认页（解析结果 + 缺失项 + 用户决策 UI） | 4 PD | M4.A.03 |
| M4.C.02 | 移动端响应式简化 UI（项目列表 + 章节阅读 + 审核报告 + Director 决策） | 5 PD | M3 完成 |
| M4.C.03、M4.C.04 | 已移至 §6，原编号保留用于查阅历史 | 不再计入 | — |
| M4.C.05 | 项目操作日志页（基于 EventStore 渲染时间线 + 折叠 + 搜索） | 3 PD | M3 完成 |
| M4.D.01 | M4 e2e 追加（导入 docx → 重建 → 跳到 WRITING 阶段） | 2 PD | 全部 |

M4 验证新增格式导入、完整分析与原文回读，移动端阅读和审核决定可用。回归 M1 的 Markdown / TXT 及 M3 的灵感同步，不能把两者首次交付推迟到 M4。

---

## 8. M5 PoR — 计量 + 监控 + 备份 + 打包 + CI/CD（35 PD / 3.5 周）

> **目标**：内测就绪 — Quota / 监控 / 备份 / 部署管线全配齐

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M5.A.01 | Quota Service（4 类配额 + 软硬区分 + 存量保留原则） | 4 PD | M4 完成 |
| M5.A.02 | `llm_usage_events` 报表查询 + `quota_monthly_buckets` 重算脚本 | 2 PD | M5.A.01 |
| M5.A.03 | LLM Gateway 计费集成（4 类 token 系数 + 降级实价 + provider cost_multiplier） | 3 PD | M5.A.01 |
| M5.A.04 | 内测期配额占位数值落配置（input 500K + output 100K / 5 项目 / 500MB / 项目月成本 ¥30） | 1 PD | M5.A.01 |
| M5.A.05 | 高级项目恢复包导出 ZIP（git bundle + JSON + meta head + SSE 流式），与 M1 创作资料包分开 | 3 PD | M3 完成 |
| M5.A.06 | DOCX 单章 / 整卷导出（docx lib 服务端生成 + AI 生成标识注入） | 3 PD | M4.A.07 |
| M5.A.07 | PostHog 自托管 + 埋点 SDK 接入（仅元数据，不含用户内容） | 3 PD | — |
| M5.A.08 | Prometheus 指标暴露 + Grafana dashboard（DB / Valkey / LLM 失败率 / key 池健康度） | 3 PD | — |
| M5.C.01 | /billing 页面（项目级 / 按 task_kind / 按模型聚合视图 + 月度预警） | 4 PD | M5.A.03 |
| M5.C.02 | 用户中心扩充（用量统计 + 限额提示 + 项目月成本上限调整 + 注销账号） | 3 PD | M5.A.01 |
| M5.D.01 | PG 备份（每日 pg_dump + 每周全量 → 对象存储） | 2 PD | — |
| M5.D.02 | Gitea 备份（每日 git bundle + 每周 git clone --mirror → 对象存储）+ 恢复演练 | 2 PD | — |
| M5.D.03 | staging 部署管线（GitHub Actions → docker-compose → staging server）+ 域名解析 | 3 PD | M1.D.03 |
| M5.D.04 | M5 e2e 追加（触发配额 + 备份恢复演练 + 计费校验） | 2 PD | 全部 |

**M5 DoD**：4 类配额触发可演示；备份恢复演练通过（RPO 24h / RTO 4h）；staging 域名可访问；成本浮窗 + /billing 数据准确

---

## 9. Sprint 流程模板

### 9.1 每周节奏

```
周一 10:00  Sprint 计划（30 min）
            - 检查上周完成项 [x]
            - 调整本周任务认领 + 工日预估
            - 识别新增阻塞 [!]
            - 更新本文档对应 task 状态

周三 10:00  中评（15 min）
            - 进行中任务进度报告 [→]
            - 阻塞解除 / 升级
            - 必要时调本周计划

周五 17:00  Demo + Retro（30 min）
            - 已完成 PR 走查 + e2e 演示
            - retro：本周做对了什么 / 下周改什么
            - progress.md 追加本周条目
            - 本文档 task 状态批量更新
```

### 9.2 任务认领格式

在每个 `[ ]` task 前补 owner + 起始日：

```
- [→] M1.A.05 Drizzle typed schema + PG Repository（@alice / 2026-05-20 起 / 3 PD）
```

### 9.3 阻塞上报模板

任务标记 `[!]` 后下一行注明：

```
- [!] M1.A.12 LLM Gateway 简化版（@bob / 2 PD）
  阻塞原因：DeepSeek API key 充值未到账
  解除条件：运维确认 deepseek_official key 入库 + 测试调用通过
  预计解除：2026-05-02
  临时绕开：先用 mock provider 推进 OpenAI-compatible ProviderAdapter 接口契约
```

### 9.4 范围变更流程（关联 phase1-scope.md §8）

新增 / 修改 task 时检查：
- 是否在 `phase1-scope.md §5` 范围内？是 → 直接加任务；否 → 先按 phase1-scope §8 流程改硬边界
- 是否影响里程碑工期？影响 ≥ 3 PD → 在 §1.2 工期表更新 + retro 同步

---

## 10. 风险登记册

> 每周 sprint 计划时检查；解除则标 `[已解除]` + 注明日期；新增风险即时录入

| ID | 风险 | 触发条件 | 影响 | 概率 | 缓解 / 预案 |
|---|---|---|---|---|---|
| R1 | DeepSeek / Kimi / GLM 单家族 API 限流 / 不可用 | provider 故障或 quota 用尽 | 单家族阻塞，跨家族不影响 | 中 | 同家族多渠道（官方 + 中转站）+ 五层兜底家族内切 provider（M3 完成后缓解）；跨家族切换走用户介入路径 |
| R2 | Gitea 单实例故障 | 磁盘 / 进程 crash | 章节 commit 阻塞 | 低 | 每日 git bundle + 每周全量备份；Phase 2 评估主备 |
| R3 | TipTap markdown ↔ 富文本转换丢信息 | 用户复杂排版（表格 / 嵌套引用） | 正文损坏 | 中 | M1 限定 markdown 子集；检测未支持 token 后原文 source-only fail-closed，禁止静默 round-trip；用户教育 + 文档 |
| R4 | Apache AGE Cypher 性能不达标 | 大规模图谱多跳查询 | 图谱页慢 | 中 | M2 落地后 benchmark；必要时切 Neo4j community（GPL 约束需重新评估） |
| R5 | EventStore append 性能瓶颈 | 高并发流式写入 | API p95 退化 | 低 | 单测 + benchmark（M1.A.07 DoD）；Phase 2 切表分区 |
| R6 | RLS 策略漏洞导致跨租户泄露 | policy 写错 | 严重数据安全事件 | 低 | ORM Repository 双重防御 + e2e 跨租户测试 |
| R7 | LLM 输出 schema 校验失败率高 | prompt 不稳定 | Reviewer / GraphBuilder 重试浪费 token | 中 | 9 类错误针对性纠错（M3）+ structured output API |
| R8 | i18n key 漂移 | 前后端错误码命名不一致 | 用户看到 key 字面量 fallback | 中 | CI 校验脚本（M1 设立）+ TranslationKey 类型驱动 |
| R9 | 备案 / 法务延迟 | 算法备案审批慢于编码进度 | M5 完成但不能上线 | 中 | 法务并行启动（M1 W1 同步推进）；提前准备材料 |
| R10 | 工期估算偏差 ±30% | task 复杂度超预期 | 整体延期 | 高 | 每个 M 内嵌 20% 缓冲；retro 校准；M2-M5 用 PoR 粒度避免过早精算 |

---

## 11. 与其他文档的关系

| 文档 | 关系 |
|---|---|
| `phase1-scope.md` | **范围真相源** — 本文档不能加超出 §5 清单的 feature；如需扩范围必须先改 phase1-scope |
| `architecture.md` | 架构真相源 — task 描述里所有"按 §X.Y 实现"指的都是 architecture.md（除非另注 spec） |
| `*-spec.md`（director / writer / reviewer / graphbuilder / stylist / context-orchestrator / llm-gateway / eventstore） | Agent / 服务行为规约 — 实现时严格对照对应 spec |
| `progress.md` | 进度日志 — 每周 retro 后追加；本文档维护 task 实时状态，progress 维护"已发生的事" |
| `AGENTS.md` / `codex-rules/rules/*` | Codex 工程规范 — codex-workflow / typescript-coding-rules / typescript-testing-rules / git-workflow / 并发资源安全 / 工具失败处理等，每个 task 实现期对照执行 |

---

## 附录 A：M1 任务依赖图（文字版）

本附录只记录原排期。增量依赖以 [#348 子任务 DAG](#子任务-dag) 为准。

```
W1 (起跑)
  Track A: A.01 → A.02 → (A.03 / A.04)
  Track C: C.01 (与 A.01 并行)
  Track D: D.01 / D.02

W2 (基座成型)
  Track A: A.05 → A.06 → A.07
            A.05 → A.10
  Track C: C.02 (依赖 A.06)
  Track D: D.03 (依赖 A.02/A.05)

W3 (业务表 + Gitea/LLM)
  Track A: A.08 → A.09
            A.11 / A.12
  Track B: B.01 (依赖 A.08/A.10)
            B.02 (依赖 B.01/A.10)
  Track C: C.03 → C.04

W4 (Agent + 业务 UI)
  Track B: B.03 (依赖 A.12+B.01+B.02)
            B.04 (依赖 A.09+A.11；硬前置 #102/#103；生产启用再过 #17/#38 gate)
  Track C: C.05 (依赖 B.03) / C.06 (依赖 A.08)

W5 (审核 + 收尾 UI)
  Track B: B.03b (依赖 B.03) / B.05
  Track C: C.07 (依赖 B.04+B.05)

W6 (联调 + 冒烟)
  Track D: D.04 (依赖登录建书、对话推进、大纲与规则、建章生成、审核与作者决定)
  全员: bug 修复 + DoD 验收
```

> 关键路径：A.01 → A.02 → A.05 → A.06/A.07 → A.08 → A.09 → B.04/B.05 → C.07 → D.04（共约 18 PD 串行最长链）
> 缓冲位：W6 留出 1 周专门吸收延迟与 bug 修复
