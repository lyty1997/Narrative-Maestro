# TypeScript 编码质量与安全规范

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 适用范围：`apps/api`、`apps/web`、`packages/*` 的 TypeScript / TSX 代码。

---

## 1. 编译器配置

`tsconfig.json` 必须启用：

```json
{
  "strict": true,
  "noUncheckedIndexedAccess": true,
  "exactOptionalPropertyTypes": true,
  "noImplicitOverride": true,
  "noFallthroughCasesInSwitch": true,
  "forceConsistentCasingInFileNames": true,
  "verbatimModuleSyntax": true,
  "noPropertyAccessFromIndexSignature": true
}
```

前端、后端、共享包可以继承根配置，但不得关闭上述规则。

---

## 2. 类型纪律

- 禁止 `any`；使用 `unknown` 并通过 zod、type guard 或显式分支收窄。
- 禁止 `@ts-ignore`；确需压制时使用 `@ts-expect-error` 并写明原因。
- 禁止随意 `as` 断言；允许 `as const`、测试 mock 的窄范围断言，以及经过边界校验后的类型桥接。
- 导出函数、公共函数、React hook、Hono handler 必须标注返回类型。
- 泛型必须有约束，例如 `<T extends Record<string, unknown>>`。
- 超过 3 个分支的联合类型必须使用 discriminated union，并配 `assertNever` 做穷尽检查。
- 业务 ID、金额、token 数、时间戳、revision 使用 branded type 防混用。

---

## 3. 系统边界校验

- API request body、query、params、headers 必须用 zod schema 校验。
- LLM provider 响应、Gitea API 响应、环境变量、导入文件解析结果必须校验后进入系统。
- 类型从 schema 派生：`type Foo = z.infer<typeof FooSchema>`。
- 环境变量禁止散落读取；必须通过统一 `env` 模块集中校验和导出。
- 前后端共享 DTO 放在 `packages/shared`，避免复制类型。

---

## 4. 错误处理

- 禁止空 `catch {}`；`catch (error: unknown)` 必须收窄、记录或重新抛出。
- 业务错误使用 `AppError`，携带 `code`、`params`、`httpStatus` 和可选内部日志信息。
- HTTP status 映射集中维护；业务层不得散落硬编码错误响应。
- 可预期失败优先返回 Result / discriminated union，例如并发冲突、额度不足、外部 provider 降级。
- API 返回错误只包含 `error_code` 与 `params`；用户可见中文由 i18n 层渲染。

---

## 5. 不可变性与防御性

- 函数参数对象、数组优先标注 `Readonly<T>` 或 `ReadonlyArray<T>`。
- 禁止原地修改入参；用 spread、`structuredClone` 或不可变 helper 返回新对象。
- 数组优先 `map`、`filter`、`toSorted`、`toSpliced`；避免 `sort`、`splice` 改原数组。
- `Map.get()`、索引访问、可选链结果必须处理 `undefined`。
- `switch` 必须有 `default` 或 `assertNever`。

---

## 6. 资源与并发安全

- 禁止 fire-and-forget；异步调用必须 `await`，或显式登记后台任务并 `.catch()`。
- 需要全部结果时用 `Promise.allSettled`；确认可短路失败时才用 `Promise.all`。
- 共享状态并发修改必须使用队列、锁或单线程 actor，例如 `p-limit` / `p-queue`。
- 长生命周期 HTTP client、DB client、stream、interval、listener 必须有关闭路径。
- React 异步 effect 必须用 `AbortController` 或 mounted guard 处理卸载。
- SSE / stream 必须监听 `error` 和客户端断开事件。

---

## 7. 安全规范

- 禁止 `eval()`、`new Function()`、危险 `innerHTML`。
- SQL 必须参数化；Drizzle query builder 优先，raw SQL 必须封装并审查。
- 所有业务表查询必须经过 Repository / Service 层注入 `tenant_id`，并依赖 RLS 兜底。
- URL query 用 `URLSearchParams` 构造。
- 日志禁止输出密码、session、CSRF token、API key、LLM provider key、章节正文全文。
- 密钥只来自校验后的环境变量或加密存储。

---

## 8. ESLint 规则

必须启用：

- `@typescript-eslint/strict-type-checked`
- `@typescript-eslint/stylistic-type-checked`
- `@typescript-eslint/no-floating-promises`
- `@typescript-eslint/no-misused-promises`
- `@typescript-eslint/restrict-template-expressions`
- `@typescript-eslint/no-unnecessary-condition`
- `@typescript-eslint/prefer-nullish-coalescing`
- `@typescript-eslint/switch-exhaustiveness-check`

发现 lint 警告时应修复；不得通过降级规则绕过设计问题。
