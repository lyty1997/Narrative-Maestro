<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《EventStore Spec》的设计内容、约束与维护边界。
-->

# EventStore Spec

> 本文档定义 Narrative Maestro Phase 1 的 EventStore（事件溯源底座）完整规范——schema、事件目录、命名规约、schema 演进、跨存储一致性、查询 API、保留期。

## 1. 文档定位

EventStore 是 Narrative Maestro 的**结构化数据版本与审计底座**。本文档承载它的完整 Phase 1 规范，向上对应 `../../architecture.md §8.6` 的架构级原则陈述。所有需要写入 / 查询 / 演进 EventStore 的代码和上层 spec 均以本文档为准。

**适用范围**：所有结构化数据的修改事件（项目生命周期 / 对话消息 / 大纲 / 细纲 / 卷 / 图谱 / 章节状态 / 审核报告 / Director 转译 / 用户决策 / Agent 任务 / LLM 调用聚合 / 内容合规拦截 / 导入分析）。

**不适用范围**：
- 章节正文流式 chunk（仅在 stream_completed 时聚合一条事件）
- 自动保存的草稿完整内容（仅记摘要，详见 §7）
- 前端 UI 状态（弹窗 / 选中 / tab 切换）
- 单纯查询请求（GET）

## 2. 服务定位

EventStore Service 作为 `Versioning Service` 的子服务（与 `Git Service` 并列），由 `../../architecture.md §4.2` 定义。

| 服务 | 关系 |
|---|---|
| Git Service | 通过 `git_ref` 字段对齐两套存储；章节 commit 时同时写 EventStore 事件 |
| Knowledge Graph Service | merge / reject pending 时由 KG Service 写 `graph.patch_*` 事件 |
| AutoReviewCoordinator / Reviewer | 进入 REVIEWING 时先有 `review.auto_requested`；Reviewer 成功写 `review.report_created`，确定性失败写 `review.auto_failed` |
| Director | 转译报告时写 `review.director_translated`；不得代替用户写最终决策 |
| 章节审核决策 Service | 用户显式决策时以 `actor_type='user'` 写 `review.user_decided`，并在同一事务推进章节状态 |
| Context Orchestrator | Layer B 的 `tool_result_event` 落盘走 EventStore |
| Writer / Agent（消费 LLM Gateway 终态） | 在最终业务事务按逻辑终态写 `llm.stream_completed` 或 `llm.error_occurred` |
| ContentSafetyService | 内容拦截时写 `content_safety.blocked` |
| 业务表（projects / conversations / chapters / outlines / rules / plotlines / volumes 等） | 任何写入在同一 PG 事务里写一条对应事件 |

## 3. 数据模型

### 3.1 event_store 表

```text
event_store                              # 不可变事件流（版本与审计底座）
├── event_id (PK, uuid)
├── tenant_id (FK, NOT NULL)             # 多租户行级隔离（RLS）
├── project_id (FK, NOT NULL)
├── stream_id (text, NOT NULL)           # 事件流 ID，默认由 entity_ref 规范化得到，如 'chapter:<chapter_id>'
├── stream_revision (int, NOT NULL)      # 同一 stream 内单调递增版本
├── kind (text, NOT NULL)                # 事件 kind（参考 §4 命名空间目录）
├── kind_version (int, NOT NULL, default 1)  # 该 kind 的 schema 版本号（用于 §6 演进）
├── actor_type (text)                    # 'system' | 'user' | 'director' | 'writer' | 'reviewer' | 'graphbuilder' | 'stylist'
├── actor_id (uuid, nullable)            # 具体 actor 的 ID（user.id 或 agent_run.id）
├── entity_ref (jsonb)                   # { kind: string, id: string }
├── payload (jsonb, NOT NULL)            # 详见 §4 各 kind 的 payload schema
├── cause_event_id (FK → event_store, nullable)   # 因果链
├── git_ref (text, nullable)             # 章节正文 commit SHA（如适用）
├── trace_id (text, nullable)            # 关联同一用户操作的多个事件
├── created_at (timestamptz, NOT NULL, default now())
-- 唯一约束：unique(tenant_id, project_id, stream_id, stream_revision)
-- 索引：(tenant_id, project_id, created_at desc, event_id desc) / (tenant_id, project_id, kind, created_at desc, event_id desc) / (tenant_id, cause_event_id) / (tenant_id, trace_id, created_at desc)
-- Phase 1 单表，不分区（详见 §10.1）。PG 分区表的 unique 约束必须包含分区键，与上面"(stream_id, stream_revision) 同 stream 内唯一"语义不兼容；§7.3 容量预估 36-110M 行/年单表完全可承载，分区延后到行数突破 50M 阈值时再启用，届时切 HASH(tenant_id) 分区把 tenant_id 加入唯一约束（详见 §10.2）。
-- 行级 RLS policy：USING / WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)
```

0020 为审核请求增加三个只读检索列，服务返回的事件仍取上面的事实字段。列与索引见
[数据模型](data-model.md)，历史流的写入与冲突判据见[自动审核规范](../services/auto-review-spec.md)。

### 3.2 snapshots 表

```text
snapshots                                # 按需快照（就近快照 + 后续事件重放）
├── id (PK, uuid)
├── tenant_id (FK, NOT NULL)
├── project_id (FK, NOT NULL)
├── entity_ref (jsonb, NOT NULL)
├── entity_ref_hash (text, NOT NULL)     # 规范化 entity_ref 后的稳定 hash，用于索引 / 唯一约束
├── at_event_id (FK → event_store, NOT NULL)  # 快照对应的事件时间点
├── state (jsonb, NOT NULL)              # 该时间点的完整状态
├── snapshot_version (int, NOT NULL)     # 快照 schema 版本（独立于事件版本演进）
├── created_at (timestamptz, NOT NULL, default now())
-- 唯一约束：unique(tenant_id, project_id, entity_ref_hash, snapshot_version, at_event_id)
-- 索引：(tenant_id, project_id, entity_ref_hash, created_at desc)
-- 行级 RLS policy 同 event_store
```

**快照触发**（与 architecture §8.6 一致）：章节 APPROVED / 卷结束 / 用户手动"保存里程碑" / Arc 摘要生成 / 重型查询前的 prefetch。

## 4. 事件 kind 命名空间目录

Phase 1 事件 kind 以本节为准；当前约 45 种 kind。

### 4.1 chapter.* — 章节生命周期

| kind | 触发 | payload 概览 |
|---|---|---|
| `chapter.created` | 创建章节元数据 | v2：`{ chapter_id, chapter_number, title, rule_id: uuid|null, volume_id: uuid }`；volume_id 必为解析后的真实卷 ID |
| `chapter.metadata_updated` | PATCH chapters 元数据（title / summary / story_arc_id 等） | `{ before_revision, after_revision, fields_changed: string[] }` |
| `chapter.status_changed` | status 或 `draft_substate` 切换（如 BACKLOG → DRAFTING、streaming → paused） | v1：`{ from_status, to_status, from_draft_substate?, to_draft_substate?, reason?, task_id? }`；Writer 首次进入 streaming 使用 v2，在既有 Writer 任务字段之外增加完整 `review_basis`；其他状态事件仍用原版本。仅子状态变化时 from/to status 均为 DRAFTING；Writer 子状态变化必须带 task_id |
| `chapter.draft_autosaved` | L2 服务端草稿 PATCH 成功 | `{ draft_revision, char_count_delta, session_id }`（**不记完整内容** §7）；#19 已确认 M1 首个 save 纵切暂不写，保留为独立 follow-up，不由 #175 偷带实现 |
| `chapter.draft_discarded` | 用户主动丢弃草稿 | v1：`{ chapter_id, before_draft_revision, after_draft_revision, draft_session_id }`；不记正文，且只在真实清理时写 |
| `chapter.reverted` | revert：把目标历史版本内容作为**新前向 commit** 重提（非 git reset） | `{ git_ref, target_sha, from_git_ref, idempotency_key, commit_message, content_hash, change_size }`（2026-06-14 与 `chapter.published` 同构对齐 + revert 专属 `target_sha`/`from_git_ref`；详见 `../services/chapter-publish-spec.md §6.2`） |
| `chapter.generated` | Writer 生成完成并提交初稿到 Gitea | `{ git_ref, task_id, rule_id, rule_revision, base_git_ref, content_hash, change_size }`；记录实际 prompt 使用的 Rule 快照版本与 Gitea 起点 |
| `chapter.published` | L3 用户主动 commit 到 git | `{ git_ref, idempotency_key, commit_message, content_hash, change_size }` |
| `chapter.review_resubmitted` | publish/revert 内容无变化、版本已登记且用户重新提交审核 | v1 严格 `{ chapter_id, git_ref, source:'author_publish'\|'chapter_revert', idempotency_key }`；user actor 与章节流，gitRef 列同 payload；cause 为同事务 `review.auto_requested` 的前置事实，不含正文或 prompt，不表示新版本 |
| `chapter.approved` | 现行送审路径中用户通过独立决策接口明确选择 APPROVED | `{ review_report_id }`；`cause_event_id` 指向同事务的 `review.user_decided` |

Writer streaming 起始 v2 的 `review_basis` 是 `auto-review-spec §4` 的完整冻结 Rule/intent 结构，和章节进入 streaming
同事务写入，供该 task 恢复与最终 request 使用；不得包含章节正文、prompt 或密钥。历史 v1 事件保持可读且不回填，
缺少可证明快照的旧在途任务必须 fail loud，不能从 current Rule 猜测。

### 4.2 outline.* / volume.* / rules.* / plotline.* — 结构化字段

| kind | payload 概览 |
|---|---|
| `outline.node_created` | v1：`{ outline_id, parent_id, node_type, order_index, revision }`；不复制 title/body/metadata 正文 |
| `outline.node_updated` | v1：`{ outline_id, before_revision, after_revision, fields_changed }`；M1 同 parent 的 `order_index` 修改归本事件 |
| `outline.node_deleted` | v1：`{ outline_id, before_revision, after_revision, parent_id, order_index }`；M1 只允许 active 叶子 soft delete |
| `outline.node_moved` | 后续跨 parent / 批量移动预留：`{ outline_id, before_revision, after_revision, from_parent_id, to_parent_id, from_order_index, to_order_index }`；M1 不写 |
| `volume.created` | `{ volume_id, volume_number, title, chapter_range, is_default }`；项目创建时默认卷 `is_default=true` |
| `volume.updated` / `volume.completed` | `{ volume_id, fields_changed }` |
| `rules.created` | `{ rule_id, volume_id, chapter_number, detailed_outline, writing_constraints, hook_design, revision }` |
| `rules.updated` | `{ rule_id, before_revision, after_revision, fields_changed }` |
| `plotline.created` / `plotline.updated` / `plotline.deleted` | `{ plotline_id, before_revision, after_revision, fields_changed? }` |

**Outline M1 事件边界（#178）**：create / delete 通过持久幂等 UoW 与业务行同事务提交，same-key replay 不重复事件；
PATCH 依 expected revision 直接走 tenant transaction，字段 no-op 不推进 revision、不写事件。`order_index` 是可重编号排序键，
不是身份；未来 move 可在一次事务内重排多行，但只为被显式移动的目标节点写 `outline.node_moved`，不能为服务端机械
renumber 的每个 sibling 制造虚假用户动作。

**Rule author intent 事件边界**：`hook_design.author_intents` 增删改仍写普通 `rules.updated(fields_changed=['hook_design'])`，不在
该事件复制 JSONB；审核所需的精确内容由随后进入 REVIEWING 时的 `review.auto_requested.review_basis` 冻结。这样普通 Rule 历史
保持轻量，而每份 Reviewer 输入仍可在 current Rule 改变后确定恢复。

**L2 discard 事件边界（#175）**：service 锁定 active chapter 并校验可编辑状态与 expected `draft_revision`；真实清理把
草稿正文、会话、时间与原始基线归一为 NULL、推进 `draft_revision` 并追加一条 `chapter.draft_discarded`，三者与幂等成功快照原子提交。
revision 匹配但本来就没有草稿时返回成功 no-op，不推进 revision、不写事件；stale revision 即使当前已无草稿也必须 409，
不得猜测是本次命令造成的结果。

### 4.3 graph.* — 图谱抽取

| kind | payload 概览 |
|---|---|
| `graph.patch_created` | `{ pending_patch_id, by_type, relationships, metadata }`（详见 graphbuilder-spec §7） |
| `graph.patch_merged` | `{ pending_patch_id, merged_entities, cause_event_id → chapter.approved }`（同次送审并明确采纳的路径） |
| `graph.patch_discarded` | `{ pending_patch_id, reason }` |

#### 外部图谱决定

**#348 M1 已确认设计。** 外部任务提交后由知识图谱服务写 `graph.patch_created`，元数据关联任务、提案、原章和来源版本。另增 `graph.patch_decided`，每次网页决定写一次，载荷为 `{pending_patch_id, decision_id, patch_revision, graph_revision, chapter_revision, items:[{item_id, decision, target_id?}]}`。归属、作者和追踪号由服务端注入。仅记录引用与决定，不写凭据、原文或提示词。与[决定事务](repository-and-transaction-contract.md)共同提交。重放不重复发事件。

外部部分采纳以逐项决定为准，投影按决定和条目去重。仅搁置或拒绝不形成事实，不伪造 `chapter.approved` 或同次审核因果。上表原合并与丢弃事件保留给原流程，不为同一外部决定双发。

[自主定稿与旧作确认](../../frontend/editor-and-author-mode.md)可能没有报告。[图谱候选核对](../agents/graphbuilder-spec.md)须区分原文批准与推断采纳。无同次报告或事后抽取时，合并需追溯本次原件、候选范围和作者选择，不得伪造 `review.user_decided`、报告编号或沿用旧 `chapter.approved` 代签。新增事件、因果引用和事务边界待确认。

### 4.4 review.* — 审核流程

| kind | payload 概览 |
|---|---|
| `review.auto_requested` | v1 `{ chapter_id, chapter_revision, git_ref, round:'textual', source, requested_by_user_id, review_basis }`；`review_basis` 是 `auto-review-spec §4` 的完整冻结 Rule/intent snapshot；event_id 即 request ID，cause 指向 generated/published/reverted 或无变化的 review_resubmitted |
| `review.auto_failed` | v1 `{ auto_review_request_id, task_id, chapter_id, error_code, params }`；只在 Reviewer failed-final 时写，cause 指向 request，不含正文/prompt |
| `review.report_created` | v1 历史 payload 不含 task identity；v2 增 task/source snapshot；M1 auto-review 新写 v3 `{ auto_review_request_id, task_id, report_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref, reviewed_rule_id, reviewed_rule_revision, reviewed_author_intent_ids, round:'textual', textual_issue_count, structural_issue_count:0, blocking_issue_count, conclusion }`，cause 指向 auto request；`conclusion` 使用 Reviewer 内部枚举（详见 reviewer-spec §9） |
| `review.director_translated` | `{ report_id, processing_paths, recommended_action }` |
| `review.user_decided` | `{ chapter_id, review_report_id, decision: 'APPROVED' \| 'REVISING' \| 'BLOCKED', before_chapter_revision, after_chapter_revision, reason? }` |

**自动请求事件链**：Writer generated、author publish 或 revert 真实进入 REVIEWING 的同一事务，必须先有对应正文版本事件；
无变化且已登记版本的 publish/revert 使用 `chapter.review_resubmitted` 代替新版本事件。随后追加
`review.auto_requested(actor_type=system, actor_id=null, payload.requested_by_user_id=触发用户, cause_event_id=触发事实)`；请求
snapshot 与状态迁移任一失败
则整个事务回滚。事件自己就是 durable intent，post-commit 内存通知只降低延迟，不能替代它。

**审核成功事件链**：`agent.task_started` 在调用 LLM 前按任务事实先行落盘，cause 指向 `review.auto_requested`；成功终态把
`llm.stream_completed`、`review.report_created(cause=request)`、`chapter.status_changed(REVIEWING→USER_REVIEW)` 与
`agent.task_completed` 连同 `review_reports` 业务行放入同一 PostgreSQL 最终事务。四种内部 conclusion 与所有 severity 都走
同一状态边，禁止出现按报告建议直接写 `REVISING / BLOCKED / APPROVED` 的分支，也禁止另造合并式“审核完成”事件绕过报告事实。

**审核失败事件链**：retryable 失败不 settlement auto request，由 coordinator 同 key 恢复；failed-final 把幂等失败终态与
`review.auto_failed(cause=request)` 同事务提交，章节保持 REVIEWING。一个 request 最多存在一条 cause-linked
`review.report_created | review.auto_failed` settlement；二者并存或重复都属于不变量错误。

**送审后的用户决策事件链**：决策 Service 在同一 tenant transaction 内锁定章节、校验当前 revision、`USER_REVIEW` 状态、报告归属 / 最新身份及 `reviewed_git_ref` 后，先形成 `review.user_decided`，再写 `chapter.status_changed(USER_REVIEW→decision)`；后者的 `cause_event_id` 指向前者。仅 `decision='APPROVED'` 时追加 `chapter.approved`，其 `cause_event_id` 同样指向该 `review.user_decided`；`REVISING / BLOCKED` 禁止伪造 `chapter.approved`。三个业务写与幂等成功快照原子提交，same-key replay 不重复追加任何事件。

### 4.5 agent.* — Agent 任务

| kind | payload |
|---|---|
| `agent.task_started` | v1 `{ task_id, agent_type, task_kind }`；v2 按 task kind 增 Reviewer/side snapshot；M1 auto-review 的 chapter_review 新写 v3，见下文 |
| `agent.task_progress` | `{ task_id, percent, stage }` |
| `agent.task_completed` | `{ task_id, duration_ms }` |
| `agent.task_failed` | `{ task_id, error_code, retryable, duration_ms }`。正式生成已取得 Git SHA 后因安排归属冲突暂停时，`git_ref` 列记录该 SHA，供关联任务与检查点对账，不代表正式版本。 |
| `agent.task_abandoned` | `{ task_id, reason }` |

`chapter_review` 历史 v2 冻结 chapter/recent refs；M1 auto-review 新写 `kind_version=3`：

```typescript
interface ReviewerTaskStartedV3 {
  task_id: UUIDv7;
  agent_type: 'reviewer';
  task_kind: 'chapter_review';
  source_snapshot: {
    auto_review_request_id: UUIDv7;
    chapter_id: UUIDv7;
    chapter_revision: number;
    git_ref: string;
    rule_id: UUIDv7;
    rule_revision: number;
    author_intent_ids: UUIDv7[];
    recent_chapters: Array<{ chapter_id: UUIDv7; git_ref: string }>; // 最多 3 章，按取材优先级冻结
  };
}
```

该 payload 只保存稳定身份/ref，不重复 auto request 中的 Rule snapshot、标题、正文或完整 prompt。首次调用在 provider 前写入，
cause 指向 `review.auto_requested`；同 task 的正文 continuation 与
`failed_retryable` reclaim 必须复用它。若历史 v1 started 已产生 usage，却没有可证明的来源 snapshot，新代码必须 fail closed，
不能用当前“最近章节”猜回旧 prompt。成功报告通过 `review.report_created.task_id` 反向关联本 snapshot，禁止依赖时间或 trace 猜测。

`director_side_query` 的 `agent.task_started` 必须写 `kind_version=2`：

```typescript
interface DirectorSideTaskStartedV2 {
  task_id: UUIDv7;
  agent_type: 'director';
  task_kind: 'director_side_query';
  invocation: {
    side_thread_id: UUIDv7;
    anchor_message_id: UUIDv7;
    anchor_sequence: number;
    client_message_id: UUIDv7;
    attempt_no: number; // 同 logical message 从 1 起，最多 3
  };
}
```

event envelope 的 `project_id / actor_id / trace_id` 继续提供 tenant/user/request 关联；payload 不重复这些字段。旁路 question、
answer、active input、完整 prompt、blocked term 明文与 Valkey owner token 一律禁止进入 EventStore。后续
`llm.stream_completed / llm.error_occurred / agent.task_completed|failed|abandoned` 仍写同一
`agent_task:{task_id}` stream，并通过 task ID 与 `llm_usage_events(task_kind='director_side_query')` 串联。retryable 的同一
`client_message_id` 每次真实 attempt 使用新 task stream，`attempt_no` 保存 logical 关联；不能覆盖前一次 usage 或把多个
provider attempt 冒充同一 Agent task。

Side thread create/GET/close 不追加 lifecycle event：它们不产生长期业务事实，强行写事件会让“临时旁路”变成可回放业务
对象。Valkey 丢失后也不得以 v2 task event 恢复 transcript；这些字段只服务脱敏计量、排障与安全审计。

### 4.5a writer.* — Writer 外部副作用检查点

| kind | payload |
|---|---|
| `writer.output_prepared` | `{ task_id, chapter_id, base_git_ref, content_hash, final_call_id, usage_event_ids[], total_chunks }` |

`writer.output_prepared` 是 Writer 在完整输出通过 commit 级内容安全之后、调用 Gitea 写端口之前提交的 append-only
恢复检查点。它只证明该 task 已准备好一份安全输出及其 terminal usage，不表示 Git 或章节最终事务已经成功；因此允许
在独立 PG 短事务中追加，且不与 `markSucceeded` 同事务。正文与 prompt 不得进入 payload。`usage_event_ids` 必须按
`llm_usage_events.occurred_at, id` 的稳定顺序覆盖该 task 当时的全部 usage，`final_call_id` 必须等于最后一条 succeeded
usage 的 `call_id`；`total_chunks` 是本次 Gateway 逻辑流实际交给 Writer 的正文 chunk 总数，用于跨 Gitea/PG 故障恢复后
无损补写 `llm.stream_completed` 聚合事件。

同 key reclaim 无论命中“file ref 已前进且 trailer 精确归因”还是“file ref 仍等于 `base_git_ref` 且正文无变化”，都必须
存在该 task 的唯一检查点；当前正文实算 SHA-256 必须等于 `content_hash`，检查点的 task / chapter / base、
`usage_event_ids`、`final_call_id` 与 `total_chunks` 均须和当前 append-only usage journal / 任务证据精确一致。匹配检查点
多义或字段不一致时停止自动处理。文件引用未前进、检查点缺失或原文摘要不同不构成未执行的证据。沿原尝试核对，禁止凭哈希反推正文、猜测文件已提交或自动重发。见[恢复边界](../agents/writer-spec.md)。

### 4.6 llm.* — LLM 调用聚合

| kind | payload |
|---|---|
| `llm.stream_completed` | `{ task_id, final_call_id, usage_event_ids[], total_chunks, total_tokens, cost_microunits, currency, completion_status }` |
| `llm.error_occurred` | `{ task_id, call_id?, attempt_no, usage_event_ids[], error_kind, retry_count, usage_available }` |

物理 provider attempt 的 token / 成本明细只写 append-only `llm_usage_events`；EventStore 不复制这份计量
journal。`llm.stream_completed` 是 Writer / Agent 最终业务事务里的聚合事件，只引用已提交
`usage_event_ids`；`llm.error_occurred` 同样引用失败前已提交的全部 `usage_event_ids`，并用
`usage_available` 区分 terminal usage 前断流等无法精确计量的异常。正文 chunk、完整正文与 prompt 均不进入 EventStore。

Writer M1 的同一 `task_id` 最多允许累计 6 条已提交 usage 的物理 attempt；重试前按 journal 当前行数为单次 Gateway
最坏 2 条预留容量。该预算使所有成功、失败、checkpoint 与 replay 事件都能无损引用 task 的完整 usage 集；共享 DTO 的
64 项数组上限仅是兼容性 / 损坏护栏，不得通过继续抬高它代替 task 重试治理。

### 4.7 extension.* / stylist.* — 可插拔扩展 Agent

详细兜底规约见 `../agents/stylist-spec.md §2.7`。F1 = LLM 调用失败（Gateway 五层兜底耗尽）；F2 = 能力校验失败（如 Stylist 字数 / 段落 / 实体名 / 顺序违反契约）。

| kind | payload |
|---|---|
| `extension.invocation_started` | `{ task_id, extension_id, extension_point, model_used, attempt: 1 \| 2 }` |
| `extension.invocation_succeeded` | `{ task_id, extension_id, duration_ms }` |
| `extension.f1_failed` | `{ task_id, extension_id, gateway_error_code, fallback_path }`（LLM 调用失败，Gateway 五层兜底耗尽） |
| `extension.disabled_by_circuit_breaker` | `{ project_id, extension_id, consecutive_failures: 3, recent_failure_kinds: ['f1' \| 'f2', ...] }` |
| `stylist.polish_rejected` | `{ task_id, reason: 'word_count_diff' \| 'paragraph_count' \| 'entity_drift' \| 'order_swap', retry_attempts: 2, original_metrics, polished_metrics }`（F2 能力校验拒绝；其他扩展按各自能力契约定义同类专项事件） |

### 4.8 content_safety.* — 内容合规

| kind | payload |
|---|---|
| `content_safety.blocked` | `{ source: 'chat_input' \| 'chapter_draft' \| 'inspiration' \| 'commit', severity: 'critical' \| 'warning', blocked_terms_count: positive integer, blocked_terms_truncated: boolean, blocked_terms_summary: [{ term_hash: SHA256Hex, category: string, severity: 'critical' \| 'warning', retained_occurrence_count: positive integer }] }` |

`severity / blocked_terms_count` 基于全部真实命中；`blocked_terms_summary` 只覆盖 remediation 快照内 term，
`retained_occurrence_count` 是实际保留的位置数。`blocked_terms_truncated=true` 时 summary 不得冒充完整集合。审计事件禁止写完整原文、
命中词明文和 positions；`term_hash` 固定为 UTF-8 term 的小写 SHA-256 hex。幂等写仅在失败终态 CAS 确认由本次请求落定时，
于同一 PG 事务追加该事件，正常 replay 不得重复追加。

### 4.9 import.* — 导入流程

| kind | payload |
|---|---|
| `import.analysis_started` | `{ source_files }` |
| `import.analysis_confirmed` | `{ accepted_entities }` |

### 4.10 inspiration.* — 灵感记录

详见 `../../frontend/pwa-offline.md` 灵感离线编辑合并策略。

| kind | payload |
|---|---|
| `inspiration.created` | `{ inspiration_id, project_id?, device_id, client_updated_at }` |
| `inspiration.updated` | `{ inspiration_id, before_revision, after_revision, device_id, client_updated_at }` |
| `inspiration.deleted` | `{ inspiration_id, device_id }` |
| `inspiration.update_conflict_discarded` | `{ inspiration_id, discarded_content_hash, server_revision, discarded_device_id, client_updated_at, decision }`（revision 冲突败方留痕；客户端时间仅作弱信号） |

### 4.11 project.* — 项目生命周期

| kind | 触发场景 | payload |
|---|---|---|
| `project.created` | 创建项目且 Gitea 仓库创建成功 | v3：`{ project_id, template_id, git_repo_path, title, default_volume_id, main_conversation_id }` |
| `project.metadata_updated` | PATCH 项目标题、引导档位、流程开关或项目设置 | `{ before?, after?, fields_changed: string[] }` |
| `project.stage_advanced` | 用户确认推进项目阶段 | v2：`{ from_status, to_status, user_decision_id }`；M1 新写入必填 UUIDv7 |
| `project.deleted` | 用户删除项目（soft delete） | `{ project_id, deleted_at, reason? }` |
| `project.restored` | 用户或管理员恢复 soft-deleted 项目 | `{ project_id, restored_at }` |

### 4.12 conversation.* — Director 对话

对话消息正文已经逐行落在 `conversation_messages`，EventStore 只记录消息元数据与内容 hash，不重复保存完整原文。

| kind | 触发场景 | payload |
|---|---|---|
| `conversation.created` | 新项目创建其唯一持久主会话 | `{ conversation_id, project_id }` |
| `conversation.message_added` | 用户或 Director 追加一条对话消息（#348 外部问答成对提交，task_id 用外部轮次 ID，来源见[数据 §8.1](data-model.md)，不推断站内执行或费用） | v2：`{ conversation_id, message_id, sequence, role, client_message_id?, task_id, reply_to_message_id?, content_hash, char_count }` |

## 5. 事件命名规约

格式：`{namespace}.{verb}_{past_tense}`

- **namespace**：模块名小写、单数（project / conversation / chapter / outline / graph / review）
- **verb**：动词、过去式（created / updated / deleted / merged / discarded / started / completed / abandoned / blocked / autosaved / published / reverted）
- **示例**：`project.created` / `conversation.message_added` / `chapter.published` / `graph.patch_merged` / `review.user_decided`
- **不允许**：`chapter_published`（旧 snake_case）/ `chapterPublished`（驼峰）/ `chapter.publish`（现在式）

**命名真相源**：本 spec 的 §4 表是 EventStore `kind` 的唯一真相源；其它设计文档、API 契约、日志与前端订阅必须使用相同的命名空间形式。

## 6. Schema 演进策略

### 6.1 原则

- 旧事件不改写（不可变约束）
- 写时只追加新事件
- deserialize 时按 `kind_version` 选 schema

### 6.2 变更类型与处理

| 变更类型 | 是否破坏 | 处理 |
|---|---|---|
| **加字段**（payload 加新可选字段） | 非破坏 | `kind_version` 不变；旧 deserializer 忽略未知字段（zod `.passthrough()`）；新代码读旧事件时新字段为 undefined，给默认值或合理处理 |
| **删字段** | 破坏 | `kind_version` +1；旧版 deserializer 保留兼容旧事件；新版处理新 payload |
| **改字段语义**（同名字段含义变了） | 破坏 | 同上；**禁止在原字段名上改语义**（防止误读） |
| **拆事件**（一个 kind 拆成两个） | 破坏 | 旧 kind 标记 deprecated；新 kind 启用；replay 时旧 kind 仍可解析 |
| **合并事件** | 破坏 | 旧两个 kind 标 deprecated；新 kind 处理两份历史 |

### 6.3 versioned deserializer 实现

```typescript
import { z } from 'zod';

// 每个 kind 维护一份 versioned schema 目录
const eventSchemas = {
  'graph.patch_created': {
    1: z.object({                        // 旧版（P0-1 之前）
      pending_patch_id: z.string(),
      confidence: z.number(),            // LLM 自评置信度
      entities: z.array(z.unknown()),
    }),
    2: z.object({                        // 新版（P0-1 后）
      pending_patch_id: z.string(),
      by_type: z.record(z.unknown()),
      relationships: z.array(z.unknown()),
      metadata: z.unknown(),
    }),
  },
  'chapter.published': {
    1: z.object({
      git_ref: z.string(),
      idempotency_key: z.string(),
      commit_message: z.string(),
      content_hash: z.string(),
      change_size: z.number().nullable(), // reused（无变化/§3.5-③ 自愈复用）下 HEAD 已是新正文、差值机械为 0 会谎报无变化 → 记 null（未知，code review #3）
    }),
  },
  'chapter.reverted': {
    1: z.object({
      git_ref: z.string(),          // revert 产生的新 commit SHA（新 HEAD）
      target_sha: z.string(),       // 被恢复的历史 commit SHA
      from_git_ref: z.string().nullable(), // revert 前的 chapters.git_ref
      idempotency_key: z.string(),
      commit_message: z.string(),
      content_hash: z.string(),     // sha256(目标版本正文)
      change_size: z.number().nullable(), // 同 chapter.published：reused 自愈复用 → null（code review #3）
    }),
  },
  'review.auto_requested': {
    1: z.object({
      chapter_id: UuidSchema,
      chapter_revision: z.number().int().positive(),
      git_ref: z.string().min(1),
      round: z.literal('textual'),
      source: z.enum(['writer_generated', 'author_publish', 'chapter_revert']),
      requested_by_user_id: UuidSchema,
      review_basis: FrozenReviewBasisV1Schema,
    }).strict(),
  },
  'review.auto_failed': {
    1: z.object({
      auto_review_request_id: UuidSchema,
      task_id: UuidSchema,
      chapter_id: UuidSchema,
      error_code: ErrorCodeSchema,
      params: ErrorParamsSchema,
    }).strict(),
  },
  // ... 所有 kind
} as const;

function deserializeEvent<K extends EventKind>(raw: {
  kind: K;
  kind_version: number;
  payload: unknown;
}): InferEventPayload<K> {
  const schemaForVersion = eventSchemas[raw.kind][raw.kind_version];
  if (!schemaForVersion) {
    throw new UnknownEventVersionError(raw.kind, raw.kind_version);
  }
  return schemaForVersion.parse(raw.payload);
}
```

### 6.4 Replay 与历史事件兼容

Rules / 默认卷纵切把 `project.created` 与 `chapter.created` 的新写入版本提升为 `kind_version=2`，因为新增字段对新事件是必填而不是“可有可无”的装饰字段：

- `project.created` v1 可能只有 title/template 等旧字段；读取时从 `entity_ref` 取得 project ID，并从当前 `volumes(volume_number=1)` 解析默认卷。v2 必须显式带完整 `project_id/template_id/git_repo_path/title/default_volume_id`。
- `chapter.created` v1 可能缺 `chapter_id`、`volume_id`、`rule_id`；chapter ID 可由 `entity_ref` 补出，缺 `volume_id` 按该项目迁移后真实默认卷解释，缺 `rule_id` 只表示历史上没有可验证断言。v2 必须显式带非空真实 `volume_id` 与 `rule_id`（无断言时为 null）。
- migration 不回写 append-only 旧事件，也不为回填状态伪造 `volume.created` / 旧 Rule；历史 replay 按项目默认卷解释缺失字段。只有新项目创建才在同一事务追加 `project.created` v2 + `volume.created` v1，新 Rule 创建 / 更新分别追加 `rules.created` / `rules.updated`。

#132 再把**新项目**的 `project.created` 提升为 v3，新增必填 `main_conversation_id`。v1/v2 历史项目由 migration
按当前 project ID 解析唯一主 conversation，不回写旧事件；v3 必须同时存在同事务的 `conversation.created`，其 ID 与
`main_conversation_id` 完全一致。新项目创建写 `project.created` v3 + `volume.created` v1 +
`conversation.created` v1；上段所述 v2 仅保留为默认卷纵切时期的历史兼容规则。

#129 / #132 同理把 `project.stage_advanced` 与 `conversation.message_added` 的新写入提升为
`kind_version=2`：

- `project.stage_advanced` v1 的历史 payload 允许缺 `user_decision_id`；v2 只由显式用户命令写入，
  `user_decision_id` 必须是 UUIDv7，缺失即拒绝 append。不得为了兼容 v1 把新 schema 继续定义成 optional。
- `conversation.message_added` v1 只有 message 基础元数据；v2 必须携 `sequence / task_id`，user 行必须携
  `client_message_id == message_id` 且 `reply_to_message_id` 缺省，Director 行必须携指向同 task user message 的
  `reply_to_message_id` 且不携 `client_message_id`。新事件以业务表行的同一 envelope 生成，不能从请求临时拼另一套关联。
- 为既有项目补唯一主 conversation、或把历史 JSONB transcript 迁移为消息行时，不伪造
  `conversation.created / conversation.message_added`；历史事实按业务表 migration 的可验证结果读取。新项目才在项目创建
  事务写 `conversation.created`，新消息才写 v2 `conversation.message_added`。

历史事件 deserialize 失败必须降级处理（不能让一条坏事件阻塞整个 replay）：

```typescript
async function replayEvents(entityRef: EntityRef, ts: ISODate) {
  const events = await listEvents({ entity_ref: entityRef, until: ts });
  for (const event of events) {
    try {
      const payload = deserializeEvent(event);
      applyEvent(state, payload);
    } catch (err) {
      // 降级：写入 replay_skipped 日志（含 event_id），不中断
      logger.warn('replay skipped', { event_id: event.event_id, error: err });
    }
  }
}
```

## 7. 产事件操作清单

### 7.1 必须产事件

- 所有"对真相源的写入操作"：
  - POST/PATCH/DELETE 业务表（projects / conversations / chapters / outlines / rules / plotlines / volumes）
  - git commit（Writer 成稿、作者 publish、revert）
  - 图谱 pending merge / reject
  - Reviewer 出报告
  - Director 转译报告 / 用户决策
  - 章节创建与状态机切换
  - 项目创建、设置更新、阶段推进、删除/恢复
  - Director 对话消息追加
- Agent 任务生命周期（task_started / progress / completed / failed / abandoned）
- LLM 调用最终结果聚合（stream_completed + 稳定类型化错误事件）
- 安全 / 合规拦截（content_safety.blocked）
- 导入分析关键节点

> **谁负责写事件（写入归属）**：事件由**服务层（Service Facade）**在与业务写入**同一个 `withTenantTransaction` 事务内**追加，**不由 Repository 写**（Repository 只做单表读写，不懂事件语义），**也不由 HTTP handler 写**（handler 只做装配与转译）。固定形态为：`service` 在同一事务内让 `businessRepository.write()` 与 `eventStoreRepository.append()` 成对相邻出现（见 `repository-and-transaction-contract.md §7.2 / §8`）。这条归属约定堵住"业务写了但事件忘了写"的漂移——业务写入与事件追加在代码上必须是同一方法的相邻两步。

### 7.2 不产事件

- 单纯查询（GET）
- 流式 chunk（高频，写 EventStore 会爆；只在 stream_completed 时聚合一条）
- 章节自动保存草稿的**完整内容**（chapter.draft_autosaved 仅记 session_id + char_count_delta + draft_revision，不记 content）
- 前端 UI 状态（弹窗 / 选中 / tab 切换 / 滚动位置）

### 7.3 EventStore 容量考量

每条事件平均 1-3KB（jsonb payload）。预估：每用户每天约 100 事件 → 100KB-300KB/用户/天；1000 用户 × 365 天 = 36M-110M 行/年。

**Phase 1 单表不分区**（与 §3.1 schema 注释一致）：PG B-tree 索引在 50M-100M 行规模下 p95 查询延迟仍可控（前提是 `(tenant_id, project_id, ...)` 索引前缀对齐，详见 §3.1 索引清单）。**分区触发阈值：表行数超过 50M 时启动分区迁移**（按 `HASH(tenant_id, 64)` 分区，把 tenant_id 加入唯一约束，详见 §10.2）。

为什么不一上来就月分区：① PG 分区表的 unique constraint 必须包含分区键，按 `created_at` 月分区无法兼容 `(stream_id, stream_revision)` 单调唯一语义；② Phase 1 内测期单表行数远低于 50M，分区只带来运维负担（cause_event_id 跨分区 FK / pg_partman maintenance 角色 / RLS 在分区上的兼容性）；③ 分区时机由实际行数触发更稳，而非"按时间预埋"。

## 8. 跨存储事务一致性

### 8.1 三种存储

| 存储 | 内容 | 事务支持 |
|---|---|---|
| PG 业务表 | chapters / outlines / rules / plotlines 等 | ✅ 原生事务 |
| event_store / snapshots | 不可变事件 + 快照 | ✅ 原生事务（与业务表同事务） |
| Gitea 仓库 | 章节正文 markdown | ❌ 外部存储，不在 PG 事务 |

### 8.2 一致性策略：先 git 后 PG + idempotency + reconciler

**写入顺序**（以章节 publish 为例）：

```
1. 客户端：生成 Idempotency-Key = chapter.publish:<uuidv7>
   POST /chapters/{id}/publish
   headers: { Idempotency-Key }
   body: { chapter_revision, draft_revision, base_git_ref, commit_message, submit_for_review }
   // 正文不在 body：服务端读 draft_content_temp（L2 草稿）。详见 ../services/chapter-publish-spec.md（A.11 权威）

2. 服务端：
   a. 计算 request_hash，查 PG `idempotency_keys`
      - 无记录 → INSERT status=processing
      - succeeded → replay response_body / git_ref（幂等，回放原 status=201）
      - processing → 返回 request.idempotency_in_progress
      - 同 key 不同 request_hash → 返回 request.idempotency_conflict
      - failed_retryable + 同 request_hash → 允许继续重试
   b. 读 draft_content_temp 作正文；预校验三锁及 L2 来源（不符即 commit 前拒，无孤儿）；content_hash = sha256(正文)
   c. getFile(本章节 filePath) 比对当前文件内容
      - 命中 content_hash → 复用该**文件 last_commit_sha**（不新 commit；非 repo 分支 HEAD）
      - 否则 → 首发走 POST /contents（不带 sha 创建）/ 更新走 PUT /contents（带 blob sha）→ 新 commit SHA（P6 真 Gitea 校准：PUT 无 sha → 422「[SHA]: Required」）
   d. PG 同事务（业务表 + chapter_versions + event_store + idempotency_keys 原子）：
      - 再核对三锁与原始基线。新增版本时推进 git_ref、revision，两种发布都清空草稿及基线并推进 draft_revision
      - 已登记同正文跳过下行版本登记，重送时追加 chapter.review_resubmitted 与关联的 review.auto_requested
      - INSERT chapter_versions + event_store (kind='chapter.published', payload={ git_ref, idempotency_key, commit_message, content_hash, change_size })
      - UPDATE idempotency_keys SET status=succeeded, response_status=201, response_body={...}, resource_type='chapter_version', resource_id=...
   e. 失败 → DomainError(final 并发冲突)→failed_final / 抛错(崩溃·5xx)→failed_retryable
   f. Valkey 只允许缓存 succeeded replay 结果做短期加速，不是真相源
```

### 8.3 失败模式与用户体验

| 阶段 | 失败 | 用户感知 | 处理 |
|---|---|---|---|
| git commit | 失败 | toast "保存失败 🔴 [重试]" | 重试（content_hash + idempotency_key 保证不产生**重复** commit） |
| git commit 成功，PG 事务失败 | 失败 | toast "保存失败 🔴 [重试]" | (a)崩溃/抖动→同 key 重试 content_hash 复用 SHA 自愈；(b)真并发→提示 refetch，残留 commit 对账回收 |
| 全部成功 | 成功 | toast "已保存到云 🟢" | 草稿 L2 清空 |

**关键设计**：
- 用户从不感知 git 仓库内部状态
- 用户处理路径 = toast + 重试按钮（与"网络断了"完全一致的体验）
- L1 / L2 草稿在失败时保留，重试零数据丢失
- PG `idempotency_keys` + `request_hash` + `content_hash` 三层保护确保重试不产生**重复**业务记录；崩溃残留的未登记 commit 由同 key 重试自愈或月度对账回收（不是「绝无残留 commit」，详见 `../services/chapter-publish-spec.md §3.5`）

### 8.4 三层兜底（草稿安全保障）

| 层 | 保护 |
|---|---|
M1.C.07 D2、D5 的[工作稿与备份规则](../../frontend/editor-and-author-mode.md)适用于每个已授权分区。
L1 在本机保存可恢复副本，L2 是服务端一份工作稿，L3 是 Git 正式版本。正文和本地恢复数据均不进入 EventStore。

本地记录按 `nm:drafts:v2:{tenant_id}:{user_id}:{project_id}:{chapter_id}` 分区。以下是供 #208 评审的存储格式，
采用同一键下两个独立位置，可用一次 `setItem` 完成发布时的替换，避免先删工作稿再写备份。

```typescript
interface LocalDraftV2 {
  schema_version: 2;
  tenant_id: string;
  user_id: string;
  project_id: string;
  chapter_id: string;
  working: LocalCopy<'pending_save' | 'sync_failed' | 'synced_to_l2'> | null;
  backup: (LocalCopy<'committed_to_git'> & { last_synced_at: number }) | null;
}

interface LocalCopy<S> {
  generation: string; // 每次替换生成新值，重建同一键也不复用
  auth_epoch: string; // 登录代次标识，不存令牌
  draft_session_id: string;
  content: string;
  chapter_revision: number;
  base_git_ref: string | null;
  draft_revision: number;
  last_local_save_at: number;
  last_synced_at?: number;
  sync_status: S;
  attempts: number;
}
```

键和值的身份必须一致。工作稿记录所依据的版本，发布备份记录本次确认后的版本，备份的 `last_synced_at` 必填，
固定为首次确认发布的时间。丢弃只动匹配的 working，7 天清理只动匹配的 backup，均保留另一位置。
仅当两处都空且原记录仍匹配时可移除整个键。旧无账号键、损坏数据、未知结构保持原样，不能猜归属或覆盖。
写失败不得把新值标记为已备份。跨登录和敏感内存清理见[前端契约](../../frontend/m1-frontend-contract.md)。

### 8.5 Reconciler（后台兜底，零用户感知）

**唯一职责**：清理因极端异常产生的孤立 commit（idempotency 已规避 99%，这是兜底）。

- 每周运行一次
- 列出 git log 中所有 commit SHA
- 与 PG（chapters.git_ref + 历史值）+ EventStore（所有 git_ref 字段）比对
- 找出"任何 PG 记录都不引用"的 commit
- **不主动删除**——依赖 git 自身 GC（无引用 commit 30 天后自动 prune）
- 仅在异常多（如 >100 个孤立 commit/项目/月）时写运维告警

**用户视角**：完全不感知。运维 / DevOps 仅在持续故障时介入。

## 9. 查询 API

### 9.1 stream_revision 分配语义

`stream_revision` 是 EventStore 的并发控制底线 —— 同一 `stream_id` 内必须单调递增、无空洞、无重复。文档 §3.1 的唯一约束 `unique(tenant_id, project_id, stream_id, stream_revision)` 是数据库兜底；真正避免冲突要靠 service 层显式分配。

**实现契约**：
- `EventDraft` 不含 `stream_revision` 字段，由 `EventStoreService.append` 在事务内分配
- 分配机制 = PG 事务级 advisory lock + `SELECT MAX(stream_revision) + 1`（详见 `append` 注释）
- advisory lock 的 key = `hashtext(tenant_id::text || ':' || stream_id)` —— **加入 tenant_id 防止跨租户 hash 碰撞**
- 同一事务内 `appendMany` 多条事件：按各自 `stream_id` 取 lock，相同 stream_id 复用同一 lock（PG advisory_xact_lock 同一事务内可重入）

**为什么不用 sequence**：① PG sequence 跨连接不可回滚，事务回滚后 sequence 已消耗（造成 stream_revision 空洞）；② sequence 在 stream 维度上拆分要求每个 stream 一个 sequence 表，运维负担大；③ advisory lock + MAX+1 在 stream_id 粒度上串行化，单 stream 写入吞吐受限但同 stream 并发 append 本来就罕见（同一章节同一刻不会有 2 个 publish）。

**反模式**：禁止业务代码自己计算 `MAX(stream_revision) + 1` 后塞进 EventDraft —— 没有 advisory lock 包裹时并发 append 必撞唯一约束 → 偶发 409 污染所有写路径。

### 9.2 API 列表

```typescript
interface EventDraft {
  tenant_id: string;
  project_id: string;
  stream_id?: string;          // 缺省时由 service 按 entity_ref 规范化派生，如 'chapter:<chapter_id>'
  kind: EventKind;
  kind_version?: number;       // 默认当前版本
  actor_type: ActorType;
  actor_id?: string;
  entity_ref: EntityRef;
  payload: unknown;            // 写入前 zod 校验
  cause_event_id?: string;
  git_ref?: string;
  trace_id?: string;
  // 注意：stream_revision 不在 EventDraft 中；由 EventStoreService 在事务内分配（见 §9.1）
}

// M1 Repository 落地名 = `EventStoreRepository`（packages/core），是本 service 的 M1 子集（仅 append / listEvents）；
// 命名以 repository-and-transaction-contract.md §6.5 为准，其 `EventStoreAppendInput` 复用本文件 `EventDraft`（去 stream_revision）、`EventStoreRecord` 复用 `Event`。
interface EventStoreService {
  // —— 写入（原子事务）——
  // append 内部步骤（同 PG transaction）：
  //   1. 解析 stream_id（缺省由 entity_ref 派生）
  //   2. SELECT pg_advisory_xact_lock(hashtext(tenant_id::text || ':' || stream_id))
  //      —— 事务级 advisory lock，锁粒度精确到单 stream，并发 append 同 stream 串行化
  //   3. SELECT COALESCE(MAX(stream_revision), 0) + 1 FROM event_store
  //      WHERE tenant_id = $1 AND stream_id = $2
  //   4. INSERT 含分配好的 stream_revision
  //   事务提交后 advisory_xact_lock 自动释放
  append(event: EventDraft): Promise<Event>;
  appendMany(events: EventDraft[]): Promise<Event[]>;  // 同事务，按 stream_id 分组取 lock

  // —— 时间序列查询 ——
  listEvents(filter: {
    tenant_id: string;
    project_id: string;
    entity_ref?: EntityRef;
    kind?: EventKind | EventKind[];
    actor_id?: string;
    trace_id?: string;
    since?: ISODate;
    until?: ISODate;
    limit: number;
    cursor?: string;
  }): Promise<EventPage>;

  // —— 实体版本查询 ——
  getVersionAt(entity_ref: EntityRef, ts: ISODate): Promise<EntityState>;       // 就近快照 + 后续重放
  listVersions(entity_ref: EntityRef, opts: { limit: number; cursor?: string }): Promise<VersionPage>;
  diffVersions(entity_ref: EntityRef, base_event_id: string, head_event_id: string): Promise<EntityDiff>;

  // —— 因果链 ——
  traceCauseChain(event_id: string, depth: number): Promise<Event[]>;          // 沿 cause_event_id 上溯
  listCausedBy(event_id: string): Promise<Event[]>;                            // 谁因这条事件发生

  // —— 实时订阅（SSE，详见 architecture.md §10.8.2 EventEnvelope）——
  subscribe(filter: SubscribeFilter): AsyncIterator<EventEnvelope>;
}
```

**API 实现要点**：
- 所有读 / 写都强制 RLS（tenant_id 由 `app.tenant_id` PG session 变量注入）
- 分页用 cursor-based（避免大表 offset 性能问题）
- `getVersionAt` 内部走"就近快照查找 → 重放后续事件"逻辑
- `diffVersions` 用 `getVersionAt` 算两个时间点的状态差

## 10. 保留期与归档策略

### 10.1 Phase 1 策略

- **不归档**：内测期所有事件保留在主库
- **不分区**：`event_store` 与 `snapshots` 均为单表（理由见 §7.3）；M5 加表行数监控 + 50M 阈值告警
- **行数阈值监控**：M5 Prometheus 暴露 `eventstore_total_rows` 指标，超过 50M 时告警触发分区迁移评估

### 10.2 分区迁移（行数阈值触发）

当 `event_store` 行数超过 50M（约对应 500-1500 名活跃用户 × 1 年）时启动分区迁移：

- **分区策略**：`HASH(tenant_id) WITH 64 PARTITIONS`（不是按 `created_at` 月分区）。原因：① 把 `tenant_id` 加入分区键后，`unique(tenant_id, project_id, stream_id, stream_revision)` 约束自然兼容（分区键 ⊆ 唯一键）；② SaaS 多租户场景下租户间数据隔离 + 查询局部性更适合 HASH 而非 RANGE；③ 单租户事件落在同一分区，单事务写入不跨分区。
- **迁移路径**：`pg_partman` 在新表上初始化 → 在线复制旧表数据（`COPY ... FROM ...`）→ 双写校验 → 切流量 → 删旧表（详细步骤实现期定）。
- **FK 兼容性**：`event_store.cause_event_id` 跨分区 FK 在 PG 14+ 支持，但 ON DELETE 操作会变慢；Phase 1 因果链事件较稀疏不影响。
- **maintenance role**：`pg_partman` background worker 必须用 `app_maintenance` role（不是 `app_user`）跑，避开 RLS 干扰。

### 10.3 Phase 2 演进（冷数据归档）

- 冷数据归档到对象存储（S3 / OSS）：12 个月以前的事件
- 归档格式：parquet 列存（按 entity_ref + kind 组织，便于按条件回放）
- 归档后主库保留事件元数据（event_id / kind / created_at / git_ref）+ payload 指针，全量 payload 在对象存储
- 查询透明：API 层判断是否需要从对象存储取 payload

## 11. Phase 1 边界与约束

- 事件不可变（写入即定型，禁止 UPDATE / DELETE）
- 单事件 payload 限制 1MB（超限的事实数据走 §7 摘要 + 引用模式）
- chapter.draft_autosaved 仅记摘要不记完整内容（避免 EventStore 膨胀）
- 流式 LLM chunk 不入 EventStore（仅 stream_completed 聚合一条）
- 全表 RLS 强制 tenant_id 过滤
- 所有事件先 zod 校验再 INSERT
- replay 失败的单条事件降级（不阻塞整体）

### 11.1 M1 新增版本、送审与恢复证据

按[接口 §10](../api/m1-api-contract.md)关联作者操作、原章、准确版本或快照、来源和对应请求。事件只记必要引用及结果，不复制正文、模型输入、令牌或内部错误。沿用租户和原发起人归属。重放原操作不增加事件。迁移时须一并更新载荷校验、投影、索引和重启扫描。

- 留历史和送审都不产生正式换版或作者批准。独立送审的 `review.auto_requested` 绑定原件及冻结依据，报告仍关联该请求。新恢复请求有新任务与 `retry_of_request_id`，通过原因链指回原失败。原 `review.auto_failed` 保持不可变。
- `review.auto_cancelled` 仅在取消赢得该请求裁决时追加。与已完成报告、最终失败互斥。后到的原尝试用量或结果只记历史证据，不能以第二个业务终态反转取消。明确继续手改写 `review.editing_resumed`，不派发模型，不抹掉原失败。
- 审后决定保留 `review.user_decided` 与 `chapter.approved` 的依据。直接定稿、旧作确认分别保留独立作者决定事件及其方式，不伪造审核。真实换版、对应决定、精确命中的草稿清理和勾选的旧审核停止在同一次最终事务提交，失败均不生效。
- 历史恢复、调整编排、授权收回、摘要确认或撤销、争议裁决各自保留原件、前后依据及实际操作者。历史记录不能恢复执行权或阅读授权。计量归原尝试，业务完成不意味着费用已知。

## 12. Phase 2 演进路径

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 冷数据归档（S3 / OSS + parquet） | 归档 worker + API 透明取 payload | 月分区已就位，归档单位为整月 |
| 跨项目事件聚合查询（用户级 / 租户级 BI） | 事件流 ETL 到 OLAP（ClickHouse） | tenant_id + actor_id 已就位 |
| 因果链可视化（前端时间线 + 树状关系） | 新建可视化组件 | cause_event_id 已就位 |
| 实时事件流给第三方（webhook / kafka） | EventBridge 模式 | EventEnvelope 抽象已就位 |
| 跨 EventStore replay 测试沙箱（演练历史决策） | replay engine + 沙箱环境 | versioned deserializer 已就位 |

## 13. 与其他文档的关系

- `../../architecture.md §8.6`：架构级原则陈述（瘦身后引用本文档）
- `data-model.md`：event_store / snapshots 表 schema（与本文档 §3 同步）
- `../../architecture.md §10.8.2`：EventEnvelope 抽象（实时订阅的传输层契约）
- `../../frontend/editor-and-author-mode.md`：章节正文 L1 / L2 / L3 三层保护（与本文档 §8.4 一致）
- `../agents/graphbuilder-spec.md`：graph.* 事件 payload 详细 schema 来源
- `../agents/reviewer-spec.md`：review.* 事件 payload 详细 schema 来源
- `../services/llm-gateway-spec.md`：llm.* 事件与稳定错误码定义来源
- `../services/context-orchestrator-spec.md`：Layer B `tool_result_event` 落盘走本服务
