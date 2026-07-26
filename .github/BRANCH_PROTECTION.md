<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：记录当前 GitHub 分支治理边界与未来可启用的保护规则清单。
-->

# Branch Governance Checklist

## 当前决议

- `main` 是唯一长期维护与发布分支，仍通过 pull request 接收发布变更。
- `dev` 是由项目 owner 人工维护的开发分支，不作为长期保护分支。
- 安全更新若先合入默认分支 `main`，owner 必须在下一次 `dev → main` 发布前把同一修复正向同步到 `dev`，避免后续发布重新带回已修漏洞；`dev` 的常规依赖更新仍随发布 PR 进入 `main`。
- 当前私有仓库套餐不能强制启用 Branch Protection / Rulesets；项目决定不为此升级套餐，因此合并门禁依靠人工核对，不能把本文件误认为已生效的远端规则。
- 合并 `main` 前人工确认 CI 的 `Typecheck, lint, and tests`、`Dependency vulnerability audit`、`Dev services and migration` 三项 job 全绿。

## 套餐能力变化后的可选规则

如未来套餐支持远端保护，仅保护 `main`：

- 禁止直接 push、force push 与删除分支。
- 必须通过 pull request，且分支为最新状态。
- Required status checks 包含上述三个 CI job。
- 单人维护阶段不要求 approval；出现第二位长期维护者后再要求至少 1 个 review，并开启 stale review dismissal。
- 管理员默认不绕过。
