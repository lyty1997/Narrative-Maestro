# TypeScript 测试规范

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 适用范围：TypeScript 后端、Next.js 前端、共享包与端到端契约测试。

---

## 1. 测试框架

- 单元测试优先使用 `vitest`。
- React 组件测试使用 Testing Library。
- API 契约测试可用 `vitest` + Hono test client。
- 浏览器级交互和视觉回归使用 Playwright 或 Codex 浏览器能力。
- 外部服务集成测试使用 testcontainers 或 docker-compose 隔离。

---

## 2. 目录与命名

- 测试放在 `tests/`，结构镜像 `src/`。
- 文件名使用 `*.test.ts` / `*.test.tsx`。
- fixture 放在 `tests/fixtures/`。
- 测试 helper 放在 `tests/helpers/`，不得依赖生产私有状态。

---

## 3. 覆盖率要求

- 核心模块覆盖率不低于 80%：Auth、Tenant、EventStore、LLM Gateway、状态机、Context Orchestrator。
- 高风险逻辑必须覆盖失败路径：409 revision 冲突、RLS 隔离、LLM provider 失败、SSE 断线、额度阻塞。
- 纯 UI 展示组件可降低覆盖率，但关键交互必须有测试或截图证据。

---

## 4. Mock 策略

- LLM 调用默认使用 deterministic mock provider；不得在自动测试中消耗真实 key。
- 邮件用 Maildev 或 mock adapter。
- Gitea、PostgreSQL、Valkey 的集成测试使用隔离容器。
- 时间相关测试使用 fake timers 或固定 clock。
- 随机 ID 生成要注入 generator，测试中使用固定值。

---

## 5. API 与契约测试

每个 API 至少覆盖：

- 成功响应 schema。
- zod 校验失败。
- 未登录 / CSRF 失败。
- 跨租户访问失败。
- 业务错误码和 HTTP status 映射。

共享 DTO 变更必须同时更新前后端测试，避免类型同步但运行时契约漂移。

---

## 6. 前端测试与视觉验证

- React Query mutation 必须测试乐观更新和失败回滚。
- 表单必须测试校验、提交中状态、错误展示。
- 编辑器 / 图谱 / 工作台类 UI 修改后必须截图验证桌面与移动端关键视口。
- 截图发现遮挡、溢出、空白 canvas、文本重叠时，修复后重新截图。

---

## 7. 异步测试纪律

- 异步断言必须 `await`。
- 不允许测试结束后残留 timer、listener、server、DB connection。
- 流式 SSE 测试必须验证 chunk 顺序、done 事件和错误事件。
- 需要全部并发结果时使用 `Promise.allSettled` 并断言每个结果。

---

## 8. 最低命令约定

M1.A.01 初始化后，根目录至少提供：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm test:integration
```

集成测试依赖外部容器时，可默认跳过并由 CI 或显式环境变量开启。
