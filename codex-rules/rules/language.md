# 语言规则

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）

---

- 与用户对话：中文。
- `docs/` 文档：中文，标准英文术语可保留英文。
- 代码注释：中文为主，标准英文术语、协议名、API 名保持原文。
- 提交信息：中文描述。
- API 错误响应：不返回中文文案，只返回 `error_code` 和 `params`，由 i18n 层渲染。
- 用户可见 UI 文案：Phase 1 使用 zh-CN，仍按 i18n key 管理。

## 用户解释偏好

- 用户不熟悉 TypeScript、数据库、前端工程和网络通信，正在学习 Agent 开发；解释时先用通俗语言说明目的、边界和风险，再补实现细节。
- 用户熟悉 Linux 操作系统、资源调度、内存管理、C/C++/Python；讲解新概念时优先用这些背景类比，例如把 RLS 类比为数据库内核级访问控制，把 Repository 类比为稳定的系统调用边界。
- 避免只说缩写或术语。第一次提到 DTO、SSE、HTTP、cookie、CSRF、RLS、ORM、migration、hook、provider 等概念时，要补一句“它在本项目里做什么”。
- 当用户问“这样会不会...”这类架构担忧时，先回答结论，再解释权衡，不把问题直接推回给用户。

## 代码注释要求

- 关键业务规则必须有中文注释，尤其是状态机、Agent 编排、审核阻塞、GraphBuilder pending、额度限制和内容安全。
- 跨层契约必须有中文注释，尤其是 API DTO、EventStore payload、SSE chunk、错误码 params。
- 并发和资源生命周期必须有中文注释，说明谁创建、谁释放、失败时怎么收尾。
- 数据库隔离和 raw SQL 白名单必须有中文注释，说明 tenant_id / RLS / revision / transaction 的作用。
- 非显而易见的 TypeScript 类型技巧必须有中文注释，说明为什么需要 branded type、discriminated union 或 zod 推导。
