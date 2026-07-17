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
| **章节正文（编辑中草稿）** | `chapters.draft_content_temp` 字段 + 前端 localStorage | 三层保护（L1 localStorage / L2 服务端草稿字段 / L3 用户主动 commit），多 tab 走 `draft_revision` 独立乐观锁；详见 ../frontend/editor-and-author-mode.md |
| **章节元数据 / 大纲 / 细纲 / 叙事线** | PostgreSQL（`chapters` / `outlines` / `rules` / `plotlines`） | 行级乐观锁：4 张表加 `revision: int`，`UPDATE WHERE revision = ?`，冲突返回 409 |
| **`DRAFTING.streaming` 期间的章节** | Valkey 短租约 | 进入 streaming 时 `SET lock:chapter:{id} EX 30 NX`，10s 滚动续期；唯一的悲观锁场景，防止多端同时触发 LLM 生成 |
| **图谱实体（characters / plot_events / foreshadowings 等）** | PostgreSQL | **Phase 1 不加 revision**——图谱完全只读，不接受用户手动编辑（§6.0 派生性原则），无用户级并发；GraphBuilder 的 pending 机制（§6.6）覆盖机器抽取层的并发 |

### 2. 字段级 PATCH

结构化字段（4 张表）走 PATCH 接口，行级 revision 仅检查"行有没有被改过"，**不限制并发改同行的不同字段**：

- 请求：`PATCH /outlines/{id}` body: `{ revision: 12, fields: { title: "新标题" } }`
- 服务端 revision = 12 → UPDATE 成功，revision → 13，返回新 revision
- 服务端 revision ≠ 12 → 409 Conflict + 服务端当前 revision + 当前完整行内容

实际效果：tab A 改 plotline 的 `description` + tab B 改 plotline 的 `type`，先提交者成功；后提交者收到 409，需要弹窗对比合并。**"同行不同字段"也会触发冲突**——这是 W+ 与飞书级 OT/CRDT 的明确差距，留 Phase 2 演进。

### 3. 冲突处理 UI

服务端 409 响应附带：
- 客户端提交时的 revision
- 服务端当前的 revision + 当前完整行内容

前端弹窗（参见 §10.4 故事结构工作台规约）：
- 左：本端未保存改动（基于 revision X）
- 右：服务端最新内容（revision Y）
- 操作：保留本端覆盖 / 接受服务端丢弃本端 / 手动合并后重新提交

章节正文（git）的 fast-forward 失败走相同流程，对比粒度为整章 markdown，前端调 git diff 渲染。

### 4. EventStore 与 revision 的关系

每次成功 PATCH / 章节 commit 都写 EventStore 事件（按 `eventstore-spec.md §5` 命名规范：`chapter.metadata_updated` / `outline.node_updated` / `plotline.updated` / `rules.updated`），payload 携带 `before_revision` 与 `after_revision`，为冲突追溯提供完整证据链。

### 5. Phase 2 演进

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 字段级 OT/CRDT（同字段并发不冲突） | Yjs / ShareDB 重写编辑器 | revision 字段保留作 fallback；EventStore 已记录字段级事件 |
| 多人实时协作（Presence + 协同光标） | WebSocket 双向通道 + Y.Awareness | sticky session 已支持单实例稳定连接 |
| 图谱实体并发控制 | 高频字段加 revision | 数据模型已就位 |
| 离线编辑同步 | CRDT 天然支持 | 字段级 PATCH 接口已存在 |



## 关联文档

- `../architecture.md §8.8` — 架构级摘要指针
- `../frontend/editor-and-author-mode.md` — 多 tab 冲突 UI（本节 §3 在前端的具体实现）
- `../backend/data/data-model.md` — chapters / outlines / rules / plotlines 4 张表 revision 字段
- `../archive/progress.md` — 2026-04-27 P0-1 W+ 方案决议
