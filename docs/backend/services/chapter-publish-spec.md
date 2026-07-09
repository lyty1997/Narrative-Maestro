# 章节 publish 链设计（A.11）

> 模块详细设计 | 上游真相源：`../data/eventstore-spec.md §8`（跨存储一致性）、`../data/repository-and-transaction-contract.md §7.3 / §8.3`、`../../cross-cutting/git-governance.md`、`../api/m1-api-contract.md §7.5 / §8.4`
>
> 本文档只承载 A.11 publish 链相对既有规范的**增量设计与抉择**（不复述上游已定义的内容）。GitHub 跟踪：父 #16 + 切片 #20–#25。

---

## 1. 目的与范围

把 `ChapterService.publish`（现为 `Promise.reject` 占位）做成真实现，并补齐章节版本的读取（list / getVersion / diff）与回退（revert）。核心是**跨存储一致性**：一次 publish 同时落 Gitea commit（章节正文）、PG `chapter_versions` 行、`chapters` 主行版本推进、EventStore `chapter.published` 事件。

> ⚠️ Gitea commit 是**非事务的前向副作用**（`PUT /contents` 直接推进 `main`），无法与 PG 事务原子绑定。因此一致性目标按 `eventstore-spec §8.3` 的现实约束定义（**详见 §3.5**），**不是**「绝不产生孤儿 commit」这种做不到的承诺，而是：① 同一 `Idempotency-Key` 重试不产生**重复** commit / 版本行（content_hash 复用）；② 常见乐观锁冲突在 commit **之前**拒绝（无孤儿）；③ 崩溃/并发的残留窗口可能让 Gitea `main` 短暂领先于 PG `git_ref`，靠同 key 重试自愈收敛或对账兜底，**不丢数据、不重复登记**。

**范围内（A.11）**：GiteaClient 的 commit / getFile / listVersions / getVersion / diff / revert；`ChapterService.publish` / `revert`；`ChapterVersionRepository`；UoW 外部副作用钩子；`chapter.reverted` 事件 schema；publish/versions/diff/revert 路由（随 service 切片同片落地）。

**范围外**：① `content_safety.blocked`——ContentSafetyService 未建，错误码先在 ABI 占位，publish 暂不调用；② APPROVED/COMPLETED 打 tag——`git-governance §3` 明示 publish 不打 tag，归审批流（后续）；③ writer/stylist 触发的 `chapter.generated`——属 B.04，不在本链。

---

## 2. 关键决策汇总（动手前锁定）

| #   | 抉择                            | 决定                                                                                                                                                                                                                                                                                                         | 依据                                                                                                                   |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| D1  | Gitea commit 相对 PG 事务的位置 | **扩展 UoW，在 tx1 与 tx2 之间加外部副作用钩子**（用户拍板）；并迁移现有 `createProject.createRepo` 到同一钩子                                                                                                                                                                                               | `repo-contract §7.3` 理想时序：PG 业务事务不在 HTTP 调用期间持有连接                                                   |
| D2  | publish 返回类型                | 由现 interface 的裸 `{chapter, version}` 纠偏为 **`IdempotentOutcome<ChapterVersionResource 快照>`**，与所有写方法统一                                                                                                                                                                                       | `repo-contract §8` 写方法统一签名                                                                                      |
| D3  | Gitea commit 幂等               | commit 前算 `content_hash=sha256(正文)`，`getFile` 比对当前文件内容：命中→复用本文件 `last_commit_sha`（非 repo HEAD，见 D12）不新 commit；否则首发走 `POST /contents`（不带 sha 创建）、更新走 `PUT /contents`（带 blob sha）——P6 真 Gitea 校准：PUT 无 sha 会 422 | `eventstore-spec §8.2c` / `repo-contract §7.3`                                                                         |
| D4  | 正文来源                        | publish 请求体**不含正文**；正文 = 服务端 L2 草稿 `chapters.draft_content_temp`（钩子内读）                                                                                                                                                                                                                  | `m1-api-contract` `ChapterPublishRequest`（无 content 字段）                                                           |
| D5  | 版本列表数据源                  | PG `chapter_versions`（source/author/sha 权威 + 游标分页）**联** Gitea 取 commit message                                                                                                                                                                                                                     | `ChapterVersionResource.message`(commit msg) ≠ domain `note`(版本备注)；故 GET /versions 有 `gitea.unavailable` 错误码 |
| D6  | revert 语义                     | **不是 git reset**：读 target_sha 正文 → 作为新 commit 重提 → 新 SHA + `chapter.reverted` 事件；用**新 `revertGitRef`**（仅校主行 `revision`、**不碰草稿**），错误面仅 `chapter.revision_conflict`，与 API 矩阵一致                                                                                          | `m1-api-contract` §7.5 revert                                                                                          |
| D7  | `chapter.reverted` 事件         | **已定 + 已改真相源**（2026-06-14）：对齐 `chapter.published` 形状 + revert 专属 `target_sha`/`from_git_ref`；`eventstore-spec §4.1` catalog + zod registry 已更新（见 §6.2）                                                                                                                                | —                                                                                                                      |
| D8  | 章节文件路径                    | `chapters/v{vol:02d}/ch{num:03d}.md`；volume 为 null → 默认 `v01`。路径键在 `chapter_number`——该号**全局唯一且永不复用**（`chapters_tenant_project_number_idx` 全量唯一索引，**含软删行**，回应 code review #2）：软删后同号不可再建，故按号拼路径不会因「软删+复用号」与旧章节正文串台，也保护 `rules↔chapter_number` 关联不被复用号串台 | `data-model.md §3 / §13`                                                                                               |
| D9  | 一致性 / 孤儿处理               | commit 前预校验三锁（常见冲突无孤儿）；残留分 (a)崩溃/抖动→retryable 自愈 / (b)真并发→tx2 null 冲突(final)+对账，**不假装并发也能同 key 自愈**（见 §3.5，回应 review #3）                                                                                                                                    | `eventstore-spec §8.3`                                                                                                 |
| D10 | 无变化发布                      | 正文 == 当前文件内容（`reused=true`）且 `findByGitRef` 命中：**不新增版本/事件**，但**仍 `clearPublishedDraft`**（清草稿+推 draft_revision），避免「发布成功却留草稿」（回应 review #1）；状态统一 **201**（UoW 固定 successStatus，回应 review #2）；复用本文件 `last_commit_sha` 非 repo HEAD（review #4） | 本设计                                                                                                                 |
| D12 | 版本 SHA 语义                   | 一仓多文件，复用/登记的 SHA 必须是**本章节文件的 commit**（contents `last_commit_sha` / `PUT` 响应 `commit.sha`），绝不用 repo 分支 HEAD（review #4）                                                                                                                                                        | 运行实例 swagger                                                                                                       |
| D11 | diff 计算                       | Gitea 1.24.6 `/compare` **不返回 diff 文本**（仅 commits）；章节单文件 → diff 在 **TS 端**用两版 raw 正文计算（unified + 增删行 + 1e6 截断）                                                                                                                                                                 | 运行实例 swagger 校准                                                                                                  |

---

## 3. UoW 外部副作用钩子（切片 P1 / #20）

### 3.1 为什么要改

现 `withIdempotentUnitOfWork` 只有「tx1 begin → tx2 业务+append+markSucceeded → tx3 markFailed」三段纯 PG 事务。`createProject` 当前把建仓塞进 tx2 回调内——PG 事务在 Gitea HTTP 往返期间一直占着连接（`§8.1` 已注明「M1 可接受、后续上移」）。publish 同理但更重（commit 比建仓慢）。用户拍板现在就上移到正确位置。

类比：就像把「调用外部系统」从「持有数据库行锁的临界区内」挪到「临界区之前」——临界区（tx2）只做本地原子写，外部 I/O 不再撑大事务时长。

### 3.2 签名变更

`withIdempotentUnitOfWork` 的 opts 增加可选钩子；tx2 回调多收一个钩子产出值 `effect`（落地签名，见 `db/transaction.ts`）：

```text
opts.externalEffect?: (ctx) => Promise<E>   // tx1 提交后、tx2 开启前执行；产出 E 透传给 fn
opts.compensateExternalEffect?: (effect, ctx) => Promise<void>   // tx2 终态(final)失败时 best-effort 拆掉钩子已建的副作用（opt-in，#10）
fn: (tx, effect: E) => Promise<R>           // effect 为钩子产出（如 { sha }）；无钩子时 E=undefined
```

- 钩子只收 `ctx`（不收 begin 记录）：钩子自管所需的**只读短事务**（如 publish 读草稿 + 预校验三锁），无需 UoW 内部的幂等行；少传内部状态也避免把 idempotency record 形状泄露进业务钩子（落地时较设计初稿的 `(ctx, beginResult)` 收窄）。
- 泛型 `E` 默认 `undefined`：无 `externalEffect` 的调用（createChapter 等纯 PG 写）签名与行为**完全不变**，`fn` 仍可只声明 `(tx)`，`effect` 为 `undefined`。
- 钩子在 **tx1 已提交之后**执行：保证「先持久化幂等行、再做外部副作用」，崩溃窗口里幂等行已落地（processing），重试可 reclaim。
- 钩子与 tx2 同处一个 `try`：两者任一抛错都走 tx3 `markFailure`（`classifyFailure` 决定 final/retryable），钩子失败时副作用「可能已发生」→ 不删幂等行。
- **补偿钩子 `compensateExternalEffect`（opt-in，回应 #10）**：仅当三者同时满足时，UoW 在 `markFailure` 之后 **best-effort** 调一次补偿器拆掉副作用——① 失败被分类为 **final**（同 key 重放不再跑钩子 → 副作用确定成孤儿）；② 钩子**已成功执行过**（`effectRan` 标志，非钩子自身失败；钩子失败时副作用可能没建/建了一半，留给重试 reclaim）；③ 调用方提供了补偿器。补偿吞错经 `onBackgroundError` 上报，**绝不覆盖**要返回用户的原始业务错误。**retryable 不补偿**——留副作用给同 key 重试复用（createRepo create-or-get / commit content_hash）。补偿是 opt-in：`createProject` 提供（删孤儿仓，§3.4），`publish`/`revert` **不提供**——其 commit 残留按 §3.5-④ 走对账，删历史 commit 既危险又无必要。

### 3.3 失败语义（对齐 §7.3）

| 失败点                                                                      | 时机          | 处理                                                                                                                                            |
| --------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 钩子内**预校验**三锁失败（常见：客户端 stale revision/draft/base）          | commit **前** | 抛 `DomainError(final)` → `markFailedFinal`（同 key 重放原 409）；**无 Gitea 副作用 → 无孤儿**                                                  |
| 钩子 Gitea 调用抛错（不可用/超时）                                          | commit 中     | `markFailedRetryable`（→ `gitea.unavailable` 503）；**绝不删幂等行**——副作用「可能已发生」                                                      |
| tx2 `publishGitRef` 返回 **null**（WHERE 未命中＝预校验后被**真并发改写**） | commit **后** | 真冲突 → `DomainError(final)` → `markFailedFinal`（409）；该 commit 成残留交对账（§3.5-④）。**同 key 不承诺自愈**（命令里 expected\* 已 stale） |
| tx2 **抛错**（DB 抖动 / 进程崩溃，PG 状态未变）                             | commit 后     | `markFailedRetryable`；同 key 重试时锁仍匹配 → content_hash 复用 SHA 自愈补登（§3.5-③）                                                         |
| 重放命中（replay_success/failure）                                          | tx1           | **不执行钩子**，直接回快照（避免重复 commit）                                                                                                   |

### 3.4 createProject 迁移

`createProject` 把 `gitRepoProvisioner.createRepo` 从 tx2 回调内移到 `externalEffect` 钩子（createRepo 仍 create-or-get 幂等，迁移不改其幂等契约）。回归测试：真 PG + fake provisioner，覆盖建仓成功/失败/重放，确认与迁移前等价。

**孤儿仓补偿（#10）**：钩子建仓后若 tx2 命中 `title_conflict`（**final**），同 key 重放不再跑钩子 → 仓永久孤儿（每个新 Idempotency-Key 的重名尝试泄漏一个）。故 createProject 同时注入 `compensateExternalEffect: () => gitRepoProvisioner.deleteRepo({ gitRepoPath })`，由 UoW 在 final 失败时 best-effort 删仓（§3.2 三条件）。retryable 失败不删——留给同 key 重试 reclaim 复用同仓。`deleteRepo` 幂等：仓不存在（404）视为已达目标。与 publish/revert 的对比：后者**不**注入补偿器，commit 残留交对账（删历史 commit 危险且无必要），建仓孤儿则可安全直接删。

**残留边界（诚实标注）**：补偿是 best-effort——若 `deleteRepo` 自身失败（Gitea 故障）或进程崩溃在 `markFailedFinal` 与 `deleteRepo` 之间，仓仍残留；此时幂等行已 `failed_final`、同 key 重放不再跑钩子，故仓无自动回收，仅靠 `onBackgroundError` 观测。这严格优于修复前（修复前**每次** `title_conflict` 都泄漏；修复后仅「final 冲突 ∩ Gitea 故障」双重故障才泄漏一个空仓、无数据损失、不阻塞用户），M1 可接受。`eventstore-spec §8` 的 Reconciler 只清孤立 commit、不扫孤儿空仓，故彻底闭合需一个孤儿仓对账（列 Gitea org 下 repo vs `projects.git_repo_path` 回收无引用空仓），留 follow-up。

### 3.5 一致性模型与孤儿处理（回应 review #1）

Gitea commit 无法与 PG 事务原子绑定，故**诚实地**界定保证边界（替代「绝不产生孤儿」的空头承诺）：

1. **常见冲突 commit 前拒绝**：钩子在「读草稿」的同一读事务里**预校验**乐观锁（`expectedRevision`/`expectedDraftRevision`/`expectedBaseGitRef` == 当前值）+ 状态前置。stale 客户端在此被 `DomainError(final)` 拒绝，**尚未触碰 Gitea → 零孤儿**。覆盖绝大多数冲突。
2. **残留窗口分两类**（预校验通过 → commit → tx2 提交之间）：**(a)** 进程崩溃 / DB 抖动（**PG 状态未变**）；**(b)** **真并发写入**（另一次发布在此窗口成功，改了 revision/git_ref → tx2 终校 `null`）。
3. **(a) 自愈收敛**：`draft_content_temp` 在 tx2 失败/崩溃时未被清（tx2 回滚）→ 仍在，PG 锁未被他人改动。同 key 重试（或 TTL 后 reclaim）→ 预校验仍通过 → `getFile` 比对 `content_hash` 命中 → **复用该 commit SHA 不新建** → tx2 成功补登 `chapter_versions` + 事件，`git_ref` 推进。**无重复**。
4. **(b) 不自愈，走冲突 + 对账（回应 review #3）**：`request_hash` 含原 command，`expected*` **不会**自动变成当前值——真并发导致的 tx2 `null`，同 key 重试会在**预校验阶段**变成 stale → 返回 **409 冲突**（用户须 refetch 后以新意图重发），**不承诺同 key 收敛**。窗口里那次已落的 commit 成 `main` 历史中未登记的中间 commit（非 tip、不丢数据），由 `eventstore-spec §8` 月度对账 / git 孤儿清理回收。
5. **M1 现实**：单用户低并发下 (b) 实际 ≈ 0；(a) 是主要残留场景且自愈。

> 关键不变量：**重复永不发生**（content_hash + idempotency_keys 双层）、**数据永不丢**（草稿三层保护 + commit 不可变）；可能出现的是「PG 暂时落后于 Gitea」，由 (a) 重试自愈或 (b) 对账回收抹平——**但不谎称并发冲突也能同 key 自愈**。

---

## 4. publish 跨存储时序（切片 P3 / #22）

```plantuml
@startuml
title 章节 publish 跨存储时序（A.11：UoW tx1 + 外部副作用钩子 + tx2）
skinparam sequenceMessageAlign center
participant "前端" as C
participant "API\nroute+onError" as A
participant "UoW\nhelper" as U
participant "GiteaClient" as G
database "PostgreSQL" as P

C -> A : POST /publish (Idempotency-Key, CSRF)
activate A
A -> U : publish(ctx, command, opts)
activate U

U -> P : tx1: idempotency.begin(processing)
activate P
P -->> U : started / replay / in_progress / conflict
deactivate P

alt 命中重放
  U -->> A : outcome{replayed:true, 快照}
  A -->> C : 201（回放原状态，不重跑 commit）
else 首次 started
  U -> G : 钩子: 读+预校验三锁→算 content_hash→getFile→commit
  activate G
  note right of G : 预校验失败→commit 前拒(无孤儿);\nnull=首发则创建文件;\n复用本文件 last_commit_sha 非 repo HEAD
  G -->> U : commit SHA（命中复用 last_commit_sha，否则新 commit）
  deactivate G
  U -> P : tx2(原子): reused+findByGitRef命中→clearPublishedDraft\nelse publishGitRef(3锁 终校)+insertVersion\n+append chapter.published[+状态迁移]+markSucceeded
  activate P
  P -->> U : {chapter, version} 或 null(真并发冲突)
  deactivate P
  alt 成功
    U -->> A : outcome{replayed:false, result}
    A -->> C : 201 ChapterVersionResource
  else null=并发冲突 / Gitea 失败
    U -> P : tx3: markFailedFinal(409 冲突) / markFailedRetryable(5xx,崩溃)
    U -->> A : throw DomainError
    A -->> C : onError → 409/503 error_code
  end
end
deactivate U
deactivate A

note over U,P
  一致性(§3.5): 常见冲突 commit 前拒(无孤儿);
  残留(a)崩溃/抖动→retryable, 同 key content_hash 自愈;
  残留(b)真并发→tx2 null→冲突(final)+对账, 不假装自愈;
  重复永不发生, 数据永不丢.
end note
@enduml
```

### 4.1 钩子内（PG 事务外；预校验 + Gitea commit）

1. **读 + 预校验**（只读短事务）：读章节，校验属当前 tenant、未软删、状态前置（§7）；**预校验三锁**（`expectedRevision`/`expectedDraftRevision`/`expectedBaseGitRef` == 当前值，§3.5-①），不符即抛 `DomainError(final)`（**commit 前拒绝 → 无孤儿**）。读 `draft_content_temp` 作待提交正文（D4）；无草稿可发 → `chapter.not_found`（M1 场景）。
2. `content_hash = sha256(正文)`（`change_size` 改在 commitFile 之后算，见 step 4——commitFile 内部那次 `getFile` 已读到 HEAD 正文，顺带带出其长度 `previousContentLength`，钩子**不再单独读一次 HEAD**，消除双读，code review #9/#10）。
3. `GiteaClient.commitFile`（D3 幂等）返回 `{ sha, reused, previousContentLength }`：
   - `getFile(repoPath, filePath, "main")` → `{ content, blobSha, lastCommitSha }` 或 **`null`（404=文件不存在=首次发布，review #5）**；`lastCommitSha` = contents API 的 `last_commit_sha`（**最后改动本文件的 commit，非 repo 分支 HEAD**——review #4：本项目一仓多文件，HEAD 可能是别章节的 commit）。`previousContentLength` = 这次读到的当前正文长度（首发=`null`），既是 content_hash 幂等判据的副产物、又供钩子算 `change_size`（单次读两用，故无需第二次 HEAD 读）。
   - **首发（null）** → `POST /contents/{path}` **不带 sha（创建文件）** → 新 commit SHA（**P6 真 Gitea 校准**：1.24.6 创建必须 POST；PUT 无 sha 会 422「[SHA]: Required」，PUT 仅用于更新）；
   - 已存在且 `sha256(当前文件正文) === content_hash` → 复用 **`lastCommitSha`**（`reused=true`），**不新建 commit**；
   - 已存在且内容不同 → `PUT /contents/{path}` **带 `blobSha`（更新，文件级乐观锁）** → 新 commit SHA。
   - author = 用户显示名 `<user_id@nm.local>`、committer = `narrative-maestro <noreply@nm.local>`（`git-governance §2`）；Gitea 不可用/超时 → 抛错 → `gitea.unavailable`(503, retryable)。
4. `change_size` = 正文长度 − `previousContentLength`（首发 `previousContentLength=null` → = 正文长度）。**`reused` 时记 `null`**（无变化 / §3.5-③ 自愈复用下 HEAD 已等于新正文，差值退化为 0、并发窗口下则为相对瞬时中间态的无意义值，都不反映真实 delta、会谎报「无变化」；自愈是唯一会落事件的 `reused` 路径，真实 delta 在崩溃 commit 落地后已无法从 HEAD 复原，故诚实记 `null`，code review #3）。钩子产出 `{ sha, reused, contentHash, changeSize }` 传入 tx2（`sha` = 新 commit SHA 或复用的本文件 `lastCommitSha`，**始终指向本章节文件的 commit**）。

> `repoPath` 来自 `projects.git_repo_path`（`repos/{project_uuid}`，GiteaClient 据末段映射 org+repo）；`filePath` 见 D8。Gitea 1.24.6 端点（运行实例 swagger + **P6 真 e2e 校准**）：`GET /repos/{owner}/{repo}/contents/{filepath}?ref=main`（返回 `content`(base64)/`sha`(blob)/**`last_commit_sha`**）、`POST /repos/{owner}/{repo}/contents/{filepath}`（**创建**，body 含 `content`(base64)/`message`/`branch`/`author`/`committer`，**不带 sha**；响应 `commit.sha`）、`PUT /repos/{owner}/{repo}/contents/{filepath}`（**更新**，body 同上 **必带 blob `sha`**；响应 `commit.sha`）。注：PUT 无 sha 会 422「[SHA]: Required」——创建必须 POST。

### 4.2 tx2（PG 原子）

在**同一事务**内：

0. **无变化短路（D10 / review #1·#7）**：当 `reused=true`（正文 == 当前已发布文件内容）且 `findByGitRef(chapterId, sha)` 命中既有版本行 → **无新版本**，但**草稿仍要收口**：调 `clearPublishedDraft({ chapterId, expectedDraftRevision })`（清 `draft_content_temp` + 推 `draft_revision`，**不动主行 `revision`/`git_ref`、不插版本行、不发 `chapter.published`**）→ 保证发布后前端 refetch `has_unpublished_draft=false`（**回应 review #1**：不再「发布成功却仍留草稿」）；随后 `markSucceeded(201, 既有版本快照)` 返回（状态统一 201，§4.3 / review #2）。`expectedDraftRevision` 不符 → `chapter.draft_revision_conflict`。**未命中**才继续 1–4（正常新版本，或 §3.5-③ 自愈补登 commit）。
   - **submit_for_review 仍生效（review-P3 收口）**：短路收口 `clearPublishedDraft` 后，若 `submit_for_review===true` **照常执行 step 4 的状态迁移**（`USER_REVIEW|APPROVED → REVIEWING` + `chapter.status_changed`）。否则「内容未变 + 勾选重新提交审核」会静默不进审核流。实现把 step 4 抽成共用 helper，短路与正常分支均调用；短路路径 `clearPublishedDraft` 不自增主行 `revision`，故迁移乐观锁用收口后的 `cleared.revision`。
   - **快照 `message` 取值（review-P3 语义澄清）**：短路 / §3.5-③ 自愈复用既有 commit SHA 时，返回的 `ChapterVersionResource.message` 填**当次请求的 `commit_message`**，而非该既有 commit 的真实 git message——故 `sha`（旧 commit）与 `message`（新文案）在「内容未变但改了 commit_message 文案」时可能不一致。这是 M1 取舍：`message` 仅 POST /publish 即时响应展示用，**权威 message 以 `GET /versions`（联 Gitea 按 sha 取）为准**（D5），后者会自我纠正。
1. `publishGitRef({ chapterId, gitRef: sha, expectedRevision, expectedDraftRevision, expectedBaseGitRef })`——三锁原子 UPDATE，内部自增 `revision`+`draft_revision`、清 `draft_content_temp`。返回 `null` = 预校验后被**真并发改写**（review #3）→ 抛对应锁的 `DomainError(final)`（409，**非 retryable**）；已落 commit 交对账（§3.5-④）。
2. `insertVersion({ id, ..., gitRef: sha, source:"author", note: 版本备注?|null, createdByUserId })`——append-only。
3. `eventStore.append({ kind:"chapter.published", entityRef, gitRef: sha, payload:{ git_ref, idempotency_key, commit_message, content_hash, change_size }, traceId })`。
4. `submit_for_review===true` 时：`updateChapterStatus(USER_REVIEW|APPROVED → REVIEWING)` + append `chapter.status_changed`（APPROVED→REVIEWING 仅在编辑器 toggle 开启时合法，否则 `chapter.invalid_transition`）。
5. `markSucceeded`（UoW 完成），快照 = `ChapterVersionResource`（D2）。

### 4.3 service 签名（纠偏 D2）

```text
publish(ctx, requestContext, command: PublishChapterCommand, opts: CommandContext)
  : Promise<IdempotentOutcome<{ chapter: ChapterRecord; version: ChapterVersionRecord }>>
```

`opts.operationType = "chapter.publish"`；`requestHash = computeRequestHash("chapter.publish", command)`；`resourceType = "chapter_version"`；`toSnapshot` 由 apps/api 注入（domain version → `ChapterVersionResource`，core 不 import wire DTO）。

**状态统一 201（回应 review #2）**：现 UoW `successStatus` 是**单一固定值**（`transaction.ts` `IdempotentUowOptions.successStatus: number`），不支持「按结果动态 200/201」。故本设计放弃「无变化返 200」，**所有 publish 成功（新版本 / 无变化收口 / 重放）一律 201**——避免改动共享 UoW 类型，且对前端无差别（拿到 `ChapterVersionResource` 后 refetch 当前状态即可）。路由据 `outcome.replayed` 分流（首次 vs 重放都回 `responseStatus=201` + 各自快照/meta）。

---

## 5. 版本读（切片 P4 / #23）

Gitea 1.24.6 端点按运行实例 swagger 校准（review #6）。

- `GET /versions`：`ChapterVersionRepository.listVersions(chapterId, {cursor,limit})`（PG，`created_at desc, sha desc`，source/author/sha/created_at 权威），再向 Gitea `GET /repos/{owner}/{repo}/commits?sha=main&path={filePath}&limit&page` 按 sha 取 commit message 拼 `ChapterVersionResource[]`（D5）。Gitea 不可用 → `gitea.unavailable`。
- `GET /versions/{sha}`：`getVersion` = `GET /repos/{owner}/{repo}/raw/{filePath}?ref={sha}`（**`ref` 是 query，不是路径段**——review #6）取正文 → `ChapterVersionContentResource`；ref/文件不存在 → `gitea.version_not_found`；Gitea 网络/5xx → `gitea.unavailable`（落地经 `callGitea` 包装，§5.1-3）。正文 > 1e6 字符为 M1 边界外（章节正文极少超；超限 stream/下载留后续，契约 §7.5）。
- `GET /diff?base&head`：**`/compare` 在 1.24.6 仅返回 `{commits,total_commits}`、无 diff 文本（review #6 / D11）**——改为 `getVersion(base)` + `getVersion(head)` 取两版 raw 正文，在 **TS 端**算 unified diff（jsdiff `structuredPatch` 统计增删行 + `createTwoFilesPatch` 出文本）→ `ChapterDiffResource{ diff_unified, stats:{added_lines,removed_lines}, diff_truncated }`；`diff_unified` > 1e6 → 截断 + `diff_truncated=true`（增删行取截断前全量）。任一 sha 不存在 → `gitea.version_not_found`；Gitea 网络/5xx → `gitea.unavailable`。

读路由只校验章节属租户，不走幂等/CSRF（GET）。

### 5.1 P4 落地细化（实现抉择，2026-06-17）

设计意图不变，落地相对 §5 文本有三处细化（同 P3「向运行实例对齐」的范式，记录于此）：

1. **新窄端口 `GitHistoryReader`**（延续 GitRepoProvisioner / GitContentStore 的窄端口哲学，按消费者切分）：
   `listCommits(gitRepoPath, filePath, { ref, limit }): Promise<readonly GitCommitMeta[]>`（`GitCommitMeta = { sha, message }`）。
   GiteaClient 同实例实现三端口交集（`createGiteaClient` 返回 `GitRepoProvisioner & GitContentStore & GitHistoryReader`）。版本读消费 `GitContentStore.getFile`（正文）+ `GitHistoryReader.listCommits`（message）。

2. **listVersions 取 message 的分页锚点**：以 PG `listVersions`（keyset：`created_at desc, git_ref desc`）为**分页权威**（决定本页有哪些版本 + nextCursor）；
   message 用**一次** Gitea 调用拼装——`commits?sha={本页最新版本的 git_ref}&path={filePath}&limit={页大小+孤儿缓冲}`，起点取**本页首个 sha**（非 `sha=main`），使深页也正确（版本行与文件 commit 按 sha 1:1，时间倒序对齐）。
   建 `sha→message` 映射后逐行回填；§3.5-④ 残留孤儿 commit（M1≈0）极少导致某 sha 落映射窗口外 → 该项 `message` 回退空串（权威 message 仍可由 `GET /versions/{sha}` 自纠）。空页（无版本）**不调 Gitea**（无 `gitea.unavailable`）。

3. **getVersion 正文复用 `getFile`；diff 在 core 用 jsdiff**：
   - getVersion 正文用既有 `getFile(repoPath, filePath, ref=sha)`（contents API，已实现/已测）而非新开 `/raw/`——两者都取 ref 下正文，复用省一套端点解析；元数据（source/author/created_at）取 PG `findByGitRef`，message 用 `listCommits(ref=sha, limit=1)[0]`。PG 无该版本行 **或** Gitea 取不到正文（404=null）→ `gitea.version_not_found`。
   - diff 计算落 **core**（`services/chapter-diff.ts`，依赖 `diff`/jsdiff，MIT 零运行时依赖）：`getFile(base)`+`getFile(head)` 两版正文 → `structuredPatch` 算增删行 + unified 文本；`diff_unified > 1e6` 截断并置 `diff_truncated=true`（增删行统计取**截断前**全量，更有用）。任一 sha `getFile` 返 null → `gitea.version_not_found`。
   - 读方法均「短租户事务读 PG（校验章节属租户）→ 事务外调 Gitea → 组装」，**不**在 Gitea HTTP 往返期间持有 PG 连接（同 P1 钩子重构的初衷）。

---

## 6. revert（切片 P5 / #24）+ `chapter.reverted` 事件（D7）

### 6.1 流程

`revert ≠ git reset`（D6）：钩子内 `getVersion(target_sha)` 取目标正文（不存在 → `gitea.version_not_found`）；**预校验主行** `expectedRevision==chapter_revision`（不符 → `chapter.revision_conflict`，commit 前拒绝）；`commitFile`（message `[author] revert: ...`、content_hash=sha256(目标正文)、复用语义同 §4.1：命中复用本文件 `last_commit_sha`）→ 新 SHA。tx2 用**新 `revertGitRef`**（`repo-contract §6.3`，**仅校主行 revision，不碰 `draft_content_temp`/`draft_revision`**）+ `insertVersion(source:"revert")` + append `chapter.reverted`（§6.2）+ `submit_for_review===true` 时状态迁移。

**revert 的无变化短路**（target 内容 == 当前发布内容，`findByGitRef` 命中）：返回既有版本（201），**不** `clearPublishedDraft`（与 publish 的 D10 不同——revert 操作已发布正文线，与草稿正交，绝不动草稿）。

**关键（回应 review #3 / #4）**：revert **不复用** `publishGitRef`——后者清草稿 + 推 `draft_revision`，会**误删用户未发布草稿**。revert 操作「已发布正文线」，与草稿正交：**保留任何未发布草稿**；**冲突族**只暴露 `chapter.revision_conflict`（+ `chapter.not_found` / `gitea.version_not_found` / `gitea.unavailable`）——**不外露** `draft_revision_conflict` / `git_ref_conflict`（revert 仅主行单锁，区别于 publish 三锁）。`chapter.invalid_transition` 不属冲突族，而是 `submit_for_review` 触发的状态机前置守护（与 publish 共用同一条迁移逻辑）：仅当 `submit_for_review=true` 且当前状态不可迁 `REVIEWING` 时抛，commit 前拒（无孤儿）；契约 `m1-api-contract` §7.5 revert/publish 错误面均已补列（rev-1）。当前 `git_ref` 由 service 内部读取作事件 `from_git_ref` 留痕，不作客户端乐观锁（请求体无 `base_git_ref`）。

`operationType = "chapter.revert"`，同样走 UoW + 钩子 + IdempotentOutcome。

### 6.2 `chapter.reverted` 事件 schema（已定，已改真相源）

2026-06-14 已对齐并更新 `eventstore-spec §4.1` catalog 行 + zod registry（v1）。最终 payload（与 `chapter.published` 同构 + revert 专属）：

| 字段              | 类型         | 说明                                      |
| ----------------- | ------------ | ----------------------------------------- |
| `git_ref`         | string       | revert 产生的**新** commit SHA（新 HEAD） |
| `target_sha`      | string       | 被恢复的历史 commit SHA                   |
| `from_git_ref`    | string\|null | 回退前的 `chapters.git_ref`               |
| `idempotency_key` | string       | 同 `chapter.published`                    |
| `commit_message`  | string       | 新 commit message                         |
| `content_hash`    | string       | sha256(目标正文)                          |
| `change_size`     | number\|null | 正文长度变化（`reused` 自愈复用 → `null`，同 §4.1，code review #3） |

`entity_ref={kind:"chapter",id}`，`actor_type="user"`，`gitRef` 列填新 SHA。旧 catalog 的 `to_git_ref`/`reason`/`previous_revision`/`next_revision` 已废弃（无消费者 → 非破坏性变更）。

### 6.3 P5 落地细化（实现抉择，2026-06-17）

设计意图不变，落地相对 §6 文本有几处细化（同 P3/P4「向运行实例对齐」范式）：

1. **新增 `revertGitRef`（repo-contract §6.3）**：仅校主行 `expectedRevision`、set `git_ref`+内部自增 `revision`、**不碰** `draft_content_temp`/`draft_revision`。返 null → service 抛 `chapter.revision_conflict`（revert 唯一冲突类）。
2. **`applySubmitForReview` 提到模块级**：publish 与 revert 两条写链共用同一份 `submit_for_review → REVIEWING` 迁移逻辑（含 `chapter.invalid_transition` 守护 + `chapter.status_changed` append），单源避免任一分支漏迁移；publish 原内联闭包同步重构为调用它（行为等价，回归由既有 publish 用例守护）。
3. **revert 复用既有端口**：取目标正文用 `GitContentStore.getFile(ref=target_sha)`、重提用 `commitFile`（content_hash 幂等复用语义同 §4.1）——不新开端点；**不依赖** `GitHistoryReader`（revert 不取 commit message）。
4. **无变化短路（target 内容 == 当前 HEAD）**：`reused=true` 且 `findByGitRef` 命中 → 返回既有版本（201），**不** `clearPublishedDraft`（与 publish 的 D10「无变化仍清草稿」**相反**——revert 与草稿正交，绝不动草稿）；`submit_for_review` 时读当前章节做迁移（主行 revision 未变）。
5. **崩溃自愈 fall-through（§3.5-③）**：`reused=true` 但**无**版本行（commit 成功但上次 tx2 回滚的残留）→ 落 `revertGitRef`+`insertVersion(source=revert)`+`chapter.reverted` 补登；草稿仍不动。
6. **`insertVersion` 唯一冲突翻译**：23505（git_ref 唯一约束）翻成 `chapter.revision_conflict`（**不外露** `git_ref_conflict`，对齐 revert 错误面）——revertGitRef 主行锁已串行化，此分支正确运行下不可达，纯防御。
7. **结果类型复用 `ChapterPublishResult`**：revert 出参与 publish 同形（`{chapter, version, commitMessage}` → `ChapterVersionResource`），共用同一 `toChapterVersionSnapshot` 注入；名称沿用不改（已 ship + 被引用），JSDoc 标注 publish/revert 共用。

> 对抗复核（Workflow 4 视角 × 对抗验证，10 agent）：6 finding → 确认 3 / 剔除 3。确认项全部收口——cov-2 补 revert 自愈 fall-through 真 PG 用例（验复用 SHA + source=revert + 保草稿）/ cov-1 补 revert+submit_for_review 非法迁移用例 / rev-1 补 §7.5 revert+publish 错误面 `chapter.invalid_transition`。剔除项（revert-1 与 rev-1 同源、cov-3 负向断言冗余、cov-4 短路 source 误写已被 DB 唯一约束+零事件断言双拦截）已验证无害，cov-4 的 source 断言顺手折进加固。

---

## 7. 状态前置与错误码

- **状态前置**：publish 默认不改 `status`（只 `submit_for_review=true` 触发迁移）。M1 publish 入口对齐 `m1-api-contract`：草稿编辑入口仅 `USER_REVIEW`/`APPROVED`（编辑器 toggle）；service 校验后再调 repo。
- **错误码**（均已在 `shared/src/api/errors.ts` ABI）：`chapter.not_found`、`chapter.revision_conflict`/`draft_revision_conflict`/`git_ref_conflict`(409)、`gitea.unavailable`(503)、`gitea.version_not_found`(404)。`content_safety.blocked`(422) 占位不调用（范围外）。
- DomainError → AppError 经全局 `onError` 翻译（沿用「Hono 子 app 抛错父中间件 catch 不到」的修法）。

---

## 8. 测试矩阵（切片 P6 / #25，真 Gitea 已 `pnpm gitea:init` 就绪）

| 类别           | 用例                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 幸福路径       | create project(建仓)→create chapter→saveDraft→publish→versions/diff→revert                                                                                                                                |
| 幂等重放       | 同 `Idempotency-Key` 重发 publish：不新增 commit/版本行（content_hash 复用 SHA），回 201 原快照                                                                                                           |
| 无变化发布     | 草稿内容 == 当前发布版本 → `findByGitRef` 命中 → 不新增版本/事件，但**草稿被清 + `has_unpublished_draft` 变 false**（D10/review #1），SHA = 本文件 `last_commit_sha`（非 repo HEAD，review #4），状态 201 |
| 首次发布       | 文件不存在 → `getFile` 404 → 创建文件分支（review #5）                                                                                                                                                    |
| 崩溃自愈 (a)   | commit 成功但 tx2 **抛错**（PG 未变）→ `failed_retryable` → 同 key 重试预校验仍过 → content_hash 复用 SHA 补登版本行 + 事件（§3.5-③），不留重复                                                           |
| 真并发冲突 (b) | 窗口内另一发布成功 → tx2 `publishGitRef` 返回 null → **409 final**，残留 commit 交对账；同 key 重试在预校验阶段返 409（**不自愈**，review #3）                                                            |
| 冲突           | publish：revision/draft_revision/git_ref 三类 409（commit 前预校验拒，无孤儿）；revert：仅 revision_conflict；跨租户 404                                                                                  |
| 边界           | diff 超 1e6 截断；revert 到不存在 SHA → `gitea.version_not_found`                                                                                                                                         |
| revert 保草稿  | 有未发布草稿时 revert：草稿 `draft_content_temp`/`draft_revision` 不变（review #3）                                                                                                                       |
| 版本 SHA 语义  | 一仓多文件：另一章节刚 commit 后，本章节无变化发布/登记的 SHA 仍指向**本文件** commit，非他章 HEAD（review #4）                                                                                           |

### 8.1 P6 落地结论（2026-06-18）

新建 `tests/db-integration/chapter-publish-e2e.test.ts`：真 Gitea 1.24.6 + 真 PG，5 用例覆盖①幸福路径全链路（create项目建仓→章节→草稿→publish→versions→getVersion→diff→revert）②幂等重放③无变化发布④崩溃自愈⑤冲突+跨租户。门控 `describe.skipIf(无 GITEA_ADMIN_TOKEN)`（CI 无 token 整组 skip，`pnpm test:db` 仍绿）+ beforeAll 探测不可达即抛错；每用例建真仓 `nm-platform/{projectId}`，afterAll best-effort 删仓。

**P6 抓到并修复 2 个 fake-vs-真 Gitea 差异**（前 5 片用内存 fake 掩盖）：

1. **创建必须 POST，非 PUT**：Gitea 1.24.6 `PUT /contents` 无 `sha` 返 422「[SHA]: Required」（PUT 语义＝改已存在文件、必带 blob sha）。`commitFile` 创建路径改 `current===null ? POST : PUT`；真相源 §2 D3 / §4.1 step3 + 端点清单 / `eventstore-spec` §8.3 已同步校准。
2. **commit message 尾换行**：git 存储在 message 末尾追加 `\n`，Gitea API 原样返回；`listCommits` 映射加 `trimEnd()` 在适配器边界归一化（与提交时 round-trip 一致，不泄漏 git 存储 artifact 到 wire）。

**对抗复核**（Workflow 3 视角 × 对抗验证，11 agent）：8 finding → 确认 2（P6-1 真相源动词漂移已全量校准 / P6-2 `parseGitea` 标签随 method 动态化）/ 剔除 6（blobSha 乐观锁失配统一塌缩为 `gitea.unavailable` 非冲突、createRepo 409 自 Gitea 1.8.0 文档级稳定 + unit 已覆盖、空正文/深分页/SHA-256/beforeAll 泄漏均 M1 不可达或已注释）。门禁 `pnpm verify` 147 + `pnpm test:db` 95（含 5 e2e）全绿。**A.11 publish 链 P1–P6 全闭环。**

---

## 9. 关联文档

- `../data/eventstore-spec.md §8` — 跨存储一致性流程（publish 权威）+ §4.1 事件目录（`chapter.reverted` 已对齐）
- `../data/repository-and-transaction-contract.md §6.3 / §7.3 / §8.3` — `publishGitRef` 三锁 + 新增 `revertGitRef`（仅主行锁、不碰草稿）+ 跨存储写事务编排
- `../../cross-cutting/git-governance.md` — commit/tag/author 规约
- `../api/m1-api-contract.md §7.5 / §8.4` — publish/versions/diff/revert 端点与 DTO
- GitHub：父 #16；切片 #20(P1) #21(P2) #22(P3) #23(P4) #24(P5) #25(P6)
