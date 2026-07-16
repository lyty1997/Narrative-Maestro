# 语言与注释

## 沟通

- 对话与 `docs/` 使用中文，标准术语 / API 名保留英文；提交格式见 [`git-workflow.md`](git-workflow.md)。
- 用户熟悉 Linux、资源调度、内存管理、C/C++/Python，但正在学习 TypeScript、数据库、前端与网络：先给结论及“为什么 / 解决什么”，再讲实现；优先用熟悉领域类比。
- 首次出现 DTO、SSE、HTTP、cookie、CSRF、RLS、ORM、migration、hook、provider 等术语时，用一句话说明其项目角色。
- 架构担忧先回答结论和权衡，不把问题原样推回用户。

## 文案与注释

- API 错误只返回 `error_code` + `params`；用户文案使用 zh-CN i18n key。
- 中文注释解释“为什么”和边界，不复述代码。必须覆盖非显而易见的业务规则 / 状态机、Agent 编排、跨层 DTO / event / SSE、并发资源生命周期、tenant / RLS / transaction、类型技巧与安全白名单。
