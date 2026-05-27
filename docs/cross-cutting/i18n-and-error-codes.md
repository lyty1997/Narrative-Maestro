# i18n 与错误码契约

> 横切关注点 | 真相源 | 与 `../architecture.md §10.10` 顶层指针 联动
>
> 2026-05-11 业务优先修订：M1 不再把完整 i18n 框架作为前置工作。本文档保留为后续实现规约；M1 只强制稳定错误码和“API 不返回中文错误文案”。`LanguageProvider`、`TranslationKey` 类型驱动、ESLint 禁中文规则、完整 locale 文件与 locale 切换 UI 后移。

---

## i18n 系统级策略

M1 仅要求稳定错误码与 zh-CN 文案常量；完整 i18n 框架验证后再补。原先“架构预埋 + 单 locale 上线”的方案仍可作为后续实现参考，但不阻塞业务 schema、租户隔离和计量口径。

核心两条路线：**前端类型驱动 + 真相源**、**全栈错误码契约**（堵住业务层与后端 detail 两个常见泄漏点）。

### 1. 前端：类型驱动 + 真相源

- `src/i18n/zh-CN.ts` 是 **Single Source of Truth**，导出嵌套对象 `zhCN`，按 namespace 分层（`errors.*` / `ui.*` / `dialog.*` / `toast.*` / ...）
- `src/i18n/types.ts` 导出 `type TranslationKey = NestedKeyOf<typeof zhCN>`（点路径式 key，编辑器自动补全）
- 后续语言文件用 `Record<TranslationKey, string>` 严格匹配——**缺 key 直接 tsc 失败**，杜绝翻译漏项
- 新增语言：只需 `src/i18n/config.ts::SUPPORTED_LOCALES` 加一行 + 新建 `src/i18n/<locale>.ts`，无其他改动

文件结构（按 Next.js App Router 约定）：

```
src/i18n/
├── config.ts             # SUPPORTED_LOCALES + DEFAULT_LOCALE = 'zh-CN'
├── zh-CN.ts              # Single Source of Truth
├── types.ts              # TranslationKey 类型推导
├── provider.tsx          # LanguageProvider（'use client'）
└── use-translation.ts    # useTranslation() hook
```

### 2. 前端：运行时

- `LanguageProvider` 包裹 App Router 根布局；`useTranslation()` 返回 `{ t, locale, setLocale }`
- `t(key, params?)` 支持 `{name}` 占位符
- **三层 fallback**：当前 locale → zh-CN 默认 → key 字面量（永远不返回 undefined）
- localStorage `nm:locale` 持久化偏好；切换时通过 `useEffect` 同步 `<html lang>`
- 时间 / 数字 / 相对时间格式统一封装在 `src/utils/format.ts`，内部走 `Intl.DateTimeFormat / Intl.NumberFormat / Intl.RelativeTimeFormat`——**禁止散用** `Date.prototype.toLocaleString` 系列

### 3. 全栈错误码契约（核心：堵住两个架构裂缝）

⚠️ **关键架构决策**——i18n 在 JSX 层贯彻容易，但**前端业务/API 数据层 + 后端错误响应**是两个常见架构裂缝。这两层不在 React 组件树内，没法用 `useTranslation`；若直接拼中文字符串，就会绕过 i18n 系统、Phase 2 改造时一处一处搜补。**Phase 1 必须从一开始堵住**。

**裂缝 A：前端 API client / 业务 hook 层**

错的做法 ❌：`throw new Error('章节版本冲突')`——直接拼中文绕过 i18n

正确做法 ✅—— 抛结构化 error code，组件层翻译：

```typescript
// src/api/errors.ts
export class ApiError extends Error {
  constructor(
    public readonly errorCode: TranslationKey,    // 编译期保证是合法 key
    public readonly params?: Record<string, string | number>,
    public readonly httpStatus?: number,
    public readonly logMessage?: string,          // 仅本地日志，不展示给用户
  ) {
    super(logMessage ?? errorCode);
  }
}

// API client / 业务 hook 抛错
throw new ApiError(
  'errors.chapter.draft_revision_conflict',
  { current: 12, expected: 10 },
  409,
);

// 组件层 catch
const { t } = useTranslation();
try { ... } catch (e) {
  if (e instanceof ApiError) toast.error(t(e.errorCode, e.params));
}
```

强制约束：自定义 ESLint 规则 `nm/no-cjk-in-data-layer` 在 `src/api/**` / `src/features/**/use*.ts` / `src/features/**/*Service.ts` 文件里**禁止 CJK 字符串字面量**（CI 阻断 PR）。

**裂缝 B：后端 Hono 错误响应**

错的做法 ❌：`throw new HTTPException(404, { message: '章节不存在' })`——中文 detail 直接进 HTTP body，前端只能透传

正确做法 ✅—— 返回结构化错误响应，logMessage 仅落日志不出墙；完整 HTTP 错误响应还必须带 `request_id` / `trace_id`（详见 `../backend/api/m1-api-contract.md §2`）：

```typescript
// backend/src/errors/app-error.ts
export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,              // 'chapter.not_found' 等枚举
    public readonly params: Record<string, unknown> = {},
    public readonly httpStatus = 500,
    public readonly logMessage?: string,          // 仅落服务端日志
  ) { super(logMessage ?? code); }
}

// Hono 全局错误处理
app.onError((err, c) => {
  if (err instanceof AppError) {
    logger.warn({ code: err.code, params: err.params, log: err.logMessage });
    return c.json({
      error_code: err.code,                       // 与前端 i18n key 路径一致
      params: err.params,
      request_id: c.get('request_id'),
      trace_id: c.get('trace_id'),
      // 注意：不返回 logMessage，避免中文从后端泄漏到客户端
    }, err.httpStatus);
  }
  logger.error(err);
  return c.json({
    error_code: 'errors.system.unknown',
    params: {},
    request_id: c.get('request_id'),
    trace_id: c.get('trace_id'),
  }, 500);
});

// 业务代码
throw new AppError('chapter.not_found', { chapter_id: id }, 404);
```

- 错误码命名规范：`{namespace}.{snake_case}`（与 EventStore 命名规范同形）
- 错误码清单集中在 `backend/src/errors/codes.ts`（一份 `as const` 枚举），与 `src/i18n/zh-CN.ts::errors.*` 双向对齐
- **CI 校验脚本**：扫两端 key 集合，缺一报错（防漏改）

### 3.1 M1 分层错误码与状态码边界

M1 允许每层有自己的错误 namespace，但跨 HTTP 返回给前端的 `error_code` 必须统一收口，不能把数据库、Gitea 或 provider 原始异常直接透出。

| 层 | namespace / 字段 | 是否能进 HTTP `error_code` | 说明 |
|---|---|---|---|
| Frontend local | `ui.*` / local state | 否 | 只表示本地 UI 状态，如 loading / empty / conflict；不写后端。 |
| API request | `request.*` / `auth.*` | 是 | 参数、认证、CSRF、幂等、cursor 等入站边界错误。 |
| Domain service | `project.*` / `chapter.*` / `outline.*` / `rule.*` | 是 | 业务资源不存在、revision 冲突、状态机拒绝。 |
| Gateway / quota | `llm.*` / `quota.*` | 是 | provider、模型路由、限额和计量错误。 |
| Infra internal | `db.*` / `gitea.*` / `eventstore.*` | 默认否 | 主要进入结构化日志；必要时映射成 `system.*`、`gitea.unavailable` 或领域错误。 |
| System fallback | `system.*` | 是 | 未预期错误、依赖不可用等兜底。 |

状态码 / 状态枚举与错误码分开：

- HTTP status 表示传输层结果，例如 200 / 400 / 409 / 503。
- `error_code` 表示失败原因，例如 `request.idempotency_conflict`。
- 业务 `status` / `stage` / `completion_status` 表示当前进度或资源状态，例如 `chapter.status=REVIEWING`、`idempotency.status=processing`、SSE `completion_status=failed`。
- 前端按钮可用性和导航高亮看业务 status；错误文案看 error_code；fetch 分支看 HTTP status。

M1 新增错误码必须同时更新：`backend/api/m1-api-contract.md §9`、shared error enum、前端 zh-CN 常量和必要的集成测试。新增业务状态必须同时更新对应数据模型 enum / shared zod enum / 前端状态映射。

### 4. 错误码样例（本项目实际场景）

仅示例，完整清单在 `backend/src/errors/codes.ts` 维护：

| 错误码 | HTTP | 触发场景 |
|---|---|---|
| `chapter.not_found` | 404 | 访问不存在的章节 |
| `chapter.draft_revision_conflict` | 409 | 多 tab 编辑 draft_revision 不一致（W+ §8.8） |
| `chapter.streaming_locked` | 423 | DRAFTING.streaming Valkey 短租约被另一端持有 |
| `quota.daily_token_limit_reached` | 429 | 用户日 token 软上限 100% 阻塞（quota-billing.md §3） |
| `quota.project_monthly_cost_limit_reached` | 429 | 项目月成本 100% 阻塞 |
| `llm.gateway_circuit_tripped` | 503 | LLM Gateway 五层兜底耗尽（`llm-gateway-spec §5`） |
| `extension.disabled_by_circuit_breaker` | 423 | 扩展熔断（`stylist-spec §2.7.4`） |
| `content_safety.blocked` | 422 | ContentSafetyService L1 / L3 拦截（§8.9） |
| `auth.session_expired` | 401 | session 过期 |
| `request.idempotency_required` | 400 | 写请求缺少 `Idempotency-Key` |
| `request.idempotency_conflict` | 409 | 同一幂等 key 被不同 request_hash 复用 |
| `request.idempotency_in_progress` | 409 | 同一幂等请求仍在执行中 |
| `system.unknown` | 500 | 兜底（未识别异常） |

### 5. Phase 1 范围划线

| 项 | Phase 1 | Phase 2 |
|---|---|---|
| zh-CN 真相源 + `TranslationKey` 类型驱动 | ✅ | — |
| 全栈错误码契约（前端 ApiError + 后端 AppError） | ✅ | — |
| `nm/no-cjk-in-data-layer` ESLint 规则 + CI 前后端 key 对齐校验 | ✅ | — |
| `Intl.*` 格式化统一封装在 `utils/format.ts` | ✅ | — |
| `LanguageProvider` + `useTranslation` 运行时 | ✅ 上线但仅 zh-CN | — |
| Locale 切换 UI（用户可选语言） | ❌ 不暴露 | ✅ 启用 |
| 第二语言（en / zh-TW / 其他） | ❌ | ✅ 加文件即可 |
| 邮件 / 推送通知模板多 locale | ❌（中文硬编码） | ✅ 拆模板 |
| RTL 语言（阿拉伯语 / 希伯来语） | ❌ | ✅ 评估 |
| 农历日期 / 货币符号 / 数字千分位本地化 | ❌（zh-CN 默认） | ✅ |

**Phase 1 强约束**：所有用户面向文案必须走 `t()`——`<button>保存</button>` ❌，`<button>{t('ui.button.save')}</button>` ✅。是预埋成本，但 Phase 2 加 locale 时收益极大。

---



## 关联文档

- `../architecture.md §10.10` — 架构级摘要指针
- `../phase1-scope.md §5.19` — i18n 在 Phase 1 范围内的具体落地清单
- `../archive/progress.md` — 2026-04-27 P2-3 i18n 决议
