<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《章节作者编辑模式（A1-A6）》的设计内容、约束与维护边界。
-->

# 章节作者编辑模式（A1-A6）

> 前端模块 | 真相源 | 与 `../architecture.md §10.8.3` 顶层指针 + `../cross-cutting/concurrency-w-plus.md` 多 tab 冲突 UI 联动
>
> 本文档承载 Phase 1 章节正文编辑器（TipTap）+ 三层草稿保护（L1 localStorage + L2 服务端 draft_content_temp + L3 git commit）+ A1-A6 决议（编辑入口 / 编辑器选型 / 草稿横幅 / 实时指示器 / 三按钮工具栏 / 多 tab 冲突弹窗 / 状态机过渡）。

---

## 章节正文编辑与版本管理

章节正文是**作者一等公民**——不仅 Writer 流式生成，作者也会频繁手动编辑细节（资深作者尤其，整体接近构想但细节自己上手改更快）。Phase 1 用三层保护 + 用户主动版本提交：

| 层 | 触发 | 写入 | 目的 |
|---|---|---|---|
| **L1 localStorage**（增强）| 编辑器 onChange 节流 5s + 同步状态变化触发 | 浏览器本地 `nm:drafts:{project_id}:{chapter_id}` | 单端崩溃 / 刷新保护，最近一次成功 checkpoint 前最多有 5s 内存窗口；**保留所有未同步草稿 + 同步失败永久保留**（兜底 git+PG 全失败场景）；已 commit 到 git 的草稿 7 天后自动清理（每次进入项目工作台时扫描 `nm:drafts:*`）；**用户主动导出的 .md 文件不在缓存范围**（属用户文件系统，系统不参与）；详见 `eventstore-spec.md §8.4` |
| **L2 服务端草稿字段** | 静默 5 秒 OR 60 秒强制 OR 切 tab beforeunload；显式读取/丢弃 | `GET/PATCH /chapters/{id}/draft` + `POST /chapters/{id}/draft/discard`，权威列为 content/revision/session/server timestamp | 跨设备 + 多 tab 共享草稿；完整正文只由专用 GET 返回且 `no-store` |
| **L3 git commit** | 用户主动点"保存版本" / 退出编辑器选择"保存为版本" | 新 git commit，更新 `chapters.git_ref` + `chapters.revision`，清空 L2 content/session/time 并推进 draft_revision | 作者主动的版本快照，git history 干净 |

**Writer 流式生成的写盘时机**（与 L3 同源但路径不同）：M1 流式期间由 Gateway 在内存聚合正文并实时推送，正文 chunk 不写 EventStore；客户端断开后服务端仍继续生成，刷新时读取最终章节状态。完整输出先通过 L3 内容扫描，DRAFTING.done 时才由系统自动 commit 一次到 git，更新 git_ref + revision，commit message `[writer] draft: <subject>`（详细规约见 ../cross-cutting/git-governance.md §2）。后续作者在 USER_REVIEW / APPROVED 状态下的手动编辑走 L1+L2+L3 三层；commit message `[author] edit: <subject>`。两类 commit 在版本列表中通过 source 前缀可视化区分。chunk 持久化与按 sequence 续传留 Phase 2。

**启动恢复只认版本围栏，不按时间戳猜“最新”**。L1 每条记录保存
`(chapter_revision, base_git_ref, draft_revision)`：前两项固定本地编辑所基于的 L3，后一项固定本地正文所基于的 L2。
编辑器打开时必须同时读取当前 `ChapterResource` 与 `DraftResource`，组成服务端围栏
`(revision, git_ref, draft_revision)`。`last_local_save_at / last_synced_at / draft_updated_at` 只用于相对时间、排障和 7 天 GC；
客户端时钟可能漂移，服务端时间也不能证明某份内容继承了另一份内容，因此任一时间戳都不得参与覆盖、丢弃或自动恢复裁决。

启动矩阵：

| L1 / 服务端状态 | 初始化与写入行为 |
|---|---|
| 无 L1，或 L1 为 `committed_to_git` | 有 L2 就读 L2，否则读当前 L3；`committed_to_git` 只作 7 天备份，不自动重新载入编辑器。 |
| L1 为 `pending_save / sync_failed`，且三项围栏与服务端完全一致 | 恢复 L1，显示“本地未同步”，随后按正常 checkpoint 尝试写 L2。 |
| L1 为 `synced_to_l2`，且三项围栏与服务端一致、正文与 L2 字节级相同 | 以 L2 初始化；L1 只是同一 revision 的本地副本。 |
| 任一围栏不匹配、同 draft revision 正文不同、L1 revision 超前，或 L1 声称 synced 但服务端无对应 L2 | 进入冲突态，不自动覆盖或删除；展示 L1 与当前 L2/L3，由用户明确选择本端覆盖、接受服务端或稍后处理。 |
| L1 JSON 损坏、`schema_version` 未知或字段非法 | 保留原始 localStorage 值并 fail loud，提供复制/导出与显式丢弃；用户处理前不得用同 key 覆盖证据。 |

用户在冲突态选择“用本端覆盖”时，必须先把 L1 的三项基线更新为刚刚展示并确认的服务端围栏，再以当前
`draft_revision` 发起 PATCH；选择“接受服务端”才删除本端 L1；选择“稍后处理”期间不启动自动保存。空字符串 L2 仍是草稿，
正文比较不能把它等同于无草稿。

**checkpoint 顺序与失败边界**：onChange 先只标记内存 dirty；节流任务最迟 5s 尝试写 L1，然后才调度对应 L2 PATCH。
L1 quota / 序列化 / storage 写入失败必须保留旧记录并显示“本地备份失败”，但在线时仍继续尝试 L2，不能因一层失效主动
阻断另一层；即使 L2 成功，也不得显示无条件绿色“全部已保护”。beforeunload 的 L1/L2 flush 都只是 best effort，关闭页面
不能被描述成强交付保证。

同一 chapter/editor session 最多一个 L2 PATCH in-flight；在途期间的新 dirty 内容必须 coalesce，等成功响应返回的新
`draft_revision` 成为下一次请求基线后再写。旧响应、重复 timer 或卸载后的 callback 不得回退 revision、把较新正文标成
synced，或在 conflict/unknown 状态继续自动 PATCH。controller 关闭按 stop-admit → 清 timer/listener → 收敛在途结果执行；
beforeunload 仍只是 best effort，不把异步请求完成包装成保证。

跨 tab `auth_epoch` 进入 transitioning 时，编辑器先停止新的 L2 admission，并尝试把当前 dirty 正文同步 checkpoint 到既有 L1；
成功后才清编辑器内存并等待 epoch settled/reload。L1 写失败必须 fail loud 且保留上一次成功记录，不能为完成切换伪称最新内容已保存。
logout 不无条件删除 L1，但新账号或新 epoch 不得自动恢复旧账号留下的记录；重新进入编辑器仍必须经过本节
`chapter_revision + base_git_ref + draft_revision` 三项围栏和显式冲突选择。

**本章创作意图侧栏**：作者在不离开编辑器的情况下读取当前章节绑定 Rule，并编辑
`hook_design.author_intents`。M1 支持悬念、伏笔埋设/强化/回收、情节调整与角色变化；每条有稳定 UUID、简述，可选关联 Outline
和预计回收章节，完整 schema 见 `../backend/services/auto-review-spec.md §3`。保存走现有 Rule PATCH + revision，只有服务端成功
后才显示“意图已更新”；409 使用 Outline/Rule reload-only，不把未落库意图冒充审核基线。

编辑器记录打开时看到的 Rule revision，并在 publish 前 refetch。若 current Rule revision 已不同于 latest review report 的
`reviewed_rule_revision`，`[保存后重新提交审核]` 被强制开启且不可关闭；后端同样以 `review.intent_requires_review` 防绕过。
true 请求携 `review_rule_id + review_rule_revision`，自动审核 request 冻结完整 Rule/intent snapshot。作者意图不是 Reviewer
豁免：它只证明变化是有意的，仍须接受世界规则、人物动机、因果与执行质量检查。

publish / revert / AuthorIntent UI 必须消费同一纯前端 policy：只有 current Rule ID/revision 与 latest report reviewed basis
精确一致时才允许 `submit_for_review=false`；legacy NULL、缺失、unknown 或 revision 改变一律强制重审。publish 在可选状态默认
off，revert 默认 on；启发式只能建议 on，不能降级 forced。conditional request fields 也由同一 policy 生成，三个 feature
不得各自复制 comparator/default matrix。

**多 tab 编辑同一章节**走 `draft_revision` 独立乐观锁（与 `chapters.revision` 分离，避免高频草稿 PATCH 影响主行 revision）：
- tab A 编辑 + PATCH `/chapters/{id}/draft` body `{ draft_revision: 12, content: "..." }` → 服务端 → 13
- tab B 进入编辑读到 draft_revision=13 + tab A 的最新草稿（多 tab 看到相同未提交内容）
- tab B PATCH 带 13 → 14；tab A 仍持 12 → 409 → 弹窗"另一会话已编辑过草稿，是否合并 / 覆盖 / 放弃"

**L2 正常读取**：编辑器打开先 `GET /api/v1/chapters/{id}/draft`，读取完整 content/revision/session/server timestamp；
`ChapterResource.has_unpublished_draft` 只用于列表/横幅摘要，409 current 只用于冲突，不得被当作正常读接口。无草稿固定返回
content/session/time 全 null；空字符串仍是存在的草稿。GET 对任何 visible active chapter 可读，避免状态并发变化后草稿失联，
但编辑入口与写命令仍只允许 USER_REVIEW / APPROVED。server timestamp 只用于横幅“最后修改于”提示，不参与上面的恢复裁决。

**用户主动丢弃**：二次确认后调用 `POST /api/v1/chapters/{id}/draft/discard`，body 只带当前
`draft_revision`，并冻结 `chapter.draft.discard:<uuidv7>`。服务端成功或 same-key replay 且确认
`has_unpublished_draft=false` 后才清 L1；409/422/5xx/未知结果保留 L1。客户端不提交旧 `draft_session_id`，它只由服务端
写入 `chapter.draft_discarded` 审计。真实清理把 content/session/time 全置 null 并推进 draft_revision；匹配 revision 的无草稿
请求是无事件 no-op，stale revision 始终 409。

**用户主动 commit**：点击确认保存时，前端必须先强制执行当前正文的最新 L1 checkpoint 与 L2 flush；只有 L2 PATCH 成功并取得
新 `draft_revision` 后才能冻结 `chapter.publish` key 与请求体。L1 quota/写入失败可明确降级并继续尝试 L2，但 L2 409、失败或
unknown 必须阻止 publish，不能把旧服务端草稿提交成版本。随后调用 `POST /chapters/{id}/publish` body `{ draft_revision, commit_message, submit_for_review,
review_rule_id?, review_rule_revision? }` → 校验后把 draft_content_temp commit 到 git → 新 SHA → 更新 git_ref + chapters.revision++ → 清空 draft_content_temp / draft_session_id / draft_updated_at，并把 draft_revision 推进 1（不是置空或归零）。true 时
版本事实、REVIEWING 与自动审核 request 同事务；false 只有在 current Rule basis 已被 latest report 审核时才合法。只有首次成功或
same-key success replay 且 refetch 得到新三项围栏后，前端才把对应 L1 标为 `committed_to_git` 并更新围栏 /
`last_synced_at`；该记录保留 7 天作恢复备份，不在 publish 成功瞬间删除。未知结果、409/422/5xx 继续保留原 L1 状态与正文。

**离开编辑器路径**：

| 用户行为 | 系统行为 |
|---|---|
| 主动点"保存版本" | L3 git commit |
| 主动点"丢弃改动" | 二次确认 → 服务端幂等 discard；只有成功/replay 后清 L1，回到 git_ref |
| 关 tab（beforeunload） | best-effort flush L1 / PATCH L2；不承诺浏览器一定等待完成 |
| 浏览器崩溃 | 从最近一次成功 L1/L2 checkpoint 恢复；L1 onChange 窗口最多 5s |
| 切设备 | L2 已在服务端，新设备读到草稿 |
| 离开编辑器但页面不关 | 弹窗询问"未保存草稿，是否继续编辑 / 丢弃 / 保留为草稿" |

**版本历史 API 薄封装**（git 自带）：
- `GET /chapters/{id}/versions` → cursor 分页返回 `ChapterVersionResource[]`；任意可读章节状态可查看
- `GET /chapters/{id}/versions/{sha}` → 返回该 immutable SHA 的完整 markdown
- `GET /chapters/{id}/diff?base=&head=` → 返回 unified diff；`diff_truncated=true` 时必须明确提示不完整
- `POST /chapters/{id}/revert` body `{ chapter_revision, target_sha, commit_message, submit_for_review }` → 创建新的前向 commit，
  更新 git_ref + revision；不是 git reset，也不删除任何历史版本

M1 只在 USER_REVIEW / APPROVED 显示 revert。确认弹窗展示 target SHA / message / 当前 chapter revision；
`[恢复后重新提交审核]` 默认开启，关闭须由用户明确操作。存在 L2 时提示“恢复已发布版本不会删除未发布草稿”，成功后完整
保留 L2；由于 chapter revision / git ref 已变化，本地 L1/L2 下次初始化按三项围栏进入显式冲突，不自动把草稿贴到新版本。
一次点击冻结 `chapter.revert:<uuidv7>` 与完整 body，未知结果 same-key 对账；成功后刷新 Chapter/Versions/Diff/Draft。
公开冲突只有 `chapter.revision_conflict`；`content_safety.revert_blocked` 零改动并引导选择其它版本。
若 current Rule revision 新于 latest report basis，revert toggle 与 publish 一样强制 on；true body 携
`review_rule_id/review_rule_revision`，成功事务创建自动审核 request。false 绕过由后端 `review.intent_requires_review` 拒绝。

**EventStore 事件**（手动编辑 + 发布的审计链）：
- `chapter.draft_autosaved`（设计保留；#19 已确认 M1 首个 save 纵切暂不写，后续独立补；正文永不进事件）
- `chapter.published`（每次 L3 commit）
- `chapter.reverted`（以新前向 commit 恢复旧版本，不是 git checkout/reset）
- `chapter.draft_discarded`（用户主动放弃真实 L2 草稿；无草稿 no-op 不写）

**作者编辑模式 UI 规约**：

| # | 规约 |
|---|---|
| **进入入口** | 章节状态为 USER_REVIEW 或 APPROVED 时，章节审阅区右上角显示 `[编辑章节正文]` 按钮；BACKLOG / DRAFTING / REVIEWING / REVISING / BLOCKED 状态下无此入口 |
| **编辑器** | **TipTap** WYSIWYG markdown 编辑器（基于 ProseMirror，默认隐藏 markdown 源码，作者只见富文本视觉，类 Word 体验）；顶部工具栏 `[B] [I] [H1▾] [• 列表] [❝ 引用] [↶] [↷]`；右侧 `[</> 源码]` toggle 默认关闭，供懂 markdown 的高级作者用；支持 Ctrl+B / Ctrl+I 等快捷键 + Word / Docs 粘贴自动转 markdown；编辑器内置字符级 undo / redo（Ctrl+Z/Y），不与 D4 项目级 undo/redo 决议冲突；支持的 markdown 子集：段落 / H1-H4 / 粗体 / 斜体 / 有序无序列表 / 引用 / 行内代码 / 代码块 / 链接 / 分隔线。输入含表格 / raw HTML / 自定义扩展等未支持结构时，必须原字节保留并进入带明确提示的 source-only fail-closed；用户移除全部未支持结构前不得走富文本 serializer，禁止静默丢内容。 |
| **本章创作意图** | 编辑器内侧栏直接编辑当前 Rule 的 author intents；显示 Rule revision 与保存状态。新增/修改意图后重审 toggle 强制 on；Reviewer 把它视为有意变化而非豁免。M1 不自动写 Outline/图谱。 |
| **草稿状态指示** | (1) 进入章节时若 `draft_content_temp ≠ null`，顶部黄色横幅"你有未保存草稿（最后修改于 X 分钟前 / 来自另一台设备）" + `[继续编辑] [丢弃] [对比当前版本]`；(2) 编辑模式下右上角 Google Docs 风格指示器：🟢 已保存到云 / ⚪ 保存中… / 🔴 保存失败 [重试] / 🟡 离线 - 已存本机 |
| **退出 / 保存按钮** | 工具栏右侧三按钮 `[保存版本]`（主，触发 L3） / `[丢弃]`（次，二次确认后先调服务端 discard，成功才清 L1） / `[退出编辑]`（点击或导航离开时若有未保存改动弹三选项弹窗：保存为版本 / 保留草稿稍后再编 / 丢弃改动） |
| **保存版本弹窗** | 输入框 `版本备注（可选）` 默认 `Manual edit at HH:MM` + 永久 toggle `[ ] 保存后重新提交审核`（Rule basis 未变化时默认 off，commit 后自动重置） + 启发式建议（改动 > 200 字符 / 改动段落数 > 2 / 涉及对话引号 / 涉及人物名时自动勾选并提示"建议重审"）；Rule/intent revision 新于 latest report 时 toggle 强制 on 且不可关闭 + `[确认保存]` |
| **多 tab / 启动恢复冲突弹窗** | 触发：启动时三项版本围栏不一致，或 L2 自动保存 / L3 主动保存收到 409；标题 `另一会话已编辑过本章节`；左面板"本端未保存改动（含 chapter/git/draft 基线）"；右面板"服务端当前 L2/L3（含同组三项围栏）"；3 按钮 `[用本端覆盖]` / `[接受对端，丢弃本端]` / `[稍后处理（手动对比合并）]`——Phase 1 不做自动合并，手动合并 = 在编辑器内复制粘贴后再点"用本端覆盖"；时间戳只显示，不排序胜负。 |
| **状态机过渡** | 默认 commit 不改 status（USER_REVIEW → USER_REVIEW、APPROVED → APPROVED），commit message `[author] edit: <subject>`；toggle 开启时 USER_REVIEW / APPROVED → REVIEWING，commit message `[author] re-review: <subject>`；APPROVED 后走重审需明确开启 toggle 避免误触，commit message 含 `re-review after approved` 上下文（详细规约见 ../cross-cutting/git-governance.md §2） |

## Phase 2 演进

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 字段级 OT/CRDT（多 tab 编辑同一段落不冲突） | Yjs / ShareDB 重写编辑器 | revision / draft_revision 字段保留作 fallback；EventStore 已记录字段级事件 |
| 多人实时协作（Presence + 协同光标） | 新增 WebSocket 通道 + Y.Awareness（与现有 SSE 并存） | EventEnvelope 抽象已与传输层解耦；sticky session 已稳定单实例 |
| **真正的自动版本保存（L4 自动 commit）** | (1) USER_REVIEW 阶段每次状态变化（如 Reviewer 出报告 / 用户做出 review 决策）自动 commit；(2) 作者编辑模式按 1 / 5 分钟节奏自动 commit；版本列表通过 commit message tag 区分"自动" vs "作者主动 / Writer 生成"，UI 默认折叠"自动"项 | git 仓库结构 + 4 个版本 API 已就位；只需新增定时器 + commit message 规约 |
| 离线编辑的 CRDT 同步（多端冲突自动合并） | CRDT 天然支持 | Phase 1 已支持基础离线（PWA + IndexedDB + Background Sync，详见 §10.9）；CRDT 是 Phase 2 升级 |
| 图谱定位回源头工作台 | 图谱节点点击跳转大纲 / 细纲 / 章节段落 | §6.0 派生性原则已锁定方向 |



## 关联文档

- `../architecture.md §10.8` — 前后端状态同步协议（含状态分层 + 事件传输层 + 本节为 §10.8.3）
- `../cross-cutting/concurrency-w-plus.md` — W+ 并发方案（编辑器 draft_revision 行级乐观锁）
- `pwa-offline.md` — PWA 离线编辑与 L1 localStorage 协同
- `../archive/progress.md` — 2026-04-27 P0 D1-D7 + A1-A6 决议
