<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义 Narrative Maestro 的 Agent 入口、设计门槛与规则导航。
-->

# Narrative Maestro — Agent 入口

> 仅保留默认注入所需约束；具体内容按链接加载，禁止在此复制。

## 硬门槛

- **先设计，后编码。** 实现前从 [`docs/README.md`](docs/README.md) 定位当前真相源。
- Phase 1 既有设计已确认；若任务新增或改变**范围、架构、接口、状态机、数据模型或错误码**，须先更新真相源并获用户确认；否则可依 spec 直接推进。

## 按需导航

- 产品设计 → [`docs/README.md`](docs/README.md)
- 工程规则 → [`codex-rules/README.md`](codex-rules/README.md)；只加载命中 topic，勿全量或递归读取。
