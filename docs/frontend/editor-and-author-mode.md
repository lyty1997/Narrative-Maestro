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
| **L1 localStorage**（增强）| 编辑器 onChange 节流 5s + 同步状态变化触发 | 浏览器本地 `nm:drafts:{project_id}:{chapter_id}` | 单端崩溃 / 刷新保护，零延迟；**保留所有未同步草稿 + 同步失败永久保留**（兜底 git+PG 全失败场景）；已 commit 到 git 的草稿 7 天后自动清理（每次进入项目工作台时扫描 `nm:drafts:*`）；**用户主动导出的 .md 文件不在缓存范围**（属用户文件系统，系统不参与）；详见 `eventstore-spec.md §8.4` |
| **L2 服务端草稿字段** | 静默 5 秒 OR 60 秒强制 OR 切 tab beforeunload；显式读取/丢弃 | `GET/PATCH /chapters/{id}/draft` + `POST /chapters/{id}/draft/discard`，权威列为 content/revision/session/server timestamp | 跨设备 + 多 tab 共享草稿；完整正文只由专用 GET 返回且 `no-store` |
| **L3 git commit** | 用户主动点"保存版本" / 退出编辑器选择"保存为版本" | 新 git commit，更新 `chapters.git_ref` + `chapters.revision`，清空 L2 content/session/time 并推进 draft_revision | 作者主动的版本快照，git history 干净 |

**Writer 流式生成的写盘时机**（与 L3 同源但路径不同）：M1 流式期间由 Gateway 在内存聚合正文并实时推送，正文 chunk 不写 EventStore；客户端断开后服务端仍继续生成，刷新时读取最终章节状态。完整输出先通过 L3 内容扫描，DRAFTING.done 时才由系统自动 commit 一次到 git，更新 git_ref + revision，commit message `[writer] draft: <subject>`（详细规约见 ../cross-cutting/git-governance.md §2）。后续作者在 USER_REVIEW / APPROVED 状态下的手动编辑走 L1+L2+L3 三层；commit message `[author] edit: <subject>`。两类 commit 在版本列表中通过 source 前缀可视化区分。chunk 持久化与按 sequence 续传留 Phase 2。

**多 tab 编辑同一章节**走 `draft_revision` 独立乐观锁（与 `chapters.revision` 分离，避免高频草稿 PATCH 影响主行 revision）：
- tab A 编辑 + PATCH `/chapters/{id}/draft` body `{ draft_revision: 12, content: "..." }` → 服务端 → 13
- tab B 进入编辑读到 draft_revision=13 + tab A 的最新草稿（多 tab 看到相同未提交内容）
- tab B PATCH 带 13 → 14；tab A 仍持 12 → 409 → 弹窗"另一会话已编辑过草稿，是否合并 / 覆盖 / 放弃"

**L2 正常读取**：编辑器打开先 `GET /api/v1/chapters/{id}/draft`，读取完整 content/revision/session/server timestamp；
`ChapterResource.has_unpublished_draft` 只用于列表/横幅摘要，409 current 只用于冲突，不得被当作正常读接口。无草稿固定返回
content/session/time 全 null；空字符串仍是存在的草稿。GET 对任何 visible active chapter 可读，避免状态并发变化后草稿失联，
但编辑入口与写命令仍只允许 USER_REVIEW / APPROVED。

**用户主动丢弃**：二次确认后调用 `POST /api/v1/chapters/{id}/draft/discard`，body 只带当前
`draft_revision`，并冻结 `chapter.draft.discard:<uuidv7>`。服务端成功或 same-key replay 且确认
`has_unpublished_draft=false` 后才清 L1；409/422/5xx/未知结果保留 L1。客户端不提交旧 `draft_session_id`，它只由服务端
写入 `chapter.draft_discarded` 审计。真实清理把 content/session/time 全置 null 并推进 draft_revision；匹配 revision 的无草稿
请求是无事件 no-op，stale revision 始终 409。

**用户主动 commit**：`POST /chapters/{id}/publish` body `{ draft_revision, commit_message }` → 校验后把 draft_content_temp commit 到 git → 新 SHA → 更新 git_ref + chapters.revision++ → 清空 draft_content_temp / draft_session_id / draft_updated_at，并把 draft_revision 推进 1（不是置空或归零）。

**离开编辑器路径**：

| 用户行为 | 系统行为 |
|---|---|
| 主动点"保存版本" | L3 git commit |
| 主动点"丢弃改动" | 二次确认 → 服务端幂等 discard；只有成功/replay 后清 L1，回到 git_ref |
| 关 tab（beforeunload） | 强制 PATCH L2 一次（草稿不丢） |
| 浏览器崩溃 | L1 + L2 都已有，重开恢复 |
| 切设备 | L2 已在服务端，新设备读到草稿 |
| 离开编辑器但页面不关 | 弹窗询问"未保存草稿，是否继续编辑 / 丢弃 / 保留为草稿" |

**版本历史 API 薄封装**（git 自带）：
- `GET /chapters/{id}/versions` → 返回 `[{commit_sha, commit_msg, author, created_at, summary?}]`（封装 `git log`）
- `GET /chapters/{id}/versions/{sha}` → 返回该版本完整 markdown（封装 `git show`）
- `GET /chapters/{id}/diff?base=&head=` → 返回 unified diff（封装 `git diff`）
- `POST /chapters/{id}/revert` body `{ commit_sha }` → 创建反向 commit，更新 git_ref + revision

**EventStore 事件**（手动编辑 + 发布的审计链）：
- `chapter.draft_autosaved`（设计保留；#19 已确认 M1 首个 save 纵切暂不写，后续独立补；正文永不进事件）
- `chapter.published`（每次 L3 commit）
- `chapter.reverted`（以新前向 commit 恢复旧版本，不是 git checkout/reset）
- `chapter.draft_discarded`（用户主动放弃真实 L2 草稿；无草稿 no-op 不写）

**作者编辑模式 UI 规约**：

| # | 规约 |
|---|---|
| **进入入口** | 章节状态为 USER_REVIEW 或 APPROVED 时，章节审阅区右上角显示 `[编辑章节正文]` 按钮；BACKLOG / DRAFTING / REVIEWING / REVISING / BLOCKED 状态下无此入口 |
| **编辑器** | **TipTap** WYSIWYG markdown 编辑器（基于 ProseMirror，默认隐藏 markdown 源码，作者只见富文本视觉，类 Word 体验）；顶部工具栏 `[B] [I] [H1▾] [• 列表] [❝ 引用] [↶] [↷]`；右侧 `[</> 源码]` toggle 默认关闭，供懂 markdown 的高级作者用；支持 Ctrl+B / Ctrl+I 等快捷键 + Word / Docs 粘贴自动转 markdown；编辑器内置字符级 undo / redo（Ctrl+Z/Y），不与 D4 项目级 undo/redo 决议冲突；支持的 markdown 子集：段落 / H1-H4 / 粗体 / 斜体 / 有序无序列表 / 引用 / 行内代码 / 代码块 / 链接 / 分隔线（不支持复杂表格 / HTML 嵌入 / 自定义扩展，避免 markdown ↔ 富文本转换丢信息） |
| **草稿状态指示** | (1) 进入章节时若 `draft_content_temp ≠ null`，顶部黄色横幅"你有未保存草稿（最后修改于 X 分钟前 / 来自另一台设备）" + `[继续编辑] [丢弃] [对比当前版本]`；(2) 编辑模式下右上角 Google Docs 风格指示器：🟢 已保存到云 / ⚪ 保存中… / 🔴 保存失败 [重试] / 🟡 离线 - 已存本机 |
| **退出 / 保存按钮** | 工具栏右侧三按钮 `[保存版本]`（主，触发 L3） / `[丢弃]`（次，二次确认后先调服务端 discard，成功才清 L1） / `[退出编辑]`（点击或导航离开时若有未保存改动弹三选项弹窗：保存为版本 / 保留草稿稍后再编 / 丢弃改动） |
| **保存版本弹窗** | 输入框 `版本备注（可选）` 默认 `Manual edit at HH:MM` + 永久 toggle `[ ] 保存后重新提交审核`（默认 off，commit 后自动重置） + 启发式建议（改动 > 200 字符 / 改动段落数 > 2 / 涉及对话引号 / 涉及人物名时自动勾选并提示"建议重审"）+ `[确认保存]` |
| **多 tab 冲突弹窗** | 触发：L2 自动保存或 L3 主动保存收到 409 时；标题 `另一会话已编辑过本章节`；左面板"本端未保存改动 (基于 draft_revision=X)"；右面板"服务端最新草稿 (revision=Y)"；3 按钮 `[用本端覆盖]` / `[接受对端，丢弃本端]` / `[稍后处理（手动对比合并）]`——Phase 1 不做自动合并，手动合并 = 在编辑器内复制粘贴后再点"用本端覆盖" |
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
