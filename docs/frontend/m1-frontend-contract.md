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

M1 的项目级状态推进只实现用户显式确认的 `INSPIRATION → OUTLINE`。进入 `OUTLINE` 后可以继续使用 Outline、Rules 与
Chapters 模块完成最短创作链，但模块导航不是阶段迁移，前端必须继续展示服务端权威的 `ProjectResource.status=OUTLINE`，
不得因进入 Rules / Chapters 页面而在本地推导 `RULES / WRITING`、调用未定义的阶段接口或伪造推进成功。完整
`OUTLINE → RULES → KNOWLEDGE_GRAPH → WRITING` 留后续 Phase 1 任务。

M1 不做：营销 landing page、项目 Settings 页面、完整设计系统、完整 i18n runtime、KNOWLEDGE_GRAPH 阶段图谱页、IMPORT_ANALYSIS 阶段导入页、Stylist、billing、admin、多人协作、WebSocket、完整 PWA 离线闭环。项目设置后续由 #180 重新确认字段分组与并发/未知结果策略；编辑器与 PWA 的专项规则继续分别以 `editor-and-author-mode.md`、`pwa-offline.md` 为真相源。

---

## 2. 代码落点

M1.C.02 补齐前端基础依赖与目录。React Query / Zustand 已由 transport 基座安装；query key、cursor 输入重建、QueryClient policy
与 UI-only store 统一由本节定义的数据边界实现，业务 feature 不再各建一套。

目标结构：

```text
apps/web/
├── app/
│   ├── providers.tsx                    # session-generation QueryClientProvider / 全局错误边界挂载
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
│           └── chapters/[chapterId]/page.tsx
└── src/
    ├── api/
    │   ├── client.ts                    # defineEndpoint + JSON/SSE transport + ApiError
    │   ├── csrf.ts                      # CSRF token 获取、登录 epoch 与内存缓存
    │   ├── errors.ts                    # 错误码到 zh-CN 文案常量
    │   ├── statuses.ts                  # 通用 status / stage 的保守展示基元
    │   ├── idempotency.ts               # 纯 idempotency key 生成，不持有操作生命周期
    │   ├── query-keys.ts                # React Query key 工厂
    │   ├── query-options.ts             # cursor queryKey + pageParam → typed request
    │   ├── query-policy.ts              # QueryClient stale/gc/retry defaults
    │   ├── query-cache.ts               # 精确 invalidation/remove 基元
    │   ├── session-query-client.ts      # session generation client identity 轮换 owner
    │   ├── transport-errors.ts          # pre-response network nominal error
    │   └── sse.ts                       # transport-neutral SSE framing + typed event parser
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

| 路由                                         | M1 用途                | 数据依赖                                                                                             | 说明                                                                      |
| -------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `/`                                          | 应用入口               | `GET /api/v1/auth/me`                                                                                | 已登录跳 `/projects`；未登录跳 `/login`。不做营销页。                     |
| `/login`                                     | dev-only 登录          | `/api/auth/*`                                                                                        | 只服务 M1 dev credentials；生产登录 provider 后续替换。                   |
| `/projects`                                  | 项目列表 + 创建项目    | `GET/POST /api/v1/projects`                                                                          | 空状态直接给创建入口；创建成功跳项目工作台。                              |
| `/projects/[projectId]`                      | 项目默认入口           | `GET /api/v1/projects/{id}`                                                                          | 默认跳 `/inspiration`。跨租户 / 删除项目按 404 显示。                     |
| `/projects/[projectId]/inspiration`          | Director 对话          | Director messages / send API                                                                         | M1 主入口；阶段推进按钮在这里出现。                                       |
| `/projects/[projectId]/outline`              | 简化大纲               | Outline GET/create/PATCH/delete commands                                                             | 空树、根/子节点创建、字段编辑、数字排序与叶子 soft-delete；复杂拖拽后移。 |
| `/projects/[projectId]/rules`                | 章节规则 / 细纲        | Rules API                                                                                            | M1 为列表 + 详情表单，不做高级规则编辑器。                                |
| `/projects/[projectId]/chapters`             | 章节列表               | Chapters list / create                                                                               | 支持创建章节与进入章节详情。                                              |
| `/projects/[projectId]/chapters/[chapterId]` | 章节生成 / 审阅 / 版本 | Chapter detail / draft read-save-discard / generate / review / review-decisions / publish / versions | Writer SSE、Reviewer textual、用户最终决策与作者三层草稿的主 UI。         |

M1 必须隐藏或不注册的入口：Settings、KNOWLEDGE_GRAPH、IMPORT_ANALYSIS、Stylist、billing、admin、用户中心、完整移动端工作台。
`/projects/[projectId]/settings` 在 M1 固定不注册，直接访问返回 404，不渲染空白页、“敬请期待”或临时表单；Project PATCH API
继续保留，#180 后续按已确认字段重新引入 route/navigation。其它未实现阶段 URL 返回 404 或跳回项目工作台。

---

## 4. 页面壳与模块边界

### 4.1 全局壳

- `providers.tsx` 初始化 session-scoped QueryClient owner 与 keyed provider、全局错误边界、开发环境 React Query
  Devtools（可选）。QueryClient 不是跨账号复用的 browser-realm singleton。
- `AuthGate` 只消费 `GET /api/v1/auth/me` 结果，不解析 cookie。
- `WorkspaceShell` 负责左侧导航、顶部项目状态、阶段提示、主内容插槽。
- 页面第一屏必须是可操作工作台，不做 hero、宣传卡片或说明页。

### 4.2 模块划分

| 模块        | 负责                                                          | 不负责                                               |
| ----------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| `auth`      | dev credentials 登录、登出、`auth/me` query、session 过期跳转 | 密码注册、邮箱验证、OAuth provider 选择              |
| `projects`  | M1 项目列表与创建                                             | 项目设置更新（#180）、Gitea 仓库细节展示、模板编辑器 |
| `workspace` | 工作台 shell、阶段导航、项目状态提示                          | 具体业务表单                                         |
| `director`  | 消息列表、输入框、同步 / 流式 Director 回复、推进阶段按钮     | 大纲 / 规则的持久化编辑                              |
| `outline`   | 大纲树读写、字段级 PATCH、409 reload                          | 复杂拖拽树编辑、自动合并                             |
| `rules`     | 章节细纲 / 写作规则列表与表单                                 | Stylist 完整风格系统                                 |
| `chapters`  | 章节列表、生成、审核、版本、作者编辑入口                      | TipTap 内部规则、PWA 同步队列                        |

跨模块只能通过 typed feature API、query key、显式 props 或 URL 参数通信。每个 feature 的 `api.ts` 在本模块内声明 endpoint
definition 并封装 typed wrapper；组件 / page 不能直接调用通用 client，feature hook 也不能绕过 wrapper 手写 `fetch`。禁止模块
互相读取对方的 React Query cache 内部结构，也禁止把服务端实体复制进 Zustand。

---

## 5. API Client 契约

### 5.1 Endpoint definition 与两条传输入口

组件和 feature hook 不直接调用 `fetch`。`src/api/client.ts` 提供 `defineEndpoint()`、`requestJson()` 与 `openSse()`；endpoint
definition 与对应 typed wrapper 放在消费它的 feature `api.ts`，不建立一个由 M1.C.02 预先枚举所有业务接口的中央注册表。

每个 endpoint definition 同时固定 method、path builder、请求 schema、JSON response / SSE event schema 与下列策略；SSE endpoint
还必须固定 `sseFramingLimits { maxLineBytes, maxEventDataBytes, maxDataLines }`，由 `openSse()` 连同 stream/schema 原样交给 parser。
策略和 limits 都不能从 HTTP method、schema 或调用现场猜测：

```typescript
interface EndpointPolicy {
  csrf: "required" | "none";
  idempotency: "required" | "forbidden";
  response: "json" | "sse";
}

interface SseFramingLimits {
  maxLineBytes: number;
  maxEventDataBytes: number;
  maxDataLines: number;
}

interface RequestContext {
  traceId: string;
  signal?: AbortSignal;
}

interface OperationIdentity extends RequestContext {
  idempotencyKey: string;
}
```

`idempotency: "required"` 的 wrapper 在类型上必收 `OperationIdentity`；`forbidden` 的 wrapper 不暴露 key 参数。CSRF token 从不
暴露给 feature。`requestJson()` 只接受 `response: "json"`，负责请求 / 成功 envelope / 错误 envelope schema；`openSse()` 只接受
`response: "sse"`，负责请求 schema、headers、非 2xx JSON → `ApiError`、成功 `Content-Type` 校验，并把成功 byte stream 交给
`src/api/sse.ts`。response kind、幂等策略或调用参数矛盾时必须在发请求前 fail loud。

规则：

- 浏览器只请求以 `/api/` 开头的同源相对路径，API client 拒绝绝对 URL、scheme-relative URL 与其它前缀；feature/page
  不读取或拼接 API host。这样 session cookie、CSRF cookie 和 Writer SSE 都共享当前页面 origin，不引入 credentialed CORS。
- 本地开发与 Playwright 由 Next.js rewrite 把 `/api/:path*` 原样代理到 server-only `WEB_API_PROXY_TARGET`；该配置不得使用
  `NEXT_PUBLIC_*` 或注入浏览器 bundle。target 必须在 Web 启动边界校验为不含 credentials/query/fragment 的 `http(s)` origin；
  dev/test 缺省为 `http://127.0.0.1:3002`，显式配置非法时 fail loud，不回退到浏览器直连 API。
- 生产浏览器仍只访问同源 `/api/*`，由 Caddy 分流到 API；Web 容器与 Caddy 根路径启用不属于 M1.C 的部署范围。Hono API
  继续不启用 CORS，不能为绕过本地代理故障临时放宽跨域。
- `credentials: "include"` 固定开启，让浏览器带后端自管的 session cookie。
- `X-Trace-Id` 每次用户操作由 feature hook 生成一次，并传给该操作产生的 API / SSE；没有用户操作上下文的普通读取才允许
  client 兜底生成。client 不能在 same-key 对账时替换上层传入的 trace。
- 所有非 GET / HEAD 的 `/api/v1/*` 写请求由 endpoint 明示 `csrf: "required"`，client 先取 CSRF 再带
  `X-CSRF-Token`；`/api/auth/*` 明示 `none`。调用方不能自己传 token 或按 method 猜策略。
- 只有逐接口契约明确要求持久幂等的命令由 mutation hook 生成 `Idempotency-Key`；同一次用户操作重试复用同一个 key，
  不在每次 retry 重新生成。revision-guarded `outline/rule PATCH` 与高频 draft PATCH 不带 key，未知结果先 refetch/current
  对账；`src/api/idempotency.ts` 只提供 scope 格式校验和纯 key 生成，API client 不生成、不保存、不替换操作身份。其 scope 类型
  必须直接消费 `@narrative-maestro/shared` 的 `OperationType`，不得在 Web 重建字符串 union、接收任意 string 或为新 endpoint
  顺手扩展 shared 闭集；全局 ABI owner 见 `../backend/data/repository-and-transaction-contract.md §8`。
- `chapter.review` key 由后端 `review.auto_requested.event_id` 派生，浏览器没有 review mutation，也不得让通用 idempotency helper
  为自动审核生成 key；页面只消费 `ChapterResource.auto_review`。
- 请求 body 禁止包含 `tenant_id` / `user_id`；这两个字段只来自服务端 session。
- cursor 是不透明字符串，前端只保存和原样传回，不解析。
- API client 不做通用网络 retry，`openSse()` 在成功握手后也不自动 reconnect / replay。query retry、mutation 未知结果与
  Writer same-key 对账分别由 §6 和对应 feature contract 持有，不能在 transport 层形成第二套重试状态机。

### 5.2 CSRF 生命周期

#### 恢复时保留认证动作（#348）

仅升级新写入的退出中标记为 `{version:2, epoch_id, phase:"transitioning", kind:"logout", reason:"logout"|"session_expired"}`。不变更存储键、登录中和稳定态格式，不存用户、令牌或书稿。仍由同源 [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) 串行交接。持有者在恢复及提交时核对版本、轮次、状态和原因。未知版本、畸形组合或原因被替换均停止。旧页面遇到新版不猜测。

- 被动失效在原页、刷新、另开页和 Worker 重建后都只显示「重新核对登录」。本人重试仅查 `auth/me`，有效则恢复，经核实未登录则进入匿名页，网络失败仍待核。不得调用注销、撤销作品授权或重放凭据。
- 主动退出只有在原通道和登录引用仍有效、业务结果未明时允许原轮次继续。连接或响应体读取失败后停止续发，提示重开并核对授权。旧版退出中标记无法区分原因，明确提示可能收回作品授权，只有本人明确选择退出才能发注销，禁止按默认选项替本人决定。工作台丢失原绑定不能借新登录补办，提示从托盘重开核验。已收到的同轮成功回执仍可复用。

`src/api/csrf.ts` 维护内存缓存：

1. 第一次写操作前调用 `GET /api/auth/csrf`。
2. token 只存在内存，不写 localStorage / IndexedDB。
3. 收到 `auth.csrf_invalid` 时先确认调用捕获的内存 generation 与持久 `auth_epoch` 都未变化；只有稳定同 epoch 才清缓存、重新取
   一次 token 并重试同一写请求。epoch 已变化则直接本地取消，绝不 refresh/replay。
4. 第二次仍失败则把 `ApiError` 抛给页面层显示。
5. login/logout **发请求前**把 `localStorage` 的 `nm.auth_epoch` 写为新的 `transitioning` marker，与当前内存 generation 一起推进，清空旧 token，并 abort 旧
   generation 的 CSRF load 与除 `/api/auth/*` lifecycle 外的在途请求；新登录 epoch 再按第 1 步读取服务端已经轮换的 token。

第 3 步是 client 唯一透明 replay：重放必须复用相同 body、trace 与已有 Idempotency-Key。后端在 CSRF 失败时尚未进入 parse /
service / 幂等保护区，因此这不是通用 mutation retry 的例外入口；网络错误、timeout 或结果未知不能借此分支自动重放。
CSRF cache、共享中的 loader 与所有非 auth-lifecycle transport continuation 都必须持有同一 generation lease，并在每个异步
边界后同时校验内存 generation 与持久 `nm.auth_epoch`；marker 是 strict union：
`{ version:1, epoch_id:UUIDv7, phase:'settled' } | { version:1, epoch_id:UUIDv7, phase:'transitioning', kind:'login'|'logout' } | {version:2, epoch_id:UUIDv7, phase:'transitioning', kind:'logout', reason:'logout'|'session_expired'}`，
settled 禁止 kind、transitioning 必带 kind，且不保存 session/CSRF、用户、tenant 或正文。只有 auth/me 对账完成且 storage 中仍是同一 `epoch_id`，发起方
才可把 phase 从 transitioning 改为 settled，旧 transition 的迟到完成不得覆盖新 marker。同源其他 tab 写入后由 `storage` 事件即时
失效当前页；非 owner tab 在 transitioning 期间持续遮罩且不 reload/auth-me，owner 只能持动态 capability 走精确 lifecycle/auth-me
控制面，settled 后其他 tab 才 reload；休眠页在 `focus/pageshow` 与 continuation 回来时
补检。generation 变化或 phase 非 settled 时，旧
load 不得回写 cache，旧请求不得刷新 / replay，GET/SSE 也不得把迟到数据交付给新页面状态。
该路径以本地
`CsrfSessionEpochChangedError` 收敛，不伪装成后端 `ApiError`。

`src/api/auth-epoch.ts` 是 marker、generation、AbortSignal、admission 与 transition ownership 的唯一 owner；`csrf.ts` 只消费 lease。
同源两把 Web Lock 固定顺序：`nm.auth_epoch.transition.v1` 由 login/logout 全程 exclusive 持有以保证跨 tab 单 owner；owner 先写
transitioning marker/abort 旧 lease，再对 `nm.auth_epoch.cookie.v1` 取 exclusive barrier，等待持该锁 shared 模式的 CSRF cookie load
真实 settle 后，才执行 lifecycle + auth/me reconcile。不能先等 cookie lock 再写 marker，否则旧 loader 无法收到 abort 而死锁。普通 GET/SSE 不持长锁，只受 marker/signal
fence，避免 logout 被长流卡死。Storage/Web Locks 不可用、marker 缺失（非首次初始化）或损坏时 fail closed；BroadcastChannel 可选，
只作低延迟唤醒，正确性来自 storage 回读。外部 settled marker 也不能被旧页面静默采纳为新 lease，必须走 stale/reload。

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
  blockedTerms?: readonly ContentSafetyBlockedTerm[];
  blockedTermsTruncated?: boolean;
}
```

页面层只按 `errorCode` 查 `src/api/errors.ts` 的 zh-CN 常量；API 层、data hook 和 service hook 不拼用户可见中文。
`blockedTerms / blockedTermsTruncated` 只在 `content_safety.blocked / content_safety.revert_blocked` 成对存在，必须取专用 shared schema
校验后的 `blocked_terms / blocked_terms_truncated`，供编辑器高亮、定位并提示“仅展示首批结果”；不得塞回只允许标量的 `params`，
也不得在校验后丢弃。真实 `blocked_terms_count / severity` 继续从已校验 params 读取。

---

## 6. React Query 契约

### 6.1 Query key 工厂

所有 key 由 `src/api/query-keys.ts` 生成，禁止组件内手写数组。

```typescript
interface CanonicalRuleListFilters {
  chapter_number: number | null;
  volume_id: string | null;
}

function canonicalizeRuleListFilters(filters: RuleListFilters = {}): CanonicalRuleListFilters {
  const parsed = RuleListFiltersSchema.parse(filters);
  return {
    chapter_number: parsed.chapter_number ?? null,
    volume_id: parsed.volume_id ?? null
  };
}

const ruleListRootKey = (projectId: string) => ["rules", "list", projectId] as const;
const chapterDetailRootKey = (chapterId: string) => ["chapters", "detail", chapterId] as const;

export const qk = {
  authMe: ["auth", "me"] as const,
  projects: () => ["projects", "list"] as const,
  project: (projectId: string) => ["projects", "detail", projectId] as const,
  directorMessages: (projectId: string) => ["director", "messages", projectId] as const,
  directorWorkspaceMessages: (projectId: string) => ["director", "workspace-messages", projectId] as const,
  directorInput: (projectId: string) => ["director", "input", projectId] as const,
  directorChapterInput: (projectId: string, chapterId: string) =>
    ["director", "input", projectId, chapterId] as const,
  outlineTree: (projectId: string) => ["outline", "tree", projectId] as const,
  // prefix only：用于失效同项目全部 Rule filter 变体，禁止拿它直接发 query。
  rulesRoot: ruleListRootKey,
  chapterRule: (projectId: string, chapterId: string) =>
    [...ruleListRootKey(projectId), "chapter", chapterId] as const,
  rules: (projectId: string, filters: RuleListFilters = {}) =>
    [...ruleListRootKey(projectId), canonicalizeRuleListFilters(filters)] as const,
  chapters: (projectId: string) => ["chapters", "list", projectId] as const,
  // prefix only：失效同一 chapter 的 metadata-only / include-content 两种响应，不直接发 query。
  chapterRoot: chapterDetailRootKey,
  chapter: (chapterId: string, includeContent: boolean) =>
    [...chapterDetailRootKey(chapterId), { include_content: includeContent }] as const,
  chapterDraft: (chapterId: string) => ["chapters", "draft", chapterId] as const,
  chapterVersions: (chapterId: string) => ["chapters", "versions", chapterId] as const,
  chapterVersionContent: (chapterId: string, sha: string) =>
    ["chapters", "versions", chapterId, sha] as const,
  chapterDiff: (chapterId: string, baseSha: string, headSha: string) =>
    ["chapters", "diff", chapterId, baseSha, headSha] as const
};
```

tenant 不进入 query key。tenant 是服务端 session 推导出的命名空间，不是前端可选择的维度；把 tenant 放进 key 会鼓励前端传 tenant，破坏 Auth 边界。

Rule list 的 `chapter_number / volume_id` 都会改变返回集合，必须进入完整 key；缺省 / `undefined` 统一规范成显式 `null`，使语义等价
输入共享缓存。key 内的 `null` 只表示“未筛选”，HTTP query 必须省略该字段，尤其缺 `volume_id` 表示所有卷，不能套用 Rule create
“缺省即默认卷”的语义。filter 必须先过 shared `RuleListFiltersSchema`；非法 chapter/UUID 在创建 query/fetch 前 fail loud。

Rule UI 使用 `useInfiniteQuery`，M1 页大小固定 `RULE_LIST_PAGE_SIZE = 20` 且不提供 page-size 控件，因此 `limit` 不进入 key；未来
允许调用方改变 limit 时，必须把规范化 limit 同步加入 key。cursor 也不进入 key，它是 `pageParam: string | null`：
`initialPageParam = null`，queryFn 把 null 映射为省略 cursor，`getNextPageParam` 原样返回 `next_cursor`。queryFn 必须从
`queryKey + pageParam` 完整重建 HTTP query，不得同时闭包捕获另一份 filters。切换 filter 生成新 key 并从 null cursor 开始；禁止
跨 filter 搬运旧 cursor，也不以 `keepPreviousData` 把旧集合冒充新筛选结果。

Chapter detail 的 `include_content` 会改变响应字段、Gitea 访问与错误集合，必须作为显式 boolean 进入完整 query key；调用方不得
依靠 default/closure 或让 false/true 共用 `qk.chapter(chapterId)`。基础详情固定
`qk.chapter(chapterId, false)`，Writer/Editor 的当前权威正文固定 `qk.chapter(chapterId, true)`；
`qk.chapterRoot(chapterId)` 只作 prefix invalidation。generate/publish/revert/review/draft 等导致当前详情变化的操作按各自契约
失效 root 下两种模式，metadata-only refetch 不得覆盖/清空 include-content cache。

### 6.2 缓存与失效

| 数据                   | 默认策略                                                                           | Mutation 成功后                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `authMe`               | stale 60s；401 不 retry                                                            | 登录成功、logout、session 过期都切换 session epoch并轮换整个 QueryClient identity、清 UI 状态；新 epoch 重新读取   |
| 项目列表               | stale 30s；固定 20 条、cursor 只进 infinite pageParam                              | create 不 optimistic 插行；success/same-key replay 后 invalidate list                                              |
| 项目详情               | stale 15s                                                                          | stage advance / patch 后 invalidate detail                                                                         |
| Director messages      | stale 10s；以 `client_message_id` 追加/对账 optimistic user message                | send 成功、HTTP abort 或未知网络结果后 invalidate messages                                                         |
| Director 输入草稿      | 同 session / 项目内存，跨视图交接；不持久化                                        | 确认本轮发送或用户清空后更新；session 轮换时清除                                                                   |
| 大纲                   | stale 15s                                                                          | create/PATCH/delete 不乐观改写 tree；成功或对账确认目标已达成后失效并重读当前项目的 `qk.outlineTree(projectId)`    |
| 规则                   | stale 15s；cursor 只进 infinite `pageParams`                                       | create/PATCH 不乐观改写任一分页 cache；成功或对账确认目标已达成后失效 `qk.rulesRoot(projectId)` 下全部 filter 变体 |
| 章节列表               | stale 15s；M1 固定 50 条、cursor 只进 infinite pageParam                           | create / generate done / review / decision / publish / revert 后按契约 invalidate 当前项目 list                    |
| 章节详情               | stale 15s；`include_content` 显式进入 key                                          | 详情变化时 prefix-invalidate `qk.chapterRoot(chapterId)` 下 false/true 两种模式；不得互相覆盖                      |
| L2 chapter draft       | 仅在获授权的草稿查看、编辑或确认期间保留在内存，浏览器 `gcTime` 有界，SSR 仅本请求 | save 后更新版本与来源，discard/publish 后核实清理结果，revert/decision 后重新校验，退出清内存                      |
| version content by sha | immutable；`staleTime: Infinity`                                                   | sha 内容不可变，不主动失效                                                                                         |

Retry 规则只作用于 query：只有 transport 在 `fetch` 自身尚未返回 HTTP `Response` 时包装的
`ApiPreResponseNetworkError` 最多重试 1 次；裸 `TypeError` 不能证明失败阶段，response body/schema/程序错误与任何已经转换成
`ApiError` 的 HTTP / 业务错误都不自动重试。mutation 全局固定 `retry: false + networkMode: "always"`：离线提交也必须立即进入
`mutationFn` 并结算为 feature 可见的 unknown/error，禁止由 TanStack 暂停后在 owner 卸载、重连时自动执行。feature 可按已确认业务契约
做 refetch、same-key replay 或由用户显式发起新操作，但不能把它伪装成 React Query / API client 的通用自动 retry。

有限 `gcTime` 只属于 browser cache policy。Next Client Component 也会参与首屏服务端预渲染，因此 SSR request-local
QueryClient 必须使用 `gcTime: Infinity`，不得为每个请求创建捕获 cache 的五分钟 timer；不能依赖服务端不存在的 effect cleanup。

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

| 状态         | UI 行为                                                                           |
| ------------ | --------------------------------------------------------------------------------- |
| loading      | 显示稳定尺寸 skeleton，不让导航或主区跳动                                         |
| empty        | 提供当前页面最自然的下一步，例如创建项目 / 创建章节                               |
| error        | 展示错误码映射文案 + `request_id` / `trace_id` 的短编号                           |
| unauthorized | 清理本地敏感 UI 状态，跳 `/login?next=currentPath`                                |
| conflict     | 展示服务端 `current` 与本地快照；动作必须按模块策略收口，禁止通用组件默认提供覆盖 |

### 8.2 错误码处理

| 错误码                            | 前端处理                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.session_expired`            | 清 query cache 中的 auth 状态，跳登录页；保留 `next`。                                                                                            |
| `auth.session_already_active`     | 只交 Auth feature 调一次 `auth/me` 恢复已有 session；不进通用 409 conflict UI，不重复 POST credentials。                                          |
| `auth.csrf_invalid`               | 仅持久 `auth_epoch` settled 且与请求 lease 相同时自动刷新 CSRF 并重试一次；epoch 变化则本地取消。                                                 |
| `request.validation_failed`       | 表单字段能定位则 inline；不能定位则页面顶部错误。                                                                                                 |
| `request.invalid_cursor`          | 停止自动翻页，显示“列表状态已失效，请刷新”。                                                                                                      |
| `*.not_found`                     | 对路由资源显示 404；对嵌套资源显示局部空态。                                                                                                      |
| `*.revision_conflict`             | 打开 conflict dialog；M1 Outline / Rule 只允许查看/复制本地快照或明确加载服务端版本，不提供一键覆盖、自动 retry / merge。章节草稿走下方独立策略。 |
| `outline.has_children`            | 保留节点与本地表单，refetch tree 并提示先自底向上删除；不得改成级联确认。                                                                         |
| `chapter.draft_revision_conflict` | 暂停保存与发布，重读 Chapter 和 Draft，按[编辑器冲突流程](editor-and-author-mode.md)处理。                                                        |
| `chapter.draft_base_conflict`     | 区分原始依据未知与已变化，保留各方并引导显式处理。                                                                                                |
| `chapter.git_ref_conflict`        | 草稿保存或发布时版本已变，冻结输入，重读后由作者裁决。                                                                                            |
| `review.report_not_found`         | 不猜测或替换报告；refetch 章节详情，若仍不存在则隐藏决策按钮并显示报告已不可用。                                                                  |
| `review.report_stale`             | 当前正文或最新报告已变化；立即 refetch 章节详情，禁止用旧报告自动重试决策。                                                                       |
| `review.auto_request_not_found`   | 浏览器不应创建该请求；refetch chapter/auto-review 状态并上报契约损坏，不生成新 review key。                                                       |
| `review.intent_requires_review`   | 当前 Rule/创作意图基线有新 revision；强制开启“保存后重新审核”，refetch Rule 后由用户再次确认 L3 操作。                                            |
| `director.turn_in_progress`       | 当前主 turn 尚未完成；移除未落库 optimistic 项，refetch 后由用户显式重试，不能自动循环。                                                          |
| `director.turn_superseded`        | 当前回复已被后到消息或阶段推进 fence 掉；refetch 主会话/项目，不用原 key 自动重试。                                                               |
| `director.message_id_conflict`    | 本地消息身份与服务端冲突；refetch 对账并上报，不覆盖既有消息。                                                                                    |
| `quota.*`                         | 阻塞新 LLM 操作，显示配额已达上限（日 token / 项目月成本）；M1 不跳 billing 页。                                                                  |
| `llm.gateway_circuit_tripped`     | 普通熔断显示稍后重试且不自动循环；`params.scope='task'` 时先 refetch 章节，用户再次生成必须使用新幂等 key。                                       |

### 8.3 状态枚举处理

前端必须把 HTTP status、API `error_code` 和业务 `status` 分开处理：

- HTTP status 只决定 fetch 分支。
- `error_code` 只决定失败文案和是否可重试。
- `ProjectResource.status`、`ChapterResource.status`、`draft_substate`、SSE `stage` / `completion_status` 决定按钮可用性、导航高亮和进度 UI。
- 状态标签、按钮开关和阶段导航统一放在 `src/api/statuses.ts` 或对应 feature 的纯映射函数里；组件不得散写字符串判断。

---

## 9. SSE 消费契约

Writer generate 是 `POST` 并要求 `Accept: text/event-stream`、CSRF、Idempotency-Key，所以前端不能用原生 `EventSource` 消费它；`EventSource` 只适合 GET 且不能稳定携带这些写请求 header。M1 用 `fetch` + `ReadableStream` 解析 SSE。

同源代理必须透明保留 method/body、cookie/`Set-Cookie`、`Accept` / `Content-Type`、CSRF、trace 与 idempotency headers，
包括 Director 失败重放的 `X-Director-Idempotency-Status` 响应头。
非 2xx JSON 错误仍交给 API client 转为 `ApiError`；只有成功的 `text/event-stream` 响应进入 SSE parser。代理不得把 Writer
流缓冲到 terminal 才一次返回；浏览器 abort 只关闭本地 reader / 下游订阅并释放相关资源，不能被 UI 描述成取消后台 Writer。

`src/api/sse.ts` 是纯 framing / typed parser，只负责：

- 从 `openSse()` 的成功 byte stream 做增量 UTF-8 decode，正确拼接跨 buffer 的行和 event。
- 逐行解析 `data: {...}`，忽略 comment / heartbeat，并用 endpoint event schema（M1 Writer 使用 shared SSE schema）把 JSON 收窄成
  typed chunk。
- 用 shared byte-level line framer 单遍处理输入，按 endpoint limits 在复制 / decode 前限制 line bytes，并在聚合 data 前限制 event bytes
  与 data line 数；超限归 `malformed_framing`。不得先完整 decode 巨型 source chunk、反复扫描已接受前缀或累积百万碎片对象。
- malformed framing、JSON、unknown event type 或不完整的尾部 event fail loud；async generator 即使停在 `yield` 且 consumer 不再
  `next()/return()`，abort owner 也必须独立完成 listener removal 与 `cancel → await settle → release reader`。

它不理解 Writer UI state，不做 `sequence` / `usage_event_id` 去重，不更新 React Query，也不决定 retry / reconnect。

Writer stream reducer 消费 typed chunk，负责：

- 用 `sequence` 至多应用一次；`sequence <= lastSequence` 丢弃，gap 标记 `desynced` 并产生刷新提示 effect。
- 按 `usage_event_id` 去重多 attempt usage；本连接只要观察到 `usage`，`done.succeeded` 前就必须至少观察到一个
  `usage(attempt_status=succeeded)`。零 usage 只保留给不重放 usage 的 terminal success replay；`error` 只记录错误，业务终态仍只由
  `done` 决定。
- 驱动下方 UI state；terminal 后拒绝迟到语义 chunk，success replay 无 content 仍可收敛。
- 聚合 attempt-local content/thinking preview；逐 delta append 必须使用结构共享的持久分段或有界 batching，不得每次复制已接收的完整
  preview 前缀；presentation consumer 只能在 animation frame 等有界批次消费新 tail 或 materialize，禁止逐 delta 重新展开完整
  preview。failed/cancelled 时标记不可持久化，成功时只产生 durable refetch effect。
- 区分服务端 `done.cancelled` 与本地 abort；本地 abort 只产生 reconcile/refetch effect，不伪造服务端 cancelled/completed。
- stream 在没有 `done` 时结束属于结果未知，只产生 reconcile effect，绝不能由 parser close 推导成功或失败终态。

reducer 保持纯函数，不直接操作 query cache、L1/L2 或路由。Writer feature hook 冻结操作身份，串起
`openSse → parseSse → reduceWriterStream`，再消费 effect 执行 invalidate/refetch 和页面提示；因此 parser、reducer 与业务 hook
可以分别给出独立验收证据。

Writer UI 状态机：

```text
idle -> connecting -> streaming -> committing_git -> updating_chapter -> completed
                         |                 |                |
                         +---------------> failed <----------+
```

M1 generate 动作矩阵：

| Chapter 状态                                   | UI 动作                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `BACKLOG`                                      | 无工作稿时显示“生成章节”，以当前 chapter revision + 用户选择的非空 Rule revision 创建新 `chapter.generate` key/task。  |
| `REVISING`                                     | 无工作稿时可“按本章安排重新生成”。作者也可直接手改。                                                                   |
| `DRAFTING.paused`                              | 无工作稿时显示“重新生成”，使用当前 durable Chapter/Rule 基线创建新 key/task；文案不得写“继续/恢复”，也不带入旧 chunk。 |
| `DRAFTING.streaming`                           | 只显示进度与“停止接收”；generate 禁用，停止接收仅 abort 本地 reader。                                                  |
| `REVIEWING / USER_REVIEW / APPROVED / BLOCKED` | 不显示 generate；分别走审核、用户决策、终态或上游修复入口。                                                            |

一次 generate 点击冻结 `chapter_revision + rule_id + rule_revision + model_override=null`、`chapter.generate:<uuidv7>`、
trace 与完整 body。BACKLOG、REVISING 与已知 `DRAFTING.paused` 的每次明确点击都是新 operation；点击后 Rule/current Chapter
变化不能替换冻结 body，同 key + 新 body 必须在客户端出站前 fail loud。DRAFTING.streaming、审核态、用户终态和 unknown
status 全部关闭 generate。

每个 logical operation 同时最多一个 SSE reader/controller。成功握手后 feature 只串
`openSse → #170 parser → #190 reducer`；首个合法 chunk 冻结 task identity，后续 chunk 的 task/chapter/trace 必须一致，
错流 fail loud。controller 只消费 reducer state/effects，不在 callback 重写 sequence/usage/terminal 语义；unmount/新 operation
先 stop-admit、abort旧 reader、移除 listener并阻止迟到 effect 修改新页面。成功 SSE 不自动 reconnect。

HTTP abort、无 `done` EOF、`request.idempotency_in_progress` 与结果未知走 Writer 专属 bounded reconcile：

1. immediate metadata-only GET，随后按 `1s / 2s / 4s / 8s / 15s` 调度；之后每 15 秒一次，单个窗口累计最多 5 分钟。
2. 每轮必须 GET `qk.chapter(chapterId,false)` first。仍为 `DRAFTING.streaming` 时只继续 GET，不发送必然 in-progress 的 POST。
3. 已离开 streaming 或仍停在原可生成状态时，才以冻结的 same-key、same-body POST reclaim/replay；processing 回当前窗口，
   成功握手交回 stream controller，明确 terminal 交 settlement。
4. 5 分钟耗尽进入稳定 `outcome_unknown` 并清 timer；“继续对账”重启同样窗口，仍复用原 identity且不得开放新 generate。

“停止接收”只把 local-abort 输入交 reducer并关闭本地 reader，不调用后端取消、不写 paused；服务端继续 provider、计量和落盘。
硬刷新/进程重载不持久化 operation key或 partial preview：重进只读 Chapter durable 状态，若仍 streaming 只做有界 metadata GET，
不声称重新连接/续传旧 stream，也不新建浏览器持久 operation ledger。

流式 content 只存在于当前 attempt preview；thinking chunk 可供 reducer/诊断判断阶段，但普通用户界面不得渲染原始
`thinking.text`，只显示“思考/生成中”等 progress，避免暴露模型内部推理或潜在 prompt 内容。失败/cancelled/content-safety
blocked 时 preview 不得写编辑器、React Query正式正文或L1/L2，刷新后继续显示此前 durable Git版本。

`done.succeeded` 或 same-key success replay 是 Writer operation 的精确成功证据；success replay 只含
`progress(completed)+done.succeeded` 也必须成立。settlement先校验 done chapter/revision/git/task身份，再
prefix-invalidate `qk.chapterRoot(chapterId)` false/true、chapter list与versions，并读取
`qk.chapter(chapterId,true)` 的当前权威正文；preview永不作为正文payload。

durable refetch不能强制当前仍停在REVIEWING：AutoReviewer可能已推进到USER_REVIEW，另一tab也可能继续到后续合法状态。
current与done同revision时git_ref必须一致；current revision高于done视为并发后续演进，只展示current、绝不让旧Writer结果回写；
current revision低于done则继续refetch，持续矛盾fail loud。同revision匹配时可见
`REVIEWING + auto_review.source=writer_generated`；若已进入USER_REVIEW或更后状态，以latest_review/当前状态为权威，不因
auto request已settled/省略而伪报Writer失败。

Director M1 不进入本节 SSE parser：请求固定 `response_mode:'sync'`，成功后以返回的完整 user/director 消息按 ID
upsert，并 invalidate `directorMessages`。provider stream 只在服务端内部消费，前端 schema 不含 `stream_url`；收到
`mode:'stream'` 必须视为响应契约损坏，不能尝试兼容。

---

## 10. 页面级契约

### 10.1 Auth / Login

- `/login` 只显示 dev credentials 登录表单。
- Auth feature 把 `/`、`/login`、AuthGate、dev login、logout 与 `auth.session_expired` 统一为 session epoch 状态机；
  同一 origin 同时只允许一个账号，同一时刻最多一个跨 tab login/logout transition。页面和业务 query 只能在 `auth/me` 已确认当前
  user + tenant 后渲染，不解析 cookie。
- M1 不支持登录态账号热切换：已认证访问 `/login` 直接回当前应用；过期表单或直接调用 dev-login 若携带有效 session，服务端返回
  `auth.session_already_active` 且不改 cookie，前端只做一次 `auth/me` 对账。切换账号必须严格执行全局 logout → 所有 tab
  anonymous/stale_session → 再 login，新账号不得继承旧操作或页面内存。
- 本页主动退出须先让编辑器核实最新修改可恢复，或取得本人对未保全部分的明确处置。取消时不进入 transitioning，不发 logout。
  被动失效及另一页已经启动的退出立即隔离，最后一次本地备份失败也要清内存并提示风险。认证锁不等待章节锁。
- Auth feature 用 `nm.auth_epoch` 持久 marker 协调 tab。每次 login/logout 在 fetch 前写新的 transitioning epoch；本 tab同步失效，其他 tab 的
  `storage` handler 立即遮住旧 UI、关闭业务 admission、abort 请求/SSE/CSRF、先 checkpoint 可恢复 L1，再清 Query/Zustand/内存 L2
  与 token，但在 marker settled 前不 reload 成旧 cookie 对应页面。发起方完成 auth/me 后以 epoch_id 条件提交 settled，其他 tab 才
  reload。登录结果未知时可用 auth/me 收敛实际登录态。退出结果未知时保持 transitioning/logout_pending，按持久原因恢复。
  `storage` 事件不承担唯一正确性：所有 transport continuation、`focus`、`pageshow` 都回读 marker。
- transition 在同源 transition lock 的 exclusive ownership 内覆盖 cookie barrier、lifecycle fetch 与 auth/me；login unknown 可在同 transition 内对账后 settled，
  退出结果未知时保留原标记。owner 崩溃后页面不得自行改写 settled。登录与过期只核对 auth/me，主动退出只续办原轮次，旧版须本人确认。
  并发 transition 的败方必须在任何 auth HTTP 前 fail closed。
- 登录 POST 成功或网络结果未知时都不能直接把表单响应当成应用登录态：先清旧内存 CSRF token，再调用
  `GET /api/v1/auth/me` 对账。读到有效 user/tenant 才建立新 epoch并跳 `next` 或 `/projects`；401 则回到可重试表单，
  不盲目再次 POST credentials 生成额外 session。明确凭证/provider 失败不得清除另一个仍有效 epoch 的缓存或伪造跳转。
- 每次成功 login/logout/session-expired 都在显示下一页面前轮换上一 epoch 的整个 QueryClient identity，并以 generation key
  remount provider 子树，同时清 Zustand 敏感 UI 与内存 L2 draft；`QueryClient.clear()` 只用于释放退休 client 的 cache/timer，
  不能充当 session isolation。旧 observer 或迟到 mutation callback 即使继续运行也只能访问永久退休的 client，绝不能回填新
  epoch。该轮换排在原持有者最后一次同步本地备份尝试之后。不得只 invalidate `authMe` 后让
  project/chapter/rule 正文短暂暴露给下一用户。L1 作者草稿继续按编辑器版本围栏保留，不在本项无条件删除或跨账号自动恢复。
  持有 auth transition capability 的 controller 必须位于 keyed QueryClientProvider 子树之外、session owner context 之内，不能在
  轮换时把负责完成 auth/me/settled 的自身一起卸载；普通 page/feature 不得直接推进 QueryClient generation。
- logout 请求期间先关闭业务写入口；明确 2xx 或 session-expired 后清内存并跳登录。网络结果未知时保持阻塞
  `logout_pending`，不重新展示缓存工作台；“继续退出”可重放无 body 的幂等 logout，不能把断线当作已结束服务端 session。
- `next` 只接受站内绝对 path：必须以单个 `/` 开头，拒绝 `//`、scheme、host、反斜线与控制字符；非法值回退
  `/projects`。session 过期只保存当前站内 path，不把外部输入原样带入登录后导航。
- 生产环境如果 dev provider 被禁用，显示稳定错误，不暴露内部配置。

### 10.2 Projects

- 项目列表只使用 `qk.projects()` 与 fixed `PROJECT_LIST_PAGE_SIZE=20` 的 infinite query；cursor 只走 pageParam，
  `initialPageParam=null`，next_cursor 原样传回。M1 不提供 status/page-size filter、虚拟列表或 tenant key；只显示“加载更多”。
- Project `updated_at` 是绝对时间戳；项目卡的日历日期必须显式按当前 authenticated session 的
  `auth/me.user.timezone`（IANA）投影，不得截取 ISO wire 前缀或依赖浏览器 / SSR 宿主默认时区。`time[dateTime]` 保留原始 ISO instant。
  历史脏 timezone 无法构造 formatter 时回退 `users.timezone` 的既有默认值 `Asia/Shanghai`，但不得改写 wire timestamp。
- 创建项目表单只含 `title`、五个 shared `template_id`、`guidance_level`、`auto_advance`。M1 不发送
  `model_preferences/style_config`（不属于 `ProjectCreateRequest`）或 `monthly_cost_limit_microunits`（省略并使用服务端默认）；
  完整设置与成本入口由 #180 后续设计。普通 M1 项目的 `auto_advance` 仍不替代 Director 显式阶段推进。
- 一次 create 点击冻结 `project.create:<uuidv7>`、trace 与完整 body，禁用重复提交。网络 unknown、
  `request.idempotency_in_progress`、retryable `gitea.unavailable`，以及现有错误封套无法区分 retryable/final 的 `system.unknown`
  均保留原 identity；“继续创建”只允许 same-key、same-body，由服务端 replay/reclaim 裁决，前端不得生成新 identity 猜测终态。
  `project.title_conflict/template.not_found` 是已知失败，保留冻结的 canonical body 与 operation；raw 表单编辑期间继续持有该失败基线，
  只有完整 body 再次规范化后与失败 body 真实不同，才建立新操作、新 key。trim 等价编辑或字段改后还原不得绕过此门禁。
- Project create 不向 list cache optimistic 插行。明确 success/same-key replay 后 invalidate/refetch `qk.projects()`；active refetch 失败必须
  拒绝 invalidation promise 并进入独立 `refreshError`，不能被 TanStack 默认吞掉。页面再使用响应的精确 project ID 跳
  `/projects/{project_id}/inspiration`；失败、unknown 或只在 refetch 中看到同标题项目均不得猜成功跳转。
- M1 Projects UI 只做 list + create，不暴露 Project PATCH/delete/restore。后端 soft-delete API 保留；Settings danger zone 与
  delete unknown/确认策略进入 #180 设计门禁，restore 仍需未来独立后端/产品设计，不能把“软删除”描述成已有可恢复 UI。

### 10.3 Workspace Shell

> §10.3–10.6 保留 M1 已交付基线。[作者工作台](director-and-author.md)定义后续交互。
> 实施增量时以自然语言输入和对话预览取代下文的 JSON 文本框、内部状态导航及冲突对象直出。
> 保留原来的校验、冲突、对账与恢复协议。新增写作、审核、历史和取材以[接口 §10.1–10.6](../backend/api/m1-api-contract.md)及[作者编辑规范](editor-and-author-mode.md)为准。
> [外部助手 §3.1](director-and-author.md)与[接口 §10.7](../backend/api/m1-api-contract.md)限定 #348。本机网页使用站内会话分别管理书目、材料、历史和对话授权，按主会话序号展示已接受的问答与来源。待答问题按原轮核对，外部追问不走站内模型发送接口。读取建议和采纳保持分开。网页不持有 CLI 私密凭据。#525 按[多 Agent 署名增量](../backend/api/m1-api-contract.md#多-agent-署名增量)逐条映射声明，新共享委托中的名称标为自报，缺省及旧贡献无声明时显示外部助手。不可用当前连接或最后一条消息代填。切换账号、工作空间、作品、登出或访问失效时清空旧作品预览，迟到响应不得显示在新作品中。

> **M1b 串行审核。** 送审请求与审核占用分别展示。按[审核依据](../backend/agents/reviewer-spec.md#同书独占审核)标明稿件、抽取轮次和候选版本。作品忙时停其他角色入口，可查进度、停止任务或手改。抽取未完成时显示缺项，不循环重试。编辑后旧报告仅作历史。M1b 隐藏合并，M1c 才显示逐项决定。

> **#348 已确认设计。** 在现有分享和章节页面承载[任务与事实核对](director-and-author.md#核对外部创作结果)。按[工具与网页契约](../backend/api/m1-api-contract.md#外部写作工具契约)加载。只在作者打开、刷新或确认后回读，不在浏览器启动宿主。列表和详情按原章、稿件和提案版本区分，冲突后重新选择。M1 仍隐藏整页图谱和内置 Stylist 设置。

> #529、#541、#542 交互契约见[单书交接](../backend/api/m1-api-contract.md#单书交接和委托绑定)。新版读取按书共享请求 v3，按原登录、作品和授权区分缓存。配对预览只留在当前表单，确认使用已显示的原授权 ID。交接提交中保留原键和预期值。遇 `cli.handoff_changed` 重新查询并由本人核对，禁止改成最新 ID 自动重发。成功或未知结果均回读当前授权，再决定是否显示交接完成。新周期停发活动。替换、延长或结束后回读服务端结果。

#### 原站进入工作台（#599 已确认）

按照[原站认证增量](../backend/api/m1-api-contract.md#linux-原站认证增量599-已确认)，Linux 自部署原站默认显示「登录写作机」，使用邮箱与原站密码。首次使用分「受邀新建账号」和「激活已有账号」，明确凭据用途。成功后复用现有登录状态和跨页核对。不可根据 URL、浏览器存储或转发头切换到管理入口。生产模式的「账号管理」按原站资格单独显示，不依赖开发工具开关。Windows 只显示已有的跨机登录界面。表单关闭、身份切换、断线或响应过期时清除敏感输入，禁止自动重发。

#### 写作机账号管理

**M1a H06 #600 已确认。** 在 Linux 原站「设置」下将「账号管理」与「连接新电脑」分开。仅[有资格的管理员](../cross-cutting/security-boundary.md#写作机本机签发设置码)可见签发区。固定展示当前账号与工作空间，不允许输入其他邮箱。

| 状态               | 作者可见操作                                                                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未签发             | 点击「生成一次性设置码」，核对账号和空间后明确确认                                                                                                             |
| 签发成功           | 仅本次响应展示明文。码与本地截止时间分行，提示「仅用于首次设置密码，不会连接设备或分享作品」。不自动复制，不进通知。关闭、离开、换账号或空间、注销、到期后清空 |
| 已关闭或过期       | 只显示状态和截止时间。点击「重新生成」前说明旧码将失效，须再次确认                                                                                             |
| 已设密             | 显示「密码已设置」，引导直接登录，不能签发或重置密码                                                                                                           |
| 结果未明或页面过期 | 禁止连点和自动重发。重新查询状态。未拿到明文时由本人决定是否补发。切换身份后丢弃旧响应                                                                         |

Windows 只保留首次设密和日常登录。没有设置码时指向写作机管理员的「设置 → 账号管理」。区分设置码、设备配对码与兼容流程的作品分享码。补发不要求重新配对。

#### Windows 跨机工作台验收

**自动化增量（已确认）。** [E03、E04、E05](../cross-cutting/cross-machine-automation.md#分期验收矩阵)前置于组合签收。原站与 Windows 使用彼此独立的浏览器上下文。按账号分开，同一登录的两个标签共享同一上下文。重开、旧页竞争、另一作者、切换设备分别留证。必须实际点击页面、观察首段和最终状态、用新页面核对服务端已保存版本。大纲按层级、顺序和版本核实，正文逐段比对，审核绑定所读版本，恢复后同时检查历史仍在与当前稿内容。中断只能从已核实的检查点恢复，不得因选择器或浏览器失败重发写入。保留 H04 的两包零终端和真实浏览器对照。

**#348 M1a 体验已确认，本地网关已确认。** 配对后从托盘「打开工作台」进入 Windows 默认浏览器，直接使用同一套 Web 前端。「申请作品授权」另直达具体申请。两者使用[回环网关及 SSH 专用通道](../cross-cutting/security-boundary.md#windows-浏览器专用-web-入口)。作者未给 MCP 分享任何书时也能登录并编辑自己的作品。不得要求在 Linux 打开页面、抄作品码、运行命令或逐次确认连接。登录到期仅在 Windows 重新登录。

**本地浏览器会话。** 由同一临时来源下的活动页面共享 Worker。现有 `apps/web/src/api/client.ts` 采用 Cookie 凭据，已有登录切换协调与 fetch 流解析。保留原站传输，回环模式在统一请求层接入[独立会话适配](../backend/api/m1-api-contract.md#windows-浏览器跨机工作台)。逐项覆盖登录、CSRF 刷新、重试、注销、文件操作和 SSE，禁止部分入口绕过适配。Worker 只接受同源应用约定的操作，转发经筛选的响应和事件，不将登录引用交给组件。切账号、注销、换机和失联时停止旧请求并清空受限视图。重连先取无敏感内容的当前入口状态，重新验证身份和版本，再让本人决定如何处理未保存内容。旧页不得把草稿或登录请求自动发往重占端口的进程。

**失联判定与恢复（#348）。** 以 Worker 为共同发送关口。连接或响应体读取失败、网关确认失联，立即停止原代次的流及排队作业，清除引用和防伪证明，拒绝后续旧页面的自动保存、重新登录和重放。通知同一工作台的页面按已有隔离流程尽力保全草稿、遮住旧内容。提示从托盘重开新来源，再核实身份、版本和未明操作。不能确认已保存时明确提示。不得据此注销或收回单书委托。区分调用者取消、业务拒绝和连接失败，分享码 401、争锁 423 等不得使有效登录失效。原站 Cookie 登录不变。

- 同一来源的任一页面发起登录核验，须在放行下一项受限请求前确认核验结果。仅收到 200 不足以证明身份。登录核验响应不完整、JSON 损坏或不满足现有 `AuthMeResponseSchema` 时，旧页面也不得继续发稿。核验失败与明确未登录分开处理，后者保留正常登录入口，旧编辑不得借匿名引用发出。
- 验收时，确保第一项保存已经进入 Worker 队列，再让核验返回。第二项保存由原页在核验完成后发起。分别检查请求是否发出、携带何种引用以及服务端是否发生写入。身份核验成功时应正常放行。身份无法核实或已失效时，两项保存都应在发出前被拦截，服务端原稿保持不变。

**验收清单。** 以本节 §3 路由、`apps/web/app`、`apps/web/src/features` 和对应写作机路由为基线，锁定同一发布版本，对照本机和跨机的页面、动作、请求、持久化结果和实时行为。下表列最少检查，不代表实测已通过。签收时导出全部已交付作者功能逐项映射，漏项或跨机退化阻塞签收。尚未实现的功能记录版本和依据，不要求 M1b 角色、M1c 图谱合并、M2 完整图谱可视化提前交付。

| 现有入口        | Windows 实际操作与核对                                                                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 登录与作品管理  | 无单书授权时登录，列出本人作品、翻页、新建虚构作品、打开、返回再进入。跨空间同名书不可混淆。主动退出、自然失效、重新登录分别验                                                     |
| 灵感与 Director | 发送一条样书消息，核对回复与重开后的历史，满足前置后由本人推进阶段。失败、断线后不重复发送或计费                                                                                   |
| 大纲与章节规则  | 创建父子节点，编辑、保存、调整顺序、重开核对，删除测试叶子。查看与编辑规则，核对已有细纲及确认状态                                                                                 |
| 章节与正文      | 创建章节、编辑工作稿，等待服务端确认，核对版本与重开后的文字、段落。另一页面改写时展示冲突，未保存文本不可被覆盖。另验放弃修改与候选采纳                                           |
| 生成与实时更新  | 观察 Writer SSE 首段、中间进度、完成及错误，确认未被网关缓冲到末尾。中断时区分局部结果与已保存工作稿，重连查服务端状态。其他页面沿用原刷新、查询失效与回读机制，不假定均有推送     |
| 审核与版本      | 查看真实样书审核结果和对应稿件，记录作者决定，按现有条件发布。打开版本列表与历史正文，确认恢复测试版本，重开核对历史保留和当前正文。仅验现有 Web 审核能力                          |
| 外部助手        | 从托盘直达申请，拒绝一次、另笔批准只读一次，核对设备、账号空间、作品、材料、动作和截止。浏览器管理延长、结束，托盘回读、MCP 实际权限同步。核对旧版工作台功能和申请直达路径裁决一致 |

**断线与未保存内容。** 保存中断显示「未确认」，保留页面内存中的本地文本与原依据，禁止用空响应、迟到结果或重新加载静默覆盖。仅在原入口仍受控时保持原页面，重连后先核对实例、登记、账号、空间、作品与版本，按原操作号查明写入再允许继续。版本冲突由作者选择处理。流式请求遵循[现有 SSE 契约](#9-sse-消费契约)，不得凭断线自动再发生成。参考 [HTML 事件流](https://html.spec.whatwg.org/multipage/server-sent-events.html)，仅对已有续传契约使用事件游标。关闭页面前有未保存内容时明确提示风险，不承诺浏览器进程崩溃后恢复内存文本。

**通道生命周期。** 收至托盘保持工作台可用。主动退出或切换写作机前提示先保存，可取消。断网、锁屏或入口停止时冻结写入，已判定失联的旧页只能从托盘重开核验。端口占用或证书异常时不得把旧页改投其他来源。更换实例、身份、设备撤销后清除或隔离旧页面状态，禁止跨账号恢复、显示或发送旧稿。工作台、申请视图、MCP 和授权各自核实状态。关闭工作台不注销，退出托盘不结束授权。

**新增工作台。** 同时展示当前定稿、正在写的稿和送去检查的原件。重开按授权回读，分别核对目录、章节与稿件版本。使用原稿身份显示进度、停止和结果，不用章号或最后到达的报告推断。主动停止与结束本机等待分开。原请求已结束时保留结果。送审、停止和定稿的响应丢失，先按原操作查回，恢复焦点到选择的位置。失败不清手稿。

**恢复与取回。** 告诉作者哪些字已保存、哪些只在本机、可以做什么。单独提供“先自己改”和“按原稿再检查一次”，费用或执行未明先查，不能用新操作偷偷再发。历史预览、导出和阅读范围分别显示版本、未同步范围和未读部分。只展示安全查询编号和可执行说明。桌面及 390px 分别核对重开、另一窗竞争和权限收回。

- 左侧导航：INSPIRATION、OUTLINE、RULES、WRITING；M1 不显示 Settings，后续由 #180 恢复。
- 顶部显示项目标题、当前阶段、最近保存 / 生成状态。
- 左侧名称表示工作台模块，其中 WRITING 导航到 Chapters；点击 Rules / WRITING 只切 URL 与主内容，不写项目状态。
  M1 从 Director 推进到 OUTLINE 后，顶部阶段持续显示服务端返回的 OUTLINE，即使用户正在维护 Rule 或生成章节也不本地冒充
  RULES / WRITING。章节生产进度另由 `ChapterResource.status / draft_substate` 展示，不能拿章节状态覆盖项目状态。
- Settings、KNOWLEDGE_GRAPH、IMPORT_ANALYSIS、Stylist 在 M1 不显示；即使后端未来返回 feature flag，也必须等对应 spec / #180
  更新后再露出。Settings 直达 URL 固定 404，其它隐藏阶段按 §3 收敛。

### 10.4 Director

- 在章节编辑器发起讨论、起草、续写和改写时，共用本书主会话的发送和对账流程。保留原章、版本、动作和选段，
  以 `include_workspace=true` 读取并核对，独立分页缓存，避免把不带章节信息的普通历史或来源历史误认成委托回执。
  输入按本书、原章保留。本章显示已送出但未收到回复的问题，其他章的问题不在这里展示。结果未知时可继续核对或明确另开一轮。
- 消息列表按服务端 `sequence` 倒序分页，但 UI 展示为从旧到新；翻页加载更早消息。权威顺序不是客户端时间。
- `reply_to_message_id` 指向的 user 可能位于尚未加载的更早页；当前已加载集合中暂时找不到 target 时保留 unresolved ref，
  不按相邻位置配对、也不提前报损坏。只有 `hasNextPage=false` 且全历史耗尽后 target 仍缺失，或 role/task/reply 形状不一致，
  才进入 data-integrity fail-loud。
- 用户发送时生成一次 `client_message_id` 与 `Idempotency-Key`；optimistic user message 的 `id` 就是该
  `client_message_id`。成功响应或 GET refetch 必须按 `client_message_id` upsert/替换，不能 append 第二条；Director 回复
  按 `reply_to_message_id` 关联该 user，不能按数组相邻位置猜配对。
- 普通 API error 或浏览器 abort 后先 refetch：若同 `client_message_id` 不存在，说明正文未落库，可按错误语义移除或保留
  在输入框；若 user 已存在，optimistic 状态立即收敛为服务端行，不再创建另一条 user。配对 reply 已存在则完成；尚无
  reply 且原 key 仍是 retryable/processing 时，显式重试必须复用原 key、client ID 与 task，不生成新操作。
  Chat 自动清空草稿需本次同步响应确认该 user；只有历史 GET 时继续保留草稿供用户处理，因为 GET 不能证明消息属于本次 key。
  同 session 与项目的视图共用内存草稿，卸载或导航不能把尚未确认的输入清空；明确清空后的空值也须跨视图保留。
  自动清除时核对提交时的正文与当前输入，用户随后编辑的内容不能被旧响应抹去；session 轮换清空，整页刷新不承诺恢复。
- `request.idempotency_in_progress` 与未知 abort 采用有界 refetch/poll 对账；HTTP 断开不等于后端取消。只有服务端已返回
  failed-final，或用户明确发起一个新的 turn，才生成新的 key/client ID。终态错误可标红原 user，但“重试同一内容”不能
  在不辨认已落库消息的情况下盲目追加。
- 对错误码本身无法判定是否终态的 Director 消息 POST，有效错误响应携带服务端的
  `X-Director-Idempotency-Status: failed_final` 时，将该次同 key 重放作为持久失败的权威证据；
  缺头、未知头值及保护区外拒绝不能结算已有未知身份。先前已冻结的失败也可通过显式同 key 重放取得证明。
- 有界窗口开始立即 GET，之后按窗口开始后的累计 `5 / 11 / 19 / 29` 秒安排 GET，30 秒截止。
  同一窗口最多一轮在途；前一轮未结束时错过的时点不补发，轮次结束后只安排下一个尚未到达的时点。定时器因浏览器调度而晚到时，
  在截止前可执行一次；恢复执行时若已达截止时间，不再启动 GET 或 replay。每轮仍先 GET，任何 POST replay 均复用冻结的
  key/client ID/body。窗口耗尽时尚未结算的 turn 进入稳定 `outcome_unknown` 并清空 timer；用户点“继续对账”只重启同一
  bounded window，仍不得生成新 turn 身份。
- 同一 session `QueryClient` 与 project 共同持有一个 Director turn owner，
  同项目并存视图只订阅同一 owner；仅最后一个视图离开时才中止其本地请求、释放 timer/listener，并把尚未结算或发生完整性冲突的
  key、client ID、body、trace 与对账证据保留在该 session 的内存中，同时失效历史缓存。重挂载后恢复原状态；
  `outcome_unknown` / `retryable` 由用户显式继续原身份对账，冲突保持冻结。消息对已确认但 key 尚未结算时，
  状态可为 `succeeded` 且 `settlement: null`，仍保留身份供用户显式选择。期间不在后台自动重试，也不以空历史证明失败。
  同项目视图交接不得让旧视图的清理取消新视图；切换项目保持隔离，session 轮换则清除所有旧身份和证据。
  此方案不写持久存储，浏览器进程退出或整页刷新后的恢复仍不在 #219 范围内。
  历史展示合并当前及保留 turn 的已验证消息行（包括尚未加载目标的回复），即使分页缓存已回收且新 GET 失败也不丢失；
  与新分页矛盾时仍报告完整性错误。
- 页面提供停止本地等待的动作。停止 POST 等待不取消服务端任务，未确认身份进入原有对账路径；停止正在等待的历史读取后
  保留已有结局和用户草稿。完整性冲突冻结发送，但用户仍可显式、只读地刷新历史，刷新不得解除冻结。
- 用户显式开始新 turn 后，后续历史 GET 也须合并到同项目保留的旧 turn；发现消息对只确认消息存在，不能凭 GET
  推断旧幂等 key 的 POST 已结算。尚无 key 结局的旧身份及其消息证据仍须跨视图交接保留。
  用户可按保留 turn 的 key 显式继续原身份：`continueReconciliation(key?)` 不传 key 时沿用当前 turn，传 key 时选择
  对应的当前或保留 turn；同一 owner 有请求或窗口在途时不得切换。切换时保留原当前 turn 和证据；conflict 与已有
  POST 终态不可重放。继续 unknown 使用既有 bounded window，retryable 使用既有显式重试路径；均先 GET，再仅以原 key、
  client ID、body、trace 重放，用户显式选择未结算旧 key 时，即使 GET 已有消息对也可重放以确认该 key 的结局。
  项目已推进时禁止发送新消息，但仍允许显式继续已有身份，让服务端重放已冻结结局或裁决旧任务。
- “进入大纲阶段”必须是用户显式按钮，不由 Director 回复文本或 `auto_advance` 自动推进。前端在本地 main turn pending
  时禁用按钮，但仍以服务端共享 lease 的 `director.turn_in_progress` 为权威竞态保护；一次点击生成并复用同一
  `user_decision_id + Idempotency-Key`，HTTP 未知结果先 refetch project，不重复推进。
- Chat 向阶段按钮提供只读 `hasSuccessfulPair / mainTurnPending` 和同页挂载位，不在 Chat 中发送阶段命令。前者只认历史
  索引验证的完整 user/reply；后者包括当前与保留的未结算或冲突回合、正在进行的本地操作，以及最新权威 user 尚无已加载
  的配对回复。历史行不含 key，不能用同 ID 的失败结果推断该行已终结；更早的未配对 user 不应遮蔽后续已完成的消息对。
  最新未配对 user 不属于当前或保留的未结算身份时，普通发送保持禁用，只允许用户明确选择开始新 turn。
  最新 user 尚无配对回复且本地没有原回合身份时，只允许用户明确选择新一轮，不把普通发送当作旧回合已结束。

### 10.5 Outline / Rules

**作者看到的内容。** 按[作者工作台 §4](director-and-author.md#4-把创作问题交给作者)和[手改与采纳共用的数据路径](../backend/api/m1-api-contract.md#手改与采纳共用的数据路径)呈现。以下历史基线中的节点、Rule、版本号和完整对象只描述数据与操作协议。页面称“大纲段落”和“章节安排”。创建、编辑、冲突对比、复制和重试都用作者能读的文字。填写过的代码、引号和换行照原文保留。

- 大纲以标题、正文、上级段落和顺序表达结构。新段落沿用默认类型，补充数据默认留空，修改时不重写旧的补充数据。
- 章节安排按章号、卷名和本章细纲辨认。分卷从现有作品目录取得，创建时默认卷和筛选时全部卷分开表示。未能读取分卷时保留作者原选项，不能猜测卷名或用另一卷替代。创建章节时，同号安排须能辨认分卷才可点选。分卷暂不可用仍可重试，或不选安排直接写。
- 叙述要求和结尾各自用文字输入，沿用已有历史键。不能明确对应的项目提示保留原设置，其他项仍能保存。意图由现有创作意图编辑器维护，章节安排展示写下的用意。界面不要求填写、修改或解读数据对象。

- 大纲和规则的待确认创建按登录会话和项目保留表单、请求体、trace 与幂等键。最后一个对应视图离开时停止本地等待，返回后由用户显式继续确认。会话轮换时清理这些内存记录。
- Outline tree query 只使用 `qk.outlineTree(projectId)`；递归节点按服务端返回的 `children` 顺序展示，selection 只保存稳定 node ID，
  不把 `order_index` 当身份或在前端另造一套树缓存。项目切换不得沿用上一项目的节点或表单；refetch 后 selected ID 已不存在时
  清空 stale selection/form。
- Outline 空树显示显式“创建首个节点”，项目创建不预填模板节点。create 可选 parent，`order_index` 缺省时让服务端追加；
  一次点击冻结并复用 `outline.create:<uuidv7>`、trace 与 request body。网络结果未知时保留表单和 operation identity，禁止生成新
  key 或按 title/body 猜测已创建；用户继续确认只能 same-key、same-body replay。已知成功或 replay success 后以响应 ID 定位节点，
  再 invalidate/refetch 权威树，不向 cache 乐观插入临时节点。
  已确认排序冲突后，重读证明显式位置已空出，或留空时同级末尾仍可追加，才允许以原表单和新 key 手工创建。
- Outline create/PATCH 表单沿用 title/body/数字 `order_index` 与 metadata 的校验，非法 JSON、array 或非 object 值在发请求前拒绝。
- Outline PATCH 必须冻结 expected revision 与本次字段快照；M1 不允许改 `parent_id / node_type`，也不携 Idempotency-Key。字段 no-op
  采用服务端返回的同 revision。网络结果未知时先 refetch tree 对账：若节点 revision 已推进且冻结字段与 current 完全一致，则只
  收敛到该权威节点，不声称由哪次请求写入；若 revision 已推进但内容不同，则进入 reload-only conflict；若 revision 未推进，则
  保持 `outcome_unknown` 且不自动重发，只有用户查看对账结果后才能显式再次保存。节点消失或响应身份不符必须 fail loud。
- M1 排序只提供数字 `order_index`，该值是可重编号排序键，不是节点编号；上移/下移、拖拽、跨 parent move 与自动重排后移。
- 删除按钮仅对 UI 当前所见叶子开放，但服务端 `outline.has_children` 才是最终守卫；一次点击复用
  `outline.delete:<uuidv7>`、trace、revision 与 body。删除不从 cache 乐观抹节点：成功后 invalidate/refetch；网络结果未知时先
  refetch，目标已不在 active tree 即视为删除目标达成，目标仍存在则保留原 identity，继续确认只能 same-key、same-body replay。
  `outline.has_children` 必须保留节点/表单、refetch 并提示自底向上删除，不得伪造级联确认。
- 大纲和规则的结构化数据在创建和编辑时都须拒绝超出 JavaScript 安全整数范围的数字，避免发送已舍入的值。
- Outline 的 revision 409 必须冻结本次本地表单/命令快照以及该响应的服务端 `current`；旧表单进入 conflict 状态并禁用保存，
  不自动改用 current revision 重试。用户可查看/复制本地修改；只有明确点击“加载服务端版本”后，表单才替换成 current 并恢复
  编辑，随后用户手工重做修改、以 current revision 发起新的 PATCH。M1 不提供“一键用本地覆盖”、自动 rebase/merge、三方
  diff 或持久化冲突草稿；用户取消/稍后处理时保留内存快照，但仍禁止 stale PATCH/delete。“加载服务端版本”本身不发任何写
  请求；若冲突来自 delete，用户之后再次确认删除是基于 current revision 的新操作并生成新 key。章节 L2 草稿继续按编辑器三选项处理。
- Outline 三种 mutation 均以完整权威 tree refetch 收敛，不能由各 feature 分别维护 optimistic 树补丁；失效只命中当前项目的
  `qk.outlineTree(projectId)`，不得污染其它项目。
- #427 打开已存安排，可查看关联或从目录按标题、位置选择原章。必须在选择后取得章节版本，由作者再点一次确认，不能默认选中同号章。安排未保存先保存。未知结果只查关系，旧窗口冲突须重新选择。关联后可看当时细纲，目录变化仍按原章查回。
- Rule list 固定 20 条/页，按 project 和规范化 `chapter_number/volume_id` 复用 `qk.rules()`。cursor 只走 infinite pageParam。切换筛选时不展示旧 filter rows 冒充新结果。
- 已建章的 Writer、发布、回退和意图侧栏统一读 [本章安排](../backend/api/m1-api-contract.md#103-目录历史与采纳)，用同一项目根键下的 `qk.chapterRule(projectId, chapterId)`。先核对原章与作品，只有位置匹配才比卷和章号。关联后失效本项目原章查询。侧栏保存附原章 ID，归属变化时保留输入并要求重新核对，不把旧输入套到另一份安排。
- 外部助手授权的选择与确认均显示安排原位置的真实卷号、卷名、章号和版本，可预览本次会交出的梗概、叙述要求与结尾，不推测卷号或把新版本内容当成旧原文。
- Rule create 一次点击冻结 `rule.create:<uuidv7>`、trace 与 request body；unknown 保留表单/identity，继续确认只允许
  same-key、same-body replay，不能按 chapter/内容猜测由本请求创建。create 的 `volume_id` 省略/null 表示让服务端解析默认卷，
  但 list filter 的 null 表示不过滤并在 HTTP query 省略该字段，两种 null 语义必须走不同 builder。已知 success/replay 后采用响应
  的真实 volume/Rule ID 并 prefix-invalidate；`rule.chapter_conflict` 没有 `current`，保留表单、按卷和章号精确重查。默认卷以服务端解析的卷为准。旧回执没有卷且查询不唯一时禁止猜测，只有结果唯一才
  展示已有行，不得误入 revision conflict dialog。create 允许空 `detailed_outline`，但页面明确提示该 Rule 尚不能用于 Writer。
- Rules 页继续按完整字段保存。内部 `writing_constraints` 与 `hook_design` 使用 JSON object，非法 JSON、array/primitive、
  大小或 shared schema 不合法时零请求。二者在 PATCH 中都是完整字段替换，不是嵌套 merge；调用方必须从当前 Rule snapshot
  保留未编辑的受控 key，尤其不能在更新其它 hook 时擦除 `author_intents`。与当前 revision 逐字段相同的历史 intent 原样
  保留，包括已有摘要空白；新增或实际修改的 intent 仍按 shared 规则 trim，前后端共用目标规范化规则。
  处理完整钩子对象时，省略 `author_intents` 表示未编辑该字段，表单从当前版本带回该列表后再校验完整请求。
  显式提供列表时以输入为准，清空意图用空数组。若有既有意图 ID 被移除，保存前须确认，取消后保留输入且不写入。
  服务端仍完整替换 `hook_design`。
- 结构化 AuthorIntent 专用交互只有 #188 编辑器侧栏拥有：六类 kind 表单、related Outline picker、payoff 条件与 review-basis 提示
  不在 Rules 页复制。两处都直接消费 #181 的 shared
  `HookDesign/AuthorIntent` schema，不重建 DTO。
- Rule PATCH 冻结 Rule ID、expected revision 与本次三个可变字段，不带 Idempotency-Key。success/no-op 采用响应 Rule 后
  prefix-invalidate，不 optimistic patch 任一 filter page。网络结果未知时以当前 Rule 的精确 chapter/volume filter refetch：
  revision 已推进且冻结字段一致则收敛到权威 Rule；revision 已推进但内容不同则进入 Rule reload-only conflict；revision 未推进则
  保持 `outcome_unknown` 且不自动重发，只有用户查看对账结果后才能显式再次保存。Rule 消失/身份不符必须 fail loud。
- Rule revision 409 冻结本次完整本地表单以及该响应的 `current`，stale 保存持续禁用；复制/稍后处理不解冻，明确“加载服务端
  版本”只替换本地表单、零写请求，随后用户手工重做并以 current revision 发起新 PATCH。M1 不提供覆盖、自动 retry/rebase/merge、
  三方 diff 或持久化冲突草稿。
- 大纲和规则在手工加载 `current` 后，切换条目再返回不得退回树或列表中的旧 revision。
- Rule create、普通 PATCH 与 #188 author-intent PATCH 只有 success 或对账确认目标达成后才能 prefix-invalidate
  `qk.rulesRoot(projectId)` 的全部筛选缓存；不能只刷新当前 key，也不得命中其它项目。
- 规则页入缓存前核验游标链、筛选归属和行顺序。翻页和重读命令绑定发起视图的完整筛选。写入后遇到离线暂停时，精确章节筛选须等权威读取完成再结算待选择的规则 ID。
- 完整 Outline 数据模型已保留 parent/order/type/revision/soft-delete；未来 move/subtree/restore 使用新增命令，前端不得把
  当前 PATCH 或 delete 解释成永久能力上限。

### 10.6 Chapters / Writer / Reviewer

- Chapter list 只使用 `qk.chapters(projectId)` 与 fixed `CHAPTER_LIST_PAGE_SIZE=50` 的 infinite query；cursor 只走
  pageParam，按服务端 `chapter_number/id` 顺序展示。M1 不提供 status/volume/page-size filter、拖拽排序或虚拟列表；未来开放任一
  filter 时必须进入 query key。
- Chapter create 表单只含 `chapter_number/title` 与可选 Rule assertion，不提供独立 volume selector。未选 Rule 时发送
  `volume_id=null, rule_id=null` 让服务端使用真实默认卷；选中 #227 的精确 chapter Rule 时必须同时发送该 Rule 的真实
  `volume_id + id`，且 chapter_number 一致。Rule 只证明本次 create 输入有效，不是 `ChapterResource` 的长期绑定；Writer
  生成时仍独立冻结所选 Rule/revision。无 Rule 或空 detailed_outline 不阻止创建 BACKLOG，但 Writer 入口保持禁用并提示先补 Rule。
- 一次 Chapter create 冻结 `chapter.create:<uuidv7>`、trace 与 body；unknown/processing 只 same-key、same-body，不按
  chapter_number/refetch 结果猜测本请求成功。`chapter.number_conflict` 无 current，保留 form并 refetch list，不进入 revision
  dialog；`rule.not_found/volume.not_found` refetch Rule selector，不能自动替换 Rule/默认卷重放。结果确认前零 optimistic row；
  success/replay 后 invalidate list，由 Index 按响应精确 chapter ID 导航详情。
- Chapter base detail 固定 GET `include_content=false` 与 `qk.chapter(chapterId,false)`，不得访问 Gitea或把缺正文视为错误；
  Writer、Reviewer 和 Editor 的正文读取使用独立 `qk.chapter(chapterId,true)`。URL projectId 必须等于返回
  `ChapterResource.project_id`，同 tenant 下跨项目 chapter ID 也按 not-found 收敛并关闭全部 feature slot。
- 详情基座展示 `chapter_number`、title、status、draft_substate、revision、git_ref 是否存在、未发布草稿摘要；unknown/malformed
  status/substate fail closed。它只提供 Writer、AutoReview/Reviewer、Versions、Editor 的挂载槽，不复制各 feature 的按钮矩阵、
  polling、key、正文或 mutation。
- `generate` 按 §9 SSE 状态机与动作矩阵渲染；BACKLOG 首次生成、REVISING 完整重生成和 DRAFTING.paused 新任务均有明确
  入口，streaming/审核/终态禁用。成功后进入 REVIEWING，并以 `include_content=true` 刷新权威正文；已知失败后的 partial
  preview丢弃，未知结果按5分钟窗口只用原key对账；快速AutoReview或其它tab已推进时接受更高revision的合法current，不要求
  refetch瞬间仍为REVIEWING。
  流内 `rule.not_found` 提示本次生成因安排归属变化已暂停，刷新本章安排。不得按旧安排自动重试或将预览当作正式版本。
- M1 不显示“开始审核”按钮，也不从 React effect 调 `/review`。Writer/publish/revert 进入 REVIEWING 时后端已原子创建 durable
  auto request；AutoReview feature 全程只读 `ChapterResource`，不得创建 review task/key、调用 `/review` 或把状态复制进 Zustand。
- AutoReview 状态模型只接受 shared 判别联合：legacy_unresolved 不带 request/source/task，仅提示历史依据缺失并停止轮询；
  queued 只有 request/source，running/retrying 必须带 task，failed 必须带
  task/error/params。`REVIEWING` 缺 auto_review、非 REVIEWING 带 auto_review、unknown status/source/error 或字段组合不合法都 fail
  closed、停止 timer并关闭全部动作；不得用默认枚举把损坏投影伪装成 queued/running。
- REVIEWING 的 metadata GET 轮询 identity 固定为 `(chapter_id, auto_review.request_id)`，schedule 固定 immediate、
  `1s / 2s / 4s / 8s / 15s`，随后每 15s，单窗口最长 5 分钟；同一时刻最多一个 GET in-flight。queued/running/retrying 沿同
  identity 继续，request ID 改变必须清旧 timer并建立新 epoch，旧 request/sequence 的迟到响应不得回写当前模型。
- tab hidden/unmount/route change 必须清 timer/listener；同一 mount 在 deadline 前重新 visible 先 immediate GET再续剩余窗口，deadline
  后只做一次 immediate GET，若仍是同 request 的 REVIEWING 则进入 `refresh_paused`。用户“刷新状态”只发一次 metadata GET，不重启
  provider或生成 key；硬刷新/重新挂载可以从当前 durable request 建立新的 5 分钟观察窗口，但不声称恢复浏览器任务。
- observed failed、非法 DTO、not-found/unauthorized 或任何非 REVIEWING current 都立即停止旧窗口。若取得
  `USER_REVIEW + latest_review`，invalidate `chapterRoot` false/true 与 chapter list，并把权威 current 交给 Reviewer feature；若其它 tab
  已推进到更高 revision 的 APPROVED/REVISING/BLOCKED 等后续状态，直接接受当前状态，不强求本 tab 必须观察到 USER_REVIEW。
- failed-final 只显示 #191 的安全错误文案与缩短的 `request_id / task_id`；当前 DTO 没有 `trace_id`，禁止伪造 trace。章节仍锁在
  REVIEWING，现有 #162 不显示不可达的“修改正文/重新生成/重新审核”按钮，也不无限 polling。显式 retry 或退出 REVIEWING 的状态/API/event/
  成本边界见 [#251 设计与审核恢复](../backend/services/auto-review-spec.md)。M1 整体验收另由 [#354](https://github.com/lyty1997/Narrative-Maestro/issues/354) 核对已保存文字的取回、手改与作者主动恢复，不能凭当前只读界面签收。
- AutoReview 所有权止于上述 REVIEWING 状态、GET 轮询与 handoff；它不渲染报告字段，也不拥有 decision endpoint、action matrix、
  frozen request 或 settlement，这些只归 #165（#245–#247）。
- Reviewer 折叠面板只消费当前 `USER_REVIEW + latest_review`，M1 固定展示 textual
  `style / character_behavior / consistency_textual` 三维；structural 维度、完整 evidence、reasoning 与 provider 原文均不进入 M1。
  `conclusion / severity` 只控制只读标签与稳定排序，不触发、不预选任何 mutation。
- 报告元信息显示 `reviewed_chapter_revision / reviewed_git_ref` 与冻结的 Rule/intent basis。新报告三项
  `reviewed_rule_id / reviewed_rule_revision / reviewed_author_intent_ids` 必须原样显示摘要；legacy all-absent 只提示“历史报告，审核
  基线不可验证”，不得读取 current Rule/intent 伪造历史审核依据，也不因此禁止用户对仍属当前正文的报告作显式决定。
- **M1.C.07 D3，先展示本次审核的正式正文**。直接进入、刷新及从 Writer / AutoReview 交接均须成功读取
  `include_content=true` 的当前正式正文。复用同一轮已验证的结果，不依赖 Writer 曾挂载。核对项目、章节、当前 revision、
  非空 Git 引用及最新报告 ID 一致，`content_markdown` 字段必须存在，空串与缺字段分开。
  只在 `USER_REVIEW` 且同章最新报告的 `reviewed_git_ref === chapter.git_ref` 时才具备报告资格。
  决定使用当前 revision，审核记录的 revision 可以更早。换版时说明原报告失效并指引作者从编辑器明确重送。
  仅有元数据、编辑器草稿、读取失败、过期缓存、取消后的回滚值和迟到响应都不能授权。正文加载成功无需证明滚动或阅读时长。
- **D1，审核决定共用同章独占权**。阅读报告、正文及对比不占用写锁。独立发起决定先取[同章锁](../cross-cutting/concurrency-w-plus.md)，
  正在编辑的本页复用现有持有权。另一页持锁或锁不可用时只读。接手后重读，确认和每次实际发送前复核身份、持有权及操作归属。
  另一页、旧回调或失锁前未发送的操作均不得提交。未取得资格时最多提供申请入口，不创建业务键。
- **D2，决定只针对正式版 A**。有未发布草稿 B 时说明对象、提供对比和返回，确认前核实本页最新修改已有可靠副本。
  备份失败且无可靠副本时保留输入，停止新决定。用户可选“通过并保留草稿”。审批不发布、不删除、不批准 B，也不更新它的来源。
  三种决定都保留 B。按[启动恢复规则](editor-and-author-mode.md)重新核对后可继续手写。跨登录仍须本人授权，尚有工作稿时禁止旧式整章直写。
- `[确认通过]`、`[修改章节]`、`[暂停自动生成]` 分别对应 `APPROVED / REVISING / BLOCKED`。每项都由作者主动选择，任何结论均不预选。M1 省略 `reason`。
  首次明确提交时同步冻结 `chapter.review.decision.create:<uuidv7>`、trace 与 `{chapter_revision, review_report_id, decision}`。
  等待锁、确认及发送期间防重入。首发前任一依据失效即撤销本次授权，不能把旧决定改投新报告。
- 普通网络 unknown 或 `request.idempotency_in_progress` 后进入 `outcome_unknown`，禁用三个新决定且不自动 POST；一次只读 Chapter
  refetch 可更新上下文但不能证明原 operation 成败。“继续确认”须仍持有或重新取得同章独占权，只能以本次已发送操作的原 key、trace、body 显式对账。硬刷新不建立
  浏览器持久 operation ledger，只读当前 durable Chapter；若仍需决定，必须由用户重新点击形成新授权。
- decision success / same-key replay 先校验响应 chapter/project/report identity 与所选终态，再 invalidate/refetch
  `chapterRoot` 的 false/true 两种模式及 chapter list；幂等冻结响应不得直接覆盖当前 cache。其它 tab 已推进的更高 revision/current
  是后续权威，旧 success snapshot 不得回写覆盖。
- `chapter.revision_conflict`、`chapter.invalid_transition`、`review.report_not_found` 或 `review.report_stale` 结束旧 operation，立即隐藏
  按钮并 refetch；不得自动换成新报告重放旧决定。refetch 后即使重新得到合法 `USER_REVIEW + latest_review`，也必须由用户重新阅读、
  重新点击并生成新 key。
- 版本历史提供 list / read / diff / revert 的轻量 UI；diff 超限时按 `diff_truncated` 显示提示。list/read/diff 在所有可读章节
  状态可用，revert 按钮只在 USER_REVIEW / APPROVED 显示。
- revert 确认弹窗冻结 `chapter.revert:<uuidv7>`、当前 chapter revision、target SHA、commit message 与
  `submit_for_review`；“恢复后重新提交审核”默认开启，用户明确关闭才保持原状态。HTTP 未知结果复用原 key 且禁用再次 revert，
  明确失败后新操作才生成新 key。正文变化创建前向提交，已登记的同正文可复用。回退同样要求同章独占权。
- 存在 L2 时提示“回退会保留草稿，版本变化后需确认草稿来源”。重读 Chapter、版本列表、Draft 和审核状态，
  按实际 SHA 及方向选取不可变正文和 diff，不能把历史目标冒充当前版本。旧 L1/L2 保留原始依据，版本变化或来源未知时才处理冲突。
  回退的版本冲突仍只有 `chapter.revision_conflict`。未发布稿与正式版的逐行差异按 D6 在浏览器内计算。
- `content_safety.revert_blocked` 不改变当前版本、chapter 或 L2，引导用户选择其它历史版本；M1 不编辑、删除或合并历史版本。
- 作者编辑器提供“本章创作意图”侧栏，复用 Rule PATCH 编辑 `hook_design.author_intents`；保存成功前不进入审核基线。Rule
  revision 新于 latest review basis 时，publish/revert 的 submit toggle 强制 on，true 请求携 expected Rule ID/revision；Reviewer
  消费后端冻结 snapshot，不读取一版后来变化的 current Rule。
- 侧栏继承编辑权、身份及只读限制。编辑前显式 `GET /chapters/{id}/draft`，核实原始基线，禁止从章节摘要或冲突快照推测。
  丢弃冻结 `chapter.draft.discard:<uuidv7>`，仅成功或同键成功重放且重读确认精确清理后才能删除对应工作稿，保留独立发布备份。
- [编辑器契约](editor-and-author-mode.md)规定 D4–D7。未修改保留原始字节，工作稿和发布备份独立，本地逐行对比，
  超过 500,000 个 Unicode 码点禁止编辑及通过草稿重送。可完整读取时，仍按 D1–D3 判断审核决定。
- 同一 editor session 最多一个 L2 save in-flight，新 dirty 内容 coalesce 后必须用成功返回的新 draft revision 续写；旧响应、
  重叠 timer、unmount callback 不得回退权威 revision。conflict/unknown 状态停止自动 PATCH，beforeunload 仍只属 best effort。
- 超出 M1 Markdown 子集的输入保留原始字节并进入 source-only fail-closed；不得先 round-trip 再发现 table/HTML 已丢失。
- publish 确认后先尝试最新 L1 checkpoint，再强制同步 L2。仅 L1 失败可提示降级并继续，只有 L2 成功的版本可用于发布；L2 conflict/failure/unknown
  阻止提交。publish/revert/intent 共用唯一 review-basis policy，legacy/missing/changed basis 强制重审且 conditional fields 统一生成。
- 作者编辑入口、TipTap、三层保存与冲突细节全部引用 `editor-and-author-mode.md`，本手册不重复定义。

---

## 11. 测试与验收

M1.C.* 完成时至少覆盖：

- API client 单测：endpoint policy 的 JSON/SSE、CSRF 与 required/forbidden idempotency 组合；成功/错误 envelope；CSRF 原样重放
  恰一次；session generation 切换会取消 pending load、阻断旧请求 refresh/replay/迟到交付；普通网络失败只发一次；key/trace
  复用；禁止 body 带 `tenant_id` / `user_id`；两种 content-safety 错误保留已验证 `blockedTerms`，缺失 / 非法 / 非安全码夹带
  均 fail loud；浏览器 helper 的类型与运行时都拒绝 server-derived `chapter.review` key。
- 通用状态映射单测：project / chapter / draft 基础枚举与错误文案都有保守 fallback；Writer / AutoReview / Revert 的业务动作矩阵
  分别由消费 feature 验收，不让通用基元抢其状态所有权。
- Query key / policy 单测：所有 key 由工厂生成，包含 project / chapter / chapterDraft 维度，不包含 tenant；Rule 四种 filter 组合
  不碰撞，省略/undefined 规范等价，cursor 只在 pageParams，filter change 重置 null，prefix invalidation 命中同项目全部变体且不
  命中其它项目；Chapter detail false/true 两种 key 不碰撞，chapterRoot 同时命中二者且 metadata refetch 不清正文；
  query 网络错误最多 retry 1 次，mutation retry 关闭，draft 不持久化。
- SSE parser 单测：跨 byte framing、comment/heartbeat、所有 typed chunk、malformed JSON/schema、truncated event、byte limits exact/`+1`、
  单个巨型 source chunk、合法截断 content-safety payload、abort 后 abandon/cancel failure 与 reader/listener 收敛；不得断言任何 Writer
  状态或 query invalidation。
- Writer reducer 单测：sequence 去重、gap/desynced、usage_event_id 去重、多 attempt usage、全 failed/partial_failed usage 不得接受
  `done.succeeded`、error + done、terminal 后迟到 chunk、terminal-only success replay、本地 abort 与 partial/durable effect 边界；按
  Writer 输出上限构造长 delta 流，以旧快照不变、tail 结构共享和单次迭代 materialize 验收 append 不复制历史前缀且不递归爆栈。
- Writer 动作/身份测试：BACKLOG、REVISING、paused、streaming 与四个非生成状态的按钮矩阵；未知结果只复用原 key，明确
  failed/cancelled 后新点击才生成新 key；success replay 短流后 refetch，失败 partial 不进入 durable cache/L1/L2。
- Writer controller测试：同operation单reader、chunk task/chapter/trace错流、local abort/unmount/迟到effect、零reconnect；
  immediate/1/2/4/8/15秒后15秒重复至5分钟、GET-first/streaming不POST、continue仍same identity、硬刷新无持久ledger。
- Writer settlement测试：partial/failed/cancelled/safety blocked零durable写；success/replay校验done identity并失效chapterRoot
  false/true/list/versions。current同revision/git匹配、低revision重读、高revision后续演进、快速USER_REVIEW均有会变红的fixture；
  普通UI不渲染raw thinking.text。
- Version/Revert 测试：所有可读状态可 list/read/diff，只有 USER_REVIEW/APPROVED 可 revert；重审 toggle 默认 on、未知结果
  same-key、revision conflict 无 git-ref 伪码、content-safety 零改动、正文变化新建提交且 L2 连同来源保留，已登记同正文复用，分别验证基线是否仍匹配。
- Auto-review 状态测试：三 source 与 legacy_unresolved/queued/running/retrying/failed 判别联合 golden；缺/多余字段、unknown enum、REVIEWING 缺 summary、
  非 REVIEWING 带 summary 均 fail closed。failed 只显示 error/request/task，不伪造 trace、恢复按钮、review POST/key 或报告/decision UI。
- Auto-review polling 测试：同 `(chapter,request)` immediate/1/2/4/8/15 秒后每 15 秒至 5 分钟、单 GET in-flight、request epoch/迟到
  response fence、hidden/visible/unmount/timer cleanup与 `refresh_paused` 手工单 GET；USER_REVIEW handoff及直接观察到更高 revision 后续
  状态都停止旧窗口并收敛权威 Chapter。actual render覆盖四态、paused/error、desktop/390px。
- Reviewer 测试：textual 三维与 frozen Rule/intent basis 原样投影，legacy all-absent 保守提示且不从 current Rule 补写；conclusion/severity
  零 mutation/零预选。合法当前报告还须满足 D1–D3。双页争锁、无正文、失效及迟到响应均不能首发。确认冻结 key/trace/body，
  double-click 与 unknown 不创建第二 operation，“继续确认”只 same-key/body。success/replay 不把冻结响应写成 current，统一 refetch；
  revision/transition/stale/missing 后不替换报告重放，actual render 覆盖桌面与 390px。
- Author-intent 测试：六类 kind、Rule revision/reload-only、跨项目 outline/重复 ID/越界反例、basis 改变强制重审、冻结 snapshot
  在后续 Rule PATCH 后不漂移；Reviewer 不以“旧 Outline 未出现”单因子判错，但硬冲突仍可报告。
- Auth/session 测试：root/login/AuthGate 的 anonymous/authenticated/expired；login unknown 先 auth/me、不重复 POST；logout unknown
  保持阻塞且可幂等继续；有效 session 的 dev-login 409 且零 cookie/session 变化；双 realm 的 transition-start、`storage` 即时失效、
  错过事件后 focus/pageshow 补检、旧 CSRF/write/GET/SSE 零 replay/交付；epoch 切换先尝试本地备份，失败仍清全部内存
  query/Zustand/L2；QueryClient identity 轮换须以 active observer 与迟到 mutation callback 证明新 provider 零旧数据；shared/exclusive
  Web Lock 顺序、并发 transition 单 owner、marker 损坏/Storage/Locks 不可用 fail closed、dispose
  零 listener/channel/lock 残留；非法 external/protocol-relative `next` 只回退 `/projects`。
- Query policy 测试：SSR request-local query 使用 `gcTime: Infinity` 且零 GC timer，browser 仍为五分钟有界；只有真实 transport
  pre-response marker 可 retry 一次，fetch 已返回后 response body 抛裸 `TypeError` 必须零 retry。
- Projects 测试：20 条 cursor pages、空态/load-more、五模板与四字段 create；double-click/unknown/Gitea same-key，
  title/template known failure 后新操作；零 optimistic row、成功精确 ID 跳转；无 status filter、advanced create 字段或 delete UI。
- Chapters 基座测试：50 条 cursor pages、无 status/volume filter；默认卷/可选 Rule assertion、same-key create/number conflict、
  stale Rule/volume 与零 optimistic row；Index 只按精确 success ID 导航。Detail project ownership、include-content 两种 key/
  root invalidation、metadata-only 无 Gitea、unknown status 全 slot fail-closed。
- 同源代理集成：dev login 的 `Set-Cookie`、CSRF read/write、普通 JSON success/error、Writer 延迟 fixture 的首个非终态 SSE
  事件均能穿过 rewrite；abort 后本地 reader 收敛，后台 Writer 的 durable 终态仍可 refetch。浏览器请求记录中不得出现 API
  绝对 URL，API 响应也不依赖 CORS header。
- 组件测试：loading / empty / error / unauthorized / conflict 五种状态；Outline 额外覆盖空树、跨项目 selection 清理、create
  same-key unknown、PATCH refetch 三分支、leaf-only delete/unknown/has_children、零 optimistic tree write，以及 reload 前 stale
  PATCH/delete 均禁用；Rules 额外覆盖四种 filter、默认卷 null 与 filter null 分离、create same-key/chapter-conflict、PATCH
  unknown 三分支、全 filter prefix invalidation、零 optimistic page write、完整 JSON 字段保留 key 与 reload-only；编辑器覆盖
  三项版本和原始依据、同版本已同步却异文、损坏或待本人确认的记录。验证发布 A 后编辑、丢弃 B 仍保留 A，
  7 天清理不动工作稿，读回不符不清理。检查未编辑原文的字节、本地逐行差异与 500,000 / 500,001 的可写边界。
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
