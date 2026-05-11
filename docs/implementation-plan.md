# Narrative Maestro — Phase 1 实施路线图

> 版本：v0.2 | 日期：2026-05-11 | 状态：业务优先路线已确认 / M1 改为 schema + tenant + metering 先行
>
> 本文档承接 `phase1-scope.md` 的范围决议，把它落地为**周级 sprint 可执行的任务清单**。范围争议回 `phase1-scope.md` 翻硬边界；编码迭代看本文档。

---

## 0. 文档定位

| 维度 | `phase1-scope.md` | 本文档 `implementation-plan.md` |
|---|---|---|
| 职责 | 做什么 / 不做 / 留 Phase 2 的硬边界 | 怎么做 / 谁先谁后 / 多久能完成 |
| 决策粒度 | 模块级（"做用户中心"） | 任务级（"实现注册接口 + 邮箱验证 + 单测"） |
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

- **数据库 schema**：NextAuth / Auth.js 表、`tenants`、`tenant_members`、`projects`、`chapters`、`chapter_versions`、`llm_usage_events`、`quota_monthly_buckets`。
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

### 0.5.3 12 周路线

| 阶段 | 时间 | 交付 |
|---|---:|---|
| W1 | 2026-05-18 至 05-22 | 业务地基：schema、tenant、usage ledger、NextAuth 接入边界 |
| W2 | 2026-05-25 至 05-29 | 作品/章节核心 CRUD，章节状态字段，基础草稿保存 |
| W3 | 2026-06-01 至 06-05 | LLM metering wrapper，mock/DeepSeek 调用，token 月度配额 |
| W4 | 2026-06-08 至 06-12 | Director 最小对话、作品灵感记录、简化大纲 |
| W5 | 2026-06-15 至 06-19 | Writer 单章生成、章节草稿落库、用量记录闭环 |
| W6 | 2026-06-22 至 06-26 | Reviewer textual、APPROVED 状态、最小端到端演示 |
| W7-W8 | 2026-06-29 至 07-10 | 图谱/审核增强：GraphBuilder pending、Reviewer 9 维第一版 |
| W9-W10 | 2026-07-13 至 07-24 | Stylist 或导入路径二选一，依据前 6 周验证结果决定 |
| W11-W12 | 2026-07-27 至 08-07 | 成本视图、月度 reset、最小运维脚本、内测前稳定化 |

### 0.5.4 明确后移

- 自研 Auth Service、邮箱验证、密码 hash、session 生命周期。
- 完整 i18n 框架、RBAC、管理后台、完善监控告警、完整自动化测试体系。
- 支付 / 订阅：微信支付、支付宝、Stripe 均不进入 M1；收费验证后直接接官方 SDK 或简单月度订阅逻辑。

---

## 1. 整体路线与工期估算

### 1.1 估算前提

- **团队规模假设**：2 名全栈工程师 + 0.5 DevOps（兼） — 实际人数变化时按比例换算
- **工日粒度**：1 人·日（PD = person-day），1 周按 5 PD 算
- **缓冲系数**：每个 M 内嵌 20% 缓冲（应对 bug 修复 / 评审返工 / 外部依赖延迟）
- **不计入工期**：法务任务（算法备案 / 用户协议）—— 由运营 / 法务并行推进，不阻塞编码

### 1.2 里程碑工期估算

| 里程碑 | 主要交付 | 估算工日（人·日） | 历时（2 人团队） | 累计周数 |
|---|---|---|---|---|
| **M1** | 单用户单项目最小闭环 | 65 PD | 6.5 周 | 6.5 |
| **M2** | 完整审核 + 图谱 | 50 PD | 5.0 周 | 11.5 |
| **M3** | 扩展 Agent + Stylist + 五层兜底完整 | 35 PD | 3.5 周 | 15.0 |
| **M4** | 导入路径 + 移动端 review | 40 PD | 4.0 周 | 19.0 |
| **M5** | 计量 + 监控 + 备份 + 打包导出 + CI/CD | 35 PD | 3.5 周 | 22.5 |
| **总计** | Phase 1 内测就绪 | **225 PD** | **22.5 周** | ≈ 5.5 个月 |

> **估算口径**：本表是技术实现工期，**不含**等待用户内测反馈、PMF 校准、定价迭代、备案审批等业务 / 外部环节。
>
> **置信度**：M1 高（已展开任务粒度）；M2 中；M3-M5 低（PoR 粒度，临近再细化时大概率上下浮动 ±20%）。

### 1.3 关键路径

> 下游任务必须等上游完成才能启动；同 Track 内多 task 顺序由各 Track 内细化决定。

```
M1 后端基座（Auth + DB + EventStore + Gitea client + LLM Gateway 简化版）
  → M1 Agent 骨架（Director + Writer + Reviewer textual + Context Orchestrator 骨架）
  → M1 端到端串通（注册 → 创建项目 → INSPIRATION → 简化大纲 → WRITING → APPROVED）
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

不开工编码也不影响推进（运营 / 采购 / 配置类），但**晚一天就阻塞一天对应 task** —— 必须**在 M1 W1 启动前**全部 ready，否则起跑就卡。

| 依赖项 | 阻塞 task | 准备工作 | 责任方 | 截止 |
|---|---|---|---|---|
| **DeepSeek API key**（M1 起步用，官方 + 中转站可选） | M1.A.12 LLM Gateway 简化版 | 申请 + 充值 + 验证可用 | 运维 | M1 W1 D1 |
| **Moonshot Kimi API key + 智谱 GLM API key**（M3 完整路由表用） | M3.A.05 完整路由表 + Provider Pool | 申请 + 充值 + 验证可用 + 至少 1 个多家族中转站 | 运维 | M3 W1 D1 |
| **Gitea 实例**（dev 环境优先） | M1.A.11 Gitea HTTP client | docker-compose 起 + 初始 admin token | DevOps | M1 W1 D1 |
| **GitHub 组织 + 仓库** | M1.D.01 仓库初始化 | 建组织 + 默认分支策略 + 设 main 保护 | 业主 | M1 W1 D1 |
| **域名 + DNS**（staging 环境用） | M5.D.* CI/CD 部署 | 解析到 staging 服务器 | 运维 | M5 启动前 |
| **算法备案** | Phase 1 上线（不阻塞编码） | 法务起草 + 提交 | 法务 / 业主 | Phase 1 上线前 |
| **用户协议 / 隐私政策** | Phase 1 上线（不阻塞编码） | 法务起草 + UI 嵌入入口 | 法务 / 业主 | Phase 1 上线前 |
| **PostHog 自托管实例** | M5.A.* 埋点接入 | docker-compose 起 + 创建 project | DevOps | M5 启动前 |
| **对象存储**（PG / Gitea 备份目标） | M5.D.* 备份脚本 | 申请 + 配 access key | 运维 | M5 启动前 |

**风险预案**：M1.A.12 LLM Gateway 在 key 池没就绪时可先用 mock provider（固定文本回复 + SSE 模拟）开工，但端到端联调必须等真 key 到位。

---

## 4. M1 详细任务清单

> **目标**：单用户单项目最小闭环 — 用户注册 → 创建项目 → INSPIRATION 与 Director 对话 → 简化 OUTLINE → WRITING 单章 → 简化 Reviewer textual → APPROVED
>
> **不做项**（已在 `phase1-scope.md §2 M1`）：Reviewer structural / GraphBuilder pending / Stylist / 导入 / 图谱可视化 / 完整用户中心
>
> **总工日**：62 PD（含 3 PD 缓冲）；2 人团队历时约 6.5 周

### 4.1 Track A — 后端基座（23 PD）

- [ ] **M1.A.01** Monorepo 工程化（owner / 1 PD）
  描述：pnpm workspace（apps/api + apps/web + packages/shared）+ tsconfig 严格模式（按 typescript-coding-rules.md）+ eslint + prettier + husky + lint-staged
  依赖：—
  DoD：`pnpm install` 成功；根 `pnpm typecheck && pnpm lint` 通过；commit 触发 lint-staged
  风险：—

- [ ] **M1.A.02** Hono 项目骨架 + 错误码 / 日志契约（1 PD）
  描述：apps/api Hono app + 健康检查 `GET /healthz` + 全局 request_id / trace_id middleware + 结构化 JSON logger + 全局 `app.onError` + `AppError(code, params, httpStatus, logMessage?)` 类（按 `backend/api/m1-api-contract.md` 与 `cross-cutting/i18n-and-error-codes.md §3`）
  依赖：M1.A.01
  DoD：`/healthz` 返 200；所有 API 响应带 `request_id` / `trace_id`；故意抛 `AppError('chapter.not_found', ...)` 接口返回 `{error_code, params, request_id, trace_id}` 不含中文；后端日志有 `api.request_started/completed/failed`
  风险：—

- [ ] **M1.A.03** docker-compose dev 数据层（1 PD）
  描述：PG 16 + AGE 扩展 + Valkey 7 + Gitea 单机；scripts/dev-up.sh 一键启动；按 .env 注入 GITEA_BASE_URL / DB_URL
  依赖：M1.A.01；外部 Gitea 镜像 ready
  DoD：`scripts/dev-up.sh` 后 `psql / redis-cli / curl gitea` 三方都通；AGE 扩展 `LOAD 'age'` 成功
  风险：Gitea 初次启动需手动建 admin token —— 写 README 步骤

- [ ] **M1.A.04** ORM + migration + 身份表（2 PD）
  描述：选用 Drizzle ORM + drizzle-kit；建 initial migration 含 users / tenants / tenant_members 三张表（schema 按 `backend/data/data-model.md §1.0`）
  依赖：M1.A.03
  DoD：`pnpm db:migrate` 落表；`pnpm db:rollback` 回滚成功
  风险：已决策选 Drizzle ORM + drizzle-kit；AGE Cypher / RLS session setup / 少量 PG 特性通过受控 raw SQL 封装在白名单模块，业务层统一走 typed Repository / Service 方法

- [ ] **M1.A.05** Auth Service（3 PD）
  描述：注册（邮箱验证邮件用 Maildev mock）+ 登录（邮箱或用户名）+ argon2 密码 hash + Session cookie + CSRF middleware；session 存 Valkey
  依赖：M1.A.04
  DoD：注册 → 邮件验证 → 登录三接口可调；session cookie HttpOnly + SameSite=Lax；伪造 CSRF 被拒；单测覆盖率 ≥ 70%
  风险：邮件服务 Phase 1 用 Maildev，prod 切真 SMTP 留 M5

- [ ] **M1.A.06** RLS + tenant 注入（1 PD）
  描述：每张业务表加 `tenant_id` + RLS policy；Hono middleware 鉴权后 `SET LOCAL app.tenant_id = $session.tenant_id`
  依赖：M1.A.05
  DoD：故意伪造跨租户查询返 0 行；ORM Repository 层禁直接 raw SQL（lint 规则）
  风险：—

- [ ] **M1.A.07** EventStore 表 + 基础接口（2 PD）
  描述：建 event_store + snapshots 表（按 eventstore-spec.md §3）；实现 `append(event)` / `listEvents(filter)` 接口；不做 deserializer / replay（M2）
  依赖：M1.A.04
  DoD：append 一条 `chapter.metadata_updated` 事件；listEvents 按 entity_ref 拉到；性能 append < 5ms p95
  风险：—

- [ ] **M1.A.08** Project CRUD（2 PD）
  描述：projects 表 + POST/GET/PATCH/DELETE /projects；含 5 题材模板硬编码常量；guidance_level / auto_advance 字段
  依赖：M1.A.06
  DoD：CRUD 4 接口 e2e 通过；跨租户 GET 拿不到他人 project
  风险：—

- [ ] **M1.A.09** OUTLINE / RULES 简化 CRUD（2 PD）
  描述：outlines / volumes / rules / plotlines 4 张表 + 字段级 PATCH 接口（W+ 行级乐观锁，按 `cross-cutting/concurrency-w-plus.md`）；Phase 1 M1 仅需基础 CRUD
  依赖：M1.A.07 / M1.A.08
  DoD：PATCH 带 revision 冲突返 409 + 当前行；无 revision 字段时拒绝
  风险：—

- [ ] **M1.A.10** Chapter 表 + L2 草稿接口（2 PD）
  描述：chapters 表（含 draft_content_temp / draft_revision / draft_session_id / draft_updated_at）+ `PATCH /chapters/{id}/draft` 三层保护 L2 接口
  依赖：M1.A.07
  DoD：5s 静默 / 60s 强制 / beforeunload 三场景接口都能落库；冲突返 409
  风险：—

- [ ] **M1.A.11** Gitea client + 仓库 lifecycle（3 PD）
  描述：封装 `GiteaClient`（createRepo / commit / tag / listVersions / getVersion / diff / revert）；POST /projects 同步建仓（uuid 命名）；commit message 规约 `[source] action: subject`
  依赖：M1.A.03 / M1.A.08；Gitea admin token ready
  DoD：创建 project 后 Gitea 自动建仓；POST /chapters/{id}/publish 写 commit；GET /chapters/{id}/versions 拉到 commit 列表
  风险：Gitea API 限流 — 接 retry 中间件

- [ ] **M1.A.12** LLM Gateway 简化版（3 PD）
  描述：`callStream({ task_kind, messages, model? })` SSE chunk 流式；**内部用 TypeScript 原生 OpenAI-compatible adapter + fetch 调用 provider**；M1 仅接 DeepSeek 官方 OpenAI-compatible API（性价比高，便于开发期省钱）；基础 retry（429 / 网络错误指数退避）；**不做**五层兜底 / 切 provider / 完整路由表（留 M3，含家族内降级 / Kimi / GLM 接入）
  依赖：M1.A.02；DeepSeek key ready；Node.js 原生 fetch / Web Streams 可用
  DoD：调用返回 SSE 流；usage 字段（含 `prompt_cache_hit_tokens`）记到 EventStore `llm.stream_completed`；429 自动 retry 1 次
  风险：key 没到位先用 mock provider（按 OpenAI-compatible request / SSE response 契约模拟）；provider 兼容细节集中封装在 ProviderAdapter，必要时后续接 LiteLLM Proxy 或 New API 类中转站作为外部 adapter

### 4.2 Track B — 核心 Agent 骨架（12 PD）

- [ ] **M1.B.01** Context Orchestrator 骨架（2 PD）
  描述：`assemble({ agent, task, project_id, chapter_id?, budget_tokens })` 装配通用基线 8 项；**不做**Layer A 4 档降级 / Layer B 运行齿轮 / 度量引擎（留 M2）
  依赖：M1.A.07 / M1.A.09
  DoD：返回 AssembledContext 含基线 8 项 + total_tokens；超预算返 BudgetExceededError
  风险：—

- [ ] **M1.B.02** Director Agent 骨架（3 PD）
  描述：INSPIRATION 阶段 Director 引导对话；简化决策（仅"进入下一阶段"判定，不含独立核验 / 反质询 / 节奏聚合）；流式输出
  依赖：M1.A.12 / M1.B.01
  DoD：用户与 Director 多轮对话；用户主动确认后 status 跳 OUTLINE；EventStore 记 `agent.task_completed`
  风险：—

- [ ] **M1.B.03** Writer Agent 骨架（3 PD）
  描述：`POST /chapters/{id}/draft` 触发流式生成 → DRAFTING.streaming 状态 → SSE chunk 推前端 → 完成时 `commit` 到 git；Valkey 短租约 30s 续期
  依赖：M1.A.10 / M1.A.11 / M1.A.12 / M1.B.01
  DoD：单章生成跑通；中断恢复（Ctrl+C 客户端）后租约 30s 后释放；EventStore 记 `chapter.draft_started/completed`
  风险：流式断线 sequence 续传留 Phase 2，M1 仅做基础

- [ ] **M1.B.04** Reviewer textual 单轮（2 PD）
  描述：仅 textual 3 维（style / pacing / consistency_textual）；简化 ReviewReport（无 evidence_refs 完整定位，仅 dimension + conclusion + summary）
  依赖：M1.A.12 / M1.B.01
  DoD：审核完返报告；report 写 review_reports 表；EventStore 记 `review.completed`
  风险：—

- [ ] **M1.B.05** 章节状态机 + EventStore 事件（2 PD）
  描述：6 态状态机 + draft_substate 转移函数；非法转移抛 `chapter.invalid_transition`；写 `chapter.status_changed` / `chapter.draft_autosaved` / `chapter.published`
  依赖：M1.A.07 / M1.A.10
  DoD：状态机图所有合法 transition 单测通过；非法 transition 返 409
  风险：—

### 4.3 Track C — 前端基座（19 PD）

> 与 Track A 并行：Track C 第 1 周可独立推进（C.01-C.03）；从第 2 周起按需对接 A 的接口（必要时用 MSW mock）

- [ ] **M1.C.01** Next.js App Router 项目（1 PD）
  描述：apps/web Next.js 15 App Router + Tailwind + tsconfig 严格 + ESLint
  依赖：M1.A.01
  DoD：`pnpm dev` 起 web；`/healthz` 页可访问
  风险：—

- [ ] **M1.C.02** 状态层 + i18n 骨架（2 PD）
  描述：Zustand store（UI state） + React Query Provider + LanguageProvider（i18n 按 `cross-cutting/i18n-and-error-codes.md`）+ src/i18n/zh-CN.ts 占位 + TranslationKey 类型推导 + utils/format.ts Intl 封装
  依赖：M1.C.01
  DoD：`useTranslation` 在任意 client component 可用；切换 locale 同步 `<html lang>`；缺 key 编译期失败
  风险：—

- [ ] **M1.C.03** ApiError + 全局错误处理（1 PD）
  描述：`src/api/errors.ts::ApiError(errorCode, params, httpStatus, requestId, traceId, logMessage?)` + 全局 fetch wrapper 生成 / 传递 `trace_id`、解析后端 `{error_code, params, request_id, trace_id}` 转 ApiError；toast 显示 `t(error.errorCode, error.params)` 并可附错误编号
  依赖：M1.C.02 / M1.A.02
  DoD：后端故意抛 `chapter.not_found` 前端 toast 显示中文「章节不存在」；前端日志有 `api.request_started/completed/failed`；409 冲突能读取 `current`；API 层无中文字符串
  风险：—

- [ ] **M1.C.04** 登录注册页 + 路由守卫（2 PD）
  描述：`/login` `/register` `/verify-email` 页 + Session 持久化 + 中间件守卫未登录跳 /login
  依赖：M1.A.05 / M1.C.03
  DoD：注册 → 邮件验证 → 登录后跳 /projects；未登录访问 /projects 跳 /login
  风险：—

- [ ] **M1.C.05** 项目列表 + 创建（2 PD）
  描述：`/projects` 列表页 + 新建项目流程（5 题材模板单选 + 标题 + guidance_level）
  依赖：M1.A.08 / M1.C.04
  DoD：列表显示项目卡片；新建后跳 `/projects/{id}`
  风险：—

- [ ] **M1.C.06** 项目工作台外壳（2 PD）
  描述：左侧导航（INSPIRATION / OUTLINE / RULES / KG / WRITING / 设置）+ 右侧主区 + 顶部章节状态指示
  依赖：M1.C.05
  DoD：路由切换流畅；当前阶段高亮；M1 简化版 KG / IMPORT 阶段隐藏
  风险：—

- [ ] **M1.C.07** Director 对话 UI（2 PD）
  描述：消息流 + 输入框 + 流式 SSE chunk 渲染（typing indicator）+ 用户主动「进入大纲阶段」按钮
  依赖：M1.B.02 / M1.C.06
  DoD：用户输入后看到 Director 流式回复；进入下一阶段后状态跳转
  风险：SSE 断线重连留 Phase 2；M1 用户手动刷新即可

- [ ] **M1.C.08** OUTLINE 工作台简化（2 PD）
  描述：树状大纲编辑器（react-arborist 或自研拖拽）+ 字段级 PATCH 调用 + 409 冲突弹窗（M1 简化版：仅"重新加载"按钮）
  依赖：M1.A.09 / M1.C.06
  DoD：增删改大纲节点正常；多 tab 同改触发 409 并重载
  风险：—

- [ ] **M1.C.09** 章节生成 UI（3 PD）
  描述：触发 Writer / 流式渲染 / 暂停 / 恢复 / 重写（局部 / 整章）；底部三按钮工具栏（章节状态机驱动）
  依赖：M1.B.03 / M1.B.05 / M1.C.06
  DoD：触发后流式渲染；暂停后保留已生成；恢复继续；EventStore 时间线可见
  风险：—

- [ ] **M1.C.10** 章节审阅 + Reviewer 报告（2 PD）
  描述：审阅区折叠面板显示 Reviewer textual 3 维报告；USER_REVIEW → APPROVED 一键确认 + 二次确认弹窗
  依赖：M1.B.04 / M1.B.05 / M1.C.09
  DoD：用户确认后 status 跳 APPROVED；EventStore 记 `chapter.approved`
  风险：—

### 4.4 Track D — DevOps + 测试（8 PD）

- [ ] **M1.D.01** GitHub 仓库初始化（1 PD）
  描述：建仓 + main 保护（必须 PR + 至少 1 review + CI 通过）+ PR / issue 模板 + commitlint（按 git-workflow.md：feat/fix/docs/style/refactor/test/chore + scope）
  依赖：—
  DoD：试 push 直接 main 被拒；PR 模板自动加载；commit message 不符合 commitlint 拒绝
  风险：—

- [ ] **M1.D.02** docker-compose 一键启动（2 PD）
  描述：根 docker-compose.dev.yml（PG / AGE / Valkey / Gitea / Maildev / API / Web）+ scripts/dev-up.sh + scripts/dev-reset.sh（清数据库）
  依赖：M1.A.03
  DoD：fresh clone 后 `pnpm install && scripts/dev-up.sh` 5 分钟内全栈起来
  风险：—

- [ ] **M1.D.03** GitHub Actions CI（2 PD）
  描述：PR 触发 → pnpm install + tsc + eslint + 后端单测 + 前端单测 + 构建；merge main 触发可选 staging 部署（Phase 1 staging 留 M5，M1 只到构建）
  依赖：M1.D.01 / M1.A.01 / M1.C.01
  DoD：PR 上 CI 全绿才能 merge；故意 lint 错误 PR 被阻断
  风险：—

- [ ] **M1.D.04** 端到端冒烟用例（3 PD）
  描述：Playwright e2e：注册 → 验证邮件 → 登录 → 创建项目 → 与 Director 对话 → 提交大纲 → 触发 WRITING → 审核通过 → APPROVED；运行在 docker-compose 起的环境
  依赖：M1 全部完成
  DoD：CI 中 e2e 任务跑通；任何一步失败明确报错
  风险：LLM mock provider vs 真 key — Phase 1 M1 e2e 用 mock 保证稳定，真 key 联调单独手测

### 4.5 M1 验收标准（Definition of Done）

- 所有 task 状态 `[x]`，对应 PR 已合主干
- `pnpm typecheck && pnpm lint && pnpm test` 在 main 分支全绿
- e2e 冒烟用例（M1.D.04）CI 跑通
- 单测覆盖率：核心模块（Auth / EventStore / Gitea client / Agent 骨架）≥ 70%
- 手动验收：fresh 环境 docker-compose 起，单人完整跑通注册 → APPROVED 路径，无阻塞错误
- `progress.md` 追加 M1 完成条目；本文档更新对应任务状态

---

## 5. M2 PoR — 完整审核 + 图谱（50 PD / 5 周）

> **目标**：把 M1 的"简化"项补齐 — Reviewer 9 维分层两轮 / GraphBuilder pending 增量 / 图谱可视化 / KG 工作台 / 用户介入路径
>
> 临近启动时（M1 完成 80% 时）按 §4 模板细化到任务粒度

### 5.1 主线任务（PoR 粒度）

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M2.A.01 | GraphBuilder 抽取流水线骨架（10 类节点 + 关系层） | 4 PD | M1 完成 |
| M2.A.02 | pending_patches 表 + by_type 分段 + alignment_status 4 档规则化 | 4 PD | M2.A.01 |
| M2.A.03 | 主归属 plotline 候选推断（规则化标签） | 3 PD | M2.A.01 |
| M2.A.04 | Apache AGE 图 schema 落地（节点 + 边 + Cypher 查询封装） | 3 PD | M2.A.01 |
| M2.A.05 | Knowledge Graph Service（一跳 SQL / 多跳 Cypher 路由） | 2 PD | M2.A.04 |
| M2.B.01 | Reviewer structural 6 维（含 cross_chapter_signals 跨章节奏） | 5 PD | M1 Reviewer textual |
| M2.B.02 | Reviewer 两轮合并（textual + structural → 9 维 ReviewReport）+ task_id 共享 | 3 PD | M2.B.01 |
| M2.B.03 | Context Orchestrator Layer A/B/C 完整（4 档降级 + 4 档运行齿轮 + 熔断） | 5 PD | M1 Orchestrator 骨架 |
| M2.B.04 | 规则化 metrics 度量引擎（节奏 / 一致性等独立度量） | 3 PD | M2.B.03 |
| M2.B.05 | Director 独立核验（resolveEvidence + computeMetrics + 反质询 + 熔断器） | 4 PD | M2.B.04 |
| M2.B.06 | Story Arc 摘要（Reviewer 自动标注 + Arc 结束生成 + 中途增量） | 3 PD | M2.B.03 |
| M2.C.01 | 图谱可视化页（sigma.js + graphology 静态力导向 + 节点点击 / 邻居高亮 / 搜索定位 / 回跳大纲或章节） | 4 PD | M2.A.05 |
| M2.C.02 | KG 阶段完整工作台（卷结构 / plotline / 人物 / 势力 4 区块）— 完全只读 | 3 PD | M2.A.05 |
| M2.C.03 | Reviewer 9 维报告渲染 + 折叠面板 + 证据点击跳源头 | 3 PD | M2.B.02 |
| M2.C.04 | 用户介入路径 UI（手动换模型 / 跳过 / 稍后重试 + Director 决策入口） | 2 PD | M2.B.05 |
| M2.D.01 | M2 e2e 用例追加（含 KG 阶段 + 9 维审核） | 2 PD | 全部 |

**M2 DoD**：9 维报告产出稳定；图谱抽取后 pending → Reviewer → 用户确认 → merge 主图谱链路通；Story Arc 摘要触发 + 装配验证

---

## 6. M3 PoR — 扩展 Agent + Stylist + 五层兜底（35 PD / 3.5 周）

> **目标**：可插拔扩展框架完整 + Stylist 首个实例 + LLM Gateway 五层兜底完整

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M3.A.01 | Extension Registry（注册中心 + 5 扩展点抽象基类 + 执行管线 + capability 系统） | 4 PD | M2 完成 |
| M3.A.02 | extension_agent_configs 表 + 项目级 enable / model_override / config CRUD | 2 PD | M3.A.01 |
| M3.A.03 | Stylist Agent 实例（注册 post_draft + 4 项结构校验 + 模型选择） | 4 PD | M3.A.01 |
| M3.A.04 | Stylist F1/F2 失败兜底（F2 收紧重试 1 次 + 项目级熔断器连续 3 次禁用） | 3 PD | M3.A.03 |
| M3.A.05 | LLM Gateway 五层兜底完整（重试 / 切 provider 同家族 / **家族内**降级 / 切片 / 用户介入） | 5 PD | M1 Gateway 简化版 |
| M3.A.06 | 完整路由表 12 项 task_kind（DeepSeek + Kimi + GLM 三家族）+ user_overrides + provider 健康度路由 + 接入 Kimi/GLM 官方 | 3 PD | M3.A.05 + Kimi/GLM key ready |
| M3.A.07 | BYOK 内部 admin 接口（仅运维，不暴露用户） | 2 PD | M3.A.05 |
| M3.A.08 | 9 类 LLM 错误针对性纠错重试（含 schema 校验失败的主动纠错） | 3 PD | M3.A.05 |
| M3.C.01 | 项目设置面板：Stylist 启用 + 模型选择 + 风格参数 + 路由覆盖 + 降级开关 | 3 PD | M3.A.02 / M3.A.06 |
| M3.C.02 | Stylist 失败 toast + billing polish_failed 标注 + 熔断横幅 | 2 PD | M3.A.04 |
| M3.C.03 | 用户介入对话框（手动换模型 / 跳过 / 稍后重试 / 联系客服） | 2 PD | M3.A.05 |
| M3.D.01 | M3 e2e 追加（启用 Stylist + 故意触发 F2 验证降级 + 熔断） | 2 PD | 全部 |

**M3 DoD**：Stylist 启用后 polish 链路稳定；故意触发 F1/F2 降级成功；五层兜底各层可单独验证

---

## 7. M4 PoR — 导入路径 + 移动端 review（40 PD / 4 周）

> **目标**：覆盖既有作者迁入 + 移动端随时随地决策

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M4.A.01 | 导入解析器（md / docx / txt → 统一 IR） | 4 PD | M3 完成 |
| M4.A.02 | 双轨识别（meta head 自动 / 用户手动标注） | 3 PD | M4.A.01 |
| M4.A.03 | IMPORT_ANALYSIS 状态机 + 分析结果落 EventStore | 2 PD | M4.A.01 |
| M4.A.04 | GraphBuilder 导入语义重建（多文档 + 跨章关联） | 5 PD | M4.A.03 |
| M4.A.05 | Director 导入分析协商（缺失项 / 建议 / 用户确认） | 3 PD | M4.A.03 |
| M4.A.06 | 跨阶段跳转能力（IMPORT_ANALYSIS → 任意阶段 + auto_advance 开关） | 2 PD | M4.A.05 |
| M4.A.07 | AI 生成内容标识注入（导出元数据 `Generated with AI assistance`） | 1 PD | M3 完成 |
| M4.C.01 | 导入分析确认页（解析结果 + 缺失项 + 用户决策 UI） | 4 PD | M4.A.03 |
| M4.C.02 | 移动端响应式简化 UI（项目列表 + 章节阅读 + 审核报告 + Director 决策） | 5 PD | M3 完成 |
| M4.C.03 | 灵感记录页（移动端优先，自由文本 + 离线本地缓存）+ inspirations 表 | 3 PD | — |
| M4.C.04 | 灵感离线合并（revision 冲突处理 + 轻量用户确认）+ pending_sync 队列 | 3 PD | M4.C.03 |
| M4.C.05 | 项目操作日志页（基于 EventStore 渲染时间线 + 折叠 + 搜索） | 3 PD | M3 完成 |
| M4.D.01 | M4 e2e 追加（导入 docx → 重建 → 跳到 WRITING 阶段） | 2 PD | 全部 |

**M4 DoD**：导入路径全流程跑通；移动端 review 决策可用；灵感离线编辑合并验证

---

## 8. M5 PoR — 计量 + 监控 + 备份 + 打包 + CI/CD（35 PD / 3.5 周）

> **目标**：内测就绪 — Quota / 监控 / 备份 / 部署管线全配齐

| 编号 | 任务 | 估工日 | 依赖 |
|---|---|---|---|
| M5.A.01 | Quota Service（4 类配额 + 软硬区分 + 存量保留原则） | 4 PD | M4 完成 |
| M5.A.02 | `llm_usage_events` 报表查询 + `quota_monthly_buckets` 重算脚本 | 2 PD | M5.A.01 |
| M5.A.03 | LLM Gateway 计费集成（4 类 token 系数 + 降级实价 + provider cost_multiplier） | 3 PD | M5.A.01 |
| M5.A.04 | 内测期配额占位数值落配置（input 500K + output 100K / 5 项目 / 500MB / 项目月成本 ¥30） | 1 PD | M5.A.01 |
| M5.A.05 | 项目数据包导出 zip（git bundle + JSON + meta head + SSE 流式） | 3 PD | M3 完成 |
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
- [→] M1.A.05 Auth Service（@alice / 2026-04-29 起 / 3 PD）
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
| R3 | TipTap markdown ↔ 富文本转换丢信息 | 用户复杂排版（表格 / 嵌套引用） | 编辑器体验下降 | 中 | M1 已限定 markdown 子集（不支持表格 / HTML 嵌入）；用户教育 + 文档 |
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

```
W1 (起跑)
  Track A: A.01 → (A.02 / A.03)
            A.03 → A.04
  Track C: C.01 (与 A.01 并行)
  Track D: D.01 (Day 1) → D.02

W2 (基座成型)
  Track A: A.04 → A.05 → A.06
            A.04 → A.07 / A.08
  Track B: B.01 (依赖 A.07)
  Track C: C.02 → C.03 (依赖 A.02 错误码契约)
  Track D: D.03 (依赖 A.01 / C.01)

W3 (业务表 + Gitea/LLM)
  Track A: A.09 / A.10 / A.11 / A.12
  Track C: C.04 → C.05 → C.06

W4 (Agent + 业务 UI)
  Track B: B.02 (依赖 A.12+B.01) / B.03 (依赖 A.10+A.11+A.12+B.01)
  Track C: C.07 (依赖 B.02) / C.08 (依赖 A.09)

W5 (审核 + 收尾 UI)
  Track B: B.04 / B.05
  Track C: C.09 (依赖 B.03) / C.10 (依赖 B.04+B.05)

W6 (联调 + 冒烟)
  Track D: D.04 (依赖 M1 全部)
  全员: bug 修复 + DoD 验收
```

> 关键路径：A.01 → A.04 → A.07 → B.01 → B.03 → C.09 → D.04（共约 16 PD 串行最长链）
> 缓冲位：W6 留出 1 周专门吸收延迟与 bug 修复
