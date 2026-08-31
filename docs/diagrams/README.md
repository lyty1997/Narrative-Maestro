<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：说明 Archify 图表源、交互 HTML 与 canonical PNG 在本目录的落位规则。
-->

# Archify 图表目录

> 文档图表产物目录 | 规则指针 | 真相源见 [`document-diagram-system.md`](../cross-cutting/document-diagram-system.md)

本目录只保存 Archify 的同名三联文件：`<name>.<type>.json`、`<name>.archify.html` 与 `<name>.archify.png`。PlantUML 继续内嵌在对应 Markdown 文档中，不在这里复制源码或产物。

新增或修改图表后运行 `pnpm review:diagrams -- <source>`，人工查看脚本给出的深浅主题临时证据，再运行 `pnpm check:diagrams` 完成 Archify 与 PlantUML 联合门禁。
