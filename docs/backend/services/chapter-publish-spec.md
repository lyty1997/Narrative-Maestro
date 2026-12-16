<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《章节 publish 链设计（A.11）》的设计内容、约束与维护边界。
-->

# 章节 publish 链设计（A.11）

> 模块详细设计 | 上游真相源：`../data/eventstore-spec.md §8`（跨存储一致性）、`../data/repository-and-transaction-contract.md §7.3 / §8.3`、`../../cross-cutting/git-governance.md`、`../api/m1-api-contract.md §7.5 / §8.4`
>
> 本文档只承载 A.11 publish 链相对既有规范的**增量设计与抉择**（不复述上游已定义的内容）。GitHub 跟踪：父 #16 + 切片 #20–#25。

---

## 1. 目的与范围

把 `ChapterService.publish`（现为 `Promise.reject` 占位）做成真实现，并补齐章节版本的读取（list / getVersion / diff）与回退（revert）。核心是**跨存储一致性**：一次 publish 同时落 Gitea commit（章节正文）、PG `chapter_versions` 行、`chapters` 主行版本推进、EventStore `chapter.published` 事件。

> ⚠️ Gitea commit 是**非事务的前向副作用**（`PUT /contents` 直接推进 `main`），无法与 PG 事务原子绑定。因此一致性目标按 `eventstore-spec §8.3` 的现实约束定义（**详见 §3.5**），**不是**「绝不产生孤儿 commit」这种做不到的承诺，而是：① 同一 `Idempotency-Key` 重试不产生**重复** commit / 版本行（content_hash 复用）；② 常见乐观锁冲突在 commit **之前**拒绝（无孤儿）；③ 崩溃/并发的残留窗口可能让 Gitea `main` 短暂领先于 PG `git_ref`，靠同 key 重试自愈收敛或对账兜底，**不丢数据、不重复登记**。

**范围内（A.11）**：GiteaClient 的 commit / getFile / listVersions / getVersion / diff / revert；`ChapterService.publish` / `revert`；`ChapterVersionRepository`；UoW 外部副作用钩子；`chapter.reverted` 事件 schema；publish/versions/diff/revert 路由（随 service 切片同片落地）；publish 与 revert 在 Gitea 写入前执行 `ContentSafetyService` L3 检查并冻结 422 失败（revert 命中用专属 `content_safety.revert_blocked`，#99）。

**范围外**：① APPROVED/COMPLETED 打 tag——`git-governance §3` 明示 publish 不打 tag，归审批流（后续）；② writer/stylist 触发的 `chapter.generated`——属 B.04，不在本链。

---

## 2. 关键决策汇总（动手前锁定）

本表 D1–D15 属于后端 A.11。编辑与审核页面另用 M1.C.07 D1–D8 编号，见[前端契约](../../frontend/m1-frontend-contract.md)。

| #   | 抉择                            | 决定                                                                                                                                                                                                                                                                                                                                      | 依据                                                                                                                   |
| --- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| D1  | Gitea commit 相对 PG 事务的位置 | **扩展 UoW，在 tx1 与 tx2 之间加外部副作用钩子**（用户拍板）；并迁移现有 `createProject.createRepo` 到同一钩子                                                                                                                                                                                                                            | `repo-contract §7.3` 理想时序：PG 业务事务不在 HTTP 调用期间持有连接                                                   |
| D2  | publish 返回类型                | 由现 interface 的裸 `{chapter, version}` 纠偏为 **`IdempotentOutcome<ChapterVersionResource 快照>`**，与所有写方法统一                                                                                                                                                                                                                    | `repo-contract §8` 写方法统一签名                                                                                      |
| D3  | Gitea commit 幂等               | commit 前算 `content_hash=sha256(正文)`，`getFile` 比对当前文件内容：命中→复用本文件 `last_commit_sha`（非 repo HEAD，见 D12）不新 commit；否则首发走 `POST /contents`（不带 sha 创建）、更新走 `PUT /contents`（带 blob sha）——P6 真 Gitea 校准：PUT 无 sha 会 422                                                                       | `eventstore-spec §8.2c` / `repo-contract §7.3`                                                                         |
| D4  | 正文来源                        | publish 请求体**不含正文**；正文 = 服务端 L2 草稿 `chapters.draft_content_temp`（钩子内读）                                                                                                                                                                                                                                               | `m1-api-contract` `ChapterPublishRequest`（无 content 字段）                                                           |
| D5  | 版本列表数据源                  | PG `chapter_versions`（source/author/sha 权威 + 游标分页）**联** Gitea 取 commit message                                                                                                                                                                                                                                                  | `ChapterVersionResource.message`(commit msg) ≠ domain `note`(版本备注)；故 GET /versions 有 `gitea.unavailable` 错误码 |
| D6  | revert 语义                     | 正文变化时前向提交并追加 `chapter.reverted`，已登记同正文按 D13 复用；用**新 `revertGitRef`**（仅校主行 `revision`、**不碰草稿**），错误面仅 `chapter.revision_conflict`，与 API 矩阵一致。M1 UI 只在 USER_REVIEW / APPROVED 开放按钮，`submit_for_review` 默认 true；这是前端入口策略，不新增后端状态门禁。 | `m1-api-contract` §7.5 revert                                                                                          |
| D7  | `chapter.reverted` 事件         | **已定 + 已改真相源**（2026-06-14）：对齐 `chapter.published` 形状 + revert 专属 `target_sha`/`from_git_ref`；`eventstore-spec §4.1` catalog + zod registry 已更新（见 §6.2）                                                                                                                                                             | —                                                                                                                      |
| D8  | 章节文件路径                    | `chapters/v{vol:02d}/ch{num:03d}.md`；volume 为 null → 默认 `v01`。路径键在 `chapter_number`——该号**全局唯一且永不复用**（`chapters_tenant_project_number_idx` 全量唯一索引，**含软删行**，回应 code review #2）：软删后同号不可再建，故按号拼路径不会因「软删+复用号」与旧章节正文串台，也保护 `rules↔chapter_number` 关联不被复用号串台 | `data-model.md §3 / §13`                                                                                               |
| D9  | 一致性 / 孤儿处理               | commit 前预校验三锁（常见冲突无孤儿）；残留分 (a)崩溃/抖动→retryable 自愈 / (b)真并发→tx2 null 冲突(final)+对账，**不假装并发也能同 key 自愈**（见 §3.5，回应 review #3）                                                                                                                                                                 | `eventstore-spec §8.3`                                                                                                 |
| D10 | 无变化发布                      | 正文 == 当前文件内容（`reused=true`）且 `findByGitRef` 命中：**不新增版本或 published 事件**，但仍以 revision + base git_ref + draft_revision 三锁原子 `clearPublishedDraftIfCurrent`（清草稿+推 draft_revision）；提交审核时另写重审事实，状态统一 **201**；复用本文件 `last_commit_sha` 非 repo HEAD                     | 本设计 / #74                                                                                                           |
| D14 | L2 规范空状态（#175、#329） | 发布、无变化发布和实际丢弃都在命中时清空正文、会话、时间与两项来源并推进草稿版本。回退保留全部草稿事实。 | [数据模型](../data/data-model.md) |
| D15 | 自动审核与 Rule basis           | submit_for_review=true 在 Gitea 前校验 expected Rule ID/revision 并冻结完整 Rule/author-intent snapshot；最终 tx 与 REVIEWING 同时追加 cause-linked `review.auto_requested`。false 但 current Rule revision 未被 latest report 审核时以 `review.intent_requires_review` 在 Gitea 前拒绝。 | `auto-review-spec.md` / `m1-api-contract.md §7.5`                                                                      |
| D12 | 版本 SHA 语义                   | 一仓多文件，复用/登记的 SHA 必须是**本章节文件的 commit**（contents `last_commit_sha` / `PUT` 响应 `commit.sha`），绝不用 repo 分支 HEAD（review #4）                                                                                                                                                                                     | 运行实例 swagger                                                                                                       |
| D11 | diff 计算                       | Gitea 1.24.6 `/compare` **不返回 diff 文本**（仅 commits）；章节单文件 → diff 在 **TS 端**用两版 raw 正文计算（unified + 增删行 + 1e6 截断）                                                                                                                                                                                              | 运行实例 swagger 校准                                                                                                  |
| D13 | 无变化 revert 最终校验          | `reused=true` 且既有版本命中时仍在 tx2 用 `SELECT ... FOR UPDATE` 原子锁定并校验主 `revision`；匹配才返回既有版本，内容短路不改主行/草稿、不新增 reverted 事件；提交审核时另写状态与重审事实，失配返回带 current 的 `chapter.revision_conflict`                                                                                                                                           | #74；预校验与 tx2 之间仍存在真实并发窗口                                                                               |

---

## 3. UoW 外部副作用钩子（切片 P1 / #20）

### 3.1 为什么要改

现 `withIdempotentUnitOfWork` 只有「tx1 begin → tx2 业务+append+markSucceeded → tx3 markFailed」三段纯 PG 事务。`createProject` 当前把建仓塞进 tx2 回调内——PG 事务在 Gitea HTTP 往返期间一直占着连接（`§8.1` 已注明「M1 可接受、后续上移」）。publish 同理但更重（commit 比建仓慢）。用户拍板现在就上移到正确位置。

类比：就像把「调用外部系统」从「持有数据库行锁的临界区内」挪到「临界区之前」——临界区（tx2）只做本地原子写，外部 I/O 不再撑大事务时长。

### 3.2 签名变更

`withIdempotentUnitOfWork` 的 opts 增加可选钩子；tx2 回调多收一个钩子产出值 `effect`（落地签名，见 `db/transaction.ts`）：

```text
opts.operationContext?: { initialValue, decode } // 可选；tx1 新建时持久化、reclaim 复用首次值
opts.externalEffect?: (ctx, operationContext) => Promise<E> // tx1 提交后、tx2 开启前执行；产出 E 透传给 fn
opts.compensateExternalEffect?: (effect, ctx) => Promise<void>   // tx2 终态(final)失败时 best-effort 拆掉钩子已建的副作用（opt-in，#10）
opts.onFinalFailure?: (tx, error) => Promise<void> // 本次 CAS 落 failed_final 后、同一 PG 事务内追加失败审计
fn: (tx, effect: E) => Promise<R>           // effect 为钩子产出（如 { sha }）；无钩子时 E=undefined
```

- 钩子收 `ctx` 与**经 operation 专属 decoder 验证后的可选 `operationContext`**，不接触完整 begin record。`project.create` 用 context 恢复首次 `project_id/default_volume_id`；publish/revert 提交审核时用它恢复首次冻结的审核基线（§4.2）。这既不泄露 idempotency record 形状，也避免 service 从本次调用闭包误取新身份。
- 泛型 `E` 默认 `undefined`：无 `externalEffect` 的调用（createChapter 等纯 PG 写）签名与行为**完全不变**，`fn` 仍可只声明 `(tx)`，`effect` 为 `undefined`。
- 钩子在 **tx1 已提交之后**执行：保证「先持久化幂等行、再做外部副作用」，崩溃窗口里幂等行已落地（processing），重试可 reclaim。
- 钩子与 tx2 同处一个 `try`：两者任一抛错都走 tx3 `markFailure`（`classifyFailure` 决定 final/retryable），钩子失败时副作用「可能已发生」→ 不删幂等行。
- **失败终态钩子 `onFinalFailure`（opt-in）**：只在 tx3 的 CAS 返回 `marked` 后执行，和 `failed_final` 同事务提交；CAS 发现既有 succeeded / failed_final、retryable 或 replay 均不调用。publish 与 revert 共用单源 `buildContentSafetyAudit` 钩子（#99）追加脱敏 `content_safety.blocked` 审计事件，保证正常重放不重复审计且 ambiguous success 不被误记失败；钩子不得调用 Gitea 等外部系统。
- **补偿钩子 `compensateExternalEffect`（opt-in，回应 #10）**：仅当三者同时满足时，UoW 在 `markFailure` 之后 **best-effort** 调一次补偿器拆掉副作用——① 失败被分类为 **final**（同 key 重放不再跑钩子 → 副作用确定成孤儿）；② 钩子**已成功执行过**（`effectRan` 标志，非钩子自身失败；钩子失败时副作用可能没建/建了一半，留给重试 reclaim）；③ 调用方提供了补偿器。补偿吞错经 `onBackgroundError` 上报，**绝不覆盖**要返回用户的原始业务错误。**retryable 不补偿**——留副作用给同 key 重试复用（createRepo create-or-get / commit content_hash）。补偿是 opt-in：`createProject` 提供（删孤儿仓，§3.4），`publish`/`revert` **不提供**——其 commit 残留按 §3.5-④ 走对账，删历史 commit 既危险又无必要。

### 3.3 失败语义（对齐 §7.3）

| 失败点                                                                      | 时机          | 处理                                                                                                                   |
| --------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 钩子内**预校验**三锁失败（常见：客户端 stale revision/draft/base）          | commit **前** | 抛必带 expected/actual + current 的 `ConflictDomainError(final)`；同 key 重放冻结的 409；**无 Gitea 副作用 → 无孤儿**  |
| 钩子 Gitea 调用抛错（不可用/超时）                                          | commit 中     | `markFailedRetryable`（→ `gitea.unavailable` 503）；**绝不删幂等行**——副作用「可能已发生」                             |
| reused+existing 的 tx2 最终条件失配（#74）                                  | commit **后** | publish 三锁 UPDATE / revert revision 行锁拒绝，返回带 current 的对应 final 409；publish 不清草稿，revert 不返回旧成功 |
| tx2 `publishGitRef` 返回 **null**（WHERE 未命中＝预校验后被**真并发改写**） | commit **后** | 同事务重读章节后抛带 current 的冲突；若全部条件含来源均匹配则 final 500。commit 残留交对账，**同 key 不承诺自愈**                |
| tx2 **抛错**（DB 抖动 / 进程崩溃，PG 状态未变）                             | commit 后     | `markFailedRetryable`；同 key 重试时锁仍匹配 → content_hash 复用 SHA 自愈补登（§3.5-③）                                |
| 重放命中（replay_success/failure）                                          | tx1           | **不执行钩子**，直接回快照（避免重复 commit）                                                                          |

### 3.4 createProject 迁移

`createProject` 把 `gitRepoProvisioner.createRepo` 从 tx2 回调内移到 `externalEffect` 钩子（createRepo 仍 create-or-get 幂等）。#73 补齐此前遗漏的恢复身份：tx1 首次 begin 同步持久化严格 `ProjectCreateOperationContextV1={v:1,project_id,default_volume_id}`；reclaim 必须返回首次 context，钩子只据其中 `project_id` 推导 `gitRepoPath`，tx2 也只用这两个持久化 ID。`resource_id` 在成功时从实际 `ProjectRecord.id` 提取，不再写本次调用未使用的候选 ID。

context 是服务端执行身份，不进入 request_hash，也不接受用户字段；同 key 不同 hash 仍先返回 conflict。历史 retryable/processing 行若 context 为空或损坏，按确定性内部错误 final 500 + 告警，不得重新生成身份后建第二个仓。回归测试覆盖建仓成功后 tx2 失败、建仓已发生但响应丢失、成功 replay 与 final title_conflict 补偿，前三类重试都必须观察到同一 project/default-volume/path。

**孤儿仓补偿（#10）**：钩子建仓后若 tx2 命中 `title_conflict`（**final**），同 key 重放不再跑钩子 → 仓永久孤儿（每个新 Idempotency-Key 的重名尝试泄漏一个）。故 createProject 同时注入 `compensateExternalEffect: () => gitRepoProvisioner.deleteRepo({ gitRepoPath })`，由 UoW 在 final 失败时 best-effort 删仓（§3.2 三条件）。retryable 失败不删——留给同 key 重试 reclaim 复用同仓。`deleteRepo` 幂等：仓不存在（404）视为已达目标。与 publish/revert 的对比：后者**不**注入补偿器，commit 残留交对账（删历史 commit 危险且无必要），建仓孤儿则可安全直接删。

**残留边界（诚实标注）**：补偿是 best-effort——若 `deleteRepo` 自身失败（Gitea 故障）或进程崩溃在 `markFailedFinal` 与 `deleteRepo` 之间，仓仍残留；此时幂等行已 `failed_final`、同 key 重放不再跑钩子，故仓无自动回收，仅靠 `onBackgroundError` 观测。这严格优于修复前（修复前**每次** `title_conflict` 都泄漏；修复后仅「final 冲突 ∩ Gitea 故障」双重故障才泄漏一个空仓、无数据损失、不阻塞用户），M1 可接受。`eventstore-spec §8` 的 Reconciler 只清孤立 commit、不扫孤儿空仓，故彻底闭合需一个孤儿仓对账（列 Gitea org 下 repo vs `projects.git_repo_path` 回收无引用空仓），留 follow-up。

### 3.5 一致性模型与孤儿处理（回应 review #1）

Gitea commit 无法与 PG 事务原子绑定，故**诚实地**界定保证边界（替代「绝不产生孤儿」的空头承诺）：

1. **常见冲突 commit 前拒绝**：钩子在「读草稿」的同一读事务里**预校验**乐观锁（`expectedRevision`/`expectedDraftRevision`/`expectedBaseGitRef` == 当前值）+ 状态前置。stale 客户端在此被携带 current 的 `ConflictDomainError(final)` 拒绝，**尚未触碰 Gitea → 零孤儿**。覆盖绝大多数冲突。
2. **残留窗口分两类**（预校验通过 → commit → tx2 提交之间）：**(a)** 进程崩溃 / DB 抖动（**PG 状态未变**）；**(b)** **真并发写入**（另一次发布在此窗口成功，改了 revision/git_ref → tx2 终校 `null`）。
3. **(a) 自愈收敛**：`draft_content_temp` 在 tx2 失败/崩溃时未被清（tx2 回滚）→ 仍在，PG 锁未被他人改动。同 key 重试（或 TTL 后 reclaim）→ 预校验仍通过 → `getFile` 比对 `content_hash` 命中 → **复用该 commit SHA 不新建** → tx2 成功补登 `chapter_versions` + 事件，`git_ref` 推进。**无重复**。
4. **(b) 不自愈，走冲突 + 对账（回应 review #3）**：`request_hash` 含原 command，`expected*` **不会**自动变成当前值——真并发导致的 tx2 `null`，同 key 重试会在**预校验阶段**变成 stale → 返回 **409 冲突**（用户须 refetch 后以新意图重发），**不承诺同 key 收敛**。窗口里那次已落的 commit 成 `main` 历史中未登记的中间 commit（非 tip、不丢数据），由 `eventstore-spec §8` 月度对账 / git 孤儿清理回收。
5. **M1 现实**：单用户低并发下 (b) 实际 ≈ 0；(a) 是主要残留场景且自愈。

> 关键不变量：**重复永不发生**（content_hash + idempotency_keys 双层）、**数据永不丢**（草稿三层保护 + commit 不可变）；可能出现的是「PG 暂时落后于 Gitea」，由 (a) 重试自愈或 (b) 对账回收抹平——**但不谎称并发冲突也能同 key 自愈**。

---

## 4. publish 跨存储时序（切片 P3 / #22）

下图展示 A.11 的跨存储顺序。#329 在图中的两处三锁检查同时核实 L2 原始依据，分别见 §4.1 和 §4.2。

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
  U -> P : tx2(原子): reused+findByGitRef命中→三锁 clearPublishedDraftIfCurrent\nelse publishGitRef(3锁终校)+insertVersion\n+append chapter.published[+状态迁移]+markSucceeded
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

1. **读与预校验**。在只读短事务内核实租户、项目、活动章节、请求三项版本、状态及 L2 存在性。
   无稿沿用 `chapter.not_found`。#329 要求先核实持久来源，再扫描原文并调用 Gitea。普通发布和无变化重送都适用。
   即使请求比较值全新，历史未知或过期草稿仍不能发布。冲突顺序和错误快照按[接口契约 §7.5](../api/m1-api-contract.md)。
2. `content_hash = sha256(正文)`（`change_size` 改在 commitFile 之后算，见 step 4——commitFile 内部那次 `getFile` 已读到 HEAD 正文，顺带带出其长度 `previousContentLength`，钩子**不再单独读一次 HEAD**，消除双读，code review #9/#10）。
3. `GiteaClient.commitFile`（D3 幂等）返回 `{ sha, reused, previousContentLength }`：
   - `getFile(repoPath, filePath, "main")` → `{ content, blobSha, lastCommitSha }` 或 **`null`（404=文件不存在=首次发布，review #5）**；`lastCommitSha` = contents API 的 `last_commit_sha`（**最后改动本文件的 commit，非 repo 分支 HEAD**——review #4：本项目一仓多文件，HEAD 可能是别章节的 commit）。`previousContentLength` = 这次读到的当前正文长度（首发=`null`），既是 content_hash 幂等判据的副产物、又供钩子算 `change_size`（单次读两用，故无需第二次 HEAD 读）。
   - **首发（null）** → `POST /contents/{path}` **不带 sha（创建文件）** → 新 commit SHA（**P6 真 Gitea 校准**：1.24.6 创建必须 POST；PUT 无 sha 会 422「[SHA]: Required」，PUT 仅用于更新）；
   - 已存在且 `sha256(当前文件正文) === content_hash` → 复用 **`lastCommitSha`**（`reused=true`），**不新建 commit**；
   - 已存在且内容不同 → `PUT /contents/{path}` **带 `blobSha`（更新，文件级乐观锁）** → 新 commit SHA。
   - author = 用户显示名 `<user_id@nm.local>`、committer = `narrative-maestro <noreply@nm.local>`（`git-governance §2`）；Gitea 不可用/超时 → 抛错 → `gitea.unavailable`(503, retryable)。
4. `change_size` = 正文长度 − `previousContentLength`（首发 `previousContentLength=null` → = 正文长度）。**`reused` 时记 `null`**（无变化 / §3.5-③ 自愈复用下 HEAD 已等于新正文，差值退化为 0、并发窗口下则为相对瞬时中间态的无意义值，都不反映真实 delta、会谎报「无变化」；自愈是唯一会落版本事件的 `reused` 路径，真实 delta 在崩溃 commit 落地后已无法从 HEAD 复原，故诚实记 `null`，code review #3）。钩子传给 tx2 的 SHA 始终指向本章节文件的 commit，并区分新建、普通复用和在审版本只读复用（§4.2）。

> `repoPath` 来自 `projects.git_repo_path`（`repos/{project_uuid}`，GiteaClient 据末段映射 org+repo）；`filePath` 见 D8。Gitea 1.24.6 端点（运行实例 swagger + **P6 真 e2e 校准**）：`GET /repos/{owner}/{repo}/contents/{filepath}?ref=main`（返回 `content`(base64)/`sha`(blob)/**`last_commit_sha`**）、`POST /repos/{owner}/{repo}/contents/{filepath}`（**创建**，body 含 `content`(base64)/`message`/`branch`/`author`/`committer`，**不带 sha**；响应 `commit.sha`）、`PUT /repos/{owner}/{repo}/contents/{filepath}`（**更新**，body 同上 **必带 blob `sha`**；响应 `commit.sha`）。注：PUT 无 sha 会 422「[SHA]: Required」——创建必须 POST。

### 4.2 tx2（PG 原子）

publish / revert 必须保持在途审核的 `(chapter_revision, git_ref)` 可解析。
在 `REVIEWING` 下关闭重审时，经既有 Rule/报告门禁后，只能复用当前已登记的在审版本。
Gitea 只读确认本文件 `last_commit_sha` 与章节 `git_ref` 相符且正文与目标相同才走无变化短路。
否则在任何 Gitea 写入前返回 `chapter.edit_not_allowed`（422）。只读命中但 PG 版本缺失属于不变量损坏，
不得走孤儿版本补登。最终事务仍重验原 revision，保留 D10 清草稿与 D13 保留草稿的区别。

在**同一事务**内：

`submit_for_review=true` 时，先只读检查相同作用域的幂等 key 是否已存在；已存在时不读取 current Rule，仍由 begin 权威判定
replay、冲突或 reclaim。不存在时只读构造与章节、expected Rule ID/revision 对应的完整审核基线候选；该提示性检查不代替 begin
锁和唯一约束，并发创建仍由 begin 决定首个快照。新幂等记录在 tx1
与 `processing` 一起保存版本化 `operation_context`，严格绑定操作身份和 `FrozenReviewBasisV1`。候选无法证明时保存明确的无效候选，
首次执行由 Gitea 前资源预检返回原有错误。reclaim 必须复用首个 context，不得覆盖或以 current Rule 重建；因此 Gitea 写入成功、
tx2 回滚后即使 Rule 被 PATCH，原 key 仍以首次基线恢复。旧在途 true 记录缺少或损坏该快照时 fail loud；已结算的 success / final
replay 不依赖 current Rule。升级前已结算的 true 命令仍可按原 key、原请求体精确重放；缺少 Rule 字段的请求只查历史终态，首次执行与未结算的重领均要求完整基线。context 只含操作身份与 Rule/intent，不含正文、prompt、cookie 或密钥。

发布和回退首次执行在 Gitea 前先核实项目与章节可见性，再检查锁值和冻结基线。不可见返回 `chapter.not_found`，不附 `current`。
false 无需快照，但必须在 Gitea 前比较 current Rule 与 latest
ReviewReport basis，未审核的新 revision 以 `review.intent_requires_review` 终止。最终事务再次验证最新报告并对对应 Rule 持有共享行锁至提交，
两种提交意图在最终事务都先锁定可见的归属项目，再依次取得所需的 Rule 锁和章节锁，覆盖普通写入、无变化短路与重试恢复。预检通过后 Rule 已变更时，PG 最终事务拒绝并回滚，已产生的 Gitea commit 按现有孤儿对账处理。
true 的冻结 snapshot 随 effect 进入 tx2，不在外部写后以 current Rule 替换。

0. **无变化短路（D10 / #74 / #175 / #329）**。`reused=true` 且 `findByGitRef(chapterId, sha)` 命中已登记版本时，
   调用 `clearPublishedDraftIfCurrent`，同一 UPDATE 重验三锁和 L2 持久来源，按 D14 清理。清理本身不改主版本或 Git 引用，
   不插版本行、不发 `chapter.published`。失配时不得清理，按下述普通发布相同的顺序返回冲突。未命中既有版本才继续 1–4。
   - **submit_for_review 仍生效（review-P3 收口）**：短路收口 `clearPublishedDraftIfCurrent` 后，若 `submit_for_review===true` **照常执行 step 4 的状态迁移**（`USER_REVIEW|APPROVED → REVIEWING` + `chapter.status_changed`）。同事务追加 `chapter.review_resubmitted(source=author_publish)` 和以它为 cause 的 `review.auto_requested`；不伪造新版本或 `chapter.published`。内容短路本身不自增主行 `revision`，但真实状态迁移仍可推进 revision。
   - **快照 `message` 取值（review-P3 语义澄清）**：短路 / §3.5-③ 自愈复用既有 commit SHA 时，返回的 `ChapterVersionResource.message` 填**当次请求的 `commit_message`**，而非该既有 commit 的真实 git message——故 `sha`（旧 commit）与 `message`（新文案）在「内容未变但改了 commit_message 文案」时可能不一致。这是 M1 取舍：`message` 仅 POST /publish 即时响应展示用，**权威 message 以 `GET /versions`（联 Gitea 按 sha 取）为准**（D5），后者会自我纠正。
1. `publishGitRef` 在同一条 UPDATE 复核主版本、Git 引用、草稿版本及持久来源。命中时更新引用、推进主版本并按 D14 清理。
   两条路径未命中都在同事务重读，依次区分主版本、引用、草稿版本、原始来源。全部匹配仍未命中才报内部错误。
   Git 已写但数据库拒绝时不追加业务事件。以数据库已登记的引用读取，未登记提交交 #37 对账。
2. `insertVersion(...)`——append-only；防御性 git_ref 23505 无可信 committed current，按 final `system.unknown` 500 处理并保留 cause。
3. `eventStore.append({ kind:"chapter.published", entityRef, gitRef: sha, payload:{ git_ref, idempotency_key, commit_message, content_hash, change_size }, traceId })`。
4. `submit_for_review===true` 时：`updateChapterStatus(USER_REVIEW|APPROVED → REVIEWING)` + append `chapter.status_changed`（APPROVED→REVIEWING 仅在编辑器 toggle 开启时合法，否则 `chapter.invalid_transition`），随后 append
   `review.auto_requested(cause_event_id=chapter.published.event_id, review_basis=frozen snapshot)`；任一 append 失败回滚版本最终事务。
5. `markSucceeded`（UoW 完成），快照 = `ChapterVersionResource`（D2）。

tx2 commit 后只把 request ID 通知 AutoReviewCoordinator 降低延迟；通知失败由 startup/periodic scan 恢复，不能回写 publish 失败。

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

- `GET /versions`：`ChapterVersionRepository.listVersions(chapterId, {cursor,limit})`（PG，`created_at desc, sha desc`，source/author/sha/created_at 权威），再向 Gitea 的 commits API 按版本 SHA 取 commit message 拼 `ChapterVersionResource[]`（D5，查询和补查见 §5.1-2）。Gitea 不可用 → `gitea.unavailable`。
- `GET /versions/{sha}`：`getVersion` = `GET /repos/{owner}/{repo}/raw/{filePath}?ref={sha}`（**`ref` 是 query，不是路径段**——review #6）取正文 → `ChapterVersionContentResource`；ref/文件不存在 → `gitea.version_not_found`；Gitea 网络/5xx → `gitea.unavailable`（落地经 `callGitea` 包装，§5.1-3）。正文 > 1e6 字符为 M1 边界外（章节正文极少超；超限 stream/下载留后续，契约 §7.5）。
- `GET /diff?base&head`：**`/compare` 在 1.24.6 仅返回 `{commits,total_commits}`、无 diff 文本（review #6 / D11）**——改为 `getVersion(base)` + `getVersion(head)` 取两版 raw 正文，在 **TS 端**算 unified diff（jsdiff `structuredPatch` 统计增删行 + `createTwoFilesPatch` 出文本）→ `ChapterDiffResource{ diff_unified, stats:{added_lines,removed_lines}, diff_truncated }`；`diff_unified` > 1e6 → 截断 + `diff_truncated=true`（增删行取截断前全量）。任一 sha 不存在 → `gitea.version_not_found`；Gitea 网络/5xx → `gitea.unavailable`。

读路由只校验章节属租户，不走幂等/CSRF（GET）。

### 5.1 P4 落地细化（实现抉择，2026-06-17）

设计意图不变，落地相对 §5 文本有三处细化（同 P3「向运行实例对齐」的范式，记录于此）：

1. **新窄端口 `GitHistoryReader`**（延续 GitRepoProvisioner / GitContentStore 的窄端口哲学，按消费者切分）：
   `listCommits(gitRepoPath, filePath, { ref, limit }): Promise<readonly GitCommitMeta[]>`（`GitCommitMeta = { sha, message }`）。
   GiteaClient 同实例实现三端口交集（`createGiteaClient` 返回 `GitRepoProvisioner & GitContentStore & GitHistoryReader`）。版本读消费 `GitContentStore.getFile`（正文）+ `GitHistoryReader.listCommits`（message）。

2. **listVersions 取 message 的分页锚点与补查**：以 PG `listVersions`（keyset：`created_at desc, git_ref desc`）为**分页权威**（决定本页有哪些版本 + nextCursor）。先以本页首个 SHA 为锚点，调用 `listCommits(ref={首个 git_ref}, limit={页大小+孤儿缓冲})`，避免深页从 `main` 扫描。`limit` 是逻辑上限；Gitea 1.24.6 默认 `MAX_RESPONSE_ITEMS=50`，适配器按固定 `limit=50` 翻 `page=1..n` 后裁到逻辑上限，不能把 60 只发成一页，也不能在第二页改 `limit=10` 造成 offset 重叠。
   版本行按毫秒粒度排序，同毫秒或事务开始顺序与 Git 提交顺序不一致时，页首 SHA 可能不是 Git 历史中最新的 SHA；孤儿 commit 也可能挤占历史窗口。因此只对首次结果中缺失的本页 SHA 追加 `listCommits(ref=sha, limit=1)`，最多并发 4 次，每页额外调用数不超过本页条数（HTTP 上限 50）。仅接收 SHA 与请求相同的结果；ref 不存在或结果不匹配时该项 message 回退空串，网络 / 5xx 沿用 `gitea.unavailable`。每批查询全部结算后才裁决失败，不能遗留后台请求。空页不访问 Gitea；所有 Gitea 查询均在 PG 事务外，分页排序与 cursor 不变。

3. **getVersion 正文复用 `getFile`；diff 在 core 用 jsdiff**：
   - getVersion 正文用既有 `getFile(repoPath, filePath, ref=sha)`（contents API，已实现/已测）而非新开 `/raw/`——两者都取 ref 下正文，复用省一套端点解析；元数据（source/author/created_at）取 PG `findByGitRef`，message 用 `listCommits(ref=sha, limit=1)[0]`。正文与 message 在事务外并发读取，并在两路都 settle 后按既有顺序裁决：正文请求失败优先，其次正文 404=`gitea.version_not_found`，最后才是 message 请求失败；因此正文 404 不会被同时发生的 message 503 覆盖。PG 无该版本行 **或** Gitea 取不到正文（404=null）→ `gitea.version_not_found`。
   - diff 计算落 **core**（`services/chapter-diff.ts`，依赖 `diff`/jsdiff，MIT 零运行时依赖）：`getFile(base)`+`getFile(head)` 两版正文 → `structuredPatch` 算增删行 + unified 文本；`diff_unified > 1e6` 截断并置 `diff_truncated=true`（增删行统计取**截断前**全量，更有用）。任一 sha `getFile` 返 null → `gitea.version_not_found`。
   - 读方法均「短租户事务读 PG（校验章节属租户）→ 事务外调 Gitea → 组装」，**不**在 Gitea HTTP 往返期间持有 PG 连接（同 P1 钩子重构的初衷）。

---

## 6. revert（切片 P5 / #24）+ `chapter.reverted` 事件（D7）

### 6.1 流程

`revert ≠ git reset`（D6）：钩子内 `getVersion(target_sha)` 取目标正文；主 revision 不符时返回带 expected/actual + 当前 `ChapterResource` 的冲突。tx2 `revertGitRef` 返回 null 时同事务重读 current；revision 仍匹配则 final 500。其余 commit、版本登记、事件和草稿不变语义保持原契约。

**revert 的无变化短路**（target 内容 == 当前发布内容，`findByGitRef` 命中）：tx2 先 `lockChapterRevision({chapterId, expectedRevision})`，用 `SELECT ... FOR UPDATE` 建立最终线性化点；匹配才返回既有版本（201），失配返回带 current 的 `chapter.revision_conflict`。内容短路**不**清草稿、不推进主 revision/git_ref、不新增版本或 `chapter.reverted`；提交审核时另按 §6.3 迁移状态并写重审事实。

**关键（回应 review #3 / #4）**：revert **不复用** `publishGitRef`——后者清草稿 + 推 `draft_revision`，会**误删用户未发布草稿**。revert 操作「已发布正文线」，与草稿正交：**保留任何未发布草稿**；**冲突族**只暴露 `chapter.revision_conflict`（+ `chapter.not_found` / `gitea.version_not_found` / `gitea.unavailable`）——**不外露** `draft_revision_conflict` / `git_ref_conflict`（revert 仅主行单锁，区别于 publish 三锁）。`chapter.invalid_transition` 不属冲突族，而是 `submit_for_review` 触发的状态机前置守护（与 publish 共用同一条迁移逻辑）：仅当 `submit_for_review=true` 且当前状态不可迁 `REVIEWING` 时抛，commit 前拒（无孤儿）；契约 `m1-api-contract` §7.5 revert/publish 错误面均已补列（rev-1）。当前 `git_ref` 由 service 内部读取作事件 `from_git_ref` 留痕，不作客户端乐观锁（请求体无 `base_git_ref`）。

revert 同样遵守 D15：true 在取目标正文/Gitea 前冻结 expected Rule/intent snapshot，tx2 在 `chapter.reverted` 与 REVIEWING 后追加
cause-linked auto request；false 但 current Rule basis 尚未被 latest report 审核时在 Gitea 前拒绝。revert 保留 L2 不等于允许
未审核的新创作意图绕过 Reviewer。

`operationType = "chapter.revert"`，同样走 UoW + 钩子 + IdempotentOutcome。

**revert 的 L3 内容安全（#99）**：取到 `target_sha` 目标正文后、任何 Gitea 写（`commitFile`）之前，用 `ContentSafetyService.check(targetContent, "commit")` 过与 publish 同一条 L3 门禁——防黑名单扩充后、或门禁上线前发布过（从未扫描）的旧版本被 revert 重新带回已发布线且无审计。命中抛 `content_safety.revert_blocked`（422 final，≠ publish 的 `content_safety.blocked`：违禁内容在目标历史版本、用户无法"编辑该版本"，前端据此码渲染"改选其他版本 / 从当前正文重编发布"引导）。冻结体结构（含有界快照及其 truncated 标记）、脱敏审计（`content_safety.blocked` 事件，`source=commit`、term 仅留 SHA-256 hash）与 publish 共用单源 `buildContentSafetyAudit`，仅对外 `error_code` 不同。检查落在 `getFile(target)` 之后（需目标正文才能扫描）、`commitFile` 之前，命中零 Gitea 写副作用。

### 6.2 `chapter.reverted` 事件 schema（已定，已改真相源）

2026-06-14 已对齐并更新 `eventstore-spec §4.1` catalog 行 + zod registry（v1）。最终 payload（与 `chapter.published` 同构 + revert 专属）：

| 字段              | 类型         | 说明                                                                |
| ----------------- | ------------ | ------------------------------------------------------------------- |
| `git_ref`         | string       | revert 产生的**新** commit SHA（新 HEAD）                           |
| `target_sha`      | string       | 被恢复的历史 commit SHA                                             |
| `from_git_ref`    | string\|null | 回退前的 `chapters.git_ref`                                         |
| `idempotency_key` | string       | 同 `chapter.published`                                              |
| `commit_message`  | string       | 新 commit message                                                   |
| `content_hash`    | string       | sha256(目标正文)                                                    |
| `change_size`     | number\|null | 正文长度变化（`reused` 自愈复用 → `null`，同 §4.1，code review #3） |

`entity_ref={kind:"chapter",id}`，`actor_type="user"`，`gitRef` 列填新 SHA。旧 catalog 的 `to_git_ref`/`reason`/`previous_revision`/`next_revision` 已废弃（无消费者 → 非破坏性变更）。

### 6.3 P5 落地细化（实现抉择，2026-06-17）

设计意图不变，落地相对 §6 文本有几处细化（同 P3/P4「向运行实例对齐」范式）：

1. **新增 `revertGitRef`（repo-contract §6.3）**：仅校主行 `expectedRevision`、set `git_ref`+内部自增 `revision`、**不碰** `draft_content_temp`/`draft_revision`。返 null → service 抛 `chapter.revision_conflict`（revert 唯一冲突类）。
2. **`applySubmitForReview` 提到模块级**：publish 与 revert 两条写链共用同一份 `submit_for_review → REVIEWING` 迁移逻辑（含 `chapter.invalid_transition` 守护 + `chapter.status_changed` append），单源避免任一分支漏迁移；publish 原内联闭包同步重构为调用它（行为等价，回归由既有 publish 用例守护）。
3. **revert 复用既有端口**：取目标正文用 `GitContentStore.getFile(ref=target_sha)`、重提用 `commitFile`（content_hash 幂等复用语义同 §4.1）——不新开端点；**不依赖** `GitHistoryReader`（revert 不取 commit message）。
4. **无变化短路（target 内容 == 当前 HEAD）**：`reused=true` 且 `findByGitRef` 命中 → `lockChapterRevision(expectedRevision)` 持行锁重验预条件后才返回既有版本（201）；不匹配返回 revision 409。匹配路径**不**清草稿、不推进主 revision/git_ref、不新增版本或 `chapter.reverted`；`submit_for_review=true` 时同事务迁 REVIEWING，追加 `chapter.status_changed`、`chapter.review_resubmitted(source=chapter_revert)` 和以重审事实为 cause 的 `review.auto_requested`。内容短路本身不增主 revision，真实状态迁移仍可增 revision。
5. **崩溃自愈 fall-through（§3.5-③）**：`reused=true` 但**无**版本行（commit 成功但上次 tx2 回滚的残留）→ 落 `revertGitRef`+`insertVersion(source=revert)`+`chapter.reverted` 补登；草稿仍不动。
6. **`insertVersion` 唯一冲突 fail closed**：23505 在主行锁后正确运行下不可达，且事务将回滚，无法提供真实 committed current；按 final `system.unknown` 500 处理，不伪装成 revision/git-ref 409。
7. **结果类型复用 `ChapterPublishResult`**：revert 出参与 publish 同形（`{chapter, version, commitMessage}` → `ChapterVersionResource`），共用同一 `toChapterVersionSnapshot` 注入；名称沿用不改（已 ship + 被引用），JSDoc 标注 publish/revert 共用。

> 对抗复核（Workflow 4 视角 × 对抗验证，10 agent）：6 finding → 确认 3 / 剔除 3。确认项全部收口——cov-2 补 revert 自愈 fall-through 真 PG 用例（验复用 SHA + source=revert + 保草稿）/ cov-1 补 revert+submit_for_review 非法迁移用例 / rev-1 补 §7.5 revert+publish 错误面 `chapter.invalid_transition`。剔除项（revert-1 与 rev-1 同源、cov-3 负向断言冗余、cov-4 短路 source 误写已被 DB 唯一约束+零事件断言双拦截）已验证无害，cov-4 的 source 断言顺手折进加固。

---

## 7. 状态前置与错误码

- **状态前置**：publish 默认不改 `status`（只 `submit_for_review=true` 触发迁移）。M1 publish 入口对齐 `m1-api-contract`：草稿编辑入口仅 `USER_REVIEW`/`APPROVED`（编辑器 toggle）；service 校验后再调 repo。
- **内容安全顺序**：先在只读短事务完成资源可见性、三把乐观锁、`submit_for_review` 状态、草稿存在性和持久来源校验；随后对权威 `draft_content_temp` 以 source=`commit` 扫描。命中时不调用 Gitea，UoW 在同一失败事务原子写 `failed_final` 快照与脱敏 `content_safety.blocked` 事件；首次响应和 replay 返回同一 `blocked_terms_truncated + blocked_terms`。只有扫描通过才计算正文 hash 并进入 Gitea commit。
- 已有草稿来源未知或已变化时返回 `409 chapter.draft_base_conflict`，见[API 契约](../api/m1-api-contract.md) §7.5。
- **既有错误码**：`chapter.not_found`、`chapter.revision_conflict`/`draft_revision_conflict`/`git_ref_conflict`(409)、`content_safety.blocked`(422)、`gitea.unavailable`(503)、`gitea.version_not_found`(404)。
- DomainError → AppError 经全局 `onError` 翻译（沿用「Hono 子 app 抛错父中间件 catch 不到」的修法）。

---

## 8. 测试矩阵（切片 P6 / #25，真 Gitea 已 `pnpm gitea:init` 就绪）

| 类别           | 用例                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 幸福路径       | create project(建仓)→create chapter→saveDraft→publish→versions/diff→revert                                                                                                                                |
| 幂等重放       | 同 `Idempotency-Key` 重发 publish：不新增 commit/版本行（content_hash 复用 SHA），回 201 原快照                                                                                                           |
| 无变化发布     | 草稿内容 == 当前发布版本 → `findByGitRef` 命中 → 不新增版本或 published 事件，但**草稿被清 + `has_unpublished_draft` 变 false**；提交审核时另写重审事实，SHA = 本文件 `last_commit_sha`，状态 201 |
| 首次发布       | 文件不存在 → `getFile` 404 → 创建文件分支（review #5）                                                                                                                                                    |
| 崩溃自愈 (a)   | commit 成功但 tx2 **抛错**（PG 未变）→ `failed_retryable` → 同 key 重试预校验仍过 → content_hash 复用 SHA 补登版本行 + 事件（§3.5-③），不留重复                                                           |
| 真并发冲突 (b) | 窗口内另一发布成功 → tx2 `publishGitRef` 返回 null → **409 final**，残留 commit 交对账；同 key 重试在预校验阶段返 409（**不自愈**，review #3）                                                            |
| 无变化并发窗口 | fake Gitea barrier 卡在 effect 完成、tx2 前：并发推进主线后，publish 三锁拒绝且草稿不清；revert revision 锁拒绝，不组合当前 chapter + 旧 version 返回成功                                                 |
| 来源失配（#329） | 两种 publish 分别验证预检失败零 Git 写入，最终事务拒绝保留新草稿及来源。审核仅推进主版本、回退换版、历史来源未知均需覆盖。 |
| 冲突           | publish 依次为 revision、git_ref、draft_revision、draft_base 四类 409（commit 前预校验拒，无孤儿）；revert：仅 revision_conflict；跨租户 404                                                                                  |
| 边界           | diff 超 1e6 截断；revert 到不存在 SHA → `gitea.version_not_found`                                                                                                                                         |
| revert 保草稿  | 有未发布草稿时 revert：草稿 `draft_content_temp`/`draft_revision` 不变（review #3）                                                                                                                       |
| 版本 SHA 语义  | 一仓多文件：另一章节刚 commit 后，本章节无变化发布/登记的 SHA 仍指向**本文件** commit，非他章 HEAD（review #4）                                                                                           |
| 最大版本页     | 50 个登记版本之间夹至少 1 个孤儿 commit：逻辑 `limit=60` 跨 Gitea 的 50 条物理页补全全部 message；正文 404 与 message 失败并发时仍返回 `gitea.version_not_found`（#87）                                   |

### 8.1 P6 落地结论（2026-06-18）

新建 `tests/db-integration/chapter-publish-e2e.test.ts`：真 Gitea 1.24.6 + 真 PG，5 用例覆盖①幸福路径全链路（create项目建仓→章节→草稿→publish→versions→getVersion→diff→revert）②幂等重放③无变化发布④崩溃自愈⑤冲突+跨租户。门控 `describe.skipIf(无 GITEA_ADMIN_TOKEN)`（CI 无 token 整组 skip，`pnpm test:db` 仍绿）+ beforeAll 探测不可达即抛错；每用例建真仓 `nm-platform/{projectId}`，afterAll best-effort 删仓。

**P6 抓到并修复 2 个 fake-vs-真 Gitea 差异**（前 5 片用内存 fake 掩盖）：

1. **创建必须 POST，非 PUT**：Gitea 1.24.6 `PUT /contents` 无 `sha` 返 422「[SHA]: Required」（PUT 语义＝改已存在文件、必带 blob sha）。`commitFile` 创建路径改 `current===null ? POST : PUT`；真相源 §2 D3 / §4.1 step3 + 端点清单 / `eventstore-spec` §8.3 已同步校准。
2. **commit message 尾换行**：git 存储在 message 末尾追加 `\n`，Gitea API 原样返回；`listCommits` 映射加 `trimEnd()` 在适配器边界归一化（与提交时 round-trip 一致，不泄漏 git 存储 artifact 到 wire）。

**#87 最大页回归（2026-07-18）**：补充确定性 HTTP 适配器测试（服务端强制每页 50，逻辑 `limit=60` 必须发 `page=1/2` 且固定页宽）、真 PG 服务测试（50 登记版本 + 1 孤儿）及真 Gitea/PG 等价场景；同时锁定 `getVersion` 两路并发启动与正文 404 的错误优先级。

**对抗复核**（Workflow 3 视角 × 对抗验证，11 agent）：8 finding → 确认 2（P6-1 真相源动词漂移已全量校准 / P6-2 `parseGitea` 标签随 method 动态化）/ 剔除 6（blobSha 乐观锁失配统一塌缩为 `gitea.unavailable` 非冲突、createRepo 409 自 Gitea 1.8.0 文档级稳定 + unit 已覆盖、空正文/深分页/SHA-256/beforeAll 泄漏均 M1 不可达或已注释）。门禁 `pnpm verify` 147 + `pnpm test:db` 95（含 5 e2e）全绿。**A.11 publish 链 P1–P6 全闭环。**

---

### 8.2 M1 独立送审与换定稿

前文描述旧发布与回退。新增留历史和送审分别保留准确原件，不调用旧发布。决定权、原件、顺序及错误见[接口 §10.4](../api/m1-api-contract.md)，读取共用[当前定稿判据](../../frontend/editor-and-author-mode.md)。已有有效定稿，旧命令可能替换它却无法证明本次明确选择时，外部写入前拒绝。

1. 在同一作品内串行裁决目录顺序和批准。外写前与最终事务分别核对原章、目标正文、原始依据、版本和决定。内容安全、幂等与租户隔离均保留。只改显示号不影响决定。不得持数据库锁等待文件服务或模型。
2. 文件先写而数据库未决，当前读仍用已提交的明确版本。文件头不是批准证据。无法核对外部副作用时保留旧决定与手稿，暂停冲突写入。最终事务重查全部有效前序和作者选择。缺口保留手稿、旧决定及原审核。若批准先于插章，保留已有批准并列出受影响范围。
3. 直接定稿或审后批准最终原子写入准确正式版及作者决定，并按选择停止指定的旧审核。只清精确匹配的工作稿，保留后写稿和原始依据。报告、版本和决定分别核实。读取的文件相同也不能让恢复产生的新版本继承批准。

## 9. 关联文档

- `../data/eventstore-spec.md §8` — 跨存储一致性流程（publish 权威）+ §4.1 事件目录（`chapter.reverted` 已对齐）
- `../data/repository-and-transaction-contract.md §6.3 / §7.3 / §8.3` — `publishGitRef` 三锁 + 新增 `revertGitRef`（仅主行锁、不碰草稿）+ 跨存储写事务编排
- `../../cross-cutting/git-governance.md` — commit/tag/author 规约
- `../api/m1-api-contract.md §7.5 / §8.4` — publish/versions/diff/revert 端点与 DTO
- GitHub：父 #16；切片 #20(P1) #21(P2) #22(P3) #23(P4) #24(P5) #25(P6)
