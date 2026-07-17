<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：说明 GitHub 分支保护规则的配置项与核验清单。
-->

# Branch Protection Checklist

GitHub 分支保护属于远端仓库设置，不能只靠代码文件生效。仓库创建后按下面配置：

- `main` 禁止直接 push。
- 合并 `main` 必须通过 pull request。
- 至少 1 个 review 才能 merge。
- Required status checks 至少包含 `Typecheck, lint, and tests` 与 `Dev services and migration`。
- 开启 stale review dismissal，避免旧 review 覆盖新提交。
- 管理员是否可绕过由项目 owner 决定；默认不绕过。
