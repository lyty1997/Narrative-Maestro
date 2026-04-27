# 计量与限额

> 横切关注点 | 真相源 | 与 `../architecture.md §11.4` 模型成本策略 + `../backend/services/llm-gateway-spec.md §8` 实现规约 联动
>
> 本文档承载 Phase 1 计量 / 计费 / 限额的具体规则。`Quota Service`（架构 §4.2）按本文档规则消费 `quota_records` 与 `projects.monthly_cost_limit_usd`。

---

## 1. Token 计费粒度

每次成功（含 partial 失败）的 LLM 调用都按 token 类型 × 模型官方定价 × 平台加价系数计入 `CostRecord.cost_estimate`：

| Token 类型 | 计费系数（相对模型同类官方价） | 适用范围 | 说明 |
|---|---|---|---|
| `input_tokens` | × 1.0（按模型 input 官方价） | DeepSeek / Kimi / GLM | 全额计入 |
| `output_tokens` | × 1.0（按模型 output 官方价，独立单价） | DeepSeek / Kimi / GLM | 全额计入 |
| `cache_hit_tokens` | × 0.1（DeepSeek 上下文硬盘缓存命中折扣） | **仅 DeepSeek** | 来自 `prompt_cache_hit_tokens` 字段；命中即自动折扣 |
| — | — | Kimi / GLM | 当前无公开 prompt cache 接口；按 input 全额计费 |

附加规则：
- **Provider 加价系数**：中转站可能 ≠ 官方，按 `ProviderPool` 配置的 `cost_multiplier` 叠加（详见 `../backend/services/llm-gateway-spec.md §7`）
- **失败请求 partial token**：仍计入（部分 provider 即使失败也扣 token，不豁免——与 `../backend/services/llm-gateway-spec.md §4` 错误处理矩阵一致）
- **BYOK Phase 1 不开放**：所有用户走平台 key 池，按官方 API 定价模式收费；BYOK 仅运维内部使用，不在用户账单体现（Phase 2 评估开放）
- **三家定价对照**（截至 2026-04 公开报价，仅供 cost_estimate 计算参考；以实际 API 返回为准）：
  - DeepSeek-V3：input ¥0.5/M（缓存命中 ¥0.1/M）/ output ¥1.5/M
  - DeepSeek-R1：input ¥1/M（缓存命中 ¥0.2/M）/ output ¥4/M
  - Kimi-v1-128k：input ¥60/M / output ¥60/M
  - Kimi-v1-32k：input ¥24/M / output ¥24/M
  - Kimi-v1-8k：input ¥12/M / output ¥12/M
  - GLM-4-plus：input ¥50/M / output ¥50/M
  - GLM-4：input ¥0.5/M / output ¥0.5/M
  - GLM-4-flash：免费（限速）

## 2. 降级模型计价

自动降级（架构 §11.4，**仅家族内**）触发时按**实际执行模型**计价：

- 用户请求 `kimi-v1-128k` 但实际跑 `kimi-v1-32k` → 按 32k 单价收
- 用户请求 `deepseek-reasoner` 但实际跑 `deepseek-chat` → 按 V3 单价收
- 用户请求 `glm-4-plus` 但实际跑 `glm-4-flash` → 按 flash 单价收（实际免费）
- 理由：用户没拿到原模型输出质量，按原模型收费有欺骗感
- `EventStore.llm.call_succeeded` 事件含 `fallback_path` 字段（来源模型 → 实际模型链），财务对账可追溯
- 边界：Phase 1 不做"按要求模型给折扣补偿"——降级即降级实价；不跨家族降级（避免家族切换的 prompt 适配差异引入额外失败）

## 3. 软上限触发动作

四类配额，**软**vs**硬**清晰区分：

| 配额对象 | 类型 | 触发动作 |
|---|---|---|
| **用户日 token 软上限**（`quota_records` period='daily'） | 软 | 50% 无提示 / 80% toast 提示 / 100% 阻塞 LLM 调用 + 弹对话框（"今日额度已用完，请明天再试 / 联系客服增加配额"）。**不允许用户自助突破**（防滥用）。次日 00:00（按用户 timezone）自动 reset |
| **项目月度成本上限**（`projects.monthly_cost_limit_usd`，用户主动设置） | 软 | 80% toast / 100% 阻塞 LLM 调用 + 弹对话框（增加上限 / 暂停项目）。用户可项目设置面板自助调整 $0-$200 区间，超 $200 联系客服。每月 1 日 00:00（按用户 timezone）reset |
| **项目数上限**（`quota_records.projects_count`） | 硬 | 阻塞「新建项目」动作；已有项目继续可用 |
| **存储上限**（`quota_records.storage_bytes`） | 硬 | 阻塞「新建章节 / commit」动作；已有内容只读保留 |

## 4. 存量保留原则

任何上限触发**都不删除已生成内容**：
- 章节正文（git）/ 草稿（draft_content_temp）/ 大纲细纲 / 图谱 / EventStore 事件 / 版本历史，全部保留
- 仅阻塞"产生新消耗"的动作（LLM 调用 / 新建 / commit）
- 用户解封额度后可继续

## 5. 内测期配额占位

| 配额 | 占位值 | 备注 |
|---|---|---|
| 用户日 token 软上限 | input 500K + output 100K | 约可生成 3-5 章 Kimi-128k 级内容 |
| 项目数上限 | 5 个 / 用户 | 防止滥用占用资源 |
| 存储上限 | 500 MB / 用户 | 章节正文 git 压缩后远低于此 |
| 项目月度成本上限默认 | ¥30 / 项目 | 用户可自助调整 ¥0-¥300（DeepSeek + Kimi + GLM 单价远低于 Claude，¥30 已够生成 30+ 章） |

> 上述占位均标注「内测期 placeholder, MVP 后真实数据校准」；MVP 完成后按内测用户实际消耗校准 + 拆分付费档位。Phase 1 不上线收费，仅计量 + 限额防滥用。

---

## 6. 关联文档

- `../architecture.md §4.2` — Quota Service 服务声明
- `../architecture.md §11.4` — 成本与可见性策略（实时监控 / 聚合视图 / 自动降级）
- `../backend/services/llm-gateway-spec.md §8` — Token 与成本监控的实现规约
- `../backend/data/eventstore-spec.md` — `cost.threshold_reached` 等计量事件
- `../archive/progress.md` — 2026-04-27 P1-3 决议时间线
