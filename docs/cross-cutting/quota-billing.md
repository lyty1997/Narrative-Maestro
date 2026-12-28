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
| `cache_hit_tokens` | 按当期命中单价 | DeepSeek | 来自 `prompt_cache_hit_tokens`，单列价格，不套未命中价格的固定倍率 |
| `cache_creation_tokens` | × 1.0 | 预留 | M1 先记录字段，后续按 provider 明细校准 |

附加规则：
- 输入侧三项互斥。`input_tokens` 只取未命中部分，DeepSeek 使用 `prompt_cache_miss_tokens`。输入额度按未命中、命中、写缓存三者之和只计一次。输出单独计数。以当次实际模型、价格版本和适用时段分别计价。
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

### 3.1 M1 调用前保护与结算

> [本地推理](../backend/services/llm-gateway-spec.md#101-自部署本地推理已确认)在自部署实例显式登记本地渠道和模型的零外部费用。按现有租户、用户、作品、任务和物理尝试记录真实用量，保留配额与事务边界。零外部费用不表示零消耗，未知模型、云端试调或账本不可用不能套用本地定价。

[#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) 从 [#38](https://github.com/lyty1997/Narrative-Maestro/issues/38) 拆出独立验收。实际网页接入和隔离条件见[网关 §10](../backend/services/llm-gateway-spec.md)。本节覆盖 Director、Writer、Reviewer、分批阅读以及所有重试。已确认的试用规则如下。

[外部协作 #348](../backend/services/agent-tools-spec.md#mcp-主入口与角色分工)检索书目、取回获准材料与历史，通过 MCP 或兼容入口由宿主及其子代理完成对话、写作、审核建议、润色和候选事实交回。平台没有发出模型请求，不创建模型预留、用量或零价结算记录。外部助手自身的额度与费用由其客户端处理。作者以后明确发起站内模型操作，仍按下列规则独立核对。

1. 真实调用前先确认独立材料、模型、范围、当次输入输出及费用上限。授权读取材料不等于授权付费整书重读。配置价缺失、实际模型映射无法核实或账本不可用均停止新外发。
2. 每次物理尝试先以唯一身份登记原任务、作者、授权、计价依据与预留月份。使用可证实的输入上界、最大输出、最高适用价格和全未命中情形预留，向上取到微元。对用户月输入和输出、项目月费用、当次授权分别在并发保护下核对已消耗、仍预留、待核和本次新增，三种在账状态不重复累加。超出任一硬限不派发。达到软提示线时提示余量，不代替硬限。
3. 用户输入或输出月度到限返回 `429 quota.monthly_token_limit_reached` 并注明维度。项目月度沿用 `429 quota.project_monthly_cost_limit_reached`。不得用“今日用完”解释月度上限。原尝试按预留时的作者月份结算，跨月重试重新核对当次授权和新月份额度。
4. 每次实际发生的分项用量按对应价格合计、叠加倍率，单次汇总后取整为微元。流水与月度累计按同一尝试核对，只结算一次，释放差额。只有确证未执行才可无消耗释放。费用未明转待核，保留相应占用。断线、无文字、服务重启、主动停止均不能证明免费。不得改键重发。核对沿原尝试，不触发模型。
5. 价格时段按[服务方计价规则](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)核实，独立于作者月份。2026-12-16 的 Flash 验收样例按每百万 token 计，空闲时段命中、未命中、输出分别为 0.02、1、4 元，高峰分别为 0.04、2、8 元。只作回归样本，实测重新核价。保留请求名、响应名、价表、倍率和原始计数，旧账不随新价格重算。

反例取剩余 1 元，两个窗口各申请 0.8 元，最多一个能发出。再验首字前断线、部分用量、取消后迟到回执、跨月重启、用户和项目先后到限。计数约 50 万正文字符与月输入 token 上限分开，不能假设已有占位额度足够。

## 4. 存量保留原则

达到限额仍保留章节正文、草稿、大纲、图谱、事件和 Git 版本历史。模型额度只阻止新的模型消耗。手写、保存、留稿、恢复、导出和自主定稿不消耗模型额度，不因模型到限而停用。

## 5. 关联文档

- `../backend/data/data-model.md` — `llm_usage_events` / `quota_monthly_buckets` schema
- `../backend/services/llm-gateway-spec.md §8` — `meteredLlmCall` 与 Gateway 计量契约
- `../phase1-scope.md §1.4` — 业务优先实施原则
- `../archive/progress.md` — 进度日志
