<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《M1 API / DTO / 日志契约》的设计内容、约束与维护边界。
-->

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

- 网页业务 API base path 为 `/api/v1`。本机 CLI 专用路径只适用 §10.7。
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
- 前端不读取 session cookie 内容，只通过 `/api/v1/auth/me` 判断登录态。
- 非 GET / HEAD 请求必须带 CSRF token。

### 1.3a M1 认证边界（后端自管 session）

> **方案甲（2026-06-09 决议）**：M1 **不引入 NextAuth/Auth.js 运行时**，由 Hono 后端自管 session 边界。原因——契约原稿假设的「NextAuth + dev Credentials + 数据库 session」组合**技术上不成立**：NextAuth 的 Credentials Provider 强制 JWT 无状态 session、**无法写 `sessions` 表**（与 migration 0001 建的数据库 session 模式矛盾）；且当前依赖 `next-auth@4` 与 `@auth/drizzle-adapter@1`（v5 适配器）版本错配、与 Next.js 16 App Router 不搭。M1 只需「dev-only 登录打通真实 cookie / CSRF / tenant 边界」，后端自管即可全部满足，且**用上 migration 已建的 `sessions` 表**。
>
> **Phase 2 兼容**：`sessions` 表（`session_token` / `user_id` / `expires`）与 cookie 形态保持 NextAuth 兼容；将来接真 OAuth（Google 等）时换上 NextAuth v5（数据库 session 策略）即可平滑替换，业务侧 `TenantContext` 推导逻辑不变。

M1 用 **dev-only 登录** 跑通真实 session cookie、CSRF 与默认 tenant bootstrap；不接第三方 OAuth，不自研注册、密码 hash、邮箱验证或找回密码。`users` / `sessions` 是 NextAuth 兼容表，但 M1 由后端直接读写（认证生命周期不外包给 NextAuth 运行时）。

**dev 登录开关**：
- dev-only 登录只允许在非生产环境启用；`AUTH_DEV_CREDENTIALS_ENABLED=true` 是非生产受控环境的显式开关。
- 生产环境无论配置如何都不得启用；检测到 `NODE_ENV=production` 且开关开启时，API 必须**启动失败**，而非降级继续。
- M1 只支持环境变量配置的开发账号 `DEV_AUTH_EMAIL` / `DEV_AUTH_PASSWORD` / `DEV_AUTH_NAME`；密码为 dev 凭证，登录时与环境变量**明文比对**（不落库、不 hash），不开放公开注册。

**Session 与 cookie**：
- 登录 `POST /api/auth/dev-login`、登出 `POST /api/auth/logout`、CSRF token `GET /api/auth/csrf` 走 `/api/auth/*`（**不经业务 auth-boundary**，登录前无 session）。dev-login 先解析请求携带的 `nm.session`：无 cookie 或 cookie 对应 session 无效 / 过期才允许校验 dev 凭证、写新 session，并在同一响应下发 session cookie 与全新 CSRF cookie；已有有效 session 时固定返回 `409 auth.session_already_active`，不解析成账号热切换、不新建 session，也不改两枚 cookie。失败登录同样不得改变已有 cookie。
- session cookie：名 `nm.session`，值为不透明 `session_token`；`HttpOnly` + `SameSite=Lax`，生产加 `Secure`；`Path=/`。后端每个 `/api/v1/*` 请求读该 cookie → 查 `sessions`（`session_token` 命中且 `expires > now`）→ `user_id`。
- logout 先结束请求 cookie 对应的服务端 session，再在同一响应同时过期 `nm.session` 与 `nm.csrf`；缺少 session cookie 时仍幂等清理两枚客户端 cookie。删除 cookie 使用相同 `Path=/`，并保持 HttpOnly、`SameSite=Lax` 与生产 Secure 姿态。
- 业务 API 不读取前端传入的 `tenant_id`；`TenantContext = { tenantId, userId }` 只能由服务端根据 session 推导。
- 前端只通过 `GET /api/v1/auth/me` 获取当前 user / tenant / feature flags；不解析 session cookie。

**CSRF**（双提交 cookie 模式）：
- 前端 fetch wrapper 在第一次写操作前调用 `GET /api/auth/csrf` 获取 token（响应体返回 `csrf_token`，缓存在内存中；后端同时下发 `nm.csrf` cookie = 同 token，`HttpOnly` + `SameSite=Lax`）。
- `GET /api/auth/csrf` 在同一登录 epoch 内保持 read-or-mint：现有非空 `nm.csrf` 原样复用并只回响应体，**不再重复 Set-Cookie / 刷新 maxAge**；无/空 cookie 才新建并下发 cookie。这样旧 epoch 的 reuse 响应即使迟到，也不能用响应头覆盖 login 已轮换的新 cookie；同时避免重复 GET、多 tab 或在途写因无关轮换误报 403。
- 每次成功建立 `nm.session` 都必须无条件轮换 `nm.csrf`，即使请求已带无效 / 过期 session 对应的旧 token；登录响应 payload 保持现有 `{ user_id }`，不新增 token 字段。M1 不允许有效 session 被另一场 login 原地替换，账号切换必须先全局 logout、让所有 tab 收敛 anonymous，再发新 login。
- 浏览器在每次 login/logout **发请求前**先把同源 `localStorage` 的 `auth_epoch` 写为 strict transitioning marker（只存 version、UUIDv7 epoch_id、phase/kind，不存 token、用户、tenant 或正文），本 tab 同步切换，其他 tab 由 `storage` 事件立即关闭业务 admission、abort 旧请求 / SSE / CSRF load、checkpoint L1、清 React Query/Zustand/内存 L2 与 token；非 owner tab 在同一 epoch 经 auth/me 条件提交 settled 后才 reload。休眠 tab 在 `focus/pageshow` 和任一 transport continuation 前比较持久 marker。旧 epoch 不得刷新 CSRF、透明 replay 或交付迟到结果；logout unknown 期间保持 transitioning 全局阻塞，不能先恢复旧工作台。
- 所有非 GET / HEAD 的 `/api/v1/*` 请求必须带 `X-CSRF-Token`；后端校验 `X-CSRF-Token` header 与 `nm.csrf` cookie 相等，缺失或不匹配返回 `auth.csrf_invalid`。跨站攻击者拿不到 `HttpOnly` cookie 的 token、也无法设置匹配 header，故被拦。
- `Idempotency-Key` 不能替代 CSRF；两者解决的问题不同：前者防重复提交，后者防跨站伪造。

> **#92（2026-07-18）及跨 tab 收窄（2026-08-29 用户确认）**：登录 epoch 生命周期不改变 CORS、cookie
> `SameSite`/HttpOnly/Secure 属性，也不把 CSRF header 校验扩到 `/api/auth/*`。后续收窄明确禁止登录态账号热切换，并新增
> `auth.session_already_active`；它覆盖 #92 当时“不新增错误码”的局部结论，其余安全边界不变。

**默认 tenant bootstrap**：
- bootstrap 在**登录时执行一次**（`startSession` 内调 `ensureDefaultTenant(user)`），保证用户至少有一个 owner tenant；走 `withSystemTransaction`（登录期还没 tenantId，无法靠 RLS 查 membership）。
- **热路径不重复 bootstrap**（#12）：`resolveSession` 用单条 join（`sessions ⨝ users ⟕ tenant_members(owner) ⟕ tenants`）一次取回 `{user, tenant}`，稳态每个 `/api/v1/*` 请求只需 1 个系统池事务（此前是 `findSessionUser` + `ensureDefaultTenant` 两个）。
- **自愈兜底**：若 join 命中有效 session 但用户尚无 owner tenant（老 session 或 bootstrap 漏跑），`resolveSession` 退回调 `ensureDefaultTenant` 补建，不锁死用户。
- 并发首次登录的幂等由唯一索引 `tenant_members(user_id) WHERE role='owner'`（migration 0001）兜底：先查 owner membership，无则插入；并发下第二个插入命中唯一冲突 → 重查返回已建 tenant（即契约所称「等价机制」，无需额外 advisory lock）。
- 若已存在 owner membership，直接返回该 tenant；若不存在，创建 `tenants` 与 `tenant_members(role=owner)`。
- 默认 tenant 名称：优先 `{user.name}的工作区`，否则 `{email local-part}的工作区`；名称只作展示，不参与权限判断。

**错误边界**：
- 未登录、session 过期或 session user 不存在：`auth.session_expired`（401）。
- dev-login 请求携带有效 session：`auth.session_already_active`（409），不创建 / 替换 session 或 CSRF cookie；前端只做 `auth/me` 对账。
- CSRF 缺失或不匹配：`auth.csrf_invalid`（403）。
- dev 登录在生产被禁用时按 `auth.dev_provider_disabled`（403）拒绝。
- 客户端伪造 `tenant_id` / `user_id` 字段：业务 DTO zod `.strict()` 拒绝未知字段（`request.validation_failed`）；路径资源跨租户访问一律按资源不存在返回 404。

### 1.3b M1 Idempotency-Key 服务端契约

`Idempotency-Key` 用来保护写请求重试，避免用户双击、浏览器 retry、网络断开重发时重复创建项目、重复触发 Writer 或重复 git commit。它像一次写 syscall 的“重放保护号”：key 标识用户意图，`request_hash` 校验这次 syscall 参数是否一致。

**客户端 key 格式**：
- 前端生成 key 时必须带业务前缀，格式为 `<scope>:<uuidv7>`，例如 `project.create:018f...`、`outline.create:018f...`、`outline.delete:018f...`、`chapter.draft.discard:018f...`、`chapter.publish:018f...`、`chapter.generate:018f...`。
- `scope` 前缀用于排障与可读性；服务端以路由推导的 `operation_type` 为权威操作身份，并断言 `key.scope === operation_type`，不一致即 `request.invalid_idempotency_key`。前端不得把 `tenant_id` / `user_id` 拼进 key。
- key 只在同一次用户写操作及其 retry 中复用；用户重新点击一次新的写操作必须生成新 key。
- `chapter.review` 是唯一 M1 server-derived 例外：系统用已提交 `review.auto_requested.event_id` 派生
  `chapter.review:<event_id>`；浏览器不创建正常审核 key。受控 wake/replay 仍必须携该精确 key，并遵守相同 scope/hash 规则。

**服务端唯一作用域**：
- PG 真相源唯一约束固定为 `(tenant_id, user_id, operation_type, idempotency_key)`。
- `tenant_id` / `user_id` 只能来自服务端 session 推导出的 `TenantContext`。
- `operation_type` 是传输无关的业务操作标识（如 `project.create` / `chapter.publish`），由 HTTP 边界按路由静态推导，**替代旧的 `method` + `route_scope`**：业务层不被 HTTP 概念绑架，同一操作经不同传输入口仍是同一幂等作用域。
- 当前允许的精确闭集及物理 owner 以 `../data/repository-and-transaction-contract.md §8` 与
  `packages/shared/src/idempotency.ts::OPERATION_TYPES` 为准。逐接口 DTO/route 只能消费已登记字面量；新增 endpoint 不得顺手在
  feature 文件或 `api/common.ts` 私建 scope union，必须先让 shared ABI owner 收口并建立依赖。

**request_hash**：
- 同一个 key 重试时，服务端必须比较 `request_hash`，不能只相信客户端 key。
- `request_hash = sha256(operation_type + NUL + canonical_json(command_input))`；`NUL` 是运行时 U+0000 分隔符，源码以 `"\u0000"` 转义表示。`command_input` 已含全部资源标识（path 参数已并入强类型 command 字段）与 body；不含 HTTP method/route 字符串。
- 不纳入 hash：`X-Trace-Id`、`X-Request-Id`、`X-CSRF-Token`、cookie、`Idempotency-Key` 自身。
- 同一作用域下 key 已存在但 `request_hash` 不同，返回 `409 request.idempotency_conflict`，不执行业务。

**状态机**：

```text
missing/invalid -> rejected
new             -> processing
processing      -> succeeded | failed_retryable | failed_final
failed_retryable -> processing | failed_final
```

| 状态 | 行为 |
|---|---|
| `processing` | 第一次请求已进入业务执行；相同 key + hash 的并发 retry 返回 `409 request.idempotency_in_progress`。 |
| `succeeded` | 服务端 replay 命中：复现**业务 payload + HTTP status 语义**——status、resource_type、resource_id 与首次成功一致，payload 来自 `idempotency_keys` 持久化的**资源快照**（非完整 HTTP envelope）。但 `meta.request_id` / `trace_id` 反映**当次** replay 请求，故是“业务一致”而非逐字节相同（重放也要可观测、可 trace）。 |
| `failed_retryable` | 失败但允许同 key + 同 hash 重试，例如 Gitea 短暂不可用、网络超时；key 不算永久占用。 |
| `failed_final` | 确定失败；replay 返回首次冻结的错误 payload + status。普通错误保存 `{ error_code, params }`，`ConflictErrorCode` 另存必填 `current`；request/trace id 使用本次请求的新值。 |

**失败占用规则**：
- zod 校验失败、未认证、CSRF 失败、`request_hash` 冲突不创建 `idempotency_keys` 成功记录；这些请求还没有进入幂等保护区。
- 进入业务执行后，必须写 `processing` 行；如果外部副作用可能已经发生，失败时更新为 `failed_retryable` 或 `failed_final`，不能直接删除行。
- 跨存储写入（PG + Gitea + EventStore）必须先持久化幂等行，再执行副作用；恢复逻辑以 PG 中的 `idempotency_keys` 为真相源，Valkey 只能做短期加速缓存。

**#137 ephemeral 旁路线程例外**：`PUT/POST/DELETE .../director/side-threads` 不使用本节的持久
`Idempotency-Key`。若把 side query 成功快照冻结进 PostgreSQL，会把本应随 TTL 删除的问答正文永久保存，直接破坏
ephemeral 边界。创建由 client-generated path `side_thread_id` 幂等，消息由 `client_message_id + canonical request_hash`
在 Valkey operation ledger 内幂等，DELETE 按资源身份幂等；该保证只覆盖旁路线程仍存在的生命周期。线程关闭、过期或
Valkey 数据丢失后，客户端必须把旧 ID 视为终态失效并生成新 ID，不得自动 PUT 重建。旁路仍执行 CSRF、L1 安全、quota、
真实 usage 与脱敏 task/EventStore 审计；“不进 PG 幂等表”不等于绕过这些门禁。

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

`204 No Content`（当前仅 #137 side thread DELETE）是明确例外：不得带 JSON body，也不伪造空 `data/meta`；request/trace
仍写响应 header 与服务端结构化日志。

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

**Cursor 编码规则（M1 固定）**：
- `cursor` 是后端生成的不透明字符串，前端不得解析、拼接或修改，只能在下一页请求中原样传回。
- 编码格式：`base64url(JSON.stringify(payload))`，M1 暂不签名；payload 只包含分页继续所需的排序字段和版本号。
- 通用 payload：`{ "v": 1, "sort": "updated_at_desc", "updated_at": ISODate, "id": UUIDv7 }`。append-only 列表使用 `created_at_desc` 与 `created_at`；章节顺序列表使用 `chapter_number_asc`、`chapter_number` 与 `id`。
- 后端解析失败、版本不支持、payload 缺字段或排序模式不匹配时返回 `request.invalid_cursor`（400）；不要静默回到第一页，避免用户误以为数据连续。
- M1 尚未发布的 shorthand payload（`{u,i}` / `{n}` / `{c,g}`）不设双读兼容窗：它们缺 `v` / `sort` / 完整字段名，按上一条一次性失效并返回 `request.invalid_cursor`；客户端收到后刷新列表。
- `limit` 只接受完整正十进制整数表示；垃圾后缀、指数、小数、空串、非数字、0/负数均返回 `request.validation_failed`，合法值再 clamp 到各接口声明的最大值。`next_cursor = null` 表示没有下一页。

| 列表接口 | 排序 | cursor payload |
|---|---|---|
| `GET /api/v1/projects` | `updated_at desc, id desc` | `{ v, sort: "updated_at_desc", updated_at, id }` |
| `GET /api/v1/projects/{project_id}/director/messages` | `sequence desc, id desc` | `{ v, sort: "message_sequence_desc", sequence, id }` |
| `GET /api/v1/projects/{project_id}/rules` | `chapter_number asc, id asc` | `{ v, sort: "chapter_number_asc", chapter_number, id }` |
| `GET /api/v1/projects/{project_id}/chapters` | `chapter_number asc, id asc` | `{ v, sort: "chapter_number_asc", chapter_number, id }` |
| `GET /api/v1/chapters/{chapter_id}/versions` | `created_at desc, sha desc` | `{ v, sort: "created_at_desc", created_at, sha }` |

---

### 1.5 入站字段边界（zod 实现基线）

本节是 `packages/shared/src/api/*` zod schema 的字段级基线。数据库字段可以更宽，但 API 入站先按这里限制，避免大对象、超长文本或异常 JSON 直接打到 service / DB。

**PostgreSQL 可表示性硬边界**：凡是可能写入 PostgreSQL `text`，或进入 `json` / `jsonb` 的 object key、字符串值，都必须在共享 zod 边界递归拒绝 U+0000（NUL）。实现统一复用 `PostgresTextSchema`，JSON object schema 同时检查所有层级的 key 与字符串值；命中时返回 `request.validation_failed`（400）。该校验必须发生在 service、幂等 UoW 与 Gitea 等外部副作用之前，因此非法请求不得创建 / reclaim 幂等记录，也不得调用外部服务。此规则覆盖当前 Project / Chapter / Rule 写入 DTO，并作为后续所有 PG 文本 / JSONB 入站字段的默认基线；仅出站字段不重复承担入站防线。

#### 1.5.1 通用标量

| 类型 / 字段 | M1 约束 | 说明 |
|---|---|---|
| `UUIDv7` | UUID 字符串；入站必须符合 UUID 格式 | M1 不在 API 层强校验 v7 位型，统一由 `createUuidV7()` 生成服务端 ID |
| `ISODate` | ISO 8601 UTC 字符串，最大 40 字符 | 服务端权威时间由后端生成；客户端时间只作弱信号 |
| `cursor` | 1-2048 字符；base64url 字符集 | 具体 payload 见 §1.4 |
| `Idempotency-Key` | `<scope>:<uuidv7>`；scope 2-64 字符，只允许小写字母、数字、`.`、`_`、`-`；总长不超过 128 字符 | scope 须等于服务端 `operation_type`；唯一作用域按 tenant/user/operation_type/key 计算 |
| `limit` | 完整正十进制 integer；接口默认值与最大值按逐接口声明；最小 1 | 非完整整数返回校验失败；合法值 clamp 到最大值 |
| `revision` / `draft_revision` | integer；1 至 2_147_483_647 | PostgreSQL integer 正数范围 |
| `chapter_number` | integer；1 至 100_000；URL query 只接受完整正十进制数字串 | M1 足够覆盖长篇；query 禁止符号、前后空白、十六进制、指数、小数与空串，转换后还须为 JS 安全整数 |
| `order_index` | integer；0 至 1_000_000 | M1 暂不做小数排序键 |
| `*_microunits` | integer；0 至 9_007_199_254_740_991 (2^53−1) | PG 列是 bigint；M1 成本远低于此，API/JS 用 number 安全；累加值（如 `cost_consumed_microunits`）接近上限前需升级 string/bigint |
| `content_hash` | SHA-256 hex，64 字符 | 由服务端计算，入站一般不信任客户端 |
| `git_ref` / `sha` | 7-64 字符；hex 前缀或完整 SHA | Gitea 返回值为准；API 不接受任意长字符串 |

#### 1.5.2 文本字段

| 字段 | M1 约束 | 说明 |
|---|---|---|
| `ProjectCreateRequest.title` / `ProjectPatchRequest.title` | trim 后 1-80 字符 | 同 tenant 未删除项目唯一；空白折叠由 service 处理 |
| `ChapterCreateRequest.title` / chapter title patch | trim 后 1-120 字符 | 章节标题展示用，不存正文 |
| `DirectorMessageCreateRequest.content` | trim 后 1-4_000 字符 | Director 对话输入；超过应让用户拆分 |
| `OutlineCreateRequest.node_type` | 1-64 字符；`^[a-z][a-z0-9_]*$` | 开放但受格式约束的稳定类型 key；不建数据库 enum，前端未知值按通用节点渲染 |
| `OutlineCreateRequest.title` / `OutlinePatchRequest.title` | trim 后 1-120 字符 | 大纲节点标题 |
| `OutlineCreateRequest.body` / `OutlinePatchRequest.body` | 0-20_000 字符 | 大纲正文块，M1 不接超大设定集；create 缺省为空字符串 |
| `RuleCreateRequest.detailed_outline` / `RulePatchRequest.detailed_outline` | 0-20_000 字符 | 单章细纲；create 必须显式提供（允许空字符串），patch 可选 |
| `AuthorIntent.summary` | 新增或实际修改时 trim 后 1-500 字符；最多 20 条 intent | PATCH 原样保留未修改的历史 intent；正文与完整 prompt 不进入该字段 |
| `DraftPatchRequest.draft_content_temp` | 0–500_000 个 Unicode 码点 | M1.C.07 D7 保持既有上限，超限正文只读，禁止截断提交 |
| `ChapterPublishRequest.commit_message` / `ChapterRevertRequest.commit_message` | trim 后 1-160 字符 | 走 Gitea commit message；前缀规约见 git-governance |
| `ReviewReportSummary.issues[].summary` | 1-1_000 字符 | 前端折叠面板摘要 |
| `ReviewDecisionCreateRequest.reason` | 可选；trim 后 1-2_000 字符 | 用户补充决策理由；省略表示未提供，空白字符串拒绝 |
| `ChapterResource.content_markdown` / `ChapterVersionContentResource.content_markdown` | 出站最大 1_000_000 个 Unicode 码点 | 单章正文读取；超限后续走下载/stream，不在 M1 普通 JSON 返回 |
| `ChapterDiffResource.diff_unified` | 出站最大 1_000_000 字符 | 超限返回 `diff_truncated: true`（实现 DTO 时补字段） |

#### 1.5.3 JSONB / 配置字段

| 字段 | M1 约束 | 说明 |
|---|---|---|
| `model_preferences` | JSON object；序列化后不超过 16KB | 项目级模型偏好，M1 只透传受控 key |
| `style_config` | JSON object；序列化后不超过 16KB | 风格偏好，Stylist 完整使用在 M3 |
| `OutlineCreateRequest.metadata` / `OutlinePatchRequest.metadata` | JSON object；序列化后不超过 32KB | 大纲节点自由 metadata；create 缺省为 `{}` |
| `RuleCreateRequest.writing_constraints` / `RulePatchRequest.writing_constraints` | JSON object；序列化后不超过 32KB | 写作约束；create 缺省为 `{}` |
| `RuleCreateRequest.hook_design` / `RulePatchRequest.hook_design` | JSON object；序列化后不超过 16KB | 章节钩子设计；保留 strict `author_intents`，create 缺省为 `{}` |

JSON object 入站必须拒绝 `null`、array 顶层、循环结构（JSON 本身不支持但测试要覆盖）、超过 20 层嵌套的对象，以及任意层级 object key / 字符串值中的 U+0000。未知字段默认拒绝；确需透传的配置对象用 zod `.passthrough()`，但只允许在上述 JSONB 字段内使用。

### 1.5.4 JSON 请求体解析前硬上限（#77）

所有 JSON 写请求必须在 `c.req.json()` / `JSON.parse` 之前按**原始请求体字节数**执行硬上限；字段级 zod / JSONB 限制不能替代该边界。`Content-Length` 明确超限时立即拒绝，未知长度或 `Transfer-Encoding: chunked` 时增量计数并在首次越界时停止读取。恰好等于上限允许，超过 1 byte 即拒绝。

| 档位 | `max_bytes` | 适用请求 |
|---|---:|---|
| compact（默认） | 32 KiB | auth、chapter create/publish/revert 等小型命令；未来未显式分类的 JSON 路由默认落此档，fail closed |
| project | 64 KiB | Project create/patch；容纳两个各 16 KiB 的配置对象及 envelope |
| long-config | 256 KiB | Rule create/patch、Outline 等含 20,000 字符文本与 32/16 KiB JSONB 的请求 |
| draft | 4 MiB | 草稿最多 500,000 个 Unicode 码点。请求体另按序列化后的 UTF-8 字节数设限，过度转义仍可能超过 4 MiB |

中间件顺序固定为 `request-context → auth → CSRF → dynamic body limit → JSON parse → zod → service`；因此超限请求不进入 service、UoW 或 DB。`/api/auth/*` 不经业务 auth/CSRF，单独使用 compact 档。Hono body-limit 的 `onError` 必须抛统一 `AppError("request.body_too_large", { params:{ max_bytes } })`，由全局 error handler 生成标准错误封套；不得直接返回纯文本，也不得落成 `system.unknown`。

`request.body_too_large` 是解析前传输边界错误，与解析成功后的 `request.validation_failed` 分离。响应不回显实际 body、内容片段或敏感 header，只可携带本路由的 `max_bytes`。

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

本节只约束 `ConflictErrorCode` 所列的 revision / git ref 及草稿来源冲突；它们必须带服务端当前值。唯一约束、非法状态迁移、幂等冲突等其它 409 走普通错误封套，不带 `current`。

```json
{
  "error_code": "chapter.draft_revision_conflict",
  "params": {
    "chapter_id": "018f...",
    "expected_revision": 3,
    "actual_revision": 4
  },
  "current": {
    "chapter_id": "018f...",
    "draft_revision": 4,
    "draft_content_temp": "服务端当前草稿",
    "draft_base_chapter_revision": 7,
    "draft_base_git_ref": "9fceb02",
    "draft_updated_at": "2026-05-26T00:00:01.000Z",
    "draft_session_id": "018f..."
  },
  "request_id": "018f...",
  "trace_id": "018f..."
}
```

### 2.2a 409 `current` payload 固定结构

所有 `ConflictErrorCode` 冲突必须返回 `current`，且 `current` 必须是服务端当前可用于 UI 对比或重试的最小资源快照。

```typescript
type ConflictErrorCode =
  | "outline.revision_conflict"
  | "rule.revision_conflict"
  | "chapter.revision_conflict"
  | "chapter.draft_revision_conflict"
  | "chapter.draft_base_conflict" // 见 §7.5
  | "chapter.git_ref_conflict";

interface ConflictErrorResponse<C extends ConflictErrorCode, TCurrent> {
  error_code: C;
  params: Record<string, string | number | boolean | null>;
  current: TCurrent;
  request_id: UUIDv7;
  trace_id: UUIDv7;
}
```

| 错误码 | `current` schema | 用途 |
|---|---|---|
| `outline.revision_conflict` | `OutlineNodeResource` | 前端冻结本地表单并展示当前节点；用户明确加载 current 后手工重做，不提供一键覆盖 / 自动 merge |
| `rule.revision_conflict` | `RuleResource` | 前端冻结本地表单并展示当前细纲 / 约束 / hook；用户明确加载 current 后手工重做 |
| `chapter.revision_conflict` | `ChapterResource`（不含 `content_markdown`） | 草稿保存、审核决定、元数据或 publish/revert 基于旧主 revision |
| `chapter.draft_revision_conflict` | `DraftConflictCurrent` | 请求所用草稿版本已变化 |
| `chapter.draft_base_conflict` | `DraftConflictCurrent` | 请求版本都匹配，但已有草稿的来源未知或不同 |
| `chapter.git_ref_conflict` | `GitRefConflictCurrent` | PATCH 或 publish 基于旧正文引用，需先对比最新 git_ref |

章节及草稿版本冲突携 `chapter_id`、`expected_revision`、`actual_revision`。引用冲突携 `chapter_id`、`expected_git_ref`、`actual_git_ref`。
草稿来源冲突使用 §7.5 的 `chapter_id` 与 `reason`，不复用版本号差异参数。

Outline / Rule 的 `current` 只提供重新建立编辑基线所需的权威资源，不授权客户端把旧 payload 换成 current revision 自动重放。
M1 前端必须保留本次本地快照供查看/复制，同时禁用旧 revision 保存；用户明确加载 current 并手工重做后才产生新的 PATCH。
章节 L2 draft 仍按 `editor-and-author-mode.md` 的三选项冲突流程，不能把 Outline / Rule 的 reload-only 策略泛化到正文草稿。

```typescript
interface DraftConflictCurrent {
  draft_base_chapter_revision: number | null;
  draft_base_git_ref: string | null;
  chapter_id: UUIDv7;
  draft_revision: number;
  draft_content_temp: string | null;
  draft_updated_at: ISODate | null;
  draft_session_id: UUIDv7 | null;
}

interface GitRefConflictCurrent {
  chapter_id: UUIDv7;
  chapter_revision: number;
  git_ref: string | null;
  latest_version?: ChapterVersionResource;
}
```

`current` 不得包含完整 provider prompt、cookie、CSRF token、provider key。`DraftConflictCurrent` 允许包含正文草稿，因为这是用户明确编辑的同一章节冲突处理所必需；其他冲突默认不返回完整正文。

core 以必带 `current` 的专用冲突错误承载本族错误；UoW 将 `{ error_code, params, current }` 冻结入 `failed_final`，首次响应与 replay 共用该快照且 replay 不重查数据库。冲突码若缺 `current`，边界必须 fail closed 为 `system.unknown` 500。

### 2.2b 422 内容合规错误

`content_safety.blocked` 使用专用错误封套。`params` 仍只放稳定标量，顶层 `blocked_terms` 承载前端定位所需的有界命中快照；位置统一为 JS 字符串的 UTF-16 码元半开区间 `[start,end)`，可直接用于 `text.slice(start, end)`。`blocked_terms_count` 是全部真实命中的不同 term 数，不是 occurrence 总数，也不要求等于截断后的 `blocked_terms.length`。

**remediation 快照上限**：`packages/shared` 单源固定 `blocked_terms` 最多 256 项、所有 term 的 positions 合计最多 4,096 项、
单个 term 最多 100 项。扫描端按正文扫描命中顺序保留；任一 term / position 被省略时
`blocked_terms_truncated=true`。该标记为 false 时 `blocked_terms_count === blocked_terms.length`；为 true 时真实 count 可以更大，
也可能只因 positions 被截断而仍等于快照 term 数。`params.severity` 始终汇总全部真实命中，不从快照反推。

**revert 语境的 `content_safety.revert_blocked`（#99）**：revert 回退到含违禁词的历史版本命中时用此码，**封套结构与 `content_safety.blocked` 完全相同**（同 `params` + `blocked_terms`），仅 `error_code` 不同——违禁内容在目标历史版本、用户无法"编辑该版本"，前端据此码渲染"改选其他版本 / 从当前正文重编发布"引导而非"编辑当前正文"。两码常量单源在 `packages/shared` 的 `CONTENT_SAFETY_ERROR_CODES`，冻结 / replay 语义一致。

```typescript
interface ContentSafetyBlockedErrorResponse {
  error_code: 'content_safety.blocked' | 'content_safety.revert_blocked';
  params: {
    source: 'chat_input' | 'chapter_draft' | 'inspiration' | 'commit';
    severity: 'critical' | 'warning';
    blocked_terms_count: number;
  };
  blocked_terms_truncated: boolean;
  blocked_terms: Array<{
    term: string;
    severity: 'critical' | 'warning';
    category: string;
    positions: Array<{ start: number; end: number }>;
  }>;
  request_id: UUIDv7;
  trace_id: UUIDv7;
}
```

该错误是确定性业务拒绝：幂等写首次失败时必须把
`{ error_code, params, blocked_terms_truncated, blocked_terms }` 冻结为 `failed_final`，同 key replay 原样复用该安全结果，只替换本次
请求的 request / trace ID。缺少专用字段、数组为空、位置非法、快照越界或 count/severity/truncated 不自洽的历史 / 损坏快照
必须 fail closed 为 `system.unknown` 500。HTTP 响应允许回传有界命中快照以支持同一正文的定位修改；日志和 EventStore 禁止写正文、
命中词明文及 positions。

### 2.3 错误分类

| HTTP | 用途 | 示例 |
|---|---|---|
| 400 | 请求格式错误 / zod 校验失败 | `request.validation_failed` |
| 401 | 未登录 / session 过期 | `auth.session_expired` |
| 403 | 已登录但无权限 / CSRF 失败 | `auth.csrf_invalid` |
| 404 | 资源不存在 | `chapter.not_found` |
| 409 | revision / 幂等冲突 | `chapter.draft_revision_conflict` / `request.idempotency_conflict` |
| 413 | JSON 请求体超过解析前字节上限 | `request.body_too_large` |
| 422 | 内容合规或业务规则拒绝 | `content_safety.blocked` / `content_safety.revert_blocked` |
| 423 | 资源被短租约锁住 | `chapter.streaming_locked` |
| 429 | quota / provider 限流 | `quota.daily_token_limit_reached` |
| 500 | 未预期系统错误 | `system.unknown` |
| 503 | 外部 / 协调依赖不可用 | `llm.gateway_circuit_tripped` / `gitea.unavailable` / `system.dependency_unavailable` |

### 2.4 状态码 / 状态枚举分层

状态码解决“当前处在哪个状态、下一步能不能做”，错误码解决“为什么失败”。两者不能混用：HTTP status 只表达传输层成功 / 失败，`error_code` 表达失败原因，业务 `status` / `stage` / `completion_status` 表达资源或任务进度。

| 层 | 字段 | M1 值来源 | 前端用途 |
|---|---|---|---|
| HTTP transport | HTTP status | §2.3 错误分类 | 决定 fetch 成功 / 失败分支；不直接当业务状态。 |
| API error | `error_code` | §9 错误码矩阵 | 渲染用户可见错误文案、决定是否重试。 |
| Project resource | `ProjectResource.status` | `project_status` enum | 控制工作台阶段导航：INSPIRATION / OUTLINE / RULES / WRITING / COMPLETED；KNOWLEDGE_GRAPH / IMPORT_ANALYSIS 在 M1 UI 隐藏。 |
| Chapter resource | `ChapterResource.status` | `chapter_status` enum | 控制章节按钮：生成、审核、编辑、批准、打回。 |
| Draft resource | `draft_substate` | `draft_substate` enum | 控制 Writer 流式中 / 完成 / 暂停展示；M1 不提供真正 pause/resume API。 |
| Idempotency record | `idempotency_keys.status` | `idempotency_status` enum | 控制 replay、并发 in-progress、可重试失败和最终失败。 |
| SSE progress | `ProgressPayload.stage` | §4 SSE payload enum | 控制流式生成进度 UI。 |
| SSE terminal | `DonePayload.completion_status` | §4 SSE payload enum | 控制 stream 最终 succeeded / failed / cancelled。 |
| LLM usage | `llm_usage_events.status` | `llm_call_status` enum | 计量与排障；前端 M1 不直接展示明细。 |
| Frontend local | `loading` / `empty` / `error` / `conflict` 等 | `frontend/m1-frontend-contract.md` | 只用于本地 UI，不写入后端，不进入 EventStore。 |

规则：
- 所有跨网络返回的状态字段必须由 shared zod enum 固定，禁止任意字符串。
- 新增或改名任何业务 `status` / `stage` / `completion_status`，必须先更新对应真相源文档、shared schema、数据库 enum（如涉及）和前端状态处理。
- HTTP `2xx` 不代表业务流程完成；例如 Writer SSE 建连成功只是进入 streaming，最终是否成功以 `done.completion_status` 和章节资源状态为准。
- `status` 字段不替代 `error_code`；失败响应仍必须返回稳定 `error_code`。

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
- `chapter.generated`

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
  "occurred_at": "2026-05-26T00:00:00.000Z",
  "payload": {
    "text": "这一段新生成的正文",
    "content_offset": 1200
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

字段级 payload schema：

```typescript
type SseChunkType = "content" | "thinking" | "progress" | "usage" | "error" | "done";

type WriterSseChunk =
  | SseChunk<ContentPayload>
  | SseChunk<ThinkingPayload>
  | SseChunk<ProgressPayload>
  | SseChunk<UsagePayload>
  | SseChunk<ErrorPayload>
  | SseChunk<DonePayload>;

interface SseChunk<TPayload> {
  type: SseChunkType;
  sequence: number;           // 从 1 开始，同一 request 内严格递增
  trace_id: UUIDv7;
  request_id: UUIDv7;
  task_id: UUIDv7;
  occurred_at: ISODate;
  payload: TPayload;
}

interface ContentPayload {
  text: string;               // 1-8_000 字符；前端按收到顺序 append
  content_offset?: number;    // 可选，服务端已生成正文的累计字符偏移
}

interface ThinkingPayload {
  text: string;               // 1-8_000 字符；默认不展示给普通用户
  redacted: boolean;          // true 表示 provider 返回内容已被服务端裁剪或隐藏
}

interface ProgressPayload {
  stage:
    | "queued"
    | "assembling_context"
    | "calling_provider"
    | "streaming"
    | "committing_git"
    | "updating_chapter"
    | "completed";
  percent?: number;           // integer 0-100；无法估算时省略
  message_key?: string;       // 前端 i18n key，不返回中文句子
}

interface UsagePayload {
  call_id: UUIDv7;                 // Gateway 为本物理 attempt 预生成
  usage_event_id: UUIDv7;          // 对应已提交的 llm_usage_events.id
  attempt_no: number;              // 单次 Gateway 逻辑调用内从 1 递增；同 task 的 same-key reclaim 可重新从 1 开始
  attempt_status: "succeeded" | "failed" | "partial_failed";
  // local 表示写作机上的本机推理，保留实际模型和用量。
  provider: "mock" | "local" | "deepseek" | "kimi" | "glm";
  model_used: string;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens?: number;
  cache_creation_tokens?: number;
  cost_microunits: number;
  currency: CurrencyCode;
}

interface ErrorPayload {
  error_code: WriterStreamErrorCode;
  params: Record<string, string | number | boolean | null>; // 最多 16 项；key≤64 字符；string value≤512 字符
  retryable: boolean;
  // 仅 content_safety.generated_blocked 必填；形状与 §2.2b 相同，其它错误必须省略。
  blocked_terms_truncated?: boolean;
  blocked_terms?: ContentSafetyBlockedErrorResponse['blocked_terms'];
}

interface DonePayloadBase {
  chapter_id?: UUIDv7;
  git_ref?: string;
  chapter_revision?: number;
  event_id?: UUIDv7;          // 对应 EventStore 聚合事件，如 chapter.generated / llm.stream_completed
}

type DonePayload =
  | (DonePayloadBase & {
      completion_status: "succeeded";
      usage_event_ids: UUIDv7[]; // 至少一项；与已发送 usage 的 attempt_no 顺序一致
    })
  | (DonePayloadBase & {
      completion_status: "failed" | "cancelled";
      usage_event_ids?: UUIDv7[]; // 无准确 usage 时可省略；有则必须覆盖全部已提交 attempt
    });

type LlmStreamErrorCode =
  | "llm.network_error"
  | "llm.provider_timeout"
  | "llm.rate_limited"
  | "llm.auth_failed"
  | "llm.provider_error"
  | "llm.provider_protocol_error"
  | "llm.model_mismatch"
  | "llm.prompt_too_long"
  | "llm.content_filtered"
  | "llm.schema_validation_failed"
  | "llm.empty_response"
  | "llm.output_truncated"
  | "llm.provider_unsupported"
  | "llm.budget_exceeded"
  | "llm.cost_threshold_blocked"
  | "llm.metering_write_failed"
  | "llm.cancelled"
  | "llm.gateway_circuit_tripped";

type WriterOrchestrationStreamErrorCode =
  | "writer.lease_lost"             // owner token 已失效；停止一切不可逆写入
  | "chapter.revision_conflict"     // 流结束后的章节 CAS 失败
  | "chapter.git_ref_conflict"      // Gitea 文件已偏离任务开始时的 expected base
  | "rule.not_found"               // 生成期间作者确认了与原章或原安排冲突的关联
  | "content_safety.generated_blocked" // Writer 完整输出未通过 commit 前 L3 扫描（SSE 专用）
  | "gitea.unavailable"             // 正文 commit 阶段失败
  | "system.dependency_unavailable" // streaming 期间协调依赖断开
  | "system.unknown";               // 未预期编排错误，不泄露内部细节

type WriterStreamErrorCode = LlmStreamErrorCode | WriterOrchestrationStreamErrorCode;
```

SSE 约束：
- `sequence` 从 1 开始，同一 HTTP request 内严格递增；M1 不支持断点续传，但日志必须能用 sequence 定位丢包位置。
- `content.payload.text` 单 chunk 最大 8KB；provider 返回更大片段时服务端必须切片。
- Writer `data` JSON 最大 1 MiB（1,048,576 bytes），真实单行 emitter 的 line 上限为该值加 `data: ` 六个 ASCII bytes；
  data line 最多 4,096。服务端 emitter 与浏览器 endpoint definition 必须消费 shared 同一 limits，恰好等于上限允许，`+1 byte`
  fail loud。计数基于 wire UTF-8 bytes，不得用 UTF-16 `string.length` 冒充。
- `error` 与 `done` 都是终止型 chunk；发送 `error` 后必须再发送一个 `done`，且 `done.completion_status = "failed"`。
- `done.failed` 前必须已有一个类型化 `error`；`done.cancelled` 可由任务执行层主动取消直接产生，不伪装成 provider 失败。
- `LlmStreamErrorCode` 只描述 Gateway/provider；租约、Gitea、章节 CAS 等 Writer 编排失败必须使用
  `WriterOrchestrationStreamErrorCode`，不能伪装成 `llm.*`。`writer.lease_lost` 是 SSE 专用终态，不进入 HTTP 错误码矩阵。
- `content_safety.generated_blocked` 的 SSE error 必须同时携带非空 `blocked_terms` 与 `blocked_terms_truncated`，位置相对本次聚合后的
  完整 Writer 输出；真实 count/severity 仍在 params。日志 / EventStore 只写真实 count/severity、截断标记及快照 term hash / retained
  occurrence count。其它 stream error 不得携带这两个字段。
- `sequence` 由 HTTP SSE emitter 分配，provider/Gateway 内部 delta 不带 wire sequence，禁止把 provider chunk 序号直接透传。
- 每个带准确 usage 的物理 attempt 在 ledger 提交后发送一条 `usage`；成功流必须至少发送一个
  `progress`、一个 `usage(attempt_status=succeeded)` 和一个 `done.succeeded`。成功 provider 响应缺 terminal usage
  视为 `llm.provider_protocol_error`，不得发送成功 `done`。
- 429 / 网络错误 / provider timeout 只在尚未发送任何 `content / thinking` 时透明 retry 一次；已有语义输出后失败必须以
  `partial_failed` 结束，禁止把重试生成的第二份开头继续 append。
- SSE chunk 不得包含完整 prompt、provider key、cookie、CSRF token。

错误 chunk：

```json
{
  "type": "error",
  "sequence": 19,
  "trace_id": "018f...",
  "request_id": "018f...",
  "task_id": "018f...",
  "occurred_at": "2026-05-26T00:00:19.000Z",
  "payload": {
    "error_code": "llm.provider_timeout",
    "params": {
      "provider_id": "deepseek_official"
    },
    "retryable": true
  }
}
```

M1 不持久化正文 chunk，也不做 sequence 续传。客户端断开只 detach 下游订阅，不取消 provider 与后台
业务任务；用户刷新后按章节 / 任务状态读取最终结果或错误。

---

## 5. 共享 DTO 代码落点

实现阶段共享 DTO 与 zod schema 放在：

```text
packages/shared/src/api/
├── common.ts
├── errors.ts
├── auth.ts
├── projects.ts
├── outlines.ts
├── rules.ts
├── chapters.ts
├── director.ts
├── reviews.ts
├── sse.ts
└── llm-stream.ts
```

约束：

- schema 是运行时真相源：`const FooSchema = z.object(...)`
- 类型从 schema 派生：`type Foo = z.infer<typeof FooSchema>`
- 前端和后端共同引用 shared schema
- API handler 入站先 zod parse，再进入 service
- 前端 fetch wrapper 出站 / 入站也用 schema 校验

---

## 6. M1 API 范围与清单

本节描述已交付或已定义的基础链路，从登录和项目创建到灵感对话、大纲、章节写作、文本审核及作者决定。当前接口不含五类材料迁入、GraphBuilder、Stylist、图谱可视化、完整结构化审核、支付或管理后台。

**范围与交付状态。** 表中是既有入口。2026-12-16 确认的 [M1 增量](../../implementation-plan.md)见 §10.1–10.6，包含对 §7–9 的专门扩展。实现按 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 分项验收，确认设计不代表已经部署。既有请求和存量结果按原契约读取，遇到旧命令不能证明作者本次授权的情形按 §10.4 拒绝。

M1 认证由**后端自管 session**（方案甲，见 §1.3a）：dev-only 登录写 `sessions` 表 + 下发 cookie，后端校验 session 推导 `TenantContext`。本项目不自研注册、邮箱验证、密码 hash；M1 不跑 NextAuth 运行时（`sessions` 表保持 NextAuth 兼容，真 OAuth 留 Phase 2）。

| 模块 | 方法 | 路径 | M1 用途 |
|---|---|---|---|
| Auth | `POST` | `/api/auth/dev-login` | dev-only 登录（env-gated）：仅无有效 session 时校验凭证 → 写 session + 下发 session cookie，并轮换 CSRF cookie；有效 session 拒绝热切换 |
| Auth | `POST` | `/api/auth/logout` | 删除 session + 同时清 session/CSRF cookie |
| Auth | `GET` | `/api/auth/csrf` | 当前登录 epoch 内 read-or-mint CSRF token（响应体 + `nm.csrf` cookie，双提交） |
| Auth | `GET` | `/api/v1/auth/me` | 当前用户 + 当前 tenant；触发默认 tenant 幂等 bootstrap |
| Projects | `GET` | `/api/v1/projects` | 项目列表 |
| Projects | `POST` | `/api/v1/projects` | 创建项目 + Gitea 仓库占位 |
| Projects | `GET` | `/api/v1/projects/{project_id}` | 项目详情 |
| Projects | `PATCH` | `/api/v1/projects/{project_id}` | 更新标题 / 设置 |
| Projects | `DELETE` | `/api/v1/projects/{project_id}` | 软删除项目 |
| Director | `GET` | `/api/v1/projects/{project_id}/director/messages` | Director 对话历史 |
| Director | `POST` | `/api/v1/projects/{project_id}/director/messages` | 用户发送消息；M1 仅同步返回，provider stream 只在服务端内部消费 |
| Director side | `PUT` | `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}` | 从已提交主消息 anchor 幂等创建 ephemeral 只读旁路 |
| Director side | `GET` | `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}` | 回读当前用户拥有的临时旁路与在途 turn |
| Director side | `POST` | `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}/messages` | 串行提交 side query；M1 仅同步返回 |
| Director side | `DELETE` | `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}` | 幂等关闭并立即清除问答正文 |
| Workflow | `POST` | `/api/v1/projects/{project_id}/stages/advance` | 用户确认推进项目阶段 |
| Outline | `GET` | `/api/v1/projects/{project_id}/outline` | 大纲树 |
| Outline | `POST` | `/api/v1/projects/{project_id}/outlines` | 创建根节点 / 子节点；缺省追加到同级末尾 |
| Outline | `PATCH` | `/api/v1/outlines/{outline_id}` | 更新大纲节点，revision 乐观锁 |
| Outline | `POST` | `/api/v1/outlines/{outline_id}/delete` | 显式、幂等地软删除叶子节点 |
| Rules | `GET` | `/api/v1/projects/{project_id}/rules` | 章节细纲 / 写作规则列表 |
| Rules | `POST` | `/api/v1/projects/{project_id}/rules` | 人工与未来 Director 共用的规则创建入口 |
| Rules | `PATCH` | `/api/v1/rules/{rule_id}` | 更新规则，revision 乐观锁 |
| Chapters | `GET` | `/api/v1/projects/{project_id}/chapters` | 章节列表 |
| Chapters | `POST` | `/api/v1/projects/{project_id}/chapters` | 创建章节 |
| Chapters | `GET` | `/api/v1/chapters/{chapter_id}` | 章节元数据 + 当前正文引用 |
| Draft | `GET` | `/api/v1/chapters/{chapter_id}/draft` | 读取完整 L2 草稿；跨设备 / 刷新恢复入口 |
| Draft | `PATCH` | `/api/v1/chapters/{chapter_id}/draft` | L2 草稿保存，三项版本与已有来源校验（#329） |
| Draft | `POST` | `/api/v1/chapters/{chapter_id}/draft/discard` | 显式、幂等地丢弃当前 L2 草稿 |
| Writer | `POST` | `/api/v1/chapters/{chapter_id}/generate` | 触发 Writer 流式生成 |
| Reviewer | `POST` | `/api/v1/chapters/{chapter_id}/review` | 受控 wake/replay 已存在的 auto-review request；M1 浏览器不手动触发 |
| Review decision | `POST` | `/api/v1/chapters/{chapter_id}/review-decisions` | 用户基于当前报告显式选择章节终态 |
| Versions | `POST` | `/api/v1/chapters/{chapter_id}/publish` | 保存版本到 Gitea |
| Versions | `GET` | `/api/v1/chapters/{chapter_id}/versions` | 版本列表 |
| Versions | `GET` | `/api/v1/chapters/{chapter_id}/versions/{sha}` | 读取指定版本正文 |
| Versions | `GET` | `/api/v1/chapters/{chapter_id}/diff` | 两个版本 diff |
| Versions | `POST` | `/api/v1/chapters/{chapter_id}/revert` | 回退到指定版本 |

---

## 7. M1 逐接口契约

本章是实现 Hono handler 的直接依据。每个 handler 的结构固定为：认证与 CSRF → zod parse → 解析 `TenantContext` → Repository / Service → 包装响应。业务 handler 不直接拼 SQL、不直接调用 Gitea、不直接调用 provider；这些能力必须通过 Repository 或 Service facade。

### 7.1 Auth

#### POST `/api/auth/dev-login`

M1 只允许从 anonymous 建立 dev session，不提供登录态账号热切换。处理顺序固定为：环境开关 fail-closed → 若请求带
`nm.session` 则调用 `AuthService.resolveSession` → 有效 session 立即拒绝 → 解析/校验 credentials → `startSession` → 同一响应写入
全新 session/CSRF cookie。无 cookie、无效 / 过期 cookie 都可继续正常登录；session 解析故障必须 fail loud，不能假定无登录后覆盖。

**Request**：`{ email: string; password: string }`，strict，禁止额外身份字段。

**Response `200`**：`{ data: { user_id }, meta }`，并下发两枚 cookie。

**Errors**：`auth.session_already_active`、`auth.session_expired`（凭证错误）、`auth.dev_provider_disabled`、
`request.validation_failed` / `request.body_too_large`。

`auth.session_already_active` 的 `params` 为空且不得带 `current`；它不表示 login 结果未知。前端收到后只调用 `auth/me` 恢复已存在的
session，不再 POST credentials，也不把当前账号替换为表单账号。

#### GET `/api/v1/auth/me`

返回当前登录用户、当前 tenant 与 M1 能力开关。前端启动时先调用它，相当于用户态进程先问内核“我是谁、我能访问哪个命名空间”。该接口也是默认 tenant bootstrap 的业务边界：如果用户已登录但还没有 owner tenant，服务端必须在返回前幂等创建。

**Request**：无 body。

**Response `200`**：`AuthMeResponse`

```json
{
  "data": {
    "user": {
      "id": "018f0000-0000-7000-8000-000000000001",
      "name": "作者A",
      "email": "author@example.com",
      "image": null,
      "timezone": "Asia/Shanghai"
    },
    "tenant": {
      "id": "018f0000-0000-7000-8000-000000000010",
      "name": "作者A的工作区",
      "role": "owner",
      "plan": "free"
    },
    "features": {
      "graph_builder": false,
      "stylist": false,
      "import_analysis": false
    }
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

**Errors**：`auth.session_expired`。

**Side effects**：无（稳态）。默认 tenant 已在登录（`startSession`）时 bootstrap，`resolveSession` 走单 join 直接读回；仅当 join 命中有效 session 但用户尚无 owner tenant 时才自愈调 `ensureDefaultTenant(user)` 幂等补建（不创建第二个 tenant）。详见 §1.3a「默认 tenant bootstrap」。

### 7.2 Projects

#### GET `/api/v1/projects`

**Query**：`cursor?: string`、`limit?: number`（默认 20，最大 50）、`status?: ProjectStatus`。

**Response `200`**：列表包裹，`data: ProjectSummary[]`。

**Errors**：`auth.session_expired`、`request.validation_failed`。

#### POST `/api/v1/projects`

创建项目，同时准备 Gitea 仓库路径。`Idempotency-Key` 必填，避免用户双击创建出两个项目。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`ProjectCreateRequest`

```json
{
  "title": "长夜将明",
  "template_id": "xuanhuan",
  "guidance_level": "balanced",
  "auto_advance": false,
  "monthly_cost_limit_microunits": 30000000
}
```

**Response `201`**：`ProjectResource`。

**Errors**：`project.title_conflict`、`template.not_found`、`auth.csrf_invalid`、`gitea.unavailable`。

**Side effects**：同步创建 Gitea 仓库；随后在同一 PG 事务内写 `projects.git_repo_path`，创建项目专属的真实默认卷（`volume_number=1`、`title="第一卷"`、初始 `chapter_range=[1,100001)`）与服务端生成的唯一主 conversation；追加含 `main_conversation_id` 的 `project.created` v3、`volume.created` 与 `conversation.created` EventStore 事件。任一 PG 写入失败则项目、默认卷与主 conversation 一起回滚，Gitea 按既有幂等 / 补偿契约处理。API 仍只按 `project_id` 寻址 Director，不接受客户端选择 `conversation_id`；`git_repo_path` 是服务端内部字段，API 只返回 `git_repo_ready`。

#### GET `/api/v1/projects/{project_id}`

**Response `200`**：`ProjectResource`。

**Errors**：`project.not_found`。跨租户访问必须表现为 404。

#### PATCH `/api/v1/projects/{project_id}`

更新标题、话术档位、流程开关与项目级设置。M1 的 W+ 行级乐观锁只覆盖 `chapters` / `outlines` / `rules` / `plotlines` 四张高频结构表；`projects` 更新频率低，Phase 1 先不加 project revision。

**Request**：`ProjectPatchRequest`

```json
{
  "title": "长夜将明：第一卷",
  "guidance_level": "guided",
  "auto_advance": false,
  "monthly_cost_limit_microunits": 50000000
}
```

**Response `200`**：`ProjectResource`。

**Errors**：`project.not_found`、`project.title_conflict`。

**Side effects**：更新 `projects` 设置字段；追加 `project.metadata_updated` 事件。

#### DELETE `/api/v1/projects/{project_id}`

M1 只做软删除，不删除 Gitea repo、不删除 EventStore。

**Request**：无 body。

**Response `200`**：`{ "deleted": true, "project_id": "018f..." }`。

**Errors**：`project.not_found`。

**Side effects**：设置 `deleted_at`；追加 `project.deleted` 事件。

### 7.3 Director / Inspiration

#### GET `/api/v1/projects/{project_id}/director/messages`

**Query**：`cursor?: string`、`limit?: number`（默认 50，最大 100）。

**Response `200`**：列表包裹，`data: DirectorMessageResource[]`。

服务端只读取该项目由 `unique(tenant_id, project_id)` 确定的唯一持久主 conversation；客户端不传也不选择
`conversation_id`。结果按 `sequence DESC, id DESC` 分页，并回传 `client_message_id / task_id /
reply_to_message_id`，使前端能以 optimistic user message 的 `client_message_id` 精确对账，再按
`reply_to_message_id` 找到配对 Director 回复。

**Errors**：`project.not_found`。

#### POST `/api/v1/projects/{project_id}/director/messages`

M1 固定同步返回，`response_mode` 只接受字面量 `"sync"`。`"stream"` 在共享 schema 边界返回
`request.validation_failed`，且不得创建幂等记录、写消息或触发 Agent；#134 只有在 stream transport 与 UI
完整落地时才能原子扩展请求 / 响应联合，禁止静默降级为 sync 或返回半实现。

执行顺序固定为：

1. 认证、CSRF、共享 schema、project 与唯一主 conversation 可见性校验；schema 拒绝发生在幂等保护区外。这里不以
   “当前已离开 INSPIRATION”抢先拒绝同 key 终态 replay，否则成功 turn 在项目推进后将无法复现首次响应。
2. `idempotency.begin(operation_type='director.message.create')`，首次冻结
   `{ conversation_id, user_message_id=client_message_id, director_message_id, task_id }`；同 key reclaim 必须复用。
3. L1 `chat_input` 内容安全。命中时不取 lease、不写消息、不调用 provider，但幂等行以冻结的
   `content_safety.blocked` 结果收敛为 `failed_final`，同 key replay 复现首次 `blocked_terms`。
4. 获取唯一主 conversation 的可续租 turn lease；随后在 tenant transaction 中锁定 project/conversation、确认
   项目仍为 `INSPIRATION`，再以
   `id=client_message_id` 持久化 user message、推进 conversation revision，并追加
   `conversation.message_added` v2 与唯一 `agent.task_started`。
5. 以 `conversation_id + anchor_message_id` 装配稳定 Context；调用 `Gateway.callStream`，由服务端内部 observer 汇总
   content，计量只走 `meteredLlmStream`。HTTP 不接收 chunk，也不自行调用 `meteredLlmCall`。
6. 输出安全通过后，在 tenant transaction 中以 `conversation.revision == anchor.sequence`、
   `last_message_id == anchor.id` 且项目仍为 `INSPIRATION` 做 CAS；命中才持久化冻结 ID 的 Director reply、完成事件和
   幂等成功快照。CAS 失败不追加回复，并以 `director.turn_superseded` 收敛 task failure。

输入被阻断时不写消息、不调用 provider；provider、计量或输出安全失败时已持久化的安全 user message 保留，且不得
伪装成整次操作未发生。同 key 的 `failed_retryable` reclaim 复用原 `task_id`、user anchor 与 Director message ID，
不创建新任务、不重复 user/event；若完整 reply 与成功证据已提交，则严格恢复 success；若只有 user 且 anchor 仍为当前
末尾，还须确认原尝试没有执行且费用许可仍有效，才能按[网关 §4](../services/llm-gateway-spec.md)受控重试。anchor 已后移或项目已推进时，同 key 也必须 final
`director.turn_superseded`。物理 provider attempt 可能多次，usage 必须逐次记账；消息对保持 exactly-once。

**终态证明**：同 key 命中已持久化 `failed_final` 并重放错误时，响应附带
`X-Director-Idempotency-Status: failed_final`；首次失败、`failed_retryable`、保护区外拒绝及成功响应均不附带该头。
该头只表达当前请求 key 的持久终态，不修改原有冻结错误 payload 或 status，也适用于升级前已冻结的失败；
不能仅凭 `llm.gateway_circuit_tripped`、预算参数或一次读取推断该状态。

同一 `tenant_id + conversation_id` 的主线程一次只允许一个 Director turn。相同 key + hash 的执行中 replay 返回
`request.idempotency_in_progress`；不同 key 争用活 turn lease 返回 `director.turn_in_progress`，且不得写入该条 user
message。该争用结果记为 `failed_retryable`；用户 refetch 后显式重试复用原 key/client/task，服务端不得自动循环，也不得
另造消息身份。Valkey owner token 只负责协调，不是 fencing token；最终 PG CAS 才阻断 TTL 过期后迟到 holder。user message
已持久化且 `agent.task_started` 已追加后，客户端断开只 detach HTTP 等待者，后台受管任务继续消费 Gateway、计量并
持久化成功或失败终态；不得以 socket close 取消 provider 或提前 release lease。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`DirectorMessageCreateRequest`

```json
{
  "client_message_id": "018f0000-0000-7000-8000-000000000101",
  "content": "我想写一个被流放的皇子重新夺回天下的故事。",
  "response_mode": "sync"
}
```

**Response `200`**：`DirectorMessageCreateResponse`

```json
{
  "data": {
    "mode": "sync",
    "user_message": {
      "id": "018f0000-0000-7000-8000-000000000101",
      "sequence": 1,
      "role": "user",
      "content": "我想写一个被流放的皇子重新夺回天下的故事。",
      "client_message_id": "018f0000-0000-7000-8000-000000000101",
      "task_id": "018f...",
      "reply_to_message_id": null,
      "created_at": "2026-05-26T00:00:00.000Z"
    },
    "assistant_message": {
      "id": "018f...",
      "sequence": 2,
      "role": "director",
      "content": "我们先固定主角的流放原因、敌对势力和第一卷目标。",
      "client_message_id": null,
      "task_id": "018f...",
      "reply_to_message_id": "018f0000-0000-7000-8000-000000000101",
      "created_at": "2026-05-26T00:00:01.000Z"
    },
    "task_id": "018f..."
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

**Errors**：`project.not_found`、`project.invalid_transition`、`director.turn_in_progress`、
`director.turn_superseded`、`director.message_id_conflict`、`content_safety.blocked`、
`quota.daily_token_limit_reached`、`quota.project_monthly_cost_limit_reached`、`llm.gateway_circuit_tripped`、
`system.dependency_unavailable`。

**Side effects**：写 `conversations` / `conversation_messages`；追加 `conversation.message_added` v2、
`agent.task_started/completed/failed`、`llm.*` 聚合事件；Director 的内部 provider stream 必须通过
`Gateway.callStream` → `meteredLlmStream` 完整消费并计量，HTTP 仅在终态一次性返回。

#### PUT `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}`

从主 conversation 已提交消息创建隔离旁路。`side_thread_id` 由客户端生成 UUIDv7 并放在 path；同 ID、同 owner、同
project 与同 anchor 的 PUT 在旁路仍存在时返回同一资源，不创建第二条。客户端不提交 `conversation_id`、anchor
sequence 或 revision：服务端经 tenant RLS 解析项目唯一主 conversation 与 anchor 行，允许本项目内已提交的 user 或
Director 消息，并计算截至该 sequence 的 `anchor_snapshot_hash`。随机、未提交、跨 project/tenant 或旁路 message ID
统一按 anchor 不存在处理，禁止 side-of-side。

创建只允许项目当前处于 `INSPIRATION`。创建成功后旁路不争用主 turn lease；主 turn 可以继续完成、主线可以追加消息或
显式推进阶段，旁路仍只读取创建时冻结的 anchor 快照。每条主 conversation 同时最多一条 open 旁路；该限制跨用户共享，
但旁路正文只对创建它的 user 可见。

**Headers**：`X-CSRF-Token`。不得要求或写入 `Idempotency-Key` / `idempotency_keys`。

**Request**：`DirectorSideThreadCreateRequest`

```json
{
  "anchor_message_id": "018f0000-0000-7000-8000-000000000101"
}
```

**Response `200`**：`DirectorSideThreadResource`

```json
{
  "data": {
    "id": "018f0000-0000-7000-8000-000000000301",
    "project_id": "018f0000-0000-7000-8000-000000000001",
    "anchor": {
      "message_id": "018f0000-0000-7000-8000-000000000101",
      "sequence": 3
    },
    "revision": 0,
    "status": "open",
    "messages": [],
    "active_turn": null,
    "created_at": "2026-08-23T08:00:00.000Z",
    "expires_at": "2026-08-23T08:30:00.000Z"
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

`conversation_id` 与 `anchor_snapshot_hash` 是内部 Store/Context/audit 字段，不进入 wire response。PUT 不刷新已存在资源的
anchor；当前 owner 用同 `side_thread_id` 绑定不同 anchor/project 返回 ID conflict，不能把旧旁路改绑；owner 不同或同
meta 的 state 已关闭/过期均返回 side-thread not-found，禁止泄漏或复活。

**Errors**：`project.not_found`、`project.invalid_transition`、`director.side_thread_anchor_not_found`、
`director.side_thread_not_found`、`director.side_thread_already_open`、`director.side_thread_id_conflict`、
`system.dependency_unavailable`。

**Side effects**：只写 Valkey 的 immutable metadata、open pointer 与 ephemeral state；不写主 conversation、project、
EventStore lifecycle 或 PostgreSQL 幂等快照。

#### GET `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}`

回读当前用户拥有的旁路，返回 `DirectorSideThreadResource`。`messages` 只含已成功发布的 pair，按 `sequence ASC`；
`active_turn` 在 provider 运行时回传安全通过的 user input、`client_message_id / task_id / attempt_no / started_at`，供 HTTP
abort 后 refetch 对账。GET 不续 idle TTL；`expires_at` 始终是 `min(last_activity + 30m, created_at + 2h)`。

服务端每次先复核项目与唯一主 conversation 可见，再读取 tenant/user-scoped Store。关闭、idle/hard TTL 到期、Valkey
数据丢失、跨 tenant/project/user 均返回相同的 `director.side_thread_not_found`，不从持久审计重建正文。

**Response `200`**：`DirectorSideThreadResource`。

**Errors**：`project.not_found`、`director.side_thread_not_found`、`system.dependency_unavailable`。

#### POST `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}/messages`

提交一个只读 `director_side_query`。HTTP 固定 `response_mode:'sync'`；服务端内部仍以
`Gateway.callStream → meteredLlmStream` 完整消费、输出安全检查并一次性发布 pair。旁路最多 8 个不同 logical message，
同一 logical message 最多 3 个真实 attempt；达到上限 fail loud，不裁历史、不自动新开线程。

Valkey ledger 的内部 scope 固定为 `director.side_message.create`（不是 shared `OperationType`，不进入 PG）。
`request_hash = sha256(scope + NUL + canonical_json({ project_id, side_thread_id, client_message_id, content,
response_mode }))`；字段名与值取共享 schema parse 后的 command，trace/request/CSRF/cookie/header 均不参与。任何实现不得只按
`client_message_id` 信任重放，也不得把这个临时 scope 注册成会触发 `IdempotencyRepository` 的持久 operation。

执行顺序固定为：

1. 认证、CSRF、共享 schema、项目/主 conversation 与 side owner 可见性；客户端不能提交 conversation/anchor/revision。
2. Valkey 先只读 inspect `client_message_id + sha256(canonical command)`：同 ID+hash processing 返回
   `request.idempotency_in_progress`，success 恢复同一 pair，failed-final 恢复冻结错误；同 ID 不同 hash 返回
   `director.side_thread_message_id_conflict`。既有 operation 不重复跑 L1。
3. 对全新 logical ID 执行无副作用 L1 `chat_input`，随后单条 begin Lua 重新验证 thread/owner/active turn/limit：命中时
   原子冻结 TTL 内 blocked response，不保存 side message、不启动 task、不调用 provider；安全时才 claim active turn。
   两个不同 ID 并发扫描后只能有一个 begin 成功，另一个返回 `director.side_thread_turn_in_progress`，不产生半成品。
4. 安全 begin 为本 attempt 冻结 `task_id`、Director message ID、owner token、expected revision 与安全 user input，再追加
   无正文的 `agent.task_started` v2。retryable failure 的同 logical message 重试使用新 task/message ID 与递增
   `attempt_no`，每个 attempt 独立计量审计。
5. Context Orchestrator 读取冻结的主 anchor snapshot 与当前 Valkey side revision，插入 side boundary，再按预算确定性装配
   已完成 side pair 和当前 query；不得读取 anchor 后主线消息或继承历史 tool plan。
6. quota 通过后调用 Gateway；L1 `inspiration` 输出检查通过，再持久追加无正文的
   `llm.stream_completed + agent.task_completed` 与真实 usage 关联。
7. 仅当 thread 仍 open、owner token/active task/expected side revision 均匹配时，Valkey CAS 才发布 user/director pair，
   `revision + 1` 并刷新 idle TTL。关闭、TTL、断线代次变化或 owner 丢失后迟到结果不得发布，也绝不能写主线。

HTTP client abort 只 detach waiter；受管 task 继续到 Store/audit 终态，客户端以 GET 或相同 `client_message_id` replay
对账。显式 DELETE、Valkey 不可用与 service shutdown 才是 execution cancel 信号。模型输出中的 tool-call 形状一律只是
文本：side service 不注入任何业务写 port，ToolRegistry 也不得给 `director_side_query` 发放 L2 工具。

**Headers**：`X-CSRF-Token`。不得要求或持久化 `Idempotency-Key`。

**Request**：`DirectorSideMessageCreateRequest`

```json
{
  "client_message_id": "018f0000-0000-7000-8000-000000000401",
  "content": "刚才提到的‘第一阶段目标’具体指什么？",
  "response_mode": "sync"
}
```

**Response `200`**：`DirectorSideMessageCreateResponse`

```json
{
  "data": {
    "mode": "sync",
    "side_thread_id": "018f0000-0000-7000-8000-000000000301",
    "side_thread_revision": 1,
    "user_message": {
      "id": "018f0000-0000-7000-8000-000000000401",
      "sequence": 1,
      "role": "user",
      "content": "刚才提到的‘第一阶段目标’具体指什么？",
      "client_message_id": "018f0000-0000-7000-8000-000000000401",
      "task_id": "018f...",
      "reply_to_message_id": null,
      "created_at": "2026-08-23T08:01:00.000Z"
    },
    "assistant_message": {
      "id": "018f...",
      "sequence": 2,
      "role": "director",
      "content": "这里指第一卷前段可验证的行动目标，而不是最终夺回天下。",
      "client_message_id": null,
      "task_id": "018f...",
      "reply_to_message_id": "018f0000-0000-7000-8000-000000000401",
      "created_at": "2026-08-23T08:01:01.000Z"
    },
    "task_id": "018f..."
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

**Errors**：`project.not_found`、`director.side_thread_not_found`、
`director.side_thread_turn_in_progress`、`director.side_thread_message_id_conflict`、
`director.side_thread_limit_reached`、`request.idempotency_in_progress`、`content_safety.blocked`、
`quota.daily_token_limit_reached`、`quota.project_monthly_cost_limit_reached`、
`llm.gateway_circuit_tripped`、`system.dependency_unavailable`。

**Side effects**：问答正文只写 Valkey；PostgreSQL 只追加无正文的 task/LLM audit 与
`llm_usage_events(task_kind='director_side_query')`。不得调用 conversation/project/Brief/outline/graph 写 Repository。

#### DELETE `/api/v1/projects/{project_id}/director/side-threads/{side_thread_id}`

幂等关闭旁路。服务端原子清除 transcript、operation snapshot、active input 与 open pointer；仅保留无正文 tombstone 到
hard TTL，阻止相同 client-generated ID 在关闭后被 PUT 复活。当前实例持有的 provider 立即 abort；其它实例最迟在下一次
10 秒 owner/state 续租检查时 abort。迟到结果只允许补齐真实 usage/task audit，最终 Store CAS 必须失败。

**Headers**：`X-CSRF-Token`。不使用 `Idempotency-Key`。

**Response `204`**：无 body。资源不存在、已关闭或已过期也返回 204；这只保证 DELETE 幂等，不允许随后恢复旧 ID。

**Errors**：`project.not_found`、`system.dependency_unavailable`。关闭不能因 audit 暂时不可用而保留正文；audit 收敛失败进入
结构化错误日志并由在途 task 的受管 finalizer 重试，不能把正文恢复回来换取表面审计完整。

#### POST `/api/v1/projects/{project_id}/stages/advance`

用户确认推进阶段。#129 的 M1 接口只接受 `INSPIRATION → OUTLINE`；后续阶段各自在对应 task 扩展 endpoint
schema，但合法转移始终以 §8.1 末尾的 `ALLOWED_PROJECT_TRANSITIONS` 为唯一真相源。Director 回复、tool call
或 provider 输出都不能调用本接口或直接写 `projects.status`。

**Request**：`StageAdvanceRequest`

```json
{
  "from_status": "INSPIRATION",
  "to_status": "OUTLINE",
  "user_decision_id": "018f0000-0000-7000-8000-000000000201"
}
```

**Response `200`**：`ProjectResource`。

**Errors**：`project.not_found`、`project.invalid_transition`、`project.minimum_structure_missing`、
`director.turn_in_progress`、`system.dependency_unavailable`。

**Side effects**：更新 `projects.status`；追加 `project.stage_advanced` v2 事件（`user_decision_id` 必填）。

`user_decision_id` 由前端在用户点击确认时生成并纳入 `project.stage.advance` 的 request hash；它是审计关联 ID，
不是模型生成或服务端签发的授权 token。阶段推进的授权边界是当前认证 session + CSRF + 独立写请求。进入 OUTLINE
前，当前项目必须至少存在一组已成功持久化的 user/director 消息对，否则返回
`project.minimum_structure_missing`。这是 InspirationBrief 落地前的操作性门槛，不代表模型已判断核心设定完整；
后续改为“存在用户已确认的 InspirationBrief revision”时必须在独立设计中一次性替换，不保留双判定。
同一 `Idempotency-Key` + 同一 hash replay 返回首次 Project 快照，不追加第二条 `project.stage_advanced`；不同 hash
仍返回幂等冲突。

阶段推进与 Director 主 turn 争用同一个 `tenant_id + conversation_id` lease。活跃 turn 尚未收敛时本请求返回
`director.turn_in_progress`，不得先推进；该幂等记录同样保持 `failed_retryable`，用户显式重试复用原
`user_decision_id + Idempotency-Key`。取得 lease 后在同一 tenant transaction 内锁定 project 与主 conversation，
按 `director.reply_to_message_id = user.id AND director.task_id = user.task_id` 复核成功消息对，再更新状态、追加
`project.stage_advanced` v2 并提交幂等 success。若旧 turn 因 TTL 过期已失去 lease，本请求可先推进，但旧 turn 的最终
`project.status == INSPIRATION` CAS 必须失败，因此不会在 OUTLINE 后补写迟到回复。

### 7.4 Outline / Rules

#### GET `/api/v1/projects/{project_id}/outline`

返回当前项目的完整 active 大纲树。项目创建时**不**预生成模板节点；空树是合法状态，固定返回
`{ project_id, nodes: [] }`。`nodes` 只放根节点，每个节点的 `children` 必填并递归展开；根节点与每层 children
均按 `order_index ASC, id ASC` 稳定排序。`order_index` 只是可被服务端重新编号的排序键，不是节点身份或业务序号。

**Response `200`**：`OutlineTreeResponse`。

**Errors**：`project.not_found`。

#### POST `/api/v1/projects/{project_id}/outlines`

创建一个根节点或 active 父节点下的子节点。本接口不推进项目阶段；M1 对所有 active 项目开放人工结构维护。

**Headers**：`Idempotency-Key: outline.create:<uuidv7>`、`X-CSRF-Token`。

**Request**：`OutlineCreateRequest`

```json
{
  "parent_id": null,
  "node_type": "act",
  "title": "第一幕：边境流放",
  "body": "主角被迫离京，在边境建立第一批班底。",
  "metadata": {
    "tone": "压抑后转燃"
  }
}
```

`parent_id` 省略或为 `null` 均表示根节点；非空时必须命中同 tenant、同 project、未软删父节点，否则统一返回
`outline.not_found`。`order_index` 省略时，service 锁定 project（根层）或 parent（子层）后追加到同级末尾；显式提供时
必须为当前同级未占用值，竞争或碰撞返回 `outline.order_conflict`。服务端生成稳定 UUIDv7；same-key replay 返回同一节点，
不创建第二行或第二条事件。

**Response `201`**：`OutlineNodeResource`。

**Errors**：`project.not_found`、`outline.not_found`、`outline.order_conflict`。

**Side effects**：大纲行、`outline.node_created` 与幂等成功快照在同一 PostgreSQL 事务提交。

#### PATCH `/api/v1/outlines/{outline_id}`

M1 只支持更新节点文本、标题、同级数字排序与 metadata。`parent_id` / `node_type` 在 **M1 命令面**不可修改，
不是永久数据不变量；后续跨 parent 拖拽以独立 move 命令增量加入，不能把 reparent 偷塞进本 PATCH。

**Headers**：`X-CSRF-Token`。本 PATCH 与 Rule PATCH 一样只依赖 revision 乐观锁，不使用 `Idempotency-Key`；
响应丢失后客户端 refetch，以服务端 current 判断是否已应用。

**Request**：`OutlinePatchRequest`

```json
{
  "revision": 1,
  "title": "第一卷：流放之地",
  "body": "主角在边境建立第一批班底。",
  "order_index": 10,
  "metadata": {
    "tone": "压抑后转燃"
  }
}
```

**Response `200`**：`OutlineNodeResource`。

**Errors**：`outline.not_found`、`outline.revision_conflict`、`outline.order_conflict`。

service 必须先校验 expected revision。可写字段与当前值完全相同时返回当前节点，不推进 revision、不写事件；
实际变化时单条 CAS UPDATE 推进 revision，并在同一事务追加 `outline.node_updated`。M1 的同 parent
`order_index` 变化仍属于 updated；`outline.node_moved` 专用于后续跨 parent / 批量移动契约。

#### POST `/api/v1/outlines/{outline_id}/delete`

M1 只允许显式软删除**叶子节点**，不级联删除后代，也不物理删除历史结构。这样未来可以增量增加 subtree delete / restore，
而不会改变当前请求的默认安全语义。

**Headers**：`Idempotency-Key: outline.delete:<uuidv7>`、`X-CSRF-Token`。

**Request**：`OutlineDeleteRequest`

```json
{
  "revision": 3
}
```

**Response `200`**：`OutlineDeleteResponse`，包含 `{ deleted:true, outline_id, revision }`；`revision` 是软删除后推进的版本。

**Errors**：`outline.not_found`、`outline.revision_conflict`、`outline.has_children`。存在 active 直接子节点时，
service 在持锁事务内返回普通 409 `outline.has_children`，不修改任何行；用户必须自底向上删除。same-key replay
返回首次成功快照；换新 key 访问已删除节点按 `outline.not_found` 处理。

**Side effects**：单条 CAS 把目标行 `deleted_at` 置为服务端时间并推进 revision，与 `outline.node_deleted`
及幂等成功快照同事务提交。

**后续演进兼容性**：完整拖拽可新增 `POST /outlines/{id}/move`，传目标 parent 与 before/after 节点并原子重排；
subtree delete 可在显式命令上增加非默认 mode；restore、模板批量初始化和项目/父节点级 structure revision 都是加法。
稳定节点 ID、规范化 parent/order 列、soft delete 与预留的 `outline.node_moved` 事件使这些能力不需要重写现有树。

#### GET `/api/v1/projects/{project_id}/rules`

**Query**：`cursor?: string`、`limit?: number`（默认 20，最大 100）、`chapter_number?: number`、`volume_id?: string`。`chapter_number` 仅接受完整正十进制数字串，转换后须为安全整数且在 1–100_000；十六进制、指数、小数、符号、前后空白、空串、0、负数及越界值均返回 `request.validation_failed`（400），且不得调用 RuleService。

**Response `200`**：cursor 列表包裹，`data: RuleResource[]`；固定按 `chapter_number asc, id asc` 排序，cursor 形状见 §1.4。

**Errors**：`project.not_found`、`request.validation_failed`（query 词法、范围或 UUID 非法）。

#### POST `/api/v1/projects/{project_id}/rules`

人工编辑器与未来 Director 共用同一创建入口；本接口不触发 LLM，也不推进项目阶段。

**Headers**：`Idempotency-Key: rule.create:<uuidv7>`、`X-CSRF-Token`。

**Request**：`RuleCreateRequest`

```json
{
  "chapter_number": 1,
  "volume_id": null,
  "detailed_outline": "本章写主角第一次发现边军粮仓被侵吞。",
  "writing_constraints": {
    "pov": "third_person_limited"
  },
  "hook_design": {
    "ending_hook": "粮仓账册缺了一页"
  }
}
```

`volume_id` 省略或为 `null` 时，服务端解析当前项目 active `volume_number=1` 的真实默认卷；响应和落库均返回 / 保存该 UUID，绝不保存 `null` 或哨兵字面量。显式 UUID 必须属于当前 tenant/project 且未软删。

**Response `201`**：`RuleResource`。

**Errors**：`project.not_found`、`volume.not_found`、`outline.not_found`、`rule.chapter_conflict`。

提交的作者意图引用了不存在、已软删或不属于当前租户和项目的大纲节点时，返回 404 `outline.not_found`。

**Side effects**：在同一 PG 事务内写 `rules`、追加 `rules.created`，并冻结幂等成功快照。按 §10.3 的独立计划，原位置提示在作品、卷、`chapter_number` 内只留一条未删除 Rule。只筛章号可以跨卷返回多条。卷内竞争统一返回 `rule.chapter_conflict`（普通 409，无 `current`，`params.volume_id` 为解析后的卷，旧回执可缺）。

#### PATCH `/api/v1/rules/{rule_id}`

**Headers**：`X-CSRF-Token`。

**Request**：`RulePatchRequest`

```json
{
  "revision": 1,
  "detailed_outline": "本章写主角第一次发现边军粮仓被侵吞。",
  "writing_constraints": {
    "pov": "third_person_limited",
    "avoid": ["过早暴露幕后主使"]
  },
  "hook_design": {
    "ending_hook": "粮仓账册缺了一页"
  }
}
```

**Response `200`**：`RuleResource`。

**Errors**：`rule.not_found`、`rule.revision_conflict`、`outline.not_found`。

从章节编辑器保存创作意图时必须附 `chapter_id`。它只断言本次操作的原章，不修改关联。服务端在同一事务先锁作品目录，与确认关联互斥，按 §10.3 的本章安排判据核对归属，再比安排版本和更新。章节不可见、归属不符或已变更均返回 `404 rule.not_found`，不泄露其他章的安排。直接在安排页编辑仍可省略该字段。

`chapter_number` / `volume_id` 不可由 PATCH 改动。service 先校验 `rule_id + expected revision`，revision 过期返回 409
`rule.revision_conflict`，`params={ rule_id, expected_revision, actual_revision }` 且 `current` 为完整 `RuleResource`。
提供 `hook_design` 时，即使与当前值相同，也要校验作者意图引用的大纲节点仍属于同租户、同项目且未软删，否则返回
404 `outline.not_found`。省略该字段时不重新校验已有引用。校验通过后，如果提供的可变字段均未变化（包括只传
`revision` 的空业务 patch），返回当前资源，不推进 revision、不写 `rules.updated`。

**Side effects**：实际有字段变化时，单条原子 UPDATE 将 revision 加 1，并在同一 tenant transaction 追加 `rules.updated`。PATCH 依 revision 乐观锁防 lost update，不使用 `Idempotency-Key` 或幂等 replay。

### 7.5 Chapters / Draft / Versions

#### GET `/api/v1/projects/{project_id}/chapters`

**Query**：`cursor?: string`、`limit?: number`（默认 50，最大 100）、`status?: ChapterStatus`、`volume_id?: string`。

**Response `200`**：列表包裹，`data: ChapterSummary[]`。

**Errors**：`project.not_found`。

#### POST `/api/v1/projects/{project_id}/chapters`

创建章节元数据。正文不进 PG；初始 `git_ref` 为 null，`status` 默认 `BACKLOG`。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`ChapterCreateRequest`

```json
{
  "chapter_number": 1,
  "title": "流放诏书",
  "volume_id": null,
  "rule_id": "018f0000-0000-7000-8000-000000000301"
}
```

`volume_id` 省略或为 `null` 时，服务端解析项目真实默认卷，响应与数据库中的 `volume_id` 必须为该卷 UUID。显式 `volume_id` 必须命中同 tenant、同 project、未软删 Volume。`rule_id` 省略或为 `null` 表示不绑定规则断言；非空时必须命中同 tenant、同 project、同 `chapter_number`、同解析后 `volume_id` 且未软删的 Rule，任一不符统一按不存在处理。

**Response `201`**：`ChapterResource`。

**Errors**：`project.not_found`、`volume.not_found`、`chapter.number_conflict`、`rule.not_found`。

**Side effects**：写 `chapters`；追加含真实 `volume_id` 与精确 `rule_id`（无断言时为 `null`）的 `chapter.created` 事件。

#### GET `/api/v1/chapters/{chapter_id}`

**Response `200`**：`ChapterResource`，包含当前 `git_ref`、草稿摘要和最近审核摘要；不默认返回完整正文，避免列表页误拉大文本。

**Query**：`include_content?: boolean`。仅接受 `true` / `false`；缺省或 `false` 只读 PG 元数据、不访问 Gitea，`true` 时从 Gitea 当前 `git_ref` 读取并返回 `content_markdown`。`true` 但 `git_ref=null`（尚无发布版本），或该 ref 下正文不存在时，返回 `gitea.version_not_found`。

**Errors**：`chapter.not_found`、`gitea.version_not_found`。

#### GET `/api/v1/chapters/{chapter_id}/draft`

**草稿原始依据（#329）**。接口、仓储与前端使用下述字段、单次采用标记和冲突顺序。
按[协调升级流程](../../cross-cutting/deployment-and-operations.md)先停写再切换。

读取完整 L2 服务端草稿，供刷新、崩溃恢复和跨设备继续编辑。普通 `ChapterResource` 仍只暴露草稿摘要，避免列表或详情
默认携带最多 500,000 个 Unicode 码点的正文；编辑器必须显式调用本端点，不能从 409 `current` 反向充当正常读取通道。

**Response `200`**：`DraftResource`，并设置 `Cache-Control: no-store`。active chapter 无论当前状态是否可编辑都允许读取，
避免工作流并发变化后让用户草稿不可见；写入/丢弃仍按各自状态门禁执行。没有 L2 草稿时返回 200，
`draft_content_temp / draft_session_id / draft_updated_at` 和两项原始依据全为 `null`，`has_unpublished_draft=false`。
有稿时 `draft_base_chapter_revision / draft_base_git_ref` 表示保存时的章节版本，区别于当前章节的 `revision / git_ref`。
有稿且两项都为空表示历史来源未知，正整数版本配空引用是已知来源。组合约束见[数据模型](../data/data-model.md)。

`draft_updated_at` 只用于展示和排障。恢复时先核对 Chapter 与 Draft 中同一章的草稿版本和有稿标志。
读取结果相互矛盾时先重读。快照一致后独立检查 L2 来源与 L1 三项基线，冲突交作者处理，禁止按时间戳覆盖。

**Errors**：`chapter.not_found`。跨 tenant、项目已软删或章节已软删统一按不存在处理。

#### PATCH `/api/v1/chapters/{chapter_id}/draft`

保存作者编辑中的 L2 草稿。这里使用独立 `draft_revision`，不推进章节主 `revision`，避免 5 秒一次的草稿写入把章节元数据版本号冲得很高。

**状态门禁**按 §10.1 扩展。服务端锁章后允许从未有正式版的 `BACKLOG`、`REVIEWING`、`REVISING`、`BLOCKED`、`USER_REVIEW`、`APPROVED` 保存独立工作稿。`DRAFTING.paused` 须核实原任务起止、当前版本和文件基线，无法排除外部写入时拒绝。其他直写状态也返回 `422 chapter.edit_not_allowed`。保存不推进工作流，不替换在审原件或当前定稿。

**Request**：`DraftPatchRequest`

```json
{
  "chapter_revision": 7,
  "base_git_ref": "9fceb02",
  "draft_content_temp": "这一章的临时正文……",
  "draft_revision": 4,
  "draft_session_id": "018f0000-0000-7000-8000-000000000401",
  "client_updated_at": "2026-05-26T00:00:00.000Z"
}
```

`chapter_revision`、`base_git_ref`（必传，可为 null）、`draft_revision` 是作者所见的当前三项版本。
缺项、非法组合或把来源响应字段当作输入均返回 `400 request.validation_failed`。服务端不代填，`client_updated_at` 只作排障。
普通与强制保存省略 `adopt_current_base`。仅在作者比较后明确选定正文时，一次 PATCH 可额外携带 `adopt_current_base: true`，
仍须匹配刚展示的三项版本。这只允许采用新依据，不允许跳过状态、权限或并发检查。若再次竞争必须重新确认，不自动重试。

**Response `200`**：`DraftPatchResponse`

```json
{
  "data": {
    "chapter_id": "018f...",
    "draft_revision": 5,
    "draft_base_chapter_revision": 7,
    "draft_base_git_ref": "9fceb02",
    "draft_updated_at": "2026-05-26T00:00:01.000Z",
    "sync_status": "saved_to_l2"
  },
  "meta": {
    "request_id": "018f...",
    "trace_id": "018f..."
  }
}
```

**错误顺序**。可见性不符为 `404 chapter.not_found`，锁内状态非法为 `422 chapter.edit_not_allowed`。
PATCH 随后依次比较以下条件，第一项失败即返回对应 409，保留全部原始事实。

| 检查 | 错误码 | 对照 |
|---|---|---|
| 草稿版本 | `chapter.draft_revision_conflict` | 保持 #205 的旧保存与发布清理同时竞争时的错误优先级 |
| 章节主版本 | `chapter.revision_conflict` | 仅审核通过，引用相同，主版本已变 |
| 当前 Git 引用 | `chapter.git_ref_conflict` | 仅引用不同，包括 null 变化 |
| 已有 L2 来源 | `chapter.draft_base_conflict` | 请求三项均匹配，草稿来源仍未知或过期，且没有本次明确采用 |

来源冲突的 `params` 为 `{chapter_id, reason: "unknown" | "changed"}`，不虚构不相等的草稿版本。
无稿可正常首存。成功时服务端从锁内章节取两项依据，仅推进草稿版本。

> L2 草稿保存**不触发内容安全扫描**（不调 `ContentSafetyService`）：草稿是编辑过程中的临时态、约 5 秒一次高频写入，实时扫描既有性能开销、又会打断作者输入。违禁内容由 L3 正文 commit 前置 hook 兜底：Writer 自动 commit 走 generate 流内扫描，用户 publish / revert 在主动 `[保存版本]` / 回退时扫描（见 `../../cross-cutting/content-safety.md` §L3 与"应用时机"）；故本草稿端点错误面**不含** `content_safety.blocked`。本端点仍校验 `draft_content_temp` 上限（500,000 个 Unicode 码点）、三项版本和已有草稿来源。

**409 current** 按 §2.2a 分型。草稿冲突快照包含原始依据，主版本与引用冲突不附草稿正文。
草稿读取、保存、丢弃和发布入口统一设置 `Cache-Control: no-store`，覆盖失败响应和幂等重放。
冲突后须重读 Chapter 和 Draft。发布和丢弃返回草稿冲突快照前（含同键重放），须与 GET 一样确认调用方仍可见章节和项目。
失去访问权限时返回 `404 chapter.not_found`，不改变已冻结的结果。可见时按原样重放，包括升级前冻结的旧幂等错误快照。
缺来源时仅用于解释历史结果，禁止补填来源或授权写入。

#### POST `/api/v1/chapters/{chapter_id}/draft/discard`

用户显式丢弃当前 L2 草稿。它是低频破坏性命令，不复用高频 PATCH save：一次点击冻结
`chapter.draft.discard:<uuidv7>`，网络未知结果必须用同一 key 重试，不生成新的丢弃意图。

**Headers**：`Idempotency-Key: chapter.draft.discard:<uuidv7>`、`X-CSRF-Token`。

**状态门禁**按 §10.1 与保存草稿一致。服务端持锁复核资格及 `draft_revision`，不允许写入时返回 `chapter.edit_not_allowed`。显式丢弃不采用新依据，先保全实际丢弃的原稿。

**Request**：`DraftDiscardRequest`

```json
{
  "draft_revision": 5
}
```

`draft_session_id` 不由客户端提交：它是服务端当前草稿的审计来源，不是授权或第二把锁；并发权威仍是单调
`draft_revision`。revision 匹配且存在草稿时，单条 UPDATE 清空 `draft_content_temp` / `draft_session_id` /
`draft_updated_at` 和两项原始依据，推进 `draft_revision`，不修改章节主 `revision / status / git_ref`。revision 匹配但本来就无草稿时，
返回成功 no-op，不推进 revision、不写事件。

**Response `200`**：`DraftDiscardResponse`。首次真实清理 `discarded=true`；匹配 revision 的无草稿 no-op 为
`discarded=false`。same-key replay 返回首次冻结结果。

**Errors**：`chapter.not_found`、`chapter.draft_revision_conflict`、`chapter.edit_not_allowed`、通用幂等错误。
stale revision 即使当前已无草稿也返回 409 + `DraftConflictCurrent`，不能把另一 publish/discard 的结果猜成本操作成功。

仅当撤销采纳、恢复原来的无工作稿状态时，另带采纳前的 `chapter_revision` 和 `base_git_ref`（可为 null）。两项成对提供，缺一为 `400 request.validation_failed`，纳入请求摘要。仍在同一章锁内，先核对草稿版本，再按保存的顺序核对章节版本、文件引用和现存工作稿的原始依据。冲突沿用 `409 chapter.revision_conflict`、`chapter.git_ref_conflict`、`chapter.draft_base_conflict`，不清稿。普通丢弃仅带草稿版本，语义不变。

**Side effects**：真实清理与 `chapter.draft_discarded`、幂等成功快照同一 PostgreSQL 事务提交；EventStore 失败时清理
一并回滚。无草稿 no-op 不写事件。丢弃不做内容安全扫描，因为内容不会进入已发布正文线。

**L1 清理**。仅在首次或同键成功重放后，重读核实返回的草稿版本、无稿及空基线，才可删除本人仍匹配的工作副本。
独立发布备份保留。409、422、5xx 或结果未知时保留本地内容并先对账。

#### POST `/api/v1/chapters/{chapter_id}/generate`

触发 Writer 生成。M1 直接返回 SSE；若前端不接受 `text/event-stream`，返回 400 `request.accept_header_required`。

**Headers**：`Accept: text/event-stream`、`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`ChapterGenerateRequest`

```json
{
  "chapter_revision": 1,
  "rule_id": "018f0000-0000-7000-8000-000000000301",
  "rule_revision": 3,
  "model_override": null
}
```

Writer M1 要求 `rule_id` 与正整数 `rule_revision` **同时必填且非 null**，使 request hash 绑定实际 prompt 使用的
Rule 快照。Rule 必须符合 §10.3 本章安排归属、仍可见且 revision
一致，否则分别返回 `rule.not_found` / `rule.revision_conflict`；`detailed_outline` 为空返回
`project.minimum_structure_missing`。不得悄悄改用别的 Rule，也不在本切片做“省略后自动解析”——否则同 key reclaim
可能在 Rule 被 PATCH 后解析到另一版本，使同一幂等请求生成不同正文。

**Response `200`**：SSE chunks，遵守 §4。完成后服务端自动 commit Writer draft 到 Gitea，并更新 `chapters.git_ref`、`status`、`draft_substate`。

**建连前 Errors**：`chapter.not_found`、`chapter.invalid_transition`、`chapter.streaming_locked`、
`chapter.revision_conflict`、`rule.not_found`、`rule.revision_conflict`、`project.minimum_structure_missing`、
`gitea.unavailable`、`quota.daily_token_limit_reached`、
`quota.project_monthly_cost_limit_reached`、`llm.gateway_circuit_tripped`、
`system.dependency_unavailable`。最后一项表示协调依赖不可用，返回 503，params 固定为
`{ "dependency": "coordination" }`；不得向前端泄露 Valkey URL、拓扑或原始错误。

**Side effects 与收敛语义**：

- 首次生成只允许 `BACKLOG/REVISING → DRAFTING(streaming)`；幂等 claim 同时持久化不可变
  `ChapterGenerateOperationContextV1 { v: 1, task_id, chapter_id }`，随后依次完成资源 / revision / Rule
  归属、最小结构与 quota 预检，再 acquire 租约并立即启动不可重入的 10s 续租循环（覆盖建连前 Context 读取）；
  随后调用 Gateway `planCall()` 并完成 Context 装配；
  `AssembledContext.metadata.source_snapshot` 固定本次 Chapter revision / Rule revision / base git ref。随后必须同时
  复核任务取消信号与 Valkey 当前 owner，再在进入 streaming 的 PG 事务内重读 Chapter 与 Rule 并比较该快照；成功后
  才提交 HTTP 200 并调用 provider。恢复已有 Git / `writer.output_prepared` 证据的短路径同样必须先通过这次执行权复核，
  不得在租约丢失后补做最终章节事务。
  建连前任一步失败均不改变章节状态，已取得的租约必须 release；不得让 route 在 200 后重新拼 prompt 或重读一版 Rule。
- `DRAFTING.paused` 可用同一个 `/generate` 端点启动**新的任务重试**并切回 `streaming`；它不是正文 chunk
  续传。M1 不持久化流式 chunk，重试只从 durable 章节 / Rule / Gitea 基线重新生成。
- 进程崩溃可能来不及把 `DRAFTING.streaming` 收敛为 `paused`。新操作只有在成功 acquire 到同章已过期 / 不存在的
  租约后，才可把该状态识别为 orphan；并且必须先确认 Gitea 当前章节文件的 `lastCommitSha` 仍等于 PG
  `git_ref`（含 null 首发语义）。一致时才在同一事务审计 `streaming → paused(reason=lease_expired)`，再以新
  `task_id` 进入 `paused → streaming`。若 Gitea 已前进，说明旧任务可能已产生外部副作用：不得改变章节或启动新
  provider，返回 `chapter.git_ref_conflict`，保留给旧同 key 精确恢复 / #37 对账。仍有活租约时一律返回
  `chapter.streaming_locked`；旧进程恢复后因 owner token 校验失败必须 abort，不能继续写入。
- 成功时先完成 terminal usage 计量并确认租约所有权，再对聚合后的完整输出执行
  `ContentSafetyService.check(output, 'commit')`；扫描通过后在独立 PG 短事务
  追加 `writer.output_prepared` 检查点。检查点只保存 `task_id / chapter_id / base_git_ref / content_hash /
  final_call_id / usage_event_ids`，不保存正文；其语义是该 task 的完整输出已经通过内容安全且 terminal usage 已落账。
  检查点与任何 observer await 完成后，必须在真正调用 Git 写端口的最后一刻同时复核取消信号与 Valkey 当前 owner，
  才允许用任务开始时捕获的 expected base git ref 提交 Gitea。Git await 返回后、进入最终 PG 事务前还必须再次执行同一
  复核；若此时执行权已丢失，Git 结果只作为同 key 恢复证据，幂等行保持 `failed_retryable`，不得推进 Chapter 或报告
  成功。Writer 新 commit body 固定携 `NM-Task-Id` 与 `NM-Content-SHA256` trailer；若正文与当前文件完全相同，
  Git 端口可复用旧 SHA，此时不得伪造同正文 commit，当前 task 的持久证据由上述检查点承担。随后在最终章节 /
  EventStore / 幂等事务内
  `DRAFTING(done) → REVIEWING`，写 `chapter.status_changed`、`llm.stream_completed`、`chapter.generated`，并追加
  携带本 Writer task 起点 Rule/author-intent 快照的 `review.auto_requested(cause=chapter.generated)`，事务提交后才发送
  `done.succeeded`。request 写失败整体回滚最终 PG 事务，不能出现 REVIEWING 却无 durable 审核意图；expected base 不符返回
  `chapter.git_ref_conflict`，绝不能用提交时刚读到的新 blob 覆盖对端。
- 作者确认的关联优先。保存进度通知完成后，在准备检查点的短事务内先核对原章和原安排两端。
  已经确认给别处时，不写本次准备检查点、不调 Git。能确认没有待核写入的暂停任务允许作者继续手改，见 §10.1。
  最终 PG 事务（含严格恢复）也须先按目录共享锁、原章写锁的顺序复核，持锁到事务结束。两端仍未关联或确认的正是这一对时
  沿用任务起点的审核依据，普通改文不替换该依据。任一端已确认给别处时，停止剩余写入，不登记版本、不送审，
  暂停为 `DRAFTING.paused`，返回 `rule.not_found`（`params` 仅含请求的 `rule_id`、`retryable=false`）和 `done.failed`。
  已明确拒绝的旧任务按 `failed_final` 重放。若 Git 已返回成功，在 `agent.task_failed` 的 `git_ref` 列记录返回的 SHA，
  保留准备检查点、用量和 Git 证据供 #37 对账，不回滚外部文件，核对前阻止相冲突的写入。最终事务结果未知时仍执行下述恢复流程。
- L3 扫描命中时不得调用 Gitea；章节收敛为 `DRAFTING.paused`，同一失败事务写
  `llm.stream_completed(completion_status=succeeded)`、脱敏 `content_safety.blocked` 与 `agent.task_failed`，SSE 返回
  `content_safety.generated_blocked + done.failed`。该结果对同 key 是 `failed_final`；用户调整结构后以新 key 发起新任务。
- 已进入 streaming 后若 provider / 编排失败、任务级取消或租约丢失，禁止 commit 未完成正文；章节收敛为
  `DRAFTING.paused`，分别写 `llm.error_occurred` 或 `agent.task_failed`。仍连接的客户端收到类型化 error（取消可无
  error）和 `done.failed/cancelled`；刷新后依据章节状态重新发起任务。
- Gitea 可能已成功而最终 PG commit 结果未知时，幂等行必须保持 `processing/failed_retryable`，不得冻结成失败终态。
  同 key reclaim 重新取得租约后：若 file ref 已从 base 前进，须用持久化 `task_id` 校验最新 commit 的 task trailer、
  正文 SHA-256 trailer / 实算 hash，以及该 task 的 terminal usage 证据；若 file ref 仍等于 base，则可用该 task 的唯一
  `writer.output_prepared` 检查点校验 chapter / base / 当前正文实算 hash，并要求检查点的 `final_call_id /
  usage_event_ids` 与 append-only usage journal 精确一致。证据全部一致才可复用对应 SHA 补做最终事务且不再调用
  provider。ref 已前进却证据缺失，或检查点多义 / 与 usage 不一致时必须 fail closed，交冲突 / #37 对账；ref 未前进
  且没有匹配检查点（包括哈希不同）只表示没有可恢复输出。先按原尝试核对，不能凭此重新外呼或按同文猜测归属。可安全重试的前提见[网关 §4](../services/llm-gateway-spec.md)，孤立任务按[服务端恢复](../agents/writer-spec.md)处理。
- M1 同一 `task_id` 的计量重试预算固定为最多 6 条已提交 usage 的物理 attempt；当前单次 Gateway 调用最多产生 2 条，
  因此严格恢复未命中后，Writer 必须在 plan / Context / streaming 状态迁移 / provider 之前按 append-only usage journal
  预留最坏 2 条容量。已有数量加 2 超过 6 时，不得再次调用 provider，返回
  `llm.gateway_circuit_tripped` / 503，params 固定含
  `{ "scope": "task", "metered_attempts_used": n, "metered_attempt_limit": 6 }`，并把同 key 冻结为
  `failed_final`；调用方 refetch 后以新 key 创建新 task。恢复已有 Git / checkpoint 证据不消耗预算且必须优先执行。
  wire / snapshot 的 64 项上限只作损坏与兼容性护栏，不是重试策略。
- 客户端断开只 detach 订阅，后台任务继续续租、计量和落盘，不切 `paused`、不提前 release。M1 本切片不提供
  用户主动 pause/resume API；Phase 1 完整暂停 / 协商 / 恢复能力仍按 `writer-spec.md §7` 后续实现。
- 幂等 key 的 scope 固定为 `chapter.generate`。同 key + 同 hash 尚在 `processing` 时返回
  `request.idempotency_in_progress`；不同 key 争用同章活租约才返回 final `chapter.streaming_locked`。同 key 的
  `failed_retryable` reclaim 若撞上旧 attempt 尚未释放的租约，必须保持 retryable，不能把该 key 改写为 final 423。
  成功 replay 不重放
  正文 chunk，而是返回只含 `progress(completed)` + `done(succeeded)` 的短 SSE，并从幂等快照恢复
  `task_id / chapter_id / git_ref / chapter_revision / event_id / usage_event_ids`；前端随后 refetch 章节。

**M1 客户端操作身份**：BACKLOG 首次生成、REVISING 完整重生成与已知 `DRAFTING.paused` 后的用户再次生成，都是明确的新
logical operation，分别创建新的 `chapter.generate:<uuidv7>` 与 task；paused 不表示续传旧 chunk。只有 HTTP 断开、processing
或提交结果未知时才保留原 key 做 same-key reclaim/replay，未确认原操作终态前不得另造 key。客户端收到明确
`done.failed / done.cancelled` 后，下一次用户点击才是新 operation；success replay 只消费 terminal 短流并 refetch
`GET /chapters/{id}?include_content=true`。失败 attempt 的 partial chunks 不是 durable 正文，禁止写入作者 L1/L2 或章节 cache。

#### POST `/api/v1/chapters/{chapter_id}/review`

唤醒或重放**服务端已持久化**的 Reviewer textual request。正常审核由 Writer/publish/revert 进入 REVIEWING 的同一事务写
`review.auto_requested` 后由 AutoReviewCoordinator 自动触发；M1 浏览器不显示“开始审核”按钮，也不生成 review key。
M1 只跑 textual 轮，structural 留 M2。 M1b 起该轮同样须核实完整候选及证据。唤醒只触发前置检查，不直接派发。涉及作者权限和旧请求时遵循[送审与执行分离](../services/auto-review-spec.md#送审请求与执行分离)。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

`Idempotency-Key` 必须精确等于 `chapter.review:<auto_review_request_id>`，不是调用方自由生成的逻辑操作 ID。

**Request**：`ReviewCreateRequest`

```json
{
  "auto_review_request_id": "018f0000-0000-7000-8000-000000000550",
  "chapter_revision": 2,
  "git_ref": "9fceb02...",
  "round": "textual"
}
```

服务端按 request event 校验 tenant/user/project/chapter、revision/git ref/round 与完整冻结 `review_basis`；Coordinator 直接调
ReviewerService 时执行同一校验。合法 settled request 的 same-key 调用先按 idempotency snapshot replay；随机、跨域、payload
损坏或与当前 route chapter 不匹配统一 `review.auto_request_not_found`，不得退回“按当前 Rule 临时创建审核”。

**Response `200`**：`ReviewReportSummary`。

**Errors**：`chapter.not_found`、`chapter.invalid_transition`、`review.auto_request_not_found`、`review.git_ref_mismatch`、`quota.daily_token_limit_reached`、`quota.project_monthly_cost_limit_reached`、`llm.gateway_circuit_tripped`。

**Side effects 与状态所有权**：完整内部报告连同 `reviewed_chapter_revision + reviewed_git_ref + reviewed_rule_id + reviewed_rule_revision + reviewed_author_intent_ids` 写入 `review_reports`；成功最终事务追加 `llm.stream_completed`、`review.report_created(cause=auto request)`、`agent.task_completed` 与 `chapter.status_changed(REVIEWING→USER_REVIEW)`。wire `conclusion` 只是 §8.4 的确定性摘要，不参与状态选择；`pass / needs_revision / blocked` 三种 wire 值以及全部内部 conclusion 都只能进入 `USER_REVIEW`。provider 输出在内部 schema 校验或 internal→wire 映射时出现未知值必须以 `llm.schema_validation_failed` 在任务内 fail closed，不能写报告、成功事件或状态；Gateway 兜底耗尽后 HTTP 仍按公开错误 `llm.gateway_circuit_tripped` 返回。retryable 失败由 coordinator 同 key 恢复；failed-final 原子写 `review.auto_failed`，章节保持 REVIEWING。

#### POST `/api/v1/chapters/{chapter_id}/review-decisions`

创建一条独立、显式的用户审核决策，并据此把章节从 `USER_REVIEW` 迁到一个用户终态。该入口与 Reviewer `/review` 分离：Reviewer / Director / `auto_advance` 均无权调用内部状态写端口代替用户授权。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。幂等 operation type 固定为 `chapter.review.decision.create`，key scope 必须与之相同。

**Request**：`ReviewDecisionCreateRequest`

```json
{
  "chapter_revision": 3,
  "review_report_id": "018f0000-0000-7000-8000-000000000501",
  "decision": "APPROVED",
  "reason": "本轮问题已核对，确认采用当前版本。"
}
```

`chapter_revision` 是当前 `USER_REVIEW` 章节的主 revision（不是报告生成前的 `reviewed_chapter_revision`）；`review_report_id` 必须精确指向该章节最新且未软删的审核报告。客户端不重复提交 `git_ref`：Service 从报告读取不可改写的 `reviewed_git_ref` 并与当前 `chapters.git_ref` 比对，避免客户端用自报版本绕过过期报告检查。

**Response `200`**：迁移后的 `ChapterResource`，包含新 `status / revision` 与 `latest_review`。首次成功响应被冻结为幂等快照；same-key + same-hash replay 返回该快照，不重查当前终态，也不重复写状态或事件。

**前置与并发顺序**：同一 tenant transaction 内先锁定可见章节；`chapter_revision` 不等于锁内当前值时优先返回 `chapter.revision_conflict`（带 §2.2a `current`），随后校验状态必须为 `USER_REVIEW`。报告必须属于同 tenant / project / chapter、是该章按 `created_at desc, id desc` 确定的最新报告，且 `reviewed_git_ref === chapters.git_ref`。不同幂等 key 的并发决策至多一个成功；败方在行锁后看到 revision 已推进，稳定返回 revision conflict 且无业务事件残留。

**Errors**：`chapter.not_found`、`chapter.revision_conflict`、`chapter.invalid_transition`、`review.report_not_found`、`review.report_stale`。随机、跨 tenant / project / chapter 或已软删 report 统一 `review.report_not_found`(404)；可见但不是当前最新报告，或其 `reviewed_git_ref` 已不等于当前正文时返回 `review.report_stale`(409) 并由客户端 refetch，不把未知报告降级为最新报告。

**M1.C.07 D1–D3**。审核决定只针对当前正式正文。服务端允许存在未发布工作稿，原样保留正文、会话、时间、草稿版本和原始依据。
主版本推进后即使 SHA 不变，后续继续保存旧稿也要重新确认依据。前端的同章独占、正文读取与保留草稿确认见
[审核页面契约](../../frontend/m1-frontend-contract.md)，不把浏览器锁标识或草稿正文加入决定请求。

**Side effects**：同一 PostgreSQL 事务内更新章节 `status / revision`，追加 `review.user_decided` 与 `chapter.status_changed`；仅 `decision='APPROVED'` 时再追加 `chapter.approved`。`chapter.status_changed` / `chapter.approved` 的 `cause_event_id` 指向同次 `review.user_decided`，完整 payload 见 `../data/eventstore-spec.md §4.1 / §4.4`。`REVISING / BLOCKED` 不写 `chapter.approved`，任一步失败则状态、事件与幂等成功终态整体回滚。

#### POST `/api/v1/chapters/{chapter_id}/publish`

把 L2 草稿保存为正式版本。默认不改变章节 `status`；只有 `submit_for_review: true` 时，允许 `USER_REVIEW/APPROVED → REVIEWING`。

> #162 的状态过渡保留。#358 接入后，换稿、回退、重审和迁入均依[当前定稿判据](../../frontend/editor-and-author-mode.md)核对确切版本。此处的保存成功或保留 `APPROVED` 不构成对新版本的批准。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`ChapterPublishRequest`

```json
{
  "chapter_revision": 3,
  "draft_revision": 5,
  "base_git_ref": "9fceb02...",
  "commit_message": "[author] edit: 调整结尾钩子",
  "submit_for_review": false
}
```

`submit_for_review=true` 时额外必填同章绑定的 `review_rule_id + review_rule_revision`，服务端在 Gitea 前读取并冻结该精确 Rule
snapshot 到 `review.auto_requested`；false 时两字段必须省略。如果当前 Rule revision 已不同于最新 ReviewReport 的
`reviewed_rule_revision`，false 请求以 `review.intent_requires_review` 拒绝，防作者更新创作意图后绕过重审。

**Response `201`**：`ChapterVersionResource`。

**发布前与最终事务（#329）**。publish 既有冲突顺序保持章节 revision → Git 引用 → 草稿 revision，然后校验持久来源。
在 Git 写入前及最终事务都要检查。三项相符但已有来源未知或变化时返回 `409 chapter.draft_base_conflict`。
publish 不接受采用标记，冲突时回编辑器显式处理。无 L2 时沿用现有无稿拒绝。

**Errors**：`chapter.not_found`、`chapter.revision_conflict`、`chapter.draft_revision_conflict`、`chapter.git_ref_conflict`、`chapter.draft_base_conflict`、`chapter.invalid_transition`（仅 `submit_for_review=true` 且当前状态不可迁 `REVIEWING` 时）、`chapter.edit_not_allowed`（关闭重审的写入会改变在审版本）、`rule.not_found`、`rule.revision_conflict`、`review.intent_requires_review`、`content_safety.blocked`、`gitea.unavailable`。

**发布结果**。新增版本时更新 `git_ref`、推进章节 revision 并追加 `chapter.published`。已登记的同正文复用原版本。
两条路径都原子清空 L2 正文、会话、时间和两项依据并推进草稿版本。送审时在同一最终事务迁入 REVIEWING，
追加关联的 `review.auto_requested`。复用版本送审以 `chapter.review_resubmitted` 为原因，不新增 Git 提交、版本行或发布事件。
请求事件写入失败时版本最终事务与幂等成功一起回滚。

#### GET `/api/v1/chapters/{chapter_id}/versions`

**Query**：`cursor?: string`、`limit?: number`（默认 20，最大 50）。

**Response `200`**：列表包裹，`data: ChapterVersionResource[]`。

**Errors**：`chapter.not_found`、`gitea.unavailable`。

#### GET `/api/v1/chapters/{chapter_id}/versions/{sha}`

**Response `200`**：`ChapterVersionContentResource`，包含 `content_markdown`。

**Errors**：`chapter.not_found`、`gitea.version_not_found`、`gitea.unavailable`。

#### GET `/api/v1/chapters/{chapter_id}/diff?base={sha}&head={sha}`

**Response `200`**：`ChapterDiffResource`。

**Errors**：`chapter.not_found`、`gitea.version_not_found`、`gitea.unavailable`。

#### POST `/api/v1/chapters/{chapter_id}/revert`

回退不是 git reset，而是创建一个新 commit，把目标版本内容重新提交为当前版本。这样历史不丢，像追加一个“恢复到旧快照”的事件。

**Headers**：`Idempotency-Key`、`X-CSRF-Token`。

**Request**：`ChapterRevertRequest`

```json
{
  "chapter_revision": 4,
  "target_sha": "2b8a1e0...",
  "commit_message": "[author] revert: 恢复到初稿版本",
  "submit_for_review": true,
  "review_rule_id": "018f0000-0000-7000-8000-000000000301",
  "review_rule_revision": 4
}
```

**Response `201`**：`ChapterVersionResource`。

**Errors**：`chapter.not_found`、`chapter.revision_conflict`、`chapter.invalid_transition`（仅 `submit_for_review=true` 且当前状态不可迁 `REVIEWING` 时）、`chapter.edit_not_allowed`（关闭重审的写入会改变在审版本）、`rule.not_found`、`rule.revision_conflict`、`review.intent_requires_review`、`content_safety.revert_blocked`（目标历史版本含黑名单命中，L3 拦截、commit 前拒，#99）、`gitea.version_not_found`、`gitea.unavailable`。冲突族只暴露 `chapter.revision_conflict`（不外露 `draft_revision_conflict` / `git_ref_conflict`——revert 仅主行单锁、不碰草稿）。

**回退结果**。正文变化时新建前向提交，更新 `git_ref`、推进章节 revision 并追加 `chapter.reverted`。
已登记同正文可复用，零新增提交、版本行及回退事件。true 时以新版本事件或同版重审事实为原因进入审核，false 仍须符合 Rule 策略。
回退不修改任何 L2 字段，包括原始依据。按实际主版本和 Git 引用判断后续冲突。

**M1 UI**。版本读对任意可读章节开放。回退仅限 USER_REVIEW / APPROVED 且持有同章写入资格，默认重审。
一次点击冻结 `chapter.revert:<uuidv7>` 与完整请求。结果未知仅同键重放。成功后刷新章节、版本列表、草稿与审核状态，
按实际 SHA 选择正文与差异，不主动失效不可变内容。
`content_safety.revert_blocked` 与任何失败都不得改变当前版本或草稿。

---

## 8. M1 共享 DTO

DTO 是前后端共享的结构体，最终以 `packages/shared/src/api/*.ts` 的 zod schema 为运行时真相源。本节先固定字段语义，代码实现时不得擅自改名或偷换枚举。

### 8.1 通用类型

```typescript
type UUIDv7 = string;
type ISODate = string;

type ProjectStatus =
  | 'INSPIRATION'
  | 'OUTLINE'
  | 'RULES'
  | 'KNOWLEDGE_GRAPH'
  | 'WRITING'
  | 'COMPLETED'
  | 'ONBOARDING'
  | 'IMPORT_ANALYSIS';
type ChapterStatus = 'BACKLOG' | 'DRAFTING' | 'REVIEWING' | 'USER_REVIEW' | 'APPROVED' | 'REVISING' | 'BLOCKED';
type DraftSubstate = null | 'streaming' | 'paused' | 'done';
type GuidanceLevel = 'guided' | 'balanced' | 'autonomous';
type TemplateId = 'xuanhuan' | 'xianxia' | 'urban' | 'historical_transmigration' | 'modern_romance';
type CurrencyCode = 'CNY';

// TenantContext 是服务端内部上下文（Auth boundary 推导），非 wire DTO、不在 packages/shared；
// 前端不构造也不接收。真相源见 repository-and-transaction-contract.md §3.2 + packages/core/src/context.ts。
// 此处仅保留指针，字段定义不在 API 契约重复，避免双真相源漂移。

/**
 * 项目状态机合法转移（机器可读真相源）。
 * 架构层 PlantUML 见 ../../architecture.md §5.1；本表是 `transitionTo()` 校验器与 `project.invalid_transition` 错误码的唯一数据源。
 */
const ALLOWED_PROJECT_TRANSITIONS: Readonly<Record<ProjectStatus, ReadonlyArray<ProjectStatus>>> = {
  INSPIRATION: ['OUTLINE'],
  ONBOARDING: ['IMPORT_ANALYSIS'],
  IMPORT_ANALYSIS: ['INSPIRATION', 'OUTLINE', 'RULES', 'KNOWLEDGE_GRAPH', 'WRITING'],
  OUTLINE: ['RULES'],
  RULES: ['KNOWLEDGE_GRAPH'],
  KNOWLEDGE_GRAPH: ['WRITING'],
  WRITING: ['COMPLETED'],
  COMPLETED: [], // 终态
};

/** 项目初始状态：常规新项目 INSPIRATION；导入项目 ONBOARDING */
const PROJECT_INITIAL_STATES: ReadonlyArray<ProjectStatus> = ['INSPIRATION', 'ONBOARDING'];

/**
 * 章节状态机合法转移（机器可读真相源）。
 * 架构层 PlantUML 见 ../../architecture.md §5.4；本表是 `transitionTo()` 校验器与 `chapter.invalid_transition` 错误码的唯一数据源。
 *
 * - USER_REVIEW / APPROVED → REVIEWING 仅在编辑器 toggle "保存后重新提交审核" 开启时允许（见 ../../frontend/editor-and-author-mode.md）。
 * - BLOCKED → BACKLOG 由上游结构修复后系统将本章重新放入 backlog（架构 §5.4 文字约定）。
 * - DRAFTING 内部 `draft_substate`（streaming / paused / done）变化不算 status 转移，不在本表。
 * - M1 `/generate` 失败 / 取消收敛到 DRAFTING.paused；同端点可启动新任务并切回 streaming，但不续传旧 chunk。
 */
const ALLOWED_CHAPTER_TRANSITIONS: Readonly<Record<ChapterStatus, ReadonlyArray<ChapterStatus>>> = {
  BACKLOG: ['DRAFTING'],
  DRAFTING: ['BACKLOG', 'REVIEWING'],
  REVIEWING: ['USER_REVIEW'],
  USER_REVIEW: ['APPROVED', 'REVISING', 'BLOCKED', 'REVIEWING'],
  APPROVED: ['REVIEWING'], // 仅 toggle 开启时；否则视为终态
  REVISING: ['DRAFTING'],
  BLOCKED: ['BACKLOG'],
};

/** 章节新建时的初始状态 */
const CHAPTER_INITIAL_STATE: ChapterStatus = 'BACKLOG';

/**
 * 本仓库其它状态机的真相源（按域分布，本节做索引）：
 * - 伏笔状态机 `ALLOWED_FORESHADOWING_TRANSITIONS`：见 ../agents/graphbuilder-spec.md §7.5
 * - 扩展运行状态机 `ALLOWED_EXTENSION_TRANSITIONS`：见 ../agents/stylist-spec.md §2.9
 * - DraftSubstate（streaming / paused / done）子状态：架构层 ../../architecture.md §5.4 PlantUML（不在 status 层校验）
 * - 事件驱动的"状态"（Agent 任务 / LLM 调用 / Provider 健康）：见对应 spec，无显式 status 字段（从事件流派生当前态）
 */
```

### 8.1a Auth DTO

```typescript
interface AuthMeResponse {
  user: {
    id: UUIDv7;
    name: string | null;
    email: string;
    image: string | null;
    timezone: string;
  };
  tenant: {
    id: UUIDv7;
    name: string;
    role: 'owner';
    plan: 'free';
  };
  features: Record<'graph_builder' | 'stylist' | 'import_analysis', boolean>;
}
```

### 8.2 Project DTO

```typescript
interface ProjectCreateRequest {
  title: string;
  template_id: TemplateId;
  guidance_level: GuidanceLevel;
  auto_advance: boolean;
  monthly_cost_limit_microunits?: number;
}

interface ProjectPatchRequest {
  title?: string;
  guidance_level?: GuidanceLevel;
  auto_advance?: boolean;
  monthly_cost_limit_microunits?: number;
  model_preferences?: Record<string, unknown>;
  style_config?: Record<string, unknown>;
}

interface ProjectResource {
  id: UUIDv7;
  title: string;
  template_id: TemplateId;
  status: ProjectStatus;
  guidance_level: GuidanceLevel;
  auto_advance: boolean;
  git_repo_ready: boolean;
  model_preferences: Record<string, unknown>;
  style_config: Record<string, unknown>;
  monthly_cost_limit_microunits: number;
  currency: CurrencyCode;
  created_at: ISODate;
  updated_at: ISODate;
}

type ProjectSummary = Pick<ProjectResource, 'id' | 'title' | 'status' | 'updated_at'>;
```

### 8.3 Director / Outline / Rule DTO

```typescript
interface DirectorMessageCreateRequest {
  client_message_id: UUIDv7;
  content: string;
  response_mode: 'sync';
}

interface DirectorMessageResource {
  id: UUIDv7;
  sequence: number;
  role: 'user' | 'director';
  content: string;
  client_message_id: UUIDv7 | null; // user 必须等于 id；director 必须为 null
  task_id: UUIDv7;                  // 配对 user/director 共享
  reply_to_message_id: UUIDv7 | null; // user=null；director 指向同 task 的 user.id
  created_at: ISODate;
}

interface DirectorMessageCreateResponse {
  mode: 'sync';
  user_message: DirectorMessageResource;
  assistant_message: DirectorMessageResource;
  task_id: UUIDv7;
}

interface DirectorSideThreadCreateRequest {
  anchor_message_id: UUIDv7;
}

interface DirectorSideUserMessageResource {
  id: UUIDv7;                       // === client_message_id
  sequence: number;                 // 旁路内从 1 单调递增
  role: 'user';
  content: string;
  client_message_id: UUIDv7;
  task_id: UUIDv7;
  reply_to_message_id: null;
  created_at: ISODate;
}

interface DirectorSideAssistantMessageResource {
  id: UUIDv7;
  sequence: number;
  role: 'director';
  content: string;
  client_message_id: null;
  task_id: UUIDv7;
  reply_to_message_id: UUIDv7;
  created_at: ISODate;
}

type DirectorSideMessageResource =
  | DirectorSideUserMessageResource
  | DirectorSideAssistantMessageResource;

interface DirectorSideActiveTurnResource {
  client_message_id: UUIDv7;
  content: string;                  // 已通过 L1；仍只存在 Valkey
  task_id: UUIDv7;
  attempt_no: number;               // 1..3
  started_at: ISODate;
}

interface DirectorSideThreadResource {
  id: UUIDv7;
  project_id: UUIDv7;
  anchor: {
    message_id: UUIDv7;
    sequence: number;
  };
  revision: number;                 // 从 0 起；每成功发布一组 pair +1
  status: 'open' | 'running';
  messages: DirectorSideMessageResource[]; // ASC，最多 16 条 / 8 pair
  active_turn: DirectorSideActiveTurnResource | null;
  created_at: ISODate;
  expires_at: ISODate;
}

interface DirectorSideMessageCreateRequest {
  client_message_id: UUIDv7;
  content: string;                  // trim 后 1..4000 字符
  response_mode: 'sync';
}

interface DirectorSideMessageCreateResponse {
  mode: 'sync';
  side_thread_id: UUIDv7;
  side_thread_revision: number;
  user_message: DirectorSideUserMessageResource;
  assistant_message: DirectorSideAssistantMessageResource;
  task_id: UUIDv7;
}

interface StageAdvanceRequest {
  from_status: 'INSPIRATION';
  to_status: 'OUTLINE';
  user_decision_id: UUIDv7;
}

// 实现必须把 DirectorMessageResource 写成按 role 判别的 zod union：
// user => client_message_id === id && reply_to_message_id === null；
// director => client_message_id === null && reply_to_message_id 为 UUIDv7。
// DirectorMessageCreateResponse 还须 refine：顶层 task_id === 两条 message.task_id，且
// assistant_message.reply_to_message_id === user_message.id；同 conversation 归属由 Repository 继续校验。
// Side DTO 使用独立 schema，不能复用持久主消息类型后忘记生命周期边界：
// ① status === 'running' 当且仅当 active_turn !== null；② messages 必须是完整 pair，sequence 连续且
//    pair task_id 相同 / assistant.reply_to=user.id；③ revision * 2 === messages.length；
// ④ active_turn.client_message_id 不得与已成功 messages 重复；⑤ expires_at > created_at。

interface OutlineTreeResponse {
  project_id: UUIDv7;
  nodes: OutlineTreeNodeResource[];
}

interface OutlineCreateRequest {
  parent_id?: UUIDv7 | null;
  node_type: string;
  title: string;
  body?: string;
  order_index?: number;
  metadata?: Record<string, unknown>;
}

interface OutlinePatchRequest {
  revision: number;
  title?: string;
  body?: string;
  order_index?: number;
  metadata?: Record<string, unknown>;
}

interface OutlineDeleteRequest {
  revision: number;
}

interface OutlineDeleteResponse {
  deleted: true;
  outline_id: UUIDv7;
  revision: number;
}

interface OutlineNodeResource {
  id: UUIDv7;
  project_id: UUIDv7;
  parent_id: UUIDv7 | null;
  order_index: number;
  node_type: string;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
  revision: number;
}

interface OutlineTreeNodeResource extends OutlineNodeResource {
  children: OutlineTreeNodeResource[];
}

// shared zod 实现必须用 z.lazy 定义递归树节点；响应树只把根节点放在 nodes，children 永远存在。
// create/PATCH 与 revision conflict 的 current 使用不含 subtree 的 OutlineNodeResource，避免一次单行写返回整棵后代树。
// parent_id / node_type 不进入 M1 PATCH 只是命令面限制；字段继续保留，供后续 move/type-change 增量命令复用。

type AuthorIntentKind =
  | 'suspense'
  | 'foreshadowing_setup'
  | 'foreshadowing_reinforce'
  | 'foreshadowing_payoff'
  | 'plot_adjustment'
  | 'character_change';

interface AuthorIntent {
  id: UUIDv7;
  kind: AuthorIntentKind;
  summary: string;
  related_outline_id?: UUIDv7;
  expected_payoff_chapter?: number;
}

interface HookDesign extends Record<string, unknown> {
  author_intents?: AuthorIntent[];
}

interface RulePatchRequest {
  revision: number;
  chapter_id?: UUIDv7; // 章节侧栏保存时断言归属
  detailed_outline?: string;
  writing_constraints?: Record<string, unknown>;
  hook_design?: HookDesign;
}

interface RuleCreateRequest {
  chapter_number: number;
  volume_id?: UUIDv7 | null; // 缺省/null = 项目真实默认卷；只在命令边界可空
  detailed_outline: string;
  writing_constraints?: Record<string, unknown>;
  hook_design?: HookDesign;
}

interface RuleResource {
  id: UUIDv7;
  project_id: UUIDv7;
  volume_id: UUIDv7;
  chapter_number: number;
  detailed_outline: string;
  writing_constraints: Record<string, unknown>;
  hook_design: HookDesign;
  revision: number;
}
```

`hook_design.author_intents` 最多 20 条，ID 不重复；summary trim 后 1..500 字符。`expected_payoff_chapter` 只允许
`suspense / foreshadowing_*`，范围 1..100000；related outline 必须属于同 project active tree。内部对象 strict，顶层其它既有
受控 hook key 兼容；完整语义以 `../services/auto-review-spec.md §3` 为准。

### 8.4 Chapter / Draft / Review / Version DTO

```typescript
interface ChapterCreateRequest {
  chapter_number: number;
  title: string;
  volume_id?: UUIDv7 | null;
  rule_id?: UUIDv7 | null;
}

interface ChapterResource {
  id: UUIDv7;
  project_id: UUIDv7;
  volume_id: UUIDv7;
  chapter_number: number;
  title: string;
  status: ChapterStatus;
  draft_substate: DraftSubstate;
  git_ref: string | null;
  revision: number;
  draft_revision: number;
  draft_updated_at: ISODate | null;
  has_unpublished_draft: boolean;
  auto_review?: AutoReviewSummary;
  latest_review?: ReviewReportSummary;
  content_markdown?: string;
  created_at: ISODate;
  updated_at: ISODate;
}

type ChapterSummary = Omit<ChapterResource, 'content_markdown' | 'latest_review' | 'auto_review'>;

type AutoReviewSummary =
  | { status: 'legacy_unresolved' }
  | { request_id: UUIDv7; source: AutoReviewSource; status: 'queued' }
  | { request_id: UUIDv7; source: AutoReviewSource; status: 'running'; task_id: UUIDv7 }
  | { request_id: UUIDv7; source: AutoReviewSource; status: 'retrying'; task_id: UUIDv7 }
  | {
      request_id: UUIDv7;
      source: AutoReviewSource;
      status: 'failed';
      task_id: UUIDv7;
      error_code: ErrorCode;
      params: ErrorParams;
    };

type AutoReviewSource = 'writer_generated' | 'author_publish' | 'chapter_revert';

interface DraftPatchRequest {
  chapter_revision: number;
  base_git_ref: string | null;
  adopt_current_base?: true;
  draft_content_temp: string;
  draft_revision: number;
  draft_session_id: UUIDv7;
  client_updated_at: ISODate;
}

interface DraftPatchResponse {
  draft_base_chapter_revision: number;
  draft_base_git_ref: string | null;
  chapter_id: UUIDv7;
  draft_revision: number;
  draft_updated_at: ISODate;
  sync_status: 'saved_to_l2';
}

interface DraftResource {
  draft_base_chapter_revision: number | null;
  draft_base_git_ref: string | null;
  chapter_id: UUIDv7;
  draft_content_temp: string | null;
  draft_revision: number;
  draft_session_id: UUIDv7 | null;
  draft_updated_at: ISODate | null;
  has_unpublished_draft: boolean;
}

type DraftDiscardRequest =
  | { draft_revision: number }
  | { draft_revision: number; chapter_revision: number; base_git_ref: string | null };

interface DraftDiscardResponse {
  chapter_id: UUIDv7;
  draft_revision: number;
  discarded: boolean;
  has_unpublished_draft: false;
}

// DraftResource 必须 refine：has_unpublished_draft === (draft_content_temp !== null)；无草稿时
// content/session/updated_at 与两项依据全部为 null。空串是有稿。有稿时会话和时间必须存在。
// DraftResource 与 DraftConflictCurrent 都核对 §7.5 的来源组合。新响应必须显式提供两项依据。

interface ChapterGenerateRequest {
  chapter_revision: number;
  rule_id?: UUIDv7 | null;
  model_override?: string | null;
}

interface ReviewCreateRequest {
  auto_review_request_id: UUIDv7;
  chapter_revision: number;
  git_ref: string;
  round: 'textual';
}

type InternalReviewConclusion = 'pass' | 'proceed_with_issues' | 'must_revise' | 'must_rollback';
type WireReviewConclusion = 'pass' | 'needs_revision' | 'blocked';
type InternalReviewSeverity = 'normal' | 'important' | 'blocking';
type WireReviewSeverity = 'minor' | 'major' | 'blocking';

const INTERNAL_TO_WIRE_REVIEW_CONCLUSION = {
  pass: 'pass',
  proceed_with_issues: 'pass',
  must_revise: 'needs_revision',
  must_rollback: 'blocked',
} as const satisfies Readonly<Record<InternalReviewConclusion, WireReviewConclusion>>;

const INTERNAL_TO_WIRE_REVIEW_SEVERITY = {
  normal: 'minor',
  important: 'major',
  blocking: 'blocking',
} as const satisfies Readonly<Record<InternalReviewSeverity, WireReviewSeverity>>;

interface ReviewReportSummary {
  id: UUIDv7;
  chapter_id: UUIDv7;
  reviewed_chapter_revision: number;
  reviewed_git_ref: string;
  reviewed_rule_id?: UUIDv7;                 // 三项仅 legacy report 可同时省略；新报告必填
  reviewed_rule_revision?: number;
  reviewed_author_intent_ids?: UUIDv7[];
  round: 'textual';
  conclusion: WireReviewConclusion;
  issues: Array<{
    dimension: 'style' | 'character_behavior' | 'consistency_textual';
    severity: WireReviewSeverity;
    summary: string;
  }>;
  created_at: ISODate;
}

interface ReviewDecisionCreateRequest {
  chapter_revision: number;
  review_report_id: UUIDv7;
  decision: 'APPROVED' | 'REVISING' | 'BLOCKED';
  reason?: string;
}

// ChapterResource 必须 refine：status === 'REVIEWING' 当且仅当 auto_review 存在；其它状态必须省略。
// AutoReviewSummary 各 status 的字段严格按判别联合出现，legacy_unresolved 不含 request/source/task，未知 status fail closed。
// ReviewReportSummary 三个 reviewed_rule_* 字段必须 all-present 或 all-absent；新报告只允许 all-present。
// reviewed_author_intent_ids 最多 20 个且不得重复；legacy all-absent 不能证明 Rule basis，后续 L3 强制重审。
// publish/revert：submit_for_review=true 当且仅当 review_rule_id/review_rule_revision 两项都存在；false 时两项必须省略。

// mapper 前必须先以 reviewer-spec §9 的内部 schema 校验完整报告。
// 两张映射表用 Record + satisfies 穷尽源码枚举；实现禁止 default / ?? fallback。
// 新鲜 provider 输出含未知值时记 llm.schema_validation_failed 且不落成功事实；
// 已持久化报告无法通过内部 schema 时视为完整性损坏，fail closed 为 system.unknown。

interface ChapterPublishRequest {
  chapter_revision: number;
  draft_revision: number;
  base_git_ref: string | null;
  commit_message: string;
  submit_for_review: boolean;
  review_rule_id?: UUIDv7;
  review_rule_revision?: number;
}

interface ChapterVersionResource {
  sha: string;
  chapter_id: UUIDv7;
  source: 'writer' | 'author' | 'revert';
  message: string;
  author_user_id: UUIDv7 | null;
  created_at: ISODate;
}

interface ChapterVersionContentResource extends ChapterVersionResource {
  content_markdown: string;
}

interface ChapterDiffResource {
  chapter_id: UUIDv7;
  base_sha: string;
  head_sha: string;
  diff_unified: string;
  stats: {
    added_lines: number;
    removed_lines: number;
  };
  diff_truncated: boolean;
}

interface ChapterRevertRequest {
  chapter_revision: number;
  target_sha: string;
  commit_message: string;
  submit_for_review: boolean;
  review_rule_id?: UUIDv7;
  review_rule_revision?: number;
}
```

---

## 9. M1 错误码矩阵

错误码是前后端共享 ABI，不能随意改名。后端日志可以有中文或英文 `message`，但 HTTP 响应只能返回 `error_code` + `params`。

> **落地归属**：`ErrorCode` 联合类型 + `ERROR_HTTP_STATUS`(code→httpStatus) 映射表由 **M1.A.03** 落在 `packages/shared/src/api/errors.ts`（纯类型 + 数据，无行为）；**M1.A.06** 的 `AppError(code, params, httpStatus, logMessage?)` 在其上实现。本表是两个并行任务的唯一改名入口。

| 错误码 | HTTP | 典型触发点 |
|---|---:|---|
| `request.validation_failed` | 400 | zod 入站校验失败 |
| `request.body_too_large` | 413 | JSON body 在解析前超过路由字节上限；params 固定含 `max_bytes` |
| `request.accept_header_required` | 400 | Writer generate 未请求 SSE |
| `request.invalid_cursor` | 400 | cursor 解析失败、版本不支持或排序模式不匹配 |
| `request.idempotency_required` | 400 | 写请求缺少必填 `Idempotency-Key` |
| `request.invalid_idempotency_key` | 400 | `Idempotency-Key` 前缀、长度或字符集不合法 |
| `request.idempotency_in_progress` | 409 | 相同持久作用域/key/hash，或 #137 同 side `client_message_id/hash` 的请求仍在执行中 |
| `request.idempotency_conflict` | 409 | 相同作用域与 key 被不同 request_hash 复用 |
| `auth.session_expired` | 401 | 未登录或 session 过期 |
| `auth.session_already_active` | 409 | dev-login 携带仍有效 session；拒绝原地覆盖账号且不改 cookie |
| `auth.csrf_invalid` | 403 | 写操作缺 CSRF 或 token 错 |
| `auth.dev_provider_disabled` | 403 | dev-only credentials provider 在当前环境不可用 |
| `project.not_found` | 404 | 项目不存在、已删除或跨租户 |
| `director.turn_in_progress` | 409 | 同一主 conversation 已有不同幂等键的 Director turn 正在执行；本条消息未落库 |
| `director.turn_superseded` | 409 | Director 最终持久化 fence 未命中：anchor 已后移或项目已离开 INSPIRATION；迟到回复未落库 |
| `director.message_id_conflict` | 409 | `client_message_id` 已被另一消息/任务占用且 envelope 不完全相同；不得覆盖或另生成 user ID |
| `director.side_thread_anchor_not_found` | 404 | anchor 未提交、不属于该项目唯一主 conversation、跨租户/项目或使用旁路 message ID；统一不泄漏存在性 |
| `director.side_thread_not_found` | 404 | 旁路不存在、已关闭/过期、Valkey 数据丢失或不属于当前 tenant/project/user |
| `director.side_thread_already_open` | 409 | 该主 conversation 已有另一条 open 旁路；不返回其 ID 或正文 |
| `director.side_thread_id_conflict` | 409 | 当前 owner 把同一 client-generated `side_thread_id` 复用于不同 project/anchor；跨 owner 统一 not-found |
| `director.side_thread_turn_in_progress` | 409 | 旁路已有另一 `client_message_id` 正在执行；新 logical message 未 claim |
| `director.side_thread_message_id_conflict` | 409 | 同一旁路 `client_message_id` 被不同 request hash 复用 |
| `director.side_thread_limit_reached` | 422 | 已达到 8 个 logical message、单 message 3 attempts 或 8 组成功 pair 的任一固定上限 |
| `project.title_conflict` | 409 | 同 tenant 下项目标题冲突 |
| `project.invalid_transition` | 409 | 项目阶段非法跳转 |
| `project.minimum_structure_missing` | 422 | 进入下一阶段前缺必要结构 |
| `template.not_found` | 404 | 模板 ID 不在 5 个默认模板内 |
| `outline.not_found` | 404 | 大纲节点不存在或跨租户 |
| `outline.revision_conflict` | 409 | 大纲节点 revision 不一致 |
| `outline.order_conflict` | 409 | 同级 order_index 冲突 |
| `outline.has_children` | 409 | M1 叶子删除命令命中仍有 active 子节点的节点；不级联删除 |
| `rule.not_found` | 404 | 规则不存在或跨租户 |
| `rule.chapter_conflict` | 409 | 同一作品卷内该位置已有安排，或本次确认的计划或原章已有明确关联 |
| `rule.revision_conflict` | 409 | 规则 revision 不一致 |
| `volume.not_found` | 404 | 显式卷不存在、已删除、跨 tenant 或不属于当前项目 |
| `chapter.not_found` | 404 | 章节不存在、已删除或跨租户 |
| `chapter.number_conflict` | 409 | 同项目章节号冲突 |
| `chapter.revision_conflict` | 409 | 章节主 revision 不一致 |
| `chapter.draft_revision_conflict` | 409 | L2 草稿 revision 不一致 |
| `chapter.draft_base_conflict` | 409 | 已有草稿来源未知或已变化，须由作者处理 |
| `chapter.git_ref_conflict` | 409 | publish 的 base_git_ref 不是当前 git_ref |
| `chapter.invalid_transition` | 409 | 章节状态机非法跳转 |
| `chapter.streaming_locked` | 423 | Writer 正在流式生成，同章拒绝重复生成 |
| `chapter.edit_not_allowed` | 422 | 当前章节状态不允许作者编辑 |
| `review.git_ref_mismatch` | 409 | 审核请求 git_ref 与当前章节不一致 |
| `review.auto_request_not_found` | 404 | 自动审核 request 不存在、跨作用域、损坏或与 route/body 不一致；合法 settlement same-key 仍 replay |
| `review.intent_requires_review` | 422 | 当前 Rule/author intent revision 未被最新报告审核，L3 操作不得关闭 submit_for_review |
| `review.report_not_found` | 404 | 决策所指报告不存在、已删除、跨 tenant / project / chapter；统一不泄漏存在性 |
| `review.report_stale` | 409 | 报告不是该章最新报告，或其 reviewed_git_ref 已不对应当前正文 |
| `content_safety.blocked` | 422 | 内容合规拦截（publish / L1 输入；引导编辑当前正文） |
| `content_safety.revert_blocked` | 422 | 内容合规拦截（revert 回退含违禁词的历史版本；引导改选其他版本，#99） |
| `quota.daily_token_limit_reached` | 429 | 用户日 token 软上限 100% 阻塞 |
| `quota.project_monthly_cost_limit_reached` | 429 | 项目月成本上限 100% 阻塞 |
| `llm.gateway_circuit_tripped` | 503 | provider 熔断、兜底失败，或 Writer task 的计量重试预算耗尽 |
| `gitea.unavailable` | 503 | Gitea 不可用 |
| `gitea.version_not_found` | 404 | 指定 commit 不存在 |
| `system.dependency_unavailable` | 503 | 内部协调依赖暂不可用；对外只给抽象 dependency 分类，真实依赖写日志 |
| `system.unknown` | 500 | 未预期异常 |

---

## 10. 实现验收

M1 API 相关任务完成时必须满足：

- 所有 API 响应都带 `request_id` 和 `trace_id`。
- 所有错误响应符合 §2，错误码只能取 §9 或对应专项 spec 已登记的稳定错误码。
- dev-login 携带有效 session 时返回普通 409 `auth.session_already_active`（不属于 `ConflictErrorCode`），不得调用 startSession、
  改写 cookie 或返回当前身份；无效/过期 cookie 仍可登录。`GET /api/auth/csrf` reuse 分支零 Set-Cookie，覆盖旧响应晚到反例。
- 所有写接口先校验 CSRF，再 parse body，再进入 service。
- 所有 JSON 写接口在 CSRF 后、parse body 前执行 §1.5.4 动态字节上限；`Content-Length` 与 chunked 都必须覆盖，超限不调用 service/DB。
- 所有跨 tenant 读取都像不存在一样返回 404，不返回 403 暴露资源存在性。
- Reviewer 审核成功只允许 `REVIEWING → USER_REVIEW`；用户决策必须经独立 `/review-decisions` 写入口，报告 conclusion / severity、Director 文本与 `auto_advance` 都不能直接推进三个终态。
- M1 正常 Reviewer 不由浏览器创建：任何 REVIEWING 必须同事务带 `review.auto_requested`，Coordinator 以 request event ID 派生
  唯一 review key；报告冻结 chapter/git + 完整 Rule/author-intent basis，Rule 后续修改不能漂移旧审核输入。
- review mapper 必须穷尽内部 conclusion / severity；未知值 fail closed，不允许 default 或降级到 `pass / minor`。
- 所有 `ConflictErrorCode` 乐观锁 / git ref 冲突返回 409 且带 `current`；其它 409 走普通错误封套。
- Project / Chapter / Outline / Rule 的真实业务变化必须追加对应 EventStore 事件；明确声明的 no-op 不制造事件。
- Outline 验收覆盖空树、根/子 create replay、根层 NULL order 唯一、PATCH no-op/stale、并发 child create vs leaf delete、
  `outline.has_children` 零级联副作用与确定性递归排序。
- L2 draft 验收覆盖完整 GET/no-store、空字符串草稿、discard success/replay/no-op/stale/status race、事件失败回滚；
  discard 与 publish 后三列规范 NULL、draft revision 推进，失败/未知结果不得诱导前端清 L1。
- 所有 LLM 调用必须按 provider transport 通过 `meteredLlmCall`（同步）或 `meteredLlmStream`（流式），usage 写入失败时业务调用失败；Director M1 虽是同步 HTTP，内部 provider stream 仍走后者。
- Writer generate SSE chunk 带 `sequence` / `request_id` / `trace_id` / `task_id`。
- `publish` / `revert` 不使用 git reset，必须通过新 commit 表达版本变化。
- 后端结构化日志覆盖 request start / completed / failed，且不包含正文全文、完整 prompt、cookie、CSRF token、provider key。
- 前端 fetch wrapper 自动生成 / 传递 `trace_id`，并保留 `request_id` / `trace_id` 供错误 toast 展示“错误编号”。

### 10.1 Director 组织起草与作者手写

[作者操作](../../frontend/director-and-author.md)和以下接口已确认。新增命令的权限、写入和错误约束见 §10.2–10.6。
用明确的委托动作区分讨论、写候选稿、采用和送审。作者的一次起草委托足以让 Director 组织内部任务，不要求逐步确认。

#### 无输入启动

- 登录后在允许新建时从空作品列表点“帮我写第一章”即授权创建新作品、空白章和发起本轮起草。已有作品从确定的项目和目标章开始。
  新书名缺省为“未命名作品”，重复时提供递增序号。创建参数沿用现有模板与引导默认值，不能把自动填入的题材当成作者确认的创作要求。项目创建重放复用冻结的书名，
  只有明确 `project.title_conflict` 时才可换名重试。新章缺省为“第一章”。有同章安排时精确匹配其卷，否则按 §7.5 用默认卷。
- 复用项目与章节创建命令，各步冻结独立操作身份和请求。发消息前核实已返回的项目和章节，不预造大纲、Rule、灵感消息或阶段事件。
  同一委托连点只执行一次。网络未知先用原键核对。部分完成则回到已建作品从未完成步骤继续，不靠名字认领其他作品或重复创建。
  “我自己写”只走必要的创建与恢复，不进入模型路径。
  自动创建只保留本次启动的操作标识、缺省参数、已确认的资源引用和进度，按登录代次与本人分区。重载后先核实权限并对账，
  不从书名反查身份。失去记录时回到可见作品，不能再自动新建一本。
- 起草只授权产出候选，不打开 `auto_advance`，不修改已确认结构、工作稿或正式版本，不触发审核决定。三种引导档位都可直接委托。

#### 主会话管理委托

沿用唯一主会话、同步 POST 与历史 GET。请求可带 `workspace`，省略时完全沿用 §7.3 灵感协议和请求哈希。提供时限普通项目
`INSPIRATION / OUTLINE`。支持先写再问，不以推进项目阶段为前提。快捷操作使用按钮表达的自然语言作为 `content`，无需作者键入。
使用已有 `client_message_id`、幂等键、同步响应和聊天文本上限。项目、权限和身份仍由服务端核实。

| workspace.kind | 意图与目标 | 可选的 assistant_message.proposal |
|---|---|---|
| `outline` | 编辑用 `node_id + revision`，新建用 `parent_id`，根为 null | `{kind: "outline", title, body}`，单个条目 |
| `chapter_plan` | 已有章按稳定身份定位，未建章按独立计划归属定位。`chapter_number + volume_id` 仅作原路径位置提示，不能在重排后用来认领目标。修改带 `rule_id + revision`。可选 `outline_id + outline_revision` | `{kind: "chapter_plan", plot?, narration?, ending?}`，至少一项 |
| `chapter` | `chapter_id + chapter_revision + base_git_ref + draft_revision`。动作 `action` 为 `auto / discuss / draft / continue / rewrite`。范围 `scope` 为 `book / chapter / selection` | 讨论可以仅回复文字。委托写作返回 `{kind: "writing", writing_id}`，指向本次任务 |

- 新建与修改都要在采纳时复核原目标、版本和归属。另一章占用原显示号时不得改到该章。未建章先用独立计划身份，作者确认关联后才绑定原章，见 §10.3。
- `draft` 输出完整一章，`continue` 只输出续文，`rewrite` 按本章或选段范围改写。快捷操作直接携带明确动作。
  自由对话使用 `auto`，由 Director 理解意图，明确的本章起草请求可在本轮内派发候选任务。`discuss` 只读。目标不明先请作者点选。不得从历史消息、引文、书稿或模型返回的标识中推导授权。
  只问问题不产生写作任务。每次委托最多一个 Writer 子任务。只读旁路不参与调度。
- 范围缺省为本书。按任务读取同项目大纲、安排、相关角色与前文、当前可用工作稿或正式稿、相关报告，以实际可读材料为准。前文和未来计划分别按[正式前情与位置规则](../services/context-orchestrator-spec.md)核对。
  当前章优先使用经核实的最新工作稿，空串仍是稿。作者本地有更新先同步或选择使用哪一版，冲突、来源未知或超限不能悄悄改用旧版。
  `chapter` 仅取本章及对应安排。`selection` 仅提供作者问题与选段，不带其余正文、安排或历史。
  仅该范围带 `selection: {start, end}`，指向已核实正文的 Unicode 码点左闭右开区间。必须非空、未越界，无法映射则保留原文并要求重选。
  正文由服务端按引用读取，聊天 `content` 只载作者问题，沿用 4,000 上限。历史仅保留版本与范围，不额外复制正文。
- 采用 `director_planning` 任务，复用 §7.3 的主会话租约、计量、配对、重放与恢复。先核实归属、可见性、去重和版本，冻结阶段、目标、实际依据和对应版本。
  声明新安排但已有同章记录用 `rule.chapter_conflict`。身份和版本错误沿用对应资源的 not_found、revision_conflict、git_ref_conflict。
  取得锚点后、派发委托前，若阶段或所依据资源发生变化，沿用 `409 director.turn_superseded`，保留已存问题，不派发旧任务。成功重放返回原结果。已派发的 Writer 结果另按下文核对。
- POST 和 GET 的 user 行可带 `workspace`，director 行可带 `proposal`，旧行省略新增字段。历史 GET 用可选 `include_workspace=true` 显式请求扩展，
  默认仍兼容严格旧客户端。只返回经校验的作者可见解释和类型匹配的候选，额外命令、无效结构或越界输出记内部 `llm.schema_validation_failed`，
  重试耗尽沿用 `503 llm.gateway_circuit_tripped`。回复、计划和正文分别做安全检查。裸模型结构不得直出。

#### Writer 候选和恢复

1. Director 归纳需求。无已有安排且作者要求代拟时，起草所需的临时方向、开篇情节、人物及写法一次形成。任务内使用这份候选安排，
   不写正式设定。Writer 仅执行该任务。主回复与唯一写作请求同一事务提交，随后释放主会话的回合锁。任务进度附着于原回复，不向对话尾部乱插消息。
2. 新增只读 `GET /api/v1/projects/{project_id}/director/writings/{writing_id}`，按登录用户、租户、项目与未删除目标章校验。不可见统一
   `404 director.writing_not_found`。使用 `Cache-Control: no-store`。响应含 `writing_id, chapter_id, action, status, basis`，
   `basis` 给出实际使用的材料及其版本。状态为 `queued / running / outcome_unknown / ready / failed / superseded`。
   `ready` 或下述仅供对照的合格结果可读 `text` 及可选的 `outline, chapter_plan`。失败给出可转译的原因，不把长正文放入消息列表。正文遵守编辑器 500,000 码点上限。
   #449 的 `basis` 沿用原 `workspace`，另列 `stage, current_version_id, has_draft, story_order_revision`，已关联的 `plan`（`rule_id, revision, link_id`）、`outlines`（`id, revision`）、`previous`（`chapter_id, version_id, git_ref, decision_id`）和 `report_id`。未取用的材料为空或空列表。顶层 `action` 为实际动作。读取失败终态仅给可转译的 `error_code`，不带模型输出。仅改稿时即使原任务已完成，当前读取也显示 `superseded / compare`。不改写原任务，不触发调度。
3. 受管任务以稳定的 `writer_task_id` 认领、续租和恢复。使用 `writer_proposal`，沿用 Writer 的上下文、网关、计量和内容检查，
   不走 §7.5 会自动写版本并触发审核的 `/generate`。外呼前登记本次尝试，物理调用逐次计量。租约过期只允许接手核对。
   无法证明外呼结果时进入 `outcome_unknown`，只读对账，不盲目重发。确认未执行或已有可核对结果后，才按原身份继续或恢复。写回前复核执行权、作品可写性与依据。
   `superseded` 不能直接应用。只有原任务已派发、归属可核实、交回时执行权有效，且唯一变化是作者改稿，才可保留经检查的完整结果供只读比较。先回结果后改稿、先改稿再回结果，两种顺序重开时均能看到原依据和候选，均不得用旧选区写回。未派发、执行权已失的迟到提交、残缺或检查未通过的输出不产生可读候选。每次读取重新验权，撤权后原文和候选一并隐藏。不得借对照恢复执行权或清理作者稿件。
4. 重连先按原消息身份与写作引用读取，不重新派发。明确终态失败后再发起的新委托用新键。“换一版”同理。主消息成功只表示已安排，
   只有可应用的 `ready` 结果才提示可以采纳。新增 `usage_mode`，取 `apply / compare / none`。只有仍匹配的 `ready` 可为 `apply`。仅因改稿失效且满足上条全部条件时为 `compare`。其余为 `none`，不回传正文。无论在哪一步失败，均能继续手写。
5. 采纳走已有编辑器，复核当前身份、章、原始依据、编辑代次、范围与选区。整章先对比，续写只插入新增部分，选段改写只替换选中原文。
   导入前校验合并后的整章码点和请求字节上限。超限可读、可另存，不截断。导入为工作稿后可撤销和继续编辑。只记录采纳过哪份建议并保全原稿。讨论、查看和拒绝不产生采纳。撤销恢复原稿，历史不证明成稿保留了哪些字。保存本章安排、送审与定稿分别由作者确认。任何重放均不能再次应用。审核后由 Director 解释结果。

#### 手改与采纳共用的数据路径

- 保留 §7.4 的完整对象替换语义。新大纲的元数据默认留空，修改时省略。节点类型、父级与顺序取自操作位置，建议不能更改。
  情节映射到 `detailed_outline`，叙述要求与结尾分别映射到 `writing_constraints.author_note` 和 `hook_design.ending` 字符串。
  新建未填项省略。修改时以该 revision 的完整快照为基础，仅替换明确编辑的文字，显式清空仅删该键，其余顶层字段省略。
- 兼容历史 `ending_hook` 单一文本，按原键修改。历史视角、语气等独立设置按原义显示，枚举用作者能读懂的词，禁止当成作者备注重建。遇到同名非文本、多个同义来源或无损往返无法证明时，保留原对象，提示哪项无法直接修改。
  其他安全字段仍可单独保存。未触及的历史数据、作者意图及其顺序原样保留，复用现有深层对象安全处理与完整大小校验。
  `author_intents` 仍由意图编辑器维护。版本冲突先保留手改再重读，禁止自动覆盖或把未选择的字段置空。

#### 允许作者从空白起稿

- 复用 §7.5 创建章节，`rule_id` 可省略。工作稿读、改、弃扩展到从未有正式版的 BACKLOG、审核中的独立稿、退回修改、搁置后手改以及核实安全的暂停态。旧 USER_REVIEW / APPROVED 保持支持。打开空白不发写请求，空串表示作者已存的空稿。未决外部写入不得放行相冲突的操作。
- 沿用 #329。保存依次核对草稿版本、章节版本、文件引用和原始依据。把工作稿换成正式版依次核对章节版本、文件引用、草稿版本和原始依据。已知版本的空引用合法，缺证不能当成首次创建。只有作者比较并确认后的那次 PATCH 可以带 `adopt_current_base: true`，丢弃和定稿不得顺便采用。
- 旧 `/generate` 开始时持同一章节锁检查无服务端工作稿。已存空稿也拒绝整章直写，返回 `409 chapter.invalid_transition`。直写先进入 streaming，后到 PATCH 仍返回 `422 chapter.edit_not_allowed`，保留本机稿。只产候选的任务不占工作稿。安全恢复见[写作服务](../agents/writer-spec.md)。
- 首次请 AI 检查也走 §10.4，提交非空白、已同步的准确原稿和作者核对的本章安排。检查不写正式版，不清工作稿。自主定稿无需先送审或填写安排。

### 10.2 通用读写与身份

下表简称 P 为 `/api/v1/projects/{project_id}`，C 为 `/api/v1/chapters/{chapter_id}`。在 §1 的登录会话、跨站请求防护、请求追踪与幂等规则下执行。调用方只传要操作的业务对象，不选择账号和租户。新增业务对象由服务端分配 UUID。沿用已有版本类型和首版空值语义。所有读取和回放重新核实可见性，正文、候选、历史和下载响应禁止缓存。资源跨作者、跨作品或归属失配统一返回对应 404。

- 新增 POST 的操作名按本节各表登记到共享幂等清单。键仍为操作名加 UUIDv7。请求摘要覆盖目标、动作、全部预期版本、选择范围、授权和可选联动的准确请求。相同操作同参回原回执，异参沿用冲突码。异键仍核对资源的业务唯一性，GET 不发起任务。原有高频 PATCH 沿用版本比对。后续只读查回不得暗中重试。
- `GET C/workbench` 并列回读章节版本、文件依据、当前正式版本、工作稿或无稿、有效作者决定或待核原因、送审原件与进度、当前可用报告、未结核对项。审核交回不代替作者决定。区分章节行版本、正文版本、目录版本、审核请求身份。§7 既有严格响应不追加未知字段。

  #508 在同一只读快照返回 `project_id`、`chapter_id`、`chapter_revision`、`git_ref`、`current_version_id`、`catalog_revision`、`story_order_revision` 和 `draft`（沿用草稿资源）。`approval` 只含本作者当前有效的决定 ID、准确版本、方式、时间与可空的报告 ID。无决定时以 `pending_reason` 区分无正式版、版本待核、尚未批准及决定失效。失效仅针对指定决定，不能回退到上一版。`review` 回读当前在审原件的版本和进度，缺证不填版本。`report` 只给当前准确正式版的可见报告，`unresolved` 列出旧审核待核和失败。新工作稿送审在对应命令接入后按其冻结原件扩展。此读取不触发写入、模型、审核或费用。

  **编辑入口核对（2026-12-22 已确认）。** `GET C/workbench?include_draft_eligibility=true` 在同一只读快照中附加布尔值 `draft_editable`。省略或传 `false` 保持原形，允许与 `include_adoptions` 一起使用。重复或非法值返回 `400 request.validation_failed`。沿用 §10.1 的工作稿判据，暂停时核实原任务安全结束，首次开写时排除旧正式版。此标志仅供核对当前章、章节版本、文件和草稿依据一致时的编辑入口。无法核实时只读，实际写入仍须在章锁内重新校验。不得以试写探测资格。
- 先核实身份、操作和选择，再按作品目录与顺序、目标章、关联决定和请求的固定次序加锁。外部写入前核一次，最终事务再核一次。不要持数据库锁等待模型或文件服务。失败保留原稿及核对证据。只有最终提交成功才生效、清理精确匹配的稿并回读结果。存储和相同内容复用见[数据模型 §8](../data/data-model.md)。

### 10.3 目录、历史与采纳

| 接口和操作名 | 调用条件 | 结果与竞争处理 |
|---|---|---|
| `GET P/catalog`、`POST P/catalog/changes` · `catalog.change` | 写入带目录版本、动作和稳定目标。插入、移动或恢复带目标卷及相邻章锚点。显示编号、顺序参与和剧情归属分别设置 | 返回目录版本、原章、显示号、卷、有效顺序与两项归类。缺失锚点或并发重排返回 `409 catalog.revision_conflict`。纯改显示号不阻止定稿 |
| `GET P/materials/{kind}/{id}/versions` 与其下 `/{version_id}` | 正文、大纲条目、本章安排各自按稳定身份分页，取回所选原文 | 预览零写入，含来源、时间、操作与可恢复性。相同内容不代表同一决定 |
| 同一材料下 `POST .../versions`、`POST .../restorations` · `material.version.create`、`material.restore` | 手动留稿引用准确已存版本，可选名称。恢复带所选历史和当前编辑依据，正文还比工作稿 | 保留恢复前原件与较新历史。只产生工作稿或待确认编辑版。竞争沿用章、草稿、大纲、安排版本错误 |
| 同一材料下 `POST .../confirmations` · `material.confirm` | 确认大纲或安排的准确版本、关联与作者选定的变更，未建章计划使用独立身份 | 保存该次原文、上游版本与待整理范围。不能以确认安排批准正文，普通暂存不触发分析 |
| `POST C/draft/adoptions` · `chapter.draft.adopt` | 候选、章节和草稿版本、文件引用、动作、源和目标范围。按 Unicode 码点左闭右开，整章替换先对比 | 原依据仍匹配才把建议引用、原稿和新工作稿一起写入。冲突沿用精确版本码，其他过期选区返回 `409 director.proposal_stale`。不能按相同句子猜位置或重复应用 |

**按所选范围采纳（#452）。** 作者在 `POST C/draft/adoptions` 提交 `writing_id`、`chapter_revision`、`draft_revision`、`base_git_ref`、`draft_session_id` 和 `base_sha256`。摘要取正在比较的整份未改写原文的 UTF-8 字节，写成小写十六进制。已存工作稿优先，包括空串。没有工作稿才读准确登记的正式版本，首次空白取空串。版本、文件与原始依据仍按保存顺序校验。摘要只核实显示内容相同，无权替代版本。页面在比较和提交前均检查编辑代次、同步状态和选区。

`source`、`target` 各为 `{start, end}`，前者从完整合格候选取非空区间，后者在原稿定位。动作 `action` 为 `replace` 或 `insert`。除空白起稿外替换的目标须非空。整章替换包括空白起稿需先对照并携带 `compared: true`。插入仅接受相同起止点。续写只追加到末尾，选段改写只能替换委托指定的原区间。越界、依据改变、用途或选择不符为 `409 director.proposal_stale`，资源不可见仍返回 404。合并后正文沿用草稿完整长度与请求字节限制。成功返回 201，含 `adoption_id`、原件留稿条目 `before_version_id` 和草稿保存回执 `draft`，回放不再采纳。正式版本、本章安排、审核和作者决定均不变。

**采纳记录和撤销（#455）。** 编辑以成稿为主，只在本次对比和写入时使用选区。后台关联作者明确采纳过的建议、原章、操作前原件和这次生成的工作稿版本。后续手改、删空、撤销和重做均不追加采纳，也不按字追踪。查看、讨论和拒绝没有采纳记录。`PATCH C/draft` 沿用原请求和响应，作者不用填来源。

`GET C/workbench?include_adoptions=true` 在 §10.2 同一快照附可空的 `last_adoption`，普通请求保持原形。最近记录只给 `adoption_id`、`before_version_id`、`chapter_revision`、采纳生成的 `draft_revision` 和建议引用（`writing_id`，#409 的外部建议用 `cli_contribution_id`，二选一）。只能按本人本章回读，不含原文或位置。按留稿条目读取原件。仍在这次采纳的版本且本地无更新，作者重登也能通过已有保存或丢弃操作恢复原稿，区分无稿和已存空稿。换稿后仅可对照，不能用旧撤销覆盖新稿。原有历史条目的 `source_ranges` 保持兼容，不从采纳推导任何片段归属。

**读取目录（#424）。** `GET P/catalog` 返回同一快照的 `catalog_revision`、`story_order_revision`、`numbering`（全书连续 `continuous` 或卷内重排 `per_volume`）和有序 `chapters`。每项含 `chapter_id`、`title`、`volume_id`、`display_number`、`effective_order`、`in_main_order`、`in_story`。显示号和有效顺序从 1 起算，两项归类独立。空作品返回空数组。仅改变编号策略不会推进剧情顺序版本。§7.5 的 `chapter_number` 继续表示不可复用的内部章号。

作者选择外部助手材料时可用 `GET P/catalog?include_volumes=true`。同一快照附按卷号排序的 `volumes`，每项只含 `volume_id, volume_number, title`，含未建章的活动卷。省略该选项保持原响应。卷名仅用于本人辨认，不扩展助手获得的材料。

**读取本章安排。** `GET C/plan` 按本人原章读取，200 返回 `{project_id, chapter_id, match, rule}`，禁止缓存。已确认关联用 `match="confirmed"`，只在章与安排两端均未关联时允许按同卷、同内部章号匹配，用 `match="position"`。匹配时 `rule` 是原有完整 `RuleResource`，保留安排自身的位置。没有可见匹配时两项均为 null，已有关系不可因安排或其卷失效而退回位置猜测。原章不可见返回 `404 chapter.not_found`。读取不创建关系。写作、发布、回退、章节侧栏共用这一判据。

**作者确认独立计划与原章的关联（#427）。** `POST P/materials/chapter_plan/{rule_id}/confirmations` 带计划的 `revision`、作者选定的 `chapter_id` 和 `chapter_revision`，使用 `material.confirm`。按作品、原章、计划核对可见性与准确版本。身份失配为相应资源 404，版本过期用既有章或安排版本冲突。已有明确归属再以不同操作重绑返回 `rule.chapter_conflict`。这次选择只确认关联，不改正文、批准状态或其他材料。

返回 201 和该次历史条目。按 `GET P/materials/chapter_plan/{rule_id}/versions` 查列表，按其下 `/{version_id}` 读原件。条目记录身份、原章、双方版本、当时目录版本、操作、来源、发生时间和可恢复性。确认原件含当时位置和完整安排，原计划后续编辑不改变旧证据。旧建章断言和单次送审或写作的显式选用不产生这项关联，也不能越过已有明确归属。

**手动留稿与操作前原件（#432）。** `kind` 为 `manuscript`（原章 ID）、`outline`（条目 ID）或 `chapter_plan`（安排 ID）。`POST .../versions` 只接受已保存的依据和可选非空 `name`。正文带 `draft_revision`、`chapter_revision`、`git_ref`，按此顺序校验。优先保留已存工作稿，包括空串及当时的原始依据。没有工作稿时须有准确登记的正式版。大纲和安排带 `revision`。无可留原件用 `request.validation_failed`，按对象区分 404 和版本冲突。回执 201，不包含原文。重放只返回原决定并重新核实可见性。

`GET .../versions` 返回时间倒序的独立留稿记录。沿用已有 `link` 记录，只有它能证明关联。新条目以 `snapshot_id` 定位准确原件，区分主动留稿 `manual` 和替换、丢弃前的 `before_replace`、`before_discard`。正文的 `revision` 为当时草稿版本，另含 `chapter_revision`。详情兼容 `original` 和旧 `source_ranges`。缺少片段证据时整篇标未知，不向作者显示逐字归属。大纲、安排沿用完整节点和安排资源，文字范围分别对应正文栏与情节栏。正文有稿与无稿分开，正式版按准确版本取文件。来源不明的旧文字保留未知。留稿不批准正文、不派发任务。

**阶段稿（#435）。** 在同一清单中，`day_start` 为开写前，`day_end` 为当日最后一次有变化的已同步稿，`checkpoint` 为连续写作期间每 15 分钟时已有的变化稿。新建材料仅一份时用收尾稿兼作开头。后续保存只替换尚未固定的当日收尾点，原件与已固定点保持身份。按作者时区分日，时间取服务端，首尾及阶段稿不依赖关页消息、浏览器时间或在线计时器。

阶段稿按各自留存时点保留最近 30 天。#438 到期后从清单移除，按该阶段点取详情返回对应资源 404。手动留稿、操作保全及仍有效的其他独立记录不受影响。读取历史不执行清理，不续期。

#375 在分页前合并连续相同的阶段稿，清单只列其中较新的一份。包括隔夜收尾与次日起点，也包括开写后改回原文且期间没有其他阶段稿的情况。逐字比较完整内容、原始依据与来源，不因普通同步只变动版本计数或编辑会话而重复。各固定留稿点的历史 ID 仍可查到其自身到期。主动留稿、操作保全与关联决定各自独立。

### 10.4 送审、定稿、取消与恢复

| 命令和操作名 | 明确输入 | 生效边界 |
|---|---|---|
| `POST C/review-requests` · `chapter.review.request` | 准确章节版本与原文件引用，选择已同步工作稿及其版本或当前正式版本，带作者核对的本章安排及版本 | 冻结原文、意图和实际依据，返回请求、受审对象与进度。同一在审原件重放原请求。空白正文拒绝。首次送审可没有正式版 |
| `POST C/finalizations` · `chapter.finalize` | 选择 `direct` 或 `reviewed`，带章节版本及明确原件。当前工作稿带草稿版本与文件依据，正式版带版本身份。审后另带请求、报告、送审稿与作者核对时的当前依据 | 当前版本与明确决定一起提交，回读本次方式、批准原件与保留的其他稿。可选 `stop_review_request_id` 和对应原版身份，精确指定要联动停止的旧审核 |
| `POST C/review-requests/{request_id}/cancel` · `chapter.review.cancel` | 只针对指定请求及原件，不能改用最近一条 | 返回已取消或原已结束状态。取消不撤回批准，不删除报告，不保证已发出的调用免费 |
| `POST C/review-recoveries` · `chapter.review.recover` | 章节版本、当前失败请求、终局失败事件、`retry_original` 或 `resume_editing`。重试另验本次额度与授权 | 202 新请求关联原失败，或 200 继续手改。旧失败不可改写。重放、冲突、冷却和待核按[审核服务 §11](../services/auto-review-spec.md) |

1. 直接定稿由作者核对准确原文，不要求有报告、安排或模型。保留已有报告，标明“本次未送审”。安排或意图变了也可选择此路。审后决定须匹配受审原文、报告及仍有效的依据，失配用 `409 review.report_stale`。不得悄悄改走直接定稿。
2. A 已批，送审 B，再保存 C。显示 B 与 C 的差异。若只有工作稿变成 C，可明确选择检查过的 B 定稿，保留 C 及其原始依据。之后 C 按 #329 复核。作者确认后另一窗口又写 D 时冲突，禁止清理或批准 D。当前无正式版也不得靠审核结果填补。
3. 两条路径均执行内容安全检查并在决定生效时读取最新跨卷前序。缺口返回 `409 chapter.predecessor_gap` 与首个可见缺口，决定和联动取消同时失败。定稿成功时对指定旧请求同事务裁决，已经结束的保留真实结局。单独取消不要求定稿成功。
4. 旧 `/review-decisions` 只处理可由旧协议证明的当前正式版，仍须重查顺序。旧 `/publish` 和 `/revert` 的关闭重审限制不转嫁到新命令。旧式发布、回退或生成会替换有效定稿却无法证明这次替换选择时，外写前返回 `409 chapter.invalid_transition`。保留旧回执及真实的未批准历史换版，见[定稿判据](../../frontend/editor-and-author-mode.md)。普通状态迁移无权批准。

### 10.5 迁入、授权、阅读与导出

| 接口与操作名 | 需要核对的依据和返回结果 |
|---|---|
| `POST P/imports` · `import.create`，`GET P/imports/{id}` | 普通可写作品接受五类原件，返回可核对的编码、分段、卷章、版本与待处理项。迁入本身不启动付费分析 |
| `POST P/imports/{id}/apply` · `import.apply` | 携预览版本、选中项、目标身份与原版本。采用原件、确认旧定稿、确认或撤销缺章摘要须分别明确选择，逐章关联准确版本。受影响的陈旧选择返回 `409 import.preview_stale`，不重复建章 |
| `POST P/reading-grants`、`POST P/reading-grants/{id}/revoke` · `reading.authorize`、`reading.revoke` | 按当时清单授权或撤回，返回材料身份、范围及授权代次。已选原章可沿用新定稿。新增材料另选。读取许可与本次费用许可分别记录 |
| `POST P/readings` · `reading.start`，`GET P/readings/{id}` | 授权代次、估算时的材料版本和范围、费用估算及本次上限。回读实际采用的文件、卷章、版本、区间、进度和遗漏。只继续仍获准且缺失或受影响的范围 |
| `POST P/evidence/{id}/decisions` · `evidence.decide` | 携争议双方准确版本、作者选择或解释或搁置。原文另行修改。阅读或裁决依据变化返回 `409 evidence.source_changed`，不得继承旧费用许可 |
| `POST P/exports` · `export.create`，`GET P/exports/{id}/download` 和 `GET P/exports/{id}/sources` | 选择章、卷或全书、工作稿或定稿或资料包、格式。返回有序清单、来源和缺口。下载和另存说明均重新验权且复用同一清单。无法复现返回 `409 export.snapshot_unavailable`，不拼接后来的版本 |

导出说明按预览所选的原章和版本冻结当时可核实的建议采纳历史。对应的原稿保留在作品中。仅列曾采纳的建议，不推定成稿保留的字句、字数或比例。未见记录和历史不全分开说明。讨论、查看、拒绝及后来发生的采纳不能写进这份说明。单章原文独立下载，说明可另存，完整资料包附同版说明。

### 10.6 新错误的边界

本节各表及 §10.1 定义的状态码增补 §9。另有 `409 review.recovery_stale`、`409 review.reconciliation_required`、`429 review.retry_limited` 和 `429 quota.monthly_token_limit_reached`。冷却返回最早可重试时间，月度额度指出输入或输出。项目月度上限沿用 `quota.project_monthly_cost_limit_reached`。无有效价格或账本不可用停止外发。材料归属、重放冲突、文件与版本、内容安全仍先用原有准确错误，未知状态不得映射为成功。新旧客户端都只显示可翻译的原因和安全查询编号。支付前提见[费用保护](../../cross-cutting/quota-billing.md)。

### 10.7 本机外部协作（#348，原接口已确认）

> 下列条目描述原本机接口和主会话。自[单书交接和委托绑定](#单书交接和委托绑定)起为已确认的增量，按[子项](../../implementation-plan.md#348-m1-增补验收)分别验收。

[CLI 行为](../services/agent-tools-spec.md)与[授权边界](../../cross-cutting/security-boundary.md)共同适用。P 沿用 §10.2，X 指仅本机开放的 `/api/cli/v1`。P 仍须网页登录和原写入防护。X 仅接受本次配对凭据。两者沿用 §1 的追踪、严格字段、大小限制、错误封套及禁止缓存规则。服务端推导作者、租户、来源和权限，客户端不得指定。网页操作均针对当前作品。

| 路由及操作名 | 必填输入和结果 |
|---|---|
| `POST P/cli-grants` · `cli.grant.create` | `pair_code`、`question`、`materials[]`、`allow[]`。每项含种类、ID 及网页核对过的版本。可选目标 `chapter_id`。返回授权 ID、标题、材料清单、有效期和 `basis_id` |
| `GET P/cli-grants`、`POST P/cli-grants/{id}/revoke` · `cli.grant.revoke` | 列本人的授权范围和状态，撤回只影响指定授权。撤回后不得重新激活原码 |
| `GET X/status`、`GET X/context` | 前者返回授权类型和期限，单书另返回获准作品、原章和清单，开启对话时同时给出 conversation_revision 和本授权待答轮次 ID。后者仅在单书授权下返回问题与逐项来源、版本、原文及 `basis_id`。不提供全库搜索或未选中的历史 |
| `POST X/contributions` · `cli.contribution.create` | `basis_id`、`kind`、`text`。操作号生成 §1 幂等键。成功只返回回执，含操作号、贡献 ID、种类、原目标、依据、`source=external_cli` 和时间 |
| `GET X/receipts/{operation_id}` | 限原授权和本次操作，按授权及操作号唯一，贡献和问答之间不可复用同号，返回原回执或明确未找到。授权失效后的核对由本人在网页完成 |
| `GET P/cli-contributions`、`GET P/cli-contributions/{id}` | 按 §1 游标列出本人作品的结果，可按原章或操作号定位。详情显示问题、原文依据引用、提交内容和是否已过时，不能因展示触发模型 |
| 网页复用 `POST C/draft/adoptions`（#409） | 只允许本人从本章已收到的 `draft` 选择候选。用 `cli_contribution_id` 代替站内 Writer 候选引用，两者互斥。服务端核对作品、原章、依据及当前授权用户的编辑权限，沿用 §10.3 采纳与冲突规则。由服务端关联该份贡献和原稿，不追踪文字归属 |

1. `materials` 可为空，最多 16 项，种类为 `outline | rule | draft | chapter`。只允许本作品明确选定的记录。目标章一并核对当时章节版本、文件引用和工作稿版本，未选中的正文不返回。没有既有正文也可指定新章。只讨论可以不指定章。总原文至多 500,000 个 Unicode 码点，超限请缩小选择，不自动截断。问题非空、至多 4,000 码点。
2. `allow` 为可提交种类的无重复子集，空集只读。`kind` 为 `discussion | draft | review_note`。整章候选和审阅意见必须有目标章，审阅须指定被检查的准确原文。提交正文非空白、保留原换行和尾部空格，至多 500,000 码点。提交路由按 §1.5.4 使用 4 MiB 档，其他新增写入沿用 32 KiB。现有内容安全规则适用。
3. `--jsonl` 每行一个严格对象，`op` 取 `status | context | submit | receipt | exit`。提交附 `operation_id`（UUIDv7）和表内三字段，查回附 `operation_id`。启动输出配对码。随后每次只输出一行成功数据或脱敏错误，正文仅出现在明确请求的结果中。不得将配对密钥、登录信息或正文塞入进程参数、诊断或测试报告。退出码 0 表示正常结束，2 表示启动参数错误，1 表示不可恢复的运行错误。逐条业务拒绝有独立错误结果。
4. 先验当前授权再查幂等。摘要覆盖服务端解析的授权 ID、依据、种类及未改写的原文。原操作同参重放仅回原回执，异参沿用 `409 request.idempotency_conflict`，不同授权不得重放他次回执。新提交在最终事务内复核授权、目标和所有依据。同一授权的每个操作号至多落一份贡献。撤权先提交则迟到结果不落库，贡献先提交则保留作者网页记录。换稿不能使已存贡献覆盖新稿。网页明确采纳候选走 #381 的版本、保全和建议身份检查。外部意见永远不走 `review.user_decided`。
5. 缺失、过期或撤回的凭据统一 `401 cli.grant_invalid`，操作超范围 `403 cli.scope_denied`，跨归属或未知资源 `404 cli.resource_not_found`，依据变化 `409 cli.basis_changed`，重复绑定配对码 `409 cli.pair_used`。字段、体积、内容安全及幂等失败沿用现有错误。任何拒绝均不得派发模型或改稿。

#### 作品检索与 Director 共享会话（M1 已确认）

以下操作扩展上文命令集。JSONL 的 `op` 另允许 `project.list`、`project.search`、`project.show`、`director.history`、`director.chat`、`director.reply`。敏感输入只走标准输入，网页使用登录和 CSRF。所有列表沿用 §1 游标，游标绑定授权和查询。写入按 §10.2 幂等，CLI 写操作必带 UUIDv7 操作号，重放先验授权。

| 接口及操作 | 输入、结果和边界 |
|---|---|
| 旧网页 `/api/v1/cli-catalog-grants`（迁移） | 停止新增，旧键重放不重新赋权。保留本人查看旧记录和撤回，旧书目证明不得读取新列表或作品。旧服务不得静默回退成全库可见 |
| `GET X/projects`、`GET X/projects/{project_id}` | 单书通道只核验本书的 project_id、title、updated_at。未知或越界 ID 统一 404 cli.resource_not_found，不泄露全库总数。新 MCP 清单聚合见下文 |
| 扩展 `POST P/cli-grants` | 可选 director_chat 布尔值，默认 false。可选 history_message_ids 为经本人预览的完整问答 ID 数组，默认空。可单独只读历史。允许对话即共享本次授权内的外部问答，不自动开放其他历史、站内新消息、稿件或提交种类 |
| `GET X/director/history` | 按主会话 sequence 分页，返回允许的成对消息（id、role、content、sequence、reply_to_message_id、来源）、当前 conversation_revision 及本授权待答问题或空。仅读取，不返回隐藏提案、提示词和旁路线程。网页原 GET P/director/messages 的扩展读取返回来源，旧协议保持字段兼容 |
| `POST X/director/turns` 或网页 `POST P/cli-grants/{id}/director/turns` | `cli.director.chat` 需要对话权、basis_id、expected_revision（非负整数，空会话为 0）、client_message_id（UUID）、content（沿用 §7.3 作者问题限制）。返回 turn_id、原问题和会话版本。网页明确选择外部助手，CLI 仅传作者实际提出的问题。授权时的问题不会自动发出 |
| `POST X/director/turns/{turn_id}/reply` | `cli.director.reply` 需要原 basis_id、expected_revision、非空 content（沿用 Director 回复限制）及 executor（codex 或 codex_subagent，客户端声明）。服务端固定来源 external_cli，回问答 ID、顺序、版本及操作回执。两种写入均支持原键核对，CLI 复用 receipt，按操作类型区分回执。普通 submit discussion 仍只留建议，不重复发主消息 |

仅在 §10.1 可用阶段讨论。授权已包含的初始问题须由作者明确发送。一个授权至多一条当前待答问题，同版本竞争返回 `409 director.turn_in_progress`。等待外部作答不占站内租约。交回时复核当前授权、材料、原轮、会话版本和主会话写权，按原有输入输出安全规则检查。站内先推进则旧轮失效，返回 `409 director.turn_superseded`，保留问题供作者重提，不拼接过期答案。材料变化返回 `409 cli.basis_changed`，失权、越界、同键异参按上文。换版后旧待答轮次不再占用提问位置。成功重放只查回原结果。网页用本人权限读已提交问答，撤权不删除历史，CLI 再次读取须有有效授权。不得以历史授权隐式恢复撤销的取材权。

#### 单书交接和委托绑定

**#541、#542 的委托契约。** 本节到「多 Agent 署名增量」覆盖 §10.7 上述本机基线的对应行为。所有新字段严格解析，ID 为 UUID，时间为服务端 UTC。网页沿用登录、CSRF（防止其他网站代发写入）、追踪、幂等键和错误封套。CLI 不能签发作品权限。租户、作者、原登录由写作机解析。登记设备、临时委托和单书授权分层，见[数据 §8.1](../data/data-model.md#委托与交接增量)。

**#348 按书共享，v2 与 v3 分工已确认。** 保留 v2 设备登录和受限传输，在同一专用通道用 `v:3` 明确区分新分次业务。下表及后文的 v2 字段、旧署名校验仅适用于旧委托和前台。禁止协商失败后把旧授权当作共享、自动降级或把新请求投到旧路径。M1 不新增公网端点。

| 阶段 | 新分次契约 |
|---|---|
| 设备与账号 | 由已登录本人在写作机确认该设备对应的工作空间及账号。自建版用设备码登记时核验的用户和租户确认设备归属，同一实例下一个登记仅对应一份账号和工作空间。登记不保存登录令牌，作品授权绑定批准当次网页登录。旧登记缺少可核验归属时须先由本人重新确认。业务帧不接受服务地址、设备、租户、用户或配置覆盖 |
| 申请 | 使用受限帧 `{v:3,op,session_id,proof,payload}`，沿用 v2 长度、格式、时限及错误封套。`pair.begin` 的 payload 严格为 `{pair_code,mode:"independent"}`。原生层新建会话及证明，返回 `{session_id,pair_code,pending_until}`，沿用 10 分钟待批期限。服务端锁定已核验的设备与配置归属。未授权只可核对本申请，无作品权限 |
| 网页 | 新网页用 `X-Maestro-Version: 3` 预览和批准。预览以同一账号、租户、设备登记匹配申请，返回 `{session_id,device_name,mode,sharing:"device",pending_until}`。明确同配置所有调用方可用。沿用原授权 POST、材料选择、单书 `expected_grant_id` 和幂等键。旧网页不能批准新码。授权列表与状态的共享 binding 用 `sharing:"device"` 代替助手字段。新网页对旧记录仍展示原绑定类型 |
| 业务 | 本地单次 JSONL 帧以公开 `session_id` 选择原委托，或在本地传 `scope:"project"` 与 `project_id` 由当前配置唯一解析。两种选择方式互斥，本地选择字段不混入业务 payload，原业务所需字段照旧。线上只在顶层传一次会话号。设备来自连接，证明在原生层附加。写作机按原会话查回唯一单书授权，复核授权周期与撤销状态、租户、用户、设备、成员关系及期限。原有业务参数不扩权。材料、问题、版本、历史和回执逐项校验所属范围。不得借另一书的操作号查回 |
| 续用与退出 | 换助手不产生申请，不改变授权、依据、原截止。首次获准后的 v3 `status` 提供原授权的 `scope`、`grant_id` 和单书的 `project_id` 以建立本地索引，不枚举其他分享。退出沿用原操作和限制，按原版本及同一委托验证。退出仅结束该份共享。前台、旧专属和新共享凭据互不通用 |
| 失败 | 未知字段或非法枚举沿用 `400 request.validation_failed`。原配置或授权不匹配沿用 `401 cli.grant_invalid`，不返回其他租户或作品详情。替换竞争沿用 `409 cli.handoff_changed`。不支持新版本时客户端明确提示升级，禁止隐式重试其他版本 |

同一租户、用户和作品的权限替换才做[交接事务](../data/repository-and-transaction-contract.md#8-service-facade)，包括设备、模式或范围变化。新周期记录签发来源，原网页登录自然过期不终止该周期，主动注销按下文撤销。 M1b 起，同书仍有收尾任务时，换发须本人明确同意，除 `expected_grant_id` 指向原行外还须传 `expected_finishing_tasks:[{task_id,generation}]`，为网页刚核实的完整非空集合。未确认、集合或授权变化均返回 `409 cli.handoff_changed`，重新核对。取消旧任务、释放对应独占和换发同事务完成。无收尾任务省略该字段。

**v3 兼容命令的作品详情选择（已确认）。** `project.show` 允许用原 `session_id` 和目标 `project_id` 核对作品，也允许用 `scope:"project"` 和唯一的 `project_id` 在当前配置中解析有效委托，再以同一编号查询详情。选择字段不进入线上命令，详情查询所需的业务编号仍须保留。缺少编号、重复字段、混用选择方式或无法确认唯一委托时停止。写作机仍按原委托核对作品归属。其他命令、旧版 v2 和 MCP 均沿用原契约。

**旧版 v2 兼容契约。** 下表只描述 v2。原 `entry_id`、`assistant` 与申请一致，逐次核对设备、入口、会话与原证明。旧模式保持原限制，不允许只凭公开编号重接。

| 入口 | 输入与成功结果 | 限制 |
|---|---|---|
| 写作机专用通道 `pair.begin` | v2 严格输入 `{session_id, entry_id, assistant, pair_code, mode}`。mode 为 `foreground` 或 `independent`。返回 `{session_id, pair_code, pending_until}` | 设备来自[连接身份](../../cross-cutting/security-boundary.md#22-两台自管机器提案)，不能在消息里指定。assistant 为执行方枚举中除子代理外的四值。申请 10 分钟有效，原申请重试不延时 |
| 网页 `POST /api/v1/cli-pair-previews` | `{pair_code}` → 200 `{session_id,device_name,assistant,pending_until}` | 已登录、校验来源、限频、不缓存，纯查询不领写入键。只显示待确认的公开信息。未知、已用、过期均不提供详情。旧版前台须单独明确选择，禁止把失效的新码当旧码 |
| 旧网页单书授权 POST | 新入口带 `session_id` 及原字段。原子核对并消费同一申请。成功仍为 201，新增信息只在新版读协议返回 | 配对码、设备、入口、模式和申请一致。停发书目码。旧入口不传 session_id，只可用未登记的本机码 |
| 单书授权 POST 的交接条件 | 新网页必传 `expected_grant_id: UUID 或 null`。无旧授权传 null。成功返回新授权，产生新依据。书目不传此字段 | 比较同租户、作者、作品跨登录的实际有效授权。旧客户端省略等同仅在当前没有授权时创建。已存在或已变化时拒绝替换，重新展示当前助手和范围 |
| 新版授权列表、授权详情和状态 | 以请求头 `X-Maestro-Version: 2` 选择，原数据增加 `binding: {session_id,device_name,assistant,mode} 或 null`。旧记录为 null | 只读本人或当前委托，未知协议拒绝。旧协议不附加字段。旧码新旧客户端均不得恢复或补签 |

**#348 设备登录体验及协议已确认。** 裸 `auth` 由本人执行。写作机网页只允许已登录作者以受保护的写操作开启或取消配对，状态查询不产生新码。客户端和[临时配对入口](../../cross-cutting/security-boundary.md#设备码登录)认证成功后自动交换原 v2 申请与答复，绑定本次目标、主机身份、申请及设备公钥，受限登记组件完成预登记。后续继续使用下列 `device.test` 和 `device.activate`。两步均成功才保存目标。禁止从助手 JSONL 发起设备登录。原 `pair.begin` 及作品委托接口不变。

**设备登录协议增量（#348）。** 复用原 v2 设备字段和服务端受管文件。新增接口限启用本机协作的非生产写作机，不传输网页登录令牌或作品数据。

- 写作机网页在原认证、CSRF、来源校验和禁止缓存下使用 `/api/v1/cli-device-pairing`。GET 查询就绪、候选私网 IPv4 与本人本次状态，不返回短码。POST 指定本机接口地址开启窗口，首次返回短码、截止、监听地址和本次编号。DELETE 指定本次编号取消。并发开启拒绝替换。原登录失效不能登记，配对结束即关闭监听。状态依次为 idle、waiting、registering、pending、connected，失败显示原因且允许重试，激活只以原设备记录为准。
- 局域网用 [Bonjour](https://github.com/onlxltd/bonjour-service) 发现 `_nm-pair._tcp`，只播临时服务名和端点。临时监听使用固定 TCP 端口 43627，端口被占用时报告依赖不可用，禁止切换端口。发现失败可手输网页显示的私网地址与端口。单一连接按行交换 UTF-8 JSON，每帧至多 64 KiB，单次握手最多 30 秒且不得超过配对截止。只处理一次申请。独立于原受限 SSH。
- 采用 [Serenity Kit OPAQUE](https://opaque-auth.com/) 现成实现。短码只在写作机内存中本地建立一次记录，客户端与写作机依次交换库产生的 loginRequest、loginResponse、finishLoginRequest。成功后使用库提供的会话密钥材料和标准 HKDF-SHA256 派生方向分离的密钥，用 [jose](https://github.com/panva/jose) 的紧凑 JWE（dir、A256GCM）分别保护一份申请与答复。禁止明文回退。认证完成前不处理申请。申请和答复严格解析，复核原始字节摘要、目标与设备归属，仍用固定主机身份执行 SSH 测试和激活。
- Linux 管理员在部署时启动本机受限登记组件。组件只监听受管 Unix 套接字，校验内核对端为已配置的服务用户，仅处理固定设备登记和未激活过期清理。原 SSH 配置和 gate 摘要必须匹配。只有网页授权的短时配对可进入登记流程。组件不可用则提示管理员，禁止普通服务直接写入受管文件或代执行任意命令。
- 服务端沿用输入错误、依赖不可用、权限及限频错误，短码失败统一提示重试，不暴露内部细节。客户端成功退出 0，输入或使用方式错误 2，依赖、认证或连接失败 1。旧版文件登录和业务帧不作协议降级路径。

**#531 首次添加电脑的连接核对（2026-12-21 已确认）。** [向导](../services/agent-tools-spec.md#352-首次添加电脑)核对在下文业务帧之前独立完成。只在受限 SSH 中接受已由本机预登记的实际公钥。现行版本由本机管理员完成预登记。网页、回环、助手命令与已进入业务的连接都不开放这两步。核对连接只能顺序交互一次，不能切换到业务。两步各为最大 32 KiB 的严格 UTF-8 单行对象，沿用 §1 响应、已有错误码和连接限时。

- `{v:2,op:"device.test",request_id,request_sha256,answer_sha256}` 按申请和答复各自的原始字节核对小写十六进制 SHA-256。只读回复 `{v:2,host_key}`。不得携带设备编号、入口、委托证明或其他字段。
- 客户端核对版本和公开主机身份后，仅在原连接发送同字段的 `device.activate`。服务端复核原申请、实际公钥和启用状态，只按预登记的公开信息幂等登记设备，返回 `{activated:true}` 后关闭。客户端收到核对通过的回执才切换本机默认设置。失联可用原申请重测，禁用后不得重新激活。全程不申请委托、不发作品权限、不读书名或材料、不调模型。
- **#531、#532 登记与清理。** 写作机沿用本机受管文件，保存防重所需的公开申请、答复及其对应关系。待核对的设备无业务权，已启用和禁用以原 `cli_devices` 为准。移除使未完成的登记也无法激活。清理成功只保留防重、识别已移除和拒绝旧登记所需的编号与摘要。保留原管理员预设的兼容性。状态和移除只走现有本机管理通道。

**v2 传输契约。** 除首次添加电脑的专用核对外，受限 SSH 的固定入口只收 UTF-8 单行帧 `{v:2,op,session_id,proof,payload}`。普通本机新版通过仅回环的 `POST X/session` 传同一帧，沿用 §2.1 的直连、来源和不缓存检查，独立校验 v2 证明，不与旧 Authorization 头混用。正式跨机入口只走受限本机通道。设备身份来自受信传输，帧不接收 device_id。proof 是原生层补入的 32 字节凭据的无填充 base64url 值，只在受保护的传输中存在，禁止记录请求体。session_id 为客户端新建 UUIDv7。表中同名参数在帧顶层只出现一次。登记时按[安全 §2.2](../../cross-cutting/security-boundary.md#22-两台自管机器提案)从 proof 核对公开码和验证摘要。旧绑定不得经新版协议恢复。

- op 限 §10.7 业务动作（不含本地 exit）、pair.begin、auth.logout 。payload 仅含原命令缺少外层字段后的参数。写入 operation_id 由首次发起方产生并保留。v2 入口由绑定派生主助手声明。单帧含外层上限 4 MiB，业务数据仍守原分档。返回沿用 §1 成功与错误封套，SSH 每请求一帧，回环响应按原操作状态码。登记成功 201，查询状态、结束成功 200。已登记待授权时 status 只回 `{state:"pending",pending_until}`。未绑定的业务调用返回 401。
- 网页 v2 单书列表附 `meta.active_grant_id: UUID 或 null`，独立于当前页，按同一快照提供，确认前须能读到对应记录。原列表翻页找不到时可用 `GET P/cli-grants/{id}` 读取本人本书原授权，越权用 404。不得将当前页没有活动记录视为全书无授权。旧端遇未识别的署名应停止并提示升级，不能删去某一轮后伪装完整历史。
- 交接先校验新申请、授权范围和版本，再按[事务 §8](../data/repository-and-transaction-contract.md#8-service-facade)比较并切换。撤旧和签新只允许一起提交。只保留已交回内容，不转移旧回执、未答问题或未选问答。新助手须按新授权重新发问。共享历史仍按原件逐对勾选。新授权失败不影响仍有效的旧授权。Codex 委派隔离子代理不经过此交接。

- 新增 `409 cli.handoff_changed`（无参数），提示“这本书的授权已变化，请重新核对”。申请不匹配或过期用 `401 cli.grant_invalid`，重复消费用 `409 cli.pair_used`，版本或字段非法用 `400 request.validation_failed`。操作号冲突、原件变化、权限不足沿用 §10.7。相同创建请求重放只返回原签发事实，必须重新查列表，不再次收旧发新。
- v2 每次操作带原委托证明，由写作机绑定至唯一授权，仍执行 X 相同的服务层校验。新增 `auth.logout` 只结束本委托，输入 `{session_id,operation_id}`，成功返回 `{ended:true}`。原证明只可核对同号结束结果，不得查询已撤回的业务回执。断线未确认显示“本机已退出，写作机是否收回尚未确认”，网页仍可收回。设备移除走独立管理通道。

#### Windows 浏览器跨机工作台

**#348 自部署通道修订稿，已确认。** 复用[现有页面、JSON 与流契约](../../frontend/m1-frontend-contract.md#windows-跨机工作台验收)。Windows 本地网关先占有回环端口，经已配对的固定 SSH 入口显式协商 `web.open`。仅接受 `{operation_id, origin_id, local_port}`，沿用操作号格式，`origin_id` 为每次网关启动独立生成的 16 字节随机值的小写十六进制编码，`local_port` 为实际绑定的 1024–65535 整数。两端按固定模板构造 `http://nm-<origin_id>.localhost:<local_port>`，不接收任意主机、URL、命令或上游端口。写作机从受信连接核验实例、登记、账号和空间，只返回 `{channel_id}`，不再下发 `site_host`。通道号仅定位当前代次，不能作登录凭据。未知字段或未协商能力拒绝，不回退普通 SSH。工作台不依赖作品申请或任何委托。

**应用流。** 设备入口只允许绑定当前通道的固定 Web 流，经专用套接字按清单处理作者页面、静态资源、登录、API 与 SSE。每请求独立流，关联原请求号、方法、已登记相对路由、允许的头和有限请求体。回送原状态、允许响应头、正文或逐段事件。保留原请求大小、取消、追踪、事件游标及错误封套。任一层断开即取消对应流，未明写操作查原号。不允许客户端注入身份、Host 转发、外部重定向、任意代理或管理用途。SSH 断开使该代次失效，恢复创建新通道，不继承旧视图或会话引用。

**作者会话适配。** 由同源 SharedWorker 复用现有请求清单，只处理白名单业务请求，不提供任意 fetch 或会话导出。按 [Fetch 凭据语义](https://developer.mozilla.org/en-US/docs/Web/API/Request/credentials) 使用 `credentials: omit`。通过原 CSRF 入口为每个新 Worker 单独建立未登录上下文，返回引用与原 CSRF 响应，按连接限制并发与空闲留存。登录和所有变更保留原 CSRF 头与校验。由写作机为该浏览器上下文保管相互隔离的上游会话及 CSRF Cookie，禁止按设备或通道共用一个 Cookie 容器。由写作机经 SSH 和可信网关返回给 Worker 的专用响应头 `X-Maestro-Web-Session` 仅携带随机、不透明、限本通道的引用，该引用等同敏感凭据，后续请求仅由 Worker 用同名头提交，页面与托盘不取值。登录前引用仅能用于登录流程，登录成功原子轮换，退出或代次终止销毁。引用失效、错来源或错绑定时以既有未登录或无权限语义失败，不重放提交。浏览器的 Cookie、外来 Authorization 和上游 Set-Cookie 均不透传。流式请求沿用带头 fetch 和原 SSE 解析，不把会话放进 URL。普通 Linux 原站与云端的 Cookie 协议不变。

浏览器单独登录，写作机对每一读写及持续交付复核登记、登录、空间、成员及资源归属。仅允许与登记相符的账号与空间。普通作者会话自然过期需浏览器重新登录，不重配设备，不影响独立授权。主动注销沿用原签发来源撤权规则。结束单书分享不注销作者或关闭工作台。建立通道本身不新增 MCP 权限，禁止将网页数据返回托盘。生产作者登录与产品路由须单独验收，不能借用开发登录或打开开发开关。

##### 自部署应用流接线与已有作者登录（#583 已确认，#584 自设密码已确认）

**隔离验收约束。** [E01–E07](../../cross-cutting/cross-machine-automation.md)复用全部正式接口、传输和错误封套。无新增测试路由、信任头、环境免检或凭据注入。v2 登记和网页独立登录分开断言，v3 按书访问通过标准客户端与实际安装程序交互。按原操作号查回与测试运行号分开，后者只供测试驱动关联。按阶段验 11、21、27 个工具，错误和拒绝同时比对状态与业务副作用。授权外材料只检查不可达，不允许以测试为由扩大可见范围。

- 固定入口仍在原 Unix 套接字先验证内核对端与 SSH 公钥。首个业务行可为 `web.open ` 加上述严格 JSON 和 LF，独占本连接，答复为上述单行 JSON。收到成功答复后才在同一 SSH 字节流用 [HTTP/2](https://nodejs.org/api/http2.html#http2performserverhandshakesocket-options) 多路复用。固定虚拟 authority 为 `workbench.localhost`，每流校验 `X-Maestro-Web-Channel` 与当前通道号。拒绝 CONNECT、推送、升级、绝对 URL、任意转发及未列入发布清单的路径。每连接至多 8 流，长流至多 4，按流背压、取消、空闲回收。失败断开，不协商旧版。原 v2/v3 帧不变。
- 写作机以受管登记的设备号及实际公钥指纹调用仅授予 system_role 的定向查询 `cli_web_owner(uuid,text)`。同时检查启用状态、不可变账号映射与当前 owner 成员关系。缺失返回空，不读取委托，不开表权限，不把账号或空间放进握手。每流及持续交付复核；实例与代次来自服务进程和当前连接。
- H01 自部署已有作者用 `POST /api/auth/login` 提交严格的 `{email,password}`，首次在同一路由另带 `setup_code`。仅在受限 Web 应用中提供。参见[自设密码](../../cross-cutting/security-boundary.md#自部署已有作者登录)。先校验匿名上下文、CSRF、限流、现有作者和登记归属，再签发会话并轮换引用。成功沿用 `{user_id}` 封套，失败复用未认证、CSRF、会话已激活及限流语义。不得注册或覆盖用户。首条真实路径覆盖生产构建的登录页、工作台、必要静态资源、CSRF、本人信息、作品列表、打开样书及退出。后续 H02、H03 按清单扩展编辑与实时业务。

##### 专用通道的交付完成证据（#348 已确认）

在现有 SSH 内部 HTTP/2 的每个请求上要求固定能力头 `x-maestro-web-delivery: trailers-v1`。写作机在执行业务前核对，缺失、重复、未知值或新旧混用一律拒绝，不降级。沿用现有 `web.open` 和通道绑定，不对浏览器、MCP、v2 或 v3 增加字段。两端配套升级，不重新配对。

对页面、资源、普通响应、错误及事件流一视同仁。只在内容交付和末次设备、登录复核全部成功后，由写作机在同一流发唯一的 HTTP/2 尾部字段 `x-maestro-web-complete: 1`，使用 [Node HTTP/2 trailers](https://nodejs.org/api/http2.html#http2streamsendtrailersheaders)。网关必须同时确认尾部字段、正常流结束和未取消。不得依赖关闭码为零、收到业务终态或等候若干毫秒推断成功。不能从浏览器转发或向其透传这两个字段。保持有界流式背压。

写作机等待 `wantTrailers` 时仍保留本次交付的登录保护、设备绑定、取消信号和流名额。最后一次写入完成时，对端的流控窗口仍可能为零。等到可以发送尾部字段时再核验，在同一流交付确认前检查取消状态。等待期间注销或设备失权、超时、对端关闭都应中断并释放本流资源。并发流不得互相借用回执。正常响应头中出现内部完成字段也应拒绝。

失败时未开始响应则返回现有通道失败，已开始则中断，不追加成功结束。对授权内已经交付的内容不作远程撤回承诺。已派发的写入不得重新生成、提交或计费，只按原号核实。覆盖末次复核立即失败和延迟失败、零窗口等待时撤权、空内容、正常分块、缺少或重复尾部、断开、同连接多流及双方版本不一致。

##### Linux 原站认证增量（#599 已确认）

依[生产首登方案](../../cross-cutting/security-boundary.md#linux-原站生产首登599-已确认)，仅自部署原站启用以下同源 POST，严格 JSON，拒绝多余字段、查询参数、跨机绑定和不符的来源。原站从服务端配置识别，不由请求声明。

| 路径 | 请求字段 | 作用 |
|---|---|---|
| `/api/auth/register` | `email, invite_code, password` | 仅新户，原子创建用户、默认空间、原站凭据与会话 |
| `/api/auth/origin-activate` | `email, activation_code, password` | 仅匹配部署者指定的存量账号、空间与未设密状态 |
| `/api/auth/origin-login` | `email, password` | 原站重登，不接受上述一次性凭据 |

成功沿用 `{ user_id }` 和新会话、CSRF Cookie。有效会话按 §1.3a 返回 409，超限按 §5 的 429 和 Retry-After 处理。邀请失败统一 `403 auth.invite_invalid`，激活或登录失败沿用 `401 auth.session_expired`，不区分账号存在、已设密、错码、错空间或已过期。无状态变更时不下发 Cookie。所有结果禁止缓存。与 Windows 的 `/api/auth/login`、原站发码接口分离。

##### 写作机原站设置码接口

**H05 #599、H06 #600 已确认。** 仅挂载于[自部署写作机原站](../../cross-cutting/security-boundary.md#写作机本机签发设置码)，绑定当前已认证账号和空间。Windows 专用流、MCP 和设备协议均不增加路由。未启用或无管理资格时不暴露目标状态。

| 请求 | 行为 |
|---|---|
| `GET /api/v1/account/author-setup` | 只读返回 `state`（`unset`、`pending`、`expired`、`configured`）、`version`、`expires_at`。未签发或已设密时后两项为 null。身份显示沿用原站 `auth/me`。无明文或摘要 |
| `POST /api/v1/account/author-setup` | 严格接收 `{expected_user_id, expected_tenant_id, expected_version}`。前两项仅与会话比对，不能选择目标。首次要求版本为 null，补发要求与当前未消费版本一致。成功返回 201，含新版本、`pending`、截止时间与仅本次返回的 `setup_code` |

沿用原站鉴权、请求大小、同源、CSRF、认证严格档限流和统一响应封套。POST 同时核对原站来源及当前管理资格。拒绝额外字段及 `Idempotency-Key`。设置码不可重放，此处显式排除通用幂等响应缓存，以版本比较防止重复写入。无原站会话返回 401，未开放或无资格统一返回 404（`auth.author_setup_unavailable`），防伪失败返回 403，限流返回 429。使用 409 `auth.author_setup_changed` 用于身份快照不符、版本冲突或已设密，提示刷新，不返回目标详情。

所有响应 `Cache-Control: no-store`。禁止将明文或摘要写入 URL、历史、浏览器存储、日志、追踪、错误快照、幂等表和审计。仅留操作者、空间、签发或补发、时间、结果与请求号。丢回包后只查状态，禁止自动重投或补读明文。首次设置仍走原 `POST /api/auth/login`。

#### Windows 浏览器批准作品授权

**#348 M1a 批准语义已确认，本地入口修订已确认。** 体验见[托盘与作品授权管理](../../frontend/director-and-author.md#windows-托盘与作品授权管理348-已确认)。下面为[本地网关方案](../../cross-cutting/security-boundary.md#windows-浏览器专用-web-入口)的协议。保留 v2 配对、v3 单书分享和原 MCP 清单。新增能力须显式协商，仅有旧入口时提示升级，不能把原普通网页或设备端凭据当作作者登录。

| 调用方与动作 | 输入、结果与约束 |
|---|---|
| 本人点击申请 | 受管层仅对新意图执行一次 v3 `pair.begin`，持久保存可恢复的原申请引用及受保护的证明。重复点击、超时和重开先查原号，待批上限仍为 10 分钟。公开分享码留在原协议内，不传给浏览器 |
| 设备端 `approval.open` | 沿用受限帧与原申请证明。payload 为 `{operation_id,channel_id}`，绑定已核验的工作台通道，未开时先建立，无须打开首页。返回 `{view_id,expires_at}`。网关从当前通道取回本地来源，入口绑定原申请、设备、配置、账号、空间、端口和代次。同号同参查回，显式重开换代使旧视图失效。仅允许固定目标的 SSH 专用应用流，写作机从可信连接取得绑定，不能用浏览器自报字段替代 |
| 浏览器访问 | 受管层拼装当前本地来源与 `/approval/<view_id>`。随机视图编号仅供定位，不能凭链接登录、读取申请或作决定。GET 只展示，不消费。须验证连接绑定与当前视图一致。未登录时在该站点登录后回原路径，禁用任意 return URL。会话失效须重新登录、预览和本人确认，不重放 POST，不重新配对。仅复用同源 Worker 当前有效的作者会话 |
| 本人核对和决定 | 同源页面按 v3 核验归属，仅向匹配的作者提供可授权选项。核对设备与申请尾号、账号及工作空间、作品、任务、材料版本、允许动作、设备共享范围、时长与预计截止。向当前视图的 `POST …/decision` 提交批准或拒绝，带 CSRF、版本与幂等键。批准复用原单书签发字段、交接比较和事务，由服务端补入绑定申请，拒绝不接受授权字段。错误身份、设备或申请均拒绝且不透露其他对象。实际截止以写作机签发结果为准 |
| 设备端 `approval.result` 与 `approval.cancel` | 查询传 `{}`，取消传 `{operation_id}`，均须原设备和原证明。仅返回本笔 `{state,pending_until}`，状态限 `pending / approved / rejected / cancelled / expired`。取消只终止未决申请，不撤权。禁止列举、返回浏览器会话或披露未授权作品。托盘等待时有界退避查询，断线显示未核实。重连、重启先查结果，未决才允许本人重开。批准后另用原 v3 `status` 查当前授权，失效或已换发不得显示可用 |

原申请由待批进入唯一终态。以服务端锁后时间裁决，到达截止不得接受新决定。批准成功但回包丢失，超过待批期限仍按原结果查回。并发决定、取消、原手工网页与重复点击不得重复签发，冲突返回原终态或按原交接冲突处理。关页、退出管理窗口、放弃登录或断线本身不代表拒绝。结果不可核实时不自动重提。设备、账号或成员关系失效优先拒绝访问。

**已获准作品管理。** 管理入口以原有效委托证明和 `{operation_id,channel_id,grant_id,action}` 单独申请限定视图，动作限查看、延长、结束。该视图独立限时，最长 10 分钟，不改变单书截止。仍由浏览器本人按原授权、原截止和幂等契约确认，回到托盘重新核验。不得将待批入口复用于管理，或用申请取消代替结束授权。以上操作不注册成 MCP 工具。

#### 作者活动与自动收回

**#348 单次创作授权，已确认。** [周期策略与旧授权](../../cross-cutting/security-boundary.md#作者离开后自动收回授权)优先于本章旧登录、活动、挑战与提醒条款。设备配对 v2、业务 v3、MCP 清单不变。以下仅为网页增量。

- 单书批准 POST 新增显式 `period`，严格二选一 `{hours:2|8|24}` 或 `{until:带时区的 ISO 8601 时间}`。新表单默认选 8 并显式发送。服务端拒绝非未来、无时区、越界或混填。省略仅兼容旧单书策略。批准前须核验服务支持新契约，旧服务不识别时停止，不忽略字段重发。原幂等摘要只对新输入增加规范化周期，重试不重算截止。
- 仅已认证本人网页可 `POST P/cli-grants/{id}/extend`（`cli.grant.extend`，P 同本章作品前缀）。请求 `{expected_expires_at,expires_at}` 为带时区绝对时间。沿用 CSRF、来源、幂等与权限校验，成功 200 返回更新后的单条授权。结束沿用原 revoke。失效不可延期，截止冲突复用 409 `cli.handoff_changed` 要求重读，非法期限沿用 400 `request.validation_failed`。不得用设备证明管理期限。
- **精度与存量（已确认）。** 保持带时区 ISO 输入。创建、自定义延期目标、预期截止与回读使用同一 UTC 毫秒，舍弃不足一毫秒的尾数，不向后舍入。对存量微秒值，按账号、空间、书、授权和精确的回读毫秒定位数据库原值，再由现有锁后比较检查完整数据库值。仅在延期成功后写入新毫秒值，不批量改历史记录，不引入容差。旧预期重用或同时延期只允许一个不同操作成功。客户端墙钟只影响展示或触发复核，授权以写作机裁决为准。
- 业务状态和列表沿用 expires_at。过期、撤权、无权均按原错误边界，不暴露跨租户原因。关闭网页或登录自然过期后，业务用独立委托复核；管理操作仍要求新鲜有效的本人登录。 M1b 起仅下述原任务收尾例外。原签发记录自然到期后仍可由本人对原授权执行 revoke，立即终止所有未完成任务。

**历史幂等键。** `cli.catalog.authorize` 仅保留历史记录，禁止新发。存量书目可用 `cli.catalog.revoke` 撤回。`cli.grant.activity`、`cli.grant.renew` 仅供兼容与防重放，不得延长授权。`cli.grant.end` 对应当前委托的显式退出，不等同于关闭窗口。
- 停发 cli-grant-activity、renew.challenge、renew.confirm 与提醒专用状态请求。旧请求按原协议拒绝或返回未更新，不产生延长、授权或提醒。保留原操作键防重放。

#### 多 Agent 署名增量

沿用原贡献和答复路由、操作名及 `source=external_cli`。跨机只允许受限通道。租户、作者和分享范围不由助手指定，署名不增加权限。

**新共享委托。** `director.reply` 与 `submit` 的 `executor` 均可省略。有值须属于下列枚举，按该条声明保存，缺省不推断，显示“外部助手”。声明与省略状态进入新版本幂等摘要，同号修改声明按原幂等冲突处理。服务端审计使用已核验的实际授权归属。自报不影响工具权限、计费或正式审核资格。历史记录、旧版摘要及读投影不重写。

**下列必填与主入口约束仅适用于旧协议。**

- `executor` 为客户端声明的字符串枚举，允许 `codex | codex_subagent | antigravity | claude_code | external_agent`。通用外部助手明确选用最后一项，拒绝把未知字符串映射为通用助手。配置由作者在助手外指定并固定到本次入口，Codex 子代理仍须按 §3.4 隔离并由主助手核实后交回。模型不可自由传入或覆盖执行方。仅凭声明不能认证厂商、模型或审核资格。
- #522 继续要求 `director.reply` 和对应 HTTP 请求必填执行方。原轮回执、主会话及获准历史投影原样返回。原有两值和幂等摘要算法保持不变。
- #523 为 `submit`、`POST X/contributions` 增加可选 `executor`。新版入口发送，原号回执、网页列表及详情按原记录返回。旧请求省略时沿用原摘要和原响应形状，禁止从当前连接推断。显式声明时将该值纳入摘要，缺省与显式值有别。署名随原件保留，后续采纳不产生新的执行方。
- #524 主入口声明固定。仅 Codex 入口可在隔离与交接证明核实后，由主助手标明本轮 Director 回答来自 codex_subagent。隔离失败不得代签。贡献仍由入口署名。其余越过配置的声明在客户端和写作机均拒绝。新绑定缺声明不得按旧客户端处理。配置或用法错退出 2，传输或协议失败退出 1，禁止换人、改签、移除字段或换目标重投。
- 已知字段的非法值或缺少必填字段用 `400 request.validation_failed`。先验原授权，同号换署名用 `409 request.idempotency_conflict`，撤权后用 `401 cli.grant_invalid`。原操作结果未知只按原号核对。先升级[数据约束](../data/data-model.md)及所有读端，再启用写入。新值不兼容旧严格读端时提示升级，不删改历史。无新增业务错误码。

#### 外部写作工具契约

**统一契约增量（已确认）**。服务名 `narrative-maestro`。同一发布版本、协议及能力组合只维护一份工具表，M1a 为 11 项，后续阶段随版本统一扩展。对照 [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)，`tools/list` 比较名称、描述、输入输出 schema（含必填、枚举及未知字段策略）和注解。发现不随授权改变。宿主展示前缀、排序、审批弹窗不改变线上工具名与行为。

固定同一授权范围、任务状态、数据版本和请求后，`tools/call` 的成功数据、等义文本、失败分层、业务错误码及参数、幂等与副作用必须一致。分别检查 JSON-RPC 错误、SDK 入参校验失败、域服务拒绝；SDK 可先返回工具错误文本，不承诺每次校验失败都有业务码。仅归一请求 ID、动态时间与新生成标识，引用对应关系和同一操作回执不得抹去。跨协议仅允许规范要求的封装差异。宿主拒绝、未发出或过滤结果须单列，不能伪装成服务端拒绝。

**#348 MCP 增量已确认设计。** 取代原前台适配提案。按 [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) 实现固定工具集，选型须验证原生打包。仅使用 [stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)，标准输出只写协议帧，诊断脱敏走标准错误。按[版本规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)分别测 2026-07-28 逐请求声明与 [2025-11-25 初始化](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)。不支持的版本按协议拒绝。MCP 版本和内部 v2、v3 独立。列工具、发现能力、关闭进程均不登录、不改变委托。读写走原生组件与 v3 服务，不经 shell，不把 MCP 帧透传 SSH。不新增公网监听。

**[工具](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)公共约定。** 下表工具统一添加 `maestro_`。参数为严格对象，无标记即必填，`?` 表示可省，ID 为 UUID，版本沿用领域类型，分页沿用 §1。工具名固定映射动作，禁传连接地址、路径、命令、凭据、身份、角色权限和目标覆盖。只读提示仅帮助发现。正文和证据作为数据返回。提供输入与输出 schema、结构化成功结果和等义简短文本。协议错误按 JSON-RPC 返回，业务失败用 `isError=true` 携带原 `error_code + params` 和可操作提示，不输出栈或跨域信息。追踪由入口注入。宿主帧号不作业务幂等键。

**按实际版本发现。** 完整集共 27 个工具。M1a 提供申请、状态、书目、基础材料、历史、问答、普通贡献与回执共 11 个。M1b 增加 5 个任务工具和候选预检、提交、查看候选、差异、证据共 5 个，合计 21 个。M1c 再开放 6 个正式图查询。各版本只列自己交付的工具，旧服务缺少能力时停在缺项，不静默改用普通贡献。

- 书目仅聚合当前配置内有效单书分享，申请和查询申请状态以外的单书调用显式带 `project_id`，通常由本机唯一解析，收尾按原任务索引定位，不能猜最近一本。全部写操作沿用 §10.7 的 `operation_id`、服务端幂等和回执规则，原生层首次派发前持久登记原号。断线、取消、宿主退出均不证明回滚。有效期内原委托未明操作由 `status` 分页给出待查号，按[逐操作恢复](../data/repository-and-transaction-contract.md#逐操作恢复)独立查回，不换号重投。重新执行同一业务意图须沿用原号和摘要。不同意图分别编号。任务提交、图谱提案和取消须先核对任务终态，已写入则回原结果。不得以重启、超时或调用方自报为新意图。单书初次申请按 `pair.begin` 自身的会话规则去重。
- 新业务在原 v3 帧内使用下表的固定动作，去掉工具前缀，本机选择字段不转发。`request_access` 复用 `pair.begin`，已有书目、上下文、对话、贡献、回执动作沿用 §10.7 操作名和大小限制。新增操作走相同白名单、域服务、幂等清单和配额检查，旧客户端不获新增权限。授权失败、范围不足、资源隐匿、版本变化、重复写入按 §10.7 第 4、5 项及 §1 分别处理。新增作品忙和缺抽取前置两种[可恢复错误](../../cross-cutting/i18n-and-error-codes.md)，不复用幂等冲突。

| 工具（省略前缀） | 额外输入 | 结果和约束 |
|---|---|---|
| `request_access`、`status` | 前者仅 `scope:project`，可带已知作品 ID。后者用原申请 ID 或单书选择器，互斥。新版拒绝 `scope:catalog` | 仅主动申请时返回公开分享码、申请 ID 与截止，绝不返回设备登录码。网页决定实际作品，预选不符须停止。轮询仅限本人发起的申请。已获准返回范围、期限、依据、可用动作、未明操作号 |
| `project_list`、`project_search`、`project_show` | 沿用分页、搜索词或作品 ID，无独立书目码 | 当前配置内按本机已持有的单书委托逐份向服务端复核，仅合并已确认可见的最少元数据。无分享返回空列表，失效项排除，服务不可用不得用缓存冒充。分页游标绑定配置、查询和授权集合，换页重验，集合变化重新查询。禁止按标题自动选书 |
| `context`、`director_history` | 原材料或历史分页参数 | 仅作未进入角色任务的基础协作。`context` 不返回任务材料、图谱或本轮成果。有角色任务时用 `task_context`。独占时不提供通用取材 |
| `director_chat`、`director_reply`、`submit`、`receipt` | 沿用原动作字段与会话版本，回执用原操作号 | 前两项处理普通对话。`submit` 只用于非任务的单次讨论、候选或一般意见，永远不结束任务、不形成有效审核、不签发抽取凭据。拒收任务关联字段。审核期间仅允许查原回执 |
| `start_task` | `basis_id`、`role:director/writer/reviewer/graphbuilder/stylist`、`source_id?`、`review_id?`、`execution?:host_subagent/main`。Reviewer 须指定 `source_id`，另必填 `round_id`、`patch_id`、`content_revision` | 非 Director 的章节任务绑定原章。输入来自授权清单，首次空章 Writer 和纯讨论 Director 可省来源。新抽取由服务端分配轮次。审核原子核验本轮成功记录和独占。返回任务 ID、执行代次 `generation`、角色说明版本、输入清单与允许输出。执行方式自报。外部任务不返回任务截止时间，原委托有效期由 `status` 单独返回 |
| `list_tasks`、`task_context` | 前者分页，后者 `task_id`、`cursor?` | 原委托任务、状态、执行代次、来源及成果引用，或冻结的角色指令、必要材料、来源和缺项。`task_context` 只交付指定任务的冻结输入，可选 `result_id` 仅供获准的下游任务取回清单内的上游正文与意见。未勾选共享输出时只列自身任务元数据和回执，不夹带内容。无其他委托的结果 |
| `submit_task`、`cancel_task` | `task_id`、`generation`。提交另带 `basis_id` 和输出。取消可带 `reason:cancelled/failed`，缺省取消 | 只交回本任务。Director 交讨论或汇总，Writer、Stylist 交 `draft`，Reviewer 交下述结构化 `review_note`。GraphBuilder 只走候选提交。失败或取消只结束本任务，保存终态回执。授权到期按[在途任务](../services/agent-tools-spec.md#创作授权到期时的在途任务)处理，终止后拒绝迟到成果 |

**网页授权增量。** 仅新 v3 单书 `POST P/cli-grants` 增加可选 `workflow`，严格字段为 `roles[]`（上表枚举无重复）、`share_outputs:boolean`、`graph_read:boolean`、`graph_propose:boolean`、`through_chapter_id?:UUID`。省略整体即无任务或图谱权。任务写入与原 `allow` 取交集，Director 讨论需 `discussion`，Writer 与 Stylist 需 `draft`，Reviewer 需 `review_note`。单独授权图谱提案无需交稿权。`share_outputs` 仅含本次委托同章、同依据的任务成果。显式勾选且能交稿时可授权审阅本轮新候选，此时不要求同时分享已有原稿。未勾选时只能基于本人选定的原稿给一般意见，不能创建需要共享本轮成果的 Reviewer。图谱读取必选书内截止章并限制在已确认前情，提案需 GraphBuilder 和明确可读来源，不能推导出读图权。授权预览、替换、状态、网页详情和摘要都覆盖这些字段。旧授权需本人显式换发。取材规则见[角色分工](../services/agent-tools-spec.md#mcp-主入口与角色分工)。

**审核准入与交回（M1b）。** 角色清单含 Reviewer 时，申请必须包含同稿抽取、差异、证据和正式前情所需的 `graph_propose`、`graph_read`、GraphBuilder、`share_outputs` 和 `review_note`。截止章可选目标章，正式前情取材仍排除目标章及以后。缺权时拒绝相应审核请求，提示本人调整分享。只交普通意见不要求以上权限，不得标为已审核。目标稿必须有稳定 `source_id` 和版本。候选提交回执返回 `round_id,patch_id,content_revision,outcome`。内容修订为正整数，核对决定的 `patch_revision` 另计。新抽取或换稿后旧轮次不能申请审核。

**站内与外部的接续。** 站内送审只读投影在 M1b 增加可选 `review_gate`，含 `state:needs_extraction/waiting_for_book/ready/running/stale` 及就绪后绑定的 `round_id,patch_id,content_revision`。本人从送审原件页面明确选择“分享本次原件供抽取”时，v3 单书授权 `workflow` 可另带 `review_request_id:UUID`，由服务端核对同作者同书同章、仍有效的请求及冻结版本，仅将选中的原件纳入材料。普通外部审核不填此字段。站内请求只能接纳对应请求的完整抽取，不得按最近章节或相同文本关联，不把外部意见写成平台报告。已有送审授权和费用条件仍须独立核对，若同时有两类申请也不能同时启动两个 Reviewer。

- 审核提交除 `text` 还要有匹配的 `round_id,patch_id,content_revision`，以及 `findings[]`、`limitations[]`。问题项含 `kind:knowledge/timeline/foreshadowing/missing/misattributed/unsupported/other`、非空说明 `text`、非空 `evidence_ids:UUID[]` 和可选 `item_id`。漏提可无条目。逐项核对本轮证据引用。空问题清单仅表示未提出问题，不能自动批准。任务结果按原号查回，网页展示结构化差异与依据。
- 所有任务读写核实原绑定和作品状态。自然到期只允许下列收尾。审核专用读取只以本次任务解析冻结范围，禁止客户端另选稿件或快照。作品忙返回 `409 review.project_busy`，尚无完整抽取返回 `409 review.extraction_required`。旧代次、来源变化或已结束任务的新写入返回 `409 cli.basis_changed`。先按原规则验权及隐藏跨域资源，再处理回执重放及状态冲突。状态与任务列表对失效任务只提供获准的历史引用。

**自然到期后的 v3 收尾（M1b 起）。** 复用原工具，不新增发现或换证入口。

- 仅限截止前已获执行权的原任务。按原配置、授权、`project_id`、`task_id`、`generation` 恢复原证明，交回还须校验 `basis_id`、冻结版本、输出种类及范围。服务端独立复核，不以自报角色或任务号认定身份。只许 `submit_task`、GraphBuilder 的 `graph_propose_patch` 或 `cancel_task`（含失败），每次按原规则携带 `operation_id`。不能用普通 `submit`、`start_task`、`task_context`、图谱预检或分页继续取材。列表与普通状态不暴露已到期书。
- 本机先持久关联操作号、原任务及代次，`receipt` 按原作品与操作号恢复该关联，服务端验证原证明及操作归属。到期后上述写入成功、同参重放和回执查询均最多返回 `{operation_id,task_id,generation,state}`，不返回正文、图谱、成果详情或其他操作。无回执不推定失败。异参同号仍冲突。未获准的过期请求、主动撤权后的收尾和查回均按 `401 cli.grant_invalid` 处理，已验权的旧代次或重复新写按上文冲突处理。不得改用新授权查旧回执。

**图谱工具。** 各项必传 `task_id`，M1b 的 `graph_read` 限前情依据、候选、差异和证据，M1c 增加正式图查询。`graph_read` 只供 Director、Writer、Reviewer、GraphBuilder 按冻结范围取材。Stylist 不可用图谱工具。仅开放下列操作，所有读取先按授权、时间及来源过滤再分页。图谱快照号为服务端冻结的作品内修订号。查询无结果返回空集与覆盖情况，缺材料不得声称不存在。M1 不接受查询语言。

| 工具（省略前缀） | 额外输入 | 输出 |
|---|---|---|
| `graph_search`、`graph_get_entity` | 非空 `q` 与分页，或 `entity_id` | 限定人物、地点、物品、剧情事件的匹配项或一项状态，含稳定 ID、快照号和证据引用 |
| `graph_get_relations`、`graph_get_subgraph` | `entity_id` 与分页 | 可见一跳边，后者带可见端点摘要。禁止对不可见端点返回条数 |
| `graph_get_timeline`、`graph_get_snapshot`、`graph_get_evidence` | 前两项分页，后一项 `evidence_id` | 已发生事件、截至冻结章节的事实页或定位。原句只向另获对应原文权限的任务返回 |
| `graph_validate_patch`、`graph_propose_patch` | `basis_id`、`source_id`、`generation`、`round_id`、`patch`、`coverage`、`outcome`、`empty_reason?`，见[候选规则](../agents/graphbuilder-spec.md#外部章节抽取) | 均要求原 GraphBuilder 任务和 `graph_propose`。前者只读返回可定位到条目的校验结果，后者重新校验并原子交一份 pending 与回执。预检不锁定成功 |
| `graph_get_pending`、`graph_get_diff` | 前者分页，后者 `patch_id` | 审核期只读冻结的本轮候选和差异。与正式图对比须另有读取权。无读图权时只返回本任务的原提案与状态，不返回对齐对象、差异或命中计数 |

**网页进度（M1b）。** `GET P/external-tasks` 按 §1 分页，可选 `chapter_id`，按本人作品列任务、状态、执行方式（自报）、输入版本和成果引用。`POST P/external-tasks/{id}/cancel`（`external.task.cancel`）仅本人按原任务取消，使用 §1 写防护及幂等键，返回终态。取消须带预期 `generation`。已提交不可取消，重查成果。任务已结束后的新写入、终局条目重复决定沿用 `409 cli.basis_changed`，原操作号同参重放除外。返回原授权 ID 和派生布尔值 `finish_only`，仅自然到期仍在途的 `open` 任务为真。本人重新登录仍能列出和取消收尾任务，毋须原设备在线。换发须按原授权跨章节核全任务集合。终态仅保留历史核对。

**仅网页本人。** `GET P/graph-patches/{id}` 从 M1b 起返回来源、证据、差异、版本与冲突，M1c 增加逐项决定。仅 M1c 注册 `POST P/graph-patches/{id}/decisions`（`graph.patch.decide`）使用 §1 网页登录、写防护和幂等键。必传 `patch_revision`、`graph_revision`、`chapter_revision`、`items:[{item_id,decision:accept/reject/defer,alignment?:new/existing,target_id?}]`，非空且去重。歧义对齐须明确新建或关联已有实体，仅关联时必填本书目标。返回新版本、逐项状态及剩余项。网页从本章任务列表取得关联提案 ID。版本冲突沿用 `409 cli.basis_changed`，刷新后重新决定。没有经 MCP 批准、合并、改授权、续期、切账号或调用站内模型的工具。

## 关联文档

- `../../cross-cutting/i18n-and-error-codes.md` — 错误码与 i18n 契约
- `../../cross-cutting/concurrency-w-plus.md` — 409 revision 冲突处理
- `../data/eventstore-spec.md` — task / agent / llm / chapter 事件落库
- `../services/llm-gateway-spec.md` — LLM Gateway SSE 与 provider 调用细节
- `../../frontend/editor-and-author-mode.md` — L2 草稿保存与多 tab 冲突 UI
