<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《M1 前端模块实现手册》的设计内容、约束与维护边界。
-->

# M1 前端模块实现手册

> 前端模块 | 真相源 | 与 `../implementation-plan.md §4.3`、`../architecture.md §10`、`../backend/api/m1-api-contract.md` 联动
>
> 本文档定义 M1 前端的路由、模块、状态分层、API client、React Query key、SSE 消费、错误 / 冲突处理与可见入口。实现 M1.C.02-M1.C.07 前必须先对照本文档。

---

## 1. 定位

后端 API 契约像系统调用表，规定了每个 syscall 的参数和返回值；本文档是前端侧的 libc + shell 规约：页面怎么组织、请求怎么封装、错误怎么转成用户可理解的状态、哪些数据允许缓存。

M1 前端只服务单用户单项目最小闭环：登录态 -> 默认 tenant -> 项目列表 / 创建项目 -> 项目工作台 -> Director 灵感对话 -> 简化大纲 / 规则 -> 章节生成 -> Reviewer textual -> `USER_REVIEW` -> 用户显式审核决策 / 保存版本。

M1 不做：营销 landing page、完整设计系统、完整 i18n runtime、KNOWLEDGE_GRAPH 阶段图谱页、IMPORT_ANALYSIS 阶段导入页、Stylist、billing、admin、多人协作、WebSocket、完整 PWA 离线闭环。编辑器与 PWA 的专项规则继续分别以 `editor-and-author-mode.md`、`pwa-offline.md` 为真相源。

---

## 2. 代码落点

M1.C.02 起补齐前端基础依赖与目录。React Query / Zustand 已在 Phase 1 技术栈中确认，但当前 `apps/web` 尚未安装，编码时由 M1.C.02 引入。

目标结构：

```text
apps/web/
├── app/
│   ├── providers.tsx                    # QueryClientProvider / 全局错误边界挂载
│   ├── page.tsx                         # 根入口：已登录跳 projects，未登录跳 login
│   ├── login/page.tsx                   # dev-only credentials 登录页
│   └── projects/
│       ├── page.tsx                     # 项目列表 + 创建项目
│       └── [projectId]/
│           ├── layout.tsx               # 工作台 shell
│           ├── page.tsx                 # 默认跳 inspiration
│           ├── inspiration/page.tsx
│           ├── outline/page.tsx
│           ├── rules/page.tsx
│           ├── chapters/page.tsx
│           ├── chapters/[chapterId]/page.tsx
│           └── settings/page.tsx
└── src/
    ├── api/
    │   ├── client.ts                    # fetch wrapper + zod parse + ApiError
    │   ├── csrf.ts                      # Auth.js CSRF token 获取与内存缓存
    │   ├── errors.ts                    # 错误码到 zh-CN 文案常量
    │   ├── statuses.ts                  # 业务 status / stage 到 UI 标签与按钮可用性映射
    │   ├── idempotency.ts               # 每次用户写操作生成一次 idempotency key
    │   ├── query-keys.ts                # React Query key 工厂
    │   └── sse.ts                       # fetch-based SSE parser
    ├── features/
    │   ├── auth/
    │   ├── projects/
    │   ├── workspace/
    │   ├── director/
    │   ├── outline/
    │   ├── rules/
    │   └── chapters/
    ├── stores/
    │   └── workspace-ui-store.ts        # 只存 UI 状态，不存服务端实体
    └── ui/
        ├── app-empty-state.tsx
        ├── app-error-state.tsx
        ├── app-loading-state.tsx
        └── conflict-dialog.tsx
```

共享 DTO / zod schema 的落点仍以 `../backend/api/m1-api-contract.md §5` 为准：`packages/shared/src/api/*`。前端组件不得手写一套不受 schema 约束的 DTO 类型。

---

## 3. 路由契约

| 路由 | M1 用途 | 数据依赖 | 说明 |
|---|---|---|---|
| `/` | 应用入口 | `GET /api/v1/auth/me` | 已登录跳 `/projects`；未登录跳 `/login`。不做营销页。 |
| `/login` | dev-only 登录 | `/api/auth/*` | 只服务 M1 dev credentials；生产登录 provider 后续替换。 |
| `/projects` | 项目列表 + 创建项目 | `GET/POST /api/v1/projects` | 空状态直接给创建入口；创建成功跳项目工作台。 |
| `/projects/[projectId]` | 项目默认入口 | `GET /api/v1/projects/{id}` | 默认跳 `/inspiration`。跨租户 / 删除项目按 404 显示。 |
| `/projects/[projectId]/inspiration` | Director 对话 | Director messages / send API | M1 主入口；阶段推进按钮在这里出现。 |
| `/projects/[projectId]/outline` | 简化大纲 | Outline GET/create/PATCH/delete commands | 空树、根/子节点创建、字段编辑、数字排序与叶子 soft-delete；复杂拖拽后移。 |
| `/projects/[projectId]/rules` | 章节规则 / 细纲 | Rules API | M1 为列表 + 详情表单，不做高级规则编辑器。 |
| `/projects/[projectId]/chapters` | 章节列表 | Chapters list / create | 支持创建章节与进入章节详情。 |
| `/projects/[projectId]/chapters/[chapterId]` | 章节生成 / 审阅 / 版本 | Chapter detail / draft read-save-discard / generate / review / review-decisions / publish / versions | Writer SSE、Reviewer textual、用户最终决策与作者三层草稿的主 UI。 |
| `/projects/[projectId]/settings` | 项目设置 | Project patch API | 只放 M1 已有字段：标题、模型偏好、风格配置、流程开关。 |

M1 必须隐藏或不注册的入口：KNOWLEDGE_GRAPH、IMPORT_ANALYSIS、Stylist、billing、admin、用户中心、完整移动端工作台。用户不能通过 URL 进入未实现阶段；如果直接访问，返回 404 或跳回项目工作台。

---

## 4. 页面壳与模块边界

### 4.1 全局壳

- `providers.tsx` 初始化 QueryClient、全局错误边界、开发环境 React Query Devtools（可选）。
- `AuthGate` 只消费 `GET /api/v1/auth/me` 结果，不解析 cookie。
- `WorkspaceShell` 负责左侧导航、顶部项目状态、阶段提示、主内容插槽。
- 页面第一屏必须是可操作工作台，不做 hero、宣传卡片或说明页。

### 4.2 模块划分

| 模块 | 负责 | 不负责 |
|---|---|---|
| `auth` | dev credentials 登录、登出、`auth/me` query、session 过期跳转 | 密码注册、邮箱验证、OAuth provider 选择 |
| `projects` | 项目列表、创建项目、项目标题 / 设置更新 | Gitea 仓库细节展示、模板编辑器 |
| `workspace` | 工作台 shell、阶段导航、项目状态提示 | 具体业务表单 |
| `director` | 消息列表、输入框、同步 / 流式 Director 回复、推进阶段按钮 | 大纲 / 规则的持久化编辑 |
| `outline` | 大纲树读写、字段级 PATCH、409 reload | 复杂拖拽树编辑、自动合并 |
| `rules` | 章节细纲 / 写作规则列表与表单 | Stylist 完整风格系统 |
| `chapters` | 章节列表、生成、审核、版本、作者编辑入口 | TipTap 内部规则、PWA 同步队列 |

跨模块只能通过 API client、query key、显式 props 或 URL 参数通信。禁止模块互相读取对方的 React Query cache 内部结构，也禁止把服务端实体复制进 Zustand。

---

## 5. API Client 契约

### 5.1 单一入口

组件和 feature hook 不直接调用 `fetch`，统一走 `src/api/client.ts`：

```typescript
interface ApiFetchOptions<TRequest, TResponse> {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  requestSchema?: ZodSchema<TRequest>;
  responseSchema: ZodSchema<TResponse>;
  body?: TRequest;
  traceId?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}
```

规则：
- `credentials: "include"` 固定开启，让浏览器带 Auth.js session cookie。
- `X-Trace-Id` 每次用户操作生成一次，并传给该操作产生的 API / SSE；没有传入时 client 兜底生成。
- 所有非 GET / HEAD 的 `/api/v1/*` 写请求先取 CSRF，再带 `X-CSRF-Token`。
- 只有逐接口契约明确要求持久幂等的命令由 mutation hook 生成 `Idempotency-Key`；同一次用户操作重试复用同一个 key，
  不在每次 retry 重新生成。revision-guarded `outline/rule PATCH` 与高频 draft PATCH 不带 key，未知结果先 refetch/current
  对账；API client 不得凭 HTTP method 猜测幂等策略。
- 请求 body 禁止包含 `tenant_id` / `user_id`；这两个字段只来自服务端 session。
- cursor 是不透明字符串，前端只保存和原样传回，不解析。

### 5.2 CSRF 生命周期

`src/api/csrf.ts` 维护内存缓存：

1. 第一次写操作前调用 `GET /api/auth/csrf`。
2. token 只存在内存，不写 localStorage / IndexedDB。
3. 收到 `auth.csrf_invalid` 时清空缓存，自动重新取一次 token 并重试一次同一写请求。
4. 第二次仍失败则把 `ApiError` 抛给页面层显示。

### 5.3 错误对象

后端错误统一转成：

```typescript
interface ApiError extends Error {
  errorCode: string;
  params: Record<string, unknown>;
  httpStatus: number;
  requestId: string;
  traceId: string;
  current?: unknown;
}
```

页面层只按 `errorCode` 查 `src/api/errors.ts` 的 zh-CN 常量；API 层、data hook 和 service hook 不拼用户可见中文。

---

## 6. React Query 契约

### 6.1 Query key 工厂

所有 key 由 `src/api/query-keys.ts` 生成，禁止组件内手写数组。

```typescript
export const qk = {
  authMe: ["auth", "me"] as const,
  projects: () => ["projects", "list"] as const,
  project: (projectId: string) => ["projects", "detail", projectId] as const,
  directorMessages: (projectId: string) => ["director", "messages", projectId] as const,
  outlineTree: (projectId: string) => ["outline", "tree", projectId] as const,
  rules: (projectId: string) => ["rules", "list", projectId] as const,
  chapters: (projectId: string) => ["chapters", "list", projectId] as const,
  chapter: (chapterId: string) => ["chapters", "detail", chapterId] as const,
  chapterDraft: (chapterId: string) => ["chapters", "draft", chapterId] as const,
  chapterVersions: (chapterId: string) => ["chapters", "versions", chapterId] as const,
  chapterVersionContent: (chapterId: string, sha: string) => ["chapters", "versions", chapterId, sha] as const,
  chapterDiff: (chapterId: string, baseSha: string, headSha: string) => ["chapters", "diff", chapterId, baseSha, headSha] as const
};
```

tenant 不进入 query key。tenant 是服务端 session 推导出的命名空间，不是前端可选择的维度；把 tenant 放进 key 会鼓励前端传 tenant，破坏 Auth 边界。

### 6.2 缓存与失效

| 数据 | 默认策略 | Mutation 成功后 |
|---|---|---|
| `authMe` | stale 60s；401 不 retry | 登录 / 登出后 invalidate |
| 项目列表 | stale 30s；分页用 infinite query pageParam | create / patch / delete 后 invalidate list + detail |
| 项目详情 | stale 15s | stage advance / patch 后 invalidate detail |
| Director messages | stale 10s；以 `client_message_id` 追加/对账 optimistic user message | send 成功、HTTP abort 或未知网络结果后 invalidate messages |
| 大纲 / 规则 | stale 15s | PATCH 成功后更新对应 item 或 invalidate whole tree/list |
| 章节列表 / 详情 | stale 15s | create / generate done / review / review decision / publish / revert 后 invalidate |
| L2 chapter draft | 仅编辑器打开期间内存缓存；`gcTime` 有界，不持久化 | save 后写回 revision；discard/publish/logout 后 remove，409 时以 current 对账 |
| version content by sha | immutable；`staleTime: Infinity` | sha 内容不可变，不主动失效 |

Retry 规则：网络错误最多重试 1 次；`400/401/403/404/409` 不自动重试。LLM / quota 错误不由 React Query 自动重试，用户显式点击后才重新触发。

---

## 7. Zustand 使用边界

Zustand 只存 UI 状态：当前侧栏折叠、当前打开的弹窗、当前选中 tab、局部筛选条件、编辑器本地 UI 状态。它类似进程自己的寄存器 / 栈帧，不是数据库缓存。

允许：
- `selectedChapterId`
- `sidebarCollapsed`
- `openDialog: "createProject" | "conflict" | "publish" | null`
- `lastViewedWorkspaceTab`

禁止：
- 项目 / 章节 / 大纲 / 规则实体全文
- `revision`、`draft_revision` 的权威值
- auth user / tenant 的权威值
- SSE 结束后的正式章节正文

章节正文的 L1 localStorage / IndexedDB 规则不属于普通 Zustand 状态，继续按 `editor-and-author-mode.md` 与 `pwa-offline.md` 执行。

---

## 8. 错误与页面状态

### 8.1 通用状态

每个业务页面至少实现 5 种状态：

| 状态 | UI 行为 |
|---|---|
| loading | 显示稳定尺寸 skeleton，不让导航或主区跳动 |
| empty | 提供当前页面最自然的下一步，例如创建项目 / 创建章节 |
| error | 展示错误码映射文案 + `request_id` / `trace_id` 的短编号 |
| unauthorized | 清理本地敏感 UI 状态，跳 `/login?next=currentPath` |
| conflict | 展示服务端 `current`，按模块给 reload / 覆盖 / 放弃动作 |

### 8.2 错误码处理

| 错误码 | 前端处理 |
|---|---|
| `auth.session_expired` | 清 query cache 中的 auth 状态，跳登录页；保留 `next`。 |
| `auth.csrf_invalid` | API client 自动刷新 CSRF 并重试一次；仍失败则显示错误。 |
| `request.validation_failed` | 表单字段能定位则 inline；不能定位则页面顶部错误。 |
| `request.invalid_cursor` | 停止自动翻页，显示“列表状态已失效，请刷新”。 |
| `*.not_found` | 对路由资源显示 404；对嵌套资源显示局部空态。 |
| `*.revision_conflict` | 打开 conflict dialog；M1 大纲 / 规则默认提供“重新加载服务端版本”。 |
| `outline.has_children` | 保留节点与本地表单，refetch tree 并提示先自底向上删除；不得改成级联确认。 |
| `chapter.draft_revision_conflict` | 走编辑器多 tab 冲突弹窗，详见 `editor-and-author-mode.md`。 |
| `chapter.git_ref_conflict` | 提示先查看最新版本 / diff，再重新发布。 |
| `review.report_not_found` | 不猜测或替换报告；refetch 章节详情，若仍不存在则隐藏决策按钮并显示报告已不可用。 |
| `review.report_stale` | 当前正文或最新报告已变化；立即 refetch 章节详情，禁止用旧报告自动重试决策。 |
| `director.turn_in_progress` | 当前主 turn 尚未完成；移除未落库 optimistic 项，refetch 后由用户显式重试，不能自动循环。 |
| `director.turn_superseded` | 当前回复已被后到消息或阶段推进 fence 掉；refetch 主会话/项目，不用原 key 自动重试。 |
| `director.message_id_conflict` | 本地消息身份与服务端冲突；refetch 对账并上报，不覆盖既有消息。 |
| `quota.*` | 阻塞新 LLM 操作，显示配额已达上限（日 token / 项目月成本）；M1 不跳 billing 页。 |
| `llm.gateway_circuit_tripped` | 普通熔断显示稍后重试且不自动循环；`params.scope='task'` 时先 refetch 章节，用户再次生成必须使用新幂等 key。 |

### 8.3 状态枚举处理

前端必须把 HTTP status、API `error_code` 和业务 `status` 分开处理：

- HTTP status 只决定 fetch 分支。
- `error_code` 只决定失败文案和是否可重试。
- `ProjectResource.status`、`ChapterResource.status`、`draft_substate`、SSE `stage` / `completion_status` 决定按钮可用性、导航高亮和进度 UI。
- 状态标签、按钮开关和阶段导航统一放在 `src/api/statuses.ts` 或对应 feature 的纯映射函数里；组件不得散写字符串判断。

---

## 9. SSE 消费契约

Writer generate 是 `POST` 并要求 `Accept: text/event-stream`、CSRF、Idempotency-Key，所以前端不能用原生 `EventSource` 消费它；`EventSource` 只适合 GET 且不能稳定携带这些写请求 header。M1 用 `fetch` + `ReadableStream` 解析 SSE。

`src/api/sse.ts` 负责：
- 校验响应 `Content-Type` 为 `text/event-stream`。
- 逐行解析 `data: {...}`，忽略 comment / heartbeat。
- 用 `sequence` 去重：`sequence <= lastSequence` 的 chunk 丢弃。
- 发现 `sequence > lastSequence + 1` 时标记 `desynced`，继续渲染，但提示用户流可能不完整并提供刷新。
- `error` chunk 只记录错误状态；等待最终 `done.failed` 后结束 UI。
- `usage` 代表某个物理 attempt 已完成服务端计量事务；按 `usage_event_id` 去重，重试时允许收到多条，
  不把最后一条误当成整次逻辑请求的总成本。
- `done.succeeded` 后 invalidate `chapter`、`chapters`、`chapterVersions`。

Writer UI 状态机：

```text
idle -> connecting -> streaming -> committing_git -> updating_chapter -> completed
                         |                 |                |
                         +---------------> failed <----------+
```

用户关闭页面或点击“停止接收”只 abort 本地 HTTP stream；M1 没有真正后端暂停 / 恢复 API。服务端继续
消费 provider、计量并完成章节落盘；M1 不重放正文 chunk，刷新后以前端重新读取章节状态和章节详情为准。

Director M1 不进入本节 SSE parser：请求固定 `response_mode:'sync'`，成功后以返回的完整 user/director 消息按 ID
upsert，并 invalidate `directorMessages`。provider stream 只在服务端内部消费，前端 schema 不含 `stream_url`；收到
`mode:'stream'` 必须视为响应契约损坏，不能尝试兼容。

---

## 10. 页面级契约

### 10.1 Auth / Login

- `/login` 只显示 dev credentials 登录表单。
- 登录成功后调用 `GET /api/v1/auth/me`，确认默认 tenant 已 bootstrap，再跳 `next` 或 `/projects`。
- 生产环境如果 dev provider 被禁用，显示稳定错误，不暴露内部配置。

### 10.2 Projects

- 项目列表用 infinite query，但 M1 默认只展示“加载更多”，不做虚拟列表。
- 创建项目表单字段：`title`、`template_id`、`guidance_level`、`auto_advance`，可选 `model_preferences` / `style_config` 先放高级折叠区。
- 创建成功后跳 `/projects/{project_id}/inspiration`。
- 删除是软删除；成功后从列表移除并 toast。

### 10.3 Workspace Shell

- 左侧导航：INSPIRATION、OUTLINE、RULES、WRITING、Settings。
- 顶部显示项目标题、当前阶段、最近保存 / 生成状态。
- KNOWLEDGE_GRAPH、IMPORT_ANALYSIS、Stylist 在 M1 不显示；即使后端未来返回 feature flag，也必须等对应 spec 更新后再露出。

### 10.4 Director

- 消息列表按服务端 `sequence` 倒序分页，但 UI 展示为从旧到新；翻页加载更早消息。权威顺序不是客户端时间。
- 用户发送时生成一次 `client_message_id` 与 `Idempotency-Key`；optimistic user message 的 `id` 就是该
  `client_message_id`。成功响应或 GET refetch 必须按 `client_message_id` upsert/替换，不能 append 第二条；Director 回复
  按 `reply_to_message_id` 关联该 user，不能按数组相邻位置猜配对。
- 普通 API error 或浏览器 abort 后先 refetch：若同 `client_message_id` 不存在，说明正文未落库，可按错误语义移除或保留
  在输入框；若 user 已存在，optimistic 状态立即收敛为服务端行，不再创建另一条 user。配对 reply 已存在则完成；尚无
  reply 且原 key 仍是 retryable/processing 时，显式重试必须复用原 key、client ID 与 task，不生成新操作。
- `request.idempotency_in_progress` 与未知 abort 采用有界 refetch/poll 对账；HTTP 断开不等于后端取消。只有服务端已返回
  failed-final，或用户明确发起一个新的 turn，才生成新的 key/client ID。终态错误可标红原 user，但“重试同一内容”不能
  在不辨认已落库消息的情况下盲目追加。
- “进入大纲阶段”必须是用户显式按钮，不由 Director 回复文本或 `auto_advance` 自动推进。前端在本地 main turn pending
  时禁用按钮，但仍以服务端共享 lease 的 `director.turn_in_progress` 为权威竞态保护；一次点击生成并复用同一
  `user_decision_id + Idempotency-Key`，HTTP 未知结果先 refetch project，不重复推进。

### 10.5 Outline / Rules

- Outline 空树显示显式“创建首个节点”，项目创建不预填模板节点。create 可选 parent，`order_index` 缺省时让服务端追加；
  一次点击生成并复用 `outline.create:<uuidv7>`。
- Outline 表单按字段 PATCH，必须带 revision；M1 不允许改 `parent_id / node_type`。字段 no-op 保持当前 revision。
- M1 排序只提供数字 `order_index`，该值是可重编号排序键，不是节点编号；上移/下移、拖拽、跨 parent move 与自动重排后移。
- 删除按钮仅对 UI 当前所见叶子开放，但服务端 `outline.has_children` 才是最终守卫；一次点击复用
  `outline.delete:<uuidv7>`。成功只移除该 soft-deleted 叶子；失败不从 cache 乐观抹掉整棵子树。
- Outline/Rule 的 revision 409 展示服务端 current；M1 默认动作是“加载服务端版本”，不做自动 merge。
- Rule 继续按字段保存；create 使用 `rule.create` key，PATCH 只带 revision、不带幂等 key。
- 完整 Outline 数据模型已保留 parent/order/type/revision/soft-delete；未来 move/subtree/restore 使用新增命令，前端不得把
  当前 PATCH 或 delete 解释成永久能力上限。

### 10.6 Chapters / Writer / Reviewer

- 章节列表展示 `chapter_number`、title、status、draft_substate、git_ref 是否存在。
- `generate` 按 §9 SSE 状态机渲染；完成后进入 REVIEWING 并刷新章节详情。
- `review` 返回 textual summary 后展示折叠面板；M1 不展示 structural 维度。summary 的 `conclusion / severity` 是 Reviewer 建议，只控制标签与排序，不触发 mutation。
- 任意合法 summary 成功后章节都只进入 `USER_REVIEW`。前端必须 invalidate 并 refetch `chapter / chapters`，取得服务端当前 `revision + latest_review.id` 后才启用决策按钮；不能把 review 请求使用的旧 revision 当成决策 revision。
- 仅在当前 `ChapterResource.status === 'USER_REVIEW'` 且 `latest_review` 存在时显示三个独立按钮：`[确认通过]`、`[修改章节]`、`[阻塞并修复上游]`，分别向 `POST /api/v1/chapters/{chapter_id}/review-decisions` 发送 `APPROVED / REVISING / BLOCKED`。每次点击生成一次 `chapter.review.decision.create:<uuidv7>` 幂等 key；未知网络结果复用原 key，不能根据 Reviewer conclusion 代点或生成新 key 猜测重试。
- 决策请求必须带 refetch 后的当前 `chapter_revision` 与精确 `review_report_id`；客户端不提交 `git_ref`。`chapter.revision_conflict`、`review.report_not_found` 或 `review.report_stale` 后只 refetch / 提示用户重新判断，不自动改用最新报告重放原决定。
- 版本历史提供 list / read / diff / revert 的轻量 UI；diff 超限时按 `diff_truncated` 显示提示。
- 作者编辑器打开时显式 `GET /chapters/{id}/draft` 读取完整 L2，不从 ChapterResource 摘要或 409 current 猜正文；draft query
  只在内存存在，logout 时清理。丢弃操作冻结 `chapter.draft.discard:<uuidv7>`，只有首次成功或 same-key success replay
  确认服务端无草稿后才删除 L1；409/422/未知结果保留本地正文。
- 作者编辑入口、TipTap、三层保存与冲突细节全部引用 `editor-and-author-mode.md`，本手册不重复定义。

---

## 11. 测试与验收

M1.C.* 完成时至少覆盖：

- API client 单测：成功包裹解析、错误包裹解析、CSRF 重试一次、Idempotency-Key 复用、禁止 body 带 `tenant_id` / `user_id`。
- 状态映射单测：project / chapter / draft / SSE 状态枚举都有 UI 映射，未知状态走保守 fallback。
- Query key 单测：所有 key 由工厂生成，包含 project / chapter / chapterDraft 维度，不包含 tenant 维度；draft 不持久化。
- SSE parser 单测：content / thinking / progress / usage / error / done、sequence 去重、usage_event_id 去重、多 attempt usage、gap 标记、abort。
- 组件测试：loading / empty / error / unauthorized / conflict 五种状态；Outline 额外覆盖空树、leaf-only delete 与
  has_children，编辑器覆盖 draft read/discard replay/stale 且失败不删 L1。
- Playwright 冒烟：login -> projects -> create project -> director -> outline -> create chapter -> generate -> review -> approve。

UI 任务完成前必须做实际渲染验证；涉及响应式布局时至少检查桌面宽度和 390px 移动宽度，确保文字和控件不重叠。

---

## 12. 关联文档

- `../backend/api/m1-api-contract.md` — M1 API / DTO / 错误 / SSE 真相源
- `../architecture.md §10` — 前端信息架构与状态同步摘要
- `../implementation-plan.md §4.3` — M1 Track C 任务清单
- `editor-and-author-mode.md` — 章节编辑器与三层草稿保护
- `pwa-offline.md` — PWA 离线与 IndexedDB pending_sync
- `../cross-cutting/i18n-and-error-codes.md` — M1 错误码与 zh-CN 文案边界
