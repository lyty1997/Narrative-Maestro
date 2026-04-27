# Narrative Maestro - 项目规范

## 核心原则

**先设计，后编码。** 任何开发工作开始前，必须先与用户共同完成设计文档，经用户确认后方可动手写代码。

## 工作流程

1. 与用户讨论并编写产品架构设计文档
2. 与用户讨论并编写技术规范文档
3. 用户确认所有设计文档无误
4. 方可进入编码阶段

## 技术栈（已确认）

- 后端：TypeScript + Hono
- 前端：React + Next.js
- 数据层：PostgreSQL + JSONB + Apache AGE（图谱）+ Valkey（缓存）
- 版本存储：章节正文用 Gitea（每项目一仓库，HTTP API 调用），结构化数据用 EventStore（PG 表 + 按需快照）；详见 `docs/cross-cutting/git-governance.md`
- LLM：Phase 1 接入 DeepSeek（V3 / R1）+ Moonshot Kimi（v1-8k / 32k / 128k）+ 智谱 GLM（4 / 4-flash / 4-plus）三家中文优化模型；LLM Gateway 内部用 LiteLLM 适配多 provider；Anthropic Claude / GPT / Gemini 留 Phase 2 评估
- 编码前查看typescript-coding-rules.md和typescript-testing-rules.md

### 存储栈选型原因

选择 PostgreSQL + JSONB + Apache AGE + Valkey 是为了**彻底规避开源数据库的许可传染风险**，保证 SaaS 与自托管两种商业路径都打开：
- PostgreSQL（BSD-like）/ Valkey（BSD-3）/ Apache AGE（Apache 2.0）全部商业友好
- 避开 MongoDB 的 SSPL 与 Neo4j 社区版的 GPL v3
- 单主库统一承担关系 / 文档 / 图三种形态，运维与事务一致性双赢

## 交付目标

- 完整架构设计 + 核心骨架代码
- 设计和实现满足“高内聚，低耦合”的标准
