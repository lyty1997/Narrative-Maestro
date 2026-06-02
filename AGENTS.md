# Narrative Maestro - 项目规范

## 核心原则

**先设计，后编码。** 任何开发工作开始前，必须先与用户共同完成设计文档，经用户确认后方可动手写代码。

## 工作流程

1. 与用户讨论并编写产品架构设计文档
2. 与用户讨论并编写技术规范文档
3. 用户确认所有设计文档无误
4. 方可进入编码阶段

当前 Phase 1 产品架构设计、技术规范与核心 Agent / 服务 spec 均已由用户确认。后续若出现范围、接口、状态机、数据模型或错误码变更，必须先更新对应真相源文档，再进入代码修改。

## 技术栈（已确认）

- 后端：TypeScript + Hono
- 前端：React + Next.js
- 数据层：PostgreSQL + JSONB + Apache AGE（图谱）+ Valkey（缓存）
- 版本存储：章节正文用 Gitea（每项目一仓库，HTTP API 调用），结构化数据用 EventStore（PG 表 + 按需快照）；详见 `docs/cross-cutting/git-governance.md`
- LLM：Phase 1 接入 DeepSeek（V3 / R1）+ Moonshot Kimi（v1-8k / 32k / 128k）+ 智谱 GLM（4 / 4-flash / 4-plus）三家中文优化模型；LLM Gateway 用 TypeScript 原生 OpenAI-compatible adapter + fetch 适配多 provider；Anthropic Claude / GPT / Gemini 留 Phase 2 评估
- 编码前查看 `codex-rules/rules/codex-workflow.md`、`codex-rules/rules/typescript-coding-rules.md` 和 `codex-rules/rules/typescript-testing-rules.md`
- 涉及 Python 工具脚本、并发资源、Git、语言、Markdown 图或工具失败处理时，查看 `codex-rules/rules/` 下对应规范

### 存储栈选型原因

选择 PostgreSQL + JSONB + Apache AGE + Valkey 是为了**彻底规避开源数据库的许可传染风险**，保证 SaaS 与自托管两种商业路径都打开：
- PostgreSQL（BSD-like）/ Valkey（BSD-3）/ Apache AGE（Apache 2.0）全部商业友好
- 避开 MongoDB 的 SSPL 与 Neo4j 社区版的 GPL v3
- 单主库统一承担关系 / 文档 / 图三种形态，运维与事务一致性双赢

## 交付目标

- 完整架构设计 + 核心骨架代码
- 设计和实现满足“高内聚，低耦合”的标准

## Codex 工作约束

- 任务开始前先读 `docs/README.md` 定位对应 spec；实现时以当前真相源文档为准。
- 手工编辑文件使用 `apply_patch`；不得回滚用户已有改动。
- 代码改动后运行相关 typecheck / lint / test；无法运行时说明原因。
- UI 改动必须做实际渲染或截图验证。
- 工具失败后先分析原因再重试；已确认的新坑点沉淀到 `codex-rules/known-issues.md`。
- 任务结束时追加 `docs/archive/progress.md`，记录时间、主题、完成内容和遗留问题。

## 用户协作与解释规范

- 用户不熟悉 TypeScript、数据库、前端工程和网络通信，正在学习 Agent 开发；解释相关问题时必须通俗易懂，先讲“为什么”和“它解决什么问题”，再讲实现细节。
- 用户已有技术背景是 Linux 操作系统、资源调度、内存管理等偏底层技术，以及 C/C++/Python。解释 TypeScript、数据库、前端概念时，优先类比这些熟悉领域。
- 代码注释必须到位：关键业务规则、跨层契约、并发/资源生命周期、数据库隔离、Agent 编排边界、非显而易见的 TypeScript 类型技巧都要写中文注释。
- 不用术语堆砌替代解释；引入 ORM、RLS、DTO、SSE、HTTP、cookie、CSRF、React Query 等概念时，要用一句话说明它在本项目中的角色。




