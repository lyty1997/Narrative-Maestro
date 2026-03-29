# Narrative Maestro — 项目进度

## 任务记录

### 2026-03-28 | 用户画像与数据迁入迁出设计

完成内容：
- 更新 `docs/director-spec.md`：新增 Section 3 "项目 Onboarding — 用户画像与自适应引导"
  - **用户经验探测**：首次用户通过 2-3 个自然问题推断经验水平；非首次用户用简短问法确认
  - **引导级别（guidance_level）**：项目级属性，三级 `guided` / `balanced` / `autonomous`，影响所有阶段的 Director 行为密度
  - **动态调整**：用户可通过对话隐式调整或在设置中显式切换
  - **数据导入引导**：Onboarding 阶段询问是否有已有素材，导入后不跳阶段，仅作为草稿输入
  - 后续 Section 编号顺延（3→4, 4→5, ..., 9→10）
- 更新 `docs/architecture.md`：
  - Section 3.8 重构为"数据迁入迁出"（原"导出"扩展为导入+导出）
  - **导入**：P0 Markdown + 纯文本, P1 DOCX, P2 其他工具格式；导入流程：解析→Director 分析→填充草稿→正常阶段确认
  - **导出新增**：项目数据包导出（JSON/ZIP，含大纲/细纲/图谱/版本历史）、单模块导出（角色/图谱/细纲/世界观）
  - 项目数据模型新增 `guidance_level` / `imported_data` / `import_analysis` 字段
  - API 新增 4 个导入导出端点

完成内容（第二轮更新）：
- 根据用户反馈重构数据导入流程，按 `guidance_level` 分流：
  - `guided`/`balanced`：导入内容作为草稿，逐阶段引导确认
  - `autonomous`（素材完整）：Director 自动分析全部素材 → 生成知识图谱/可视化/写作风格 → 用户一次性确认后直接续写，不从头引导
- 明确可导入素材类型：大纲、细纲、圣经（世界观等）、人物设定、已完成章节
- `architecture.md` 导入流程图同步更新，数据模型新增 `import_entry_stage` 字段

遗留：
- 两份文档仍为 draft 状态，待用户审阅确认
- 导入文件的解析逻辑（Markdown 章节分割规则、DOCX 标题层级映射）需在技术规范文档中详细定义
- `guidance_level` 对 Director prompt 的具体影响需在 prompt 设计阶段细化
- autonomous 模式下"素材完整"的判定标准需在技术规范中定义

### 2026-03-28 | Plottr 深度调研 — 对 Director 与知识图谱的设计启示

完成内容：
- 编写 `docs/market-research/plottr-deep-dive.md`，深入调研 Plottr 三大核心功能
- **大纲模板**：拆解 40+ 情节模板（通用/角色驱动/类型专用/短篇），分析模板内部结构（plotline + scene cards + custom attributes + Traps/Pivots）
- **可视化时间线**：二维网格布局（章节 x 情节线矩阵）、Scene Cards/Stacks、拖放交互、颜色双层编码、筛选系统、Act 三层嵌套、Timeline ↔ Outline 双向同步
- **角色卡片**：27+ 角色模板（心理学类 + 写作方法论类）、角色与 Timeline 关联、Series Bible 跨书共享
- **Director 优化建议**：引入模板推荐矩阵、Beat 级引导、Traps 反馈机制、多情节线并行规划
- **知识图谱优化建议**：新增 plotlines 层、角色心理学模型（psychology/arc 结构化）、多轨道时间线前端视图
- **Plottr 明确短板**（我们的超越方向）：无关系图谱、无伏笔追踪、无 AI 辅助、无审核机制、Timeline 手动维护
- 建议 Phase 1 内置 8 个核心模板（P0: Three Act / Hero's Journey / Save the Cat; P1: Story Circle / Romancing the Beat / 12 Step Mystery; P2: Story Genius / Fichtean Curve）

遗留：
- 调研结论待用户审阅，确认后更新 `director-spec.md` 和 `architecture.md`
- 知识图谱新增 plotlines 层的数据模型需要在技术规范文档中详细定义
- 前端多轨道时间线视图的具体交互设计待后续细化

### 2026-03-18 | 市场调研与竞品分析

完成内容：
- 创建 `docs/market-research/` 目录，存放市场调研相关文档
- 编写 `market-demand.md`：AI 辅助小说创作市场需求分析（市场规模、用户画像、痛点、趋势）
- 编写 `competitor-analysis.md`：7 款竞品详细分析（NovelCrafter、NovelAI、Sudowrite、Squibler、Plottr、Atticus、通用 AI）
- 编写 `competitive-assessment.md`：功能对比矩阵、Narrative Maestro 优劣势评估、竞品学习建议、战略定位建议
- 核心结论：Narrative Maestro 在知识图谱、写审分离、状态机引导三个维度具备独有优势；主要风险在产品成熟度和社区生态

遗留：
- 竞品定价数据部分不完整（Sudowrite 具体价格待补充）
- 中文市场竞品（秘塔写作猫等）信息获取受限，待后续补充
- 文档待用户审阅确认

### 2026-03-15 | 技术栈变更：Python → TypeScript

完成内容：
- 后端技术栈从 Python FastAPI 切换为 TypeScript Hono
- 全栈统一 TypeScript，前端 Next.js 不变
- 更新 CLAUDE.md、architecture.md 中的技术栈和目录结构
- 架构文档版本升至 v0.2-draft

遗留：
- architecture.md 中其他细节（数据层驱动、测试框架等）待技术规范文档中详细定义
- 技术规范文档尚未编写

### 2026-03-14 | Director Agent 行为规范文档（初稿）

完成内容：
- 编写 `docs/director-spec.md`，定义 Director Agent 在各创作阶段的行为约束
- INSPIRATION 阶段：三步收敛法（灵感捕获 → 维度发散 → 核心定型）
- OUTLINE 阶段：世界观搭建（时代背景/社会结构/力量体系）、人物体系设计（强主角/群像自适应图谱结构、核心人物设定要素、反派设计约束、人物关系网）、主线结构（起承转合框架、卷划分、直线规划）
- RULES 阶段：章节级细纲粒度、起承转合章节落地、直线安排约束、卷尾悬念钩子设计（5 种类型）
- KNOWLEDGE_GRAPH 阶段：图谱结构适配（按人物结构类型生成不同拓扑）、图谱审核引导
- WRITING 阶段：正常调度流程、异常处理、伏笔与钩子追踪
- 通用约束：引导原则、一致性检查、Agent 协作边界、状态感知

遗留：
- 文档状态为"讨论中"，待用户确认后改为"已确认"
- 技术规范文档尚未编写

完成内容：
- 编写 `docs/architecture.md` 产品架构设计文档，与用户逐项讨论确认
- 确定技术栈：FastAPI + Next.js + MongoDB + Redis，多模型支持
- 设计 5 个 Agent 分工：Director / Writer / Reviewer / GraphBuilder / Stylist
- 设计项目级状态机（6 阶段）和章节级状态机（11 状态），章节需用户阅读确认后才能推进
- 设计知识图谱结构（人物、剧情事件、伏笔、矛盾冲突），四大块通过 ID 互相关联
- 设计上下文管理策略：Story Arc 驱动的可变长度滑动窗口 + 分阶段摘要压缩
- 确认版本管理（大纲/细纲保留完整历史）、导出格式（Markdown/DOCX/EPUB/PDF）、章节长度由 Agent 自行判断
- 前端三栏布局 + 顶部工具栏 + 底部状态栏（剧情进度基于关键剧情节点而非章节数）
- 梳理未来扩展规划：联网搜索、发文助理、灵光乍现、灵感集、剧本模式、多用户协作

遗留：
- 技术规范文档尚未编写
- 架构文档状态为"讨论中"，待用户最终确认后改为"已确认"
