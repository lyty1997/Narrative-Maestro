<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Narrative Maestro 文档导航》的设计内容、约束与维护边界。
-->

# Narrative Maestro 文档导航

> 文档体系按 **前后端分离 / 层级分离 / 模块分离** 三个维度组织。本 README 是文档地图；按你要找的内容跳到对应入口。

---

## 目录结构

```
docs/
├── README.md                              本文件 — 文档导航
├── user-guide.md                          本地试用手册（启动、项目与创作工作台）
├── architecture.md                        系统总架构（系统级总览，瘦身后约 1100 行）
├── phase1-scope.md                        Phase 1 范围硬边界（做什么 / 不做 / 留 Phase 2）
├── implementation-plan.md                 Phase 1 实施路线图（M1 详细任务 + M2-M5 PoR + sprint 模板）
├── refactoring-plan.md                    M1a 与 M1b 之间的全仓减熵与防回归专项（RF01–RF29）
│
├── backend/                               后端
│   ├── api/                               API 契约
│   │   └── m1-api-contract.md             M1 API / DTO / 日志契约
│   ├── agents/                            Agent 智能层
│   │   ├── director-spec.md
│   │   ├── writer-spec.md
│   │   ├── reviewer-spec.md
│   │   ├── graphbuilder-spec.md
│   │   └── stylist-spec.md
│   ├── services/                          平台服务层
│   │   ├── context-orchestrator-spec.md
│   │   ├── agent-tools-spec.md
│   │   ├── llm-gateway-spec.md
│   │   ├── auto-review-spec.md             M1 自动审核 + 作者创作意图 + 冻结审核基线
│   │   └── chapter-publish-spec.md         章节 publish/revert/版本读链设计（A.11）
│   └── data/                              数据层
│       ├── eventstore-spec.md
│       ├── data-model.md
│       └── repository-and-transaction-contract.md  M1 Repository / 事务 / 请求管线手册
│
├── frontend/                              前端模块
│   ├── m1-frontend-contract.md            M1 路由 / API client / 状态 / SSE / 错误处理
│   ├── director-and-author.md             Director 组织起草 / 手写 / 采纳
│   ├── editor-and-author-mode.md          TipTap 编辑器 + 三层草稿保护
│   └── pwa-offline.md                     PWA 离线 + 灵感合并
│
├── cross-cutting/                         横切关注点（跨前后端 / 跨模块）
│   ├── concurrency-w-plus.md              W+ 并发方案
│   ├── content-safety.md                  4 层内容合规防御
│   ├── quota-billing.md                   计量与限额
│   ├── git-governance.md                  Gitea 治理
│   ├── i18n-and-error-codes.md            i18n + 全栈错误码契约
│   ├── document-diagram-system.md          Archify + PlantUML 文档插图系统
│   ├── deployment-and-operations.md       运维与部署（拓扑/2G 调优/备份/健康探针）
│   └── security-boundary.md               安全边界（认证/限流/会话/威胁模型）
│
├── contracts/                             文档工程机器契约
│   └── archify.json                       Archify 固定版本、入口与目录摘要
├── diagrams/                              Archify Typed JSON + HTML + PNG 三联产物
│   └── README.md                          图表目录落位说明
│
├── archive/                               历史归档（不主动维护，只追加）
│   ├── design-discussions.md
│   └── progress.md
│
└── market-research/                       市场调研
    ├── chinese-webnovel-narrative-structures.md
    ├── competitive-assessment.md
    ├── competitor-analysis.md
    ├── market-demand.md
    ├── plottr-deep-dive.md
    └── quark-ai-writing.md
```

---

## 按问题找文档

| 我想知道... | 去哪份文档 |
|---|---|
| 如何启动并试用当前网页 | [user-guide.md](user-guide.md) |
| Phase 1 要做什么 / 不做什么 | `phase1-scope.md` |
| M1 新书和旧书怎样验收，M2 长篇质量、容量如何分开签收 | [实施路线 §4.5、§5](implementation-plan.md) |
| M1 新增命令、版本存储与失败证据 | [接口 §10.1–10.6](backend/api/m1-api-contract.md) · [数据 §8](backend/data/data-model.md) · [事件 §11.1](backend/data/eventstore-spec.md) |
| #348 MCP 主入口与 M1 重划（主入口已确认，单次创作授权修订已确认） | [M1a、M1b、M1c 与子任务 DAG](implementation-plan.md#348-m1-增补验收) · [五种角色与完整流程](backend/services/agent-tools-spec.md#mcp-主入口与角色分工) · [工具契约](backend/api/m1-api-contract.md#外部写作工具契约) · [实机验收](cross-cutting/cli-acceptance.md#mcp-主入口验收) · [跨机自动化验收](cross-cutting/cross-machine-automation.md) |
| #348 在 M1a 签收后如何保护现有行为并收敛重复业务规则 | [RF 专项范围与验收](refactoring-plan.md) · [RF01–RF29 直接前置](refactoring-plan.md#41-整体依赖) · [M1b 准入](implementation-plan.md#子任务-dag) |
| #348 长期无人值守测试（已确认） | [范围与验收](cross-cutting/cross-machine-automation.md#长期无人值守方案) · [任务与依赖](implementation-plan.md#长期测试子任务已确认) · [授权边界](cross-cutting/security-boundary.md#长期实验授权已确认) · [运行与回退](cross-cutting/deployment-and-operations.md#专用来宾的长期调试已确认) |
| #348 Windows 零终端、跨机创作与浏览器批准（体验已确认，自部署网关已确认） | [托盘](frontend/director-and-author.md#windows-托盘与作品授权管理348-已确认) · [工作台逐项验收](frontend/m1-frontend-contract.md#windows-跨机工作台验收) · [本地网关与 SSH 专用通道](cross-cutting/security-boundary.md#windows-浏览器专用-web-入口) · [浏览器批准](backend/api/m1-api-contract.md#windows-浏览器批准作品授权) |
| #348 Linux 原站「设置 → 账号管理」签发设置码（已确认） | [原站首登和部署](cross-cutting/security-boundary.md#linux-原站生产首登599-已确认) · [首位管理员](cross-cutting/security-boundary.md#写作机本机签发设置码) · [管理页](frontend/m1-frontend-contract.md#写作机账号管理) · [接口](backend/api/m1-api-contract.md#写作机原站设置码接口) · [H05、H06 与 H01](implementation-plan.md#348-m1-增补验收) |
| #348 [授权到期时 Writer 和 Reviewer 怎么处理](backend/services/agent-tools-spec.md#创作授权到期时的在途任务)，何时可以启动 Reviewer，如何处理断线、改稿和双宿主争用 | [独占审核](backend/agents/reviewer-spec.md#同书独占审核) · [作品互斥](backend/data/repository-and-transaction-contract.md#作品级审核互斥) · [逐操作恢复](backend/data/repository-and-transaction-contract.md#逐操作恢复) · [M05](cross-cutting/cli-acceptance.md#双宿主前置验收) · [反例](cross-cutting/cli-acceptance.md#独占审核与操作恢复反例) |
| 外部角色可以取得哪些材料，哪些图谱变更能生效 | [上下文](backend/services/context-orchestrator-spec.md#外部任务取材) · [图谱](backend/agents/graphbuilder-spec.md#外部章节抽取) · [存储](backend/data/data-model.md#外部任务与章节事实) · [事件](backend/data/eventstore-spec.md#外部图谱决定) · [作者决定](frontend/director-and-author.md#核对外部创作结果) |
| 怎样用 CLI 搜书、让 Codex 或子代理接管 Director 并共享历史（原 CLI 基线） | [命令与分工 §3.4](backend/services/agent-tools-spec.md) · [网页 §3.1](frontend/director-and-author.md) · [授权 §2.1](cross-cutting/security-boundary.md) · [接口 §10.7](backend/api/m1-api-contract.md) · [存储 §8.1](backend/data/data-model.md) |
| M1 #348 如何安装原生客户端、跨机协作和核对贡献来源 | [当前用法](../README.md#让本机助手配对) · [增补验收](implementation-plan.md#348-m1-增补验收) · [独立工具与客户端](backend/services/agent-tools-spec.md#35-发现与连接提案) · [跨机边界](cross-cutting/security-boundary.md#22-两台自管机器提案) |
| 服务已启动，怎样只用一条命令连接写作机 | [设备登录（体验已确认）](backend/services/agent-tools-spec.md#用-auth-登录写作机) · [信任边界](cross-cutting/security-boundary.md#设备码登录) · [验收要求](cross-cutting/cli-acceptance.md#设备码登录验收) |
| #348 怎样一次安装、按书共享授权、隔离账号和工作空间 | [按书共享](backend/services/agent-tools-spec.md#按书共享委托与租户隔离) · [无感调用](backend/services/agent-tools-spec.md#有效委托期间无感调用) · [安装与迁移](backend/services/agent-tools-spec.md#351-安装一次各入口分别验证) · [验收对照](cross-cutting/cli-acceptance.md#有效委托期间无感调用) |
| 自建与 SaaS 的边界在哪里，如何验证多租户隔离 | [架构 §2.5](architecture.md#25-手机外部-agent-和可选本地服务) · [开放条件](cross-cutting/security-boundary.md#saas-开放前的隔离条件) · [隔离对照](cross-cutting/cli-acceptance.md#多租户隔离对照) |
| 怎样在 Windows Antigravity 和 Linux 写作机核对自动发现、交稿和授权周期 | [实机步骤与记录表](cross-cutting/cli-acceptance.md) |
| 首次怎样添加电脑、在任意目录调用工具，如何选择分享截止 | [连接向导](backend/services/agent-tools-spec.md#352-首次添加电脑) · [独立命令](backend/services/agent-tools-spec.md#354-在任意目录分次调用) · [官方 Skill](backend/services/agent-tools-spec.md#355-官方-skill-发现) · [自动收回](cross-cutting/security-boundary.md#作者离开后自动收回授权) |
| #348 换助手、跨进程继续和 本人主动延长如何实现 | [交接与委托](backend/api/m1-api-contract.md#单书交接和委托绑定) · [创作周期](backend/api/m1-api-contract.md#作者活动与自动收回) · [授权存储](backend/data/data-model.md#委托与交接增量) · [事务](backend/data/repository-and-transaction-contract.md#8-service-facade) · [验收依赖](implementation-plan.md#348-m1-增补验收) |
| 送审后继续写、取消旧审核、换稿和故障重试 | [作者操作](frontend/editor-and-author-mode.md) · [审核 §11](backend/services/auto-review-spec.md) · [写作进程恢复](backend/agents/writer-spec.md) |
| 本地网页真实试用、计价和费用未明的处理 | [模型网关 §10](backend/services/llm-gateway-spec.md) · [费用保护 §3.1](cross-cutting/quota-billing.md) · [对外开放边界](cross-cutting/security-boundary.md) |
| Markdown / TXT 迁入、缺章摘要、未来约束与正式前情 | [迁入与取材 §5](backend/agents/director-spec.md) · [产品边界 §2](phase1-scope.md) |
| 如何编排卷章、判断换稿后哪版已定稿，分别导出工作稿和定稿 | [章节编排、定稿与导出](frontend/editor-and-author-mode.md) |
| 预写情节怎样随大纲调整，何时能使用场景卡片 | [渐进规划与场景卡片 §5](frontend/director-and-author.md) |
| 改大纲后怎样恢复旧稿，何时更新图谱 | [版本恢复](frontend/editor-and-author-mode.md) · [GraphBuilder §3.1](backend/agents/graphbuilder-spec.md) |
| 迟到候选能否对照，跳写时怎样查出提前泄露 | [委托候选 §10.1](backend/api/m1-api-contract.md) · [Reviewer §4.2、§6.2](backend/agents/reviewer-spec.md) |
| 无审核报告怎样确认图谱，删除源章怎样保留独立段 | [候选采纳 §7.4](backend/agents/graphbuilder-spec.md) · [改稿影响 §2](phase1-scope.md) |
| 账号级灵感集、手机、外部 Agent 和本地服务怎样分工 | [M3 灵感集 §6](frontend/pwa-offline.md) · [客户端边界 §2.5](architecture.md) |
| 这周 sprint 干哪些 task / 工日估算 | `implementation-plan.md` |
| 系统总架构 / 模块清单 / 创作流程状态机 | `architecture.md` |
| M1 API / DTO / SSE / 前后端日志契约 | `backend/api/m1-api-contract.md` |
| Director / Writer / Reviewer / GraphBuilder / Stylist 的行为规范 | `backend/agents/<name>-spec.md` |
| 上下文装配 / token 预算 / Layer A/B/C 治理 | `backend/services/context-orchestrator-spec.md` |
| Agent 公共工具箱 / 独有工具箱 / Orchestrator 私有工具 | `backend/services/agent-tools-spec.md` |
| LLM 调用 / 流式 SSE / 五层兜底 / 路由表 | `backend/services/llm-gateway-spec.md` |
| M1 自动 Reviewer / 创作意图 / 审核基线冻结与恢复 | `backend/services/auto-review-spec.md` |
| 章节 publish / revert / 版本读 / 跨存储一致性（A.11） | `backend/services/chapter-publish-spec.md` |
| 事件溯源 / 事件命名规范 / Schema 演进 | `backend/data/eventstore-spec.md` |
| PG 表结构 / AGE 图 schema / Git 布局 / ERD | `backend/data/data-model.md` |
| M1 Repository / 事务 / RLS / 幂等请求管线 | `backend/data/repository-and-transaction-contract.md` |
| M1 前端路由 / API client / 状态 / SSE / 错误处理 | `frontend/m1-frontend-contract.md` |
| 怎样让 AI 直接写第一章、和 Director 商量或独立手写 | [对话与手写](frontend/director-and-author.md) |
| TipTap 编辑器 / 三层草稿 / A1-A6 决议 | `frontend/editor-and-author-mode.md` |
| PWA 离线 / Service Worker / 灵感合并 | `frontend/pwa-offline.md` |
| 多 tab 并发 / W+ 行级乐观锁 | `cross-cutting/concurrency-w-plus.md` |
| 内容合规 4 层 / ContentSafetyService | `cross-cutting/content-safety.md` |
| Token 计费粒度 / 4 类配额 / 内测期占位 | `cross-cutting/quota-billing.md` |
| Gitea lifecycle / commit 规约 / 备份 | `cross-cutting/git-governance.md` |
| i18n 类型驱动 / 错误码契约 | `cross-cutting/i18n-and-error-codes.md` |
| Archify / PlantUML 选型 / 文档插图产物与验收 | `cross-cutting/document-diagram-system.md` |
| Archify 图表源与生成物放在哪里 | `diagrams/README.md` |
| 部署拓扑 / 2G 调优 / Caddy TLS / COS 备份 / 健康探针 | `cross-cutting/deployment-and-operations.md` |
| 认证准入 / HTTP 限流 / 会话安全 / 威胁模型 / 网络暴露 | `cross-cutting/security-boundary.md` |
| 历史讨论 / 已发生进度 | `archive/` |

---

## 维护原则

1. **真相源唯一**：每个决议有且仅有一份真相源 spec；架构层只保留**指针 + 摘要**，避免内容重复
2. **每份 spec 顶部声明定位（统一文档头风格）**：真相源 spec 一律用「定位 / 真相源 / 联动文档」行（例：`> 后端数据层 | 真相源 | 与 …联动`），写明真相源属性 + 关联章节；**不用会随时间腐烂的「版本 / 日期 / 状态」戳**——日期戳一旦冻结就与实际脱节（正是本类文档漂移的根源）。例外两类可保留版本戳：顶层规划总览（`architecture.md` / `phase1-scope.md` / `implementation-plan.md`，整体版本化）与 `market-research/` 时点调研（快照本就该带日期）
3. **跨文档引用用相对路径**：同目录直接 `xxx.md`，跨目录 `../target/xxx.md`
4. **新决议落地流程**：
   - 先改对应 spec（真相源）
   - 回 `architecture.md` 同步摘要指针
   - `archive/progress.md` 追加时间线条目
   - 必要时更新 `phase1-scope.md` 范围决议
   - 更新 `implementation-plan.md` 任务状态
5. **历史归档不回写**：`archive/design-discussions.md` 和 `archive/progress.md` 是工程历史，被新决议覆盖时加 📌 后续更新指针，不删旧内容

---

## 编码期对照

每个 task 实现时严格对照对应 spec：

- 实现某个 Agent → 对应 `backend/agents/<name>-spec.md`
- 实现 M1 API / DTO / 前后端日志 → `backend/api/m1-api-contract.md`
- 实现 PG Repository / 事务 / 请求管线 → `backend/data/repository-and-transaction-contract.md`
- 实现 M1 前端路由 / API client / SSE / 错误处理 → `frontend/m1-frontend-contract.md`
- 实现 LLM 调用 → `backend/services/llm-gateway-spec.md`
- 写数据库迁移 → `backend/data/data-model.md` + `eventstore-spec.md`
- 实现编辑器 → `frontend/editor-and-author-mode.md`
- 处理并发冲突 → `cross-cutting/concurrency-w-plus.md`
- 写错误处理 → `cross-cutting/i18n-and-error-codes.md`

工程规范不在 `docs/` 重复维护；从 [`codex-rules/README.md`](../codex-rules/README.md) 按 topic 加载。
