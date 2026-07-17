<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：说明《Git 工作流》涉及的主要内容、使用边界与维护入口。
-->

# Git 工作流

## 工作区与分支

- `main` 为发布分支，不直提；`dev` 为开发主干。长期分支使用 `feature/s{N}-*`、`bugfix/*`、`release/*`。
- 不擅自切分支、重置、rebase 或丢弃改动；需要新分支时默认使用 `codex/` 前缀，除非用户另定策略。
- 手工编辑使用 `apply_patch`。临时 mutation 使用独立备份并在复原后比对哈希；禁止在脏工作区使用 checkout / restore 回退文件。

## 提交

仅在用户要求时提交或 push。提交前确认：

- `git status` / diff 只包含本任务变更；
- 相关门禁已通过，或未运行原因已明确；
- 不包含密钥、token、真实账户或资金隐私；
- spec / progress 已按 [`codex-workflow.md`](codex-workflow.md) 同步。

提交信息使用以下完整格式；不能只写双语主题，也不能在正文重复主题而不说明实际变化：

```text
<type>(<scope>): <English subject> / <中文主题>

改动：
- 具体修改了哪些模块、接口、数据流或行为。

影响：
- 说明用户可见行为、兼容性、审计 / 安全边界及未改变的关键语义。

验证：
- 写明实际运行的测试、lint、typecheck、门禁及其结果；未运行的项目须说明原因。

边界 / 遗留：（有则填写）
- 说明未纳入本提交的范围、后续 issue 或已知限制。
```

- 主题必须遵守仓库 hook 约定的 `<type>(<scope>): <English> / <中文>`，总长不超过 100；`type` 为 `feat|fix|docs|style|refactor|test|chore`，具体以 commitlint 为最终判据。
- 所有人工创建的功能、修复、重构、测试与文档提交，正文至少包含“改动 / 影响 / 验证”；内容简单时可以精简，但不得省略。
- 涉及交易、券商、账户、资金、数据模型、外部状态或安全边界时，正文必须明确写出是否触碰真实接口、是否改变风险范围。
- 一个 commit 对应一个可验收意图，不混合纯格式化与行为改动。
- 复杂或多行内容使用消息文件传给 `git commit -F`，避免 shell 转义破坏格式。
- 不添加 AI / 模型署名或无关 footer，不绕过 hook。

## CI

- push 到 `main` / `dev` 或合并 PR 后持续观察 `.github/workflows/ci.yml`；PR 使用 `gh pr checks <n> --watch`，直接分支使用 `gh run list --branch <branch>` 定位后执行 `gh run watch <id>`。
- 最终必须确认 run 为 `completed` 且 `conclusion=success`。
- 任一必需 job 失败：定位根因 → 本地复现 / 修复 → 重跑 → push → 再观察，直到绿色。
- CI 红色、未知或尚未完成时不得汇报完成。CLI 特殊坑按关键词检索 [`../known-issues.md`](../known-issues.md) 的 GitHub / CI topic。
