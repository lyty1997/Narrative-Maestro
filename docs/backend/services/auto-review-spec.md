<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义 M1 自动审核协调、作者创作意图、冻结审核基线与故障恢复边界。
-->

# M1 自动审核与作者创作意图

> 后端服务层 | 真相源 | 与 `../api/m1-api-contract.md §7.5`、`../agents/reviewer-spec.md`、
> `../data/eventstore-spec.md §4.4`、`../../frontend/editor-and-author-mode.md` 联动
>
> 实现树：#183 tracker；#182/#184 设计，#181 frozen basis；#186 后端 tracker 下挂 #252 trigger、#253 dispatch、
> #254 settlement/projection、#255 coordinator runtime；#188/#187 前端；GraphBuilder 后续 #185

## 1. 定位

旧式生成送审链不要求用户再次点击“开始审核”。Writer 直接生成正式版，或作者 publish / revert 并选择重新审核后，系统必须在浏览器
断开、页面关闭、进程重启和重复唤醒下，自动把**精确的正文 + Rule + 作者创作意图快照**交给 Reviewer，并至多形成一份当前
审核报告。

本设计同时解决作者临时加入悬念、伏笔或情节调整的问题：作者在章节编辑器内先更新“本章创作意图”，Reviewer 将其视为
用户明确授权的当前章计划，而不是拿一份陈旧细纲机械判偏离。创作意图不是质量豁免，Reviewer 仍检查硬冲突与执行质量。

M1 使用 EventStore durable intent + 现有 PostgreSQL idempotency 实现专用 `AutoReviewCoordinator`，不提前实现 #153 的通用
Managed Agent Jobs、queue API 或多业务 Artifact 平台。作者从工作稿独立送审、取消指定审核、恢复终局失败时以 §11 为准。该路径保留准确受审原件，按请求记录检查进度。

## 2. 主要不变量

1. **自动触发**：新写链每次真实、成功地进入 `REVIEWING`，同一事务必须产生一个 `review.auto_requested`；没有 durable request 就
   不能宣称已安排审核。
2. **冻结基线**：一次 request 完整冻结 chapter revision/git ref、Rule snapshot 与 author intent IDs；Coordinator / Reviewer
   不得执行时重读一版当前 Rule 后冒充原审核输入。
3. **至多一个结果**：`review.auto_requested.event_id` 唯一派生 `chapter.review:<event_id>`；重复 wake、多 tab、多实例和进程恢复
   只能 reclaim/replay 同一 Reviewer task/report。
4. **浏览器非所有者**：React 不触发正常审核，也不生成 review key；关页、停止 Writer SSE 或没有任何在线浏览器都不影响审核。
5. **失败可见且有界。** 仅在 §6.2 和 §11 的执行权、授权和费用条件均满足时恢复。最终失败产生稳定事实，章节详情可回读。
6. **状态所有权不变**：Reviewer 成功仍只迁 `REVIEWING → USER_REVIEW`；conclusion 仍不能代替用户选择
   `APPROVED / REVISING / BLOCKED`。

## 3. 作者创作意图

### 3.1 Rule 内保留字段

M1 不新增通用“变更申请”表；在 `RuleResource.hook_design` 中保留强类型 `author_intents`：

```typescript
type AuthorIntentKind =
  | "suspense"
  | "foreshadowing_setup"
  | "foreshadowing_reinforce"
  | "foreshadowing_payoff"
  | "plot_adjustment"
  | "character_change";

interface AuthorIntent {
  id: UUIDv7;
  kind: AuthorIntentKind;
  summary: string; // trim 后 1..500 字符
  related_outline_id?: UUIDv7;
  expected_payoff_chapter?: number; // 1..100000；仅 suspense / foreshadowing_* 可带
}

interface HookDesign {
  // 既有受控 hook 字段继续保留
  author_intents?: AuthorIntent[]; // 最多 20 条；id 不重复
  [otherControlledKey: string]: unknown;
}
```

`author_intents` 内部对象严格拒绝未知字段、NUL、重复 ID 与越界值；`hook_design` 其它既有受控 key 保持兼容。提供
`related_outline_id` 时，RuleService 必须校验同 tenant/project 且 active，否则按 `outline.not_found` 拒绝。新增、修改、删除
任一 intent 都是普通 Rule PATCH：受当前 Rule revision 保护，写 `rules.updated`，409 继续走 reload-only。
PATCH 的完整 `hook_design` 先严格校验但不提前改写历史值；与当前 revision 中对象逐字段相同的既有 intent 原样保留，
新增或实际修改的 intent 才按入站规则 trim summary。create 仍规范化所有 intent。服务端与客户端用相同规则确定保存目标，
其它 hook key 仍是完整替换，不能静默合并或擦除字段。

### 3.2 编辑器快捷入口

章节编辑器提供“本章创作意图”侧栏，直接读取/更新章节绑定的 Rule，不要求作者离开当前正文页面。保存意图与 L1/L2 正文保存
是两个独立事务：Rule PATCH 成功才显示“意图已更新”；失败不得把本地 intent 当成服务端审核基线。

作者可以先写正文再补意图，也可以先补意图再写正文。publish / revert 发起重新审核前必须 refetch Rule；如果当前 Rule revision
已不同于最新 ReviewReport 的 `reviewed_rule_revision`，`submit_for_review=false` 返回
`review.intent_requires_review`(422)，前端强制开启重审。Rule 未变化时，普通文字微调仍可由用户明确关闭重审。

### 3.3 Reviewer 解释规则

冻结的 author intent 是“用户声明本章有意发生的变化”，不是放弃约束：

- Reviewer 不得仅以“旧 Outline / 旧细纲未出现”为由把声明过的悬念、伏笔或调整判为错误；
- 仍检查世界规则、人物动机、因果连续性、伏笔 setup/payoff 关系与正文是否真正执行该 intent；
- 需要同步上游时可以在报告中建议更新 Outline / Rule / 图谱，但不能自动把章节写成 BLOCKED；
- M1 审核通过后 intent 留在 Rule 与审计事实中。将已批准 intent 提升为正式 foreshadowing / plotline 图谱事实属于
  GraphBuilder 后续任务，不在 M1 偷跑。

## 4. 冻结审核基线

```typescript
interface FrozenReviewBasisV1 {
  v: 1;
  rule_id: UUIDv7;
  rule_revision: number;
  detailed_outline: string;
  writing_constraints: JsonObject;
  hook_design: JsonObject; // 含 author_intents
  author_intent_ids: UUIDv7[]; // 按 hook_design 中出现顺序，必须全集一致
}
```

`review.auto_requested` 保存完整、受既有 20k/32KiB/16KiB 上限约束的 Rule snapshot，但绝不保存章节正文、prompt、cookie 或 key。
之所以允许这份结构化快照进入 EventStore，是因为 Rule 行只有 current revision、历史正文不可回读；只存 `rule_revision` 会让重启后
Reviewer 无法重建原输入。ReviewReport 持久化 `reviewed_rule_id / reviewed_rule_revision / reviewed_author_intent_ids`，正文仍由
`reviewed_git_ref` 定位 Gitea。

Migration 为历史 `review_reports` 新增的三项 basis 列允许 NULL；新 Reviewer 写入必须 all-present，intent IDs 无内容时写 `[]`。
legacy all-null 表示无法证明审核过任何 Rule revision，后续 L3 若关闭重审必须以 `review.intent_requires_review` 拒绝，不能用
current Rule 回填猜测。升级在同一事务锁定历史数据，逐条用读取合同校验 Rule 钩子，以及每个在审章节已有最新请求的冻结基线、来源实体、来源载荷和结算事件。发现异常时回滚迁移，按类型报告受影响的记录数和 ID 样例，原文留待显式修复；已执行 0014 的库由 0017 补查。无请求的旧版在审章节按 §4.1 保留为未解决状态。

- Writer 的细纲、非空写作约束与钩子（包括作者意图）都是不可裁剪的输入；预算不足在 provider / Gitea 前失败。
  source 使用首次进入 streaming 的 `chapter.status_changed` v2 同事务冻结的实际输入，恢复和最终 request 复用该快照，
  不能在生成结束后重读 current Rule；旧 v1 在途任务缺少可证明快照时 fail loud；
- author publish / revert 且 `submit_for_review=true` 时，请求必须携 `review_rule_id + review_rule_revision`，服务端先校验章节绑定
  Rule 与 expected revision；首次候选快照与幂等 processing 在 begin 事务一同持久化，Gitea 前完成校验。同 key 恢复复用首个快照，
  旧在途记录缺失或损坏时 fail loud，已结算 replay 不读取 current Rule；跨存储恢复规则详见 `chapter-publish-spec.md §4.2`；
- 同一 auto request 后续无论 Rule 如何修改，Reviewer 只消费已冻结 snapshot；新的 Rule revision 只能随下一次 L3 变更产生新 request。

### 4.1 旧版在审章节升级兼容

引入自动审核之前，Writer 和 publish/revert 已允许章节进入 `REVIEWING`，但当时不会写
`review.auto_requested`。新版 0014/0017 将这类章节全部当作无效请求拒绝升级。旧数据没有冻结的 Rule 快照，
部分章节还缺少可用于定位来源的事件或 Git ref；不能以当前 Rule 猜测过去的审核依据，也不能声称已有审核任务。

已确认方案：

1. 在停写维护窗口运行完整迁移。0014/0017 对**已有**自动审核请求继续按现行规则严格核验；对迁移时已有、处于
   `REVIEWING` 且没有任何自动审核请求的活动章节，不伪造请求，交由新增迁移 `0019` 在同一事务中建立持久的
   “历史审核依据缺失”标记。0019 与账本同事务，持锁复用同一预检，防止 0014/0017 之后的数据变化绕过校验。
   已登记 0019 的数据库在应用 0020 时再次持锁核验。无请求的活动在审章节必须已有完全匹配的标记。
   损坏请求或失配标记会中止整个 0020 事务，由操作员核实章节后重试。
   标记绑定 tenant、project、chapter、revision 和可为空的 Git ref，按租户隔离，普通业务及系统角色不得增删改，
   不记录正文、提示词或猜测出的 Rule 内容。迁移期间禁止旧应用继续写入；完整迁移失败时不得启动新应用。
   存在标记时 0019 回退必须拒绝，防止删除唯一的历史缺失证据；空表及空库允许安全回退。
2. 章节详情仅在**没有自动审核请求**、标记归属和章节 revision/Git ref 均精确匹配时，返回新的只读
   `auto_review.status = legacy_unresolved`；该状态不携带虚构的 request ID、来源或任务 ID，明确表示需要后续人工处理，
   不进入自动扫描、不调用模型、不改变章节状态。历史标记留作审计；后续产生有效请求时按正常请求规则投影。
3. 已有请求但载荷、来源、结算或幂等事实无效时仍拒绝升级；升级后新出现的无请求章节、标记不匹配或缺失仍 fail closed，
   不得被通用“历史数据”分支吞掉。旧版无请求数据的标记代表**无法证明审核依据**，不代表数据合法或审核通过。
   预检、0019 回填和详情查询都按租户检查章节流。即使流名写错，只要同项目请求的 `entity_ref.id` 或
   `payload.chapter_id` 指向该章节，就须核验该请求。章节标识按 UUID 比较，每条物理流内取最新请求；
   多条物理流同时指向该章节时，须报告身份冲突。
   Reviewer 在章节锁内领取未结算请求前复核该物理流。已结算请求按原请求 ID 和幂等键核验、重放。
   发布、回退和 Writer 在写入 Git 前检查已有请求能否归属唯一物理流。最终事务在章节写锁内再次选择该流，来源事件、新请求与终态共享该流的 revision 序列。
   章节实体事件读取同时覆盖规范流和大小写不同的历史流；按物理 `stream_id` 的读取仍精确匹配。不同流的 revision 不能用于判断先后或归属，
   合并读取不改变写入归属，也不放宽请求冲突的 fail-closed 校验。
   详情查询须在普通租户角色的 RLS 约束内按章节索引定位。EventStore 保存三项由数据库
   自动生成的只读检索键，对应归一化的流名、实体 ID 和载荷章节 ID，仅审核请求产生键值。实体与载荷
   的索引包含项目维度。检索键只加速候选查找，业务归属和结算仍由原始事件核验。
4. 扩展 API schema 与前端状态合同以展示该只读状态并停止轮询。补充明确的恢复操作属于后续独立设计；本方案不自动修改
   Rule、章节状态或审核结果，也不提供假装可用的重审按钮。
5. 在隔离数据库验证旧版无请求反例、空 Git ref、无来源事件、合法新请求、损坏请求、跨租户和并发写入；验证 0014、0017、
   0019 的中断重跑与完整账本、实际章节详情、扫描器不派发该状态，以及迁移前后原始记录和审计事实不变。

## 5. Durable request 与触发源

### 5.1 事件

`review.auto_requested` v1：

```typescript
interface ReviewAutoRequestedV1 {
  chapter_id: UUIDv7;
  chapter_revision: number;
  git_ref: string;
  round: "textual";
  source: "writer_generated" | "author_publish" | "chapter_revert";
  requested_by_user_id: UUIDv7;
  review_basis: FrozenReviewBasisV1;
}
```

事件使用 `actor_type='system'`、`actor_id=null`、chapter entity stream；用户/quota 归属只取 payload 中经触发事务冻结的
`requested_by_user_id`，不能把 user ID 塞进 system actor 字段；`cause_event_id` 指向同事务的触发事实：Writer 使用
`chapter.generated`，有新版本的 publish/revert 分别使用 `chapter.published / chapter.reverted`。内容无变化且版本已登记的
publish/revert 使用 `chapter.review_resubmitted`，其身份和 payload 见 `eventstore-spec §4.1`。事件自身 `event_id` 是
auto request ID。

写入点：

- Writer 最终事务：chapter/generated/status REVIEWING 与 auto request 原子提交；
- publish/revert：仅 `submit_for_review=true` 时，新版本事件或无变化重审事实、REVIEWING 状态与 auto request 原子提交；
- `submit_for_review=false` 不创建 request，也不得伪造 queued UI。

无变化重审不创建新版本、Gitea commit 或 `chapter.published / chapter.reverted` 事件；只在确实重新进入 REVIEWING 时写
`chapter.review_resubmitted`。它由发起用户写入同一章节流，包含章节、现有 git ref、来源与当前命令的幂等 key，
不含正文或 prompt。resolver 必须校验 cause 的用户、租户、项目、章节、来源、git ref、key 所属操作及事件顺序。

任一事务回滚时 request 与 REVIEWING 必须一起回滚。禁止“先提交正文，随后 best-effort 发内存回调”作为唯一触发证据。

### 5.2 稳定身份

Coordinator 固定使用：

```text
operation_type = chapter.review
idempotency_key = chapter.review:<review_auto_requested.event_id>
request_hash = hash(auto_request_id + chapter_revision + git_ref + round + frozen basis)
```

Reviewer operation context 继续冻结 task/report ID，并新增 `auto_review_request_id`。同 key reclaim 复用全部身份；不同 auto request
不能复用旧 task/report。

## 6. AutoReviewCoordinator

### 6.1 唤醒与恢复

Coordinator 是 API 进程内受管服务，但 PG/EventStore 才是权威：

- Writer/publish/revert commit 后通知 coordinator 立即扫描对应 request，只降低延迟；通知丢失不丢任务；
- 进程启动时扫描全部未 settlement 的 `review.auto_requested`；
- 运行期每 30 秒增量扫描。协调器与 HTTP 恢复入口共用每进程一个审核执行名额，已结算请求可立即重放；
- 使用 system 只读边界枚举 request，再按事件的 tenant/user/project 重建 TenantContext 调 Reviewer；业务写仍走 tenant transaction；
- 多实例同时扫描时直接调用同一 deterministic key；idempotency begin 只允许一个进入 provider，其他得到 in-progress/replay。

扫描使用 API 进程内独占的 system 只读接口连接池，最多 1 个连接；它不提供业务写入口，不新增容器或端口。
每个扫描只读事务先在实际执行查询的连接上校验角色为 `BYPASSRLS` 且非 superuser，校验不通过不得扫描或调用 provider。连接建立上限 3 秒、
单语句 2 秒；一次扫描还有 12 秒客户端截止，超过时销毁该专用池并等待本次扫描收敛，再由后续周期重建。专用池不与业务
共享：不会因共享 system 池排队而拖住关闭，也不会在自身网络静默时永久占用唯一连接。销毁、重建与扫描不得并行泄漏句柄；
若销毁本身失败，必须停止新扫描、记录失败并在关闭时上报，不能盲目重建而遗留旧连接。
若 PostgreSQL 全局连接已耗尽，扫描池失败不主动关闭**已启动**的 API，协调器只记录固定安全原因并按周期重试；其他依赖
数据库的业务请求仍可能失败。API 启动时既有 app/system 池角色硬断言仍要求数据库可连接，不因该降级规则放宽。request 保持
未结算，不伪造失败。`/healthz` 仍是进程存活检查，不代表审核可用；积压年龄和告警阈值须另按监控合同建设，不能从当前日志推断已覆盖。

EventStore 增加 `(kind, created_at, event_id)` 系统扫描索引。只有以 request event 为 `cause_event_id`、且身份、来源、
事件版本和载荷均通过与 tenant resolver 相同完整校验的唯一 `review.report_created` 或 `review.auto_failed` 才算已结算；
损坏或多个结算不能隐藏请求或伪造成功。扫描工作集不能以进程内 cursor 当唯一真相源。
Reviewer 写入结算时沿用请求原有的完整 `stream_id`，包括历史流名的大小写。同一租户、项目和物理流内，
结算版本须大于请求版本。

system 扫描按持久工作集中的 request 分页，`limit` 约束已扫描的候选数，`nextCursor` 指向本页最后一个候选；lookahead 不提前解析。
每页分别返回有效未结算 work items 与 `invalid` 清单；已结算项不进入二者，因此允许带 `nextCursor` 的空页。损坏 request 或结算
只暴露 request ID、tenant ID 和固定安全原因（`invalid_request` / `invalid_settlement`），不暴露 payload、正文或密钥，也不调用
provider 或伪造 settlement。扫描按页读取触发事件和结算，复用 resolver 的同一校验规则。已软删项目保留事件与分页位置，有效请求不再派发。
Coordinator 必须逐项报告损坏并继续派发合法项和翻页；重复扫描仍可发现未修复项，不能静默跳过。
合法项继续由 tenant resolver 严格复核。损坏项位于页首、页中或 lookahead 均不能阻塞其他租户的合法请求。

### 6.1.1 扫描工作集

逐轮遍历历史事件会使恢复时延随已结算历史增长。使用由 EventStore 派生的持久扫描工作集，
以 request ID、租户、请求时间和变更代次建立有序索引。原始事件仍是权威事实，工作集只保存待处理或待诊断的身份。

- 迁移在阻止相关事件并发写入的事务中，使用运行时同一 request、cause、settlement 校验规则建立初始工作集。
  未结算和损坏项保留，经过完整校验的唯一合法终态排除。迁移失败整体回滚。
  后续升级会把旧版 0018 曾排除的跨物理流结算重新放回工作集，涵盖已经进入用户审核的章节。
- 新 request 或引用 request 的 settlement 与工作集变更同事务提交。后续 settlement 使该 request 重新进入待校验集合，
  因而异常或冲突的结算不会被既有的已结算标记隐藏。
- 扫描仍使用只读 system 连接并逐页完整校验事实。新应用在终态写入事务复核并移除合法终态，旧应用写入的合法终态由受租户约束的写事务复核后移出工作集，
  删除时比较变更代次，防止并发事件被遗漏。未结算项可派发，损坏项重复报告。旧应用尚在运行时追加的事件也进入工作集，
  不依赖旧应用更新派生状态。
- 多实例并发、事务回滚、请求提交顺序、重启、迁移重跑和项目软删除均须维持同一结果。分页与索引必须使已验证的
  已结算历史不再占用每轮扫描页。迁移和运行时应复用同一套校验，保留租户隔离与系统扫描只读边界。

旧应用写入的终态需要额外复核写事务。为避免共享业务池饱和或网络静默时无限等待连接、阻断恢复和关闭，
协调器仅在需要这类复核时懒建独占 app-role 池，最多一条连接；该池不增加容器或端口，也不改变只读 system 扫描池。
每次复核在实际事务连接上验证非 superuser、非 BYPASSRLS，设置租户上下文和 2 秒单语句上限，再按代次复核并删除。
单次复核有 12 秒客户端截止，截止或关闭时有界销毁连接并等待事务收敛；失败保留工作集并记录安全原因，后续扫描重试。
销毁失败必须阻止重建并在关闭时报告，不能留下未管理连接。常规业务写仍使用既有业务池。

### 6.2 成功与失败

- `agent.task_started` 与成功 `review.report_created` 的 `cause_event_id` 均指向 auto request；报告、usage、task completion、
  `REVIEWING → USER_REVIEW` 继续保持原最终事务原子性；
- 可重试失败保留旧操作记录。后续扫描只在原执行权、期限、预算和[网关安全条件](llm-gateway-spec.md)都满足时沿原键恢复。取消或终局失败不得重新派发，执行或费用不明仅核对。不得靠新键或扫描重置次数。
- failed-final 与 `review.auto_failed` 在同一失败事务提交，payload 为
  `{ auto_review_request_id, task_id, chapter_id, error_code, params }`，不含 prompt/正文；随后扫描不再调用 provider；
- failed-final 时章节保持 REVIEWING，ChapterResource 暴露失败摘要。用户修订 Rule/正文并通过新的 publish/revert/generate
  进入 REVIEWING 时产生新 request；M1 不提供普通“开始审核”按钮，也不对确定性失败无限换 key重试。

### 6.3 关闭

`close()` 先停止新扫描和 post-commit wake，再等待当前 dispatch 交给 ReviewerService 的任务进入已有 shutdown 收敛；timer、
listener 与 in-flight promise 必须有界回收。关闭同时触发只读扫描池和旧终态复核池的 `end({timeout: 5})`，
等待事务回调及连接回收；Reviewer 同时排空在途任务。失败结算的单条 SQL 限时 2 秒，关闭时重试窗口收紧为 2 秒。
结算失败会回滚事务，保留 durable request 和已有幂等记录供重启后按原 key 恢复。共享连接在任务结束后释放。

## 7. API 与前端状态

### 7.1 Reviewer 入口

现有 `POST /chapters/{id}/review` 不再表示“用户开始审核”，而是 auto request 的受控 wake/replay 入口。请求新增必填
`auto_review_request_id`，且 `Idempotency-Key` 必须等于 `chapter.review:<auto_review_request_id>`；服务端校验可见 request 的
chapter/revision/git/basis 全匹配。same-key succeeded/failed-final settlement 继续按 idempotency snapshot replay；随机、跨租户、
跨章、不存在或损坏 request 统一 `review.auto_request_not_found`(404)。
M1 浏览器不调用该 route；Coordinator 可直接调 service，HTTP 入口只保留恢复/测试与未来受控 worker 传输兼容。

### 7.2 ChapterResource 投影

`ChapterResource` 新增可选判别联合（完整 wire schema 见 `../api/m1-api-contract.md`）：

```typescript
type AutoReviewSummary =
  | { status: "legacy_unresolved" }
  | { request_id: UUIDv7; source: AutoReviewSource; status: "queued" }
  | { request_id: UUIDv7; source: AutoReviewSource; status: "running" | "retrying"; task_id: UUIDv7 }
  | { request_id: UUIDv7; source: AutoReviewSource; status: "failed"; task_id: UUIDv7;
      error_code: ErrorCode; params: ErrorParams };
```

仅当前章节处于 REVIEWING 时返回；存在最新 auto request 时按请求投影，无请求仅在命中 §4.1 标记时返回 `legacy_unresolved`。
status 与字段组合由 shared zod 判别联合严格校验。审核成功后
章节进入 USER_REVIEW，以 `latest_review` 为权威，`auto_review` 省略。GET 投影可读取 request/cause events 与 idempotency 状态，
但不得修改任务或用 GET 隐式触发 provider。

### 7.3 M1 UI

- 不渲染“开始审核”按钮；
- REVIEWING 根据严格 `auto_review` 判别联合显示“等待自动审核 / 自动审核中 / 正在重试 / 自动审核失败”；缺失、跨状态残留、
  unknown enum 或字段组合非法都停止轮询并 fail closed；
- `legacy_unresolved` 显示“历史审核依据缺失，需后续人工处理”，停止轮询，不展示不存在的请求 ID、任务 ID 或恢复按钮；
- 轮询只发 metadata GET，identity 为 `(chapter_id, request_id)`；固定 immediate、1/2/4/8/15 秒，随后每 15 秒，单窗口最长
  5 分钟且单 in-flight。request identity 变化建立新 epoch并 fence 旧响应；hidden/unmount 清 timer，deadline 后进入只允许手工单次
  GET 的 `refresh_paused`，不启动 provider；
- failed 立即停止计时器，只显示安全原因与短编号。`AutoReviewSummary` 无 trace 字段，UI 不得伪造。#162 的只读失败验收保持原边界，新增恢复动作见 §11。
- AutoReview UI 的所有权止于 REVIEWING 状态投影、GET 轮询和 handoff：进入 USER_REVIEW 后 invalidate/refetch Chapter root/list，
  把 `USER_REVIEW + latest_review` 权威资源交给独立 Reviewer UI；若其它 tab 已推进到更高 revision 的后续状态，接受 current而不
  强求观察中间态。本 feature 不解析报告内部字段，也不拥有 decision endpoint/key；
- Reviewer UI 只在 USER_REVIEW + latest_review 下显示报告与三个用户 decision，报告 conclusion 仍不自动代点。具体冻结请求、
  unknown settlement、stale/missing 处理与实际渲染以 `../../frontend/m1-frontend-contract.md §10.6` 为准。

## 8. 错误码

| error_code                      | HTTP | 语义                                                                                                           |
| ------------------------------- | ---: | -------------------------------------------------------------------------------------------------------------- |
| `review.auto_request_not_found` |  404 | auto request 不存在、跨 tenant/project/chapter、已损坏或不匹配当前受控入口；合法 settlement same-key 仍 replay |
| `review.intent_requires_review` |  422 | 当前 Rule revision 与最新报告审核基线不同，L3 操作不得关闭 submit_for_review                                   |

其余 Reviewer、quota、LLM、chapter/rule 冲突码沿用既有清单。Coordinator failed summary 只暴露已有公开 ErrorCode，不把 DB、
Valkey、provider 原始异常或堆栈放进 HTTP。

## 9. 范围与非范围

M1 范围：textual Reviewer、三类 REVIEWING 触发源、专用 coordinator、author intent 侧栏、冻结 Rule snapshot、状态摘要与恢复矩阵。

M1 另含作者独立送审和主动停止指定审核，见 §11。非范围包括通用 Managed Jobs、Reviewer 流式进度、GraphBuilder 正式图谱提升、intent 自动改 Outline、多人协作、
模型自主创建 intent、自动替用户做 APPROVED/REVISING/BLOCKED。

### 9.1 #186 后端工程所有权冻结

| Issue                    | 唯一主要不变量                                                                                                       | 明确不拥有                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| #252 Trigger             | 三种真实 REVIEWING transition 的版本事实、状态与 cause-linked durable request 同最终事务，false/失败零 request       | scan、Reviewer 执行、投影、timer/container             |
| #253 Dispatch            | scan/wake/受控 HTTP 对同一 request 解析出同一最小 envelope、key/hash 与 operation identity，损坏/跨域输入零 provider | provider、settlement、调度循环、UI                     |
| #254 Reviewer settlement | frozen basis 下 retryable 保持同 key；success/failed-final 原子且 first-wins，final 后零第二 provider 业务结果       | trigger、Coordinator timer/container、用户 decision    |
| #255 Coordinator runtime | wake/startup/30s scan 最终投递 unsettled request且进程内并发 1；close 后零新接单并有界回收资源                       | request schema/resolver、provider/settlement、前端轮询 |

依赖固定为 `#181/#200 → #252`、`#181 → #253 → #254`、`#252/#254 → #255`。三种 trigger 不按 source 再拆；
`ChapterResource.auto_review` 是 #254 同一 lifecycle truth table 的公开只读投影，不另建第五项；日志与既有 health/readiness
诊断作为 #255 生命周期证据。除实现中出现可独立阻塞、关闭或回滚的真实证据外，不再预防性向下拆分。

## 10. 验收证据

- Writer/publish/revert 三源各证明“业务事实 + REVIEWING + auto request”同事务，注入任一事件失败整体回滚；
- 浏览器断开、无浏览器、post-commit 通知丢失、进程在 commit 后崩溃，startup/periodic scan 仍最终得到一份报告；
- 双 coordinator / 多实例 barrier 只产生一个 task/report 与一份 usage 逻辑链；processing、retryable、success replay、failed-final
  各有反例，failed-final 不再外呼；
- request snapshot 在 Rule 后续 PATCH 后字节级不变，Reviewer/ReviewReport 使用冻结 rule revision 与 intent IDs；
- intent schema 正常与 NUL/重复 ID/越界/跨项目 outline 反例；Rule 409 不覆盖；
- Rule basis 改变后 `submit_for_review=false` 在 Gitea 前被拒，true 成功自动审核；普通未改 Rule 的文字微调仍可明确不重审；
- AutoReview UI 无开始按钮，四态严格 projection、immediate/1/2/4/8/15 秒后每 15 秒至 5 分钟、单 GET、request epoch、
  hidden/unmount cleanup、refresh_paused 与 USER_REVIEW/更高 revision handoff 全覆盖；failed 零假 trace/恢复动作；报告投影与
  decision controller 由独立 Reviewer UI 验收，AutoReview 不复制其 endpoint/key/settlement；
- `pnpm verify`、真 PG/并发/恢复集成、Web build、actual render 与目标分支 CI 全绿。

## 11. M1 送审、停止与失败恢复

2026-12-16 确认。前文 §1–10 保留已经交付的自动审核路径和证据。独立送审、终止、取消后扫描和失败恢复按本节扩展，覆盖旧版只按报告与失败判定终态的限制。[#251](https://github.com/lyty1997/Narrative-Maestro/issues/251) 交设计，[#391](https://github.com/lyty1997/Narrative-Maestro/issues/391)–[#394](https://github.com/lyty1997/Narrative-Maestro/issues/394) 交实现与演练。公开命令见[接口 §10.4](../api/m1-api-contract.md)，原件和约束见[数据模型 §8](../data/data-model.md)，事件见[事件记录 §11.1](../data/eventstore-spec.md)。

### 送审请求与执行分离

**#348 M1b 修订稿。** 本节优先于旧版直接派发和重启后无条件继续的描述。Writer、publish、revert 的送审请求仍随原事务落库。请求入库不代表 Reviewer 已经开始，自动和手动均受[本轮抽取与同书独占](../agents/reviewer-spec.md#同书独占审核)约束。未选择送审的自主定稿沿用作者路径。既有历史报告和费用原样保留。

- **先准备。** §11 的请求冻结准确原件。未完成同稿抽取时保持待处理，未获准分析、抽取失败、材料缺失时展示缺项和处理入口。作者可补齐授权并主动让外部 GraphBuilder 取材，或取消、手改、自主定稿。原件必须在网页独立选中并从同一版本绑定抽取结果。M1b 没有内置抽取时不承诺无人值守送审，不代用户启动外部助手、不额外派付费模型、不回退到纯文字 Reviewer。
- **再占用。** 前置齐备且原请求有效才竞争作品执行权，忙时不创建模型尝试或扣费。扫描器仅重新核对已有请求，不持锁等待，不影响其他作品。持久请求只绑定一个抽取轮次和候选内容版本。站内文字审核也核对本轮证据；完整九维报告仍属 M2。就绪条件对自动恢复、旁路和显式重试相同。
- **终止与重启。** 进程重启先查原任务与结算状态，不能直接再发模型。站内任务沿用原有超时规则。外部角色不因运行时长失效。失败重试仍核实原稿、抽取凭据、执行代次、次数和费用。已有终态不得重复交付。新版本使受影响的请求失效，持久记录原因并释放占用，停止扫描。原文与已产生费用仍可查。缺失候选的旧未决请求升级后暂停，提示补齐或停止。

### 11.1 原件与状态

一次送审只锁定一份不可变工作稿快照或明确的正式版本，冻结核对过的安排、意图、实际前情和版本。独立审核的等待、执行、重试及终态随请求记录，不占工作稿、不改正式文件或已有批准。旧式 REVIEWING 成功仍只进入 USER_REVIEW，前提是原请求仍有权推动该流程。其他情形只在原件下回读报告。不能按时间倒序把旧报告认作当前依据。

| 起点和作者动作 | 同一事务内核对与处理 | 页面与后续 |
|---|---|---|
| 已有定稿 A，送审 B 后另存 C | B 的请求、报告仅绑定 B。C 变化不改写 B，也不批准 C | 同时显示 A、受审 B 和正在写的 C。比较后可明确用 B 定稿并保留 C |
| 作者停止指定审核 | 在该请求上串行裁决。仅未终结的请求可追加一次 `review.auto_cancelled`。若报告或终局失败先到，保留实际结局 | 只返回已取消或已结束。无自动退款、回退或再派发。关页只结束本机等待 |
| B 定稿时勾选同时停止 A | 在[定稿事务](chapter-publish-spec.md)核对目标、原件、前序、准确旧请求与原版。B 通过才记录决定和停止要求，A 已结束保留实际结果 | B 或目录冲突则两项都不生效，可另行停止。不得取消另一窗口新建的审核 |
| 费用未明或取消后交回 | 禁止把迟到结果当成第二个业务终态。保留归属可证的完整原件、尝试与用量，残缺响应不构成报告 | 旧报告只供历史回看。费用待核时只对账，不自动重发 |

派发前与重试前都查业务终态和执行权。等待中的请求停止后零调用，已派发的尽力中止，不能等待第三方回执才允许新稿生效。迁移要覆盖唯一结算、旧请求、工作集扫描、索引、触发器、已领取任务的提交守卫与读投影。取消后重启、重复唤醒、异键竞争、原操作重放均零新增派发。失效的旧审核不得为新稿产生决定。

### 11.2 最终失败的两个出口

继续编辑解决的是文字被占用，重试解决的是原检查未完成。两者不能互相代替。以章节版本 r、请求 F 和已持久化的 `review.auto_failed` 为起点，先验本人、作品、原章、版本、最新相关请求、失败事件、原件、权限与本次明确意图。登录与防伪造校验同其他写命令。相同操作按原摘要回放，异键抢占同一失败时只允许一个直接后继。F 永不重开或改写。

| 初态与动作 | HTTP、事件与最终结果 | 新增模型调用和费用 |
|---|---|---|
| 暂时故障已排除，原稿仍适用，作者确认重试 | 202，新请求 R 以 `retry_of_request_id` 关联 F，原因指向原失败。只追加一次 `review.auto_requested`，新任务、新报告，沿用 F 的冻结原文、安排和意图 | 一份新授权，尝试各自归 R。成功最多一份业务报告。费用按当前价格重验 |
| 需要修订内容或安排，或作者选先手改 | 200，写 `review.editing_resumed`。仍独占旧流程的终局失败可由 REVIEWING 进入 REVISING。独立检查只结束失败提示，原批准不动 | 零调用。改后另送审用新原件，不沿用 F 的授权 |
| 仍在自动重试、版本变化、F 已有后继或请求不再适用 | 409 `review.recovery_stale`。重新读取准确状态 | 拒绝方零调用，不用当前安排重解释旧请求 |
| 费用或执行未明、证据损坏、未知错误 | 409 `review.reconciliation_required`，保全可读副本并移交核对。缺失历史依据与坏响应不得冒充最终失败 | 零新调用。手写不释放原占用，不自动再检查 |
| 冷却、次数或额度已到 | 429 `review.retry_limited` 或对应额度码，提示下次可试时间 | 不建任务。到期仍由作者决定 |
| 归属不符或不可见 | 404 `review.auto_request_not_found` | 零调用，不透露他人信息 |

试用初值为同一送审稿的失败链最多两次人工重试，间隔至少 60 秒。每章滚动一小时最多两次，每位作者最多十次。按原件、章节和作者共同检查，不能靠换键或换任务清零。每次逻辑请求最多两次物理尝试。实际输入、输出和成本按模型上界、月度剩余与当次授权中最严者限制，计入自动纠错、后台重试和未决占用。无上界或失去授权不派发。限额说明见[费用保护](../../cross-cutting/quota-billing.md)。

### 11.3 处置与验收

页面给出已保留稿件、允许的动作和安全查询编号。维护人核实原任务、执行权、原件摘要、用量与服务方凭证，按确认未执行、找回结果、仅费用确认或仍未决留证。处置后复读请求、稿件、决定、报告和费用。不可暴露内部输入、正文、第三方原始异常或密钥。只展示联系提示不算恢复。

同一 r 和 F 上分别测试正常重试、先编辑、响应丢失、旧键回放、两窗异键、冷却或额度到限、旧依据变化和失败证据受损。再交换报告交回、主动取消、插入前序缺口和重启顺序。逐项记下事件数、实际派发次数、新旧费用与最终可见稿。移除原件复核或取消扫描条件时相应反例必须失败。设计、模拟与真实故障演练分别验收。
