<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《M1 Repository / Transaction / Request Pipeline 手册》的设计内容、约束与维护边界。
-->

# M1 Repository / Transaction / Request Pipeline 手册

> 后端数据层 + API 边界 | 真相源 | 与 `data-model.md`、`eventstore-spec.md`、`../api/m1-api-contract.md`、`../../implementation-plan.md §4.1` 联动
>
> 本文档定义 M1.A.05 / M1.A.06 的直接编码边界：PG Repository、事务 helper、RLS session、幂等保护、Hono 请求管线、跨存储 service facade 与集成测试矩阵。

---

## 1. 定位

`data-model.md` 定义“表长什么样”，`m1-api-contract.md` 定义“HTTP 怎么进出”，本文档定义“代码怎么把它们安全串起来”。

可以把 Hono handler 理解成 syscall 入口，把 Repository 理解成内核驱动，把 PostgreSQL RLS 理解成页表权限兜底。handler 不能直接拼 SQL，也不能直接碰 Gitea / provider；它只能调用 service facade。Repository 只负责数据库事实，不负责 HTTP、cookie、CSRF 或前端文案。

M1 目标：

- 所有业务数据库访问都在 `withTenantTransaction(ctx, fn)` 内完成。
- 所有业务表查询都自动处于 `SET LOCAL app.tenant_id/app.user_id` 的事务上下文中。
- 只有逐接口契约列明的显式用户命令走持久 `Idempotency-Key`；revision-guarded PATCH 与高频 autosave 直接事务写并靠 current/refetch 对账。
- 所有跨存储副作用由 service facade 编排，不能散落在 handler。
- 所有错误统一转成 `AppError(error_code, params, httpStatus)`。

---

## 2. 目标代码落点

```text
apps/api/src/
├── app.ts
├── middleware/
│   ├── request-context.ts        # request_id / trace_id / logger child
│   ├── auth-boundary.ts          # Auth.js session -> TenantContext
│   ├── csrf.ts                   # 非 GET / HEAD 校验 X-CSRF-Token
│   └── error-handler.ts          # AppError -> HTTP error response
├── routes/
│   ├── projects.ts
│   ├── chapters.ts
│   └── health.ts
└── mappers/                      # wire DTO <-> domain command/record 双向映射（唯一转换层；core 不放映射）
    ├── project-mapper.ts
    └── chapter-mapper.ts

packages/core/src/
├── db/
│   ├── client.ts                 # postgres / drizzle 初始化
│   ├── schema.ts                 # Drizzle typed schema
│   ├── transaction.ts            # withTenantTransaction / withSystemTransaction
│   └── raw-sql.ts                # SET LOCAL / AGE / 受控 SQL 白名单
├── repositories/
│   ├── idempotency-repository.ts
│   ├── tenant-repository.ts
│   ├── project-repository.ts
│   ├── volume-repository.ts
│   ├── rule-repository.ts
│   ├── chapter-repository.ts
│   ├── usage-repository.ts
│   └── eventstore-repository.ts
└── services/
    ├── project-service.ts        # 创建项目 + Gitea + EventStore + 幂等
    ├── rule-service.ts           # Rule 创建 / 列表 / revision PATCH
    ├── chapter-service.ts
    ├── auth-service.ts           # ensureDefaultTenant
    └── unit-of-work.ts           # 组合事务 / 幂等 / repository factory
```

M1 可以按任务逐步创建这些目录；文件名可微调，但边界职责不能变。

---

## 3. 上下文对象

### 3.1 RequestContext

每个 HTTP request 一进 Hono 就生成：

```typescript
interface RequestContext {
  requestId: string;
  traceId: string;
  startedAt: Date;
  routeScope?: string;
}
```

规则：

- `requestId` 后端生成，单个 HTTP request 唯一。
- `traceId` 前端优先传入，后端兜底生成；一次用户操作内可跨 HTTP / SSE / Agent / LLM 复用。
- 结构化日志必须带 `request_id` / `trace_id`。

### 3.2 TenantContext

认证成功后由 Auth boundary 生成：

```typescript
interface TenantContext {
  tenantId: TenantId;
  userId: UserId;
}
```

规则：

- `tenantId` / `userId` 只来自 Auth.js session + `ensureDefaultTenant(user)`。
- 前端 body、query、header 中出现 `tenant_id` / `user_id` 必须被 zod unknown-field 策略拒绝。
- Repository 方法必须显式接收 `TenantContext` 或运行在已绑定 ctx 的 transaction 对象里。

---

## 4. Hono 请求管线

### 4.1 全局顺序

普通业务 API 固定顺序：

```text
request-context
  -> route match
  -> auth-boundary
  -> csrf for non-GET/HEAD
  -> JSON body byte limit（解析前；按路由分档）
  -> zod parse path/query/body
  -> wire→domain 映射 + operationType 标注（写请求；request_hash 由 service 用 domain 量计算）
  -> service facade / UnitOfWork
  -> response wrapper
  -> error-handler
```

注意：幂等不能完全放在 zod parse 之前，因为 `request_hash` 必须基于规范化后的 path params / query / body 计算。middleware 只负责校验 header 是否存在、格式是否合法；真正的 `begin/replay/complete/fail` 由 service facade 调 `IdempotencyRepository` 完成。JSON body limit 位于 auth/CSRF 之后、`c.req.json()` 之前：无效认证/CSRF 请求不先读取大 body，合法写请求则在解析和 service/DB 之前受硬字节上限约束；未认证的 `/api/auth/*` 使用独立的小型 JSON 档。

### 4.2 Handler 模板

```typescript
app.post("/api/v1/projects", async (c) => {
  // 1) 解析 wire DTO（snake_case）
  const dto = parseWithSchema(ProjectCreateRequestSchema, c);
  const ctx = c.get("tenantContext");
  const requestContext = c.get("requestContext");

  // 2) wire -> domain command（边界映射；service 见不到 wire DTO）
  const command = toCreateProjectCommand(dto);

  // 3) 调 service：入参/出参都是 domain；HTTP 概念只剩业务化的 operationType。
  //    service 内部组装 UoW opts 调 withIdempotentUnitOfWork，返回 IdempotentOutcome（§7.2）。
  const outcome = await projectService.createProject(ctx, requestContext, command, {
    operationType: "project.create",
    idempotencyKey: requireIdempotencyKey(c)
  });

  // 4) 据 replayed 分流：首次 → domain record 映射 wire（剔除内部 git_repo_path）；
  //    replay 命中 → 直接回持久化 snapshot 作 wire 响应体，meta 用**当次**请求（业务一致，非逐字节）。
  return outcome.replayed
    ? replayResponse(c, outcome) // A.08 helper：snapshot 作 data + 当次 meta + outcome.responseStatus
    : ok(c, toProjectResource(outcome.result));
});
```

禁止：

- handler 直接 `db.select()` / `db.execute()`。
- handler 直接调用 Gitea / LLM provider。
- handler 自己拼 `error_code` response。
- handler 自己设置 `SET LOCAL app.tenant_id`。

### 4.3 A.06 落地契约（系统调用边界）

A.06 只交付管线**基础设施**（不含业务 endpoint / service / auth 真实现）。

**AppError**（`apps/api/src/lib/app-error.ts`，在 `shared/api/errors.ts` 的纯数据之上建行为）：

```typescript
class AppError extends Error {
  readonly code: ErrorCode;
  readonly params: ErrorParams;   // 默认 {}
  readonly httpStatus: number;    // 默认 ERROR_HTTP_STATUS[code]，可覆盖
  readonly logMessage?: string;   // 仅落日志，绝不进 HTTP 响应体
  constructor(code: ErrorCode, opts?: { params?; httpStatus?; logMessage?; cause? });
}
// 409 冲突子类：额外携带服务端当前值快照 current（§2.2a）。current 用 unknown（后端 throw 不需泛型）；
// 前端的强类型快照走 shared 的 ConflictErrorResponse<C, TCurrent>（wire 层），与后端 throw 解耦。
class ConflictError extends AppError { readonly current: unknown; }
```

core 使用 `ConflictDomainError<ConflictErrorCode>`（`current` 必填、`idempotencyFinal=true`），由 apps/api 翻成 `ConflictError`；普通 `DomainError` 不增加可选 `current`。章节 current 由 apps/api 注入的纯 Zod mapper 从 `ChapterRecord` 投影，core 不依赖 wire DTO。

**模块清单**（`apps/api/src/`）：`lib/app-error.ts` / `lib/logger.ts`（pino 结构化 JSON，§3.3）/ `lib/response.ts`（`ok` / `okList` 封套，§1.4）/ `middleware/request-context.ts`（request_id + trace_id + logger child）/ `middleware/error-handler.ts`（全局 `onError`）。

**onError 行为**：`AppError` → `{ error_code, params, request_id, trace_id }`（`ConflictError` 额外带必填 `current`）+ 其 `httpStatus`；非 `AppError`（未预期）→ `system.unknown` 500。普通 `DomainError(ConflictErrorCode)` 必须 fail closed 为 500，禁止产出缺 `current` 的 409。

**占位决策**：管线 §4.1 的 `auth-boundary` / `csrf` 在 A.06 仅留**位置**（noop 占位），真实现留 A.10（Auth.js）；幂等 begin/replay 归 A.07 service facade；业务 endpoint + wire↔domain mapper 归 A.08。`/healthz` 保持裸 `{ ok, service }`，不走业务 envelope。

---

## 5. Transaction Helper

### 5.1 withTenantTransaction

```typescript
async function withTenantTransaction<T>(ctx: TenantContext, fn: (tx: TenantDb) => Promise<T>): Promise<T>;
```

职责：

1. 开 PG transaction。
2. 执行受控 raw SQL：
   - `SET LOCAL app.tenant_id = <ctx.tenantId>`
   - `SET LOCAL app.user_id = <ctx.userId>`
3. 创建只绑定本 transaction 的 Repository factory。
4. commit / rollback。

`SET LOCAL` 像函数栈里的临时变量，只在当前事务内有效，事务结束自动清空，避免连接池串租户。

### 5.2 TenantDb

```typescript
interface TenantDb {
  projects: ProjectRepository;
  outlines: OutlineRepository;
  chapters: ChapterRepository;
  reviewReports: ReviewReportRepository;
  usage: UsageRepository;
  idempotency: IdempotencyRepository;
  eventStore: EventStoreRepository;
}
```

Repository 不再单独接收裸 `db`。所有方法默认运行在同一事务和同一 RLS ctx 中。

### 5.3 withSystemTransaction

只允许 migration、maintenance、**默认 tenant bootstrap**（`ensureDefaultTenant`，§8.4）、认证、测试 fixture 和 §8.3a 自动审核只读扫描使用：

```typescript
async function withSystemTransaction<T>(fn: (tx: SystemDb) => Promise<T>): Promise<T>;
```

普通 API、Agent、worker 不能用 `withSystemTransaction` 绕过 RLS。后台 worker 处理某个租户任务时仍必须用 `withTenantTransaction`。`SystemDb` 只暴露 `tenants`、`auth` 与自动审核的只读 workset，不含 `projects` / `chapters` 业务仓库——把「业务写入不得经 BYPASSRLS 系统池」从注释纪律升级为**类型层不可达**；自动审核协调器更窄，仅持有扫描仓储端口及其专用连接池（§8.3a）。将来维护任务确需 project/chapter 时另开窄接口显式承载，不复用业务 Repository。

**RLS 绕过机制（M1.A.05 实现约束）**：`tenants` / `tenant_members` 是 `FORCE ROW LEVEL SECURITY`，连表 owner 都受 policy 约束，故登录阶段（还没 tenantId）无法用普通连接按 `user_id` 查 membership。落地用**物理隔离的 app/system 连接池 + 两个 DB role**（详见 `data-model.md §7.4`）；自动审核另用同一 system role 的独占只读接口池（§8.3a）：

- `APP_DATABASE_URL` → `app_user`（`NOSUPERUSER NOBYPASSRLS`）：`withTenantTransaction` 专用，RLS 真生效。
- `SYSTEM_DATABASE_URL` → `system_role`（`NOSUPERUSER BYPASSRLS`）：共享池用于 `withSystemTransaction` 的认证/bootstrap/maintenance，专用池仅用于自动审核只读扫描；migration 的 DDL 由超级用户单独跑。两池均不得绕过 tenant transaction 执行普通业务写入。

**为什么不是「单连接 + `SET LOCAL ROLE`」**：那是「每次记得切角色」的编码纪律，漏一次业务就以超级用户身份裸奔（`FORCE RLS` 也管不住超级用户 / BYPASSRLS），跨租户测试还会假绿。两个物理 role 让「业务绕过 RLS」成为不可能。**启动硬断言**：app 池初始化即查 `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`，断言两者皆 `false`，否则抛错拒启动；system 池对称断言 `rolbypassrls = true`。

bootstrap 幂等再由 DB 唯一约束 `tenant_members(user_id) WHERE role='owner'` 兜底（migration 0001），保证并发首次登录不会建出两个 owner tenant。

### 5.4 连接池加固（#31）

双池共享一套 postgres.js 健壮性选项，默认值单一真相源 `DEFAULT_POOL_TIMEOUTS`（`db/client.ts`），env 逐项可覆盖（`db/env.ts`，非正数 / 超上限即抛错，不静默降级）：

- **超时 / 回收**：`connect_timeout`（10s，连不上即 fail-fast，不无限挂起）/ `idle_timeout`（30s）/ `max_lifetime`（30min，回收空闲与长命连接，2GB 小机省内存）。
- **语句级硬上限（GUC，连接建立时随 `connection` 下发）**：`statement_timeout` 由 PG 主动中断慢查询、`idle_in_transaction_session_timeout`（60s）中断「持锁又占池位」的卡单事务。二者防单条跑飞查询把 `max`（默认 10）个连接连同行锁一起拖垮整池。
- **`statement_timeout` 分档（业务 vs 长任务）**：**app 池**取严格值（默认 30s，保护用户可感延迟与池容量）；**system 池**取宽松值（默认 5min，`DB_SYSTEM_STATEMENT_TIMEOUT_MS` 可调）——维护 / bootstrap / 未来对账 sweeper（#37）等长任务落在 system 池，不应被业务的 30s 砍。两池的 `idle_in_transaction_session_timeout` 仍同为 60s：无论哪池都不该「开着事务空转持锁」。若将来出现单条合法 >30s 的**业务**查询，用事务内 `SET LOCAL statement_timeout` 局部放宽，而非放宽整个 app 池。
- **连接事件可见（不埋雷）**：postgres.js **没有** node-postgres 那种池级 `.on('error')` 事件。连接错误的实际去向是——查询期错误 reject 到调用方（经 service → `onError` 记 error），空闲连接被后端强杀则 postgres.js 内部透明重连（无进程崩溃风险）。故加固点是**可见性**：`createDbClient` 注入结构化 logger（`DbClientLogger` 端口，core 不依赖具体日志库；apps/api 用 pino 适配），`onclose(connId)` 记 debug（连接生命周期；公开 API 拿不到关闭原因，故不谎报为 error），`onnotice` 由「静默吞掉一切」改为只放行 severity≥WARNING 到 warn（原 `onnotice: () => {}` 把 PG 端警告一并埋掉）。`application_name=nm-app/nm-system` 让 `pg_stat_activity` 能区分连接来自哪个池，排障时「谁在跑长事务 / 谁占满连接」一眼可辨。
- **关闭失败必须可见**：`DbClient.close()` 对 app/system 两池执行全量关闭；任一失败都 reject，双侧失败用 `AggregateError` 保留两个根因。`server.ts` 的既有 shutdown catch 据此记录 fatal 并以 1 退出，不能把连接池关闭失败伪装成正常退出。

---

## 6. Repository 边界

### 6.1 通用规则

- Repository 只返回 domain record 或 `null`，不返回 HTTP response。
- 跨租户读统一返回 `null` 或空列表，不暴露“资源存在但无权访问”。
- 写操作必须依赖数据库唯一约束和 service 层业务校验双保险。
- Repository 抛出的数据库异常必须在 service 层映射成稳定 `AppError`。
- Repository 方法名表达业务意图，避免暴露泛用 `update(table, patch)`。
- **domain ↔ wire 分层**：Repository I/O 与 service facade 全程只说 domain 形状（camelCase，如 `ProjectRecord`/`ChapterInsert`）；wire DTO（snake_case，如 `ProjectResource`/`ProjectCreateRequest`）是 HTTP 边界形状，二者刻意分离。wire↔domain 双向映射**只在 `apps/api` 边界完成**（§2 `mappers/`），`packages/core` 不 import 任何 wire DTO，只 import shared 的词表（枚举 / 标量 / 错误码）。

### 6.2 ProjectRepository

M1 必需：

```typescript
interface ProjectRepository {
  listProjects(input: { cursor?: Cursor; limit: number; status?: ProjectStatus }): Promise<ProjectRecordPage>;
  findProjectById(projectId: ProjectId): Promise<ProjectRecord | null>;
  lockProjectById(projectId: ProjectId): Promise<ProjectRecord | null>; // Outline 根层 sibling create 的串行化点
  insertProject(input: ProjectInsert): Promise<ProjectRecord>;
  updateProjectMetadata(projectId: ProjectId, patch: ProjectMetadataPatch): Promise<ProjectRecord | null>;
  softDeleteProject(projectId: ProjectId): Promise<ProjectRecord | null>;
}
```

`insertProject` 不创建 Gitea repo；它只写 PG。创建项目的跨存储顺序由 `ProjectService.createProject` 负责。

### 6.3 ChapterRepository

M1 必需：

```typescript
interface ChapterRepository {
  listChapters(projectId: ProjectId, input: { cursor?: Cursor; limit: number; status?: ChapterStatus; volumeId?: VolumeId }): Promise<ChapterRecordPage>;
  findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null>;
  insertChapter(input: ChapterInsert): Promise<ChapterRecord>;
  lockChapterForReviewDecision(chapterId: ChapterId): Promise<ChapterRecord | null>;
  updateChapterStatus(input: ChapterStatusTransition): Promise<ChapterRecord | null>;
  lockChapterForDraftWrite(chapterId: ChapterId): Promise<ChapterRecord | null>;
  saveDraft(input: DraftSaveInput): Promise<DraftSaveResult>;
  discardDraftIfCurrent(input: { chapterId: ChapterId; expectedDraftRevision: number }): Promise<ChapterRecord | null>;
  publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null>;
  revertGitRef(input: ChapterRevertInput): Promise<ChapterRecord | null>;
  clearPublishedDraftIfCurrent(input: { chapterId: ChapterId; expectedRevision: number; expectedDraftRevision: number; expectedBaseGitRef: string | null }): Promise<ChapterRecord | null>;
  lockChapterRevision(input: { chapterId: ChapterId; expectedRevision: number }): Promise<ChapterRecord | null>;
}

interface ChapterVersionRepository {
  insertVersion(input: ChapterVersionInsert): Promise<ChapterVersionRecord>;
  findByGitRef(chapterId: ChapterId, gitRef: string): Promise<ChapterVersionRecord | null>;
  listVersions(chapterId: ChapterId, input: { cursor?: Cursor; limit: number }): Promise<Page<ChapterVersionRecord>>;
}
```

状态迁移合法性不由 Repository 自己猜，必须由 service 调 transition function 校验后再调用 Repository。

`lockChapterForReviewDecision` 是用户审核决策的主线性化点：按 `chapter_id + deleted_at IS NULL` 执行
`SELECT ... FOR UPDATE`，不附加客户端 `revision` 条件，并持锁到章节状态、审核事件与幂等成功快照一并提交。Service 在锁内
按固定公开优先级校验归属项目可见性、`revision`、`USER_REVIEW` 状态，再校验用户提交的报告身份；不同幂等 key 的并发决策
因此至多一个成功，等待方必须用锁内新 revision 返回 `chapter.revision_conflict`，不得先凭锁外报告或状态快照做决定。

审核决定只按所选正式版推进章节状态与主 revision。不得修改 L2 的正文、会话、时间、版本或依据。
保存先提交时决定保留其结果。决定先通过时，先前发出的保存因主版本过期被拒，若已进入不可编辑状态则拒绝写入。

**草稿写入（#175、#329）**。沿用可见性检查，在同一租户事务中先取得有效归属项目共享锁，再用
`lockChapterForDraftWrite` 按章节 ID 与未删除条件执行 `SELECT ... FOR UPDATE`。不能把预期版本放入这个取锁条件。
持锁至提交，先核实状态为 `USER_REVIEW / APPROVED`。项目先软删返回 `chapter.not_found`，不可编辑返回 `chapter.edit_not_allowed`。
禁止用锁外刚读到的状态授权。冲突码与快照按[接口契约](../api/m1-api-contract.md) §2.2a、§7.5 和 §8.4。

- `saveDraft` 在锁内依次核对草稿版本、章节主版本、当前 Git 引用和已有 L2 来源。前两类版本使用正整数，
  引用用 `IS NOT DISTINCT FROM` 或等价的空值安全比较。已有来源缺失或任一不符时，仅当本次请求明确采用且三项预期均匹配才可继续。
  禁止把原始 revision 未知等同于已知的空引用。新正文、会话、服务端时间和锁内取得的原始依据同写，仅推进草稿版本。
  返回新草稿版本、时间和实际依据。一次采用后旧版本必失效，后续普通保存不得继承采用意图。
- `discardDraftIfCurrent` 不要求来源匹配，仍按已确认的草稿版本清理。无稿且版本相符返回 `discarded:false`，
  不调用清理、不写事件。即使无稿，过期版本仍返回 `chapter.draft_revision_conflict`。不触碰章节主版本、状态或 Git 引用。
- `publishGitRef` 和 `clearPublishedDraftIfCurrent` 的单条 UPDATE 都须原子核对当前章节主版本、Git 引用、草稿版本，
  且有 L2、原始 revision 已知并等于当前主版本、原始引用与当前引用空值安全相等。先读后无条件更新不能满足这个约束。
  未命中在同事务重读，按主版本 → Git 引用 → 草稿版本 → 持久来源分类。均满足而未命中时报内部不变量错误。
  前者更新引用并在数据库内推进主版本，后者复用已登记版本。后续提交审核引起的状态迁移另计。
- 三条实际清理路径在同一条 UPDATE 内将正文、会话、时间、原始章节版本和原始引用全部置空并推进 `draft_revision`，
  防止旧保存复活。`revertGitRef` 只校验主版本，正文变化时更新引用、推进主版本，保留 L2 全部字段。
  回退只暴露 `chapter.revision_conflict`，不接收客户端基准引用。事件 `from_git_ref` 从服务端当前版本取值。

`lockChapterRevision`（A.11 **无变化 revert**最终校验，#74）：以 `SELECT ... FOR UPDATE` 锁住 active chapter，并在同一查询校验 `expectedRevision`；不匹配返回 null，由 service 映射 `chapter.revision_conflict`，匹配则返回持锁现状直到 tx2 提交。该方法**不修改** `revision` / `git_ref` / 草稿列、不产生事件；它是 reused+existing revert 的线性化点，防止预校验与 tx2 之间的并发写被误报为成功。revert 的公开冲突面仍只有主 revision。

`ChapterVersionRepository`（A.11 新增，承载 `chapter_versions` 表）：
- `insertVersion`：append-only 插入，`ChapterVersionInsert = { id, tenantId, projectId, chapterId, gitRef, source('writer'|'author'|'revert'), note?|null, createdByUserId }`；唯一约束 `(tenant_id, project_id, chapter_id, git_ref)`，命中即调用方按「无变化短路 / 自愈」语义处理（见 publish-spec §4.2）。表受 append-only 触发器保护，无 update/delete。
- `findByGitRef`：按 `(chapterId, gitRef)` 取版本行（RLS 限本租户），用于无变化短路与自愈判定。
- `listVersions`：游标分页，排序 `created_at DESC, git_ref DESC`（对齐 `m1-api-contract §1.5`）；`source`/`createdByUserId`/`gitRef`/`createdAt` 为权威字段，commit message 由 service 层向 Gitea 取后拼装（见 publish-spec §5）。

### 6.3a VolumeRepository / RuleRepository

```typescript
interface VolumeRepository {
  findActiveById(volumeId: VolumeId): Promise<VolumeRecord | null>;
  findDefaultByProject(projectId: ProjectId): Promise<VolumeRecord | null>; // active volume_number=1
  insertVolume(input: VolumeInsert): Promise<VolumeRecord>;
}

interface RuleRepository {
  listRules(projectId: ProjectId, input: { cursor?: Cursor; limit: number; chapterNumber?: number; volumeId?: VolumeId }): Promise<RuleRecordPage>;
  findRuleById(ruleId: RuleId): Promise<RuleRecord | null>;
  insertRule(input: RuleInsert): Promise<RuleRecord>;
  updateRule(input: RuleRevisionPatch): Promise<RuleRecord | null>;
}
```

两个 Repository 仍只返回 tenant transaction 内可见且未软删的记录。`findDefaultByProject` 的 active
`volume_number=1` 查询由 partial unique `volumes_tenant_project_number_active_idx` 同时承担唯一性与读取路径，
不得为相同列、顺序和谓词再建普通索引。service 负责断言 Volume 与 Project 的归属，以及 Rule 与 Chapter 的
project/chapter/volume 四元组一致性；显式资源不符分别折叠为 `volume.not_found` / `rule.not_found`。Rules 列表按
`(chapter_number ASC, id ASC)` keyset；cursor 解码和值域错误统一翻译成 `request.invalid_cursor`。`updateRule`
只允许改 `detailedOutline` / `writingConstraints` / `hookDesign`，并在同一条 UPDATE 内校验 expected revision、
实际变化后 `revision = revision + 1`；无实际变化不更新行。

### 6.3a.1 OutlineRepository

```typescript
interface OutlineRepository {
  listActiveByProject(projectId: ProjectId): Promise<readonly OutlineRecord[]>;
  findActiveById(outlineId: OutlineId): Promise<OutlineRecord | null>;
  lockActiveById(outlineId: OutlineId): Promise<OutlineRecord | null>;
  findLastSibling(projectId: ProjectId, parentId: OutlineId | null): Promise<OutlineRecord | null>;
  hasActiveChildren(projectId: ProjectId, outlineId: OutlineId): Promise<boolean>;
  insertOutline(input: OutlineInsert): Promise<OutlineRecord>;
  updateOutline(input: OutlineRevisionPatch): Promise<OutlineRecord | null>;
  softDeleteOutline(input: { outlineId: OutlineId; expectedRevision: number }): Promise<OutlineRecord | null>;
}
```

`listActiveByProject` 返回扁平 domain rows，固定按 `parent_id NULLS FIRST, order_index ASC, id ASC` 提供稳定输入；
递归 `children` wire tree 由 service / mapper 构造并再次断言 parent 闭包、无环和同层顺序，Repository 不返回 HTTP DTO。
空树合法。create 根节点时 service 先锁 active Project；create 子节点与 delete 时均调用 `lockActiveById(parent/target)`，
让“同 parent 追加 child”和“删除该 parent”争用同一行锁，避免叶子检查后又插入 child 的 TOCTOU。
对现有节点写入 `orderIndex` 也须先取得该同级集合的排号锁。根节点独占项目行，子节点共享锁项目并独占父行。
改序与 Rule 引用校验均先锁项目，再按小写 UUID 升序取节点锁。若子 ID 较小，改序在锁父行前先锁目标子行，
否则由后续 UPDATE 取得子行锁。取得排号锁后再读取 current 并校验 revision。
叶子检查带当前 tenant、project 和 parent 三个等值条件，活动树索引的 parent 列按 `ASC NULLS FIRST` 排列。

`parent_id / node_type` 不进入 M1 `OutlineRevisionPatch`；可写字段只有 `title / body / metadata / orderIndex`。
无变化由 service 在 UPDATE 前短路；实际 UPDATE 和 soft delete 都在单条语句校验 expected revision 并内部 `revision + 1`。
同层 order 唯一冲突翻译为 `outline.order_conflict`；有 active child 时 service 返回 `outline.has_children`，禁止级联。
跨 tenant/project parent 由 RLS、service 归属校验和 `(tenant_id, project_id, parent_id)` 复合 FK 三层拒绝。

后续跨 parent move 不修改上述方法语义：新增专用 move/reorder Repository 命令，事务内锁 source/target parent 与受影响 siblings，
允许服务端重编号但只写一个用户语义 `outline.node_moved`。M1 的 `order_index` 不是稳定 ID，调用方不得缓存其数值作为引用。

### 6.3b ConversationRepository

M1 只存在“项目唯一主 conversation”，API 不允许调用方选择会话：

```typescript
interface ConversationRepository {
  findMainByProject(projectId: ProjectId): Promise<ConversationRecord | null>;
  insertMain(input: ConversationInsert): Promise<ConversationRecord>;
  findMessageById(projectId: ProjectId, conversationId: ConversationId, messageId: ConversationMessageId): Promise<ConversationMessageRecord | null>;
  listMessages(projectId: ProjectId, conversationId: ConversationId, input: { cursor?: ConversationCursor; limit: number }): Promise<ConversationMessageRecordPage>;
  listMessagesThroughAnchor(input: { projectId: ProjectId; conversationId: ConversationId; anchorMessageId: ConversationMessageId }): Promise<ConversationMessageRecord[]>;
  appendUserMessage(input: ConversationUserMessageAppend): Promise<ConversationUserAppendResult>;
  appendDirectorMessageIfCurrent(input: ConversationDirectorMessageAppend): Promise<ConversationDirectorAppendResult>;
  hasSuccessfulPair(projectId: ProjectId, conversationId: ConversationId): Promise<boolean>;
  advanceProjectStage(input: {
    projectId: ProjectId;
    conversationId: ConversationId;
    fromStatus: 'INSPIRATION';
    toStatus: 'OUTLINE';
  }): Promise<ConversationStageAdvanceResult>;
}
```

- `insertMain` 只用于项目创建事务与 migration；数据库 `unique(tenant_id, project_id)` 是最终兜底。正常运行期若项目
  可见但主 conversation 缺失，必须作为持久化不变量错误响亮失败，Director route 不临时创建另一条来掩盖 migration / 创建
  事务缺口。
- `appendUserMessage` 在同一事务锁定 project/conversation 并再次确认项目仍为 `INSPIRATION` 后，才把 conversation
  `revision` 从 `n` 推进为 `n+1`，写
  `message.id = client_message_id`、`sequence=n+1`、冻结的 `task_id`，并更新 `last_message_id`。同 ID 已存在时，只有
  tenant/project/conversation/role/content/task 全部与 `director.message.create` operation context 一致才返回 exact reuse；
  任一不符返回领域冲突 `director.message_id_conflict`，不能覆盖或另生成 ID。
- `appendDirectorMessageIfCurrent` 必须在一条 tenant transaction 内同时断言：项目仍为 `INSPIRATION`、conversation
  `revision == anchor.sequence`、`last_message_id == anchor.id`、anchor 是同 task 的 user 行，并且当前 task 尚无 Director
  行；命中后才把 revision 推进一位并插入 `reply_to_message_id=anchor.id` 的回复。条件未命中返回明确
  `fence_miss`，不插入消息；调用方映射 `director.turn_superseded` 并收敛 task / idempotency 终态。
- 所有消息读取都必须显式带 `projectId + conversationId` 谓词；tenant RLS 不能替代缺失的 project 前缀，否则无法利用
  `(tenant_id, project_id, conversation_id, sequence DESC, id DESC)` 复合索引定位单会话。`listMessages` 按
  `(sequence DESC, id DESC)` keyset；`listMessagesThroughAnchor` 先验证 anchor 属于同 tenant/project/conversation，再读取
  `sequence <= anchor.sequence`。后到消息不会改变同一 anchor 快照。`hasSuccessfulPair` 必须按
  `director.reply_to_message_id = user.id AND director.task_id = user.task_id` 判定，不能用相邻位置、时间或消息数量猜配对。
- `advanceProjectStage` 与主 turn 复用同一外层 lease；Repository 在一条 tenant transaction 内依次锁定 project 与
  唯一主 conversation，复核当前状态及至少一组成功 task/reply 消息对后，只允许 `INSPIRATION → OUTLINE`。更新未命中
  必须返回判别结果，不得由 service 先读后写绕开锁；事件与幂等 success 由调用 service 在同一 transaction 追加。
- user/director 消息、`conversation.message_added` 与 conversation revision/last pointer 必须同事务提交；Repository 不写
  EventStore，但 service 必须在调用它的同一 UoW transaction 追加事件。旁路 transcript 不得调用本 Repository。

### 6.3c ReviewReportRepository

```typescript
interface ReviewReportRepository {
  insertReport(input: ReviewReportInsert): Promise<ReviewReportRecord>;
  findReportById(reportId: ReviewReportId): Promise<ReviewReportRecord | null>;
  lockReportForReviewDecision(reportId: ReviewReportId): Promise<ReviewReportRecord | null>;
  findLatestByChapter(projectId: ProjectId, chapterId: ChapterId): Promise<ReviewReportRecord | null>;
  listReportsByChapter(
    projectId: ProjectId,
    chapterId: ChapterId,
    input: PageQuery,
  ): Promise<Page<ReviewReportRecord>>;
}
```

- `insertReport` 只接收 `reviewer-spec.md §9.1` 的完整 internal report；关系列在 domain 记录中为 camelCase，
  `issues` JSONB 内部成员仍原样保留 Reviewer schema 的 snake_case，禁止为了写库重命名或投影丢字段。
  `crossChapterSignals` 省略时规范化为空数组。写入前必须严格校验 conclusion / recommendation /
  issue / evidence 形状、dimension 与 layer/round 归属、有限数值与 PostgreSQL 可表示文本；未知字段不得
  被静默丢弃后落库。读取边界再用同一 schema 校验 JSONB，滚动版本或绕过 Repository 写入的畸形行
  必须 fail loud，不得伪装成有效报告。
- 数据库以 review conclusion / recommendation enum、JSONB CHECK、
  `(tenant_id, project_id)` 与 `(tenant_id, project_id, chapter_id)` 复合外键及 FORCE RLS 做第二层守护。
  Repository 没有修改报告事实的方法；表级不可变触发器仅放行 `deleted_at` 变化。
- 所有读取默认排除软删除行。章节历史按 `(created_at DESC, id DESC)` keyset 分页；
  `findLatestByChapter` 与列表共用 `(tenant_id, project_id, chapter_id, created_at DESC, id DESC)`
  索引和完全相同的顺序，即使同一事务中多行 `created_at` 相同也不跳页。
- `lockReportForReviewDecision` 按 active report ID 执行 `SELECT ... FOR SHARE` 并持锁到用户决策事务结束；Service 随后仍须按
  tenant / project / chapter 归属、`findLatestByChapter` 精确 ID 与 `reviewed_git_ref` 逐项验证。共享锁禁止维护侧在报告通过校验后、
  章节与事件提交前软删该行；新的 Reviewer 报告则与用户决策共用章节行锁串行化，不能穿过“当前最新报告”判断窗口。
- #133 只提供持久化地基。#130 的 Reviewer application service 必须在同一 tenant transaction 内把
  `insertReport` 与 `review.report_created` / 任务终态 / 章节状态事件组合提交；Repository 本身不追加事件。

#### keyset 游标健壮性约定（列表 repo 统一，#27）

- **解码翻译**：project / chapter / rule / chapter-version / review-report 列表 repo 统一经 `decodeAndParseCursor(cursor, schema)` 解码，把三类「非法游标」翻成 `DomainError('request.invalid_cursor')`（400）而非裸抛：① 字符集合法但内容非 JSON 的串（`JSON.parse` 抛 `SyntaxError`）；② 把 A 列表游标回传 B 列表（跨列表 / 缺字段，zod 校验失败）；③ 形状正确但字段值不满足排序键数据库值域——章节号须是 PG `integer` 范围内正整数；时间戳除 ISO 校验外须排除 PG `timestamptz` 不接受的 year 0000；text 次级键须排除 PG text 不接受的 NUL。若不翻译，前两类及值级校验缺口都可能越过 DomainError/AppError 边界 → 全局 `onError` 吞成 `system.unknown`(500)，把「客户端传坏游标」误报成服务器错误（对齐 `m1-api-contract §1.4/§1.5.1`）。`route-helpers.parsePageQuery` 仅校验 base64url 字符集，不做 JSON / schema 校验，故翻译落在 repo 解码点。
- **固定 payload 与旧值失效**：五类 repo 都严格校验 `v=1`、对应 `sort` 和完整字段名；project / chapter / version 的历史 shorthand `{u,i}` / `{n}` / `{c,g}` 不兼容双读，统一按缺字段返回 `request.invalid_cursor`。章节 keyset 使用 `(chapter_number ASC, id ASC)`，不能只比较章号而漏掉契约次级键。
- **时间戳游标毫秒精度**：既有 `(updated_at|created_at, 次级键)` 列表（`listProjects` / `listVersions`）的 PG 列存微秒，而游标来自 JS `Date.toISOString()`（毫秒精度），故 keyset 行值比较与 ORDER BY **两侧都用 `date_trunc('milliseconds', …)`** 对齐，避免同毫秒不同微秒的行跳页。`review_reports.created_at` 从建表起固定为 `timestamptz(3)`，可以直接按原列比较并完整利用 `(tenant_id, project_id, chapter_id, created_at DESC, id DESC)` 索引；`listChapters` 以整数 `chapter_number` 为游标，无时间精度问题。

### 6.4 UsageRepository

M1 必需：

```typescript
interface UsageRepository {
  appendUsageEvent(input: LlmUsageEventInput): Promise<LlmUsageEventRecord>;
  upsertMonthlyBucket(delta: UsageDelta): Promise<QuotaMonthlyBucketRecord>;
  listTaskUsage(taskId: string, chapterId: ChapterId): Promise<LlmUsageEventRecord[]>;
  listProjectTaskUsage(taskId: string, projectId: ProjectId): Promise<LlmUsageEventRecord[]>;
}
```

`llm_usage_events` append 失败必须让上层 LLM 调用失败。禁止 UPDATE / DELETE usage event。
Writer 严格恢复只读取同 `task_id + chapter_id` 的 journal；Director 主 turn 只读取同
`task_id + project_id AND chapter_id IS NULL` 的 journal。两者都按 `(occurred_at ASC, id ASC)` 返回物理 attempt，调用方
必须逐行复核 tenant/user/task_kind/归因与终态聚合证据，不能仅相信 Gateway 返回的内存数组。

### 6.5 EventStoreRepository

M1 必需：

```typescript
interface EventStoreRepository {
  append(event: EventStoreAppendInput): Promise<EventStoreRecord>;
  list(filter: EventStoreFilter): Promise<EventStoreRecord[]>;
}
```

> **M1 命名落地**：`EventStoreAppendInput` 复用 `eventstore-spec.md §9.2` 的 `EventDraft`（去掉 `stream_revision`，由 service 在事务内分配）；`EventStoreRecord` 复用 `Event`。M1 仅用 `append` + `list`，是 `EventStoreService` 的子集；命名以本节为准。

EventStore append 与业务表更新必须尽量放在同一 PG transaction 中。跨 Gitea 的外部副作用按 §8 处理。

`list` 的流定位：传 `entityRef` 时由 `{kind}:{id}` 派生流名；章节实体按大小写无关的 `chapter:{id}` 定位，合并该名称的所有物理流，以读到规范流及历史流中的章节事实。其他实体仍精确匹配派生流名。传 `streamId` 时精确查指定物理流（覆盖 `append` 用过自定义 `streamId` 的流；二者并存时 `streamId` 优先）。章节合并读取不代表物理流合并，也不能据此绕过审核请求的流归属校验。

`list` 的排序契约：按 `(created_at, stream_revision, event_id)` **降序**，而非仅 `(created_at, event_id)`。原因：同一事务内连续写的多条同 stream 事件（如一次 publish 写 `chapter.published` + `chapter.status_changed`，见 §7.2 stream_revision 分配规则）共享同一 `created_at`——PG `now()` 取**事务开始时刻**，故同事务多条事件时间戳完全相同；而 `event_id`（UUIDv7）低 74 位随机，同毫秒内无法定序。必须把 `append` 单调分配的 `stream_revision` 作为定序键，才能保证单 stream 回放的因果顺序**确定且可复现**（单 stream 内 `created_at` 降序与 `stream_revision` 降序一致，跨 stream 时 `stream_revision` 仅作消除随机性的稳定次级键）。

`event_store` 与 `chapter_versions` 是 **append-only**：迁移层用 `BEFORE UPDATE OR DELETE` 触发器（`prevent_append_only_mutation`，统一覆盖三张永不删除表）硬拒任何改 / 删——这是 `system_role`（BYPASSRLS）唯一拦得住的防线（BYPASSRLS 跳过 RLS policy 但**不**跳过触发器，故维护脚本 / 裸 SQL 也删不动审计与版本台账）。`app_user` 另由「不授 UPDATE/DELETE 权限」兜底，与触发器构成 GRANT + 触发器双防线，与 `llm_usage_events`（§6.4）同等对待。

### 6.6 IdempotencyRepository

M1 必需：

```typescript
type IdempotencyBeginResult =
  | { kind: "started"; record: IdempotencyRecord }
  | { kind: "replay_success"; responseStatus: number; responseBody: unknown }
  | { kind: "replay_failure"; responseStatus: number; responseBody: unknown }
  | { kind: "in_progress" }
  | { kind: "conflict" };

type IdempotencyFailureTransitionResult =
  | { kind: "marked" }
  | { kind: "already_succeeded"; responseStatus: number; responseBody: unknown }
  | { kind: "already_failed_final"; responseStatus: number; responseBody: unknown };

interface IdempotencyRepository {
  begin(input: IdempotencyBeginInput): Promise<IdempotencyBeginResult>;
  markSucceeded(input: IdempotencySuccessInput): Promise<void>;
  markFailedRetryable(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult>;
  markFailedFinal(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult>;
}
```

规则：

- `begin` 使用唯一约束 `(tenant_id, user_id, operation_type, idempotency_key)`。
- 已存在且 `request_hash` 不同：返回 `conflict`，service 映射为 `request.idempotency_conflict`。
- 已存在且 `processing` 未超时：返回 `in_progress`，service 映射为 `request.idempotency_in_progress`。
- 已存在且 `succeeded`：replay 复现首次成功的**业务 payload + status 语义**（`response_status` + 持久化的资源快照 `response_body`，非完整 HTTP envelope），meta 用当次请求（业务一致，非逐字节相同）。
- 已存在且 `failed_retryable` 且 hash 相同：允许重新进入 `processing`。
- 已存在且 `failed_final`：replay 复现首次冻结的错误 payload + status；`ConflictErrorCode` 的 payload 含 `current`，内容安全 payload
  含专用 `blocked_terms_truncated + blocked_terms`，meta 用当次请求。
- 新记录可由 `begin` 同步保存服务端生成的 `operation_context`；已存在同 key+hash 的记录无论 processing reclaim 或 failed_retryable reclaim，都必须返回首次值并忽略本次候选值，绝不覆盖。hash 冲突先于 context 使用判定。
- `operation_context` 只用于恢复外部副作用所需的稳定身份和不可重建输入，必须经 operation 专属严格 decoder 校验。publish/revert
  提交审核时保存首次完整 Rule 基线；读取和恢复边界见 `chapter-publish-spec.md §4.2`。需要 context 的 started/reclaim 行若值缺失
  或损坏，UoW 以确定性内部错误响亮上报并落 final `system.unknown`，不得按普通未知错误归为 retryable 形成重试风暴。
- 终态不可逆：`markSucceeded` / `markFailedRetryable` / `markFailedFinal` 都只能以 CAS 从 `processing` 转移；`succeeded` / `failed_final` 不得被任何失败回写、迟到成功或 reclaim 覆盖。`failed_retryable → processing` 只允许由持有 `FOR UPDATE` 行锁的 `begin/reclaim` 执行。CAS 未命中时必须在同一事务重读并区分既有终态；行缺失或仍为其它非终态属于持久化不变量错误，必须响亮失败，不能静默当作已写成功。

M1 processing 超时默认 15 分钟；`chapter.generate` 与 `chapter.review` 设为 60 分钟。Reviewer 的公开 500k 正文会串行切片，
单次 Gateway 最坏含两次 120 秒 attempt，15 分钟不足以覆盖合法任务；60 分钟覆盖该有界最坏调用链及 PG/Gitea/配额开销。
超时后同 key + 同 hash 可由 service 把记录重新置为 `processing` 并重试。

---

## 7. Idempotency + Unit of Work

### 7.1 request_hash

`request_hash` 由 service 用 domain 量计算（配料全是业务量，无 HTTP method/route，故在 service 算不算分层泄漏）：

```text
sha256(operationType + NUL + canonical_json(command_input))
```

`NUL` 是单个运行时 U+0000 分隔符，用于消除 operation type 与 JSON 直接拼接的前缀歧义；源码必须写成转义 `"\u0000"`，不得嵌入真实 0x00。`command_input` 已含全部资源标识（path 参数已并入强类型 command 字段，如 `chapter.create` 的 `projectId`、`chapter.publish` 的 `chapterId`）与 body，无需单独的 route 字符串。API 声明为同义的输入必须先归一化再 hash：`rule.create.volume_id` 省略/`null` 均归一为 `null`；`chapter.create.volume_id` 与 `rule_id` 同理。不纳入 hash：`X-Trace-Id`、`X-Request-Id`、`X-CSRF-Token`、cookie、`Idempotency-Key`。规范化规则上线前已经持久化的幂等行，由对应 service 仅枚举同一 domain command 的等价旧表示作为兼容 hash；新建或 reclaim 的记录始终写当前规范化主 hash，非等价业务字段仍必须冲突。

### 7.2 普通 PG 写操作

适用于 `PATCH project`、`POST chapter` 等主要副作用在 PG 内的操作：

```text
const outcome = await withIdempotentUnitOfWork(
  ctx,
  { operationType, idempotencyKey, requestHash, successStatus, resourceType, resourceIdOf, toSnapshot, onFinalFailure? },
  async (tx) => {
    // 回调只写业务逻辑：UoW 外层已处理 begin / replay / conflict / in_progress 判定
    -> business repository writes        // service 组合一个或多个 Repository 单表写
    -> eventStore.append                 // 与业务写入 + markSucceeded 同一事务（下述 tx2）相邻三步
                                         //   append 内部自动：advisory_xact_lock(tenant_id, stream_id)
                                         //                  + SELECT MAX(stream_revision)+1 + INSERT
    return record                        // 返回 domain 结果；UoW 在 tx2 内 markSucceeded(toSnapshot(record))
  }
);
// outcome：{ replayed:false, result } 首次执行 ｜ { replayed:true, responseStatus, responseBody } 重放命中
// 失败 replay(failed_final) / in_progress / conflict / 未预期错误 → throw（apps/api 边界映射成 AppError）
```

**stream_revision 分配规则**：service 不显式传 `stream_revision`，由 `eventStore.append` 在同事务内通过 advisory lock 串行化分配。业务回调里如果连续多个 `eventStore.append` 写同一 `stream_id`（如一次 publish 写 `chapter.published` + `chapter.status_changed` 两条），同事务内 advisory lock 可重入、`MAX+1` 自然递增，无须业务关心。

**硬性约束（不是"尽量"）**：业务写入、`eventStore.append`、idempotency **成功**终态（`markSucceeded`）**必须**在同一个 PG transaction（下述 tx2）内原子提交（**失败**终态因业务回滚必然另起事务，见下“三事务结构”）。若 `eventStore.append` 失败，整个事务回滚、业务行不落库——绝不允许出现"业务表更新成功但无对应事件"的中间态。

**职责切分（UoW vs Service）**：idempotency 的 `begin` / replay / conflict 判定 / `markSucceeded` / `markFailed` 状态机由 `withIdempotentUnitOfWork` 这个**统一 helper** 拥有，不在每个 service 方法里重复实现；Service Facade 的回调**只**承载业务校验 + Repository 写 + `eventStore.append`。这样 N 个 service 不再各抄一遍幂等样板，幂等与事务边界收敛到一处。

**分段事务结构 + opts 语义 + replay 一致性（A.07 落地）**：

- **事务切分**：① `begin` 独立短事务提交（使 `processing` 标记 / 失败终态能在业务回滚后存活）→ ② 可选的已提交结果恢复短事务（只对带稳定 `operation_context` 且提供 `recoverCommittedResult` 的操作启用）→ ③ 业务写 + `append` + `markSucceeded` 同一事务原子（即 tx2）→ ④ 业务回调抛错时另起事务 CAS `markFailedFinal`（确定性业务拒绝，携完整错误 payload）/ `markFailedRetryable`（未预期错误）；若本次 CAS 确实落下 `failed_final`，可在同一事务继续执行 `onFinalFailure`。进程在 tx2 与失败记录之间崩溃则 `processing` 行留到 `expiresAt` 超时，由后续重试 reclaim。
- **opts 字段**：`successStatus`（业务成功语义状态，create=201 / 其余=200）、`resourceType` / `resourceIdOf(result)`（从 tx2 实际结果提取成功主资源 ID，避免 reclaim 或无变化短路把本次未使用的预生成 ID 写入审计列）、`toSnapshot(result)`（domain → 可持久化 JSON 快照的纯函数；A.08 注入 domain→wire 资源映射，使快照 JSON-safe，core 不 import wire DTO）、`onFinalFailure(tx,error)`（可选，只允许本地 PG 失败审计）。`resourceIdOf` 与 `toSnapshot` 都是无 IO 的确定性投影；抛错按映射缺陷 fail closed 为 final `system.unknown`。`onFinalFailure` 必须在失败 CAS 返回 `marked` **之后**运行并与该 CAS 原子提交；CAS 返回已有 succeeded / failed_final、retryable 失败或 replay 时不得调用，避免 ambiguous commit 被误记失败或重复审计。
- **可恢复 operation context（#73）**：需要在外部副作用前稳定服务端身份的操作可额外提供 `operationContext={ initialValue, decode }`。tx1 新建行时持久化 `initialValue`；reclaim 返回首次值；UoW 只把经 `decode` 验证后的 context 传给 `externalEffect`。无此需求的纯 PG 写和 chapter publish/revert 省略该选项，行为不变。context 不是 request_hash 的一部分——它是同一用户意图的服务端执行身份，而非客户端命令字段。
- **已提交结果恢复（#94）**：需要处理历史 poisoned retryable 的操作可在稳定 context 上额外提供 `recoverCommittedResult(tx, context)`，返回 `{ kind:"not_found" }` 或 `{ kind:"recovered", result }`。它在 externalEffect 前的短事务运行，只允许读取并严格验证该 context 对应的业务结果，不自行写幂等状态或调用外部系统；命中时由 UoW 在同一事务完成 `resourceIdOf`、`toSnapshot` 与 CAS `markSucceeded`，随后以 replay outcome 返回，不执行 externalEffect / tx2 业务回调。恢复器发现“主资源存在但组成、事件或命令字段不匹配”时必须抛确定性恢复不变量错误，UoW 冻结 final 500；因为此时外部钩子尚未运行，不做补偿。普通查询抖动仍按 retryable 分类。
- **`toSnapshot` 失败分类（#8）**：`toSnapshot` 在 tx2 内 `markSucceeded` 前调用，落在「决定 tx2 成败」的事务边界内——这是**刻意的**，`markSucceeded` 必须与业务写 + `append` 原子（否则出现「有成功标记但快照无效」或反之的中间态）。契约既约定它是**纯函数**（无 IO、确定性），其抛错必属**确定性映射 bug**（意外 null / 不可序列化字段 / mapper 自身缺陷），**重试必再抛**。故 UoW **不**把它归入普通「未预期错误 → `failed_retryable`」（那会造成「本应成功的写被回滚 + 确定性 bug 被判可重试」的重试风暴），而是：① 抛出前经 `onBackgroundError("idempotency.toSnapshot", err)` **响亮上报**（不埋雷）；② tx2 照常回滚（拿不到有效快照就不留半成品成功行）；③ 落 **`failed_final`**（同 key 后续 replay 原失败，不占 key 重试）；④ 对外仍以 `system.unknown` / 500 呈现，绝不泄露内部映射细节。core 内以独立错误类 `SnapshotSerializationError` 承载（不是 `DomainError` 的「业务拒绝」，而是内部序列化缺陷的确定性子类）。
- **replay 一致性**：复现的是**业务 payload + status 语义**，`meta.request_id` / `trace_id` 用当次 replay 请求。失败快照通常为
  `{ error_code, params }`；`ConflictDomainError` 为 `{ error_code, params, current }`；`ContentSafetyDomainError` 为
  `{ error_code, params, blocked_terms_truncated, blocked_terms }`。UoW 须先识别这些专用错误；缺专用字段或 schema 损坏时 final 500
  fail closed。

**tx2 ambiguous commit（#94）**：事务执行器抛出 commit/连接错误并不能证明服务端已回滚。UoW 捕获 tx2 异常后照常尝试失败 CAS：若 `processing → failed_*` 成功，按原失败分类继续；若 CAS 未命中且同事务重读为 `succeeded` / `failed_final`，说明终态已经由另一已提交事务决定，必须直接返回该持久化 replay，且不得执行补偿或 `onFinalFailure`。这样“服务端已提交、客户端只收到断线”的当前请求可自愈为 replay success；即使响应再次丢失，下一次同 key 也由 `begin` 直接 replay，绝不重跑外部副作用。不得仅凭异常类型猜测 commit 结果，也不得用 tx3 把终态降级。

### 7.3 跨存储写操作

适用于 `POST /projects` 创建 Gitea repo、`publish` 写 git commit：

```text
short PG tx:
  -> idempotency.begin(status=processing, operation_context?=首次服务端身份)
  -> commit processing record + immutable operation_context
external side effect:
  -> Gitea createRepo / commit（使用 begin 返回并校验后的 context）
final PG tx:
  -> write business rows
  -> append EventStore
  -> idempotency.markSucceeded
```

失败规则：

- 外部副作用未发生：`failed_retryable` 或 `failed_final`。
- 外部副作用可能已经发生：不能删除 idempotency 行；必须保留 `failed_retryable`，重试时用外部系统的幂等特征恢复。
- Gitea createRepo 重试时，必须先从幂等行恢复首次 `project_id` / `default_volume_id`，再推导同一 repo path；若该 path 已存在且属于同一项目预期 path，视为成功继续。禁止在 reclaim 时重新生成身份。
- Gitea commit 重试时，先按 `content_hash` 查已有 commit，存在则复用 SHA。

### 7.4 SSE 写操作

`chapter.generate` 是 `POST` + SSE，不能用普通 JSON replay 原始响应。

M1 规则：

- tx1 为首次 `chapter.generate` 持久化不可变
  `ChapterGenerateOperationContextV1 { v:1, task_id, chapter_id }`。Writer Gitea commit body 写入同一 `task_id` 与
  `content_hash` trailer；它们是崩溃恢复身份，不进入 prompt，也不替代租约、PG revision 或 Gitea expected-base guard。
- 首次进入 `DRAFTING.streaming` 时，同一 tenant transaction 在 `chapter.status_changed` v2 中保存该 task 实际消费的
  完整 `review_basis`。必须基线超预算在 provider / Gitea 前失败；same-key reclaim 与最终 auto request 必须使用唯一
  起始事件中的快照。旧 v1 事件若不能证明完整快照则 fail loud，不读取 current Rule 补造基线，也不回填历史事件。
  首次任务在任何 Gitea 访问前检查必需预算；已经起始的 task 仍先只读 Git 检查是否有可严格恢复的既有提交，
  命中时无需重新调用 provider，也不应被当前预算阻断。只有未命中恢复才检查重跑 provider 所需预算。
- Writer 正常提交必须把任务开始时捕获的 `expectedBaseGitRef` 显式传给 Git 内容端口。端口须在 content-hash
  “相同即复用”短路**之前**校验当前章节文件的 `lastCommitSha`（首发为 null）仍等于 expected base，并把读后到
  PUT 间的 blob 竞争翻译为 `chapter.git_ref_conflict`；不得因提交瞬间重新读到了新 blob 就覆盖。崩溃恢复不再次
  调此写端口，而走下述 trailer 读证据路径。
- Writer 在 terminal usage 已提交、commit 级内容安全通过并再次确认租约所有权后，须先用独立 PG 短事务按目录共享锁、原章写锁顺序核实
  [原章和安排的归属](../api/m1-api-contract.md)。已冲突的本次尝试在写检查点前停止。通过后在该事务中追加
  `writer.output_prepared { task_id, chapter_id, base_git_ref, content_hash, final_call_id, usage_event_ids[], total_chunks }`，随后在真正
  调 Git 写端口前同时重检任务取消信号与 Valkey 当前 owner。Git 返回后、最终 PG 事务前再次执行相同复核；失去执行权
  时保留 Git 恢复证据并落 `failed_retryable`，不得推进 Chapter。该事件是不含正文的外部副作用前检查点，不是业务成功事件，也不允许推进 Chapter
  或幂等状态；这是 §7.2“业务写 + 成功事件 + markSucceeded 同事务”之外的显式 intent-checkpoint 事务。
  最终事务按相同顺序核实归属，等锁结束和交回成功结果前再次检查本地失权信号。不得在事务内等待 Git 或 Valkey。
- `processing`：同 key + 同 hash retry 固定返回 `request.idempotency_in_progress`；只有不同 key 的新操作争用同章活租约时才返回 final `chapter.streaming_locked`。`failed_retryable` 的同 key reclaim 若在旧 attempt 失败已公开、租约清理尚未完成的窗口撞锁，必须继续落 retryable，不得把同一行改写为 `failed_final` 423。
- `succeeded`：`response_status=200`，幂等快照保存 `response_mode='writer_sse_terminal'` 及
  `task_id / chapter_id / git_ref / chapter_revision / event_id / usage_event_ids`。replay 返回短 SSE，只发送
  `progress(completed)` + `done(succeeded)`；前端随后 refetch 章节详情。
- 建连前 `failed_final` 继续冻结普通 HTTP error snapshot 与原 status；HTTP 200 已提交后的流内终态失败则冻结
  `response_mode='writer_sse_terminal'`，replay 返回短 SSE `error` + `done(failed)`，不把同一失败改写成 HTTP 500。
- 若 Gitea commit 可能已发生而最终 PG 事务结果不明，必须保留 `processing/failed_retryable`，不能冻结上述
  `failed_final`。同 key reclaim 在重新取得章节租约后分两条严格证据路径：① file ref 已前进时，最新 commit trailer
  的 `task_id` 必须匹配 operation context，trailer hash 必须等于正文实算 hash，且该 task 的唯一
  `writer.output_prepared` / terminal usage 必须完整一致；
  ② file ref 仍等于 PG base 时，可命中该 task 的唯一 `writer.output_prepared`，其 chapter / base / 当前正文实算 hash /
  `final_call_id / usage_event_ids / total_chunks` 必须和 append-only usage journal 及任务检查点精确一致。两条路径都还须证明 Chapter revision /
  git base 符合原命令，才可复用对应 SHA 并补做最终业务 / EventStore / `markSucceeded` 事务，不得再次调用 provider。
  ref 已前进却证据不全，或检查点多义 / 字段不一致时 fail closed，并把残留状态留给 #37 对账；ref 未前进且检查点
  缺失或哈希不同只表示没有可恢复输出。操作重放、执行权和费用分开核对。缺乏未执行证据时不得重新外呼，已冻结的原键只回读。孤立任务按[写作恢复](../agents/writer-spec.md)裁决，所有物理尝试先按[费用保护](../../cross-cutting/quota-billing.md)预留。
- 严格恢复未命中后，同一 Writer `task_id` 最多累计 6 条已提交 usage 的物理 attempt。M1 单次 Gateway 最多产生 2 条，
  Writer 在任何 plan / Context / streaming 状态迁移 / provider 之前以 `listTaskUsage` 的稳定 journal 数量预留最坏 2 条；
  `used + 2 > 6` 时以 final `llm.gateway_circuit_tripped` / 503 冻结当前 key，不调用 provider，调用方须以新 key 建立新
  task。此上限从 append-only journal 推导，不新增可漂移计数列；Git / checkpoint 严格恢复先于预算裁决且不消耗预算。
- 不同 key 对 stale `DRAFTING.streaming` 做 orphan recovery 前，必须先比较 Gitea 当前章节文件
  `lastCommitSha` 与 PG `git_ref`。不一致表示旧任务可能已有未登记 commit：新 key 返回
  `chapter.git_ref_conflict` 且不推进 revision / substate，不得先改 paused 再让旧同 key 永久失去恢复前置。
- M1 不做 chunk 级 replay；断线恢复按 API 契约刷新章节状态。
- 进程 shutdown 必须把同一任务级 `AbortSignal` 贯穿 Context source、内容安全与 Gitea 读写端口；Gateway 继续消费同一
  signal。PostgreSQL 驱动当前不能从 Repository 端直接取消已经发出的语句，故 Writer 的 tenant transaction 必须用
  `SET LOCAL statement_timeout` 收紧为 2 秒，并在每个不可逆阶段前后复核 signal / lease。关闭流程须等待任务暂停、
  租约 release 与后台 Promise settle 后才释放连接；进程级 45 秒上限覆盖 app pool 的 30 秒全局 SQL 上限及后续清理，
  不能只发 abort 后依赖短窗口强退。

### 7.5 Director JSON 写操作：消息 exactly-once 与持久化 fencing

> [委托协议候选](../api/m1-api-contract.md)拟扩展有 `workspace` 的主会话。用户消息提交时冻结动作、范围与依据，回复提交时再次核实。
> 主回复、至多一项写作请求、事件与幂等结果在同一事务落库。Writer 不持有主会话锁，独立短事务认领。
> 使用递增代次防旧执行者写回。先核对任务状态、权限及原依据，再一次性登记结果与完成事件。失败和接手都不清工作稿。
> 阶段推进的成功消息对查询须同时核验 user 行的 `workspace_context IS NULL`，排除委托，保持原灵感门槛。旧请求重放沿用初始身份，不能从历史回复再次派发。

`director.message.create` 固定同步 HTTP，但 provider 内部走 stream。它不能套用“一个 PG 回调完成全部工作”的普通 UoW，
因为安全 user message 必须先提交，provider 可能随后失败；因此复用同一 IdempotencyRepository 状态机并采用以下分段事务：

1. HTTP 边界完成认证、CSRF、共享 schema 与 project/main-conversation 可见性校验后，先执行 idempotency `begin`。
   首次 begin 原子冻结
   `DirectorMessageOperationContextV1 { v:1, conversation_id, user_message_id, director_message_id, task_id }`；
   `user_message_id` 必须等于已进入 request hash 的 `client_message_id`。processing/retryable reclaim 解码并复用首次值，
   绝不能创建新 task 或新 message ID。
2. `begin` 成功后才运行 L1 `chat_input`。命中时不取 turn lease、不写 conversation message、不调用 provider；在独立
   失败事务把同一幂等行冻结为 `failed_final(content_safety.blocked)`，并只追加脱敏安全审计。同 key replay 返回首次
   `blocked_terms_truncated + blocked_terms` 快照。
3. L1 通过后获取 `tenant_id + conversation_id` 的可续租 main-turn lease。不同 key 争用活 lease 返回并冻结
   `director.turn_in_progress`，且不写 user message；相同 key 尚在 processing 早已由 `begin` 返回
   `request.idempotency_in_progress`。Valkey owner token 不是 fencing token。
4. 首次执行在 tenant transaction 内经 `appendUserMessage` 重新锁定并校验项目仍为 `INSPIRATION`，再写 user 行、
   推进 conversation revision，并追加
   `conversation.message_added` v2 + 唯一 `agent.task_started`。reclaim 若发现完全匹配的 user 行与 started 事件则复用；
   部分存在、字段不符或多义证据属于确定性不变量错误，final 500 fail loud，不能再插一条“兜底”消息。
5. Context 只装配该 user 行的 `conversation_id + anchor_message_id` 快照；Director 调
   `Gateway.callStream`，由服务端 observer 完整聚合内容，计量由 `meteredLlmStream` 提交。临时 provider/事务失败可把
   幂等行标为 `failed_retryable` 并写 `llm.error_occurred`；同 key reclaim 仍复用原 `task_id` 与 user anchor，不重复
   `agent.task_started`。只有 operation 进入不可重试终态时才追加一次 `agent.task_failed`；成功只追加一次
   `agent.task_completed`，同一 task 不允许两个 terminal task 事件。
6. 成功输出在最终 tenant transaction 内调用 `appendDirectorMessageIfCurrent`，以 anchor sequence/last pointer 与项目
   `INSPIRATION` 状态做持久化 CAS；命中后原子插入冻结 ID 的 Director 行、追加
   `conversation.message_added / llm.stream_completed / agent.task_completed`，并 `markSucceeded` 保存完整同步响应快照。
   CAS 未命中则事务不写回复，以 `director.turn_superseded` + `agent.task_failed(retryable=false)` 收敛为
   `failed_final`；已经提交的真实 usage 保留。客户端必须 refetch，不得用同 key 把迟到回复插回旧位置。

严格恢复先于再次调用 provider：若冻结的 Director message、配对 user message、两条 message event、terminal usage 与
task-completed 证据唯一且完全一致，而 idempotency 仍非 success，则在短事务补 `markSucceeded` 并 replay；任一证据缺损或
多义必须停止自动处理。只有用户消息且仍为当前末尾时还须核对原尝试。确认未执行且费用许可有效才可按[网关 §4](../services/llm-gateway-spec.md)受控重试。若 anchor 已被后续消息
替代或项目已推进，则直接 final `director.turn_superseded`。这里的 exactly-once 指**一个逻辑 turn 最多一条 user 与一条
Director 消息、一个稳定 task 和一份成功响应**；物理 provider attempt 仍可能因明确回滚后重试而多次发生，每次实际 usage
都必须如实记账，不能声称 provider exactly-once。

`project.stage.advance` 也必须先走幂等 begin，再争用同一个 main-turn lease。持有 lease 后在 tenant transaction 内锁定
project 与 main conversation，复核当前状态和 `hasSuccessfulPair`，再原子更新状态、追加
`project.stage_advanced` v2 并 `markSucceeded`。活跃主 turn 存在时返回 `director.turn_in_progress`；若旧 holder 的 lease
已过期，advance 可取得 lease 并先提交，但旧 holder 随后仍会被上面的 `project.status == INSPIRATION` CAS fence 拒绝，
不会在 OUTLINE 后追加迟到回复。

### 7.6 Director side JSON 操作：ephemeral idempotency 与审计边界

`director_side_query` 不能复用 §7.5 的 PG IdempotencyRepository：其 success response 含临时 question/answer，冻结后会
突破 TTL。side route 因此不产生 `OperationType`，也不调用 `IdempotencyRepository`；创建、消息与关闭分别依赖 path
`side_thread_id`、Valkey `client_message_id + request_hash` operation ledger 与幂等 DELETE。完整 wire/错误语义见
`../api/m1-api-contract.md §7.3`，key/state 原子性见 `data-model.md §1.4.1`。

Side application service 不注入 `ConversationRepository` / `ProjectRepository` 的写能力。生产组合必须拆成：

- `DirectorSideAnchorReader`：只读 project、唯一 main conversation 与 `sequence <= anchor` 消息；
- `DirectorSideThreadStore`：只通过受限 Lua 端口操作 Valkey meta/state/open/lease；
- `DirectorSideAuditPort`：只允许追加内容安全摘要、`agent.task_* / llm.*`，并查询当前 task usage 以核对 Gateway evidence；
- Context/Gateway/quota/content-safety/ToolRegistry：沿既有只读或计量端口接入。

固定跨存储顺序为 Valkey claim → task-start audit → provider/usage → terminal audit → Valkey publish。没有跨 PG/Valkey 的
伪事务：terminal audit 未成功前不得公开 answer；terminal audit 已成功但 thread 随后关闭/过期时，task completed 仍真实
表示计算已完成，result 只因 ephemeral lifecycle 被丢弃。任何 Store CAS 失败都不能反向删除 usage/audit，更不能把答案
写进主 conversation“补偿”。close 永远先清正文；若 terminal audit 暂不可用，只保留无正文 closing metadata 与结构化
错误，受管 task finalizer 在 hard TTL 内收敛，不能恢复正文来重试业务发布。

HTTP abort 与主 Director 一样只 detach；retryable side attempt 已 terminal 后，同 logical message 才能以新 `task_id` 显式
重试。非正常 API 崩溃留下的 active attempt 由 30s lease 标识；下一次访问发现 state.active_turn 存在而 owner lease 不存在
时，先以原 task ID追加 `agent.task_abandoned`，再把 operation 原子转为 retryable。不得后台自动调用 provider，也不得在
缺少明确 client replay 时生成新 task。

---

## 8. Service Facade

写命令统一上下文（传输无关；HTTP method/route 不进入 service）：

```typescript
type OperationType =
  | "project.create"
  | "chapter.create"
  | "chapter.draft.discard"
  | "chapter.publish"
  | "chapter.revert"
  | "chapter.generate"
  | "chapter.review"
  | "chapter.review.decision.create"
  | "director.message.create"
  | "project.stage.advance"
  | "outline.create"
  | "outline.delete"
  | "rule.create"
  | "cli.grant.create"
  | "cli.grant.extend"
  | "cli.grant.revoke"
  | "cli.contribution.create"
  | "cli.catalog.authorize"
  | "cli.catalog.revoke"
  | "cli.director.chat"
  | "cli.director.reply"
  | "material.confirm"
  | "material.version.create"
  | "chapter.draft.adopt"
  | "cli.grant.activity"
  | "cli.grant.renew"
  | "cli.grant.end";

interface CommandContext {
  operationType: OperationType; // 业务操作标识；唯一约束与 request_hash 的权威来源
  idempotencyKey: string; // 通常由客户端生成；chapter.review 例外由 auto request event ID 确定性派生
}
```

只有公开契约明确要求持久 `Idempotency-Key` 的 service 方法接收 `CommandContext`，并统一返回
`IdempotentOutcome<DomainRecord>`（§7.2）。revision-guarded draft save、Outline/Rule update 与
Project PATCH/DELETE 不属于 `OperationType`，直接走 tenant transaction；响应未知时由客户端 refetch/current 对账，不能伪造
幂等 replay。

`OperationType` 的**唯一物理 ABI owner** 是 `packages/shared/src/idempotency.ts`：`OPERATION_TYPES` 是精确常量元组，
`OperationTypeSchema` 与 TypeScript `OperationType` 只能从它派生，并继续由 `@narrative-maestro/shared` 根出口导出。该文件必须精确
等于上方清单，不允许保留 `project.update / project.delete / chapter.draft.save / outline.update` 等无持久 key 的“兼容成员”。
数据库列刻意保持 `text + 长度/文法 CHECK`：PG 只拒绝结构非法值，当前应用可执行的语义闭集由 shared ABI 拒绝；二者不是两份
重复枚举，也不为每次新增 operation 改成 PG enum migration。

M1.C 由独立 shared ABI 叶子一次性收口该文件、根 export、exact-set golden 与遗留测试；#164 / #196 / #198 / #204 都只能消费，不能
顺手增删枚举。#194 独占 Outline DTO 与 `outline.has_children` 等 Outline 专属 ABI，#202 独占 DraftResource / Discard DTO，
#181 独占 AuthorIntent / ReviewBasis。未来若新增持久幂等操作，必须先建立或明确指定 shared ABI owner 并让业务纵切 blocked-by，
禁止恢复“先触碰者负责”。

本机协作 #348 的共享操作清单独立维护[已确认的本机协作写入](../api/m1-api-contract.md)。
其中单书授权与撤回已在 #411 使用。#413 提交、#512 书目授权及撤回、#513 对话提问及交回应在本清单验证通过后接入。
读取材料、书目检索、回执查询和历史回看没有写入键。网页和 CLI 发起同一种对话操作时沿用同一操作名。
网页可为作者提问生成键。交回成果与回答的操作键仅由前台 CLI 提供。每次写入和重放仍须验证当前授权。

**#348 受限写入（周期修订已确认）。** 旧 activity 和 renew 保留历史操作键，禁止产生新效果。增加本人网页延长操作。

| 已登记操作 | 唯一入口和键 | 摘要中的服务端身份与输入 |
|---|---|---|
| `cli.grant.extend` | 本人网页，独立幂等键 | 租户、作者、作品、授权、预期截止与新截止，均按绝对时刻规范化 |
| `cli.grant.end` | 仅当前委托退出，后缀为 operation_id | 设备、入口、委托和授权。服务端关闭成功后同一证明只允许短时核对原结束结果 |

以上操作作用域均含原租户和作者，沿用 UUIDv7 及既有重放、冲突、失败规则。申请、设备导入和挑战分别按 session_id、申请 ID 和挑战操作号防重，不能用新键刷新旧请求。设备管理归本机管理员，不冒用网页作者。严禁将密钥、签名或正文写入幂等快照和诊断。

**#348 按书共享。** 业务事务只接收从已认证绑定解析的租户和用户上下文，事务内设置 `app.tenant_id`、`app.user_id`，不能用连接级默认值。身份引导与业务查询分离。锁内重验成员关系、周期策略与撤销状态、设备、授权、范围与资源归属。失效后不能先返回缓存回执。原有入口校验只适用于旧版。

**#348 MCP 任务与事实事务（已确认设计）。** MCP 与兼容入口共用域服务。v3 受限清单增加 `start_task / submit_task / cancel_task / graph_propose_patch`，网页独占 `graph.patch.decide` 和 `external.task.cancel`。读操作、预检、列工具、任务及普通调用均不发本人活动信号。按原锁序先核归属和授权，再锁定作品、相关原章、任务、提案和事实版本，同类按稳定 ID 排序。身份失效不得返回缓存。原号同参只查原回执，异参冲突。材料和任务复核适用于新写入，不能把已成功的重放判为重复提交。

1. 开立任务校验角色、动作、材料与成果共享，保存冻结清单并返回服务端 ID。状态为 `open → submitted / cancelled / stale / failed / expired`，同一任务只能进入一个终态。新周期的外部任务在准入时即取得执行权，自然到期仍为 `open`，派生 `finish_only`，不写 `expired`。`expired` 仅兼容历史记录。新周期内网页登录自然过期不使任务过期。主动结束、撤权或禁用导致的未完成任务标 `cancelled` 并区分原因。取消或失败后另开任务，不复活旧任务。终态回执和原成果可追溯。
2. 任务提交在同一事务校验角色、执行代次、全部输入版本及允许输出，写贡献或候选、任务终态、事件和唯一回执。同一任务同号同参只回原结果，异参冲突，换号不能增加第二份成果。同稿审核必须晚于候选成功提交。操作结果不明按[逐笔恢复](#逐操作恢复)处理。
3. 作者核对已收到的候选使用本人网页编辑权，和外部访问分开。撤权前尚未收到的结果不得落库。已收结果保留，网页重新核实当前作者、原件、正文批准链和明确选择，严禁以已撤回的委托继续读取、补交或代为决定。核对期间版本变化整次回滚。若存在未决项则提案仍为 pending，全部处理后有采纳为 merged，否则 discarded。每次决定推进提案修订，事实或来源变化才推进图修订。决定、来源、投影、[事件](eventstore-spec.md#外部图谱决定)和网页回执同事务提交，失败均不生效。读取始终复验来源，禁止陈旧投影进入正式上下文。

#### 作品级审核互斥

**M1b 起所有角色入口共用。** 以服务实例内的租户和稳定作品 ID 为粒度。作者和设备是授权条件，不能把同书拆成多个互斥域。仅同书竞争，不持有跨作品的互斥或等待队列。沿用授权与资源锁序，作品行使用 [PostgreSQL 事务行锁](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)，持久记录执行权，事务提交即释放行锁。禁止在推理、用户输入或网络等待期间持有事务。

1. 站内调度、外部 MCP、兼容 CLI、恢复 worker 和自动审核都在同一作品行下检查并登记执行中的角色。开立、派发、重入、取材、写入和最终提交必须经过同一检查。排队请求、已暂停且无执行权的 Writer 及等待交接的主助手不占角色。暂停前的执行代次必须先失效。没有持久任务的兼容交回也须在该锁下复核，不能以旧入口绕过独占。 M1b 启用前先停止旧版新派发，核清正在运行的任务及费用。无法确认旧执行者已退出或失去写权限时不切换。所有可派发实例须同时支持新规则，禁止旧实例绕开作品锁。
2. Reviewer 启动事务在取得锁后读取数据库实际时间，先清理失效持有者，核对本轮全稿和候选完成凭据。全书任何活跃角色（包括另一 Reviewer、Director 主对话或旁路、其他章 Writer）存在即拒绝，不排队抢占。反向竞争时，审核占用一旦生效，拒绝其他角色启动、恢复、继续取材或交回，包括通用 `context/submit`、新 Director 轮次和图谱修改。原回执核对、无正文进度、审核专属读取与交回、停止、撤权、作者编辑保留。网页作者查看自己原件不受限。 原授权有效时，审核期 `list_tasks` 和状态只给进度、原委托有效期和核对原操作所需的最少引用。禁止借其他任务、历史页、普通贡献或 `result_id` 展开旁路原文。
3. **外部角色单次执行权不设时长。** 作品独占由任务 ID 与执行代次标识。所有外部角色均不设运行上限、空闲超时或心跳续租。执行代次单调递增，只有任务更替时才变化。站内任务沿用各自已有执行期限。授权与任务分别核对，原委托经本人有效续期时原任务继续，保留代次。任务运行本身不续期。准入和交回时均在锁内核查周期和撤权状态、委托、设备、成员资格与输入版本。成功、明确失败、取消、主动撤权、失去资格、换稿或其他依据失效时，原子记录终态并释放匹配的持有者。旧代次不能交回、释放或取消后来任务。单次非法请求不取消合法任务。
   - [在途任务](../services/agent-tools-spec.md#创作授权到期时的在途任务)在同一事务按下文顺序加锁，再锁任务和执行代次。用锁后最终裁决时的数据库[实际时间](https://www.postgresql.org/docs/current/functions-datetime.html) `clock_timestamp()`，不能用事务开始时间。准入要求 t < 截止，登记与执行权一同提交，回滚无权。t ≥ 截止仅原绑定可完成该代次，交回前复核资格、输入与持有者。交回先成功则保留结果，撤权或取消先成功则拒收。终态、唯一结果、操作回执和对应独占释放同事务提交。
4. 断网、单次请求超时、关闭 stdio 或进程崩溃都不能证明外部任务已结束。服务重启后按持久记录复核，仍有效的任务保留执行权。重连先按原号查回，只能继续原任务。失联的 Reviewer 在自然到期后也持续独占本书，作者可在网页主动停止，无需等待助手上线。下次准入复核撤销和依据，禁止仅凭截止回收，不能依赖定时扫描。失效后禁止迟到交回。
5. 手动保存新的受审正文、切换本轮输入、调整依据或影响该稿的章序时，在原写事务内让受影响的审核失效并释放。作者手动编辑其他章且不影响输入时无需取消审核。内容变化后旧报告仅供历史对照。审核交回与编辑竞争时，先完成则保留旧报告并在编辑生效时标旧，后完成则拒收。新审核必须等待新一轮抽取。

#### 逐操作恢复

**M1a 起。** [旧版基线](../../../scripts/native/journal.ts)在 `reserve` 读取单一 `row.outstanding`，只放行该号的回执。[分次调用](../../../scripts/native/independent.ts#L83)先处理状态，取材、其他回执和独立交回会进入该判断。故障对照为甲操作丢回执，乙操作仅查另一已成功回执，旧逻辑仍返回进行中。[新版](../../../scripts/native/journal.ts)按原操作号与意图登记待查项，允许其他回执和独立读写，绝不放宽审核互斥。

- 原生层在派发前原子持久登记每次操作的配置代次、原委托、操作号、请求摘要、业务目标与预期结果。多个宿主共享本机记录。已知操作重试只查原号，跨进程、换助手不得改正文、执行方声明或编号。旧单槽记录按原归属迁移成一条未明记录。损坏或归属不清时停止相应恢复并提示网页核对，不猜目标。
- 按业务目标限制后继。结果未知只拦同一意图及依赖该结果的动作，如原问题的再次回答、未确认母稿的下游、同一任务再次提交。独立读取、其他号查回和无依赖写入继续按服务端授权及作品互斥裁决。取消是独立操作，与提交由服务端唯一终态裁决，任一回执不能清另一条记录。
- 同参同号返回原结果，异参冲突。有效期内可查原回执，超时、5xx、查无记录或处理中均保持未知，不能推定失败。仅写入端明确拒绝、核对到原结果或服务端证明任务已被不可逆终态封闭时解除对应阻塞。不能确认时保留待查，不以超时自动换号重投。不同操作号同时提交同一任务时锁定原任务，最多一个新结果，另一方重读状态。自然到期后原证明只可核对已绑定原任务、代次的交回或取消操作的最小回执，同号重放同样裁剪。其他操作或主动撤权后仅本人网页核对。不借新授权查旧回执。

**原有共享事务约束。**

- 同一有效分次委托换助手不写交接记录。只有替换同一租户、作者、作品的授权才执行下述 #542，保留跨设备唯一性。成员撤除、撤权和设备禁用须与授权生效及写入裁决串行核对。
- 沿用原操作键和版本约束。共享写入摘要覆盖原授权、作品、操作、依据、内容及可选声明。先验权，再按原键及摘要查回已提交结果。新写入复核材料版本与问题状态。同一依据可有多个独立候选，同一问题只接受一次有效回答，版本或状态冲突不得静默覆盖。提交候选不写工作稿。写入与回执原子提交，跨书、跨用户或跨租户不得复用结果。

**设备登录体验已确认。** [设备码](../../cross-cutting/security-boundary.md#设备码登录)消费与绑定唯一申请须串行完成。并发请求只允许一份进入受管登记流程。同号同内容只能恢复原进度，不能扩充入口。若登记失败，回退本次写入并保持原连接。若激活回执丢失，先用原设备核实是否已激活。禁止清理已激活的记录或重复发放设备。

1. #542 交接事务先锁作品，再锁涉及的设备、委托、单书授权和签发撤销记录（旧制另锁原登录）。同类多行按 ID 排序。读取先定位归属，持锁后重新查验。所有入口遵守同一相对顺序，不持锁等待 SSH、文件读取或人机确认。[行锁](https://www.postgresql.org/docs/current/explicit-locking.html)覆盖同书首次授权时尚无旧行的情况。自然到期仍有收尾任务时保留原行及签发撤销关联，不能按无授权比较。
2. 交接比较预期授权和实际有效行，复核原件和新申请。撤旧、归档失效行、绑定新申请、写新授权和成功回执同一事务提交。回滚时不消费新码、不改变旧权。丢响应只按原键查结果。A→B 后重放 A 的签发、迟到答复或网页活动绝不能替换或延长 B。旧助手的已收贡献和问答仍归原记录。 仍有收尾任务时依序锁定并比对原授权和完整任务代次集合，仅本人明确同意方能同事务取消、释放并换发。集合改变则冲突重查，回滚保留旧收尾权。
3. **周期修订已确认。** 锁后取数据库实际时间 t，复核归属、设备、成员、撤销、授权与期限。延长仅允许有效 creation 且 t < 当前截止 = 预期截止 < 新截止。单事务写截止、操作者、前后时间和幂等回执。并发延长只有一个成功，旧键重放不再次延长，结束优先于后到延期。读回、在途结果交付前和提交落库前二次验权，截止后禁止普通交付或新写，仅保留上述收尾及最小核对。已提交内容保留。
   - 常规授权到点即逻辑失效，不依赖定时器。主动结束同步使全部派生执行权失效，按作品锁处理非终态任务并释放匹配代次的 Reviewer。自然到期不清理在途执行权。收尾时仍接受本人主动结束。重启恢复原持有者，迟到交回或旧清理不得释放新持有者。设备及成员批量撤权先封禁再按同序清理。
4. #532 先独占设备行提交禁用，授权裁决都检查该行。清理按同序另起事务，避免先锁设备再反锁作品。已提交的结果可由本人核对，禁用后不接受新访问。材料外部读取后、写入落库前及回执交付前均复核。前台断开释放进程，独立命令退出不自动执行结束操作。

**Windows 浏览器决定（#348 已确认）。** 托盘直达与原网页共享同一签发事务。按上述顺序锁定本次所需资源，串行裁决同一申请的批准、拒绝、取消和过期。锁后核对设备、归属、成员、原申请与截止，浏览器另验当前网关来源、通道代次、作者会话绑定（本地网关修订已确认）、登录、原预览和视图代次。批准写唯一终态与单书交接、授权及回执一次提交。拒绝或取消不改变旧授权。重复提交同键同参查原决定，异参或对立决定不得覆盖。过期清理不能覆盖已提交结果。断线恢复先查原决定，再按现有权限核对有效授权。只读状态不可触发新签发。设备禁用优先阻断结果交付，活动 Web 流同时失效。通道关闭只撤销浏览器绑定，不得冒充主动注销或撤销已签作品。切换或撤销与提交竞争时按同一锁后状态裁决，断线不能反转已提交终态。

#519 独立登记[作者操作 §10.3](../api/m1-api-contract.md)中的确认关联、主动留稿和采纳。#427、#432、#452 依次使用
`material.confirm`、`material.version.create` 和 `chapter.draft.adopt`。外部候选与站内候选共用作者采纳命令，
外部助手没有采纳权限。材料列表、原文预览和普通暂存均不领持久操作键。

`chapter.review` 的 M1 例外：key 固定 `chapter.review:<review.auto_requested.event_id>`，不是浏览器新建的用户操作 ID；受控 HTTP
wake 也必须携同一 key/request ID。该例外只改变身份来源，不改变 `(tenant,user,operation,key)` 唯一作用域、request hash、
processing/retryable/final/replay 语义。

幂等方法入参均为 domain 形状，service 内部用 command 算 `requestHash` + 组装 UoW opts 调
`withIdempotentUnitOfWork`；replay 命中时只有持久化 snapshot、无 domain result，故必须透出 outcome 由 handler 据
`replayed` 分流。wire↔domain 映射只在 `apps/api` 边界完成（见 §2 `mappers/` 与 §6.1）。

> 📌 A.08 落地进度（2026-06-09，切片 1「核心 service 层」）：`services/project-service.ts` / `chapter-service.ts` 已从 interface stub 改为工厂实现（`createProjectService(deps)` / `createChapterService(deps)`），写方法签名统一改为返回 `IdempotentOutcome<DomainRecord>`，真 PG 集成测试覆盖。本切片落地：ProjectService `createProject`(UoW) / `listProjects` / `getProject` / `patchProject` / `deleteProject`，ChapterService `createChapter`(UoW) / `getChapter` / `listChapters`。
>
> **仍顺延（切片 2，gated on A.07-字面 Auth.js）**：Hono 路由接线 + `DomainError → AppError` 边界 translator + wire mapper（真 `toSnapshot`）——它们都需 `TenantContext` 来自 Auth.js session。`publish`（§8.3）跨存储 Gitea commit 留 **A.11**；`ensureDefaultTenant`（§8.4）随 Auth boundary 留 **A.07-字面**；SSE `generate` / `review`（§7.4）留 **B.04 / B.05**。
>
> **编号澄清**：本节工作流口头称「A.07 service facade」，但 `implementation-plan.md §4.1` 字面把 A.07 编号给了 NextAuth/Auth.js；service facade 实为 A.08 组件。A.07 阶段只先行交付了 `withIdempotentUnitOfWork` + `computeRequestHash` helper 本体（纯 PG），本 A.08 切片在其上建 service 层。

### 8.1 ProjectService.createProject

职责（idempotency 状态机由 `withIdempotentUnitOfWork` 承担，本方法不手动 begin / mark；见 §7.2 / §7.3 职责切分）：

0. HTTP 边界必须先按 `m1-api-contract §1.5` 校验 PostgreSQL 可表示性：Project title 及配置 JSON 的所有 key / 字符串值不得含 U+0000。校验失败直接返回 `request.validation_failed`，不得进入本 service、创建幂等行或调用 Gitea。Rule / Chapter 等其它 PG `text` / `jsonb` 写入口遵循同一顺序。

1. 计算 `requestHash`，并生成本次候选 `ProjectCreateOperationContextV1 = { v:1, project_id:UUIDv7, default_volume_id:UUIDv7 }`；`git_repo_path = repos/{project_id}` 只从 context 推导。
2. 调 `withIdempotentUnitOfWork(ctx, opts, fn)`；`opts` 固定 `operationContext={ initialValue:candidate, decode:strictV1 }`、`recoverCommittedResult`、`successStatus=201`、`resourceType="project"`、`resourceIdOf=(project)=>project.id`、`toSnapshot`。tx1 对新 key 保存候选 context；failed_retryable / 过期 processing reclaim 则返回首次 context，忽略本次候选。
3. `recoverCommittedResult` 在任何 Gitea 调用前按 context 查询项目、指定默认卷、项目唯一主 conversation 与创建事件。只有项目仍是该命令创建后的原始字段集（含 title/template/guidance/auto/cost/初始 status/空配置/CNY/git path/未删除）、默认卷与主 conversation 唯一且字段一致时才继续。`project.created` v3 必须以 `main_conversation_id` 精确指向该行，并存在同事务、同 identity 的 `volume.created` / `conversation.created`；v1/v2 历史项目允许由 #132 migration 回填 conversation 且没有伪造的 `conversation.created`，但仍须按旧版本规则严格校验 project/default-volume 事件。这样既不把新写漏事件当成功，也不毒化迁移前已提交结果。恢复命中由 UoW 原子补回 `succeeded` 快照并直接 replay，不再调用 Gitea、不重插业务行或事件。
4. 未发现已提交结果时，UoW `externalEffect(ctx, persistedContext)`（tx1 提交后、tx2 前）执行 ① 用持久化 `project_id` 推导 path 并 `gitRepoProvisioner.createRepo`；成功后把同一 identity 作为 effect 交给 tx2。tx2 回调按序 ② `insertProject` → ③ 用持久化 `default_volume_id` 执行 `insertVolume`（`volume_number=1`、`title=第一卷`、`chapter_range=[1,100001)`）→ ④ 生成服务端 UUIDv7 并 `insertMain`；数据库 project 唯一约束令 retry / race 最多得到一条主 conversation → ⑤ append 含 `main_conversation_id` 的 `project.created` v3、`volume.created` 与 `conversation.created`。`markSucceeded` 在同一 tx2 由 UoW 完成；默认卷、主 conversation 或任一事件失败必须连项目一起回滚。（A.11-P1 把建仓从 tx2 内上移到钩子，见 `chapter-publish-spec §3.4`。）
5. 返回 `IdempotentOutcome<ProjectRecord>`；apps/api 据 `replayed` 分流（首次 domain→wire 映射剔除内部 `git_repo_path`，重放直接用 snapshot）。

**跨存储顺序与幂等（§1.3b / §7.3）**：tx1（begin）先原子持久化 `processing + operation_context`，再执行建仓，满足“先保存可恢复意图身份、再做副作用”。钩子建仓成功后若 tx2 失败回滚，**retryable** reclaim 必须恢复同一 `project_id/default_volume_id`，因此 `createRepo` create-or-get 只会命中同一 path；即使 Gitea 已建仓但响应在网络中丢失，下一次仍不会换 path。**final** 失败（如 `title_conflict`）由 `compensateExternalEffect` 使用同一持久化 identity best-effort `deleteRepo`。历史 started/retryable 行没有合法 context 时无法证明旧副作用对应哪个 path，必须 final 500 + 告警，交孤儿仓对账，不能用新身份“猜测恢复”。

**已有 poisoned `failed_retryable`（#94）**：不做全表 migration 猜测成功，因为失败回写可能已覆盖原成功快照，且项目可能在此后被修改或软删。用户以同 key 重试时走上述精确恢复；完全匹配则补回成功终态。主资源存在但字段、默认卷或创建事件任一不匹配时冻结 final `system.unknown` 并告警，不调用 / 删除 Gitea、不改业务行，交人工对账后按审计证据修复幂等记录；主资源不存在则仍按正常 retryable reclaim 继续同 identity 的 create-or-get + tx2。

**唯一冲突**：同租户未删除项目 `title` 唯一由 `projects_tenant_title_active_idx` 强制。`insertProject` 命中 23505 → 抛 `RepositoryConflictError("project.title_conflict")`；service 在 `fn` 内捕获并转 `DomainError("project.title_conflict", { params:{ title } })`（`idempotencyFinal=true`）→ UoW `markFailedFinal`，同 key+hash 重放原 409（语义正确：重试同请求仍冲突；不同 key 是新意图，应另出 409）。`ProjectRepository.insertProject` 不能自己调用 Gitea；建仓是 service facade 的外部依赖。

> 📌 本切片用注入的 `GitRepoProvisioner` 端口（`services/git-repo-provisioner.ts`），测试注入 fake（瞬时成功）；真实 Gitea adapter = **A.11**。

### 8.2 ChapterService.createChapter

职责（同样走 `withIdempotentUnitOfWork` → 返回 `IdempotentOutcome<ChapterRecord>`，`successStatus=201` / `resourceType="chapter"`）：

1. 校验项目属于当前 tenant：`fn` 内 `findProjectById(projectId)` 命中 null（RLS + service 双保险）→ `DomainError("project.not_found")`。
2. `volumeId` 缺省/null 时用 `findDefaultByProject` 解析 active `volume_number=1`；显式 ID 用 `findActiveById` 并断言同 project。不命中统一 `volume.not_found`，不得把 null/哨兵写入章节行。
3. `ruleId` 非空时查 active Rule，并断言同 tenant、project、chapterNumber 与上一步真实 volumeId；任一不符统一 `rule.not_found`。null/缺省表示本次不作 Rule 断言。
4. tx2 内写 `chapters`、append 含真实 `volume_id` 与精确 `rule_id`（或 null）的 EventStore `chapter.created`。章节号唯一由 `chapters_tenant_project_number_idx` 强制：`insertChapter` 命中 23505 → `RepositoryConflictError("chapter.number_conflict")`；service 转 `DomainError("chapter.number_conflict", { params:{ chapter_number } })`（final）→ UoW `markFailedFinal`。

### 8.2a RuleService

- 历史 `rule.create` 的 record 解析器曾丢弃 `writing_constraints / hook_design` 的顶层 `__proto__`。按迁移先于应用的升级顺序，已在本库 `0011_outlines` 记账前结算的成功或最终失败可以按旧表示重放原快照。其余记录保留完整 hash 比较；嵌套键、其他字段和未结算写入不使用该兼容路径。
- `createRule` 使用 `operationType="rule.create"`、201 成功语义和 Rule wire snapshot；先校验 active Project，再按与 Chapter 相同规则解析真实 Volume。`insertRule` 的 `(tenant_id, project_id, chapter_number) WHERE deleted_at IS NULL` 唯一冲突翻译为 final `rule.chapter_conflict`；Rule 与 `rules.created`、幂等成功快照同事务。
- `listRules` 先验证 active Project，再调用 cursor Repository；GET 不产事件。
- 章节按稳定 ID 查询本章安排，先查确认关系，只有两端未关联才匹配原位置。读取、确认、重放和取材均排除已删除卷。章节侧栏 PATCH 携带 `chapterId` 时先取作品目录共享锁，核实活动原章和安排身份，与确认关系的目录写锁串行。安排本身仍由 revision 比较并更新。
- `patchRule` 直接走 `withTenantTransaction`，不经过幂等 UoW。读取 active Rule 后，Project 与 active Volume
  两次独立父资源读取可并发发起；Project 不存在/已软删，或 Volume 不存在（含软删）时统一返回
  `rule.not_found`。`rules_volume_owner_fk (tenant_id, project_id, volume_id)` 已在结构上保证 Rule 与 Volume
  同项目，不再用永远不可能成立的 `owningVolume.projectId !== current.projectId` 伪装父资源存活检查。仅三个
  内容字段可改；revision 不匹配必须抛
  `new ConflictDomainError("rule.revision_conflict", currentRuleResource, { params: { rule_id, expected_revision, actual_revision } })`。
  实际字段无变化时返回当前记录且不加 revision/不 append；有变化时 UPDATE 与 `rules.updated` 同事务。
- `hookDesign.author_intents` 使用 `auto-review-spec §3` 的 strict inner schema；提供 related outline 时在同 tenant transaction
  校验 active 同项目节点。Intent ID 重复、kind/summary/payoff 越界在共享 zod 前置拒绝，跨项目 outline 按 not-found；任何 intent
  变化仍只是 Rule 行 CAS，不创建旁路“当前意图”缓存。

### 8.2b OutlineService（#178）

- `getTree` 先校验 active Project，再用 `listActiveByProject` 读取扁平 rows 并确定性组树；空树返回成功，不产事件。
- `createOutline` 使用 `operationType="outline.create"`、201 成功语义与 Outline wire snapshot。根节点先锁 Project，
  子节点先锁同 project active parent；`orderIndex` 缺省时在锁内按最后 sibling 分配新的可用值，显式碰撞统一
  `outline.order_conflict`。节点、`outline.node_created` 与幂等成功快照同事务；无外部副作用，不需要 operation_context。
- `patchOutline` 不经过幂等 UoW。读取 current 后只比较 title/body/metadata/orderIndex；expected revision 不符返回
  `outline.revision_conflict + current`，字段 no-op 不更新/不产事件，真实变化由单行 CAS 与 `outline.node_updated` 同事务。
  `parentId/nodeType` 不进入 M1 command。
- `deleteOutline` 使用 `operationType="outline.delete"`。锁 target 后先校验 expected revision，再检查 active child；有后代
  返回普通 409 `outline.has_children`，不得级联。叶子 soft delete、`outline.node_deleted` 与幂等成功快照同事务；
  same-key replay 返回原成功，换 key 访问已删除节点为 `outline.not_found`。

create/delete 与 update 共享 RLS、active owning Project 和复合 parent FK 边界，但父子关系不代替 service 可见性检查。
任何未来 move/reorder 必须走新增专用命令，不扩写 M1 PATCH 的隐含语义。

### 8.2c ChapterService L2 draft 生命周期（#175）

- `getDraft` 对任意可见的活动章开放，只读 L2 与来源，返回 `Cache-Control: no-store`。不产生事件。
- `saveDraft` 为非幂等 PATCH，按 §6.3 锁内比较，不进幂等表。空串是有稿，`chapter.draft_autosaved` 仍归 #19 后续。
- `discardDraft` 使用 `operationType="chapter.draft.discard"` 与 200 成功 snapshot。service 锁 active row后按 status →
  expected draft revision 顺序校验；无草稿且 revision 匹配返回 `{discarded:false}` no-op，真实草稿则调用
  `discardDraftIfCurrent` 并在同一事务追加一条 `chapter.draft_discarded`。事件或成功快照失败必须回滚清理。
- 客户端不提交 `draftSessionId`；事件从锁内 current 取原 session。discard 不扫内容安全、不改主 revision/status/git ref。
- 撤销采纳恢复无工作稿时，命令额外携带 `expectedRevision` 与可空的 `expectedBaseGitRef`，在同一章锁内按保存顺序复核，成功才清稿。普通丢弃不受此附加条件影响。

### 8.3 ChapterService.publish

按[章节发布规约](../services/chapter-publish-spec.md)跨存储执行。提交前短事务核对请求与持久来源，外部写入期间不持有数据库行锁。
最终事务先锁定仍可见的归属项目，再按 §6.3 原子复核并执行普通或无变化清理。新增版本、事件及幂等成功原子提交。未知结果仅同键对账。

### 8.3a AutoReviewCoordinator 与冻结审核基线

- Writer/publish/revert 真正进入 REVIEWING 的最终 tenant transaction，必须在对应版本事件后追加
  `review.auto_requested`；publish/revert 内容无变化且版本已登记时，先写 `chapter.review_resubmitted`，不新增版本事件。
  `cause_event_id` 指向同事务的版本事件或重审事实。Chapter 状态、触发事实、request 任一失败整体回滚。
- request payload 保存 `auto-review-spec §4` 的完整、经 shared schema 校验的 Rule snapshot。Writer 使用任务起点实际消费的
  snapshot；publish/revert true 使用 expected rule revision 预读的 snapshot。不得在 coordinator 执行时调用 `findRuleById`
  重解释旧 request。
- EventStoreRepository 增加 system-only `listUnsettledAutoReviewRequests(cursor,limit)`：用 `(kind,created_at,event_id)` 索引枚举
  `review.auto_requested`，排除已有 cause-linked `review.report_created | review.auto_failed`。system 查询只返回重建 tenant context
  所需最小 envelope + frozen payload，不返回章节正文。
- 提交后定向唤醒按 request ID 读取同一只读工作集，并与分页扫描复用完全相同的 request / settlement 校验。协调器使用独占、
  最多 1 连接的 system 只读接口池，启动/重建时校验 `BYPASSRLS` 且非 superuser。
  连接建立 3 秒、单语句 2 秒、单次扫描客户端截止 12 秒；超时销毁专用池并等待本次 promise 收敛，后续扫描再重建。该池不可
  用不主动关闭已运行的 API，不伪造 request settlement；其余数据库请求仍可能失败，既有共享池启动硬断言也不放宽。固定安全原因
  须可观测。关闭 stop-admit 同时限时回收该池，禁止泄漏在途 promise。
  连接预算和 liveness 限制见 `../../cross-cutting/deployment-and-operations.md §2 / §9`。
- Coordinator 以 `chapter.review:<request.event_id>` 调 Reviewer。多实例不另建 PG queue lock；现有 idempotency begin 是唯一
  provider claim，in-progress/replay 是正常竞争结果。进程内 cursor/timer 不是权威，启动与周期扫描必须可从 PG 恢复。
- ReviewOperationContext 提升版本并冻结 `auto_review_request_id/task_id/report_id/chapter_id`；同 key reclaim 复用。Reviewer
  task start/report success/final auto failure均以 request 为 cause，partial/mismatched evidence fail closed。
- ReviewReportRepository insert/read 映射新增 reviewed rule ID/revision/intent IDs；列表与 latest 不能丢字段。用户决策继续校验
  latest report + reviewed git；Rule basis 字段服务审核可追溯与后续 L3 强制重审，不授权报告自动决定章节终态。
- publish/revert false 在 Gitea 前读取 latest report 与 current bound Rule；revision 不同或无可证明同基线报告时抛
  `review.intent_requires_review`。true 则要求 expected rule ID/revision 并冻结 snapshot；不能只靠前端 toggle。
- retryable 失败不 settlement request；failed-final 的 idempotency CAS 与 `review.auto_failed` 同事务。ChapterResource 的
  auto-review summary 是 events + idempotency 的只读投影，GET 不启动 provider。
- 既有 REVIEWING 行若没有 request snapshot，migration 必须 fail loud 并要求显式修复/清理测试 fixture；禁止拿 current Rule
  猜旧审核基线后批量伪造 request。

### 8.4 AuthService.ensureDefaultTenant

> ✅ A.07甲 已实现（2026-06-13，方案甲后端自管 session）。`AuthService`（`services/auth-service.ts`）含 `ensureDefaultTenant` + session 生命周期（`startSession` / `resolveSession` / `endSession`）；全部走 `withSystemTransaction`（sessions/users/tenants 系统池表，登录期无 tenantId）。auth-boundary（apps/api）消费见 `m1-api-contract §1.3a`。
>
> 📌 #12（2026-07-14）热路径去重：`ensureDefaultTenant` 的调用点从「`resolveSession` 每请求」移到「`startSession` 登录一次」。`resolveSession` 改用 `AuthRepository.findSessionUserWithOwnerTenant`（`sessions ⨝ users ⟕ tenant_members(owner) ⟕ tenants` 单 join）一次取回 `{user, tenant}`，稳态每个 `/api/v1/*` 请求从 **2 个系统池事务降到 1 个**；仅当 join 命中有效 session 但用户无 owner tenant（老 session / bootstrap 漏跑）时才自愈退回 `ensureDefaultTenant`。故 §8.4 职责本身不变，仅调用时机与热路径读法变化。

职责：

1. 查 owner membership（`findOwnerTenantByUser`）。
2. 不存在则创建 `tenants` + `tenant_members(role=owner)`。
3. **返回 owner `TenantRecord`**（含 name/plan，供 `/auth/me` 用；`TenantContext = { tenantId: rec.id, userId }` 由 auth-boundary 派生）。

并发首次登录的幂等：靠唯一索引 `tenant_members(user_id) WHERE role='owner'`（migration 0001）兜底——并发第二个插入命中唯一冲突 → 重查返回已建 tenant（即「等价机制」，无需 advisory lock）。该方法不走 HTTP `Idempotency-Key`，但必须数据库幂等。

### 8.5 读方法与非幂等写（PATCH / DELETE）

- **读**（`listProjects` / `getProject` / `getChapter` / `getChapterWithContent` / `listChapters`）：PG 部分直接 `withTenantTransaction`（无幂等、无 append）。`get*` 命中 null → `DomainError("*.not_found")`；`listChapters` 先 `findProjectById` 校验 project 属租户，跨租户表现为 404。项目/章节列表的 `status`、章节列表的 `volumeId` 进入 Repository SQL `WHERE`，过滤条件下仍沿用同一 keyset。`getChapterWithContent` 在短事务内取权威 `git_ref` / repo / path 后释放连接，再到 Gitea 读正文；`git_ref=null` 或正文不存在映射 `gitea.version_not_found`。
- **PATCH / DELETE**（`patchProject` / `deleteProject`）：§7.2 未要求 `Idempotency-Key`，故**不走 `withIdempotentUnitOfWork`**，直接 `withTenantTransaction` 内更新 + append（`project.metadata_updated` / `project.deleted`），返回 domain record（非 `IdempotentOutcome`）。`updateProjectMetadata` / `softDeleteProject` 命中 null → `DomainError("project.not_found")`；patch 改名命中 title 唯一冲突同 §8.1 映射 `project.title_conflict`。
- **Outline / Draft 补充**：`getTree/getDraft` 属普通只读；`patchOutline` 走行级 revision，`saveDraft` 走 §6.3 版本及来源检查，均不进入持久幂等表。
  `createOutline/deleteOutline/discardDraft` 是带用户意图身份的显式命令，必须走 §7.2 UoW。不能因为 HTTP method 都是
  POST/PATCH 就一刀切，也不能给高频 autosave 每 5 秒制造幂等账本行。
- **空 patch no-op（#15）**：`patchProject` 收到**无任何可写字段**的 command（全 undefined）时**短路**——不 `updateProjectMetadata`（不 bump `updated_at`）、不 append 空 payload 的 `project.metadata_updated` 事件，直接 `findProjectById` 回当前资源（仍强制 not_found：不存在 / 软删）。空 PATCH 语义上是 no-op（非错误 → 200 + 当前资源），与 apps/api 路由层的空 body 短路一致。守卫落在 **service**（传输无关的不变量强制层，`hasWritablePatchField`）而非仅路由：非 HTTP 调用方 / 未来别的路由传空 command 也不能污染事件流 + 击穿 `updated_at` 缓存。路由层短路是保留的传输层快路径（defense-in-depth，两层不同职责）。

---

## 9. Raw SQL 白名单

允许 raw SQL 的位置：

| 场景                                     | 允许位置                                                                                   | 原因                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SET LOCAL app.tenant_id/app.user_id`    | `db/transaction.ts`                                                                        | Drizzle 无法表达 session variable。                                                                                                                                                                                                                                                      |
| AGE Cypher                               | `KnowledgeGraphService.cypher()` 私有方法（详见 `data-model.md §2`）                       | 图查询能力不属于普通 CRUD。**强约束**：Cypher 字符串必须含 `WHERE <var>.tenant_id = $tenant_id` filter（启动期 `assertTenantFilter` 静态校验 + lint 检查）；节点 / 边 properties 必须冗余 `tenant_id` / `project_id`；底层 `ageDriver` 仅在 `infra/graph/` 内部可见，业务层不得 import。 |
| `pg_advisory_xact_lock`                  | `eventStoreRepository.append` 内部分配 `stream_revision`（详见 `eventstore-spec.md §9.1`） | 并发 append 同 stream 串行化。                                                                                                                                                                                                                                                           |
| append-only trigger / RLS DDL            | migration                                                                                  | 数据库特性。                                                                                                                                                                                                                                                                             |
| advisory lock / `FOR UPDATE SKIP LOCKED` | repository 白名单方法                                                                      | 并发控制需要 PG 原语。                                                                                                                                                                                                                                                                   |

禁止：

- handler 内 raw SQL。
- Agent 内 raw SQL。
- 普通 service 拼 SQL 字符串。
- 使用 `BYPASSRLS` role 处理普通请求。
- 任何代码绕过 `KnowledgeGraphService.cypher()` 直接调 `ageDriver.execute(...)`——AGE 内部表不在 RLS 范围（详见 `data-model.md §7.3` AGE 内部表行），单点泄漏的唯一可能路径。

---

## 10. 错误映射

Repository 不直接返回 HTTP status。service facade 负责映射：

| 场景               | AppError                                           |
| ------------------ | -------------------------------------------------- |
| zod parse 失败     | `request.validation_failed` / 400                  |
| 缺 idempotency key | `request.idempotency_required` / 400               |
| key 格式非法       | `request.invalid_idempotency_key` / 400            |
| 同 key 不同 hash   | `request.idempotency_conflict` / 409               |
| 同 key 正在执行    | `request.idempotency_in_progress` / 409            |
| 跨租户资源不存在   | `*.not_found` / 404                                |
| 唯一约束冲突       | 对应 `*.title_conflict` / `*.order_conflict` / 409 |
| revision 不一致    | 对应 `*.revision_conflict` / 409 + current         |
| Gitea 不可用       | `gitea.unavailable` / 503                          |
| 未识别数据库异常   | `system.unknown` / 500，详细原因只进日志           |

错误 response 只含 `error_code`、`params`、`request_id`、`trace_id`。中文说明只在前端 zh-CN 常量中。

- **唯一约束冲突（INSERT 路径）的翻译收敛（#14/#67）**：`insertProject` / `insertChapter` 的 23505 仍由 `translateRepositoryConflict` 翻成普通终态 `DomainError`。`insertVersion` 的 git_ref 23505 发生在事务已暂存章节更新之后，回滚前无法取得可信的 committed `current`，也不代表真实 revision/ref mismatch；因此 fail closed 为 final `system.unknown` 500 并保留 cause，不伪造 409。
- **为何翻译留在 service 边界、而非收敛到 UoW `classifyFailure`**：首次（非 replay）冲突请求的 HTTP 响应由 `withIdempotentUnitOfWork` 外层 catch **原样 re-throw** 后交 apps/api 全局 `onError` 映射，而 `onError` 只认 `DomainError` / `AppError`——放任 `RepositoryConflictError` 冒泡会被当未预期错误吞成 **500** 而非 409。故 core 必须在此翻成 `DomainError`，让「首次经 onError」与「replay 经 classifyFailure」两路**同码同 params**。`classifyFailure` 内对 `RepositoryConflictError` 的分支是**防御网**（漏翻译时兜成 `failed_final`，避免 #8 式 retryable 重试风暴），非主翻译路径。

---

## 11. 集成测试矩阵

M1.A.05 / M1.A.06 完成前至少覆盖：

| 测试                                     | 目标                                                      |
| ---------------------------------------- | --------------------------------------------------------- |
| `withTenantTransaction` 设置 RLS         | 事务内能读当前 tenant，事务外不泄漏 session variable。    |
| 跨租户 GET 返回 null / 404               | 租户 A 不能通过裸 ID 读租户 B 项目 / 章节。               |
| 跨租户 INSERT 被 RLS 拒绝                | 即使 Repository bug 传错 tenant_id，PG 也拒绝。           |
| `llm_usage_events` append-only           | UPDATE / DELETE 抛数据库错误。                            |
| `idempotency_keys` 同 key 同 hash replay | 第二次请求不重复写业务行，返回原 response。               |
| `idempotency_keys` 同 key 不同 hash      | 返回 `request.idempotency_conflict`，不执行业务。         |
| `processing` 并发检测                    | 并发 retry 返回 `request.idempotency_in_progress`。       |
| `failed_retryable` 可重试                | 同 key + 同 hash 可以再次进入 processing。                |
| 创建项目跨存储失败恢复                   | Gitea 成功 PG 失败或建仓响应丢失后，同 key reclaim 复用同一 project/default-volume/path，只存在一个 repo；旧行缺 context fail closed。 |
| 项目默认卷原子创建 / 旧数据回填          | 每项目恰有 active volume 1；项目与默认卷同成败；Chapter volume_id 非空且有 FK。 |
| 项目主 conversation 原子创建 / 回填      | 每项目恰有一条主 conversation；新项目与主会话同成败，既有项目 migration 补齐，发现多会话脏数据时 fail loud。 |
| Director 消息 exactly-once / fencing     | 同 key reclaim 复用 user/director/task 身份；重复 client ID 冲突不覆盖；迟到 holder、后到 turn 或阶段先推进时最终 CAS 不追加回复。 |
| Rule 创建 / 列表 / revision PATCH        | 真 PG 覆盖 create replay、chapter 冲突、keyset、无变化不增 revision、PATCH 409 current。 |
| Outline 生命周期 / 演进边界              | 空树、create replay、根/子同级排序、复合 parent FK、PATCH no-op/409、并发 child-create vs leaf-delete、has_children 与 soft-delete 事件原子性。 |
| Chapter 的 Volume / Rule 断言            | 默认卷解析成功；显式跨 tenant/project/deleted 卷与错 chapter/volume Rule 均按稳定 404 拒绝。 |
| L2 草稿读取 / 丢弃 / publish 清理         | 完整 draft read、no-store、discard replay/no-op/stale/status race、事件失败回滚，以及 discard/publish 后内容、会话、时间与来源全空，草稿版本推进，审核与回退完整保留。 |
| handler 不直接访问 DB                    | lint 或结构测试约束 apps/api routes 不 import db client。 |

测试 fixture 可以使用 `withSystemTransaction` 创建用户 / tenant，但业务行为测试必须走 `withTenantTransaction` 或 HTTP API。

---

## 12. 关联文档

- `data-model.md` — PostgreSQL 表、RLS、索引、idempotency_keys 真相源
- `eventstore-spec.md` — EventStore append / 跨存储一致性
- `../api/m1-api-contract.md` — HTTP 契约、错误码、状态枚举、Idempotency-Key
- `../../cross-cutting/i18n-and-error-codes.md` — 错误码分层与前端文案边界
- `../../implementation-plan.md §4.1` — M1.A.05 / M1.A.06 实施任务
