<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《W+ 并发与一致性方案》的设计内容、约束与维护边界。
-->

# W+ 并发与一致性方案

> 横切关注点 | 真相源 | 与 `../architecture.md §8.8` 顶层指针 + `../frontend/editor-and-author-mode.md`（多 tab 冲突 UI）联动
>
> Phase 1 不做多人协作，但同一作者多设备 / 多浏览器 tab / 多端 SSE 连接的并发场景必然存在。本文档定义 Phase 1 的并发一致性策略——**W+ 方案**：章节正文走 git fast-forward；结构化字段走 PG 行级乐观锁 + 字段级 PATCH。

---

## 并发与一致性约束（W+ 方案）

Phase 1 不做多人协作，但同一作者多设备 / 多浏览器 tab / 多端 SSE 连接的并发场景必然存在（典型：用户 PC 写作中暂停，移动端看审核报告并恢复推进；或一个 tab 触发流式生成，另一 tab 改大纲）。本节定义 Phase 1 的并发一致性策略——**W+ 方案**：章节正文走 git fast-forward，结构化字段走 PG 行级乐观锁 + 字段级 PATCH。

### 1. 数据分层与并发机制

| 数据类型 | 存储 | 并发机制 |
|---|---|---|
| **章节正文（已发布版本）** | Gitea 仓库 | git fast-forward 拒绝：提交时带 base SHA，与最新不一致即 409 |
| **章节正文（编辑中草稿）** | `chapters.draft_content_temp` 字段 + 前端 localStorage | 三层保护（L1 localStorage / L2 服务端草稿字段 / L3 用户主动 commit），同分区同章独占，跨设备由服务端比较三项版本与原始基线。详见[编辑器设计](../frontend/editor-and-author-mode.md) |
| **章节元数据 / 大纲 / 细纲 / 叙事线** | PostgreSQL（`chapters` / `outlines` / `rules` / `plotlines`） | 行级乐观锁：4 张表加 `revision: int`，`UPDATE WHERE revision = ?`，冲突返回 409 |
| **`DRAFTING.streaming` 期间的章节** | Valkey 短租约 + PG/Git fence | 进入 streaming 前 `SET nm:v1:lease:chapter-stream:{tenant_id}:{chapter_id} <owner_token> NX PX 30000`，10s 滚动续期；防止多端同时触发 LLM 生成，最终写仍由 PG revision + Git expected base 保护 |
| **Director 主 conversation / 阶段推进** | Valkey 可续租协调 + PG conversation CAS | `director.message.create` 与 `project.stage.advance` 争用同一 conversation lease；消息 `revision + last_message_id` 与 project status 是迟到 holder 的持久化 fence |
| **图谱实体（characters / plot_events / foreshadowings 等）** | PostgreSQL | **Phase 1 不加 revision**——图谱完全只读，不接受用户手动编辑（§6.0 派生性原则），无用户级并发；GraphBuilder 的 pending 机制（§6.6）覆盖机器抽取层的并发 |
| **#348 角色独占（M1b 已确认设计）** | PostgreSQL | [作品级审核互斥](../backend/data/repository-and-transaction-contract.md#作品级审核互斥)用短事务登记和释放持有者。与实体编辑、工作稿保存和操作幂等分开。 |

### 2. Streaming 短租约契约（#103）

#### 2.1 Key、所有权与原子操作

- key 固定为 `nm:v1:lease:chapter-stream:{tenant_id}:{chapter_id}`。`chapter_id` 虽全局唯一，仍带
  `tenant_id` 作为 Valkey 无 RLS 时的命名空间纵深；环境隔离由每个部署独立的 `VALKEY_URL` 保证。
- value 是每次 acquire 新生成的 UUIDv7 **owner token**。它只用于 `renew/release` 的 compare-and-set
  所有权校验，不称为 fencing token：随机 UUID 不单调，PG / Gitea 也不消费它，不能阻止已经过期的旧持有者写入。
- acquire 使用 `SET key token NX PX 30000`；renew / release 分别用单条 Lua 脚本执行
  `GET == token ? PEXPIRE : false` 与 `GET == token ? DEL : no-op`。禁止 `GET` 后分两条命令操作。
- TTL 30s、续租周期 10s 是 M1 常量单源，不进入 env。压测若证明需调参，先改本真相源；避免不同实例因
  环境变量漂移而对同一租约使用不同心跳口径。

#### 2.2 失败、断连与最终一致性

- acquire 争用返回 `chapter.streaming_locked` / 423；Valkey 不可达或命令失败必须 fail-closed，建连阶段返回
  `system.dependency_unavailable` / 503，`params.dependency='coordination'`，日志记录真实 Valkey 错误。
- renew 返回“已非持有者”或抛依赖错误时，Writer 任务必须立刻 abort provider、停止 commit / 状态推进，并把
  已进入的章节收敛到 `DRAFTING.paused`；已连接 SSE 分别发送 `writer.lease_lost` 或
  `system.dependency_unavailable` error 后以 `done.failed` 结束。续租任务不得重入，timer 在所有终态清理并等待收敛。
- 浏览器断开只 detach 下游 SSE，不取消后台任务、不释放租约；后台继续续租、计量和落盘。正常成功、失败或任务级
  取消收敛后主动 release；进程崩溃 / 网络分区时依靠 TTL 自动回收。
- TTL 只回收 Valkey key，不会自动改 PostgreSQL 的 `DRAFTING.streaming`。新 `chapter.generate` 操作若成功 acquire
  到同章已不存在的租约，可把残留 streaming 判为 orphan，并在同一 PG 事务审计
  `streaming → paused(reason=lease_expired) → streaming(new task_id)`；有活租约或无法确认协调依赖时禁止恢复。
- release 失败不回滚已经提交的成功业务事务：记录 error，由 TTL 回收。成功 `done` 必须在章节事务提交后发送，
  release 可在其前尽力执行，但不能把“最多再锁 30s”误报成正文生成失败。
- owner token 不是最终写入护栏。PG `revision` CAS 与 Gitea base SHA / fast-forward 仍是落盘一致性的最后防线；
  #101 在不可逆写入前必须再次确认租约仍由本任务持有，并让 Gitea 写显式携带任务开始时捕获的 expected base
  git ref；适配器不得改用提交瞬间刚读到的新 base 偷偷覆盖。这样即使进程暂停超过 TTL，迟到旧持有者也只会
  留下可识别冲突 / 孤儿，不会把租约当成覆盖保护的唯一依据。

#### 2.3 Valkey 淘汰策略

租约必须带 TTL 才能在崩溃后回收，因此不能靠“锁 key 不设 TTL”躲避 `volatile-*` 淘汰。共享 Valkey 在 M1 使用
`maxmemory-policy noeviction`：已存在租约不得因内存压力提前消失；达到内存上限时新写显式失败，再由不同调用场景
分别执行 fail-closed（租约）或有日志的降级（限流）。所有临时 key 自身仍必须设置业务 TTL，防止内存只增不减。

#### 2.4 Director 主 turn 与 stage advance（#129）

- key 固定为 `nm:v1:lease:director-main:{tenant_id}:{conversation_id}`；M1 每项目只有一条持久主 conversation，
  `director.message.create` 与 `project.stage.advance` 必须使用同一个 key，不能各建一把锁后互相穿透。租约继续复用
  TTL 30s / 续租 10s 与 owner-token compare-and-renew/release 原语。
- 相同幂等 key 尚在 processing 时由 PG idempotency 先返回 `request.idempotency_in_progress`；不同 key 争用活 lease
  返回 `director.turn_in_progress`。Director 消息入口冲突时 user message 未落库；stage advance 冲突时项目未推进。
  两种 `turn_in_progress` 都写 `failed_retryable`，允许用户在 refetch 后以同 key 和首次冻结身份显式 reclaim；不得自动
  重试，也不得另造 client message / task / user decision ID。
  Valkey 不可达统一 fail-closed 为 `system.dependency_unavailable(params.dependency='coordination')`。
- owner token 仍不是 fencing token。user message 提交时推进 `conversations.revision` 并成为
  `last_message_id`；但在推进前必须于持有 lease 的事务内重新锁定 project/conversation 并确认项目仍为
  `INSPIRATION`，防止早期校验后 stage 已先提交却留下孤立 user。Director reply 最终事务必须 CAS
  `revision == anchor.sequence AND last_message_id == anchor.id`，并复核 `projects.status == INSPIRATION`。任一不符返回
  `director.turn_superseded`，不插入回复。stage advance 在持有同一 lease 后锁 project/conversation，再复核至少一组以
  `task_id + reply_to_message_id` 关联的成功消息对。
- renew 判定失权时，受管 Director task 触发内部取消并停止任何业务写；若 provider 已产生费用，能取得的 terminal
  usage 仍须真实记账。即使 provider 不响应取消而迟到返回，上述 PG CAS 仍会拒绝它。协调依赖错误与 owner 丢失必须
  收敛 task/idempotency、清理 timer 并 await 后台 Promise，不允许裸 fire-and-forget。
- 浏览器 abort 只 detach HTTP waiter，不触发上述任务取消或 release；后台继续续租到成功/失败终态。正常终态由原
  holder compare-and-release，release 失败只记录并交 TTL 回收，不能回滚已提交消息或阶段推进。

#### 2.5 Director ephemeral side turn（#137）

- side turn 使用独立 key `nm:v1:lease:director-side:{tenant_id}:{side_thread_id}`，绝不获取
  `nm:v1:lease:director-main:*`。因此主 turn、stage advance 与 side query 可以真实并行；任何一条车道的 acquire、renew、
  abort 或 release 都不得操作另一条车道的 key/AbortController/task registry。
- M1 继续使用 TTL 30s / renew 10s 的 owner-token CAS 原语，但 renew Lua 还必须同时验证 side state 仍 open、
  `active_turn.owner_token/task_id/expected_revision` 完全匹配。显式 close 删除正文并使 lease 失权；同实例由 task registry
  立即 abort，跨实例最迟下一轮 renew abort。Valkey connection epoch 变化与主 lease 一样使旧 handle 永久失效。
- side 内串行由“open pointer + state.active_turn + attempt lease”三层原子检查建立：第二条 side create 返回
  `director.side_thread_already_open`；不同 message 争用 active turn 返回 `director.side_thread_turn_in_progress`；相同
  logical operation processing 返回 `request.idempotency_in_progress`。它们都不得写半条 side message、启动第二个 task
  或触发 provider。
- side 的最终 fence 在 Valkey，不在 PG：只有 owner token、active task、expected `side_thread.revision` 与 state open
  同时匹配，Lua 才能一次发布完整 user/director pair 并 `revision + 1`。owner token 在这里可以 fence 唯一的 ephemeral
  result store，但不能授权任何 PostgreSQL 业务写；conversation/project/Brief 仍完全不可写。
- HTTP abort 只 detach waiter；DELETE、TTL/owner 丢失、Valkey unavailable 与 service shutdown 才取消 execution。
  Service close 必须停止接单，向所有 side task 发 cancel，等待 provider/usage/task audit 收敛与 renewal Promise settle，
  再关闭共享 Valkey client。API 非正常崩溃留下的 active operation 在 lease 到期后的下一次访问中被原子识别为 orphan，
  旧 task 先补 `agent.task_abandoned`/failed audit，再允许同 logical message 以新 task ID 显式 retry；不得自动重发 provider。

### 3. 字段级 PATCH

结构化字段（4 张表）走 PATCH 接口，行级 revision 仅检查"行有没有被改过"，**不限制并发改同行的不同字段**：

- 请求：`PATCH /outlines/{id}` body: `{ revision: 12, fields: { title: "新标题" } }`
- 服务端 revision = 12 → UPDATE 成功，revision → 13，返回新 revision
- 服务端 revision ≠ 12 → 409 Conflict + 服务端当前 revision + 当前完整行内容

实际效果：tab A 改 plotline 的 `description` + tab B 改 plotline 的 `type`，先提交者成功；后提交者收到 409，需要弹窗对比合并。**"同行不同字段"也会触发冲突**——这是 W+ 与飞书级 OT/CRDT 的明确差距，留 Phase 2 演进。

**Outline M1 特化（#178）**：create/delete 是带持久 Idempotency-Key 的显式命令，PATCH 只靠行 revision。根层 create
锁 Project，子层 create 与 leaf delete 锁同一 parent/target 行，使“检查无 child 后删除”和“并发新增 child”串行；
数据库再用复合 parent FK 与包含 NULL 根层的 sibling order unique 兜底。M1 不允许 reparent，`order_index` 只是可重编号
排序键；未来 move/reorder 新增原子命令与必要的 structure revision，不改写现有 PATCH 语义。

**Rule author intent / auto-review 特化**：编辑器侧栏更新 `hook_design.author_intents` 仍走整行 Rule revision CAS，409
reload-only；保存成功前不能进入审核基线。进入 REVIEWING 的最终事务冻结完整 Rule snapshot 到 `review.auto_requested`，后续
Rule PATCH 不改旧 request。多个 coordinator / wake 使用 `chapter.review:<request_event_id>` 同一 PG idempotency identity，只有
一个进入 provider；成功 report 或 final auto failure 以 cause_event_id 对 request first-wins settlement，不能双终态。

**同章写入与审核决定（M1.C.07 D1）**。同一浏览器存储分区只允许一个持有者。以租户、用户、项目和章节的规范 ID
组成稳定锁名，禁止加入页面、登录代次或版本号。使用 [Web Locks 独占请求](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request)
并在不可用时保持只读。禁止强抢、按时间推定失效或用 [localStorage 先读后写](https://html.spec.whatwg.org/multipage/webstorage.html)模拟互斥。

- 编辑期连续持锁，保存、丢弃、冲突写入、发布、回退、侧栏保存、审核决定及本地清理都核验同一持有资格。
  独立命令短期取锁并重读后才可提交。已持有的页面直接复用，不能等待自己的锁。只读展示不申请写锁。
- 交接先停写、保全最新副本并处理在途结果，再释放。接手须显式操作并重新核实身份、权限、正文、报告及相关草稿。
  旧响应不能更新新持有者的副本。结果未知只按各命令的原身份对账。认证切换不等待章节锁。
- 同分区用两个真实页面证明第二页零写，独立分区用两个会话证明服务端竞争。两项分别验收。

**跨设备与纯状态变化（D2、#329）**。服务端不信任浏览器锁。保存比较章节 revision、Git 引用、草稿 revision
以及有稿时的原始依据。决定、回退均保留原稿。仅 revision 改变也须重新确认。发布前和最终写入均核对来源。
显式丢弃仍只按所见草稿版本和幂等键处理。详见[事务契约](../backend/data/repository-and-transaction-contract.md)。
本机工作稿与发布备份独立，启动与清理按[恢复矩阵](../frontend/editor-and-author-mode.md)执行。

### 4. 冲突处理 UI

乐观锁冲突返回[接口约定的最小快照](../backend/api/m1-api-contract.md)。草稿冲突后重新读取当前章节和草稿，禁止只替换版本号重试。

不同资源不能复用一套“通用覆盖”动作：

- **Outline / Rule（M1 reload-only）**：左侧保留本次本地表单快照，右侧显示 `current`；旧 revision 的保存入口立即禁用，
  不自动 retry，也不把旧 payload 换成 current revision。用户可以查看/复制本地值；明确加载 current 后才恢复编辑，再手工重做
  并提交新 PATCH。M1 不提供一键覆盖、自动 rebase/merge、三方 diff 或持久化冲突草稿。
- **章节 L2 草稿**：明确确认所选正文 / 接受服务端 / 稍后处理，并受 chapter/git/draft
  三项围栏约束；正文数据安全要求高于结构字段，不能被 reload-only 静默丢弃。
- **章节 L3 git ref**：提示先读取最新版本 / diff 后重新发布，不把 fast-forward 失败降级为通用覆盖按钮。

### 5. EventStore 与 revision 的关系

除 #19 单独跟踪的 L2 草稿保存外，结构化资源写入与新增章节版本按约定写 EventStore 事件（按 `eventstore-spec.md §5` 命名规范：`chapter.metadata_updated` / `outline.node_updated` / `plotline.updated` / `rules.updated`），payload 携带 `before_revision` 与 `after_revision`，为冲突追溯提供完整证据链。

### 6. Phase 2 演进

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 字段级 OT/CRDT（同字段并发不冲突） | Yjs / ShareDB 重写编辑器 | revision 字段保留作 fallback；EventStore 已记录字段级事件 |
| 多人实时协作（Presence + 协同光标） | WebSocket 双向通道 + Y.Awareness | sticky session 已支持单实例稳定连接 |
| Outline 跨 parent 拖拽 / 批量重排 | 专用 move/reorder 命令 + source/target sibling 锁；多人高频时可加 structure_revision | 规范化 parent/order 行、稳定 UUID、soft delete 与 `outline.node_moved` 已预留；M1 PATCH 语义不变 |
| 图谱实体并发控制 | 高频字段加 revision | 数据模型已就位 |
| 离线编辑同步 | CRDT 天然支持 | 字段级 PATCH 接口已存在 |



## 关联文档

- `../architecture.md §8.8` — 架构级摘要指针
- `../frontend/editor-and-author-mode.md` — 多 tab 冲突 UI（本节 §4 在前端的具体实现）
- `../backend/data/data-model.md` — chapters / outlines / rules / plotlines 4 张表 revision 字段
- `../archive/progress.md` — 2026-04-27 P0-1 W+ 方案决议
