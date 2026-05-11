# M1 API / DTO / 日志契约

> 后端 API 层 | 真相源 | 与 `../../implementation-plan.md §4 M1`、`../../cross-cutting/i18n-and-error-codes.md` 联动
>
> 本文档定义 M1 前后端通信契约。任何 M1 API 在实现前必须先在本文档明确 request / response / error / conflict / SSE chunk / logging 字段。

---

## 0. 白话定位

API contract 可以理解成前端和后端之间的“系统调用表”。前端像用户态进程，后端像内核服务；双方必须约定函数名、参数结构、返回结构和错误码，不能靠各自猜。

DTO 是跨网络传输的数据结构体。它类似 C 里的 `struct`：字段名、类型和含义必须稳定，否则前端按一种结构读、后端按另一种结构写，就会出现难定位的错。

日志契约是“现场编号系统”。每次 HTTP 请求、SSE 流、Agent 任务、LLM 调用都要带上可串联的 ID，这样出错时能从浏览器日志一路查到后端日志、EventStore 事件和 provider 调用。

---

## 1. 通用 HTTP 约定

### 1.1 Base URL 与版本

- API base path：`/api/v1`
- 健康检查：`GET /healthz`（不放在 `/api/v1` 下，便于负载均衡和容器探活）
- 请求 / 响应默认都是 JSON：`Content-Type: application/json; charset=utf-8`
- 时间字段统一 ISO 8601 UTC 字符串，例如 `2026-05-09T13:20:00.000Z`
- ID 字段统一 UUIDv7 字符串；数据库内也按 UUID 存储

### 1.2 Header

| Header | 方向 | 必填 | 说明 |
|---|---|---|---|
| `X-Request-Id` | response | 是 | 后端为每个 HTTP 请求生成。它像一次 syscall 的编号，用于定位单个请求 |
| `X-Trace-Id` | request / response | 是 | 一次用户操作的链路编号。前端可生成并传入；后端没有收到时生成 |
| `X-CSRF-Token` | request | 非 GET 必填 | 防止跨站伪造请求。可以理解为“浏览器发写操作时的临时通行证” |
| `Idempotency-Key` | request | 写入类重试时必填 | 防止网络抖动导致重复创建 / 重复 commit |

### 1.3 认证

- Phase 1 使用 session cookie。
- cookie 必须 `HttpOnly` + `SameSite=Lax`；生产环境启用 `Secure`。
- 前端不读取 session cookie 内容，只通过 `/auth/me` 判断登录态。
- 非 GET / HEAD 请求必须带 CSRF token。

### 1.4 成功响应包裹

普通 JSON API 成功响应统一：

```json
{
  "data": {},
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

列表响应统一：

```json
{
  "data": [],
  "page": {
    "cursor": "opaque-cursor-or-null",
    "next_cursor": "opaque-cursor-or-null",
    "limit": 20,
    "has_more": false
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

M1 默认 cursor pagination；禁止 offset pagination 暴露给前端，避免后续大表翻页性能问题。

---

## 2. 错误响应契约

### 2.1 普通错误

后端不返回中文错误文案，只返回错误码和参数。前端用 i18n 渲染中文。

```json
{
  "error_code": "chapter.not_found",
  "params": {
    "chapter_id": "018f..."
  },
  "request_id": "018f...",
  "trace_id": "018f..."
}
```

### 2.2 409 冲突错误

409 用于 revision 不一致。可以理解成“你基于旧版本修改，但内存里的共享对象已经被另一个线程更新了”。响应必须带服务端当前值，让前端能弹出对比 / 覆盖 / 放弃。

```json
{
  "error_code": "chapter.draft_revision_conflict",
  "params": {
    "expected_revision": 3,
    "actual_revision": 4
  },
  "current": {
    "id": "018f...",
    "draft_revision": 4,
    "draft_content_temp": "服务端当前草稿"
  },
  "request_id": "018f...",
  "trace_id": "018f..."
}
```

### 2.3 错误分类

| HTTP | 用途 | 示例 |
|---|---|---|
| 400 | 请求格式错误 / zod 校验失败 | `request.validation_failed` |
| 401 | 未登录 / session 过期 | `auth.session_expired` |
| 403 | 已登录但无权限 / CSRF 失败 | `auth.csrf_invalid` |
| 404 | 资源不存在 | `chapter.not_found` |
| 409 | revision 冲突 | `chapter.draft_revision_conflict` |
| 422 | 内容合规或业务规则拒绝 | `content_safety.blocked` |
| 423 | 资源被短租约锁住 | `chapter.streaming_locked` |
| 429 | quota / provider 限流 | `quota.daily_token_limit_reached` |
| 500 | 未预期系统错误 | `system.unknown` |
| 503 | 外部依赖不可用 | `llm.gateway_circuit_tripped` |

---

## 3. 日志与错误定位契约

### 3.1 目标

出错时必须能快速回答：

1. 哪个用户、哪个租户、哪个项目、哪个章节触发？
2. 前端在哪个页面 / 操作触发？
3. 后端哪个接口、哪个 service、哪个 Agent 处理？
4. 对应 EventStore 事件、LLM call、Gitea commit 是哪一个？
5. 是用户输入问题、并发冲突、provider 问题、数据库问题，还是未知异常？

### 3.2 关联 ID

| 字段 | 生成方 | 范围 | 说明 |
|---|---|---|---|
| `trace_id` | 前端优先；后端兜底 | 一次用户操作链路 | 例如点击“生成章节”后产生的 API + SSE + Agent + LLM 全链路 |
| `request_id` | 后端 | 单次 HTTP 请求 | 每个请求唯一 |
| `task_id` | Orchestrator | 单个 Agent / LLM 任务 | Layer C 任务边界 |
| `agent_run_id` | Agent Runtime | 单次 Agent 运行 | Director / Writer / Reviewer 等 |
| `llm_call_id` | LLM Gateway | 单次 provider 调用 | 包含 retry / fallback 时的 attempt |
| `event_id` | EventStore | 单条事件 | 持久化审计 |
| `git_commit_sha` | Gitea | 章节正文版本 | L3 保存版本 / publish 时出现 |

### 3.3 后端结构化日志

后端日志统一 JSON，一行一个事件。禁止只打印纯字符串。

```json
{
  "ts": "2026-05-09T13:20:00.000Z",
  "level": "error",
  "event": "api.request_failed",
  "request_id": "018f...",
  "trace_id": "018f...",
  "tenant_id": "018f...",
  "user_id": "018f...",
  "project_id": "018f...",
  "chapter_id": "018f...",
  "method": "PATCH",
  "path": "/api/v1/chapters/018f.../draft",
  "status": 409,
  "error_code": "chapter.draft_revision_conflict",
  "duration_ms": 38,
  "message": "draft revision conflict",
  "cause": "expected=3 actual=4"
}
```

必须打日志的后端事件：

- `api.request_started`
- `api.request_completed`
- `api.request_failed`
- `auth.login_succeeded` / `auth.login_failed`
- `csrf.rejected`
- `tenant.rls_context_set`
- `eventstore.appended`
- `chapter.status_changed`
- `chapter.draft_conflict`
- `agent.run_started` / `agent.run_completed` / `agent.run_failed`
- `llm.call_started` / `llm.call_completed` / `llm.call_failed`
- `llm.provider_fallback`
- `gitea.commit_created`

### 3.4 前端日志

前端日志用于定位用户侧问题，默认只在开发环境输出 console；生产环境可接入 PostHog / 前端日志采集，但不得上传正文全文。

```json
{
  "ts": "2026-05-09T13:20:00.000Z",
  "level": "warn",
  "event": "api.mutation_failed",
  "trace_id": "018f...",
  "request_id": "018f...",
  "route": "/projects/018f.../chapters/3",
  "feature": "chapter_editor",
  "action": "save_draft",
  "error_code": "chapter.draft_revision_conflict",
  "http_status": 409
}
```

必须打日志的前端事件：

- `ui.action_started`
- `api.request_started`
- `api.request_completed`
- `api.request_failed`
- `sse.connected`
- `sse.chunk_received`
- `sse.disconnected`
- `draft.local_saved`
- `draft.sync_queued`
- `draft.conflict_received`

### 3.5 敏感信息红线

日志禁止输出：

- 密码、session cookie、CSRF token、API key、provider key
- 完整章节正文、完整大纲、完整 prompt
- 用户上传文件原文
- 邮箱验证码

允许输出：

- 内容 hash
- 字数
- token 数
- 截断后的错误摘要
- resource id
- error_code / params 中必要的非敏感字段

---

## 4. SSE 流式协议

SSE 可以理解成“后端不断往前端追加日志行”。LLM 生成章节时，前端不用等整个章节完成，而是一段段收到内容。

HTTP header：

```http
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
X-Request-Id: 018f...
X-Trace-Id: 018f...
```

每个 chunk：

```json
{
  "type": "content",
  "sequence": 12,
  "trace_id": "018f...",
  "request_id": "018f...",
  "task_id": "018f...",
  "payload": {
    "text": "这一段新生成的正文"
  }
}
```

`type` 取值：

| type | 用途 |
|---|---|
| `content` | 正文 token / 文本片段 |
| `thinking` | 推理模型可选思考片段，默认不展示给普通用户 |
| `progress` | 阶段进度，例如 assembling_context / calling_provider |
| `usage` | token 与成本估算 |
| `error` | 流式过程中失败 |
| `done` | 流结束 |

错误 chunk：

```json
{
  "type": "error",
  "sequence": 19,
  "trace_id": "018f...",
  "request_id": "018f...",
  "task_id": "018f...",
  "payload": {
    "error_code": "llm.provider_timeout",
    "params": {
      "provider_id": "deepseek_official"
    }
  }
}
```

M1 不做精细 sequence 续传。断线后用户可刷新，服务端按任务状态返回当前结果或错误。

---

## 5. 共享 DTO 代码落点

实现阶段共享 DTO 与 zod schema 放在：

```text
packages/shared/src/api/
├── common.ts
├── errors.ts
├── auth.ts
├── projects.ts
├── chapters.ts
├── director.ts
├── reviews.ts
└── sse.ts
```

约束：

- schema 是运行时真相源：`const FooSchema = z.object(...)`
- 类型从 schema 派生：`type Foo = z.infer<typeof FooSchema>`
- 前端和后端共同引用 shared schema
- API handler 入站先 zod parse，再进入 service
- 前端 fetch wrapper 出站 / 入站也用 schema 校验

---

## 6. M1 API 清单

### 6.1 Auth

M1 认证登录由 NextAuth / Auth.js 接管。本项目不自研注册、邮箱验证、密码 hash 和 session 生命周期；业务 API 只消费已登录 session，并解析 `TenantContext = { tenantId, userId }`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` / `POST` | `/api/auth/*` | NextAuth / Auth.js 内置路由 |
| `GET` | `/api/v1/auth/me` | 当前用户 |

### 6.2 Projects

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/projects` | 项目列表，cursor pagination |
| `POST` | `/api/v1/projects` | 创建项目 + 同步创建 Gitea 仓库 |
| `GET` | `/api/v1/projects/{project_id}` | 项目详情 |
| `PATCH` | `/api/v1/projects/{project_id}` | 更新标题 / 设置 |
| `DELETE` | `/api/v1/projects/{project_id}` | 软删除项目 |

### 6.3 Director / Inspiration

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/projects/{project_id}/director/messages` | Director 对话历史 |
| `POST` | `/api/v1/projects/{project_id}/director/messages` | 用户发送消息，返回普通响应或 SSE URL |
| `POST` | `/api/v1/projects/{project_id}/stages/advance` | 用户确认推进阶段 |

### 6.4 Outline / Rules

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/projects/{project_id}/outline` | 大纲树 |
| `PATCH` | `/api/v1/outlines/{outline_id}` | 更新大纲节点，必须带 revision |
| `GET` | `/api/v1/projects/{project_id}/rules` | 章节细纲 / 写作规则列表 |
| `PATCH` | `/api/v1/rules/{rule_id}` | 更新规则，必须带 revision |

### 6.5 Chapters

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/projects/{project_id}/chapters` | 章节列表 |
| `GET` | `/api/v1/chapters/{chapter_id}` | 章节元数据 + 当前正文引用 |
| `PATCH` | `/api/v1/chapters/{chapter_id}/draft` | L2 草稿保存，必须带 draft_revision |
| `POST` | `/api/v1/chapters/{chapter_id}/generate` | 触发 Writer 流式生成 |
| `POST` | `/api/v1/chapters/{chapter_id}/review` | 触发 Reviewer textual |
| `POST` | `/api/v1/chapters/{chapter_id}/publish` | 用户主动保存版本 / publish 到 Gitea |
| `GET` | `/api/v1/chapters/{chapter_id}/versions` | git 版本列表 |

---

## 7. M1 核心 DTO 摘要

### 7.1 TenantContext

```typescript
interface TenantContext {
  tenantId: string;
  userId: string;
}
```

`TenantContext` 是业务 API 的最小安全上下文：NextAuth 只证明“这个人是谁”，项目内数据归属必须继续靠 `tenantId` 约束。

### 7.1a RegisterRequest（后移）

```typescript
interface RegisterRequest {
  email: string;
  username: string;
  password: string;
}
```

M1 不实现此 DTO；注册 / 登录由 NextAuth / Auth.js provider 处理。

### 7.2 ProjectCreateRequest

```typescript
interface ProjectCreateRequest {
  title: string;
  template_id: 'xuanhuan' | 'xianxia' | 'urban' | 'historical_transmigration' | 'modern_romance';
  guidance_level: 'guided' | 'balanced' | 'autonomous';
  auto_advance: boolean;
}
```

### 7.3 DraftPatchRequest

```typescript
interface DraftPatchRequest {
  draft_content_temp: string;
  draft_revision: number;
  draft_session_id: string;
  client_updated_at: string;
}
```

### 7.4 ReviewReportSummary

```typescript
interface ReviewReportSummary {
  id: string;
  chapter_id: string;
  round: 'textual';
  conclusion: 'pass' | 'needs_revision' | 'blocked';
  issues: Array<{
    dimension: 'style' | 'pacing' | 'consistency_textual';
    severity: 'info' | 'minor' | 'major' | 'blocking';
    summary: string;
  }>;
}
```

---

## 8. 实现验收

M1.A.02 / M1.C.03 完成时必须满足：

- 所有 API 响应都带 `request_id` 和 `trace_id`
- 所有错误响应符合 §2
- 409 冲突响应带 `current`
- 后端结构化日志覆盖 request start / completed / failed
- 前端 fetch wrapper 自动生成 / 传递 `trace_id`
- 前端 `ApiError` 保留 `request_id` / `trace_id`，toast 展示时可附“错误编号”
- SSE chunk 带 `sequence` / `request_id` / `trace_id` / `task_id`
- 日志不包含敏感信息和正文全文

## 关联文档

- `../../cross-cutting/i18n-and-error-codes.md` — 错误码与 i18n 契约
- `../../cross-cutting/concurrency-w-plus.md` — 409 revision 冲突处理
- `../data/eventstore-spec.md` — task / agent / llm / chapter 事件落库
- `../services/llm-gateway-spec.md` — LLM Gateway SSE 与 provider 调用细节
- `../../frontend/editor-and-author-mode.md` — L2 草稿保存与多 tab 冲突 UI
