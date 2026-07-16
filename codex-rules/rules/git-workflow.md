# Git / CI 规则

## 分支与提交

- `main` 为发布分支，不直提；`dev` 为开发主干。长期分支用 `feature/s{N}-*`、`bugfix/*`、`release/*`；Codex 临时分支默认 `codex/*`，用户指定优先。
- commit header：`<type>(<scope>): <English> / <中文>`，总长不超过 100；`type` 为 `feat|fix|docs|style|refactor|test|chore`。以 commitlint 为最终判据。
- 不写 AI / 模型署名或无关 footer；一个 commit 对应一个可验收意图，不混合纯格式化与行为改动。
- 提交前验证、密钥检查、spec / progress 同步遵循 [`codex-workflow.md`](codex-workflow.md)。

## Push / PR 后闭环

- push 或 merge 后必须观察 `.github/workflows/ci.yml`；PR 用 `gh pr checks <n> --watch`，直接分支用 `gh run list --branch <branch>` 定位后 `gh run watch <id>`。
- 任一必需 job 失败：定位根因 → 本地复现 / 修复 → 重跑 → push → 再观察，直到绿色。
- CI 红色或状态未知不得汇报完成。CLI 特殊坑按关键词检索 [`../known-issues.md`](../known-issues.md) 的 GitHub / CI topic。
