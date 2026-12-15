<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《PWA 离线支持》的设计内容、约束与维护边界。
-->

# PWA 离线支持

> 前端模块 | 真相源 | 与 `../architecture.md §10.9` 顶层指针 + `editor-and-author-mode.md` §10.8.3 三层保护 联动
>
> 覆盖高铁 / 航班 1-2 小时创作场景。Phase 1 限定能力范围（仅 USER_REVIEW 阶段编辑章节正文 + 灵感记录），不支持离线 LLM 调用 / 新建章节 / 图谱编辑。

---

## PWA 离线支持

Phase 1 必须支持作者**离线创作**（覆盖高铁 / 航班 / 网络抖动 / 信号弱场景）。系统作为 PWA（Progressive Web App）运行，提供离线读 + 离线编辑 + 网络恢复后自动同步能力。

### 1. 离线支持的能力范围

| 能力 | 离线 | 说明 |
|---|---|---|
| 阅读已生成章节（USER_REVIEW / APPROVED） | ✅ | 进入项目时预缓存最近 N 章正文 + 大纲 + 角色卡到 IndexedDB |
| 编辑一章正文（手动改） | ✅ | L1 localStorage / IndexedDB 暂存；网络恢复后自动同步 L2 |
| 阅读大纲 / 细纲 / 图谱 / 审核报告 | ✅ | 只读模式 |
| 灵感记录（自由文本） | ✅ | 写入 IndexedDB；网络恢复后同步 |
| 新建章节 | ❌ | 需要服务端创建仓库 path、状态机切换 |
| 跑 LLM 生成 / 审核 / 抽取 | ❌ | LLM 调用必须服务端 |
| 图谱手动编辑 | ❌ | 与 §6.0 派生性原则一致：图谱完全只读 |
| 章节状态切换（如 USER_REVIEW → APPROVED） | ❌ | 状态机切换必须服务端 |

### 2. 技术栈

- **PWA 框架**：next-pwa（Next.js App Router 适配）
- **离线数据存储**：IndexedDB（用 `Dexie.js` 封装；localStorage 5-10MB 容量不够装多章正文）
- **后台同步**：Service Worker + Background Sync API
- **应用 shell 缓存**：Workbox（HTML / JS / CSS / 字体的 stale-while-revalidate 策略）

**Dexie.js 决议**：Phase 1 离线数据不是简单 key-value，而是本地小型数据库 + 同步队列。Dexie.js 负责浏览器本地 schema、版本升级、索引查询、批量读写和 `pending_sync` 队列存取；不启用 Dexie Cloud，不引入第三方同步服务。同步协议仍由本项目后端 API + Background Sync 控制。`idb` 不作为默认封装。

### 3. 同步流程

```
[在线时]
  - Service Worker 拦截 API 响应，将关键数据（章节 / 大纲 / 角色 / 审核报告）写入 IndexedDB
  - 用户编辑章节 → L1 localStorage → L2 服务端 PATCH → 成功

[离线时]
  - 应用从 Service Worker + IndexedDB 读取上次缓存的数据
  - 编辑章节正文 → 写入 IndexedDB 队列（'pending_sync:chapter:{id}'）+ L1 localStorage
  - 用户尝试触发"新建章节 / 跑 LLM" → toast "离线状态，此操作需要网络"

[网络恢复]
  - Service Worker 检测网络恢复 → 触发 Background Sync API
  - 遍历 IndexedDB pending_sync 队列，按顺序 PATCH L2 → 成功后从队列移除
  - 离线期间累积内容被服务端 ContentSafetyService 检查（../cross-cutting/content-safety.md §1）→ 拦截则走多 tab `editor-and-author-mode.md` A5 冲突弹窗流程
  - 用户主动 commit L3 操作通过 idempotency_key 保证不重复 commit
```

### 4. 与 `editor-and-author-mode.md` 三层保护协同

| 层 | 离线行为 |
|---|---|
| **L1 localStorage**（增强） | 离线时正常工作；编辑器 onChange 节流 5s 写本地；网络无关 |
| **L1+ IndexedDB**（新增） | 大体量数据（多章正文 / 大纲 / 图谱）的离线缓存 + pending_sync 队列 |
| **L2 服务端草稿** | 离线时跳过；网络恢复后 Background Sync 队列回放 PATCH |
| **L3 git commit** | 离线时跳过；网络恢复后用户主动 commit；幂等保证（idempotency_key + content_hash） |

### 5. 边界与 Phase 2 演进

- **Phase 1 限制**：仅 USER_REVIEW + 编辑一章；不支持新建章节 / LLM 调用 / 图谱编辑（与高铁 / 航班 1-2 小时编辑场景匹配）
- **Phase 2**：CRDT 多端实时合并 + 离线 LLM 队列（先排队，网络恢复后串行触发） + 完整离线图谱浏览
- **不做**：完整的离线 LLM（本地小模型 fallback）—— Phase 2 远期评估

### 6. M3 账号级灵感集与离线编辑

[灵感集 #347](https://github.com/lyty1997/Narrative-Maestro/issues/347) 允许作者在手机上立即记下文字，离线也能保存，无须先选书。支持分类、标签、搜索、归档，创建未来作品时可从本人灵感中选取素材。记录下一部的创意不创建第二部在创作品。M1 的作品内讨论与后续结构化简报 #138 不代替灵感集。

**谁能用这些文字**

- 收集箱归当前账号。登录身份决定归属。本机缓存、同步队列、搜索、索引和回读都须按用户隔离。退出换号不能把旧队列送给新用户。
- Director 默认只取本书关联材料。作者可明确选取本人其他素材给本次使用。临时选取不能扩大为对整个账号的持续读取。关联、同步和归档不自动采纳、改正文或更新正式事实。
- 区分“已保存在本机”“等待同步”“已同步”和需要处理的冲突。只有服务端已核实保存才显示已同步。重开可查看未完成记录。联网或再次打开后继续同步，同一条重传不重复入库。
- 例子。作者在手机离线时给《甲》记下“让阿岚归还钥匙”，在电脑提前完结《甲》并开写《乙》。重连后这条记录仍按原归属处理，不能自动交给《乙》或改动已完结作品。单独存给未来的创意可由本人选入《乙》。另一账号没有搜索结果或正文。
- 记录“请帮我写一章”只保存为文字。文件变动、同步、索引和待办均不能启动第三方 Agent 或触发未授权的模型消费。外部入口与常驻程序见[架构 §2.5](../architecture.md)。手机记灵感不依赖电脑在线。

#### 6.1 同步设计与冲突验收

下方保留既有同步设计。账号归属、授权范围、分类、归档、队列和冲突回读的具体接口、字段和迁移须在实施前确认。

多端新增分别保存，修改和删除要核对服务端版本。客户端时间仅供显示和排查。无法合并时保留可找回的原文和当前版本，提示作者选择，不能只留下内容摘要。

| 场景 | 处理 |
|---|---|
| 多端同时**新增**灵感 | 各自 INSERT 独立 record（id 客户端用 UUIDv7 生成保证全局唯一），无冲突 |
| 多端同时**修改**同一条 | 服务端版本已变化时停止覆盖，保留本机输入和服务端原文。作者决定采用哪份，脱敏事件仅记录处置依据。 |
| 离线**删除** + 服务端有更新 | 联网同步时一次性 toast「该灵感已在另一设备 X 分钟前修改，是否仍要删除？」`[确认删除]` / `[保留远端版本]`；用户决策 |
| 离线**新增 + 删除**同一条（同设备） | 操作合并为 noop，不进队列 |

**原有 `inspirations` 字段提案**（待补账号归属、分类与归档，未作为实施契约批准）
- `id` (PK，UUIDv7 客户端可生成)
- `project_id`（可空，允许任何阶段留存未绑定作品的灵感，不能用当前打开的作品替换原归属）
- `content` (text，自由文本)
- `tags` (jsonb)
- `device_id` (text，设备指纹)
- `client_updated_at` (timestamptz，客户端本地修改时间，仅用于同设备队列排序 / UI 提示 / 排障弱信号，不用于跨设备强判定)
- `revision` (int，行级乐观锁，与 W+ 方案一致)
- `created_at` / `updated_at` (服务端时间戳)

**前端实现**（IndexedDB pending_sync 队列）：
- 离线操作：`{ op: 'create' | 'update' | 'delete', record, client_updated_at, idempotency_key }` 入队
- 联网恢复后：按同设备队列顺序 PATCH 服务端 `/inspirations/{id}`；服务端以接收时间、revision、idempotency_key 和必要的用户确认为准 resolve
- **不做复杂手动合并 UI**（与章节正文的多 tab 冲突 UI `editor-and-author-mode.md` 区分）——灵感不做逐字 merge；必要时只给“保留服务端 / 确认覆盖”这种轻量决策

**EventStore 事件**：
- `inspiration.created` / `inspiration.updated` / `inspiration.deleted`
- `inspiration.update_conflict_discarded`（revision 冲突败方留痕，便于审计与可选恢复）



## 关联文档

- `../architecture.md §10.9` — 架构级摘要指针
- `editor-and-author-mode.md` — 章节正文三层保护（L1 localStorage + L2 服务端 draft_content_temp + L3 git commit），与 PWA 离线编辑协同
- `../cross-cutting/concurrency-w-plus.md` — 后台同步遇到 revision 冲突时走 W+ 方案
- `../backend/data/eventstore-spec.md §4.10` — `inspiration.*` 命名空间（4 事件）
- `../archive/progress.md` — 2026-04-27 P2-2 灵感离线合并决议

