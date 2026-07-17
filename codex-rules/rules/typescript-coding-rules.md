<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《TypeScript 规则》涉及的工程纪律、执行边界与验证要求。
-->

# TypeScript 规则

> 适用于 `apps/*`、`packages/*` 的 TypeScript / TSX。`tsconfig`、ESLint 与 package scripts 是可执行真相源；不得放宽它们绕过问题。

## 类型

- 禁止 `any`、`@ts-ignore` 和无依据断言；用 `unknown` + schema / type guard 收窄。允许 `as const`、窄范围测试 mock、已校验边界的类型桥接。
- 导出函数、handler、hook 显式返回类型；泛型有约束；多分支联合用 discriminated union + `assertNever` 穷尽。
- 业务 ID、金额、token、时间戳、revision 用 branded type 防混用。
- 入参与集合默认只读，不原地修改；索引、`Map.get()`、可选链结果必须处理 `undefined`。

## 边界与契约

- API 输入、provider / Gitea 响应、环境变量、导入文件均先经 zod 校验；类型从 schema 推导。
- 环境变量只由统一 config 模块读取；前后端 DTO 在 `packages/shared` 单源维护。
- 可预期业务失败用 `AppError` 或明确 Result 联合；HTTP 映射集中维护。API 错误仅返回 `error_code` + `params`。

## 安全与异步

- SQL 参数化；raw SQL 集中封装审查；业务查询注入 `tenant_id` 并保留 RLS。禁用 `eval`、`new Function`、危险 `innerHTML`。
- 日志不得包含密钥、会话 / CSRF、真实隐私或章节全文。
- Promise 必须 `await` 或登记受管后台任务；只有明确 fail-fast 才用 `Promise.all`，需要全部结果用 `allSettled`。
- 长生命周期资源与 React effect 还须遵循 [`concurrency-resource-safety.md`](concurrency-resource-safety.md)；注释遵循 [`language.md`](language.md)。
