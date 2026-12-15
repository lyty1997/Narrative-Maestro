<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Gitea 治理》的设计内容、约束与维护边界。
-->

# Gitea 治理

> 横切关注点 | 真相源 | 与 `../architecture.md §12.6` 顶层指针 + `../backend/data/data-model.md §Git 仓库布局` 联动
>
> 本文档承载 Phase 1 Gitea 仓库的 lifecycle、commit / tag 规约、写入权限、容量、备份、异常修复。架构层只保留指针；本文档为单一真相源。

---

## Git 仓库治理

Phase 1 章节正文走 Gitea 仓库存储，git 操作对用户**完全不可见**——所有 lifecycle（创建 / commit / tag / branch / clone / push）由系统封装。本节定义 Phase 1 的 Gitea 治理规约。

### 1. 仓库 lifecycle

| 项 | 规约 |
|---|---|
| **初始化时机** | POST /projects 时同步建仓库（调 Gitea API 创建 + 初始化 README.md + main 分支）；失败回滚 PG 事务（与 §8.6 EventStore 跨存储一致性策略一致） |
| **owner / 可见性** | owner = 平台账号 `nm-platform`（统一管理）；visibility = `private` |
| **命名** | M1 实际：内部路径 `git_repo_path = repos/{project_uuid}`（存 PG `projects.git_repo_path`，由 ProjectService 确定性生成）；GiteaClient 据路径末段映射 → owner = `nm-platform` org、repo 名 = `{project_uuid}`。uuid 标识与项目展示名解耦——项目改名**不改仓库名**。多租户按 tenant 分 org（`gitea-internal/<tenant_uuid>/<project_uuid>`）留 Phase 2 评估。 |
| **环境隔离** | dev / staging / prod 各独立 Gitea 实例，通过 `GITEA_BASE_URL` 环境变量配置；数据**不跨环境拷贝** |

### 2. 分支与 commit 规约

- **分支策略**：Phase 1 仅 `main` 分支。"用户实验性改写"通过 §10.7 的 git revert API 实现，不开实验分支。Phase 2 评估"AI 草稿 vs 作者改写并行"再引分支
- **commit message 格式**：`[<source>] <action>: <subject>`
  - source：`writer` / `author` / `system` / `graphbuilder` / `stylist`
  - action：`draft` / `edit` / `revert` / `re-review` / `merge`
  - 示例：`[writer] draft: chapter 1 first version` / `[author] edit: typo fix in paragraph 3` / `[author] re-review: revised character motivation after approved` / `[system] revert: rollback to ch-01-003-approved-r1` / `[graphbuilder] merge: pending patch 42 merged after approved`
  - `source` 表示本次提交来源。作者保存过的稿件可能包含采纳的 AI 片段，导出时另核对[实际采纳情况](content-safety.md)。
- **commit author**：用户的显示名 + 内部邮箱 `<user_id@nm.local>`（外部不可见）
- **commit committer**：平台账号 `narrative-maestro <noreply@nm.local>`
- **commit body**：可选，作者填写的版本备注（../frontend/editor-and-author-mode.md A4 决议中的"版本备注"输入框）
- **Writer 恢复 trailer（#101）**：系统自动 `[writer] draft` commit 的 body 末尾固定写
  `NM-Task-Id: <task_id>` 与 `NM-Content-SHA256: <sha256>`；二者来自 tx1 已持久化的 operation context 与完整正文实算
  hash，用于 Gitea 成功 / PG 结果未知后的精确归属。用户 publish / author edit 不写这两个 trailer；它们不得进入
  prompt、UI 版本备注或日志。恢复时 trailer、正文实算 hash、terminal usage 与 Chapter expected base 必须全部匹配。

### 3. tag 规约（系统自动打，用户不可见）

| 触发 | tag 名 | 说明 |
|---|---|---|
| 章节 APPROVED | `ch-{vol:02d}-{ch:03d}-approved-r{rev}` | 例：`ch-01-005-approved-r2` |
| 卷 COMPLETED | `vol-{N:02d}-completed` | 例：`vol-01-completed` |

历史 tag 只用于定位当时的版本。保存、调卷、回退或重编号后均按[当前定稿判据](../frontend/editor-and-author-mode.md)重新核对，不以 tag 名、相同正文或最后提交人恢复批准。

**不打 tag 的情况**：
- chapter.published 过程（已有 commit SHA + EventStore 事件双轴对齐，无需 tag）
- "回 / 幕"等网文专项粒度（Phase 1 通用范围之外，留 Phase 2 网文模块）
- 用户主动里程碑（用户不感知 git tag 这种底层概念）

### 4. 写入权限与用户访问

- **服务端是唯一写入方**：Phase 1 用户**不能**直接 git push；写入必须走平台 API
- **用户不感知 git**：不暴露 access token；用户视角只有"保存版本 / 版本历史 / 回退 / 导出"业务概念
- **离线工作流**通过 §10.9 PWA + IndexedDB + Background Sync 支持（覆盖高铁 / 航班场景），不靠 git clone
- **原始文本获取**通过[创作资料导出](../frontend/editor-and-author-mode.md)及[后续项目恢复包](../architecture.md)满足，M1 的 Markdown、TXT 和 ZIP 无需用户操作版本库。

### 5. 容量与 git 维护

- 默认依赖 Gitea `git gc auto`
- 章节级 commit 不会快速膨胀（万章项目 ≈ 万 commit + .git 数百 MB）
- Phase 2 评估冷归档（与 EventStore 同步演进）

### 6. 备份策略（RPO 24h / RTO 4h）

- **每日 git bundle 增量**：只打包昨天新增的 commit
- **每周 git clone --mirror 全量**
- 上传到对象存储（与 PG 备份并行；详见 phase1-scope §4.4）
- **Phase 1 单 Gitea 实例 + 备份兜底**（docker-compose 部署）；Phase 2 上线前评估主备方案

### 7. 仓库异常修复

- **fast-forward 失败** → 409（W+ §8.8 已定义）
- **push 失败** → idempotency_key + content_hash 重试（§8.6 / eventstore-spec §8 已定义）
- **仓库异常**（.git/refs 损坏 / disk corruption）→ 备份恢复 + 运维告警；用户视角"保存失败 [重试]"

---



## 关联文档

- `../architecture.md §12.6` — 架构级摘要指针
- `../backend/data/data-model.md §3` — Git 仓库布局（每项目一仓库）
- `../phase1-scope.md §4.4 / §5.10` — Gitea 部署与版本管理范围
- `../archive/progress.md` — 2026-04-27 P1-2 Gitea 治理决议
