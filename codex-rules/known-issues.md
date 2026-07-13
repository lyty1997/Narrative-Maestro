# 已知问题

> 本文件记录项目开发中踩过的坑、根因与规避方式。每次修复 bug 或工具链问题后追加条目。

---

## 2026-05-08 | Windows PowerShell 读取中文 Markdown 出现乱码

**现象**：直接 `Get-Content AGENTS.md` 时中文显示为乱码。

**原因**：PowerShell 默认编码与文件 UTF-8 编码不一致。

**处理**：读取中文 Markdown 时使用 `Get-Content -Encoding UTF8 <path>`。

---

## 2026-05-08 | `rg.exe` 在当前环境拒绝访问

**现象**：执行 `rg --files` 返回“拒绝访问”。

**原因**：当前运行环境对 `rg.exe` 执行有权限限制。

**处理**：使用 PowerShell `Get-ChildItem -Recurse -File` 和 `Select-String` 作为 fallback。

---

## 2026-05-11 | PowerShell 字符串中的 Markdown 围栏反引号会破坏脚本解析

**现象**：PlantUML 脚本中用双引号字符串直接写 Markdown 的三个反引号围栏后，PowerShell 报 `Unexpected token` 或字符串未闭合。

**原因**：PowerShell 的反引号是转义符，Markdown 代码围栏的三个反引号会改变后续字符解析。

**处理**：脚本里的 Markdown 围栏 regex 使用单引号字符串；面向用户的提示文本避免直接在双引号里写三个反引号。

---

## 2026-05-11 | Codex Windows 环境后台启动 Node 预览服务不稳定

**现象**：`Start-Process` 启动 Node 服务时报 `Path/PATH` 环境变量重复；`Start-Job` 访问 ScheduledJobs 目录被拒绝；直接后台启动的 Node 进程可能很快退出。前台运行同一脚本时，Markdown 预览服务可正常监听并响应 HTTP 请求。

**原因**：当前 Codex Windows 沙箱的 PowerShell 后台进程管理受环境变量和权限限制影响，不是预览服务脚本本身的 HTTP 逻辑错误。

**处理**：需要稳定预览时，优先在一个可保持运行的终端中前台执行 `node <skill-dir>/scripts/serve-markdown-preview.mjs <markdown-path> --port 4173`；Codex 侧可用并行请求验证服务响应。若必须后台运行，优先用用户本机终端手动启动。

---

## 2026-05-14 | 本机代理会干扰 localhost HTTP / WebSocket 验证

**现象**：`curl http://127.0.0.1:<port>` 被转到 Privoxy 并返回 502；Playwright 打开 Next dev 页面时，页面可渲染，但 HMR WebSocket 反复报 `ERR_INVALID_HTTP_RESPONSE` 或 Next 提示 dev resource cross-origin blocked。

**原因**：当前环境存在本机代理配置，普通 HTTP 请求需要显式绕过代理；Next dev 还会默认拦截未配置的 dev origin。

**处理**：命令行验证 localhost 时使用 `curl --noproxy '*' ...`。Next dev 在 `next.config.ts` 配置 `allowedDevOrigins: ["127.0.0.1"]` 后，Playwright console 显示 `[HMR] connected`。

---

## 2026-05-19 | Linux Codex 沙箱启动时 bwrap loopback 配置失败

**现象**：在 Linux Codex 环境中执行普通只读命令时，命令尚未进入项目逻辑就失败：`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`。

**原因**：当前容器 / 命名空间环境不允许 bubblewrap 配置 loopback 地址，属于沙箱网络命名空间初始化失败，不是项目脚本、Node、pnpm 或 rg 本身的问题。

**处理**：按审批机制改用 `sandbox_permissions=require_escalated` 重新执行同一类只读或验证命令；如果只是验证 localhost 服务，仍需结合 `curl --noproxy '*'` 规避本机代理影响。

---

## 2026-06-05 | PostgreSQL 16 把 `system_user` 当保留关键字，作角色名建角色报语法错误

**现象**：migration 里 `CREATE ROLE system_user NOLOGIN;` 报 `syntax error at or near "system_user"`；down.sql 的 `... REVOKE ALL ON TABLES FROM system_user` 同样报错。同结构的 `app_user` 一切正常。

**原因**：SQL:2023 / PostgreSQL 16 新增了 `SYSTEM_USER` 关键字（返回认证身份），且为**保留字**——`SELECT catcode FROM pg_get_keywords() WHERE word='system_user'` 返回 `R`（`app_user` 返回空，非关键字）。词法器把裸标识符 `system_user` 解析成关键字而非角色名。注意：字符串字面量 `'system_user'`（如 `WHERE rolname='system_user'`）不受影响，只有**裸标识符位置**（CREATE / ALTER / GRANT / REVOKE / DROP ROLE）会炸。

**处理**：双角色改名 `system_user` → `system_role`（`app_user` 不撞关键字，保留）。原则：**不和保留字硬刚，直接换非保留名**——比双引号 `"system_user"` 更稳（后者让名字大小写敏感，且每处 SQL 都得记得加引号，漏一处即炸）。

**预防**：给 DB 对象（角色 / 表 / 列 / 类型）起名前，对照目标 PG 版本的保留字表，或直接 `pg_get_keywords()` 自查候选标识符；`user` / `session_user` / `current_user` / `system_user` 这类「看着像普通名词」的反而最危险。

---

## 2026-06-08 | EventStore.list 用随机 event_id 当定序键，同事务多条同 stream 事件回放乱序（code review P0）

**现象**：`PgEventStoreRepository.list` 排序为 `ORDER BY created_at DESC, event_id DESC`。同一 `withTenantTransaction` 内连续 `append` 的多条同 stream 事件（如一次 publish 写 `chapter.published` + `chapter.status_changed`）回放顺序随机，事件溯源状态重建可能错乱。

**原因**：① PG `now()`（`created_at` 默认值）取**事务开始时刻**，故同事务多条事件 `created_at` 完全相同，主排序键失效；② 退化到 tiebreaker `event_id`（UUIDv7）时，其低 74 位是 `getRandomValues` 随机，同毫秒内无法定序。表里由 advisory lock 单调分配的 `stream_revision` 才是正确定序键，却没用在 `ORDER BY` 上。

**处理**：排序改为 `ORDER BY created_at DESC, stream_revision DESC, event_id DESC`，把 `stream_revision` 作为确定性次级键（单 stream 内 `created_at` 降序 ≡ `stream_revision` 降序；跨 stream 时仅作消除随机性的稳定键）。不改 `desc + limit`「最近 N 条」语义。契约真相源 `repository-and-transaction-contract.md §6.5` 补 list 排序约束。回归测试：同事务 append 3 条，断言 `created_at` 全等 + list 返回 `[3,2,1]`。

**预防**：事件溯源 / 审计表的「顺序」必须绑定单调分配的业务序号（`stream_revision` / sequence），绝不能拿时间戳或随机 UUID 低位冒充因果序；`now()` 在事务内恒定这一 PG 语义尤其容易踩。

---

## 2026-06-08 | publishGitRef 不推进 draft_revision，发布后在途 saveDraft 把旧草稿"诈尸"写回（code review P0）

**现象**：`publishGitRef` 成功后清空 `draft_content_temp` 但不动 `draft_revision`。发布前抢读到旧 `draft_revision` 的在途自动保存（autosave）随后落地，乐观锁仍匹配，把发布前旧草稿写回 `draft_content_temp`——用户刚发布成功又冒出一个装着旧内容的「未发布草稿」（lost update）。

**原因**：草稿乐观锁 `draft_revision` 是个 CAS 版本号；发布清空了被锁保护的数据，却没让版本号 +1，等价于「改了共享内存但忘了 bump 版本号」，持旧版本号的 CAS 仍能成功覆盖。

**处理**：`publishGitRef` 的同条 UPDATE 里加 `draft_revision = draft_revision + 1`（drizzle `sql\`${chapters.draftRevision} + 1\``），使所有持发布前 `draft_revision` 的在途 saveDraft 命中 `DraftRevisionConflictError`。自增无需 caller 传值，不改接口契约。契约真相源 §6.3 补该硬约束。回归测试：saveDraft → publish → 再用旧 `expectedDraftRevision` saveDraft 断言抛 `DraftRevisionConflictError` + 复核草稿未被写回。

**预防**：乐观锁保护的数据被「清空 / 转移」时，锁版本号必须在同一原子写里一并推进，使所有在途旧版本号请求失效；凡是「清空 `draft_content_temp`」的路径都要连带 bump `draft_revision`。

---

## 2026-06-13 | 同一事务内 INSERT 抛 23505 会中止整个事务，唯一冲突恢复要用 ON CONFLICT DO NOTHING（code review 加固）

**现象**：`PgAuthRepository.upsertUserByEmail` 在同一个 `withSystemTransaction` 内「先 `findUserByEmail` 后 `insert`」。并发同 email 首次登录时两请求都查到 null 都插入，后者命中 `users.email` 唯一约束（SQLSTATE 23505）抛错——原实现未捕获，冒泡成 `system.unknown` 500；而**即便想在同一事务里 `catch` 后重查恢复，重查也会直接报 `current transaction is aborted, commands ignored until end of transaction block`**。

**原因**：PostgreSQL 语义——事务内任一语句报错后，事务即进入 aborted 状态，后续所有命令被拒绝直到 `ROLLBACK` / `COMMIT`（除非用 SAVEPOINT 包住出错语句）。所以「同事务 `try { insert } catch { 重查 }`」这个在单连接 / 无事务下成立的模式，在**事务内不成立**：catch 里的重查必然失败。对比 `AuthService.ensureDefaultTenant` 能 `catch + 重查`，是因为它的 insert 与重查分属**两个独立 `withSystemTransaction`**（前者回滚后，后者是全新事务）。

**处理**：改用 `INSERT ... ON CONFLICT DO NOTHING`（drizzle `.onConflictDoNothing()`）：冲突时**不抛错**，事务不中止 → `.returning()` 返回空 → 在**同一事务内**安全重查取回并发已建的行；附带不覆盖既存 `name`，也不依赖 PG 自动生成的约束名（`users_email_key`）。

**预防**：在「同一事务内」从唯一冲突恢复，优先 `ON CONFLICT DO NOTHING / DO UPDATE`，不要 `try/catch + 重查`（事务已 aborted）。若确需 catch 后继续用同一事务，必须先 `SAVEPOINT` 包住可能出错的语句、出错后 `ROLLBACK TO SAVEPOINT`。判断依据：恢复逻辑与出错语句是否共用同一个 `withTenantTransaction` / `withSystemTransaction`——共用就用 ON CONFLICT，分属两个独立事务才可 catch+重查（见 `ensureDefaultTenant`）。

---

## 2026-06-14 | Hono：app.route() 挂载的子 app handler 抛错，父 app.use 中间件的 try{await next()} catch 收不到

**现象**：A.08 起初把「业务 `DomainError` → `AppError` 翻译」做成一个 `domain-error-boundary` 中间件，`app.use("/api/v1/*", ...)` 内 `try { await next() } catch`。但经 `app.route("/api/v1/projects", subApp)` 挂载的路由 handler 抛出的 `DomainError`，这个父中间件的 catch **收不到**——错误未被翻译，直达全局 `app.onError` 被当未预期错误吞成 `system.unknown` 500（测试里 `project.title_conflict` 期望 409 却得 500）。

**原因**：Hono 里 `app.route()` 挂载的是一个子 Hono 实例（sub-app）；子 app handler 内抛出的异常由根 dispatch 的错误处理**直接路由到根 `app.onError`**，不会回传父 app 那条 `app.use` 中间件链的 `await next()`（即不 reject 父中间件的 next promise）。所以「用父中间件 try/catch 包住下游业务路由错误」这个在同一 app 实例内成立的模式，对 `app.route()` 子 app 不成立。对比：同 app 实例上直接 `app.get/post` 注册的 handler 抛错，父中间件能 catch（A.07 的 auth/csrf 中间件就是这么拦 AppError 的，故那条路 OK）。

**处理**：把边界翻译从中间件移到全局 `onError`：`const normalized = isDomainError(err) ? translateDomainError(err) : err; if (normalized instanceof AppError) {...}`。`onError` 是「一定能收到」所有路由（含子 app）抛错的真边界。删掉失效的 `domain-error-boundary` 中间件。回归：`api-projects.test.ts` 里 service 抛 `DomainError(project.title_conflict)` 断言 409、`project.not_found` 断言 404 均过。

**预防**：在 Hono 里要统一处理「所有路由（尤其 `app.route()` 子 app）」抛出的错误，落点选 `app.onError`，别指望父 `app.use` 中间件的 `try{await next()}`——后者只可靠覆盖同 app 实例上直接注册的 handler。需要在响应前对错误做归一化 / 翻译，就在 onError 里做。

---

## 2026-06-18 | Gitea contents API：超过 blob 上限（默认 10 MiB）的大文件 content 回 null，不能静默当空正文（code review #1 修复）

**现象**：`GiteaClient.getFile` 原实现 `content: decodeBase64(parsed.content ?? "")`，把 Gitea 返回的 `content: null` 无条件归一成空串。schema 当初放宽 `content: z.string().nullable()` 的注释只提到「0 字节空文件」，但实际上 **Gitea 对超过 contents API blob 上限的文件也会省略正文**——`content`/`encoding` 回 `null`、但 `size` 仍是真实字节数。代码无法区分「真·空文件」与「超限被省略正文」，后者会被静默读成空内容：`getVersion`/`diff` 把超限大章节读成空（静默数据丢失），`commitFile` 用 `sha256("")` 误判 content_hash（漏提交真实改动 / 错误复用 commit）。

**原因**：对运行实例 Gitea **1.24.6** 实测 `GET /repos/{o}/{r}/contents/{path}`：≤8 MiB 文件正常返 base64 `content`、`encoding:"base64"`；**>10 MiB（默认 `DEFAULT_MAX_BLOB_SIZE`）文件 `content:null`、`encoding:null`，但 `size`=真实字节数**。即 `content` 为 null 有两种成因（空文件 size=0 / 超限 size>0），唯一可靠的区分字段是 `size`。

**处理**：① schema 增 `size: z.number().int().nonnegative().optional()`（Gitea 对文件恒返回；设 optional 而非 required，避免某响应缺 size 就把所有文件读取打成解析失败 503，缺省时退回旧行为）。② `getFile` 解码后判 `content.length === 0 && (parsed.size ?? 0) > 0` → 抛受控错误（`callGitea` / publish 钩子映射成 `gitea.unavailable` 503，显式失败而非拿到错误空正文）。真·空文件（size===0 或缺省）与空串自洽，不触发。回归：`gitea-client.test.ts` 加 2 用例（size:0 空文件仍归一空串 / content:null+size>0 抛「未返回文件正文」）；`pnpm verify` 149 + `pnpm test:db` 95 全绿。

**预防**：解析外部 API 的「可空内容字段」时，先问「null 有几种成因、能否区分」——若同一个 null 既代表「合法空值」又代表「内容被服务端省略 / 截断」，必须找一个旁证字段（这里是 `size`）区分，不能用 `?? ""` 一律兜底成空，否则把「读取失败」伪装成「合法空数据」。判据：`空值 && 旁证表明非空` → 升级为受控错误，不静默。

---

## 2026-06-18 | chapter_number 必须永不复用：文件路径 + rules 关联都键在号上，部分唯一索引留软删复用隐患（code review #2）

**现象**：章节正文 git 路径按 `chapters/v01/ch{num:03d}.md` 拼（D8），且 `rules` 经 `rules.chapter_number` 关联章节——两处都把 `chapter_number` 当**稳定身份键**。但唯一索引原为**部分索引** `unique(tenant_id, project_id, chapter_number) WHERE deleted_at IS NULL`（仅约束活跃行）。一旦「软删一个章节 + 新章节复用同号」，新章节会：① 在 git 路径上撞旧章节历史正文（commitFile 的 content_hash 误判命中/漏提交、changeSize 错算、已删正文经 diffVersions 复现）；② 让指向该号的 rules 从旧章节静默错指到新章节。M1 软删尚未接通故**当前不可达**，是潜伏设计隐患。

**原因**：`chapter_number` 是用户建章时给定、且无 PATCH 改号（仅软删+重建可换号）。部分唯一索引（仅活跃行）是 soft-delete 的常见默认，但它隐含「号可在软删后复用」——与「把号当文件路径/外键身份键」的用法冲突。根因是**身份键可被复用**。

**处理**（用户选「号永不复用」而非「路径改 chapter_id」，保住 data-model §3 人类可读导出布局 `ch001.md`）：把该唯一索引改成**全量**（去掉 `WHERE deleted_at IS NULL`，含软删行）`chapters_tenant_project_number_idx`——号一旦用过永不释放。同步改真相源：`chapter-publish-spec` D8 / `data-model` §3+§13 / 仓层 `insertChapter` 冲突映射索引名 / `buildChapterFilePath` 注释。回归：`chapter-service.test` 加「软删后同号再建 → number_conflict」用例（用 `client.system` 直接置 deleted_at 模拟未来软删）；改 migration 后须 `db:rollback && db:migrate && db:roles` 重建库再 `test:db`（96 全绿）+ `verify` 149 全绿。代价：软删（未接通）后该号不可回收，留待软删功能配套硬删 / renumber。

**预防**：把某列当「文件路径段 / 外键关联键 / 对外稳定标识」用时，先确认它**不可复用**。soft-delete 项目尤其要警惕：部分唯一索引（`WHERE deleted_at IS NULL`）默认允许软删后复用值——若该值被当身份键，要么改全量唯一索引（值永不复用），要么身份键改用不可变主键（如 UUID 行 id）。判据：「这个值被删后能否被另一个实体重新占用？若能且它被别处当身份引用 → 串台」。

---

## 2026-06-22 | publish/revert 崩溃自愈补登事件的 change_size 谎报 0，应记 null（code review #3）

**现象**：publish/revert 钩子内 `change_size = 正文长度 − getFile(HEAD).正文长度`，传入 tx2 写进 `chapter.published`/`chapter.reverted` 事件。崩溃自愈路径（上次 commit 成功但 tx2 回滚 → 同 key 重试 `reused=true`、PG 无版本行 → fall-through 补登版本行+事件）下，HEAD 此刻**已经是上次崩溃 commit 落下的新正文**，于是 `新正文长度 − 新正文长度 = 0`——事件把一次真实有内容变更的发布**谎报成「无变化」**。统计/审计若按 `change_size` 累加估算写作量，会静默漏计所有自愈发布。

**原因**：`reused=true` 的语义是「content_hash 命中、文件已含此正文」，故 getFile(HEAD) 读回的就是新正文本身 → `changeSize` **退化为 0**（正常路径；并发窗口下则是相对瞬时中间态的无意义差值），都不是真实测量。而真实 delta（相对崩溃前已发布版本）在那次 commit 落地推进 HEAD 后已无法仅凭读 HEAD 复原（要回溯本文件 parent commit，一仓多文件下 D12 还不平凡）。P3 那轮对抗复核曾把此项判为误报（「符合『相对 HEAD』定义」），本次 xhigh review 重新定性：定义本身在自愈下产出误导值。

**处理**：钩子产出改 `changeSize: commit.reused ? null : changeSize`（effect 类型 `number | null`）。`reused` 是唯一会让 changeSize 失真的情形，且唯一会落事件的 reused 路径正是自愈 fall-through（无变化短路 return 不发事件），故 null 精确命中自愈。null = 「已知未知」，强制下游显式处理而非把 0 当真。同步真相源：`eventstore-spec` zod registry（published+reverted `change_size: z.number().nullable()`）/ `chapter-publish-spec §4.1 计算说明 + §6.2 reverted payload 表`。**未采用**「读 baseGitRef 正文重算真实 delta」——为崩溃恢复期的可观测性字段多发一次 Gitea 往返属过度工程，null 已诚实表达「此次未测量」。全仓无任何代码消费 `change_size`（仅 producer+测试+文档）→ 加宽到 null 安全。回归：publish/revert 两条自愈用例各加 `change_size: null` 全 payload 断言；`pnpm verify` + `pnpm test:db` 全绿。

**预防**：当一个派生量在「复用/幂等命中」分支下会退化成机械常量（这里 reused⟹0）时，别让它冒充正常测量值落库。问「这个 0 是真测出来的，还是因为参照物已被自身改写而恒为 0？」——后者应记 `null`（未知）而非 0（无变化），让消费者无法把恢复态误当真实态。数据建模通则：null=未知 ≠ 0=测得为零。

## 2026-06-22 | publish/revert 钩子对同一文件 HEAD 双读，应让 commitFile 把内部读到的长度带出复用（code review #9/#10）

**现象**：publish/revert 外部副作用钩子里，为算 `change_size` 先 `getFile(repoPath, filePath, "main")` 读一次 HEAD 取正文长度；紧接着 `commitFile(...)` 内部为判 content_hash 幂等**又** `getFile(...,"main")` 读同一文件一次。同一文件、同一 ref、连续两次 Gitea contents API 往返——每次 publish / revert 都白白多打一次 HTTP（revert 另有一次按 `targetSha` 的读，那是取目标版本正文、不同 ref，不算冗余）。

**原因**：`change_size` 与 content_hash 判据都需要「commit 前本文件正文」，但两段代码各读各的，没人把读到的结果传给对方。除了多一次网络往返，还有隐性不一致：`change_size` 基于钩子读的快照、`reused` 基于 commitFile 读的快照，并发改写下两次读可能落在不同 HEAD。

**处理**：`CommitFileResult` 新增 `previousContentLength: number | null`——commitFile 把它内部那次 `getFile` 读到的当前正文长度（首发=`null`）顺带返回。钩子删掉自己的 `getFile(HEAD)`，改在 commitFile 之后 `change_size = 正文长度 − (commit.previousContentLength ?? 0)`。一次读两用：既是 content_hash 幂等判据、又算 delta；publish/revert 各省一次 Gitea 往返，且 `change_size` 与 `reused` 自此同源（消除跨快照不一致）。`reused?null`（#3）与 `previousContentLength=null→减0`（首发）逻辑不变，故对所有 reachable 路径**逐值等价**（首发=正文长度 / 更新=新长−旧长 / reused→null）。错误 parity 保持：超限/网络失败的抛点从钩子 getFile 移到 commitFile 内部 getFile，仍在同一 try/catch 映射 `gitea.unavailable`。同步真相源 `chapter-publish-spec §4.1`（step 2/3/4 重排：content_hash → commitFile 返回 previousContentLength → change_size）+ 端口 `git-content-store.ts` CommitFileResult 注释。`pnpm verify` 149 + `pnpm test:db` 96（含 5 真 Gitea e2e）全绿。

**预防**：两个相邻步骤都需要「同一外部资源的同一快照」时（这里都要 commit 前的 HEAD 正文），让**先读的那一方把结果带出**给后用方复用，而非各读各的——既省往返、又保证两个派生量基于同一快照（避免「A 用 T0 读、B 用 T1 读」在并发下错配）。端口返回值里多带一个「读时顺手就有」的副产物（previousContentLength），比让调用方为同一份数据再发一次请求更省、更一致。判断标准：若两次读的是同一 (resource, ref)，第二次大概率可消除。

## 2026-06-23 | publish/revert 散落的 not_found 守卫与 UoW 选项字面量重复，抽单源但不强并分叉的业务体（code review #12/#13）

**现象**：chapter-service 里 `findChapterById/findProjectById → if (x?.deletedAt !== null) throw not_found` 这段守卫被复制 13 处（章节 8 / 项目 5）；publish 与 revert 又各自手写一份逐字段相同的 7 字段 UoW 选项字面量（operationType/idempotencyKey/requestHash/successStatus/resourceType/resourceId/toSnapshot）。复制的守卫**漏写一处**会把软删 / 越权数据漏出去（安全漏洞，非风格问题）；复制的选项**漏改一处**（如只在 publish 改 successStatus）会让两条写链的幂等快照口径悄悄漂移。

**原因**：publish 与 revert 是「外壳相同、内核故意不同」的一对——UoW 编排骨架 + 可见性守卫完全一致，但 externalEffect / tx2 业务体（草稿处理、冲突面、事件 kind/payload、source）按操作语义**刻意分流**，且这些差异正是历轮 review 反复加固的不变量（publish 清草稿 / revert 绝不碰草稿；publish 三锁冲突面 / revert 仅 revision_conflict）。

**处理**：#13 抽 `requireVisibleChapter`（8 站点）+ `requireOwningProject`（5 站点）两个模块级守卫，统一 not_found 语义与非空收窄；**故意保留** createChapter/listChapters 内联——它们抛的是 `project.not_found`（项目作主语，参数 `project_id`），统一进去会同时改错误码和参数键。#12 抽 `buildVersionUowOptions<E>` 收口 7 字段选项骨架（successStatus 写死 201 = §4.3 单一固定值），`E=PublishEffect/RevertEffect` 显式实例化。**没有**把两条 externalEffect/tx2 合并成参数化模板——那会把刻意的分流藏进回调、得不偿失。纯结构重构无契约/错误码/数据模型变更，真相源文档不动。对抗复核（3 视角 × 默认证伪）全判逐值等价、零缺陷；`pnpm verify` 149 + `pnpm test:db` 96 全绿。

**预防**：对「并行但分叉」的一对流程做去重时，只抽**真正逐字符相同**的骨架（守卫 / 选项 / 编排外壳），分叉的业务体保持显式展开。判据：若去重要靠往回调里塞 if / 配置项来还原差异，就是抽过头了——重复的是结构、不是逻辑，硬合并会把刻意的不变量差异埋进抽象、让下次改 publish 不小心也改了 revert。守卫类重复**优先**抽，因为「漏写一处守卫」是安全问题；分叉的业务体**优先**不抽，因为可读的线性展开比省几行更重要。

## 2026-06-23 | 文件级 tsc 把 .js emit 进 packages/*/src，撞坏 format:check / eslint；要在 git+prettier+eslint 三处各自 ignore

**现象**：`pnpm verify` 在 format:check 阶段对 packages/core/src 下 ~39 个 `.js` 报「Code style issues」、eslint 又对其中 context.js/errors.js/index.js 报「not found by the project service」。这些 `.js` 与同名 `.ts` 并排、内容是后者的编译产物、全部未跟踪（`git ls-files` 跟踪数 0）。改动文件没碰它们，verify 却红在一堆「没动过的文件」上。

**原因**：packages/*/src 是纯 TypeScript，运行时直接走 .ts（package.json `exports` 指向 `./src/index.ts`，无 dist 构建步骤）。但某个**文件级 `tsc <file>`**（显式传文件名时会忽略 tsconfig 的 noEmit、且不带 `--noEmit`）会把该文件 + 其传递依赖逐个 emit 成 `.js` 落到 src 旁边。根因在仓库外（全局 post-edit 钩子按文件跑 tsc）→ 仓库内改不动钩子，只能让各检查器各自忽略。关键坑：prettier 用 `.prettierignore`、eslint 用 `eslint.config.js` 的 `ignores`、git 用 `.gitignore`——**三套独立的忽略机制**，只补一处，另两处照样红（先补了 git+prettier，eslint 仍报）。

**处理**：在 `.gitignore` + `.prettierignore` + `eslint.config.js` 三处各加 `packages/*/src/**/*.{js,d.ts,js.map}`（eslint 是 `ignores` 数组三条 glob），并删掉现存 39 个未跟踪产物。三套机制各自验证生效（format:check / eslint / `git status` 全净）。

**预防**：纯 TS 源码目录里出现 `.js` 一律视作编译污染，别提交也别让它进任何检查器扫描面。给「源码目录的构建产物」配忽略时记住 prettier/eslint/git 三套 ignore 互不通用、要逐一配齐。定位「verify 突然红在一堆没动过的文件上」时，第一反应是 `git status` 看是不是未跟踪的 emit 产物，而不是真去 format/lint 它们。

## 2026-06-24 | createProject 钩子建仓后 tx2 final 失败 → Gitea 仓成永久孤儿，需 UoW opt-in 补偿钩子回收（GitHub #10）

**现象**：A.11-P1 把 `createProject` 建仓从 tx2 回调内上移到 UoW `externalEffect` 钩子（tx1 后、tx2 前）。钩子建仓成功后，tx2 `insertProject` 命中同租户重名 `title_conflict`（**final**）→ 抛 `DomainError(final)` → `markFailedFinal` + rethrow。钩子建的 Gitea 仓没有回收路径：**retryable** 失败由同 key reclaim 重跑钩子 + `createRepo` create-or-get 幂等复用同仓（已覆盖）；**final** 失败下同 key 重放命中 `failed_final` → 不再跑钩子 → 仓永久孤儿。每个新 Idempotency-Key 的重名建项目尝试泄漏一个孤儿仓，长期累积。触发条件 = A.11 接真 Gitea（fake provisioner 无副作用触发不到，A.11 落地后激活）。

**原因**：UoW 通用层只有「建副作用」（externalEffect）没有「拆副作用」的对称机制；service 层又拿不到「钩子是否成功执行 + 失败是 final 还是 retryable」这两个判断（都在 UoW 内部），无法自己可靠地决定何时删仓。

**处理**：给 `withIdempotentUnitOfWork` 加 **opt-in** 补偿钩子 `compensateExternalEffect?: (effect, ctx) => Promise<void>`（与 externalEffect 对称）。catch 块先 `classifyFailure(err)` 得 `cls`、`markFailure(cls)`、再 `if (cls.final && effectRan && opts.compensateExternalEffect)` best-effort 调补偿器（吞错经 `onBackgroundError` 上报，**绝不覆盖**rethrow 的原始业务错误），最后 `throw err`。三条件缺一不补偿：**retryable 不补**（留副作用给 reclaim 复用）、**钩子自身失败(effectRan=false)不补**（无副作用可拆 / 留给 reclaim）、**没注入补偿器不补**（publish/revert 即如此，commit 残留走对账）。`effectRan` 用独立布尔——**不能**用 `effect !== undefined` 替代，因 `createRepo` 返回 `void`、effect 恒 undefined 会把「已建仓」误判成「没建」。端口加 `deleteRepo`（GiteaClient `DELETE /repos/{org}/{repo}`，**幂等**：204/404 都算成功）。`createProject` 注入 `compensateExternalEffect: () => deleteRepo({ gitRepoPath })`（闭包捕获本次 path）。同步真相源 `chapter-publish-spec §3.2/§3.4` + `repo-contract §8.1`（并纠正其 A.11-P1 遗留的「tx2 内 createRepo」漂移）。对抗复核 4 视角（触发条件 / 并发幂等 / 错误路径回归 / 契约文档）全 `fix_sound` 高置信零 P0–P2；`pnpm verify` 153 + `pnpm test:db` 101（含真 PG 补偿矩阵 5 例：final 触发 / retryable 不触发 / effectRan=false 不触发 / 无补偿器 / 补偿器抛错经 onBackgroundError 且不覆盖原始错误）全绿。

**残留边界（诚实标注）**：补偿是 best-effort——若 `deleteRepo` 自身失败（Gitea 故障）或崩溃在 `markFailedFinal` 与 `deleteRepo` 之间，仓仍残留且无自动回收（Reconciler 只清孤立 commit、不扫孤儿空仓），靠 `onBackgroundError` 观测。**严格优于修复前**（原来每次 `title_conflict` 都泄漏；现在仅「final 冲突 ∩ Gitea 故障」双重故障才泄漏一个空仓、无数据损失），M1 可接受。彻底闭合需一个孤儿仓对账（列 Gitea org 下 repo vs `projects.git_repo_path` 回收无引用空仓），留 follow-up issue。

**预防**：跨存储「先建外部副作用 → 再写 PG」的 create，必须为「PG 终态(final)拒绝」配一条补偿路径，否则副作用泄漏。补偿的触发判断（副作用是否已建 + 失败是否 final）放**最懂时序的 UoW 通用层**、用 opt-in 钩子承载，而非让每个 service 推理 UoW 内部时序（脆弱）。区分 final/retryable 是关键：retryable 留副作用给重试复用、final 才拆。补偿一律 best-effort + 不覆盖原始业务错误；并诚实标注「补偿也失败」的残留边界，别假装 100% 闭合。

## 2026-07-07 | 项目 registry=npmmirror 导致 pnpm audit 报 endpoint 不存在（假成功，非真无漏洞）

**现象**：给 #39 加 CI 依赖审计，本地 `pnpm audit` 报 `ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS`（`https://registry.npmmirror.com/-/npm/v1/security/audits/quick` 不存在）。看似「扫不出漏洞 = 干净」，实为镜像根本不实现 audit 接口。

**原因**：用户 `~/.npmrc` 把 registry 指向国内镜像 npmmirror（加速 install），但 audit 的 advisory 查询端点只有官方 `registry.npmjs.org` 实现，镜像返回不存在。

**处理**：audit 命令显式加 `--registry=https://registry.npmjs.org`。改官方源后实测暴露 17 项真漏洞（1 critical + 2 high + 13 moderate + 1 low），逐项修 high+ 见 commit `436d3f3`（vitest/hono/vite）。CI job 也钉官方源——CI 默认虽是官方源，但显式钉防日后有人加仓库级 `.npmrc` 镜像把门禁搞挂。

**预防**：凡走 registry advisory API 的命令（`pnpm audit` 等），镜像环境下必须 `--registry` 官方源；install/下载可继续用镜像。断言「audit 说没漏洞」前先确认它真连到了官方 advisory 库——别把「端点不存在」当成「树是干净的」（典型假成功 = 埋雷）。

---

## 2026-07-09 | `gh run list --commit <sha>` 过滤恒返回空，观察 CI 须改用 `--branch` + `headSha` 比对

**现象**：合并 PR 后想轮询某 commit 的 CI 是否跑完，用 `gh run list --repo X --commit <sha> --json status,conclusion` 作判据，命令**恒返回空数组**。挂进 `until ...; do sleep 15; done` 后台监控里，条件永远不满足 → 循环空转到超时 → 从不吐结果、从不主动通知，只能人工反复催「CI 过了没」。监控形同虚设。

**原因**：`gh run list` 的 `--commit` 过滤在本仓库匹配不到 run（与 run 记录的 head_sha / 触发事件类型有关，squash-merge 产生的新 commit 尤其容易对不上）。而 `--branch <branch>` 能正常列出该分支最近的 run，每条 run 的 `headSha` 字段可自行比对。

**处理**：观察某 commit 的 CI，改用 `gh run list --repo X --branch main --workflow CI --limit 5 --json headSha,status,conclusion` 再在 jq/脚本里 `select(.headSha[0:7]=="<sha>")` 命中；或直接取该分支最近一条 `status=="completed"` 的 run 读 `conclusion`。本次 `--commit 195cc34` 空转，换 `--branch main` 读 `headSha` 立即命中 `success`。

**预防**：写「循环等某条件」的脚本前，**先单独跑一次判据、确认目标已达成时它确实为真**，别把「过滤返回空」默认成「还没跑完」——空转的 until 循环不会报错，只会静默超时，比直接失败更难发现。CI 观察闭环的责任在我：判据写错要立刻换写法自查（对齐工具失败处理规范），不能挂个跑不出结果的后台任务就甩给用户手动推进。

## 2026-07-13 | gh CLI 两个坑：`gh pr edit --base` 撞 GraphQL projectCards、`gh pr checks` 不支持 `--json`

**现象**：把 Dependabot PR 的 base 从 main 改到 dev 时，① `gh pr edit <n> --base dev` 报 `GraphQL: Projects (classic) is being deprecated ... (repository.pullRequest.projectCards)`，且 **base 没改成功**（`gh pr view` 仍显示 `base: main`）；② 想在轮询脚本里用 `gh pr checks <n> --json state` 判 pending，报 `unknown flag: --json`，导致判据恒为「?」、until 循环空跑到上限。

**原因**：① `gh pr edit` 内部走 GraphQL 会顺带查 `projectCards`（classic Projects），本仓库/账号该功能已被 GitHub 弃用 → 整个 mutation 报错回滚，base 修改未提交；② 本机 `gh` 版本的 `gh pr checks` 子命令**不支持** `--json`（只有 `--watch`/`--required`/`--web`），只有 `gh pr view`/`gh run list` 支持 `--json`。

**处理**：① 改 PR base 用 REST API 绕开 GraphQL：`gh api repos/<owner>/<repo>/pulls/<n> -X PATCH -f base=dev`（返回 `.base.ref` 确认）；② 判 PR 检查状态改用 `gh pr view <n> --json statusCheckRollup --jq '.statusCheckRollup[]|{name,status,conclusion}'`（或 `gh pr checks <n>` 纯文本输出自己 grep `pass/fail`），不要对 `gh pr checks` 传 `--json`。

**预防**：`gh pr edit` 凡涉及 GraphQL 侧字段（base/项目/里程碑）在 classic-Projects 已弃用的仓库上易整体失败，优先用 REST `gh api ... -X PATCH`。用 `--json` 前先确认该子命令支持（`gh <cmd> --help` 看 flags），`gh pr checks` 与 `gh pr view` 的能力不对等。改配置/状态类命令**执行后必须回读确认真的改了**（本次 base 没改成功但命令未硬失败，只在 stderr 吐 GraphQL 警告，易被忽略）。

---

## 2026-07-14 | chapter_versions.source 取值集合分布三处，改一处漏两处 → 版本读接口不透明 500（#28）

**现象**：`chapter_versions.source` 若出现越界值（非 writer|author|revert），GET 版本列表/单版本接口返回 `system.unknown` 500，且 listVersions 单条坏行会令**整页** 500，前端拿不到任何可读错误。

**原因**：读写防御不对称。写侧 TS 已限死（`ChapterVersionSource` 类型 + 唯一插入点写 'author'/'revert'），但 DB 层 `source` 原为裸 `text NOT NULL` **无约束**（migration 0001），手工 SQL / 未来迁移可写脏值；读侧 mapper 只有 wire `z.enum` 兜底，越界值 → 裸 ZodError → 全局 onError 吞成不透明 500（fail-closed 成 500 而非可读错误）。

**处理**：① 治本——加 DB CHECK `chapter_versions_source_check`（migration 0002），越界值写入即被拒（连 BYPASSRLS 系统池也逃不掉，因 CHECK 与触发器一样不受 BYPASSRLS 影响）；读侧 z.enum 退化为纯冗余。② 沉淀——source 取值集合**分布三处，改一处必须同步另两处，漏一处则读接口 500**：`migrations 0002 的 CHECK` / `core ChapterVersionSource 类型` / `shared wire z.enum`。已在 `apps/api/src/lib/wire/chapter-mapper.ts` 的 `versionResourceFields` 注释标注三处清单。

**预防**：凡「DB 列宽于 domain 枚举」（DB 存 text、应用侧才收窄成有限集合）的字段，**写侧类型闸 + 读侧 schema 校验都不够**——必须在 DB 加 CHECK 把越界值挡在写入点，否则读侧唯一防线一旦 fail-closed 就是不透明 500。新增此类字段时先问：DB 层能不能用 CHECK / enum 把非法值挡在最外层？

> 附带修复：`scripts/db-migrate.sh` / `scripts/db-rollback.sh` 原硬编码只跑 `0001` 单文件（#36），新增 0002 迁移必须让脚本按序遍历目录（migrate 升序、rollback 降序）才能应用——本次一并改为多文件遍历。
