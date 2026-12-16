<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：归档 M1 核心单测覆盖率，独立列出默认测试和 PostgreSQL 集成的对照与局限。
-->

# M1 核心模块覆盖率核查

**覆盖率仍阻塞 M1 签收。** 按下表的单测范围，12 组中 10 组行覆盖率低于目标，11 组分支覆盖率低于目标。Context Orchestrator 两项均达到 80%。LLM Gateway 行覆盖率 86.98%，分支覆盖率 79.91%，按当前分母还差 1 个分支。即使只比较行覆盖率，也不能判定 M1 达标。核查见 [#364](https://github.com/lyty1997/Narrative-Maestro/issues/364)，缺口由 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 继续跟踪。

## 复现和分组

2026-12-15（UTC−04:00），应用代码基于 [`cbfc372`](https://github.com/lyty1997/Narrative-Maestro/commit/cbfc372a2db1e0c9a3a7fb355543cad275c83ba2)。本次增加核查工具和工具测试，未改应用源码。Linux、Node 24.18.0、pnpm 10.30.2、Vitest 与 V8 插件 4.1.12。先按 [README](../../README.md) 安装依赖和初始化服务。下列命令各自写入新临时目录下的 `coverage-summary.json`，独立汇总，不能把三列覆盖数相加。

| 命令 | 测试范围 | 本次通过 | 条件跳过 |
|---|---|---:|---|
| `pnpm coverage:m1` | `tests/core`、`tests/llm`、`tests/shared`，排除文件名以 `integration.test.ts` 结尾的测试 | 535 | 真实模型冒烟 1 项 |
| `pnpm coverage:m1 default` | 默认 Vitest，包含 Web、脚本和非数据库集成测试 | 4,181 | 同上 |
| `pnpm coverage:m1 db` | [受管的 PostgreSQL 专项](../../scripts/test-db.sh)，本次接入本机 Gitea，使用专属库、角色和组织 | 615 | 两个由父用例启动的子进程入口和 1 个低连接数实验 |

低连接数实验[按运维文档](../cross-cutting/deployment-and-operations.md#本机统一服务与测试数据边界)另外在连接上限 6、超级用户预留 1、其它预留 0 的专用实例通过，未混入表内。以上三列均未统计浏览器、Valkey 专项、子进程内部和真实模型流量。单测按测试目录选集，接口集成中的模拟调用另见默认列。

[实施计划 §4.5](../implementation-plan.md) 规定 70% 的核心单测目标，[TypeScript 测试规则](../../codex-rules/rules/typescript-testing-rules.md) 对部分核心模块要求 80%。EventStore 取较高值。两份规则未逐文件定义边界，也未区分行和分支。本次将两个指标分别与目标比较，展示风险，保留原有门槛。命令因测试失败、漏文件或汇总不一致而失败，数值不足记录为待补项。

## 行覆盖

| 模块 | 目标 | 核心单测 | 默认测试 | PostgreSQL 集成 |
|---|---:|---:|---:|---:|
| TenantContext | 70% | 0/22 (0.00%) | 11/22 (50.00%) | 22/22 (100.00%) |
| Project | 70% | 7/151 (4.63%) | 7/151 (4.63%) | 133/151 (88.07%) |
| Chapter | 70% | 125/707 (17.68%) | 170/707 (24.04%) | 627/707 (88.68%) |
| usage ledger | 70% | 1/11 (9.09%) | 1/11 (9.09%) | 11/11 (100.00%) |
| EventStore | 80% | 0/30 (0.00%) | 0/30 (0.00%) | 30/30 (100.00%) |
| Gitea client | 70% | 6/123 (4.87%) | 117/123 (95.12%) | 91/123 (73.98%) |
| Agent 骨架 | 70% | 1060/3132 (33.84%) | 1061/3132 (33.87%) | 2445/3132 (78.06%) |
| Auth | 80% | 0/128 (0.00%) | 64/128 (50.00%) | 116/128 (90.62%) |
| Tenant | 80% | 0/33 (0.00%) | 11/33 (33.33%) | 33/33 (100.00%) |
| LLM Gateway | 80% | 254/292 (86.98%) | 254/292 (86.98%) | 178/292 (60.95%) |
| 状态机 | 80% | 77/1725 (4.46%) | 93/1725 (5.39%) | 1464/1725 (84.86%) |
| Context Orchestrator | 80% | 428/502 (85.25%) | 428/502 (85.25%) | 397/502 (79.08%) |
| 四个源码目录（172 个文件） | — | 3007/8117 (37.04%) | 3987/8117 (49.11%) | 6348/8117 (78.20%) |

## 分支覆盖

| 模块 | 目标 | 核心单测 | 默认测试 | PostgreSQL 集成 |
|---|---:|---:|---:|---:|
| TenantContext | 70% | 0/8 (0.00%) | 6/8 (75.00%) | 8/8 (100.00%) |
| Project | 70% | 0/148 (0.00%) | 0/148 (0.00%) | 123/148 (83.10%) |
| Chapter | 70% | 43/500 (8.60%) | 59/500 (11.80%) | 410/500 (82.00%) |
| usage ledger | 70% | 0/6 (0.00%) | 0/6 (0.00%) | 6/6 (100.00%) |
| EventStore | 80% | 0/41 (0.00%) | 0/41 (0.00%) | 39/41 (95.12%) |
| Gitea client | 70% | 0/71 (0.00%) | 61/71 (85.91%) | 40/71 (56.33%) |
| Agent 骨架 | 70% | 629/2520 (24.96%) | 629/2520 (24.96%) | 1684/2520 (66.82%) |
| Auth | 80% | 0/68 (0.00%) | 35/68 (51.47%) | 55/68 (80.88%) |
| Tenant | 80% | 0/10 (0.00%) | 6/10 (60.00%) | 10/10 (100.00%) |
| LLM Gateway | 80% | 187/234 (79.91%) | 187/234 (79.91%) | 127/234 (54.27%) |
| 状态机 | 80% | 1/1457 (0.06%) | 7/1457 (0.48%) | 1095/1457 (75.15%) |
| Context Orchestrator | 80% | 360/447 (80.53%) | 360/447 (80.53%) | 312/447 (69.79%) |
| 四个源码目录（172 个文件） | — | 1817/5956 (30.50%) | 2363/5956 (39.67%) | 4079/5956 (68.48%) |

## 源码范围

[采集入口](../../scripts/quality/m1-coverage.sh) 把 `packages/core/src`、`packages/llm/src`、`packages/shared/src` 和 `apps/api/src` 下全部非声明 `.ts` 文件列入分母。总计 172 个文件，其中 28 个文件没有可执行行，核心单测另有 60 个含可执行行的文件零命中，默认测试 29 个，数据库专项 3 个。总计只代表这四个目录，不含前端。每个模块按实际命中数与总数相除，百分比截取两位小数。无可执行项时单列 0/0。

[模块清单](../../scripts/quality/m1-coverage.ts) 使用整文件统计。下表省略 `.ts`，服务指 `packages/core/src/services`，PG 指 `packages/core/src/repositories/pg`，API、LLM、共享分别指对应的 `src`。同一文件可支撑多个模块，每组内部按路径去重。四目录合计独立按源码全集计算。

| 模块 | 范围 |
|---|---|
| TenantContext、Tenant | `core/src/context` 仅声明类型，运行时计 API 的 `middleware/auth-boundary` 和 `core/src/db/transaction`。Tenant 另含 PG 的 `tenant-*` |
| Project、Chapter | Project 计服务 `project-service`、`git-repo-provisioner` 和 PG 的 `project-repository`、`volume-repository`。Chapter 计服务和 PG 的 `chapter-*` |
| usage ledger、EventStore、Gitea client | 依次为 PG 的 `usage-repository`、`eventstore-repository` 和 `core/src/adapters/gitea/client` |
| Agent 骨架、Context Orchestrator | 计服务的 `tool-registry`、`context-orchestrator`、`director-*`、`writer-*`、`reviewer-*`。编排器另按单文件列出 |
| Auth | API 的 `middleware/auth-boundary`、`middleware/csrf`、`routes/auth`，服务 `auth-service`，PG 的 `auth-repository` |
| LLM Gateway | LLM 的 `gateway`、`gateway-factory`、`provider-error`、`metered-call`、`cost` |
| 状态机 | 共享 `api/common`，服务的 `director-service`、`chapter-service-support`、`chapter-review-decision`、`writer-generation-service`、`reviewer-service`，PG 的 `conversation-repository`、`chapter-repository`。包含这些文件的其它逻辑，不能据此推断每条状态转换都已验证 |

## 两轮核对与反例

1. **分母缺失。** 只算核心单测行命中大于零的文件，分母从 8,117 缩到 6,280，同行命中 3,007 会把结果抬到 47.88%。按目录补全后为 37.04%。从实测摘要中移除零命中的 EventStore，核查会指出缺失路径。即便改小总数也会被[回归测试](../../tests/scripts/m1-coverage.test.ts)拦截。另测 1/1 与 0/99 应合为 1/100、重复路径、非法计数和纯类型。
2. **模块边界。** 将计费和模型调用并入用量落库，会得到 107/126 行（84.92%），其中 PG 落库仅触及一个常量，分支 0/6。按职责分开后，落库仍有缺口。Gitea 客户端的模拟请求和本机 HTTP 测试位于 [integration](../../tests/integration/gitea-client.test.ts)，默认列的高覆盖不能回填核心单测列。EventStore 真实数据库覆盖同理。
3. **交叉核验。** 独立逐文件核对 172 个路径与分母，重算各列总数。原始 Vitest 命令和本次三个核查入口的最终结果一致。一次采集期间编辑了正在执行的 shell 文件，导致汇总命令截断。已固定脚本哈希完整重跑。另一次数据库采集的总行命中与分支命中分别少 3 和 2，差异涉及 Gitea 客户端、自动审核与 Reviewer，原因未隔离。表中保留完成整条命令的单次结果，不取并集或最高值。
