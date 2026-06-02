# Codex 工程工作流

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 本文档把原 Claude Code 规则改写为 Codex 可执行的项目工作流。Codex 执行编码任务时，本文档与同目录编码规范共同生效。

---

## 1. 工作原则

1. **先设计，后编码**：业务代码开始前，必须确认对应产品设计、技术规范、接口契约已经落地并经用户确认。
2. **真相源优先**：实现前先读 `docs/README.md` 找到对应 spec；不得用历史归档覆盖当前真相源。
3. **小步闭环**：每个任务尽量形成“设计依据 → 实现 → 自动检查 → 测试证据 → 文档同步”的闭环。
4. **失败先分析**：工具、测试、类型检查失败后，先判断原因，再换参数、换工具或修正代码；禁止无脑重复同一命令。
5. **不碰无关改动**：工作区可能已有用户改动；不得回滚、重排或格式化无关文件。
6. **解释要贴近用户背景**：用户不熟悉 TypeScript、数据库、前端和网络通信，但熟悉 Linux、底层资源管理、C/C++/Python；涉及陌生技术时，用通俗解释和熟悉领域类比帮助用户建立心智模型。

---

## 2. 编码前检查

每次进入编码阶段前，Codex 必须完成：

1. 阅读 `AGENTS.md`。
2. 阅读本目录下相关规范：
   - TypeScript：`typescript-coding-rules.md` + `typescript-testing-rules.md`
   - Python 脚本：`python-coding-rules.md`
   - 长生命周期资源：`concurrency-resource-safety.md`
   - Markdown 图：`markdown-diagrams.md`
   - Git：`git-workflow.md`
   - 语言：`language.md`
   - 工具失败：`tool-failure.md`
   - Issue 编写 / 拆解：`issue-workflow.md`
3. 阅读本任务对应的业务 spec。
4. 检查是否存在 `codex-rules/known-issues.md`；若存在，先读相关条目。
5. 明确本次改动边界、验收标准和需要跑的检查。

---

## 3. Codex 执行纪律

- 搜索优先用 `rg`；不可用时用 PowerShell 原生命令。
- 手工改文件用 `apply_patch`；批量格式化可用项目格式化命令。
- 不使用破坏性命令，例如 `git reset --hard`、未确认的递归删除。
- 需要联网、下载依赖、启动外部服务或越权写目录时，按 Codex 审批机制请求用户允许。
- 命令输出要用于决策；不要为了“看起来跑过”而忽略失败。
- 修改 UI 后必须做视觉验证；可用浏览器插件、Playwright 或项目脚本截图，最终要实际查看渲染结果。
- 写代码时注释要服务理解：对状态机、Agent 协作、数据库隔离、并发资源、跨层 DTO、非显而易见的类型设计必须写中文注释。

---

## 4. 实现流程

1. **定位任务**：从 `implementation-plan.md` 找到 task 编号与 DoD。
2. **补齐设计**：若发现接口、schema、状态机或错误码缺口，先更新对应 spec，再写代码。
3. **实现最小切片**：优先交付可独立测试的小模块，避免跨层大爆炸式改动。
4. **先虚构参数验证**：模块接入上下游前，先用 mock、fixture 或测试用例证明输入输出契约成立。
5. **再做模块对接**：对接时检查 DTO、错误码、状态迁移、tenant_id、revision 等契约是否一致。
6. **运行检查**：至少运行本任务相关的 typecheck、lint、test；如果无法运行，要说明原因。
7. **同步文档**：重要设计变更回写真相源 spec；bug 修复追加 `codex-rules/known-issues.md`。
8. **更新进度**：任务结束时追加 `docs/archive/progress.md` 条目，记录时间、主题、完成内容、遗留问题。

---

## 5. 默认质量门禁

TypeScript 项目默认门禁：

```bash
pnpm typecheck
pnpm lint
pnpm test
```

前端 UI 改动额外门禁：

```bash
pnpm dev
# 使用项目脚本、Playwright 或 Codex 浏览器能力截图并人工检查
```

数据库 / 外部服务改动额外门禁：

```bash
pnpm db:migrate
pnpm db:rollback
```

实际命令以 `package.json` 为准；项目尚未初始化时，在 M1.A.01 中创建这些脚本。

---

## 6. 过度工程判断

每个非平凡实现计划都要判断：

- **欠工程**：缺少类型、测试、错误处理、资源回收或接口契约，后续对接风险高。
- **过度工程**：抽象多于当前需求，增加配置面、继承层或通用框架但没有 Phase 1 真实用例。
- **刚刚好**：满足当前 DoD，保留清晰扩展点，不提前实现 Phase 2 行为。

默认选择“刚刚好”：公共抽象只在减少真实重复、隔离风险或匹配既有 spec 时引入。

---

## 7. 收尾清单

- [ ] 对应 spec 已读，必要变更已回写。
- [ ] 类型检查、lint、测试已运行或说明无法运行原因。
- [ ] UI 改动已截图验证。
- [ ] 外部服务、定时器、流、DB client、HTTP client 有明确关闭路径。
- [ ] 新 bug 的原因和处理方式已写入 `codex-rules/known-issues.md`。
- [ ] `docs/archive/progress.md` 已追加任务摘要。
- [ ] 最终回复包含改动摘要、验证结果和遗留问题。



