<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《Markdown 图规则》涉及的工程纪律、执行边界与验证要求。
-->

# Markdown 图规则

> 修改含 PlantUML 的文档时，同时加载并执行 [`markdown-plantuml` skill](../skills/markdown-plantuml/SKILL.md)。

- 架构、流程、时序、状态和关系图统一用 fenced `plantuml`；不用 Mermaid、截图或手写 SVG/PNG。纯目录结构保留文本树。
- 图型按语义选：静态依赖→组件图，请求响应→时序图，流水线 / 算法→活动图，生命周期→状态图，多参与者内部步骤→泳道图；不默认泳道图。
- 修改后编译文件内全部图并确认产物非空；缺 Java / jar 时明确“未完成本地编译”，不得声称验证通过。
- 兼容性：泳道换行用 `\n`；活动图分支内不切泳道；时序图只 activate 被调方；箭头用 ASCII；复杂中文标点从简。
- Codex 不维护 Markdown HTML 预览；只验证 PlantUML 源码与编译产物。
