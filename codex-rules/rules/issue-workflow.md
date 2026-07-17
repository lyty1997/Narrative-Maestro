<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《Issue 规则》涉及的工程纪律、执行边界与验证要求。
-->

# Issue 规则

> 适用于新模块、跨模块契约或复杂多步任务；纯文档 / 单文件小修可豁免。

## 开工条件

- 写明对外接口（函数、路由、事件）及逐字段输入 / 输出、可选性、枚举、错误结构。
- 标明 `tenant_id`、`project_id`、`revision`、`cause_event_id` 等跨层字段的提供方与注入层，并与上下游 issue 互链。
- 上下游未就绪时用 mock / stub / fixture 覆盖正常及至少一条异常路径；把测试输出、日志或截图作为验收证据。无输入输出证据不得 Done。

## 拆解

- 跨多模块 / 状态或无法一次闭环时，先拆可独立验收的 sub-issue；父 issue 只汇总里程碑。
- 用 blocks / blocked-by 表达顺序；单项以半天到两天可闭环为参考，仍跨 3+ 模块则继续拆。
- 一次推进一个有证据的闭环，避免多个半成品并行；契约变更先更新真相源，收尾按 [`codex-workflow.md`](codex-workflow.md)。
