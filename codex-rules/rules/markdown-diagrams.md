<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《Markdown 图规则》涉及的工程纪律、执行边界与验证要求。
-->

# Markdown 图规则

> 选型与产物契约见 [`document-diagram-system.md`](../../docs/cross-cutting/document-diagram-system.md)。使用 PlantUML 时加载 [`markdown-plantuml`](../skills/markdown-plantuml/SKILL.md)；使用 Archify 时完整读取 [canonical Archify Skill](../../.claude/skills/archify/SKILL.md)。

- PlantUML 用于 Markdown 内联、强调文本 diff 的组件图、时序图、活动图、状态图、ERD 与泳道图；Archify 用于需要 canonical PNG、GitHub 静态预览和浏览器交互的精制架构、workflow/泳道、sequence、dataflow、lifecycle 插图。纯目录结构保留文本树。
- 同一幅插图只保留一种可编辑真相源，不同时维护等价 PlantUML 与 Archify JSON；同一文档可以用两者回答不同问题。
- 图型按语义选：静态依赖→组件/architecture，请求响应→时序/sequence，流水线→活动/workflow，状态→状态/lifecycle，多参与者各自多步→泳道/workflow lanes；不默认泳道图。
- PlantUML 使用 fenced `plantuml`，修改后编译文件内全部图并确认产物非空；兼容性保持泳道换行用 `\n`、活动图分支内不切泳道、时序图只 activate 被调方、箭头用 ASCII。
- Archify 使用 `docs/diagrams/<name>.<type>.json` 单一真相源；提交同名 `.archify.html` 与 Viewer-native `.archify.png`，Markdown 同时链接三者。必须取得 showcase 9/9、0 error、0 warning，执行四档桌面检查，并人工查看深浅主题证据。
- 不新增 Mermaid、无源码截图或手写 SVG/PNG。缺 Java/jar、Chrome 或原生导出能力时明确相应验收未完成，不得用截图或口头判断替代。
