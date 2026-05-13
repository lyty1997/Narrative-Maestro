# Markdown 绘图规范

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）

---

## 1. 图形工具

Markdown 内结构图、流程图、时序图、状态机、关系图统一使用 PlantUML：

- 代码块围栏使用 ` ```plantuml `。
- 禁用 Mermaid、截图贴图、手写 SVG/PNG 二进制。
- 极简目录树可以使用文本树，因为它表达的是目录，不是图。

---

## 2. Codex 验证流程

每次新增或修改 PlantUML 图，必须尽力完成：

1. 提取 `@startuml ... @enduml` 为独立 `.puml`。
2. 使用全局 skill `markdown-plantuml` 的脚本编译。
3. 根据错误行修复。
4. 再次全量编译，确认生成非空 PNG/SVG。

脚本支持：

```powershell
# 默认输出 PNG 到目标 Markdown 同目录的 .plantuml/<文件名>/ 下
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 docs/backend/data/data-model.md

# 只提取，不编译；用于检查脚本解析是否正常
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 docs/backend/data/data-model.md -ExtractOnly

# 指定 jar 和 SVG 输出
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 docs/backend/data/data-model.md -JarPath C:\tools\plantuml.jar -Format svg
```

PlantUML jar 查找顺序：

1. `-JarPath`
2. `$env:PUML_JAR`
3. `$env:PLANTUML_JAR`
4. 当前工作目录 `tools/plantuml.jar` 或 `tools/plantuml-1.2026.1.jar`
5. skill 目录 `tools/plantuml.jar` 或 `tools/plantuml-1.2026.1.jar`
6. Chocolatey 与常见本机路径

如果本机缺少 Java 或 PlantUML jar，Codex 必须在最终说明“未能本地编译验证”，不能声称图已验证。

## 3. Markdown 预览边界

Codex 不再维护 Markdown HTML 预览脚本。需要视觉预览时，用户可将 Markdown 源码粘贴到思源笔记等外部工具查看。Codex 只负责 PlantUML 源码编译验证和错误修复。

---

## 4. 图类型选择

| 表达内容 | 图类型 |
|---|---|
| 静态结构 / 分层 / 组件依赖 | 组件图 |
| 跨组件请求响应 | 时序图 |
| 单向处理流水线 | 活动图 + partition |
| 带循环 / 条件分支的算法 | 活动图 |
| 状态机 / 生命周期 | 状态图 |
| 多参与者且各自有内部步骤 | 泳道图 |

不要默认用泳道图。先判断表达对象是结构、调用、流水线还是状态。

---

## 5. 常见规则

- 泳道名不要源码换行；需要换行用 `\n`。
- 活动图的 `if/else/while` 内不要切换泳道。
- 时序图只 activate 被调方，避免重复 activate 发起方。
- 箭头使用 ASCII，例如 `->`，避免兼容问题。
- 中文可用，但复杂标点和斜杠要保守处理。
