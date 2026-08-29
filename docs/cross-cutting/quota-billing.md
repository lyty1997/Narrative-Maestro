<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《计量与限额》的设计内容、约束与维护边界。
-->

# 计量与限额

> 横切关注点 | 真相源 | 与 `../backend/services/llm-gateway-spec.md §8` + `../backend/data/data-model.md §1.0` 联动
>
> 本文档承载 Phase 1 计量 / 限额的具体规则。2026-05-11 修订后，M1 先做 **LLM 用量不可变流水 + 月度 reset**，不接真实支付、订阅或完整账单 UI。

---

## 1. 核心原则

- **唯一入口族**：同步调用必须走 `meteredLlmCall(input)`，流式调用必须走同源的
  `meteredLlmStream(input, observer)`。二者共享预检、成本公式和 ledger finalizer；业务代码、Agent、脚本都不能直接调用 provider SDK / fetch。
- **流水是真相源**：`llm_usage_events` 只追加不覆盖，记录成功、失败、partial 失败的 token 与成本。它类似内核里的 append-only journal，后续账单、报表、排障都从这里回放。
- **bucket 是缓存**：`quota_monthly_buckets` 只是月度聚合缓存，可从流水重算；修 bug 时允许清空重算，不允许把它当财务真相源。
- **计量失败即调用失败**：如果 LLM 已返回但 usage ledger 写入失败，本次调用对上层视为失败，避免“资源被消耗但没有审计记录”。
- **按物理 attempt 计量**：Gateway 每次先确定唯一的 `(provider, model)`，再通过 `meteredLlmCall` 执行一次可能消耗 token 的 provider 请求。adapter 内禁止自行重试、切 provider 或降级；Gateway 的每次重试 / 切换 / 降级都生成新的 attempt，成功、失败或 partial usage 分别写独立流水。
- **自动审核仍按触发用户归属**：`review.auto_requested.requested_by_user_id + tenant/project/chapter` 冻结 Reviewer 的 quota/
  ledger 归属；后台 Coordinator 不能改记 system user 或漏过预检。quota 拒绝写稳定 `review.auto_failed` 并在 UI 可见，不能把
  “自动”解释成免费、无限重试或静默跳过审核。
- **价格先决条件**：每个 attempt 外呼前必须确认实际模型单价已登记、provider `cost_multiplier` 合法；配置缺失时 fail-fast，不得先消耗 token 再估价、记 0 或套用请求模型价格。
- **流式终态先于对外 usage**：provider 的 terminal usage 先交给 `meteredLlmStream`，成功提交
  `llm_usage_events + quota_monthly_buckets` 后才允许向 observer 发送 `usage`。成功流缺 terminal usage
  视为协议错误；terminal usage 前断流时不伪造零值流水，由业务层记录不可计量异常供运营对账。

## 2. Token 计费粒度

每次 LLM 调用都按 token 类型 × 模型官方定价 × provider 加价系数折算为整数微货币单位：`cost_microunits bigint` + `currency = CNY`。换算规则：`¥1 = 1_000_000 microunits`，禁止使用 float。

| Token 类型 | 计费系数 | 适用范围 | 说明 |
|---|---|---|---|
| `input_tokens` | × 1.0 | DeepSeek / Kimi / GLM / mock | 按实际执行模型 input 单价 |
| `output_tokens` | × 1.0 | DeepSeek / Kimi / GLM / mock | 按实际执行模型 output 单价 |
| `cache_hit_tokens` | × 0.1 | 仅 DeepSeek | 来自 `prompt_cache_hit_tokens`；Kimi / GLM 当前按 0 |
| `cache_creation_tokens` | × 1.0 | 预留 | M1 先记录字段，后续按 provider 明细校准 |

附加规则：
- `input_tokens` / `cache_hit_tokens` / `cache_creation_tokens` 三者**互不相交**：`input_tokens` 仅指未命中缓存的 prompt token（DeepSeek 取 `prompt_cache_miss_tokens`，**非** `prompt_tokens` 总量），否则命中部分会被同时按 ×1.0（混入 input）与 ×0.1 计两遍 → 超额计费。adapter（A.12）落地时须遵此拆分。
- 中转站按 `ProviderPool.cost_multiplier` 叠加。
- 失败请求的 partial token 仍计入流水。
- 自动降级按实际执行模型计价，不按用户请求模型计价。
- BYOK Phase 1 不开放给客户；运维内部 key 不影响用户侧计量结构。

## 3. 月度 reset 与限额

M1 只实现月度 period：`period_month = 用户 timezone 对齐后的当月 1 日`。

| 对象 | M1 行为 | 后续演进 |
|---|---|---|
| 用户月度 token | 从 `llm_usage_events` 聚合到 `quota_monthly_buckets(scope='user')`；超过占位上限时阻塞新 LLM 调用 | 日配额、80% toast、跨项目成本预警后补 |
| 项目月度成本 | 从流水聚合到 `quota_monthly_buckets(scope='project')`；超过 `projects.monthly_cost_limit_microunits` 时阻塞项目内新 LLM 调用 | `/billing` 页面与用户自助调额后补 |
| 项目数 / 存储 | M1 保留 schema 和常量，不做完整阻塞链 | 内测稳定化阶段补 |

内测期占位：
- 用户月度 input token：500K
- 用户月度 output token：100K
- 项目月度成本上限默认：¥30 / 项目
- 项目数上限：5 个 / 用户
- 存储上限：500 MB / 用户

## 4. 存量保留原则

任何上限触发都不删除已生成内容：章节正文、草稿、大纲、图谱、EventStore、Git 版本历史全部保留。限额只阻塞“产生新消耗”的动作，例如 LLM 调用、新建章节或 commit。

## 5. 关联文档

- `../backend/data/data-model.md` — `llm_usage_events` / `quota_monthly_buckets` schema
- `../backend/services/llm-gateway-spec.md §8` — `meteredLlmCall` 与 Gateway 计量契约
- `../phase1-scope.md §1.4` — 业务优先实施原则
- `../archive/progress.md` — 进度日志
