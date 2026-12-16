<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《内容合规与平台责任》的设计内容、约束与维护边界。
-->

# 内容合规与平台责任

> 横切关注点 | 真相源 | 与 `../architecture.md §8.9` 顶层引用 + `../backend/services/llm-gateway-spec.md §4.2` content_filter 联动
>
> 本文档承载 Phase 1 内容合规 4 层防御 + ContentSafetyService 设计 + 法律 / 政策清单。架构层只保留指针；本文档为单一真相源。

---

## 4 层防御与 ContentSafetyService

Phase 1 是 SaaS 形态，平台承担内容托管者的法律责任。中国境内须遵守《生成式人工智能服务管理暂行办法》（含算法备案、内容审核、AI 生成内容标识等要求）。本节定义工程层的合规框架；运营 / 法务事项（用户协议、隐私政策、算法备案）由非工程团队承接，本节仅标记上线前必须完成。

### 1. 分层防御 + ContentSafetyService

| 层 | 检查对象 | 实现 |
|---|---|---|
| **L1 用户输入端** | 聊天 prompt / 章节正文手动编辑 / 灵感记录 | API 入口中间件调 `ContentSafetyService.check()`；命中**核心黑名单**（YAML 硬编码，几十个最高敏感词：未成年人 X / 暴恐 / 政治敏感）→ 4XX + toast + 高亮回填 |
| **L2 LLM 调用层** | 各 Agent 的 LLM 输入输出 | LLM provider 内置内容过滤（DeepSeek / Kimi / GLM 三家国内 provider 均有合规要求，过滤通常比 Claude content_filter 更严）；统一由 `llm-gateway-spec.md §4.2` `content_filter / safety_block` 错误码承接 → Director 转译给用户 |
| **L3 正文 commit** | Writer 自动初稿 commit、用户 publish / **revert** | commit 前置 hook 调 `ContentSafetyService.check()`；Writer 命中回 SSE 专用 `content_safety.generated_blocked`，publish 命中回 `content_safety.blocked`，revert 回退含违禁词的历史版本命中回 `content_safety.revert_blocked`（#99，语义见 §1）。任何路径命中都不得调用 Gitea |
| **L4 用户举报通道** | 章节阅读区 / 任何内容旁"举报"按钮 → 邮件 + 队列 | 内容暂不下架；运营人工审核 |

**ContentSafetyService**（普通服务，非 Agent）统一接口：

```typescript
const MAX_BLOCKED_TERMS_SNAPSHOT = 256;
const MAX_BLOCKED_POSITIONS_SNAPSHOT = 4_096;

type ContentSafetyResult =
  | { ok: true; blocked_terms: [] }
  | {
      ok: false;
      severity: 'critical' | 'warning'; // 全部真实命中项的最高等级，不从截断快照反推
      blocked_terms_count: number; // 全部真实命中的不同 term 数
      blocked_terms_truncated: boolean; // 任一 term / position 未进入 remediation 快照即为 true
      blocked_terms: Array<{
        term: string;
        severity: 'critical' | 'warning';
        category: string; // 'minor' | 'terror' | 'political' | ...
        // 原文 UTF-16 码元半开区间；可直接传给 String.slice。
        positions: Array<{ start: number; end: number }>;
      }>;
    };

interface ContentSafetyService {
  check(text: string, source: 'chat_input' | 'chapter_draft' | 'inspiration' | 'commit'): Promise<ContentSafetyResult>;
}
```

**实现要点**：
- 黑名单维护在 YAML 配置文件（工程 + 法务联合维护），启动时加载到内存
- 同步执行（Aho-Corasick 多模式匹配，O(n) 文本扫描），单次检查 < 5ms
- **匹配前归一化**（防对抗性规避，见 #98）：词表构建端与正文扫描端统一套用同一预处理后再进 Aho-Corasick——
  - **预处理顺序**：先剥除零宽 / 不可见字符，再组合 Unicode 段并做 NFKC；禁止让零宽字符切断 starter 与后续组合记号（如 `e + U+200B + U+0301`）后分别归一化
  - **NFKC 归一化**：统一"同字不同编码"（组合字符）并折叠兼容变体（全角→半角、圆圈数字①、合字ﬁ 等），堵全角 / 异编码规避
  - **剥除零宽 / 不可见字符**：`U+200B`（零宽空格）/ `U+200C` / `U+200D` / `U+FEFF` / `U+2060` 等；仅在**扫描副本**上剥除，不改存储正文（与 §3 Phase 2 隐式水印互不影响，水印在导出端后置添加）
  - **偏移映射**：归一化会改变字符位置，扫描端须保留 归一化索引→原文索引 的映射，使命中 `positions` 始终指回**归一化前的原文**（供前端高亮与 EventStore occurrence 定位）；请求路径用单遍扫描 + “最长归一化 term”大小的定长偏移窗口，禁止按正文长度构造 code point / 起止位置等多套 O(n) JavaScript 数组
  - **同形异码（homoglyph）** 归一化无法覆盖（如西里尔 `а` 冒充拉丁 `a`），Phase 1 不做，见 §3 Phase 2
- 调用方：API middleware（L1）/ Writer 与 publish / revert 的 git commit hook（L3）/ LLM Gateway 在 content_filter 错误时辅助判定原因
- 命中后返回专用错误封套：普通标量 `params` 之外，顶层 `blocked_terms` 保留 term / severity / category / positions，
  `blocked_terms_truncated` 明示这只是有界 remediation 快照；供前端高亮的同时保留真实 `blocked_terms_count / severity`。
  首次失败与同幂等键 replay 必须复用同一冻结结果。
- **L1 与幂等顺序**：带 `Idempotency-Key` 的入口先完成认证、CSRF、body/shared-schema 与资源可见性校验，再执行
  `idempotency.begin`，之后才扫描 L1，最后才允许取得业务 lease 和持久化正文。schema / auth 拒绝仍在幂等保护区外；
  L1 命中则不取 lease、不写业务正文、不调用 provider，但必须把首次 `content_safety.blocked` status/body（含
  `blocked_terms`）以 `failed_final` 冻结，并在同一失败事务追加脱敏安全事件。这样同 key replay 不重新扫描一份可能已
  更新的词表，也不会把首次 blocked 结果变成另一个响应。Director 的固定管线见
  `../backend/data/repository-and-transaction-contract.md §7.5`。
- **#137 ephemeral side 例外**：side message 不带持久 `Idempotency-Key`，否则 PG success snapshot 会永久保存临时问答。
  它先从 Valkey operation ledger 恢复既有结果；仅对全新 `client_message_id` 做上述同步、有界 L1 扫描，再由一条 Lua
  原子冻结 blocked snapshot 或 claim 安全 attempt。并发扫描本身无外部副作用，begin 时必须重新验证 active turn/limit；
  blocked response snapshot 只存到 side TTL，不写 message、PG 幂等表或 provider；这不豁免 EventStore 的持久脱敏安全
  审计。freeze 是临时 ledger 的终态提交点，service 按 `side_thread_id + client_message_id` 幂等追加审计后才恢复该 422；
  回包歧义、freeze 后崩溃与 shutdown 竞态必须由 replay 补齐审计，不能让同一冻结结果先返回 503、后返回 422。完整顺序见
  `../backend/api/m1-api-contract.md §7.3`。
- **remediation 快照上限**：共享常量固定最多返回 256 个不同 term、全部 term 合计最多 4,096 个 positions，且单个 term
  仍最多 100 项。扫描端按正文扫描命中顺序保留快照（end 升序，同一 end 按词表序），任一 term 或 position 被省略时
  `blocked_terms_truncated=true`；`blocked_terms_count` 与 `severity` 始终基于**全部真实命中**，不能从快照长度或快照最高等级反推。
  该上限只裁剪定位证据，不放宽 `ok=false` 阻断；同时约束扫描期内存、幂等快照、HTTP/SSE 响应与编辑器 mark 数量。
- **拦截语境错误码（#99 / #101）**：L3 命中按操作区分 `error_code`，三种语境复用同一 `blocked_terms` 命中项结构，仅码不同以驱动前端差异化引导——
  - `content_safety.blocked`（publish / L1 输入）：违禁内容在当前正文，引导"编辑当前正文后重新提交"
  - `content_safety.revert_blocked`（revert）：违禁内容在**目标历史版本**里、用户无法"编辑该历史版本"消除，引导"改选其他版本 / 从当前正文重新编辑后发布"，**不可照搬** publish 文案；i18n 文案落 `zh-CN.ts` 单源（前端 i18n 落地时补）
  - `content_safety.generated_blocked`（Writer 自动 commit）：完整生成内容未落盘，引导"调整细纲 / 约束后重新生成"；
    它只出现在 Writer SSE，不进入普通 HTTP status 矩阵
  - HTTP 两码继续单源于 `packages/shared` 的 `CONTENT_SAFETY_ERROR_CODES` 且均为 422；Writer 生成码单源于
    shared 的 `WRITER_ORCHESTRATION_STREAM_ERROR_CODES`，复用 `ContentSafetyBlockedTermSchema`，不得塞进 HTTP
    `ERROR_CODES / ERROR_HTTP_STATUS`
- EventStore 记录 `content_safety.blocked` 事件；写真实 `blocked_terms_count / severity`、`blocked_terms_truncated` 与快照内各 term 的
  SHA-256 hash / category / severity / retained occurrence count，**不写完整原文、命中词明文或 positions**。截断时不得把 retained
  summary 数量伪装成真实命中总数。
- publish / revert 的检查顺序固定为：资源可见性与 revision / git_ref / draft_revision / 状态前置通过后扫描，
  扫描通过后才允许调用 Gitea；拦截必须是 422 final，且不得产生 Gitea 读写副作用。
- Writer 自动 commit 也属于 L3：Gateway 已返回 terminal usage 后，Writer 先重验租约，再对内存聚合的完整输出
  执行 `check(output, 'commit')`；命中时不写 Gitea，章节按 #101 收敛为 `DRAFTING.paused`，SSE 返回
  `content_safety.generated_blocked + done.failed`。错误可向同一用户返回命中快照用于调整细纲；EventStore / 日志仍只留 hash。

### 2. 合规事件流与敏感词高亮 UX

| 拦截位置 | 用户体验 |
|---|---|
| 聊天输入被 L1 拦截 | 前端 toast "该输入涉及敏感内容，请调整后重发"；输入框高亮命中位置；不进 EventStore 记录原文 |
| Writer 流式生成被 L2 拦截 | Director 收到 content_filter 错误 → 通知用户"本段无法生成（涉及敏感内容），建议调整大纲 / 细纲" → 章节回 BACKLOG 或保留 paused |
| Writer 完整输出被 L3 拦截 | 不产生 git commit；SSE 返回命中位置并把章节收敛到 paused，用户调整细纲后以新任务重试 |
| Reviewer / GraphBuilder / Stylist 被 L2 拦截 | Director 转译"系统在审核 / 抽取过程中遇到敏感内容，建议作者审视并修订" |
| 用户 publish 章节被 L3 拦截 | 弹窗显示 ContentSafetyResult；TipTap 编辑器对命中段落加 `content-safety-warning` mark（红色波浪线 + hover tooltip 显示敏感词 + 分级 + 类目）+ `[定位到第一处]` / `[修改后再提交]` / `[联系客服申诉]` |
| 用户 revert 到含违禁词的历史版本被 L3 拦截（`content_safety.revert_blocked`，#99） | 弹窗说明"目标版本含当前黑名单命中的违禁内容，无法回退到该版本"，给替代路径 `[改选其他版本]` / `[从当前正文重新编辑后发布]`；**不提供**"编辑当前正文"（违禁内容在历史版本、非当前正文） |

`blocked_terms_truncated=true` 时，所有入口都须提示“仅展示首批定位结果，修改后需重新检查”；不得声称已展示全部命中，
也不得因为快照未包含某个 term 就降低阻断等级。

**TipTap 高亮集成**（../frontend/editor-and-author-mode.md 章节正文编辑器）：
- **Mark 名**：`content-safety-warning`；样式：红色波浪下划线 + tooltip
- **应用时机**：编辑过程**不实时检查**（性能权衡）；用户主动点 `[保存版本]` 触发 L3，被拦截后用 positions 给所有命中位置 apply mark + 跳转到第一处
  - 端点对应：`PATCH /api/v1/chapters/{id}/draft`（L2 草稿高频保存，#19）**不扫描**，其错误面不含
    `content_safety.blocked`；`POST .../generate` 的 Writer 自动 commit、`POST .../publish` 与
    `POST .../revert` 都在 git 写前走 L3。手动编辑草稿的违禁内容仍在作者主动保存版本时兜底，符合
    “编辑过程不实时检查”的性能权衡
- **删除联动**：用户编辑命中段落字符时 mark 随文本变化自动清除（TipTap 默认行为）

### 3. 法律 / 政策清单 + Phase 2 演进

| # | 项目 | 工程职责 | Phase 1 上线前 |
|---|---|---|---|
| 用户协议 | "用户对所创作内容承担最终责任，平台为创作工具" | 不参与（运营 / 法务） | **必须完成** |
| 隐私政策 | 数据收集范围、第三方共享、用户删除权 | 不参与 | **必须完成** |
| AI 生成内容标识 | 导出时保留 AI 辅助标识要求，既有元数据为 `Generated with AI assistance`。M1 分清纯手写、实际采纳 AI 片段、仅讨论未采用及来源未知的迁入稿。依据最终保留的采纳事实判断，最后保存人和正文内的同名文字均不能作证。单章 Markdown / TXT 直接提供[可编辑原文](../frontend/editor-and-author-mode.md)。预览显示来源，可以另存同一清单的说明文件。完整 ZIP 附说明。不得将标识、隐藏字符或说明拼进源文。适用的上线要求另行核实 | 工程参与，后续格式沿用 M4.A.07 | **必须完成** |
| 用户举报通道 | "举报"按钮 → 邮件 + 队列 | 工程参与（M5 运维阶段） | **必须完成** |
| **算法备案** | 网信办备案（《生成式人工智能服务管理暂行办法》） | 不参与 | **P1 阻塞上线** |

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 付费云内容安全 API（阿里云内容安全 / 腾讯云天御） | 替换或并存 ContentSafetyService 的 check 实现 | check 接口已抽象，调用方零改动 |
| GDPR / 跨境数据 | 数据本地化 + 用户数据删除流程 | EventStore 已记录所有事件便于追溯 |
| 实时编辑期检查（节流） | 节流实时高亮（每 N 秒扫描一次） | mark 机制已就位 |
| AI 生成内容隐式水印 | zero-width characters + 元数据 | M4 已加显式标识 |
| 同形异码（homoglyph）归一化 | 维护"形近字→标准字"映射表，接入匹配前归一化链 | NFKC + 零宽剥除链已就位（见 §1），homoglyph 表可增量插入 |

---



## 关联文档

- `../architecture.md §8.9` — 架构级摘要指针
- `../backend/services/llm-gateway-spec.md §4.2` — LLM content_filter 错误码与转译
- `../backend/data/eventstore-spec.md §4.8` — `content_safety.blocked` 事件
- `../archive/progress.md` — 2026-04-27 P0-3 4 层合规决议
