<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：提供工程规则的唯一入口、topic 路由与维护边界。
-->

# Codex 工程规则索引

> 工程规范唯一入口。按任务选择 topic；产品与架构真相源在 [`docs/README.md`](../docs/README.md)。

## 加载协议

1. 修改仓库：加载「工作流」及命中的专项 topic。
2. 只读解释 / 审查：只加载直接相关 topic；无需读取完整规则集。
3. 工具失败：先读「失败处理」，再按错误关键词检索「已知问题」；禁止整库预读。
4. 规则冲突：用户当轮指令 > 项目 `AGENTS.md` > 本索引及专项规则；不得降低安全底线。

## Topic 路由

| Topic | 触发条件 | 加载 |
|---|---|---|
| 工作流 | 任何仓库内容修改 | [`codex-workflow.md`](rules/codex-workflow.md) |
| TypeScript | `.ts/.tsx`、API、共享类型 | [`typescript-coding-rules.md`](rules/typescript-coding-rules.md) |
| 测试 | TypeScript 测试、mock、覆盖率 | [`typescript-testing-rules.md`](rules/typescript-testing-rules.md) |
| 资源生命周期 | 后台任务、流、连接、子进程、定时器 | [`concurrency-resource-safety.md`](rules/concurrency-resource-safety.md) |
| Python | Python 工具或迁移辅助脚本 | [`python-coding-rules.md`](rules/python-coding-rules.md) |
| Git / CI | 分支、commit、push、PR、CI | [`git-workflow.md`](rules/git-workflow.md) |
| Issue | 新模块、跨层契约、复杂任务拆解或按依赖批量推进 | [`issue-workflow.md`](rules/issue-workflow.md) |
| 语言与注释 | 技术解释、文档、关键代码注释 | [`language.md`](rules/language.md) |
| Markdown 图 | 新增、修改或诊断文档图 | [`markdown-diagrams.md`](rules/markdown-diagrams.md) + 按选型加载 [`markdown-plantuml`](skills/markdown-plantuml/SKILL.md) 或 [Archify](../.claude/skills/archify/SKILL.md) |
| 失败处理 | 命令、工具、权限、网络或测试失败 | [`tool-failure.md`](rules/tool-failure.md) |
| 已知问题 | 错误现象命中既有坑点 | 按关键词检索 [`known-issues.md`](known-issues.md) |

## 维护边界

- `docs/` 记录产品决议；`codex-rules/` 只记录执行纪律，两处不复制。
- 工具配置与脚本是可执行真相源；规则只说明不可由配置表达的约束，不抄配置清单。
- 跨 topic 约束只保留一个真相源，其余文件链接引用；新增内容优先并入现有 topic。
