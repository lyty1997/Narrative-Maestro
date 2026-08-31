<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义 Archify 与 PlantUML 并存的文档插图选型、产物契约和验收边界。
-->

# 文档图表系统

> 文档工程 | 真相源 | 与 `../../codex-rules/rules/markdown-diagrams.md`、`../contracts/archify.json` 和根 `package.json` 联动

## 1. 决策与边界

Narrative Maestro 同时保留 PlantUML 与 Archify，两者按交付形态分工，不互相替换：

| 需求                                                                                              | 工具         | 可编辑真相源                     | 交付形态                              |
| ------------------------------------------------------------------------------------------------- | ------------ | -------------------------------- | ------------------------------------- |
| 与正文紧密耦合、强调文本 diff 和快速维护的组件图、时序图、活动图、状态图、ERD、泳道图             | PlantUML     | Markdown 内 fenced `plantuml` 块 | Markdown 平台原生渲染；必要时生成 SVG |
| 需要 GitHub 静态预览、浏览器交互、演示级视觉或复杂导航的架构、流程/泳道、时序、数据流、生命周期图 | Archify      | Typed JSON                       | canonical PNG + 自包含交互 HTML       |
| 纯目录结构                                                                                        | ASCII 文本树 | Markdown 文本                    | Markdown 文本                         |

同一幅插图只能有一种可编辑真相源，不同时维护等价的 Archify JSON 与 PlantUML 源码。允许同一份文档用 Archify 给出系统总览，再用 PlantUML 展示某条局部时序或状态机；两张图必须回答不同问题。

本决策只扩展文档工程能力，不迁移现有 PlantUML 图，也不改变 Phase 1 产品范围、运行时架构、接口、状态机或数据模型。

## 2. Archify 集成方式

Archify 以审核过的 MIT 许可版本 vendoring 到 `.claude/skills/archify/`，而不是使用 Git submodule 或运行时在线安装。这样普通 checkout、Agent 和 CI 在无网络时也能获得同一套 Schema、渲染器与校验器。

仓库只保留零安装绘图所需的运行时文件；上游测试、开发依赖、lockfile 与发布站点脚本不进入应用仓库。vendored `package.json` 因此只声明运行时身份、Node engine 与 CLI，不提供未随包交付的上游开发命令。

- 上游：`git@github.com:tt-a1i/archify.git`
- 固定版本：`v2.16.0`
- 固定提交：`c826e6c3a7abad19c0f3cd1ca57207d54b1ad8de`
- 唯一可执行实现：`.claude/skills/archify/`
- Claude 入口：`.claude/skills/archify/` 内的 canonical Skill 入口
- Codex 入口：`.agents/skills/archify/` 内的轻量桥接入口，只指向唯一实现，不复制渲染器
- 机器可读固定契约：`docs/contracts/archify.json`

项目复用 `project-scaffold` 的离线边界：模板不请求 Google Fonts；自动版本检查关闭；文档 PNG 只允许从可信 HTML 的 Viewer-native **Export → PNG** 链路导出。版本升级必须显式更新固定提交、复核 MIT 许可证与上游变更、重放 Skill 内的本地改动清单，再运行完整门禁。

Archify 是开发期文档工具，不进入应用依赖、部署镜像或用户请求链路；除维护者主动升级外不访问第三方服务，不新增用户数据收集或遥测。

## 3. Archify 真相源与产物

每张 Archify 图放在 `docs/diagrams/`，同一 basename 使用三联文件：

```text
<name>.<type>.json    # 唯一可编辑真相源
<name>.archify.html   # 固定渲染器生成的交互成品
<name>.archify.png    # Viewer 原生导出的完整静态图
```

`type` 只能是 `architecture`、`workflow`、`sequence`、`dataflow` 或 `lifecycle`。流程中的多参与者责任分区由 `workflow` lanes 表达；不要因为出现多个角色就默认使用泳道。

Markdown 使用 PNG 作为 GitHub 可见主图，并同时链接交互 HTML 与 Typed JSON：

```markdown
[![图表说明](../diagrams/example.archify.png)](../diagrams/example.archify.html)

[打开交互图](../diagrams/example.archify.html) · [查看 Typed JSON 图表源](../diagrams/example.workflow.json)
```

不得把 `visual-check` 的整页截图、手工截图或另画 SVG 作为主图。HTML 可以确定性重建并做新鲜度比较；PNG 受浏览器与系统字体影响，只校验格式、尺寸和 canonical 导出契约，不做跨机器字节比较。

## 4. 命令与验收

| 命令                               | 作用                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm archify:doctor`              | 检查固定 Archify 运行面是否完整                                                    |
| `pnpm check:diagrams`              | 校验 vendored 摘要与离线边界，编译全部 PlantUML，并验证所有 Archify 源及已提交产物 |
| `pnpm gen:diagrams`                | 从全部 Archify Typed JSON 原子生成或刷新交互 HTML                                  |
| `pnpm review:diagrams -- <source>` | 交付指定图，执行四档桌面视觉检查，并刷新 Viewer-native canonical PNG               |

PlantUML 的完成标准仍是每个代码块抽取为独立 `.puml`，经 `plantuml.jar --stop-on-error --svg` 编译成功并生成非空产物。Archify 的完成标准是 `showcase` 9/9、0 error、0 warning；交互 HTML 与当前 JSON/固定渲染器一致；四档桌面无溢出；深浅主题截图经人工查看；PNG 回执为 `format=png`、`canonical=true` 且尺寸等于 SVG viewBox 乘安全倍率。

CI 使用固定 PlantUML 版本与 SHA-256，同时用仓库内 Archify 执行同一 `check:diagrams`。CI 不做浏览器视觉结论；视觉复核只在新增或修改 Archify 图时由本地 Chrome/Chromium 完成。
