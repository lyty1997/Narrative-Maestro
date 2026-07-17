<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定项目沟通语言、代码注释与文件头元信息的统一要求。
-->

# 语言与注释

## 沟通

- 对话与 `docs/` 使用中文，标准术语 / API 名保留英文；提交格式见 [`git-workflow.md`](git-workflow.md)。
- 用户熟悉 Linux、资源调度、内存管理、C/C++/Python，但正在学习 TypeScript、数据库、前端与网络：先给结论及“为什么 / 解决什么”，再讲实现；优先用熟悉领域类比。
- 首次出现 DTO、SSE、HTTP、cookie、CSRF、RLS、ORM、migration、hook、provider 等术语时，用一句话说明其项目角色。
- 架构担忧先回答结论和权衡，不把问题原样推回用户。

## 文案与注释

- API 错误只返回 `error_code` + `params`；用户文案使用 zh-CN i18n key。
- 中文注释解释“为什么”和边界，不复述代码。必须覆盖非显而易见的业务规则 / 状态机、Agent 编排、跨层 DTO / event / SSE、并发资源生命周期、tenant / RLS / transaction、类型技巧与安全白名单。

## 文件头元信息

- 一方维护且支持注释的源码、测试、脚本、migration、文档及工程配置，文件开头必须声明以下三项，字段名与作者身份保持一致：

  ```text
  作者：lyty1997（Vincent-lu）
  GitHub：https://github.com/lyty1997
  文件摘要：<一句话说明本文件的职责、主要内容或边界>
  ```

- 使用文件格式原生注释语法，不得为写元信息破坏解析；UTF-8 BOM、shebang、Markdown / GitHub front matter、语言指令或法定 license 必须保持其要求的位置，元信息紧随这些前导内容。
- 摘要必须针对当前文件，说明“负责什么 / 约束什么”，不得只复述文件名，也不得写可能随实现细节迅速失真的清单。
- 修改已有文件时保留原有设计说明与法律声明；历史 migration 只增加注释，不改变 SQL 语义。
- 第三方、vendor、外部导入、自动生成、锁文件、二进制文件，以及 JSON 等不支持注释且注入字段会改变语义的机器格式不添加作者头；不得把第三方成果标记为本项目作者所有。
