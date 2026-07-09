# Git 工作流

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）

---

## 1. 分支

- `main`：稳定发布分支，不直接提交。
- `dev`：开发主干。
- 人工长期功能分支：`feature/s{N}-{描述}`、`bugfix/{描述}`、`release/{版本}`。
- Codex 临时工作分支默认使用 `codex/{任务描述}`，除非用户指定其他命名。

---

## 2. 提交格式

```text
<type>(<scope>): <English 主题> / <中文主题>
```

中英双语、英文在前，用 ` / ` 分隔英文与中文两段。由 `commitlint`（`.husky/commit-msg` 调用）机器校验，注意 `header-max-length` 上限 100 字符（含 `type(scope): ` 前缀），两段主题都要写简洁。

`type` 取值：

- `feat`
- `fix`
- `docs`
- `style`
- `refactor`
- `test`
- `chore`

常用 `scope`：

- `api`
- `web`
- `shared`
- `agents`
- `data`
- `llm`
- `docs`
- `infra`

示例：

```text
docs(engineering): add codex coding workflow / 增加 Codex 编码工作流
```

提交信息不得包含 AI 署名、模型名称或无关协作者 footer。

---

## 3. 提交前

- 运行与改动相关的类型检查、lint、测试。
- 确认没有密钥、token、密码、真实用户内容进入提交。
- 文档变更确认链接和路径有效。
- 代码变更确认对应 spec / progress 已同步。

---

## 4. Patch 粒度

- 每个可验收 feature 尽量独立提交，便于回滚。
- 大任务拆成文档、基础设施、后端、前端、测试等小提交。
- 不把纯格式化和行为改动混在同一提交里。

---

## 5. push / merge 后 — 必须观察 CI

- push 到 `main`/`dev`，或合并 PR 后，必须主动观察 `.github/workflows/ci.yml` 的运行结果，不能推完/合完就视为任务结束。
- 有 PR 时用 `gh pr checks <PR号> --watch` 跟踪；直接 push 到分支时用 `gh run watch`（或先 `gh run list --branch <分支名>` 找到对应 run 再 `gh run watch <run-id>`）。
- CI 未通过（`quality` / `dependency-audit` / `database` 任一 job 失败）：定位失败原因 → 本地修复并重跑对应命令（`pnpm verify`、`pnpm test:db` 等）验证 → 重新推送 → 再次观察，直到全部转绿。`stability.yml` 是每日 cron + 手动触发，不在 push/merge 即时观察范围内。
- 不允许在 CI 红色或状态未知的情况下汇报任务完成。
