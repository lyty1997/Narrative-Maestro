<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《i18n 与错误码契约》的设计内容、约束与维护边界。
-->

# i18n 与错误码契约

> 横切关注点 | 真相源 | 与 `../architecture.md §10.10` 顶层指针 联动
>
> 2026-05-11 业务优先修订（**2026-05-28 review 后再次澄清**）：M1 只做两件事 —— ① 后端 `AppError(code, params)` + Hono `onError` 全局拦截，确保 **API 不返回中文 detail**；② 前端 `ApiError(errorCode, params)` + `src/api/errors.ts` 维护错误码 → zh-CN 文案**常量映射**（不是 runtime `t()`）。
>
> 下列条目**全部后移 Phase 2**，本文档 §1-§4 仅作 Phase 2 实现规约参考：`LanguageProvider` / `useTranslation()` 运行时、`TranslationKey` 类型驱动、`nm/no-cjk-in-data-layer` ESLint 规则、CI 双端 key 对齐校验脚本、`Intl.*` 统一封装、JSX 强制 `t()`、locale 切换 UI、第二语言文件。
>
> 这一收窄的目标是把 M1 错误码契约工作量控制在 1.5 PD 内（后端 1 PD + 前端 0.5 PD），把"全栈预埋"形态的 3-5 PD 增量留到真正引入第二语言时再投入。

---

## i18n 系统级策略

M1 仅要求稳定错误码与 zh-CN 文案常量；完整 i18n 框架验证后再补。下文 §1-§4 描述的"架构预埋 + 单 locale 上线"方案是 **Phase 2 实现规约参考**，不在 M1 范围内、不阻塞 M1 业务 schema、租户隔离和计量口径。

核心两条路线：**前端类型驱动 + 真相源**、**全栈错误码契约**（堵住业务层与后端 detail 两个常见泄漏点）。**Phase 1 只落地"全栈错误码契约"的最小子集**（结构化错误对象 + 后端不返中文 + 前端常量 lookup），其余推 Phase 2。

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

⚠️ **关键架构决策**——i18n 在 JSX 层贯彻容易，但**前端业务/API 数据层 + 后端错误响应**是两个常见架构裂缝。这两层不在 React 组件树内，没法用 `useTranslation`；若直接拼中文字符串，就会绕过 i18n 系统、Phase 2 改造时一处一处搜补。**Phase 1 只堵后端裂缝 B（API 不返中文 detail）+ 前端裂缝 A 的结构化错误对象**（`ApiError(errorCode, params)`）；裂缝 A 的中文文案在 Phase 1 走 `errors.ts` 常量 lookup，**不上 `useTranslation`**。ESLint 自定义规则、CI 双端 key 对齐脚本、`Intl.*` 封装统一推 Phase 2。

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

// Phase 1 组件层 catch（常量 lookup）
import { ERROR_MESSAGES } from '@/api/errors';
try { ... } catch (e) {
  if (e instanceof ApiError) {
    const tpl = ERROR_MESSAGES[e.errorCode] ?? ERROR_MESSAGES['system.unknown'];
    toast.error(formatMessage(tpl, e.params));  // 简单占位符替换，不引入 i18n runtime
  }
}

// Phase 2 启用 useTranslation 后改为：toast.error(t(e.errorCode, e.params))
```

**Phase 1 约束**（强约束）：`src/api/**` / `src/features/**/use*.ts` / `src/features/**/*Service.ts` 文件里**禁止拼用户可见中文字符串**——这条 M1 仅靠 code review 把关，**不上自定义 ESLint 规则**。

**Phase 2 启用**：自定义 ESLint 规则 `nm/no-cjk-in-data-layer`（CI 阻断 PR）；引入第二语言时一并落地。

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
- 错误码清单集中在 `backend/src/errors/codes.ts`（一份 `as const` 枚举）
- **Phase 1**：前端 `src/api/errors.ts` 维护 `ERROR_MESSAGES: Record<ErrorCode, string>` 常量映射，与后端 codes.ts 通过 code review 保持一致
- **Phase 2 启用**：CI 校验脚本扫两端 key 集合缺一报错；前端切到 `src/i18n/zh-CN.ts::errors.*` 嵌套对象 + `TranslationKey` 类型驱动

### 3.1 M1 分层错误码与状态码边界

M1 允许每层有自己的错误 namespace，但跨 HTTP 返回给前端的 `error_code` 必须统一收口，不能把数据库、Gitea 或 provider 原始异常直接透出。

| 层 | namespace / 字段 | 是否能进 HTTP `error_code` | 说明 |
|---|---|---|---|
| Frontend local | `ui.*` / local state | 否 | 只表示本地 UI 状态，如 loading / empty / conflict；不写后端。 |
| API request | `request.*` / `auth.*` | 是 | 参数、认证、CSRF、幂等、cursor 等入站边界错误。 |
| Domain service | `project.*` / `chapter.*` / `director.*` / `outline.*` / `rule.*` | 是 | 业务资源不存在、revision / turn fence 冲突、状态机拒绝。 |
| Gateway / quota | `llm.*` / `quota.*` | 是 | provider、模型路由、限额和计量错误。 |
| Infra internal | `db.*` / `gitea.*` / `eventstore.*` / `valkey.*` | 默认否 | 主要进入结构化日志；必要时映射成 `system.*`、`gitea.unavailable` 或领域错误。 |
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
| `chapter.draft_revision_conflict` | 409 | 所见草稿版本已变化 |
| `chapter.draft_base_conflict` | 409 | 来源未知或已变化。保留草稿，提示对比后明确选择。见[接口契约](../backend/api/m1-api-contract.md) |
| `outline.has_children` | 409 | M1 叶子删除命中仍有 active 子节点；提示先自底向上删除，不提供级联兜底 |
| `chapter.streaming_locked` | 423 | DRAFTING.streaming Valkey 短租约被另一端持有 |
| `review.auto_request_not_found` | 404 | 自动审核 durable request 不存在、跨作用域、损坏或与受控 wake 不匹配；合法终态 same-key 仍 replay |
| `review.intent_requires_review` | 422 | Rule/author intent basis 有未审核 revision，L3 操作必须开启重新审核 |
| `review.project_busy` | 409 | #348 M1b 已确认设计。同书角色尚未结束，或独占审核中。提示查看进度或由本人停止，不自动重试，不披露其他任务内容 |
| `review.extraction_required` | 409 | #348 M1b 已确认设计。受审稿尚无有效的本轮完整抽取。提示完成抽取或选自主定稿，不自动调用模型 |
| `director.turn_in_progress` | 409 | 同一项目唯一主 conversation 已有另一幂等 turn 持有协调 lease；本条 user 未落库 |
| `director.turn_superseded` | 409 | 持久化 anchor/project fence 未命中，迟到 Director 回复被拒绝落库 |
| `director.message_id_conflict` | 409 | client message ID 已被不相同的 envelope / task 占用，拒绝覆盖 |
| `director.side_thread_not_found` | 404 | ephemeral 旁路不存在、关闭/过期/丢失或不属于当前 tenant/project/user；统一不泄漏存在性 |
| `director.side_thread_already_open` | 409 | 项目唯一主 conversation 已有另一条 open 旁路 |
| `director.side_thread_turn_in_progress` | 409 | 旁路已有另一 logical message 在执行，保持 side 内串行 |
| `director.side_thread_limit_reached` | 422 | 旁路达到固定 logical message / attempt / pair 上限，需关闭后用新 ID 创建 |
| `quota.daily_token_limit_reached` | 429 | 用户日 token 软上限 100% 阻塞（quota-billing.md §3） |
| `quota.project_monthly_cost_limit_reached` | 429 | 项目月成本 100% 阻塞 |
| `llm.gateway_circuit_tripped` | 503 | LLM Gateway 五层兜底耗尽，或 Writer task 的计量重试预算耗尽；后者 params 含 `scope=task` |
| `extension.disabled_by_circuit_breaker` | 423 | 扩展熔断（`stylist-spec §2.7.4`） |
| `content_safety.blocked` | 422 | ContentSafetyService L1 / L3 拦截（§8.9） |
| `auth.session_expired` | 401 | session 过期 |
| `auth.session_already_active` | 409 | 有效 session 存在时拒绝 dev-login 覆盖；params 为空，不披露当前身份；文案提示“当前浏览器已有登录会话，如需切换请先退出”，前端只做 auth/me 对账 |
| `request.body_too_large` | 413 | JSON 请求体在解析前超过路由字节上限；客户端应缩小请求，不按系统故障重试 |
| `request.idempotency_required` | 400 | 写请求缺少 `Idempotency-Key` |
| `request.idempotency_conflict` | 409 | 同一幂等 key 被不同 request_hash 复用 |
| `request.idempotency_in_progress` | 409 | 同一幂等请求仍在执行中 |
| `system.dependency_unavailable` | 503 | 内部协调依赖暂不可用；HTTP 只返回抽象 dependency 分类，真实 Valkey 错误仅进日志 |
| `system.unknown` | 500 | 兜底（未识别异常） |

`writer.lease_lost` 是 Writer SSE 内的任务终态错误，不进入普通 HTTP `error_code` 枚举；客户端收到后按
`done.failed` 与章节 `DRAFTING.paused` 处理。租约在建连前不可用时使用上表
`system.dependency_unavailable`，避免向外暴露 Valkey 拓扑。

`llm.gateway_circuit_tripped` 若带 `params.scope='task'`，表示当前 Writer 幂等 task 已达到计量重试预算：该 key 已是
`failed_final`，不能“稍后用同 key 再试”；客户端应 refetch 章节，并为用户显式重试生成新的幂等 key。

`content_safety.generated_blocked` 同样只出现在 Writer SSE：它与 HTTP 的 `content_safety.blocked` /
`content_safety.revert_blocked` 复用命中项结构，但文案必须引导用户调整细纲 / 写作约束后发起新任务，不能误导为
编辑一个尚未落盘的正文版本。

### 5. Phase 1 范围划线

| 项 | Phase 1 | Phase 2 |
|---|---|---|
| 后端 `AppError(code, params, httpStatus, logMessage?)` + Hono `onError` 全局拦截 | ✅ | — |
| 后端 API **不返回中文 detail**（只返 `error_code` + `params` + `request_id` + `trace_id`） | ✅ | — |
| 前端 `ApiError(errorCode, params, httpStatus)` 结构化错误对象 | ✅ | — |
| 前端 `src/api/errors.ts` 错误码 → zh-CN 文案**常量 lookup** | ✅ | — |
| `src/i18n/zh-CN.ts` 嵌套对象真相源 + `TranslationKey` 类型驱动 | ❌ | ✅ 引入第二语言时启用 |
| `nm/no-cjk-in-data-layer` ESLint 自定义规则 + CI 双端 key 对齐脚本 | ❌ | ✅ 启用 |
| `Intl.*` 格式化统一封装在 `utils/format.ts` | ❌（M1 散用 `Intl.DateTimeFormat`） | ✅ 启用 |
| `LanguageProvider` + `useTranslation()` runtime | ❌ | ✅ 启用 |
| JSX 强制 `t('ui.button.save')` 替代 `<button>保存</button>` | ❌（M1 直接写中文） | ✅ 启用 |
| Locale 切换 UI（用户可选语言） | ❌ | ✅ 启用 |
| 第二语言（en / zh-TW / 其他） | ❌ | ✅ 加文件即可 |
| 邮件 / 推送通知模板多 locale | ❌（中文硬编码） | ✅ 拆模板 |
| RTL 语言（阿拉伯语 / 希伯来语） | ❌ | ✅ 评估 |
| 农历日期 / 货币符号 / 数字千分位本地化 | ❌（zh-CN 默认） | ✅ |

**Phase 1 约束**：
- 后端任何 HTTP 响应 body 禁止出现中文（含 `detail` / `message` / 错误描述），违反走 code review 把关；
- 前端 `src/api/**` / `src/features/**/use*.ts` / `src/features/**/*Service.ts` 三类文件禁止拼用户可见中文，违反走 code review 把关（ESLint 自定义规则 Phase 2 启用后由 CI 兜底）；
- 用户可见 JSX 文案 Phase 1 直接写中文字符串可接受，**但所有错误展示必须走 `errors.ts` 常量 lookup**（让 Phase 2 切 `t()` 时改 50 处而非 500 处）。

---



## 关联文档

- `../architecture.md §10.10` — 架构级摘要指针
- `../phase1-scope.md §5.19` — i18n 在 Phase 1 范围内的具体落地清单
- `../archive/progress.md` — 2026-04-27 P2-3 i18n 决议
