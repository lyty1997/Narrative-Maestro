# Codex 全局工程规范

## 适用范围

这份文件是本机 Codex 的全局入口规范，适用于所有项目。当前仓库的 `AGENTS.md`、用户当轮指令和更具体的项目规范可以补充细节；如果发生冲突，优先遵循更具体且不降低安全底线的要求。

## 默认工作流

- 开始任何编码任务前，先阅读本文件，再阅读当前项目的 `AGENTS.md`（如果存在）。
- 按任务类型阅读 `~/.codex/rules/` 下对应规范：
  - 通用流程：`codex-workflow.md`
  - TypeScript 编码：`typescript-coding-rules.md`
  - TypeScript 测试：`typescript-testing-rules.md`
  - 并发与资源：`concurrency-resource-safety.md`
  - Python：`python-coding-rules.md`
  - Git：`git-workflow.md`
  - 语言：`language.md`
  - Markdown 图：`markdown-diagrams.md`
  - 工具失败：`tool-failure.md`
- 涉及 Markdown 预览、Markdown 内 PlantUML 图新增 / 修改 / 报错修复时，使用全局 skill `markdown-plantuml`。该 skill 应安装在 `~/.codex/skills/markdown-plantuml`，脚本位于其 `scripts/` 目录。
- 先设计后编码：项目已有设计流程时遵循项目流程；没有时，先明确需求、边界、接口、验收标准，再动手实现。
- 实现时优先遵循项目既有架构、代码风格、测试方式和工具链。
- 编码时避免埋雷：不要为了交付用多余兜底掩盖问题；应把问题暴露出来，定位并解决根因。
- 手工编辑优先使用 `apply_patch`；不得回滚用户已有改动。
- 代码改动后运行相关 typecheck / lint / test；无法运行时说明原因。
- UI 改动必须做实际渲染或截图验证。
- 工具失败后先分析原因再换方式处理，禁止无脑重复同一失败调用。
- 任务结束时汇报改动摘要、验证结果和遗留问题。

## 安全底线

- 不执行破坏性命令，除非用户明确要求并确认风险。
- 不泄露、打印或提交密钥、token、密码、真实用户隐私数据。
- 不绕过类型检查、lint、测试或安全规则来制造“通过”。
- 不在未经确认的情况下扩大任务范围或做无关重构。
