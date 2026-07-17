<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《TypeScript 测试规则》涉及的工程纪律、执行边界与验证要求。
-->

# TypeScript 测试规则

> 实际命令、框架配置与覆盖率采集以仓库配置为准。

## 选型与组织

- 单元 / API 契约用 Vitest（Hono test client）；React 用 Testing Library；浏览器交互 / 视觉用 Playwright；外部服务用隔离容器。
- `tests/` 镜像 `src/`；fixture 与 helper 独立，测试不得依赖生产私有状态。

## 必测风险

- 核心 Auth、Tenant、EventStore、LLM Gateway、状态机、Context Orchestrator 覆盖率不低于 80%。
- 必测失败路径：revision 冲突、RLS 隔离、provider 失败、SSE 断线、额度阻塞及本次修复的回归点。
- 每个 API 覆盖成功 schema、输入校验、未认证 / CSRF、跨租户、业务错误码与 HTTP 映射；共享 DTO 变更同步验证前后端运行时契约。

## 可重复与收尾

- LLM 不用真实 key；外部系统用 deterministic fake / mock / 隔离容器；时间、随机 ID 可注入并固定。
- 异步断言必须 `await`；测试结束不得残留 timer、listener、server、stream 或连接；SSE 断言 chunk 顺序、done 与 error。
- React Query 乐观更新要测失败回滚；表单测校验 / 提交 / 错误；关键 UI 交互除自动测试外还须实际截图验证。
