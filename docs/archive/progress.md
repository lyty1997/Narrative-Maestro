<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：记录 Narrative Maestro 的开发进展、验证结果与遗留事项。
-->

# Narrative Maestro — 项目进度

## 任务记录

### 2026-05-28 | 跨文档设计 review + 7 项技术修复

**主题**：编码 M1 W1 启动前对 25 份 spec（约 10 000 行）做严格设计 review；找出 50+ 条问题，按"开工前必须解决（必修）/ 范围决策（待用户拍板）/ 可优化（建议）"分类。本次提交落地 7 项纯技术修复（不含范围裁剪决策）。

**完成内容**：

1. **#9 i18n 文档矛盾消除**（`docs/cross-cutting/i18n-and-error-codes.md`）：M1 收窄为"后端 `AppError` + Hono `onError` 不返中文 detail" + "前端 `ApiError` + `errors.ts` 常量 lookup" 两项；`LanguageProvider` / `useTranslation()` / 自定义 ESLint 规则 / CI 双端 key 对齐脚本 / `Intl.*` 封装 / JSX 强制 `t()` 全部明确推 Phase 2。§5 范围表 9 行 ✅ 改为 ❌ Phase 2 启用；§3 裂缝段澄清 M1 仅堵裂缝 B。

2. **#1 data-model.md 补全 `deleted_at` 字段**：§6.2 partial unique index 依赖 `deleted_at` 但 §1.x 字段块全部缺失。在 18 张 soft-delete 表显式补 `deleted_at timestamptz NULL`：projects / outlines / volumes / rules / chapters / extension_agent_configs / characters / plot_events / plotlines / foreshadowings / 6 张极简图谱表（一句话覆盖）/ review_reports / graph_pending_patches。

3. **#2 event_store 分区与唯一约束修复**（`eventstore-spec.md §3.1 §7.3 §10.1-§10.2` + `data-model.md` 同步）：删除"按 `created_at` 月分区"声明——PG 分区表 unique 必须含分区键，与 `(stream_id, stream_revision)` 同 stream 单调唯一语义不兼容。Phase 1 单表不分区，§10.2 新增"50M 行触发 HASH(tenant_id, 64) 分区"阈值策略 + maintenance role 约束。

4. **#3 stream_revision 分配方案**（`eventstore-spec.md §9.1` 新增 + §9 `append` 注释 + `repository-and-transaction-contract.md §7.2 §9`）：明确并发 append 同 stream 必须走 `pg_advisory_xact_lock(hashtext(tenant_id || ':' || stream_id))` + `SELECT MAX(stream_revision) + 1`，在 `EventStoreService.append` 内部自动完成。`EventDraft` 不含 `stream_revision` 字段；同事务内多条 append 同一 stream advisory_xact_lock 可重入。raw SQL 白名单加 advisory_xact_lock 条目。

5. **#4 task 枚举跨 spec 拆分为 `task_kind` + `assembly_template` 两层**（`context-orchestrator-spec.md` 接口 + 时序 + `reviewer-spec.md` 4 处 + 时序图 + `director-spec.md` + `graphbuilder-spec.md` 2 处 + `llm-gateway-spec.md §6.2` 路由 key 语义）：`TaskKind` = Layer C 任务边界（影响 task_id 生命周期 / LLM 计费 / EventStore actor / 熔断器作用域）；`AssemblyTemplate` = Layer A 装配模板（决定取哪些信号、按什么权重）。99% 场景两者同形可省略；仅 `chapter_review` 任务下两轮分别用 `reviewer_textual` / `reviewer_structural` 装配模板，共享同一 `task_id`。`director_verify` / `graphbuilder_extract` 等字面值在四份 spec 中全量对齐。路由表 key 语义明确为"按 task_kind 默认，chapter_review 任务按 assembly_template，graphbuilder_extract 按子段"。

6. **#6 AGE 多租户隔离硬约束**（`data-model.md §2 §7.3` + `repository-and-transaction-contract.md §9`）：AGE 把图数据存在 `ag_catalog` PG 系统表里，§7 RLS policy 不生效——租户隔离没有数据库兜底，全靠应用层。落地三件事：① AGE 节点 properties 必须冗余 `tenant_id` / `project_id`；② 所有 Cypher 查询必须含 `WHERE n.tenant_id = $tenant_id`，由 `KnowledgeGraphService.cypher()` 私有方法启动期 `assertTenantFilter` 静态校验；③ AGE 节点 / 边写入与 PG 事实表写入必须在同一 `withTenantTransaction` 事务内。raw SQL 白名单明确"任何代码绕过 `KnowledgeGraphService.cypher()` 直接调 `ageDriver.execute(...)` 视为单点泄漏路径"。

7. **#8 implementation-plan 时间表合并 + PD 求和**：① §0.5.3 12 周路线改名为"W1-W12 业务地基冲刺路线（覆盖 M1 + 部分 M2/M3）"，加注"非全 Phase 1 工期"；② §1.1 新增"单人换算"说明：完整 Phase 1 单人换算约 45 周；③ §1.2 里程碑表按 §4 任务清单逐 task 求和重核（M1 = Track A 28.5 + B 10 + C 14 + D 8 = 60.5 PD 裸 + 10 PD 缓冲 = 70 PD），加单人换算列，总计 23 周（2 人）/ 46 周（单人）；④ §4 Track A 标题数字 30 PD → 28.5 PD、Track C 13 PD → 14 PD；⑤ §4 顶部"约 61 PD"改为 60.5 PD 裸 + 10 PD 缓冲 = 70 PD。

**验证**：

- 全文 grep 校验：18 张表补的 `deleted_at` 字段（共 27 处字样含索引段）✓；"按 created_at 月分区"字样全清除 ✓；advisory lock 关键词 12 处 ✓；`task: 'xxx'` 字面值全部迁移到 `task_kind` / `assembly_template` ✓；AGE 强约束三处对齐 ✓；implementation-plan 单人换算 + 60.5 / 70 / 230 PD / 46 周齐全 ✓；i18n 文档 Phase 2 启用标注 6 处 ✓。
- 文档跨引用一致性：reviewer-spec / context-orchestrator-spec / director-spec / graphbuilder-spec / llm-gateway-spec 五份在 task 枚举上完全对齐；data-model / eventstore-spec / repository-and-transaction-contract 三份在 stream_revision 分配 + AGE 兜底上完全对齐。

**遗留问题**（需要用户范围决策，本次不动）：

- **#5 SSE 断线重连策略**：方案 A（独立 Valkey buffer 3 PD）vs 方案 B（Phase 1 不续传 0.5 PD + 刷新拉状态）。review 推荐 B。
- **#7 Phase 1 退化策略**（核心范围决策）：是否砍三大基础设施（pending 增量 / 证据链结构化 / Layer B 运行齿轮）/ 三家 LLM（Phase 1 锁定 DeepSeek 单家族）/ 5 扩展点抽象 / 9 维分两轮审核 / 三层草稿 L2 等。裁剪可省 25-30 PD，单人换算下 Phase 1 可压到约 30 周。
- **#10 三个 spike 启动**（M1 W1 末尾）：AGE benchmark / Gitea vs PG / LLM schema stress test 各 1 PD；spike 任何一项不达标都直接走退化方案（AGE → PG 递归 CTE / Gitea → `chapter_versions` 表 / schema → 严格+宽松双模式）。

**关联文档**：本次 review 完整 finding 在对话记录里，未独立落到 archive 文档；后续 #5/#7/#10 决议落地时再创建 `docs/archive/design-discussions.md` 条目。

---

### 2026-05-14 22:45:41 +08:00 | CI 稳定性与压力测试

**主题**：在基础入库门禁之外，补充运行时 smoke、稳定性测试和压力测试。

**完成内容**：

1. 新增 `scripts/runtime-check.mjs`：用 Node 22 内置 `fetch` 对 API `/healthz` 与 Web 首页做并发请求统计，输出 requests / failed / p50 / p95 / max，并按 p95 阈值失败。
2. 新增 `scripts/runtime-dev-check.sh`：启动 `pnpm dev`，等待 API / Web 就绪后执行 runtime check，结束时自动清理 dev server。
3. 新增 npm scripts：
   - `pnpm test:runtime`：轻量 smoke profile，进入 PR / push CI 门禁。
   - `pnpm test:stability`：中等请求量稳定性 profile。
   - `pnpm test:load`：较高并发压力 profile。
4. 更新 `.github/workflows/ci.yml`：`quality` job 增加 `pnpm test:runtime`，避免 PR 合入时只过静态检查但运行服务起不来。
5. 新增 `.github/workflows/stability.yml`：支持 `workflow_dispatch` 手动触发，并每天 19:30 UTC 定时跑 stability + load；执行前会启动 dev services、等待健康并准备数据库。

**验证**：

- `pnpm test:runtime` 通过：API 12 requests / 0 fail；Web 8 requests / 0 fail。
- `pnpm verify` 通过。
- `pnpm test:stability` 通过：API 180 requests / 0 fail；Web 60 requests / 0 fail。
- `pnpm test:load` 通过：API 500 requests / 0 fail；Web 120 requests / 0 fail。
- `pnpm db:check` 通过，数据层仍处于可用状态。

**遗留问题**：

- 当前压力测试目标仍是 `/healthz` 与 Web 首页，属于运行面基线；真实业务压力测试要等 M1 API / DB repository / mock LLM 端到端链路稳定后再补。
- 当前阈值按 GitHub Actions dev server 环境保守设置，不代表生产容量指标。

### 2026-05-14 18:29:05 +08:00 | GitHub Actions CI 基线

**主题**：补齐不依赖生产密钥的 CI 基线，让编译、lint、测试和本地数据层 migration 在 PR / dev / main push 上自动验证。

**完成内容**：

1. 新增 `.github/workflows/ci.yml`：
   - `quality` job：checkout → pnpm 10.30.2 → Node 22 → `pnpm install --frozen-lockfile` → `pnpm verify` → `pnpm test:integration`。
   - `database` job：启动 docker-compose dev services → 等待服务健康 → `db:migrate` / `db:check` → `db:rollback` / `db:migrate` / `db:check` → always 清理 volumes。
2. 新增 `scripts/dev-wait.sh` 和 `pnpm dev:wait`，本地与 CI 共用同一套服务健康等待逻辑。
3. CI 当前不需要任何 GitHub Secrets；只验证 mock / 本地容器链路，不触碰真实 LLM key、Gitea token 或部署凭据。

**验证**：

- `pnpm install --frozen-lockfile` 通过。
- `pnpm verify` 通过。
- `pnpm test:integration` 通过；当前为空跑入口。
- `pnpm dev:wait` 通过，当前四个本地开发容器均 healthy。
- `pnpm db:check` 通过，AGE / citext 与关键计量表存在。

**遗留问题**：

- 尚未接入真实 Playwright e2e 和覆盖率门禁；等核心 UI / API 流程稳定后再加入 CI。
- 尚未配置部署、镜像推送、真实 LLM provider 集成测试；这些后续需要 GitHub Secrets。

### 2026-05-14 11:34:19 +08:00 | 开发环境遗留项闭环

**主题**：按 2026-05-13 环境复查遗留清单，补齐本地开发服务、数据库迁移验证入口与最小 API / Web 运行骨架。

**完成内容**：

1. 补齐 workspace 结构：新增 `pnpm-workspace.yaml`、`apps/api` Hono 骨架、`apps/web` Next.js 骨架，并新增根 `pnpm dev` 同时启动 API / Web。
2. 补齐外部服务环境：新增 `.env.example`、`docker-compose.dev.yml`、`scripts/dev-up.sh`、`scripts/dev-reset.sh`，本地 PG+AGE / Valkey / Gitea / Maildev 均已启动并健康。
3. 补齐数据库迁移入口：新增 `pnpm db:migrate` / `pnpm db:rollback` / `pnpm db:check`，并新增 `0001_business_foundation.down.sql`；已验证 migrate → check → rollback → migrate → check 往返。
4. 补齐 Drizzle / NextAuth 开发依赖边界：安装 `drizzle-orm`、`drizzle-kit`、`postgres`、`next-auth`、`@auth/drizzle-adapter`，并新增 `drizzle.config.ts` 与 Drizzle schema 占位入口。
5. 修复 2026-05-12 遗留的业务地基问题：内存 store 改用 `createUuidV7()` 生成业务 ID；`appendUsageEvent` 增加 `chapterId` 同租户 / 同 project 归属校验；migration 去除 `gen_random_uuid()` 默认值以对齐“应用层统一 UUIDv7”。
6. 新增测试覆盖 usage chapter 归因错误；现有核心测试从 5 条增至 6 条。
7. 更新 `.gitignore` / ESLint ignore，排除 `.env`、Next `.next/`、Playwright 验证产物，避免本地运行产物污染门禁。
8. 记录并修复本机代理 / Next dev origin 对 localhost 验证的影响：命令行用 `curl --noproxy '*'`，Next 配置 `allowedDevOrigins: ["127.0.0.1"]` 后 HMR connected。

**验证**：

- `pnpm dev:services` 通过，四个容器已启动；`docker compose ps` 显示 PG、Valkey、Gitea、Maildev healthy。
- `pnpm db:migrate` 通过。
- `pnpm db:rollback` 通过；修复漏删 `currency_code` 后再次 `pnpm db:migrate` 通过。
- `pnpm db:check` 通过：AGE / citext 扩展存在，`llm_usage_events` / `quota_monthly_buckets` 表存在。
- `pnpm dev` 通过：API 监听 `http://127.0.0.1:3002`，Web 监听 `http://127.0.0.1:3000`。
- `curl --noproxy '*' http://127.0.0.1:3002/healthz` 返回 `{"ok":true,"service":"narrative-maestro-api"}`。
- `curl --noproxy '*' -I http://127.0.0.1:3000` 返回 HTTP 200。
- Playwright 桌面 1280×800 与移动 390×844 视口实际渲染通过，布局无重叠；截图已生成到本地验证产物并被 `.gitignore` 忽略；重启后 console 显示 `[HMR] connected`。
- `pnpm verify` 通过：typecheck / lint / test 全绿。
- `pnpm test:integration` 通过；当前仍为空跑入口。

**遗留问题**：

- 自动化测试缺口仍存在：尚无真实集成测试用例、Playwright e2e、覆盖率门禁和 CI workflow。
- 协作门禁仍未补：GitHub Actions、PR 模板、commitlint / lint-staged / husky 尚未建立。
- Next dev HMR 已在 `127.0.0.1` 下验证连接成功；若换成其他 hostname，可能还需要补 `allowedDevOrigins`。

### 2026-05-13 11:23:23 +08:00 | 环境缺口复查

**主题**：在补齐 TypeScript 验证工具链后，复查项目开发、集成验证、测试与 CI 环境剩余缺口。

**完成内容**：

1. 确认本机 Node.js、pnpm、Docker、Docker Compose 可用；`psql` 与 `redis-cli` 当前不在 PATH。
2. 复跑 `pnpm verify`，确认 `typecheck` / `lint` / `test` 全绿；复跑 `pnpm test:integration`，确认集成测试入口存在但当前无用例。
3. 检查项目目录，确认尚无 `apps/`、`scripts/`、`.github/`、`tests/integration/`、`tests/e2e/`、compose 文件、环境变量样例和数据库迁移执行配置。
4. 对照 `implementation-plan.md`，确认 M1.A.01 已部分满足验证门禁，但 API / Web / docker-compose / CI / e2e 相关 DoD 尚未完成。

**遗留问题**：

- 运行型开发环境缺口：Hono API、Next.js Web、`pnpm dev`、`/healthz` 尚未建立。
- 外部服务环境缺口：PG + AGE、Valkey、Gitea、Maildev 的 `docker-compose.dev.yml` 与 `scripts/dev-up.sh` / `scripts/dev-reset.sh` 尚未建立。
- 数据库验证缺口：已有 SQL migration 文件，但缺少 `pnpm db:migrate` / `pnpm db:rollback`、Drizzle 配置和 RLS / AGE 实际验证。
- 自动化测试缺口：尚无集成测试用例、Playwright e2e、覆盖率门禁和 CI workflow。
- 协作门禁缺口：尚无 GitHub Actions、PR 模板、commitlint / lint-staged / husky。

### 2026-05-13 11:15:30 +08:00 | 补齐 TypeScript 验证环境

**主题**：把现有 Node strip-types 临时检查升级为可复现的 TypeScript / ESLint / Vitest 验证门禁。

**完成内容**：

1. 将包管理器固定为 `pnpm@10.30.2`，新增 `pnpm-lock.yaml` 锁定开发依赖。
2. 将根脚本调整为真实门禁：`pnpm typecheck` 执行 `tsc --noEmit`，`pnpm lint` 执行 ESLint，`pnpm test` 执行 Vitest，并新增 `pnpm verify` 串联三者。
3. 新增 `eslint.config.js` 与 `vitest.config.ts`，接入 `typescript-eslint` 严格类型感知规则与 Node 测试环境。
4. 将现有核心测试从 `node:test` 迁移到 Vitest；修复真实 typecheck / lint 暴露出的类型导入、只读数组写法、UUIDv7 字节索引防护和测试断言写法问题。
5. 在 `.gitignore` 中忽略 `node_modules/`，避免本地依赖目录污染工作区。

**验证**：

- `pnpm typecheck` 通过。
- `pnpm lint` 通过。
- `pnpm test` 通过（1 个测试文件，5 个测试）。
- `pnpm verify` 通过。
- `pnpm test:integration` 通过；当前尚无 `tests/integration` 用例，命令按预期空跑通过。

**遗留问题**：

- 本次补的是不依赖外部服务的验证环境；PG / AGE / Valkey / Gitea 的 docker-compose 集成验证仍待后续补齐。
- 当前工作区存在未跟踪 `.claude/`，与本次验证环境无关，未处理。

### 2026-05-13 10:56:52 +08:00 | 开发、验证、测试环境检查

**主题**：核查当前仓库的开发环境、验证脚本与测试环境是否已搭好。

**完成内容**：

1. 按 `docs/README.md` 定位文档入口，并尝试读取项目要求的 `codex-rules/rules/*.md` 工程规范。
2. 检查仓库文件结构、`package.json`、`tsconfig.json`、`.gitignore`、M1 DevOps DoD 与现有核心测试。
3. 确认本机 Node.js `v22.22.0`、npm `10.9.4`、Docker `29.3.1`、Docker Compose `v5.1.0` 可用；`psql` 与 `tsc` 命令当前不可用。
4. 运行 `npm run lint`、`npm run typecheck`、`npm test`，三者均通过；其中 `typecheck` 当前实际复用 Node strip-types 测试，`lint` 当前只做入口文件语法检查。

**遗留问题**：

- 项目级开发环境尚未完整搭好：缺少 `docker-compose.dev.yml`、`scripts/dev-up.sh` / `scripts/dev-reset.sh`、`.env.example`、API / Web 应用骨架与依赖锁文件。
- 项目规范要求的 `codex-rules/rules/*.md` 当前工作区不存在，且 `.gitignore` 忽略了 `codex-rules`，需要恢复规范来源或更新引用路径。
- 完整验证环境尚未搭好：没有本地 `typescript` / `eslint` 工具链，`typecheck` 不是 `tsc --noEmit`，`lint` 覆盖范围不足。
- 数据库与集成测试环境尚未搭好：已有 SQL migration，但没有可执行的 PG / AGE / Valkey / Gitea compose 环境，也没有迁移运行、回滚和 RLS 验证脚本。

### 2026-05-12 16:55:27 +08:00 | 骨架代码审查

**主题**：审查当前 M1 业务地基骨架代码，判断是否可补项目全局 README。

**完成内容**：

1. 按 `docs/README.md` 定位真相源，重点核对 `implementation-plan.md`、`data-model.md`、`eventstore-spec.md`、`quota-billing.md`、`llm-gateway-spec.md` 与当前 `packages/core` 骨架。
2. 审查内存版 `TenantContext`、项目 / 章节 CRUD、LLM 计量入口、usage ledger、月度 bucket、SQL migration 与测试用例。
3. 运行现有校验：`npm run typecheck`、`npm run lint`、`npm test` 均通过；当前 Node 版本为 `v22.22.0`。
4. 发现骨架仍存在需要先处理的问题，因此未创建全局 `README.md`。

**遗留问题**：

- `appendUsageEvent` 只校验 `projectId` 归属，未校验 `chapterId` 是否属于当前 tenant / project；真实 migration 也缺少同租户复合外键或 service 层约束，存在计量归因串租户风险。
- migration 使用 `gen_random_uuid()` / 代码使用 `randomUUID()`，与数据模型中“应用层统一 UUIDv7”的决议不一致。
- 根 `typecheck` 实际只是跑 `node --experimental-strip-types --test`，没有执行 `tsc --noEmit`；`lint` 只检查 `packages/core/src/index.ts` 的语法，不能覆盖整个 TypeScript 工程。
- 项目约束要求读取的 `codex-rules/rules/*.md` 当前工作区不存在；`docs/README.md` 和进度历史仍引用这些文件，需要恢复或更新路径。

### 2026-05-11 07:07:10 -04:00 | 编码前一致性核对

**主题**：对已确认的 Phase 1 设计真相源做编码前一致性扫尾。

**完成内容**：

1. 统一 EventStore 事件命名残留：将 GraphBuilder / Reviewer / Stylist spec 中的旧 snake_case 事件名改为 `domain.event` 命名空间形式。
2. 移除 `phase1-scope.md` 中“编码期再迁移旧事件名”的过时说明，避免把已完成的文档清理误当作后续代码任务。
3. 将 `eventstore-spec.md` 的“历史命名迁移”改为“命名真相源”，明确 §4 表是 EventStore `kind` 的唯一真相源。
4. 反向搜索确认当前真相源文档中已无 `cost_estimate`、`monthly_cost_limit_usd`、`last-write-wins`、旧事件名、Drizzle/Kysely 待决策、vis.js/sigma.js 待决策、idb/Dexie 待决策等残留。
5. 尝试对修改过的 GraphBuilder PlantUML 图运行编译验证；脚本成功提取图块，但本机 PATH 未找到 `java`，因此未能完成 PlantUML 编译。

**遗留问题**：

- PlantUML 真编译仍需安装 Java 并配置 PlantUML jar；本次只完成提取验证。
- `docs/market-research/` 中仍保留少量早期 draft 版本引用，但该目录是市场调研材料，不作为编码真相源。

### 2026-05-11 | RLS policy 应用清单决议

**主题**：确认 M1 采用 tenant-level RLS，预留 Phase 2 user / project-level 权限扩展。

**完成内容**：

1. 在 `backend/data/data-model.md` 新增 M1 RLS policy 应用清单，明确 RLS 是数据库层兜底权限检查。
2. 明确普通 API request 必须在 Repository 事务边界使用 `SET LOCAL app.tenant_id` / `SET LOCAL app.user_id`，禁止业务 handler、Agent、普通 service 直接设置 session 变量。
3. 明确默认 policy 模板包含 `SELECT / INSERT / UPDATE / DELETE`，并同时使用 `USING` 和 `WITH CHECK`。
4. 明确 M1 各表 RLS 策略：`users` 不走 tenant RLS；`tenants` 用 `id = app.tenant_id`；其余带 `tenant_id` 的业务表默认启用 tenant policy。
5. 明确 `app_user` / `app_worker` / `app_migrator` / `app_maintenance` 四类 DB role 边界，禁止业务代码使用 `BYPASSRLS`。
6. 同步更新 `backend/data/eventstore-spec.md` 中 EventStore RLS 注释。

**遗留问题**：无。后续进入编码前收尾一致性核对。

### 2026-05-11 | PlantUML 验证脚本迁移

**主题**：补齐 Codex 可执行的 Markdown PlantUML 提取与编译验证脚本。

**完成内容**：

1. 新增全局 skill 源 `codex-rules/skills/markdown-plantuml/`，其中 `scripts/compile-plantuml.ps1` 支持从 Markdown 提取 `plantuml` 围栏代码块，生成独立 `.puml` 文件，并调用 PlantUML jar 编译 PNG / SVG。
2. 脚本支持 `-ExtractOnly`、`-JarPath`、`-Format png|svg`，并按 `-JarPath`、`PUML_JAR`、`PLANTUML_JAR`、仓库 `tools/plantuml.jar` 等顺序查找 jar。
3. 更新 `codex-rules/rules/markdown-diagrams.md`，将项目 PlantUML 验证命令写入规范。
4. 更新 `.gitignore`，忽略脚本生成的 `.plantuml/` 临时目录。
5. 记录 PowerShell 三反引号解析坑点到 `codex-rules/known-issues.md`。
6. 后续用户确认 Markdown 视觉预览改由思源笔记承担，已删除 Markdown HTML 预览脚本，只保留 PlantUML 编译验证脚本。
7. 移除项目根目录 `scripts/` 下的临时版本，避免 Markdown / PlantUML 能力被误认为只属于本项目。
8. 尝试将 `markdown-plantuml` 复制到 `C:\Users\Administrator\.codex\skills`，但写入全局目录的审批连续超时；当前已完成全局 skill 源文件，实际安装仍需用户手动执行或稍后重新授权。

**遗留问题**：当前环境未找到 `java`，因此只能验证 PlantUML 提取流程；PlantUML 实际编译需安装 Java 并提供 PlantUML jar。`markdown-plantuml` skill 需复制到 Codex 全局 skills 目录后才能被所有项目自动发现。

### 2026-05-11 | Markdown 预览脚本撤回

**主题**：用户确认 Codex 内本地 Markdown live preview 不是期望效果，改为使用思源笔记查看 Markdown 渲染。

**完成内容**：

1. 删除 `markdown-plantuml` skill 中的 `render-markdown-preview.mjs` 和 `serve-markdown-preview.mjs`。
2. 收窄 `markdown-plantuml` skill 职责：只负责 Markdown 内 PlantUML 图的提取、编译验证和错误修复。
3. 更新 `markdown-diagrams.md`，明确 Markdown 视觉预览由思源笔记等外部工具承担，Codex 不维护 HTML 预览脚本。
4. 保留 `.preview/` 忽略项，避免此前实验生成物在清理审批超时时污染 git status。

**遗留问题**：`docs/backend/data/.preview/` 是此前测试生成物，删除时触发审批超时，暂未清理；它不是源码真相源。

### 2026-05-11 | 外键删除语义与索引唯一约束决议

**主题**：确认 soft delete 下外键不产生野指针，并补齐 M1 索引 / 唯一约束策略。

**完成内容**：

1. 明确 soft delete 只是把行标记为不可见，主键与外键关系仍然存在，不会像释放内存一样被其它数据覆盖。
2. 明确核心业务外键默认 `ON DELETE RESTRICT` / `NO ACTION`，禁止用户请求直接触发 `ON DELETE CASCADE`。
3. 明确未来 hard purge 必须由独立后台任务执行，且需先确认无运行中任务、无恢复窗口、无审计 / 计费 / 法务保留要求。
4. 确认 M1 索引以 B-tree 为主，围绕列表、详情、冲突检测、事件回放和后台任务扫描建立；JSONB GIN / 全文索引暂缓。
5. 确认同一租户下未删除项目标题不允许重复，使用 `unique(tenant_id, title) where deleted_at is null`。
6. 补充 `event_store.stream_id` / `stream_revision`，并用 `unique(tenant_id, project_id, stream_id, stream_revision)` 保护同一事件流版本不重复。
7. 更新 `backend/data/data-model.md` 和 `backend/data/eventstore-spec.md`。

**遗留问题**：无。下一项待讨论：RLS policy 应用清单。

### 2026-05-11 | 外键与删除策略 soft delete 决议

**主题**：确认删除策略与 Git 版本回撤、EventStore 审计链不冲突。

**完成内容**：

1. 决议 Phase 1 核心业务数据默认 soft delete，不对项目、章节、结构化实体、审核报告、图谱事实、pending patch、扩展配置做 cascade 物理删除。
2. 明确 EventStore 永不删除，Gitea repo Phase 1 不删除，避免 Git 正文版本与 PostgreSQL 结构化数据失配。
3. 明确删除、恢复、章节正文回撤必须事件化：`project.deleted` / `project.restored` / `chapter.reverted`。
4. 明确恢复项目或回撤章节时，需要更新 `deleted_at` 或 `chapters.git_ref`，并写入 EventStore 留痕。
5. 更新 `backend/data/data-model.md` 和 `backend/data/eventstore-spec.md`。

**遗留问题**：无。下一项待讨论：索引与唯一约束。

### 2026-05-11 | 数据模型字段类型规范决议

**主题**：确认字段类型规范，尤其是服务端权威时间、客户端时间弱信号、金额整数化。

**完成内容**：

1. 决议服务端权威时间统一 `timestamptz` 且由服务端生成；客户端不得覆盖 `created_at` / `updated_at` / `event_store.created_at` / quota reset 等权威时间。
2. 决议客户端时间字段必须带 `client_` 前缀，只能作为同设备排序、UI 提示和排障弱信号，不参与安全、审计、计费、quota reset、EventStore 顺序或跨设备强判定。
3. 决议金额 / 成本禁止 float，统一用 `*_microunits bigint` + `currency_code` enum；Phase 1 默认 `CNY`，`¥1 = 1_000_000 microunits`。
4. 决议 token / bytes / count 用 `bigint`，revision 用 `integer not null default 1`，配置类 JSONB 默认 `{}`，列表类 JSONB 默认 `[]`，创作文本默认 `text`。
5. 更新 `backend/data/data-model.md`、`cross-cutting/quota-billing.md`、`frontend/pwa-offline.md`、`phase1-scope.md` 和 `architecture.md`，修正 `cost_consumed_usd` / `monthly_cost_limit_usd` 及 `client_updated_at` last-write-wins 旧表述。

**遗留问题**：无。下一项待讨论：外键与删除策略。

### 2026-05-10 | 数据模型 PostgreSQL enum 策略决议

**主题**：确认有限集合字段使用 PostgreSQL enum，而不是 `text + CHECK`。

**完成内容**：

1. 决议状态、角色、阶段、任务类型等有限集合字段统一使用 PostgreSQL enum，加强数据库持久化层约束。
2. 明确 TypeScript / zod enum 与 PostgreSQL enum 必须双向对齐。
3. 明确 enum migration 规则：新增值用 `ALTER TYPE ... ADD VALUE`；不得直接改旧值或删除旧值，避免破坏历史数据和回滚路径。
4. 明确 enum 只保证“值合法”，不保证“状态迁移合法”；章节 / 项目等状态流转仍必须在 service 层用显式 transition function 校验。
5. 更新 `backend/data/data-model.md` 建模原则。

**遗留问题**：无。下一项待讨论：字段类型规范（金额/成本、时间戳、JSONB、revision 默认值等）。

### 2026-05-10 | 数据模型 UUIDv7 生成策略决议

**主题**：确认 PostgreSQL 主键和跨端幂等 ID 的 UUIDv7 生成策略。

**完成内容**：

1. 决议所有主键默认使用 UUIDv7，但 PostgreSQL 字段类型统一为标准 `uuid`，不依赖数据库 UUIDv7 扩展。
2. 后端通过统一 `createUuidV7()` 生成服务端 ID。
3. 前端仅在离线 / 幂等场景生成 UUIDv7，例如 `inspirations.id`、`draft_session_id`、`Idempotency-Key`。
4. TypeScript 中所有业务 ID 使用 branded type，避免 `project_id` / `chapter_id` / `tenant_id` 等跨域混用。
5. 更新 `backend/data/data-model.md` 建模原则。

**遗留问题**：无。下一项待讨论：enum / 状态字段策略。

### 2026-05-09 | M1 API / DTO / 日志契约落地

**主题**：用户确认新增 M1 API / DTO contract，并要求前后端日志补全，错误能快速准确定位。

**完成内容**：

1. 新增 `docs/backend/api/m1-api-contract.md` 作为 M1 API / DTO / SSE / 日志契约真相源。
2. 契约覆盖通用 HTTP 约定、认证 header、成功响应、分页、普通错误、409 冲突、SSE chunk、共享 DTO 代码落点和 M1 API 清单。
3. 增加前后端日志定位规范：`trace_id` 串联一次用户操作，`request_id` 定位单次 HTTP 请求，并规定 `task_id` / `agent_run_id` / `llm_call_id` / `event_id` / `git_commit_sha` 的关联方式。
4. 明确后端结构化 JSON 日志、前端 API / SSE / draft 日志、必须记录的事件、敏感信息红线。
5. 更新 `docs/README.md`、`implementation-plan.md` 和 `cross-cutting/i18n-and-error-codes.md`，让 M1.A.02 / M1.C.03 实现时强制对齐该契约。

**遗留问题**：具体每个 endpoint 的 zod schema 和字段枚举将在 M1.A.01 / M1.A.02 代码阶段落到 `packages/shared/src/api/`。

### 2026-05-08 | 网络通信解释偏好补充

**主题**：用户补充自己对网络通信也不熟悉，后续讨论 API / DTO / SSE / HTTP 等问题时需要通俗解释。

**完成内容**：

1. 更新 `AGENTS.md` 的用户协作与解释规范，加入网络通信说明。
2. 更新 `codex-rules/rules/language.md`，要求首次提到 HTTP、cookie、CSRF、SSE 等网络相关术语时解释其在项目中的角色。
3. 更新 `codex-rules/rules/codex-workflow.md`，将网络通信纳入需要贴近用户背景解释的领域。

**遗留问题**：无。

### 2026-05-08 | LLM Gateway ProviderAdapter 实现层决议

**主题**：确认 LLM Gateway Phase 1 调用 provider 的实现方式。

**完成内容**：

1. 决议不使用 LiteLLM TS SDK；LiteLLM 官方主线以 Proxy Server / Python SDK 为主，npm `litellm` JS 包完整度与维护活跃度不足以作为 M1 依赖。
2. 决议 Phase 1 用 TypeScript 原生 `OpenAICompatibleProviderAdapter` + Node.js 原生 `fetch` 调用 DeepSeek / Kimi / GLM 官方 OpenAI-compatible API 及中转站。
3. Adapter 统一封装 URL、鉴权、SSE 解析、usage 提取、错误映射、timeout 与 abort；Gateway 自行实现路由表、重试、降级、计量和 EventStore 记录。
4. LiteLLM Proxy Server 与 New API 类中转站仅作为后续可选外部 provider adapter 预留，不进入 M1 默认部署；若自托管 New API，需单独评估 AGPL-3.0 许可风险。
5. 更新 `AGENTS.md`、`CLAUDE.md`、`architecture.md`、`phase1-scope.md`、`implementation-plan.md` 与 `backend/services/llm-gateway-spec.md`，移除“内部用 LiteLLM TS SDK/适配层”的实现表述。

**遗留问题**：DeepSeek 官方模型名在 2026-07-24 后存在废弃提示，M1 实现前需按官方最新模型路由表再核一次。

### 2026-05-08 | PWA IndexedDB 封装选型决议

**主题**：确认 Phase 1 PWA 离线数据层封装。

**完成内容**：

1. 决议选用 `Dexie.js` 封装 IndexedDB，用于本地 schema、版本升级、索引查询、批量读写和 `pending_sync` 队列存取。
2. 明确 Phase 1 不启用 Dexie Cloud，不引入第三方同步服务；同步协议仍由本项目后端 API + Background Sync 控制。
3. 更新 `phase1-scope.md`、`frontend/pwa-offline.md` 与 `architecture.md`，移除 `idb / Dexie.js` 二选一表述。

**遗留问题**：无。下一项待讨论：M1 API / DTO contract。

### 2026-05-08 | 图谱可视化库选型决议

**主题**：确认 Phase 1 / M2 图谱可视化底座。

**完成内容**：

1. 决议选用 `sigma.js + graphology`，由 `graphology` 承担前端图数据结构、布局和邻居查询，`sigma.js` 承担 WebGL 渲染与交互。
2. 明确 M2 图谱页先实现静态力导向图、节点点击、邻居高亮、搜索定位、回跳大纲/章节；不做用户手动画图编辑。
3. 更新 `phase1-scope.md` 与 `implementation-plan.md`，移除 `vis.js / sigma.js` 二选一表述。

**遗留问题**：无。下一项待讨论：IndexedDB 封装 `idb` vs `Dexie.js`。

### 2026-05-08 | 用户背景与代码注释规范持久化

**主题**：用户要求追加项目代码开发规范：用户不熟悉 TypeScript、数据库、前端，正在学习 Agent 开发；已有 Linux、资源调度、内存管理、C/C++/Python 背景；代码注释必须到位，对话解释要通俗易懂。

**完成内容**：

1. 在 `AGENTS.md` 新增“用户协作与解释规范”，明确后续解释要先讲目的和权衡，再讲实现细节，并优先使用用户熟悉的底层技术 / C/C++ / Python 背景类比。
2. 在 `codex-rules/rules/language.md` 新增“用户解释偏好”和“代码注释要求”，规定术语解释、中文注释范围、跨层契约、并发资源、数据库隔离和 TypeScript 类型技巧的注释要求。
3. 在 `codex-rules/rules/codex-workflow.md` 新增工作原则和执行纪律，要求开发过程中的解释和代码注释贴近用户背景。

**遗留问题**：无。

### 2026-05-08 | ORM 与 raw SQL 边界决议

**主题**：确认 M1 数据访问层选型与底层 SQL 例外边界。

**完成内容**：

1. 决议 Phase 1 默认 ORM 选用 Drizzle ORM + drizzle-kit，用于常规关系表 CRUD、schema 定义、migration 与类型派生。
2. 明确 AGE Cypher、RLS session setup（如 `SET LOCAL app.tenant_id`）和少量 PostgreSQL 特性允许使用受控 raw SQL。
3. 规定 raw SQL 只能封装在 `infra/db`、Repository 或 `KnowledgeGraphService` 等白名单模块中；业务 handler、Agent 和普通 service 不得直接拼写 raw SQL。
4. 更新 `backend/data/data-model.md` 与 `implementation-plan.md`，消除 Drizzle vs Kysely 待决策风险。

**遗留问题**：无。下一项待讨论：图谱可视化 `vis.js` vs `sigma.js`。

### 2026-05-08 | Codex 工程规范移出设计文档区

**主题**：用户指出 `docs/` 是项目设计文档区，Codex 工程规范不应放在其中。

**完成内容**：

1. 将 Codex 工程规范从 `docs/engineering/` 迁移到项目根目录 `codex-rules/rules/`。
2. 将工具链已知问题从 `docs/known-issues.md` 迁移到 `codex-rules/known-issues.md`。
3. 将全局入口模板迁移到 `codex-rules/global-AGENTS.md`。
4. 更新 `AGENTS.md`、`CLAUDE.md`、`docs/README.md` 和 `implementation-plan.md` 中的路径引用。
5. 清理 `docs/` 下工程规范文件，保持 `docs/` 只承载产品、架构、范围、实施计划与历史进度文档。

**遗留问题**：迁移过程中产生的 `codex-rules-local/` 与 `codex-workflow.tmp.md` 因 Windows ACL 限制无法直接删除，已加入 `.gitignore`，不会进入版本控制。

### 2026-05-08 | 设计确认状态同步 + Codex 工程规范落地

**主题**：用户确认现有设计文档均已确认，并要求把 Claude Code 规则改写为 Codex 可执行工作流。

**完成内容**：

1. 将核心设计文档头部状态从 draft / 讨论中同步为“已确认（用户决议落地）”：
   - `architecture.md`
   - `backend/agents/director-spec.md`
   - `backend/agents/writer-spec.md`
   - `backend/agents/reviewer-spec.md`
   - `backend/agents/graphbuilder-spec.md`
   - `backend/agents/stylist-spec.md`
   - `backend/services/context-orchestrator-spec.md`
   - `backend/services/llm-gateway-spec.md`
2. 新增 `codex-rules/rules/` 作为 Codex 工程规范真相源：
   - `codex-workflow.md`
   - `typescript-coding-rules.md`
   - `typescript-testing-rules.md`
   - `concurrency-resource-safety.md`
   - `python-coding-rules.md`
   - `git-workflow.md`
   - `language.md`
   - `markdown-diagrams.md`
   - `tool-failure.md`
3. 新增 `codex-rules/known-issues.md`，记录 Windows PowerShell UTF-8 读取和 `rg.exe` 拒绝访问两个已知工具链坑点。
4. 更新 `AGENTS.md`、`CLAUDE.md`、`docs/README.md`、`implementation-plan.md`，移除对 `~/.claude/rules/*` 的依赖，改为引用 `codex-rules/rules/*`。

**遗留问题**：无。下一步可进入 M1.A.01 Monorepo 工程化编码准备。

### 2026-05-08 | Codex 工程规范全局化准备

**主题**：用户要求将当前 Codex 可执行规范提升为全局规范，不只在 Narrative Maestro 项目内生效。

**完成内容**：

1. 新增 `codex-rules/global-AGENTS.md`，作为本机 `~/.codex/AGENTS.md` 的全局入口模板。
2. 保留 `codex-rules/global-AGENTS.md` 与 `codex-rules/rules/*.md` 作为后续手动同步到用户级 `~/.codex` 的源文件。
3. 全局化文本已在源文件中表达，不再保留安装脚本。

**遗留问题**：实际写入 `C:\Users\Administrator\.codex` 需要越出当前 workspace。已发起审批请求，但自动审批多次超时；待用户明确允许后运行安装脚本完成全局落地。

### 2026-04-27 | LLM 决议大调整：放弃 Claude，Phase 1 转向 DeepSeek + Kimi + GLM

**背景**：用户指出 Claude API 太贵，开发期需省成本；且产品面向中文创作者，DeepSeek / Kimi / GLM 中文语感更契合且价格远低于 Claude。决议：

1. **Phase 1 LLM 范围调整**：
   - ❌ 放弃 Anthropic Claude 家族（Opus 4.7 / Sonnet 4.6 / Haiku 4.5）
   - ✅ 接入 DeepSeek（V3 / R1）+ Moonshot Kimi（v1-8k / 32k / 128k）+ 智谱 GLM（4 / 4-flash / 4-plus）三家中文优化模型
   - Anthropic Claude / GPT / Gemini 留 Phase 2 评估
2. **Gateway 实现层**：内部用 TypeScript 原生 OpenAI-compatible ProviderAdapter + fetch 调用 provider；LiteLLM TS SDK 不作为依赖，LiteLLM Proxy 仅作为后续可选外部 adapter 预留
3. **路由表全替换**（llm-gateway-spec.md §6.2）：
   - 重模型：`writer_chapter_draft` → kimi-v1-128k / `reviewer_structural` → deepseek-reasoner / `director_verify` → deepseek-reasoner / `import_analysis` → kimi-v1-128k
   - 中模型：`reviewer_textual` → deepseek-chat / `graphbuilder_extract` 节点段 → deepseek-chat / `director_translate` → deepseek-chat / 主归属推断 → glm-4
   - 轻模型：`graphbuilder_extract` 关系段 → glm-4-flash / Story Arc 摘要 → glm-4-flash / 节奏度量解释 → glm-4-flash
   - 扩展：`extension_stylist` → deepseek-chat（默认）
4. **降级策略调整**：
   - 仅家族内降级（DeepSeek reasoner→chat / Kimi 128k→32k→8k / GLM plus→4→flash）
   - 不跨家族降级（避免家族切换的 prompt 适配差异 + 计费混乱 + 合规行为不同）
   - 跨家族切换走层 5 用户介入路径
5. **计费规则调整**（quota-billing.md §1）：
   - 移除 Claude 特有的 `cache_creation_tokens × 1.25`
   - 改 `cache_read_tokens × 0.1` 为 DeepSeek `prompt_cache_hit_tokens × 0.1`（仅 DeepSeek）
   - Kimi / GLM 当前无公开 prompt cache 接口，按 input 全额计费
   - 项目月度成本上限默认 $20 → ¥30（DeepSeek + Kimi + GLM 单价远低于 Claude）

**落地范围**（约 30+ 处编辑跨 9 份文档）：

- `architecture.md`：§11 全章重写（§11.1 LLM 范围 / §11.3 任务分层 / §11.4 家族内降级 / §11.5 摘要）+ §4.2 LLM Gateway 服务声明
- `phase1-scope.md`：§1.3 不做的事 / §4.3 LLM 接入 / §5.16 L2 LLM 调用层 / §5.18 计量与限额 / §6.1 Phase 2 留项
- `backend/services/llm-gateway-spec.md`：§1 实现层选型 / §5.2 层 3 家族内降级 / §6.2 路由表 / §7.2-7.4 多家族 key 池 / §8.1 TokenUsage / §10 边界 / §11 Phase 2 演进
- `backend/services/context-orchestrator-spec.md`：§5.1.1 预算分层（重/中/轻模型示例）
- `backend/agents/stylist-spec.md`：§2.1 设计动机 / §3.4 model_override / §3.7 模型选择能力
- `cross-cutting/quota-billing.md`：§1 token 计费粒度 + 三家定价对照 / §2 降级模型计价 / §5 内测期占位
- `cross-cutting/content-safety.md`：§1 L2 LLM 调用层（generic content_filter 描述）
- `implementation-plan.md`：M1.A.12 LLM Gateway 简化版（DeepSeek 起步 + OpenAI-compatible ProviderAdapter）/ M3.A.05-06 五层兜底 + 路由表 / 外部依赖（DeepSeek M1 + Kimi/GLM M3）/ 风险登记 R1
- `CLAUDE.md`：技术栈 LLM 行

**Phase 1 边界保持不变**：

- 流式 SSE / 五层兜底 / 平台 key 池 / BYOK 内部化 / 4 类配额 / 计量限额 — 接口契约与实现策略不动
- ProviderAdapter 仅是适配工具，本系统的 §3 接口契约 / §5 兜底链 / §6 路由表 / §8 监控仍由 Gateway 自行实现

**风险**：

- 已确认不使用 LiteLLM TS SDK；M1.A.12 直接实现 fetch OpenAI-compatible API 的 ProviderAdapter
- DeepSeek / Kimi / GLM 内置内容过滤更严，可能触发更多 L2 拦截 → 由 Director 转译用户调整大纲 / 细纲

### 2026-04-27 | 文档体系按方案 B 重新整理归类（前后端分离 / 层级分离 / 模块分离）

**背景**：用户指出现有文档平铺在 `docs/` 下没有层级感；前端 spec 全埋在 `architecture.md §10`；横切关注点（W+ / 合规 / 计量 / Gitea / i18n）也散在 architecture 各处。提出三方案后选择方案 B（中量：子目录归类 + 拆 architecture 关键块）。

**最终目录结构**（新增 README.md + 8 份新拆文档）：

```
docs/
├── README.md                              文档导航（新建）
├── architecture.md                        系统总架构（瘦身：1800+ → 1138 行）
├── phase1-scope.md / implementation-plan.md
├── backend/
│   ├── agents/{director,writer,reviewer,graphbuilder,stylist}-spec.md
│   ├── services/{context-orchestrator,llm-gateway}-spec.md
│   └── data/{eventstore-spec,data-model}.md
├── frontend/{editor-and-author-mode,pwa-offline}.md
├── cross-cutting/{concurrency-w-plus,content-safety,quota-billing,git-governance,i18n-and-error-codes}.md
├── archive/{design-discussions,progress}.md
└── market-research/
```

**落地动作**：

1. **Step 1 物理移动**（git mv + mv）：5 agent + 2 service + 1 data spec → backend/；design-discussions + progress → archive/；新建 frontend/ + cross-cutting/ 目录
2. **Step 1 引用更新**：
   - Pass 1 sed：所有 `docs/xxx-spec.md` 完整路径形式 → `docs/<新目录>/xxx-spec.md`
   - Pass 2 sed：spec 间 backtick 互引按目录关系加相对路径前缀（`../services/` / `../data/` / `../agents/` / `../../`）
3. **Step 2 拆 architecture 横切关注点**（5 份新文档）：§11.5 计量限额 / §8.9 内容合规 / §12.6 Gitea 治理 / §10.10 i18n / §8.8 W+ 并发 → `cross-cutting/`
4. **Step 3 拆 architecture 前端 + 数据模型**（3 份新文档）：§10.9 PWA / §10.8.3+§10.8.4 章节编辑 → `frontend/`；§12.1-§12.5 数据模型 → `backend/data/data-model.md`
5. **Step 4 architecture 收口**：每个被拆章节在原位留**指针 + 5-7 行摘要**；重写 §13 文档关系按新目录结构（5 子节）
6. **Step 5 文档导航**：新建 `docs/README.md`（按问题找文档表 + 维护原则 + 编码期对照清单）

**核心收益**：

- architecture.md 从 1800+ 行瘦身到 1138 行；剩余内容下沉到 8 份独立 spec
- 每个决议都有**唯一真相源**（spec 文件），architecture 仅保留指针 + 摘要
- 目录层级清晰体现三分离：前端 vs 后端 / Agent vs 服务 vs 数据 / 模块 vs 横切
- 跨文档引用用相对路径（IDE 跳转友好）

**执行风险与缓解**：

- Edit 长 old_string 字符级精确匹配（全/半角括号）易出错 → 改用 Python 脚本按章节标题定界提取，零字符级匹配
- 拆出后引用断裂 → spec 顶部声明真相源 + 关联章节；架构层留指针；用相对路径让 IDE 跳转友好

### 2026-04-27 | 起草 implementation-plan.md（编码迭代级排期文档）

**背景**：用户指出 phase1-scope.md 粒度太粗，无法指导每轮迭代（缺任务粒度 / 依赖关系 / 工日估算 / DoD / 风险登记 / 外部依赖跟踪 / 架构骨架→模块映射）。phase1-scope.md 的职责是范围硬边界，不应承担排期。决议：另起 `docs/implementation-plan.md` 承接迭代级排期。

**新文档结构**（568 行）：

- §0 文档定位（与 phase1-scope.md 职责区分）
- §1 整体路线（Phase 1 总工期 225 PD ≈ 22.5 周，2 人团队历时 ≈ 5.5 个月）
- §2 任务粒度约定（单 task ≤ 3 PD / 编号 `M{N}.{Track}.{seq}` / 状态标记 5 种 / 任务卡字段）
- §3 外部依赖与 blocker（Anthropic key 池 / Gitea / GitHub / 域名 / 备案 / 法务 / PostHog / 对象存储 8 项）
- §4 **M1 详细任务清单**（30 task / 62 PD）
  - Track A 后端基座 12 task / 23 PD
  - Track B 核心 Agent 骨架 5 task / 12 PD
  - Track C 前端基座 10 task / 19 PD
  - Track D DevOps + 测试 4 task / 8 PD
  - 每个 task 含描述 / 依赖 / DoD / 风险
- §5-§8 M2-M5 PoR 任务清单（粒度递减，临近启动时再细化到 §4 模板粒度）
- §9 Sprint 流程模板（每周节奏 / 任务认领 / 阻塞上报 / 范围变更）
- §10 风险登记册（10 项已知风险）
- §11 与其他文档关系
- 附录 A：M1 任务依赖图（文字版 + 关键路径）

**与其他文档的协作模型**：

- `phase1-scope.md` = 范围硬边界（做什么 / 不做）
- `implementation-plan.md` = 怎么做 / 谁先谁后 / 多久（每周 sprint 实时维护）
- `progress.md` = 已发生的进度日志（事后追加）
- `architecture.md` + `*-spec.md` = 实现真相源（task 描述里所有"按 §X.Y 实现"指向这些）

**关键工期估算**：M1 6.5 周 / M2 5 周 / M3 3.5 周 / M4 4 周 / M5 3.5 周 = Phase 1 总 22.5 周（含每个 M 内嵌 20% 缓冲）。M1 已细化到 task 粒度，M2-M5 PoR 粒度临近时再细化（避免过早精算 + 工期估算偏差）。

**`phase1-scope.md §9` 同步**：进度追踪指针改为指向 implementation-plan.md（任务排期）+ progress.md（已发生日志）双轨。

### 2026-04-27 | P2 缺口闭环 3/3（导出格式归属 / 灵感离线合并 / i18n 全栈预埋）

**背景**：P0 + P1 全闭环 + 跨文档终审完成后，按计划补 P2 三项次要决策。

#### P2-1 导出格式归属

**拍板**：**全后端 API 实现，前端只触发 + 下载**

理由：

- DOCX 二进制 → 服务端 `docx` lib 或 pandoc 子进程更稳；前端不可靠
- AI 生成内容标识必须服务端注入防篡改
- 项目 zip 含 git bundle，前端拿不到 git 数据
- 大型导出走 SSE / chunked transfer 避免内存爆
- 统一计费监控

接口：

- `POST /chapters/{id}/export?format=md|docx` chunked stream
- `POST /volumes/{id}/export?format=md|docx&pack=zip` chunked stream
- `POST /projects/{id}/export?format=zip` SSE 流式

落地：`architecture.md §9.5.1` 新 + `phase1-scope.md §5.12` 扩展

#### P2-2 灵感离线编辑合并

**拍板**：**append-only + per-record last-write-wins，不做手动合并 UI**

理由：灵感是流水账数据，与章节正文"精雕细琢"不同；手动合并 UI 性价比低

规则：

- 多端新增 → UUIDv7 客户端生成，独立 INSERT
- UPDATE 冲突（revision mismatch）→ `client_updated_at` 较新方胜；败方写 EventStore `inspiration.discarded_by_remote_newer` 留痕
- DELETE + 远端有更新 → 一次性 toast 二选一

数据 schema：`inspirations` 表加 `device_id` / `client_updated_at` / `revision` 字段；`id` UUIDv7 客户端生成

落地：

- `architecture.md §10.9.6` 新（灵感离线编辑合并策略 5 子节）
- `architecture.md §12.1.4` `inspirations` 表新增（含完整字段）
- `phase1-scope.md §5.17` 加灵感同步规则
- `eventstore-spec.md §4.10` 新 inspiration.\* 命名空间（4 事件）

#### P2-3 i18n 系统级策略（按用户参考设计 + 本项目化批判吸收）

**拍板**：**架构层全栈预埋 + 单 locale（zh-CN）上线 + 全栈错误码契约堵住两个裂缝**

核心两条路线：

1. **前端类型驱动 + 真相源**：`src/i18n/zh-CN.ts` SoT；`TranslationKey = NestedKeyOf<typeof zhCN>`；后续语言 `Record<TranslationKey, string>` tsc 强制对齐
2. **全栈错误码契约**（关键 — 堵住业务/API 层 + 后端 detail 两个常见架构裂缝）：
   - **裂缝 A 前端 API/hook**：`ApiError(errorCode: TranslationKey, params, httpStatus, logMessage?)`；组件层 catch 后 `t(e.errorCode, e.params)` 翻译
   - **裂缝 B 后端 Hono**：`AppError(code, params, httpStatus, logMessage?)`；全局 `onError` 仅返回 `{error_code, params}`，**不返回中文 logMessage**（仅落服务端日志，避免泄漏到客户端）
   - 错误码命名 `{namespace}.{snake_case}`（与 EventStore 同形）
   - 错误码清单集中在 `backend/src/errors/codes.ts`，与前端 `i18n/zh-CN.ts::errors.*` 双向对齐 + CI 校验

强制约束：

- 自定义 ESLint 规则 `nm/no-cjk-in-data-layer`（`api/**` + 业务 hook + Service 禁 CJK 字面量，CI 阻断）
- JSX 强制 `t()` 包装
- `Intl.*` 统一封装在 `utils/format.ts`，禁止散用 `toLocaleDateString`

10 个本项目实际错误码样例（见 `architecture.md §10.10.4`）：`chapter.not_found` / `chapter.draft_revision_conflict` / `chapter.streaming_locked` / `quota.daily_token_limit_reached` / `quota.project_monthly_cost_limit_reached` / `llm.gateway_circuit_tripped` / `extension.disabled_by_circuit_breaker` / `content_safety.blocked` / `auth.session_expired` / `system.unknown`

**用户参考设计的批判吸收**：保留核心思想（类型驱动 + 真相源 + 三层 fallback + 错误码契约），去掉照搬痕迹（`frontend/src/i18n/` 路径改 Next.js App Router 的 `src/i18n/`；删 `react-refresh/only-export-components` 因为 Vite 特性 Next.js 不强相关；上传场景例子换成本项目章节并发场景；后端 routes.py 改成 Hono onError）。

落地：

- `architecture.md §10.10` 新（i18n 系统级策略 5 子节，含错误码契约 + 错误码样例 + Phase 1 范围划线）
- `phase1-scope.md §1.3 / §4.2 / §5.19 / §6.1 #6` 4 处更新
  - §1.3 「❌ 多语言支持」改 「❌ 实际启用 locale 切换 UI（i18n 框架已预埋）」
  - §4.2 前端栈加 i18n 预埋（自研轻量，不引 react-i18next 避免重 bundle）
  - §5.19 新增完整 i18n 预埋决议落地
  - §6.1 #6 多语言留 Phase 2 描述更新

#### Phase 1 设计阶段全闭环

✅ P0 全部 4 项 + P1 全部 4 项 + P2 全部 3 项 + 跨文档一致性审计 6 项 + P0/P1 后终审 14 处修复 = **设计阶段所有阻塞性决策已闭环**

剩余非工程任务（不阻塞写代码）：

- 算法备案（《生成式人工智能服务管理暂行办法》）
- 用户协议 / 隐私政策起草

---

### 2026-04-27 | P0/P1 全闭环后跨文档终审（约 14 处一致性修复）

**背景**：P1 全部 4 项闭环后，按用户要求"再做一轮终审"，重点扫 phase1-scope.md / architecture.md，并 spawn Explore subagent 并行扫其他 8 份 spec + 2 份历史归档。

#### 主对话扫到的真冲突（修复 14 处）

**phase1-scope.md（6 处）**：

1. **§6.1 #7「移动端 native app / PWA」** vs §5.17 PWA 已 Phase 1 → 拆为「移动端 native app（PWA 离线已在 Phase 1 §5.17 落地）」
2. **§7 决策回溯**只到 2026-04-25 → 补 2026-04-27 四行（P0 闭环 / P1 闭环 / PWA 加入 Phase 1）
3. **§5.5 EventStore 事件名** `stylist_polish_rejected` / `extension_disabled_by_circuit_breaker` → 改新格式 `stylist.polish_rejected` / `extension.disabled_by_circuit_breaker`
4. **§5.14 事件示例** `chapter_metadata_updated` 等 4 个 → 改新格式 `chapter.metadata_updated` / `outline.node_updated` / `plotline.updated` / `rules.updated`
5. **§5.16 `content_safety_blocked`** → 改 `content_safety.blocked`
6. **§5.18 `cost_threshold_reached`** → 改 `cost.threshold_reached`

**architecture.md（6 处）**：

1. **Line 780** 4 个 PATCH 事件名旧格式 → 改新格式
2. **Line 826** `content_safety_blocked` → 改新格式
3. **Line 1034** `chapter_status_changed` → 改 `chapter.status_changed`
4. **Line 1079** `chapter_draft_discarded` → 改 `chapter.draft_discarded`
5. **Line 1231** `EventStore.llm_call_succeeded` → 改 `EventStore.llm.call_succeeded`
6. **§13 文档关系**：stylist-spec 描述补失败兜底；eventstore-spec 描述命名空间数 11 → 12（新增 extension）+ 事件 kind 35+ → 40+

**eventstore-spec.md（1 处）**：

- §4.6.1 extension._ 错误地嵌套在 §4.6 llm._ 子节下 → 提为独立 §4.7（content_safety 顺延 §4.8，import 顺延 §4.9）

**reviewer-spec.md（1 处）**：

- §12 文档关系 Stylist 行：补「F2 失败兜底降级到 Writer 原 DRAFT，Reviewer 照常审核 DRAFT 不感知失败链路」

#### subagent 报告误报 / 历史归档无需处理

- design-discussions.md 行 57 「模板作为第一优先级」→ 实际行 57 已是 📌 后续更新指针，C1-C4 决议明确"模板不作正式审核基线"——subagent 误报
- progress.md 行 382 命名规范 → 历史归档不回写
- llm-gateway-spec §8.4 / reviewer-spec §3.6 / eventstore-spec §4.6.1 三项小建议已在主对话补全

#### 终审结论

✅ Phase 1 全部 9+1 份 spec 文档（含 eventstore-spec）跨文档一致性达成；事件命名规范全文统一新格式（`{namespace}.{verb}_{past_tense}`）；P0 + P1 决议落地无残留旧措辞。

✅ 工程类阻塞项零残留；Phase 2 留项清单清晰（28 项，含 PWA 已勾掉移到 Phase 1）。

### 2026-04-27 | P1 缺口闭环（EventStore / Gitea / 计量限额 / Stylist 失败兜底——4/4 全闭环）

**背景**：上一轮闭环全部 P0 后，按计划继续 P1 缺口（阻塞 Phase 1 上线）。本会话完成 4/4：EventStore schema + 事件版本演进（P1-1）、Gitea 治理（P1-2）、计量与限额具体策略（P1-3）、Stylist 失败兜底（P1-4）。Phase 1 上线前的工程类阻塞项全部解除（剩下 2 项是法务/运营：算法备案 + 用户协议/隐私政策）。

#### P1-3 计量与限额具体策略（4 决议项）

| 决议项                   | 拍板结果                                                                                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Q1 Token 计费粒度**    | 4 类 token × 系数：input × 1.0 / output × 1.0 / cache_read × 0.1 / cache_creation × 1.25；失败 partial token 仍计入；BYOK Phase 1 不开放给客户（仅运维内部使用），按官方 API 调用模式收费                                                                                |
| **Q2 降级模型计价**      | 按实际执行模型计价（Opus→Haiku 降级则按 Haiku 4.5 单价收）；前端弹「本次使用降级模型，按 X 单价计费」；EventStore `llm_call_succeeded` 已含 `fallback_path`，财务可追溯                                                                                                  |
| **Q3 软/硬上限触发动作** | 用户日 token（软）：50% 无提示 / 80% toast / 100% 阻塞 + 弹对话框；不允许自助突破；次日 00:00（user.timezone）reset。项目月度成本（软）：80% toast / 100% 阻塞 + 弹对话框；用户可自助 $0-$200，超 $200 联系客服。项目数 / 存储（硬）：阻塞「新建」动作，已有内容只读保留 |
| **Q4 内测期占位**        | 用户日 token：input 500K + output 100K；项目数：5 / 用户；存储：500 MB / 用户；项目月度成本默认 $20。全部标注「placeholder, MVP 后真实数据校准」                                                                                                                         |

**存量保留原则**：任何上限触发都不删除已生成内容（章节正文 / 草稿 / 大纲 / 图谱 / 版本历史全保留），仅阻塞"产生新消耗"动作。

**落地编辑（约 7 处）**：

- `architecture.md §4.2`：Quota Service 描述细化 + 指向 §11.5
- `architecture.md §11.4`：自动降级行追加"按实际执行模型计费"标注
- `architecture.md §11.5` 新增（5 子节）：Token 计费粒度 / 降级模型计价 / 软上限触发动作 / 存量保留原则 / 内测期配额占位
- `architecture.md §12.1.0`：`quota_records` 表扩字段（input/output/cache_read/cache_creation 4 类 token 分项 + cost_consumed_usd + warn_threshold_reached / hard_limit_reached + period_start 标 user.timezone）
- `architecture.md §12.1.1`：`projects` 表新增 `monthly_cost_limit_usd`（默认 20，0-200 自助）
- `llm-gateway-spec.md §8.1`：CostRecord cost_estimate 注释扩展（4 类系数 + 失败 partial + 降级实价）；is_byok 注释更新为"Phase 1 仅运维内部使用"
- `llm-gateway-spec.md §8.4`：预警章节重写——区分用户日 token / 项目月成本 / 项目数 / 存储 4 类 + 三档触发动作 + 存量保留 + 事件名编码期迁移备注
- `llm-gateway-spec.md §10`：成本预警评估行更新为"Phase 1 启用项目月度成本上限（软）+ 用户日 token 软上限"
- `phase1-scope.md §5.1`：用量限额行简化指向 §5.18
- `phase1-scope.md §5.18` 新增：完整 4 决议项落地

#### P1-1 EventStore schema + 事件版本演进 / P1-2 Gitea 治理

（上一会话已完成，详见上一轮 progress 条目；本会话主要补 P1-3 / P1-4 闭环）

#### P1-4 Stylist 失败兜底（4 决议项）

| 决议项               | 拍板结果                                                                                                                                                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **EX1 F2 处置流程**  | F1（LLM 调用失败）走 Gateway 五层兜底；F2（能力校验失败）扩展层自管：自动收紧参数（`preserve_original_strength` +1 档 / `max_word_change_ratio` × 0.5）重试 1 次 → 仍失败用 Writer 原 DRAFT。理由：F2 是确定性失败，参数不变重试无意义；不无限重试避免浪费 token |
| **EX2 用户通知**     | 前端 toast「Stylist polish 校验失败（原因：XX 超限），已使用原 DRAFT 继续」；不阻塞主流程，不弹用户介入对话框（与 Gateway 五层兜底层 5 区分）；billing 视图标注 `polish_failed: true` 让用户审计成本                                                             |
| **EX3 熔断器粒度**   | 本项目内连续 3 次失败（F1+F2 合并计数；任何 1 次成功重置 counter）→ 自动禁用本项目扩展 + 横幅「Stylist 因连续失败已禁用」+ 用户手动重启 reset；不跨项目计数                                                                                                      |
| **EX4 失败配额计费** | 消耗 token 照常计入 cost_estimate；与"自动降级实价计费"哲学一致：token 已被 LLM 烧掉，不退款；F1 路径上 Gateway 内部重试也按 §11.5 规则累计                                                                                                                      |

**两类失败模式区分**：

- **F1 LLM 调用失败**（网络 / 限流 / `AUTH_FAILED` / `CONTENT_FILTERED` / `SCHEMA_VALIDATION_FAILED` / `EMPTY_RESPONSE` / `OUTPUT_TRUNCATED`）→ Gateway 五层兜底承担，耗尽后扩展层判失败
- **F2 能力校验失败**（字数 ±15% / 段落 ±10% / 实体名稳定 / 段落顺序稳定，4 项任一不过）→ 扩展层自管收紧重试

**落地编辑（约 5 处）**：

- `stylist-spec.md §2.7` 重写：5 子节（两类失败模式 / F2 收紧重试 / 用户通知 / 熔断器粒度 / 失败配额计费）
- `stylist-spec.md §3.5` 微调：指向 §2.7 的处置链而不是直接说"被拒绝"
- `stylist-spec.md §4` 边界：失败兜底条目细化（区分 F1/F2 + 熔断器粒度）
- `phase1-scope.md §5.5`：Stylist 失败兜底条目细化（5 子项）
- `architecture.md §4.2`：Extension Registry 行追加失败兜底语义指针
- `eventstore-spec.md §4.6.1` 新增（5 个事件 kind）：`extension.invocation_started` / `extension.invocation_succeeded` / `extension.f1_failed` / `stylist.polish_rejected` / `extension.disabled_by_circuit_breaker`

### 2026-04-27 | 跨文档一致性审计 + P0 决策缺口闭环（13+ 项决议，约 33 处编辑）

**背景**：subagent 跨文档审计报告识别 6 项一致性问题（高/中/低）+ 10 项决策缺口（P0/P1/P2）。本轮按"先确认现状再讨论"节奏，逐项核对、讨论、落地全部 P0 + 全部一致性问题；P1 / P2 缺口留下次会话处理。

#### 一、跨文档一致性审计（6 项处理结果）

| #   | 严重度 | 问题                                                                      | 处理                                                                                                          |
| --- | ------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | 高     | Reviewer 维度 8→9 残留 in 历史归档（design-discussions.md / progress.md） | A 方案：保留历史 + 加 📌 后续更新指针；design-discussions.md 12 处 + progress.md 3 处                         |
| 2   | 高     | 扩展点措辞不一致（"预留" vs "声明不实现"）+ stylist-spec 内部矛盾         | 5 处统一为"5 个扩展点抽象基类 + 执行管线 Phase 1 全建；仅 post_draft 注册实例，其他 4 个 noop 通过"（方案 Y） |
| 3   | 高     | LLM 模型范围 in llm-gateway-spec                                          | **误报**——§10 第一条已明确                                                                                    |
| 4   | 中     | graph*patch*\* 事件名一致性                                               | **误报**——所有文档已统一                                                                                      |
| 5   | 中/低  | draft_substate 单一真相源                                                 | **误报**——architecture §5.4 已是源，writer-spec 3 处显式引用                                                  |
| 6   | 低     | "不做/预留/留 Phase 2"措辞混用                                            | subagent 方向错——三种措辞各有合理语义；真正问题是 context-orchestrator-spec §9 P0-3 漏改的 1 处矛盾，已修复   |

**A 方案规范**：design-discussions.md / progress.md 是工程历史归档，不回写旧条目；被后续决议覆盖时加 `**后续更新（YYYY-MM-DD｜决议名）**：...` 指针指向最新真相源。

#### 二、P0 决策缺口闭环（3 项 = 26 个子决议）

**P0-1 章节并发编辑冲突处理 — W+ 方案**

- 决议：PG 行级乐观锁 + Git fast-forward + 字段级 PATCH + 冲突 b 弹窗
- 4 张表加 `revision: int`：`chapters` / `outlines` / `rules` / `plotlines`
- `DRAFTING.streaming` 期间 Valkey 短租约（唯一悲观锁场景，30s + 10s 续期）
- "同行不同字段"也会触发冲突（明确与飞书级 OT/CRDT 的差距，留 Phase 2）
- 冲突 UI = 弹窗对比 + 3 按钮（保留本端 / 接受对端 / 手动合并）
- 落地：`architecture.md §5.4` 引用 + `§8.8` 新章节（5 子节）+ 4 张表 schema 加 revision；`phase1-scope.md §5.14` 新章节

**P0-2 前后端状态同步 — D1-D7 + A1-A6 共 13 项决议**

数据流层（D 系列）：

- D1 流式 chunk → DRAFTING.done 一次 commit；流式期靠 EventStore（与 LLM Gateway 现有 chunk + sequence 设计一致）
- D2 图谱**完全只读**（果不能倒因，新增 §6.0 派生性原则）—— 触发 phase1-scope §5.13 修订（"静态可视化 + 表单编辑" → "完全只读，修改入口在大纲/细纲/正文"）
- D3 图谱表不加 revision（与 D2 一致）
- D4 不做 undo/redo（Phase 1）；编辑器内字符级 undo 除外
- D5 React Query / TanStack Query 管服务端状态 + Zustand 管 UI 状态
- D6 SSE + EventEnvelope 抽象（业务事件层与传输层解耦）；Phase 2 协同编辑场景**新增** WebSocket 通道并存而非替换
- D7 章节编辑三层保护：L1 localStorage（节流 5s）+ L2 服务端 `draft_content_temp` 字段 + L3 用户主动 commit；多 tab 走 `draft_revision` 独立乐观锁；4 个版本 API（GET versions / GET version / GET diff / POST revert）

UI/交互层（A 系列，章节编辑器）：

- A1 编辑入口：USER_REVIEW + APPROVED；章节审阅区右上角 `[编辑章节正文]`
- A2 编辑器：**TipTap**（基于 ProseMirror，WYSIWYG markdown，类 Word 体验，默认隐藏源码）
- A3 草稿状态指示：进入横幅 + 编辑器右上角 Google Docs 风格指示器
- A4 退出/保存 UI：工具栏三按钮（保存版本 / 丢弃 / 退出编辑） + 三选项弹窗
- A5 多 tab 冲突弹窗：左右对比 + 3 按钮（用本端覆盖 / 接受对端 / 稍后处理）
- A6 状态机过渡：默认 commit 不改 status；永久 toggle `[ ] 保存后重新提交审核`（默认 off + 启发式建议自动勾选 + commit 后重置）控制是否回 REVIEWING

落地：

- `architecture.md`：§6.0 派生性原则（新）+ §5.4 状态过渡 + §8.8.1 数据分层表（章节草稿行 + 图谱行修订） + §10.5 图谱完全只读 + §10.8 前后端状态同步协议（新章节，4 子节） + chapters 表 schema 加 4 字段（draft_content_temp / draft_revision / draft_session_id / draft_updated_at）
- `phase1-scope.md`：§4.2 状态行（+ React Query / + TipTap） + §5.10 加 4 个版本 API + 三层保护说明 + §5.13 章节审阅区"含编辑模式" + 知识图谱区"完全只读" + §5.15 章节编辑器 UI 新章节（A1-A6 决议）

**P0-3 内容合规审查 — 4 层防御 + ContentSafetyService**

- C1 分层防御（L1 用户输入端 / L2 LLM 调用层 / L3 用户 commit / L4 用户举报通道）
- C2 新建 `ContentSafetyService`（普通服务，非 Agent；YAML 黑名单 + Aho-Corasick < 5ms + 命中位置返回）
- C3 修正 graphbuilder / stylist spec 甩锅措辞："不做内容合规审核（那是 ContentSafetyService）；不做质量审核（那是 Reviewer）"
- C4 content_filter 拦截后 4 种产品流程（聊天 / Writer / Reviewer&GraphBuilder&Stylist / commit）
- C5 法律/政策清单（用户协议 / 隐私政策 / AI 生成标识 / 用户举报通道 / **算法备案 = P1 阻塞上线**）
- C6 核心黑名单粒度：几十个最高敏感词（未成年 X / 暴恐 / 政治敏感）
- - 敏感词高亮标注：TipTap `content-safety-warning` mark（红色波浪线 + tooltip + 命中位置自动 apply）

落地：

- `architecture.md §4.2` 服务层加 ContentSafetyService + `§8.9` 内容合规与平台责任新章节（3 子节）
- `graphbuilder-spec §47` 修正措辞 + `stylist-spec §182` 修正措辞
- `llm-gateway-spec §4.2` content_filter 行加引用 §8.9.2
- `phase1-scope §5.16` 新章节 + `§6.1` 加 Phase 2 留项 4 行（25-28）+ `§6.2` 删除"本地敏感词检查"（错误归类）

#### 三、改动累计

约 33 处编辑跨 8 份文档：

- `architecture.md`：10 处（§5.4 / §6.0 新 / §8.8 新 / §8.9 新 / §10.5 / §10.8 新 / §4.2 / 4 张表 schema 加 revision / chapters 表加 4 字段）
- `phase1-scope.md`：8 处（§4.2 / §5.10 / §5.13 / §5.14 新 / §5.15 新 / §5.16 新 / §6.1 / §6.2）
- `design-discussions.md`：12 处历史指针
- `progress.md`：3 处历史指针
- `graphbuilder-spec.md`：1 处措辞修正
- `stylist-spec.md`：2 处措辞修正
- `llm-gateway-spec.md`：1 处引用
- `context-orchestrator-spec.md`：1 处 P0-3 漏改修复

#### 四、Phase 2 演进决议（已写入文档，待 Linear 跟踪）

新增 Phase 2 演进项（散落在多个 spec 的 Phase 2 表）：

- 字段级 OT/CRDT（多 tab 同字段不冲突，Yjs / ShareDB）
- 多人实时协作（Presence + 协同光标，WebSocket 通道与 SSE 并存）
- 真正的自动版本保存（USER_REVIEW 状态变化 / 作者编辑 1-5 分钟节奏）
- 离线编辑同步（CRDT 天然支持）
- 图谱定位回源头工作台
- 付费云内容安全 API（阿里云 / 腾讯云天御）
- GDPR / 跨境数据合规
- 实时编辑期内容合规检查（节流高亮）
- AI 生成内容隐式水印（zero-width characters）

建议补 Linear issues `NARM-17 ~ NARM-25` 系列跟踪。

#### 五、遗留 P1 / P2 缺口（待下次会话处理）

**P1 缺口**（4 项，阻塞 Phase 1 上线）：

1. EventStore schema + 事件版本演进策略
2. Gitea 治理（仓库命名、分支策略、commit 规范、谁来 commit、何时 tag、冲突处理）
3. 计量与限额具体策略（token 计费粒度 / 降级模型计价 / 软上限触发动作 / 内测期定价占位）
4. Stylist 失败兜底（结构校验拒绝后是重试 / 降级原 DRAFT / 通知用户）

**P2 缺口**（3 项，可在实现期补）：

1. 导出格式归属（后端 API vs 前端实现）
2. 灵感离线编辑合并策略
3. i18n 系统级策略

#### 六、需要外部跟踪的事项

- **算法备案**（《生成式人工智能服务管理暂行办法》）—— 法务/运营任务，工程不参与，但 **Phase 1 上线前必须完成**（P1 阻塞）
- **用户协议 / 隐私政策起草** —— 法务/运营任务，Phase 1 上线前必须完成

### 2026-04-25 | P0-3：Phase 1 Scope 落地 + SaaS 优先 + 4+N 可插拔扩展 Agent 编制

**背景**：完成 P0-1 / P0-2 后用户决定推翻"先做单机版"原计划，**改为 SaaS 优先**——理由是 SaaS → 单机版迁移成本反而更低 + 需要获取用户数据。同时把 BYOK 从用户面向能力降级为内部 admin 工具。在 Phase 1 待定项决策过程中，用户决定**做 Stylist 但要做成可插拔的 Agent**，原因是不同模型对中文风格各有特色。这两个决策合并触发架构升级：从 5 Agent 固定编制升为 **4 核心 + N 可插拔扩展** 编制。

**核心决策清单（按用户回应顺序）**：

1. **SaaS 优先**：内测期免费收集用户数据 → 后续双轨定价测试；SaaS → 单机迁移成本可控
2. **BYOK 不暴露给用户**：仅运维内部使用（管理多渠道 key 池）；用户全部走平台官方 key 池
3. **多租户隔离方案 1**：行级隔离 `tenant_id` + PostgreSQL Row-Level Security + ORM Repository 双重防御
4. **用户系统**：邮箱登录 + 用户名+密码登录都支持；OAuth 留 Phase 2
5. **Git SaaS 化**：内部部署 Gitea（Apache 2.0）；isomorphic-git HTTP 读写
6. **商业化节奏**：先邀请内测免费 → 严格控量 → 后续双轨定价测试
7. **用量限额**：每用户每日 token 软上限（具体值 MVP 后测试敲定）
8. **埋点方案**：PostHog 自托管（数据完全在手 + 国内访问稳定 + 比自研 events 表节省 1-2 月）
9. **API 鉴权**：Session-based（cookie）+ CSRF；JWT 留 Phase 2
10. **流式多实例**：sticky session（nginx ip_hash）；消息总线留 Phase 2
11. **CI/CD**：GitHub Actions + 仅 staging 一套（内测期）+ 自动 migration
12. **测试**：vitest + 数据库统一走 testcontainers + Playwright + 核心 90% 覆盖
13. **模板系统**：硬编码 5 个默认题材模板（玄幻 / 仙侠 / 都市 / 历史穿越 / 现代言情甜宠），基于网文搜索调研选定
14. **Stylist 可插拔扩展架构**：完整框架（Extension Registry + 5 扩展点）；Stylist 是首个实例注册到 `post_draft`；用户可启用 / 禁用 / 选模型；项目级粒度
15. **移动端**：响应式最低限度 + 灵感记录（自由文本，离线缓存→联网同步）+ 章节阅读 + 审核报告 + 与 Director 交互做 review 决策；语音转文字留 Phase 2
16. **Writer 章节内工具调用**：Phase 1 不做，预留接口；Phase 2 做（NARM-15 跟踪）
17. **AI 调用 replay**：Phase 1 仅简化版（章节历史 + 审核报告 + git diff + EventStore 时间线）；完整 replay 留 Phase 2
18. **导入导出**：md / docx / txt 导入；md / docx 导出；epub / pdf 留 Phase 2
19. **图谱可视化**：vis.js 或 sigma.js 静态力导向图；编辑走表单
20. **成本浮窗**：右上角

**落地改动**：

#### 架构升级（architecture.md）

- §2.1 加 SaaS 形态描述与迁移成本评估
- §3 系统总览 PlantUML 升级：加 Auth Service / Tenant Service / Extension Registry / Analytics（PostHog 自托管）/ Quota Service；CoreAgents 与 ExtAgents 拆为两个 package；DataLayer 加 Gitea / PostHog；前端流加 SSE
- §3 增加多租户隔离原则（RLS + ORM 双重防御 + session 变量注入）
- §4.1 编制从"5 Agent 固定"升为"4 核心 + N 可插拔扩展"；明确 5 个扩展点（Phase 1 仅 post_draft）
- §4.1.1 协作矩阵 Stylist 列填充（"post_draft 扩展点"）；五条关键时序约束（新增第 5 条 Stylist 在 GraphBuilder 之前介入）
- §4.2 服务层加 Auth / Tenant / Extension Registry / Analytics / Quota 五个新服务
- §11.1 BYOK 改为"仅运维内部使用"
- §12.1.0 新增 5 张身份与多租户表（users / tenants / tenant_members / quota_records / extension_agent_configs）
- §12.1 全表 tenant_id + RLS policy 全局约束声明
- §13 专项文档映射加 stylist-spec.md + phase1-scope.md

#### LLM Gateway 改动（llm-gateway-spec.md）

- §3.1 LLMRequest TaskKind 加 `extension_${string}` 模板
- §5.2 层 5 用户介入路径去掉"切 BYOK"，改为"手动换模型 / 跳过 / 稍后重试 / 联系客服"
- §6.2 路由表加 `extension_stylist → Sonnet 4.6`
- §6.3 ModelRoutingConfig 删除 byok_keys / default_provider 字段
- §6.4 路由解析简化（用户层不指定 provider）
- §7 整章重写：从"双轨"改为"平台 key 池 + BYOK 内部使用"
- §10 Phase 1 边界更新（BYOK 不暴露 + 多实例流式 sticky session）
- §11 Phase 2 演进表加"高级用户 BYOK 入口"

#### 新建 stylist-spec.md（约 380 行）

- §2 可插拔扩展 Agent 框架（5 扩展点 + 注册机制 + 配置接口 + 能力声明 + 执行管线 + 失败兜底）
- §3 Stylist 首个扩展实例（角色定位 + 工作流位置 DRAFT→Stylist→GraphBuilder→Reviewer + 输入基线 + StylistConfig + 输出契约 + 与 Reviewer 协作 + 模型选择能力）
- §4 Phase 1 边界 / §5 Phase 2 演进 / §6 文档关系

#### 同步其他 spec

- `context-orchestrator-spec.md §3.1` TaskKind 加 `extension_${string}`
- `context-orchestrator-spec.md §4.2` 加 Stylist 行 + 可插拔扩展兜底行
- `reviewer-spec.md §3.2` sequence diagram 加 post_draft 扩展点查询 + Stylist polish + 结构对比校验步骤
- `reviewer-spec.md §12` 引用关系加 stylist-spec.md
- `writer-spec.md §3.2` 加 Writer 与扩展 Agent 关系说明（Writer 不感知扩展，编排由 Director 承担）

#### 新建 phase1-scope.md（约 600 行）

- §1 产品形态（SaaS 优先 + 内测目标 + 不做的事）
- §2 五个里程碑 M1-M5（按端到端流程切分）
- §3 Agent 编排 4+N
- §4 技术栈与基础设施
- §5 已确定的需求清单（13 大类 100+ 项打勾）
- §6 明确不做的事项（Phase 2 留项 24 个 + 完全不做 7 个）
- §7 关键决策回溯时间线
- §8 范围变更流程
- §9 进度追踪与 Phase 1 完成定义

#### Linear 跟踪

- NARM-15：[Phase 2] Writer 章节内工具调用（tool_use 流式协议）—— 跟 P0-2 决策对齐
- NARM-16：[Phase 2] 可插拔扩展 Agent 框架演进（启用更多扩展点 + 内置扩展实例）—— 跟 Stylist 决策对齐

**PlantUML 验证**：architecture 6 张（含升级的系统总览）+ stylist 1 张（可插拔扩展执行管线 activity diagram）+ reviewer 1 张（sequence 加 Stylist 步骤）+ writer 2 张 + graphbuilder 1 张 + llm-gateway 1 张 = 12 张全量通过。

**对外影响**：

- Phase 1 范围 lock（任何加 feature 必须先改 phase1-scope.md）
- 4+N Agent 编制成为长期架构原则（不仅 Stylist，未来所有"非核心"功能都走可插拔扩展）
- 多租户 + RLS 是数据层硬约束（任何新表都要带 tenant_id）

**Phase 1 编码顺序建议**（不在 scope 文档强制）：

- M1 起步：用户系统 + 多租户基础 + 单项目最小流程
- M2：完整审核 + 图谱
- M3：Stylist + 可插拔框架
- M4：导入 + 移动端
- M5：成本 + 运维

### 2026-04-25 | P0-2：LLM Gateway spec 撰写

**背景**：架构 §11 之前只有"多模型接入原则 + 模型路由层 + 轻重分层 + 成本可见性"四节系统级声明，但 Gateway 自身没有完整 spec——所有 Agent 都说"调用 LLM"，但 LLM 调用链路、重试、流式、兜底都没规约。本轮补齐。

**用户决策（5 项）**：

1. **流式输出**：必须支持流式（SSE 协议）——Writer 章节生成等直面用户的场景需要流式
2. **重试策略**：有次数上限、不盲目重试、按返回信息主动纠错；超限熔断告警；**必须有兜底恢复方法**，不能告警就完事
3. **模型路由**：方案 D（系统默认 + 用户按 task_kind 全局覆盖）；Phase 2 才接跨家族
4. **BYOK**：默认走平台官方 key 池（多渠道路由保稳定），同时暴露 BYOK 接口
5. **监控**：实时显示 token / 成本 / context 容量于前端右上或右下浮窗

**Phase 1 默认路由表（11 项 task_kind）**：

- **Opus 4.7（重，4 项）**：`writer_chapter_draft` / `reviewer_structural` / `import_analysis` / `director_verify`
- **Sonnet 4.6（中，4 项）**：`reviewer_textual` / `graphbuilder_extract`（节点段） / `director_translate` / 主归属推断
- **Haiku 4.5（轻，3 项）**：`graphbuilder_extract`（关系段） / Story Arc 摘要 / 节奏度量解释

**落地改动**：

- **新建 `docs/backend/services/llm-gateway-spec.md`**（约 470 行）：
  - §1 文档定位 / §2 服务定位（核心角色、非目标、与其他服务边界）
  - §3 调用接口（同步 + 流式 SSE 协议 + 心跳 + 断线重连）
  - §4 重试与主动纠错（9 类错误的针对性策略 + schema 校验失败的 prompt 增强重试）
  - §5 **五层兜底恢复链**（含 PlantUML activity diagram）：
    - 层 1 同模型同 provider 重试
    - 层 2 同模型切 provider（官方 → 中转 A → 中转 B）
    - 层 3 降级模型（Opus → Sonnet → Haiku，用户可关闭，writer 默认禁止降级）
    - 层 4 任务切片（长章节分段、Reviewer 9 维拆 9 次、GraphBuilder 按段拆）
    - 层 5 持久化失败 + 用户介入（切 BYOK / 换模型 / 跳过 / 离线模式）
  - §6 模型路由（默认表 + 用户覆盖 + 路由解析流程）
  - §7 Provider 池与 BYOK（健康度管理 + 优先级链 + 安全约束）
  - §8 Token 与成本监控（实时 + 聚合 + 预警阈值）
  - §9 异常事件契约（11 类 EventStore 事件 + 14 个错误码）
  - §10 Phase 1 边界 / §11 Phase 2 演进 / §12 文档关系

- **architecture.md §11 重写**（瘦身 + 修正）：
  - 11.1-11.4 改为系统级原则陈述，细节引用新 spec
  - **修正早期"暂不设计自动降级"决议**：Phase 1 启用模型自动降级，用户可全局关闭，writer_chapter_draft 默认在禁止降级清单
  - 11.3 默认路由表更新为新的 11 项 task_kind 分层（与 spec §6.2 对齐）
  - 11.4 成本可见性更新为"右上 / 右下浮窗实时展示"

- **architecture.md §13** 专项文档映射加 `llm-gateway-spec.md` 行

**PlantUML 验证**：architecture 6 张 + llm-gateway 1 张（五层兜底 activity diagram） = 7 张全量通过。

**Phase 2 演进路径（已在 spec §11 列出）**：

- 跨家族接入（GPT / Gemini）
- 高级流式断线续传（sequence-based）
- 离线降级（本地小模型 fallback）
- 智能成本优化（prompt cache 主动管理 / 动态路由 / batch 调用）
- 用户级跨项目预警

### 2026-04-25 | P0-1：GraphBuilder spec 撰写 + 规则化对齐落地

**背景**：5 Agent 中唯一缺独立 spec 的是 GraphBuilder，且原 §6.5.1 / §6.6 沿用 LLM 自评 `confidence` 字段——LLM 自评置信度有系统性过度自信偏差，不可靠。本轮决议同步处理这两个问题。

**用户决策（5 项）**：

1. **触发入口**：仅两路（章节路径 + 导入路径），**不开放手动全量重建**（避免新手用户把全篇炸掉）
2. **patch 原子性**：单章一个大 `pending_patch`，内部按实体类型分段（`by_type.characters / .plot_events / ...`）；事务简单，Phase 2 NARM-5 拆并行子抽取器时只需各自填充对应段
3. **置信度**：**不出 LLM 自评数值**；改用规则化结构化标签：`provenance` (`direct_text` / `inferred_from_context`) + `evidence_refs`（至少 1 条原文段落指针）+ `requires_review`（由规则决定）
4. **实体对齐**：GraphBuilder 做**规则化候选对齐**（4 档 `alignment_status`：`exact_match` / `candidate_match` / `ambiguous` / `new`），不做最终判定；判断权在 Reviewer 与用户。对齐算法纯代码层（名字精确/模糊匹配 + 别名集合 + 外观重叠 + 上下文重叠）
5. **Phase 2 平滑**：Phase 1 的 prompt 按实体类型分段 + patch schema 按 `by_type` 分段，为 NARM-5 / NARM-6 留口

**落地改动**：

- **新建 `docs/backend/agents/graphbuilder-spec.md`**（约 380 行）：
  - §1 文档定位 / §2 角色定位（核心、非目标、与其他 Agent 的边界）
  - §3 触发时机（仅两路入口 + sequence diagram + 工作流约束）
  - §4 输入上下文基线（继承通用基线 + 附加强基线）
  - §5 抽取职责（10 类节点 + 关系层 + prompt 内部分段 + 主归属推断）
  - §6 规则化候选对齐（4 档状态 + 算法 + 处置规则）
  - §7 pending patch schema（`PendingPatch` / `EntityDelta` / `RelationshipDelta` 完整 TypeScript 接口 + 生命周期）
  - §8 证据链约定 / §9 导入路径职责 / §10 异常路径 / §11 Phase 1 边界 / §12 Phase 2 演进 / §13 与其他文档关系

- **architecture.md 同步**：
  - §6.5.1 主归属判定流程：从"置信度 + 证据指针"改为"规则化标签（`provenance` / `alignment_status`）+ 证据指针"
  - §6.6 pending 增量机制：step 1-3 全部更新，明确"不出 LLM 自评置信度数值"+ 候选合并需用户显式确认
  - §8.6 EventStore：统一事件名 `graph_patch_created` / `graph_patch_merged` / `graph_patch_discarded`（原 §8.6 / §12 命名不一致已修正）
  - §12.1.2 `plot_events` 表：删 `primary_plotline_confidence` 字段；新增 `primary_plotline_provenance` + `primary_plotline_alignment_status`
  - §12.1.3 `graph_pending_patches` 表：重写为 `source` + `by_type` (jsonb) + `relationships` (jsonb) + `metadata` (jsonb)；删除原 `entities_add` / `relations_add` / `entities_modify` 旧字段
  - §12.4 ERD class diagram：`graph_pending_patches` 节点字段更新
  - §13 与专项文档映射：新增 `graphbuilder-spec.md` 行

- **reviewer-spec.md 同步**：
  - §4.2 structural 轮附加强基线：明确 pending 装配按 `by_type` 分段、优先呈现 `requires_review: true` 条目
  - §6.3.2 `consistency_structural` 审核：补完整的"pending 增量消费规则"（6 条），覆盖 `creates` / `updates` / `candidates` / `relationships` / `partial_segments` / `alignment_warning`
  - §12 与其他文档关系：新增 `graphbuilder-spec.md` 引用

**PlantUML 验证**：architecture 6 张 + graphbuilder 1 张 + reviewer 1 张 + writer 2 张 = 10 张全量通过。

**Phase 2 演进路径（已在 spec 内 §12 列出）**：

- NARM-5 按实体类型子抽取器并行化：10 个节点子抽取器并发 + 1 个关系子抽取器汇总（schema 不变）
- NARM-6 导入语义重建文件级子 agent 并发：每个文件分配子抽取器（Phase 1 已有 `source: 'import_analysis'` 与多 patch 支持）

### 2026-04-24 | P0-4：Reviewer 分层两轮 + consistency 拆子维度

**背景**：Phase 1 最大技术风险是 Reviewer 单次 LLM 调用产出 8 个维度的结构化报告能否稳定跑通——模型漏维度、JSON schema 不齐、维度之间判断互相串味是三类真实问题。本轮决议选方案 B：分 `textual` / `structural` 两轮 LLM 调用，9 维度按需要的 context 分到两轮。

**决议**：

- 方案：B（分层两轮）
- `consistency` 显式拆分为 `consistency_textual`（纯文本层）+ `consistency_structural`（需结构基线）两个独立枚举值
- 跨章节奏信号（`cross_chapter_signals`）归属 structural 轮
- 两轮对 Director **透明**——Director 仍只看到一份合并后的 `ReviewReport`，两轮是 Reviewer 内部实现

**9 维分配**：

- textual 轮（3 维）：`style` / `character_behavior` / `consistency_textual`——只装配本章原文 + 最近几章 + 角色声线
- structural 轮（6 维）：`structure` / `consistency_structural` / `pacing` / `foreshadowing` / `world_rules` / `plotline_progress`——装配大纲 + 细纲 + 图谱 + pending + 预计算 metrics

**落地改动**：

- `reviewer-spec.md §3.2` sequence diagram 重画：两轮 LLM 调用显式分 `== 第 1 轮 ==` / `== 第 2 轮 ==`，两轮共享 task_id
- `reviewer-spec.md §4.2` 附加强基线按轮分装说明
- `reviewer-spec.md §6` 全章重写：§6.1 分层两轮总览（含维度分配表 + 两轮执行关系 + Phase 2 演进路径）；§6.2 textual 轮 3 维；§6.3 structural 轮 6 维
- `reviewer-spec.md §9.1` `ReviewIssue.dimension` 枚举扩为 9 个值；新增 `round` 字段追溯产出轮次
- `architecture.md §7.1` 明确"统一角色、内部两轮"；§7.2 维度列表改为 9 维分层展开
- `architecture.md §4.1.1` 协作矩阵 Reviewer 行加"内部两轮对外一份报告"；派生约束从 3 条扩为 4 条（新增 "Reviewer 分层两轮" 约束）
- `context-orchestrator-spec.md §3.1` `AssembleRequest` 加 `task_id?` 参数；`TaskKind` 枚举值显式列出 `reviewer_textual` / `reviewer_structural`
- `context-orchestrator-spec.md §4.2` Reviewer 行拆两行（textual / structural 各自差异化权重与附加强基线）
- `context-orchestrator-spec.md §5.3.3` 新增"任务内多次装配"规范（共享 task_id / 独立预算 / 一次 closeTask）

**PlantUML 验证**：reviewer 1 张 + architecture 6 张全量通过。

**Phase 2 迁移路径**：`NARM-3 Reviewer 多维子审核器并行化` 从"2 路"继续拆到"9 路并行"——每个维度独立 LLM 调用 + 独立装配 + 并发返回。Phase 1 的两轮实现为 Phase 2 提供天然中间态。

**代价评估**：两轮合起来的 token 总量约为"原单次 8 维方案"的 120-130%；换来结构化输出的显著稳定性提升 + 失败隔离（textual 失败不影响 structural）+ Phase 2 演进平滑。

### 2026-04-24 | 上下文治理三层模型（Layer A / B / C）落地

**背景**：用户指出 `context-orchestrator-spec.md §5.2` 借用 Claude Code 的"四级压缩"命名却改了语义——那四档原本是治理 Agent 多轮 tool-calling 积累的 live context，被我们套用到了"装配期按预算选信号"这件完全不同的事上。参考 `claude-code-architecture-analysis-v3.md §8` 重新梳理后，识别出三个真实缺口：Agent 会话内多轮 tool-calling 的历史压缩、Agent 跨任务的无状态约定、以及 Writer 长章节内流式压缩。决议升级为架构级三层模型。

**落地改动**：

- `architecture.md` 新增 **§8.7 上下文治理三层模型**：
  - §8.7.1 三分离前提（transcript / UI history / live context）——同构映射到 EventStore / 前端页面 / `AssembledContext`
  - §8.7.2 三层治理模型表（Layer A 装配齿轮 / Layer B 运行齿轮 / Layer C 任务边界）
  - §8.7.3 层间协作原则（职责不越界 / Layer A 独立性由 Layer C 倒推保证 / Layer B 与证据链同构 / 熔断器是认输机制）
  - §8.7.4 与 EventStore 的同构映射（compact boundary ≈ 任务边界；无状态 Agent + 事件溯源的天然组合）
  - §8.7.5 分工与专项引用

- `context-orchestrator-spec.md` **重构 §5**：章标题改为"上下文治理齿轮（Layer A / B / C）"
  - §5.1 Layer A：装配齿轮（预算模型 + 四档装配档位 + 永不降级项）——原 §5.1/§5.2/§5.3 并入
  - §5.2 Layer B：运行齿轮（触发对象 + 四档运行机制 B-1 工具结果预算 / B-2 tool_result 折旧 / B-3 按类型折叠 / B-4 重型压缩 + 熔断器）——新增
  - §5.3 Layer C：任务边界与无状态原则（边界定义 + 跨任务持久化约定 + 无状态原则）——新增
  - §3.1 接口补 `closeTask(taskId, outcome)`；`resolveEvidence` / `computeMetrics` 增加 `taskId` 参数
  - §9 Phase 1 边界补 B-4 不触发 + Layer C 看门狗约定
  - §10 引用关系更新为按 §8.7 / §5.2 / §5.3 精细对应

- `director-spec.md §9.4` 新增两个子节：
  - §9.4.1 独立核验中的 Layer B 运行齿轮与熔断器（证据落盘 / 决策后折旧 / 按类型折叠 / 三条熔断条件）
  - §9.4.2 核验任务的无状态边界（每次独立核验作为独立 Layer C 任务，assemble / closeTask 配对）

- `reviewer-spec.md §9` 新增 **§9.4 任务的无状态性（Layer C）**：
  - 任务起止清晰 / 跨任务零残留 / 事实只走持久化渠道 / 与 Layer B 多轮工具调用的关系
  - 阐明"错误事实多跳放大"是长篇写作中的风险，无状态 + 事件溯源共同切断放大链路
  - 原 §9.4 报告要求顺延为 §9.5

**验证**：

- PlantUML 全量验证通过：架构 6 张 / reviewer 1 张 / writer 2 张；director 与 context-orchestrator 无 PlantUML 块
- 跨文档引用检查：`§5` 引用都是整章级（writer §4 / reviewer §4.1）不受细分重构影响；`§9.4` 引用只在 director-spec 自身与 progress.md，reviewer-spec 的 §9.4/§9.5 重编号不破坏外部引用

**核心决议脉络（供未来回溯）**：

- 三层模型不是四档压缩的装饰版——它是对"Agent 工作集治理"这件事的完整分层
- Layer A 不等于四档压缩：A 是装配期选信号，Claude Code 四档是运行期清理噪声；两者同样有四级粒度但对象不同
- 熔断器独立于四档档位：档位是降级，熔断是认输；长篇写作的自主循环没有认输机制会失控
- 无状态 + 事件溯源是**倒推关系**：Layer C 无状态让 Layer A 重装的独立性成立；EventStore 保留所有过程让无状态不丢失历史

### 2026-04-23 | B/C 类设计决策逐条讨论与落地（6 批次改造）

基于 plan 文件 `~/.claude/plans/b-c-shimmying-bird.md` 的 11 项已决议（B1-B7 + C1-C3 + 基础设施栈变更），完成六个批次的设计文档改造：

**批次 1：基础设施栈切换**

- 后端存储栈：`MongoDB + Redis` → `PostgreSQL + JSONB + Apache AGE + Valkey`（避开 SSPL / GPL / RSALv2 许可传染风险）
- 更新 `CLAUDE.md` 技术栈声明与选型原因
- 更新 `MEMORY.md`（项目 memory）
- 更新 `architecture.md §3` 系统总览 PlantUML 组件图（PostgreSQL / AGE / Valkey / Git 仓库替换旧栈）
- 更新 `architecture.md §4.2` 核心服务层描述（Knowledge Graph Service 基于 SQL + Cypher；Versioning Service 拆分 git + EventStore）

**批次 2：架构级原则落地（证据链 + 事件溯源 + 独立核验 + pending 增量）**

- `architecture.md §4.1.1` 协作矩阵补入：Reviewer 审核前 GraphBuilder 不写正式图谱；Director 独立核验权；节奏职责归并
- 新增 `architecture.md §6.8`：图谱 pending 增量机制（`graph_pending_patches` 表 + merge/reject 流转）
- 新增 `architecture.md §6.5.1`：plot_event 主归属判定流程（GraphBuilder 推断 + 用户图谱页复核）
- 新增 `architecture.md §7.0`：证据链驱动的审核转译（架构级原则）——证据指针化 / 报告落盘懒加载 / Director 三种独立核验底牌
- 新增 `architecture.md §8.6`：事件溯源（EventStore）——不可变事件 + 按需快照 + 因果链 `cause_event_id`

**批次 3：B1 auto_advance 拆分 + B2 章节状态机 6 态 + Director spec**

- `architecture.md §5.4` 章节状态机从 8 态压到 6 态：`BACKLOG → DRAFTING → REVIEWING → USER_REVIEW → {APPROVED, REVISING, BLOCKED}` + `draft_substate: streaming|paused|done`；PlantUML 重画
- `architecture.md §9.4` 改名为"auto_advance 开关与最小可写门槛"；activity diagram 同步
- `director-spec.md §4` 重写：`guidance_level`（话术档位）与 `auto_advance`（流程开关）正交拆分
- `director-spec.md §5.3` 改写导入路径：素材完整 → 建议打开 auto_advance → 用户确认
- `director-spec.md §8` 节奏职责重写为"聚合转译 + 规则化独立度量"，不再独立做文本层判断
- `director-spec.md §9.4` 新增"独立核验职责"——按指针读原件 / 规则化度量对照 / 反质询 Reviewer

**批次 4：Reviewer / Writer spec 对齐**

- `reviewer-spec.md §3.2` sequence diagram 重画：补 GraphBuilder pending 流程 + APPROVED/REVISING 分支
- `reviewer-spec.md §6.3` 节奏审核：统一产出章内 + 跨章节奏信号，必带规则化指标
- `reviewer-spec.md §9` 报告 schema 升级：`evidence_refs` 结构化指针 + `metrics` 规则化指标 + `baseline_ref` 基线引用；TypeScript interface 定义
- `writer-spec.md §3.1` sequence 更新：体现 draft_substate 子状态与 GraphBuilder pending 调用
- `writer-spec.md §6.1` state diagram 对齐章节状态机的 DRAFTING 内部子状态

**批次 5：新建 Context Orchestrator spec**

- 新建 `docs/backend/services/context-orchestrator-spec.md`（约 300 行），Phase 1 完整规范：
  - 调用接口（assemble / resolveEvidence / computeMetrics / Arc 摘要）
  - Agent 差异化裁剪规则（权重表）
  - Token 预算模型与 4 档降级齿轮（借鉴 Claude Code 设计）
  - 证据指针解析（按 kind 分发到不同数据源 + 懒加载原则）
  - 规则化度量引擎（Phase 1 至少 6 类指标）
  - Story Arc 摘要触发规则（Arc 结束正式 + 中途增量）
- `architecture.md §8.1` 瘦身并引用新 spec
- `writer-spec §4.1` / `reviewer-spec §4.1` 的"继承通用基线"改为引用 context-orchestrator-spec

**批次 6：数据模型重写 + 验证 + 记录**

- `architecture.md §12` 全部重写为 PG schema：
  - §12.1 PostgreSQL 表结构（projects / outlines / volumes / rules / chapters / 10 类图谱事实表 / review_reports / graph_pending_patches / event_store / snapshots / story_arcs / conversations）
  - §12.2 Apache AGE 图 schema（节点标签 + 边类型定义）
  - §12.3 Git 仓库布局（`chapters/v<volume>/ch<number:03d>.md`）
  - §12.4 实体关系 ERD（PlantUML class diagram）
  - §12.5 建模原则（实体独立可寻址 / JSONB 承载半结构化 / 关系查询走 service 层 / 正文 git + 结构化 EventStore / 事件不可变 + 按需快照）
- PlantUML 全量验证通过：架构 6 张 / reviewer 1 张 / writer 2 张；director 与 context-orchestrator 无 PlantUML 块
- 旧栈引用扫描：5 份 spec 内 `MongoDB / Redis / Neo4j` 零残留；progress.md 历史条目保留不改

### 2026-04-22 | 设计文档 A/D 类改造：图文并茂 + 去重 + 自然语言化

完成内容：

- `architecture.md`
  - §3 系统总览：ASCII 框图 → PlantUML component diagram，引言改为自然语言阐述分层动机
  - §4.1 新增"Agent 协作矩阵"作为 Agent 边界的单一真相源，供三份 spec 回引
  - §5.1 项目级状态机：ASCII 文本 → PlantUML state diagram，显式标注导入路径可进入多个阶段
  - §5.4 章节级状态机：ASCII 箭头图 → PlantUML state diagram，补充 `NEEDS_OUTLINE_CHANGE` 阻塞语义
  - §6.1 新增知识图谱核心对象 PlantUML class diagram，显式表达"主归属 + 附属关联"、伏笔 setup/payoff 等关键语义
  - §8.5 新增"通用上下文基线（单一真相源）"，8 项基线集中定义，Writer/Reviewer spec 只写差异
  - §9 新增导入流程 PlantUML activity diagram，并将引言改为自然语言
- `director-spec.md`
  - §2.3 简化为"引用矩阵 + Director 特有红线"
  - §3.1 阶段感知用表格呈现主动性曲线（timing diagram 存在版本兼容问题，改用表格更稳）
  - §3.3 转译原则改为自然语言段落
- `reviewer-spec.md`
  - §2.3 简化为"引用矩阵 + Reviewer 唯一定位 + 两条红线"
  - §3.2 章节审核流程：ASCII → PlantUML sequence diagram（含 Context Orchestrator / KG 调用）
  - §4 上下文基线：改为"继承通用基线 + Reviewer 差异（附加强基线：已确认大纲/细纲/图谱快照）"，去除与 writer-spec 的逐字重复
- `writer-spec.md`
  - §2.3 简化为"引用矩阵 + Writer 唯一定位 + 两条红线"
  - §3.1 工作流 ASCII → PlantUML sequence diagram（含流式暂停-协商-恢复分支）
  - §4 上下文基线：改为"继承通用基线 + 取材权重差异 + 预算紧张时的优先级"
  - §6.1 新增流式写作运行态 PlantUML state diagram（IDLE/STREAMING/PAUSED/NEGOTIATING/BLOCKED/DONE）
- 所有 PlantUML 图（架构 5 张 + reviewer 1 张 + writer 2 张，共 8 张）均通过 `plantuml -failfast2` 本地编译验证

遗留：

- B 类设计讨论点（guidance_level 拆分、章节状态机瘦身、Reviewer/GraphBuilder 时序、节奏职责归并、Stylist 降级、Context Orchestrator 独立 spec、plotline 主归属判定）待与用户逐条讨论后再改
- C 类数据模型隐患（projects 内嵌膨胀、knowledge_graph 整文档写入、版本管理策略）待讨论 B 类后在 §12 补"建模修订标记"
- 四份文档仍为 draft 状态

### 2026-04-01 | 核心设计文档重整与 Agent spec 拆分

完成内容：

- 重写 `docs/architecture.md`，将 A-L 十二轮已确认的系统级结论正式回写进总架构文档
- 明确 `architecture.md` 的职责边界：只保留系统级骨架、模块分层、状态机、知识图谱、上下文管理、导入导出总流程、前端信息架构总骨架、模型接入与成本策略
- 回写 `docs/backend/agents/director-spec.md`，补齐 Director 的阶段感知原则、`guidance_level` 机制、导入分析职责、模板策略、节奏提醒、Reviewer 报告消费方式、流式写作介入原则与结构化工作台协同关系
- 新增 `docs/backend/agents/reviewer-spec.md`，将 Reviewer 从 `architecture.md` 中拆出，独立承载审核框架、正式审核基线、输入上下文基线、审核报告结构、问题分级与阻塞规则
- 新增 `docs/backend/agents/writer-spec.md`，定义 Writer 的角色边界、输入上下文基线、章节生成职责、流式写作机制、暂停恢复、改写重写策略与协作关系
- 完成四份核心设计文档之间的引用一致性修补：`architecture.md` 与 `director-spec.md` 已正式引用 `writer-spec.md`
- 审查 `docs/architecture.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/writer-spec.md` 四份文档的一致性，确认当前分层方式“刚刚好”，已可作为技术规范文档编写的上游真相源

遗留：

- `docs/archive/design-discussions.md` 的结论仍需逐项核对，确认是否已经全部落入设计文档
- `docs/architecture.md`、`docs/backend/agents/director-spec.md`、`docs/backend/agents/reviewer-spec.md`、`docs/backend/agents/writer-spec.md` 当前仍为 draft 状态，待用户进一步审阅确认
- 下一步应开始编写技术规范文档，优先候选为“章节生产与 Agent 编排技术规范”

### 2026-03-28 | 用户画像与数据迁入迁出设计

完成内容：

- 更新 `docs/backend/agents/director-spec.md`：新增 Section 3 "项目 Onboarding — 用户画像与自适应引导"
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
- autonomous 模式下“素材完整”的判定标准需在技术规范中定义

**后续更新**：

- (2026-04-25｜P0-3 决策 18) 导入格式从 "P0 Markdown+纯文本 / P1 DOCX / P2 其他工具格式" 修订为 "md / docx / txt 全部 P0 导入；md / docx P0 导出；epub / pdf 留 Phase 2"，详见 `phase1-scope.md`。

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

**后续更新**：

- (2026-04-25｜P0-3 决策 13) 模板建议从 "8 个核心模板（Three Act / Hero's Journey / Save the Cat / Story Circle / Romancing the Beat / 12 Step Mystery / Story Genius / Fichtean Curve）" 修订为 "5 个默认题材模板（玄幻 / 仙侠 / 都市 / 历史穿越 / 现代言情甜宠），基于网文搜索调研选定"，详见 `phase1-scope.md`。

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

- 编写 `docs/backend/agents/director-spec.md`，定义 Director Agent 在各创作阶段的行为约束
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
- 架构文档状态为“讨论中”，待用户最终确认后改为“已确认”

**后续更新**（架构 v0.1 → v0.2-draft → 当前）：

- (2026-03-15) 后端技术栈从 FastAPI 切换为 TypeScript Hono；前端 Next.js 不变
- (2026-04-23｜B/C 决议批次 1) 数据层从 MongoDB + Redis 切换为 PostgreSQL + JSONB + Apache AGE + Valkey（避开 SSPL / GPL 许可传染）；章节正文走 Gitea + isomorphic-git，结构化数据走 PG EventStore
- (2026-04-23｜B/C 决议批次 3) 章节状态机从 11 状态压到 6 态：`BACKLOG → DRAFTING → REVIEWING → USER_REVIEW → {APPROVED, REVISING, BLOCKED}`，DRAFTING 内部用 `draft_substate` 表达 streaming/paused/done
- (2026-04-24｜上下文治理三层模型) Story Arc 驱动滑动窗口升级为 Layer A/B/C 三层治理（装配齿轮 + 运行齿轮 + 任务边界），详见 `architecture.md §8.7`
- (2026-04-25｜P0-3) Agent 编制从 "5 个固定 Agent" 升级为 "4 核心 Agent + N 可插拔扩展 Agent"——Director / Writer / Reviewer / GraphBuilder 是核心，Stylist 是首个可插拔扩展实例（注册到 `post_draft` 扩展点）
- 当前真相源：`architecture.md` + `phase1-scope.md` + 各 Agent spec

### 2026-05-11 | 业务优先实施路线落地：schema / tenant / metering 先行

完成内容：

- 根据用户确认，将 M1 路线从“先搭完整 SaaS 服务框架”调整为“先写不可逆业务地基”。
- 更新 `phase1-scope.md` / `implementation-plan.md` / `architecture.md` / `data-model.md` / `quota-billing.md` / `llm-gateway-spec.md` / `m1-api-contract.md` / `i18n-and-error-codes.md`：
  - 认证改为 NextAuth / Auth.js，项目不自研密码、邮箱验证、session 生命周期。
  - M1 计量改为 `llm_usage_events` 不可变流水 + `quota_monthly_buckets` 月度聚合缓存。
  - i18n、RBAC、管理后台、完整监控告警、完整自动化测试体系后移。
- 新增 `packages/core/migrations/0001_business_foundation.sql`：
  - NextAuth / Auth.js 表、租户表、作品表、章节表、版本表、LLM 用量流水、月度配额桶。
  - 业务表启用 RLS；`llm_usage_events` 增加禁止 UPDATE / DELETE 的 append-only trigger。
- 新增 `packages/core/src` 业务内核：
  - `TenantContext = { tenantId, userId }`。
  - 作品 / 章节 CRUD 强制 tenant 过滤。
  - `meteredLlmCall` 作为 LLM 唯一入口；usage ledger 写失败时调用失败。
  - mock provider 与真实 provider 后续共用同一计量路径。
- 新增 `tests/core/business-foundation.test.ts`，覆盖跨租户隔离、usage 记录、月度 reset、partial 失败计量、计量写失败阻塞。

验证：

- `npm.cmd test` 通过（5 tests）。
- `npm.cmd run typecheck` 通过（当前用 Node 24 TypeScript strip 模式跑核心测试；完整 `tsc` 待安装 TS 工具链后接入）。
- `npm.cmd run lint` 通过（当前为 Node 语法检查）。
- 作用域内 `git diff --check` 通过，仅有 Windows CRLF 提示。

遗留：

- 旧 `implementation-plan.md §4` 仍保留历史 M1 任务清单，但 §0.5 已明确覆盖；后续可整段重排旧任务。
- 尚未安装 TypeScript / ESLint / Drizzle / NextAuth 依赖，完整 `tsc`、数据库 migration 执行和 NextAuth adapter 接入待下一步。

### 2026-05-19 | Agent Tools 分层设计草案

完成内容：

- 根据用户决议新增 `docs/backend/services/agent-tools-spec.md`，将 Tools 明确拆成三层：
  - L1 公共 Agent 工具箱：所有 Agent 在授权任务内可调用的通用能力。
  - L2 Agent 独有工具箱：Director / Writer / Reviewer / GraphBuilder / Stylist 各自的业务特权工具。
  - L3 Context Orchestrator 私有工具箱：raw Git / EventStore replay / AGE 查询 / token 估算 / 上下文压缩等底层能力，不进入 Agent tool list。
- 明确“上下文装配不等于工具发放”：`AssembledContext` 只代表本次推理工作集，工具可见性由 Agent Runtime / Tool Registry 按 `agent_type + task_kind + project_config` 授权。
- 更新 `docs/README.md` 文档导航，补充 Agent Tools spec 入口。
- 更新 `docs/architecture.md` 与 `context-orchestrator-spec.md`，把 Agent Tool Registry / Toolbox 纳入核心服务层，并说明 Context Orchestrator 不再被理解为所有工具的唯一发放者。

遗留：

- 本轮仅完成设计草案，状态为待用户确认；确认后再进入代码实现。
- 后续实现需补 `ToolRegistry` / `AgentToolbox` 类型、tool call 审计事件、L3 私有工具不进入 LLM tool list 的测试。

### 2026-05-19 | Prompt Cache 友好装配设计补充

完成内容：

- 根据用户关于“所有上下文由 Context Orchestrator 装配是否会降低 KV / prompt cache 命中率、导致成本膨胀”的问题，补充 prompt-cache-friendly assembly 设计约束。
- 更新 `docs/backend/services/context-orchestrator-spec.md`：
  - 新增 §4.4 Prompt Cache 友好装配。
  - 明确装配顺序为稳定系统前缀 → 稳定项目基线 → 半稳定章节上下文 → 动态任务输入。
  - 规定结构化内容必须确定性排序和序列化，`trace_id` / `task_id` / timestamp 等运行时字段不得进入 LLM 可见 prompt。
  - 要求 Arc summary / 项目基线摘要等可复用块记录 `source_hash` 与 `rendered_hash`，源内容未变化时不得重新生成不同措辞摘要。
  - 在 `AssembledContext.metadata` 增加 `assembly_fingerprint` / `stable_prefix_hash` / `dynamic_suffix_hash`。
- 更新 `docs/backend/services/llm-gateway-spec.md`：
  - 在 `llm_usage_events` 增加 `prompt_cache_diagnostics` 诊断字段。
  - 明确 Gateway 记录 provider 实际 `cache_hit_tokens`，并按 provider / model / task_kind 聚合 cache 命中率。
  - Phase 1 不做 provider-specific `cache_control`，但必须消费 DeepSeek `prompt_cache_hit_tokens` 折扣并记录诊断。
- 更新 `docs/architecture.md` §8.5 摘要，明确统一上下文装配不能牺牲 prompt cache 命中率。

遗留：

- 后续实现需补确定性序列化测试、稳定 hash 回归测试，以及 cache 命中率异常的监控查询。

### 2026-05-19 18:23:39 +08:00 | 编程前质量门禁复查

完成内容：

- 对照 `docs/README.md`、`codex-rules/rules/codex-workflow.md`、`typescript-coding-rules.md`、`typescript-testing-rules.md`、`git-workflow.md` 与 `implementation-plan.md`，复查正式编码前的工程规范、代码质量规范和自动门禁。
- 确认根目录已有 `pnpm-workspace.yaml`、严格 `tsconfig.json`、类型感知 ESLint、Vitest、`pnpm typecheck` / `pnpm lint` / `pnpm test` / `pnpm test:integration` / `pnpm verify`、GitHub Actions CI 与 nightly stability workflow。
- 运行 `pnpm typecheck`、`pnpm lint`、`pnpm test`，三者通过；运行 `pnpm test:integration` 通过，但当前没有真实集成测试用例。
- 发现并记录当前 Linux Codex 沙箱 `bwrap loopback` 初始化失败问题，已追加到 `codex-rules/known-issues.md`。

遗留：

- M1.A.01 中的 Prettier、Husky、lint-staged 尚未落地；commit 本地门禁仍缺。
- M1.D.01 中的 PR / issue 模板、commitlint、分支保护仍未落地；分支保护还需要在 GitHub 仓库设置中配置。
- CI 已跑 typecheck / lint / unit / integration 空入口 / runtime smoke / migration，但尚未跑 Web/API build、真实集成测试、Playwright e2e、覆盖率阈值和自定义规则门禁。

### 2026-05-19 18:37:13 +08:00 | 编程规范与门禁缺口补齐

完成内容：

- 补齐本地提交门禁：新增 Prettier、Husky、lint-staged、commitlint；`pre-commit` 执行 staged 文件格式化与 lint，`commit-msg` 校验提交格式。
- 补齐协作模板：新增 PR 模板、bug / feature issue 模板，以及 GitHub branch protection 设置清单。
- 补齐 CI 构建门禁：根 `pnpm build` 串联 API 与 Web build，CI 在基础验证和集成测试后执行构建。
- 补齐真实集成测试入口：`pnpm test:integration` 不再允许空跑，新增 `tests/integration/api-healthz.test.ts` 验证 Hono `/healthz` 契约。
- 接入格式门禁：`pnpm verify` 现在包含 `pnpm format:check`，并对现有代码 / 配置文件做了一次 Prettier 归一化。

验证：

- `pnpm verify` 通过：format check / typecheck / lint / 7 个测试全绿。
- `pnpm test:integration` 通过：1 个真实集成测试。
- `pnpm build` 通过：API type build + Next production build 均通过。

遗留：

- GitHub 分支保护仍需在远端仓库 Settings 中按 `.github/BRANCH_PROTECTION.md` 手动启用。
- Playwright e2e、覆盖率阈值、i18n key 对齐、自定义 raw SQL / CJK 字符串 lint 规则仍待后续业务骨架稳定后补。

### 2026-05-20 00:05:57 +08:00 | M1 编码前文档收口

完成内容：

- 根据用户确认，将 `docs/backend/services/agent-tools-spec.md` 从“待用户确认”改为“已确认（用户决议落地）”，后续可作为 ToolRegistry / AgentToolbox 编码依据。
- 重写 `docs/implementation-plan.md §4 M1 详细任务清单`，移除旧的自研 Auth / 完整 i18n 前置路线，改为 schema + tenant + metering + Project / Chapter 业务地基优先。
- 在 `implementation-plan.md §4.0` 明确下一批 Codex 编码入口：
  - M1.A.05 Drizzle typed schema + PG Repository。
  - M1.A.06 Hono 错误码 / trace / 日志契约。
  - M1.A.07 NextAuth/Auth.js 接入边界 + 默认 tenant bootstrap。
  - M1.A.10 EventStore 最小 append / list。
  - M1.A.08 Project / Chapter HTTP API。
- 同步 M1 已完成项状态：工程化门禁、dev services / migration SQL、内存业务内核、`meteredLlmCall` 计量内核、Web smoke shell、协作模板、CI build 与 integration 入口。
- 更新 M1 Definition of Done 与附录 A 任务依赖图，避免 Codex 后续被旧关键路径误导。

遗留：

- GitHub 远端 branch protection 仍需在仓库 Settings 中手动启用。
- Dev services 与 migration 仍需在可运行 Docker 的本机环境做一次实机验收。
- 下一步编码从 M1.A.05 / M1.A.06 开始；M1.A.09 草稿保存 + 章节状态机紧跟本批任务之后做。涉及接口、schema、状态机或错误码变化时继续先改对应真相源文档。

### 2026-05-26 00:58:05 +08:00 | Phase 1 设计与 spec 完整度盘点

完成内容：

- 按 `docs/README.md` 文档导航复查 Phase 1 真相源：总体架构、范围、实施计划、M1 API 契约、数据模型、EventStore、Agent spec、核心服务 spec、前端与横切 spec 均已存在。
- 确认 `architecture.md`、`phase1-scope.md`、5 个 Agent spec、Context Orchestrator、LLM Gateway、Agent Tools 等核心设计状态均为“已确认（用户决议落地）”或真相源文档。
- 对照代码骨架确认当前实现仍停在 M1 业务地基之后：`packages/core/src/db/schema.ts` 仍为 Drizzle typed schema 占位，`apps/api/src/app.ts` 目前只有 `/healthz`，下一步仍应从 M1.A.05 / M1.A.06 开始。
- 形成结论：当前已完成“产品架构 + 技术规范 + 核心 Agent / 服务 spec”收口，项目处于 M1 编码入口阶段，而不是继续做大方向设计阶段。

遗留：

- M1 API 契约已有通用响应、错误、日志、SSE、DTO 落点与 endpoint 清单，但还不是逐接口 OpenAPI 级手册；实现 Project / Chapter / Draft / Director 等接口前，需要补齐对应 request / response / error 示例。
- 前端目前有编辑器与 PWA 专项 spec，但缺少按路由 / 页面 / 组件拆分的 UI API 与状态契约手册；进入 M1.C.\* 前建议补一份前端模块实现 spec。
- 层级和解耦原则清楚，但落地质量还要靠 M1.A.05-A.10 用 Repository、Service facade、ToolRegistry 与统一错误码把边界实际封住。

### 2026-05-26 12:56:00 +08:00 | M1 API 逐接口 spec 补齐

完成内容：

- 扩展 `docs/backend/api/m1-api-contract.md`，将原 M1 endpoint 清单补成逐接口契约。
- 覆盖 Auth、Projects、Director / Inspiration、阶段推进、Outline、Rules、Chapters、Draft、Writer generate、Reviewer textual、Publish、Versions、Diff、Revert。
- 为每类接口补充 request / response / errors / side effects，明确哪些操作写 EventStore、哪些操作走 Gitea、哪些操作必须通过 `meteredLlmCall`。
- 补齐 M1 共享 DTO 草案与错误码矩阵，作为后续 `packages/shared/src/api/*` zod schema 的实现依据。
- 对齐当前 W+ 并发范围：project 更新暂不使用 `revision`，revision 冲突仅覆盖章节、大纲、规则、草稿等已建模对象。

验证：

- `git diff --check` 通过。

遗留：

- 本轮只补真相源 API spec，未实现 shared DTO / Hono handler。
- 后续 M1.A.05 / M1.A.06 / M1.A.08 实现时，需要按本文档逐条落 zod schema、错误码和集成测试。

### 2026-05-26 18:15:36 +08:00 | 编码前设计文档过度 / 欠工程扫描

完成内容：

- 扫描 Phase 1 范围、总体架构、实施计划、M1 API 契约、数据模型、EventStore、PWA 离线等设计文档，按“过度工程 / 欠工程 / 可保留设计地基”三类做编码前审查。
- 确认当前阶段可以进入 M1 编码，但需要在 M1.A.05 / M1.A.10 前先收口数据模型、migration、API 契约与 EventStore 事件目录的一致性。
- 标出可暂缓实现的复杂项：5 扩展点完整动态注册、完整 PWA 后台同步、EventStore replay / snapshot / diff 全量能力、三家 LLM 完整五层兜底、PostHog + Prometheus + Grafana 全套观测。

遗留：

- `projects` 表字段、项目创建副作用与 Gitea repo 路径需要在 `data-model.md`、migration 与 M1 API 契约之间对齐。
- M1 API DTO 还需落成共享 zod schema，并补字段长度、cursor 编码、409 current payload、SSE payload 的实现级契约。
- EventStore 事件 kind 目录需要补齐 API 契约中已经使用的 `project.created` / `project.metadata_updated` / `project.stage_advanced` / `chapter.created` 等事件，或反向调整 API 契约。

### 2026-05-26 21:04:35 +08:00 | 欠工程 1：项目建仓与 projects 字段收口

完成内容：

- 根据用户确认，明确 M1 创建项目必须同步创建 Gitea 仓库；失败时整次项目创建失败，不留下无仓库项目。
- 同步 `docs/backend/data/data-model.md`：`projects` 增加 `template_id`，并将 `git_repo_path` 纳入全局唯一约束说明。
- 同步 `packages/core/migrations/0001_business_foundation.sql`：`projects` 增加 `template_id`、`model_preferences`、`style_config`、`git_repo_path`，并补 `projects_git_repo_path_idx` 与 status 列表索引。
- 同步 `docs/backend/api/m1-api-contract.md`：`ProjectResource` 返回 `template_id`、`model_preferences`、`style_config`，并明确 `git_repo_path` 仅服务端内部保存，API 只暴露 `git_repo_ready`。
- 同步 `docs/implementation-plan.md`：将 Gitea `createRepo` 子能力前置到 Project API 之前，消除原 M1.A.08 与 M1.A.11 的依赖倒置。

验证：

- `git diff --check` 通过。

### 2026-05-26 21:27:58 +08:00 | 欠工程 2：EventStore 事件 kind 目录补齐

完成内容：

- 补齐 `docs/backend/data/eventstore-spec.md` 事件目录，将 API 已使用但未登记的 `project.created`、`project.metadata_updated`、`project.stage_advanced`、`chapter.created` 纳入真相源。
- 增加 `chapter.generated` 表达 Writer 生成完成并提交初稿到 Gitea，避免把 `gitea.commit_created` 这种基础设施日志当成业务 EventStore 事件。
- 增加 `agent.task_failed`，与 M1 API 中失败路径的 `agent.task_failed` 对齐。
- 增加 `conversation.message_added`，替代原 API 草案里的 `inspiration.message_added`，使 Director 对话消息归属到 `conversations` 数据模型。
- 同步 `docs/backend/api/m1-api-contract.md` 与 `docs/backend/data/data-model.md` 中的事件名摘要，保持 API、EventStore、数据模型三处一致。

验证：

- `git diff --check` 通过。

### 2026-05-26 23:41:32 +08:00 | 欠工程 3a：M1 cursor 编码契约定稿

完成内容：

- 根据用户委托，确定 M1 cursor 为后端生成的不透明分页 handle：前端只保存并原样传回，不解析、不拼接、不修改。
- 在 `docs/backend/api/m1-api-contract.md` 固定 cursor 编码为 `base64url(JSON.stringify(payload))`，M1 暂不签名，payload 带 `v: 1` 与排序字段。
- 固定 M1 列表排序：项目列表 `updated_at desc, id desc`；Director 消息 `created_at desc, id desc`；章节列表 `chapter_number asc, id asc`；版本列表 `created_at desc, sha desc`。
- 增加 `request.invalid_cursor` 错误码；cursor 解析失败、版本不支持、缺字段或排序模式不匹配时返回 400，不静默回第一页。

验证：

- `git diff --check` 通过。

### 2026-05-27 00:23:47 +08:00 | 欠工程 3：M1 API 实现级 schema 契约补齐

完成内容：

- 在 `docs/backend/api/m1-api-contract.md` 增加入站字段边界，覆盖通用标量、文本字段、JSONB / 配置字段的长度、数值范围与大小限制，作为后续 zod schema 实现基线。
- 固定 409 `current` payload：`outline.revision_conflict`、`rule.revision_conflict`、`chapter.revision_conflict`、`chapter.draft_revision_conflict`、`chapter.git_ref_conflict` 均明确返回的 current schema。
- 补齐 SSE payload 字段级 union：`content`、`thinking`、`progress`、`usage`、`error`、`done`，并明确 sequence、occurred_at、chunk 大小、终止 chunk 与敏感信息红线。
- 补齐 `ChapterDiffResource.diff_truncated`，与 diff 出站大小上限一致。

验证：

- `git diff --check` 通过。

遗留：

- 本轮仍只更新设计契约；shared zod schema 与 Hono handler 需要在 M1.A.06 / M1.A.08 实现。

### 2026-05-27 12:37:07 +08:00 | 欠工程 4：Auth 接入边界收口

完成内容：

- 在 `docs/backend/api/m1-api-contract.md` 增加 M1 Auth.js 接入边界：Auth.js / NextAuth + dev-only Credentials Provider，只打通真实 session cookie、CSRF 与默认 tenant bootstrap，不接 OAuth，不自研注册、密码 hash、邮箱验证或找回密码。
- 固定 `/api/auth/*` 由 Auth.js 维护，业务 API 只消费 session 推导出的 `TenantContext = { tenantId, userId }`，前端不得传入或伪造 `tenant_id` / `user_id`。
- 明确 CSRF 获取与校验规则：前端通过 `GET /api/auth/csrf` 获取 token，所有非 GET / HEAD 的 `/api/v1/*` 写请求必须带 `X-CSRF-Token`。
- 明确 `ensureDefaultTenant(user)` 的事务与幂等要求，避免并发首次登录创建重复 tenant。
- 增加 `auth.dev_provider_disabled` 错误码，并同步 `docs/implementation-plan.md` 中 M1.A.07 的描述、DoD 与风险口径。

验证：

- `git diff --check` 通过。

遗留：

- 本轮只更新设计契约；Auth.js adapter、dev credentials provider、CSRF middleware 与 `ensureDefaultTenant` 实现留到 M1.A.07 编码任务。

### 2026-05-27 14:40:19 +08:00 | 欠工程 5：M1 前端模块手册补齐

完成内容：

- 新增 `docs/frontend/m1-frontend-contract.md`，作为 M1.C.02-M1.C.07 前端编码真相源，覆盖路由、模块边界、API client、CSRF、Idempotency-Key、React Query key、Zustand 使用边界、错误 / 冲突处理、SSE 消费、页面级契约和测试验收。
- 明确 Writer generate 是 `POST` SSE，前端必须用 `fetch` + `ReadableStream` 解析，不能用原生 `EventSource`；同时收口 M1 不做真正后端暂停 / 恢复，只做本地停止接收与刷新恢复。
- 同步 `docs/README.md` 文档导航、`docs/architecture.md` 前端指针和 `docs/implementation-plan.md` Track C 任务描述。
- 修正 Track C 中原“暂停 / 恢复”表述，避免前端 UI 承诺后端 API 尚未提供的能力。

验证：

- `git diff --check` 通过。
- `git diff --no-index --check /dev/null docs/frontend/m1-frontend-contract.md` 无格式问题输出。

遗留：

- 本轮只更新设计契约；React Query / Zustand 依赖安装、`packages/shared` zod schema、API client、SSE parser 与页面实现留到 M1.C.02-M1.C.07 编码任务。

### 2026-05-27 18:47:57 +08:00 | 欠工程 6：M1 幂等与状态码契约落盘

完成内容：

- 在 `docs/backend/api/m1-api-contract.md` 增加 M1 `Idempotency-Key` 服务端契约：前端 key 带业务前缀，服务端唯一作用域为 `(tenant_id, user_id, method, route_scope, idempotency_key)`，并用 `request_hash` 拒绝同 key 不同请求内容。
- 增加幂等状态机：`processing`、`succeeded`、`failed_retryable`、`failed_final`；明确成功 replay、in-progress 并发、可重试失败和最终失败行为。
- 补齐幂等错误码：`request.idempotency_required`、`request.invalid_idempotency_key`、`request.idempotency_in_progress`、`request.idempotency_conflict`。
- 按用户提醒补齐状态码 / 状态枚举分层：HTTP status、API `error_code`、业务 `status`、SSE `stage` / `completion_status`、前端本地状态各自分工，不能混用。
- 在 `docs/backend/data/data-model.md` 和 `packages/core/migrations/0001_business_foundation.sql` 新增 `idempotency_keys` 表与 `idempotency_status` enum，PG 作为幂等真相源，Valkey 只允许做短期加速。
- 同步 `eventstore-spec.md`、`phase1-scope.md`、`i18n-and-error-codes.md`、`frontend/m1-frontend-contract.md` 和 `implementation-plan.md` 的幂等 / 状态码口径。

验证：

- `git diff --check` 通过。
- `git diff --no-index --check /dev/null docs/frontend/m1-frontend-contract.md` 无格式问题输出。

遗留：

- 本轮只更新设计契约和 M1 foundation migration；Drizzle schema、IdempotencyRepository、Hono middleware、shared zod enum、前端 `statuses.ts` 和集成测试留到 M1.A.05 / M1.A.06 / M1.C.02 实现。

### 2026-05-27 20:25:14 +08:00 | 欠工程 7：M1 Repository / 事务 / 请求管线手册补齐

完成内容：

- 新增 `docs/backend/data/repository-and-transaction-contract.md`，作为 M1.A.05 / M1.A.06 的直接编码手册，覆盖 PG Repository、事务 helper、RLS session、Hono 请求管线、幂等 Unit of Work、service facade、raw SQL 白名单与集成测试矩阵。
- 明确 handler 不能直接访问数据库、Gitea 或 provider；所有跨存储副作用必须收敛到 service facade，Repository 只负责数据库事实。
- 固定 `withTenantTransaction` / `withSystemTransaction` 边界，说明 `SET LOCAL app.tenant_id/app.user_id` 的事务生命周期，避免连接池串租户。
- 明确 idempotency 与普通 PG 写、跨 Gitea 写、POST SSE 写三类路径的事务顺序和失败恢复行为。
- 同步 `docs/README.md`、`docs/architecture.md` 与 `docs/implementation-plan.md`，让新手册成为 M1.A.05 / M1.A.06 / M1.A.08 的编码入口。

验证：

- `git diff --check` 通过。
- `git diff --no-index --check /dev/null docs/frontend/m1-frontend-contract.md` 无格式问题输出。
- `git diff --no-index --check /dev/null docs/backend/data/repository-and-transaction-contract.md` 无格式问题输出。

遗留：

- 本轮只更新设计契约；Drizzle schema、Repository 实现、Hono middleware、service facade、幂等集成测试和真实 PG 验证留到 M1.A.05 / M1.A.06 / M1.A.08 编码任务。

### 2026-05-27 21:02:51 +08:00 | packages/core/src 草稿与最新设计一致性审查

完成内容：

- 复查 `packages/core/src` 现有草稿，确认其定位仍是 M1.A.03 / M1.A.04 的内存业务内核与计量样板，不是 M1.A.05 之后的真实 PG Repository / Service facade 实现。
- 对照最新 `repository-and-transaction-contract.md`、`data-model.md`、`m1-api-contract.md` 与 `llm-gateway-spec.md`，识别出现有 Project / Chapter Repository 接口、Project / Chapter record 字段、幂等 / EventStore / Gitea 编排、LLM usage 字段与错误处理仍需按新手册重塑。
- 确认可保留复用的部分：Brand ID、UUIDv7 生成、TenantContext 概念、跨租户返回 null 的规则、usage append-only 与 bucket 可重算原则、`meteredLlmCall` 记账失败即失败的核心语义、mock provider 测试样板。

验证：

- `npm run typecheck` 通过。
- `npm test` 通过：2 个 test files，7 个 tests。

遗留：

- M1.A.05 实现时应新建 `db/transaction.ts`、`repositories/*`、`services/*` 边界，并将当前内存接口降级为测试 fixture / 规则样板；不要直接把 `ProjectRepository` / `ChapterRepository` 当前接口作为最终实现契约。

### 2026-05-27 21:11:18 +08:00 | 删除 packages/core/src 旧草稿实现

完成内容：

- 按用户确认，删除 `packages/core/src` 下旧 `InMemoryBusinessStore`、旧 Project / Chapter Repository interface、旧 `meteredLlmCall`、旧 usage / tenant / type 草稿和 Drizzle schema 占位文件。
- 删除仅依赖旧草稿的 `tests/core/business-foundation.test.ts`，避免后续测试继续保护已经废弃的接口形态。
- 同步 `docs/implementation-plan.md`：M1.A.03 / M1.A.04 不再标记为旧草稿已完成，改为按最新 Repository / API / LLM Gateway 设计重建的待办。

验证：

- 引用检查：`tests` / `apps` / `packages` 中已无旧 `InMemoryBusinessStore`、`createMockLlmProvider` 或 `packages/core/src/index.ts` 引用。
- `npm run typecheck` 通过。
- `npm test` 通过：1 个 test file，1 个 test。
- `git diff --check` 通过。

遗留：

- `drizzle.config.ts` 仍指向未来的 `packages/core/src/db/schema.ts`；该路径将在 M1.A.05 按最新设计重建 Drizzle typed schema 时恢复。

### 2026-05-27 21:59:30 +08:00 | 清理开发中间产物

完成内容：

- 全项目扫描中间产物（排除 `node_modules` / `.git`），删除以下已被 `.gitignore` 忽略、可重新生成的产物（共约 79.1M）：
  - `narrative-maestro-desktop.png` / `narrative-maestro-mobile.png`：浏览器验证截图。
  - `.playwright-mcp/`：Playwright MCP 的 4 个 console / page 验证日志。
  - `apps/web/.next/`：Next.js 构建缓存（下次 `dev` / `build` 自动重建）。
- 确认并保留非垃圾文件：`scripts/` 下 8 个脚本（db-_ / dev-_ / runtime-check）均为已提交的正式运维工具；`tests/integration/api-healthz.test.ts` 为正式集成测试。

验证：

- 删除后 `apps` / `packages` / `docs` 未再发现散落的 `.log` / `.tmp` / `dist` / `coverage` 等产物。
- 所删项原本均在 `.gitignore` 内，`git status` 工作区仍干净，无版本库影响。

遗留：

- 无。

### 2026-05-28 | 架构内聚/耦合审查 + 补齐 6 条跨文档契约缝隙

主题：应用户要求审查设计是否符合"高内聚、低耦合、模块分离、层次清晰"，并直接补齐审查发现的接口缝隙。

完成内容：

- **审查结论**：四个维度设计层面均达标（4 层分层 + Agent 不碰基础设施 + 协作矩阵单一真相源 + 扩展点插件化 + 三大信息隔离基础设施）；最大风险是"跨文档单一真相源"靠人工维持，接口契约易漂移。
- **补齐 6 条缝隙（共 12 处编辑跨 5 份 spec）**：
  1. Orchestrator ↔ LLM Gateway 潜在循环耦合 → 显式**单向依赖约定**：Gateway 遇 `prompt_too_long` / 需切片时返回结构化信号给编排方（Director / Agent Runtime），由编排方重新驱动 `assemble()`，二者互不直接调用。改 `context-orchestrator-spec §5.1.3` + `llm-gateway-spec §4.1 / §5.2`。
  2. EventStore 写入归属未定义 → 明确事件由**服务层**在与业务写入**同一事务**内成对追加，非 Repository / 非 handler；append 失败整事务回滚。改 `eventstore-spec §7.1` + `repository-and-transaction-contract §7.2`。
  3. 跨层 DTO 对不上 → `AssembledContext.metadata` 补 `cache_eligible_tokens_estimate`；`computeMetrics` 补 `Metrics` 返回接口 + 尽力计算（单指标 null 不整体失败）语义；agent-tools 指向真相源签名。改 `context-orchestrator-spec §3.1 / §7.3` + `agent-tools-spec §5`。
  4. Service Facade 自管幂等 → 抽 `withIdempotentUnitOfWork` helper 拥有 begin/mark 状态机，service 回调只留业务 + eventStore.append。改 `repository-and-transaction-contract §7.2 / §8.1`。
  5. Tool Registry 授权数据源不清 → 明确 `(agent,task_kind)→{L1,L2}` 是编译期静态表，`project_config` 从 `extension_agent_configs` 读且只能收窄不能扩权。改 `agent-tools-spec §4`。
  6. Orchestrator §2.2 "不做业务判断" 与 Layer B 自主压缩表面矛盾 → 加边界澄清：叙事业务判断 vs 系统级上下文治理。改 `context-orchestrator-spec §2.2`。

遗留：

- 契约校验自动化尚未落地（错误码对齐 CI + 跨服务 DTO 单源派生）。当前无 `codes.ts` / zod schema / i18n 常量，待 M1 对应脚手架就位后逐项接入；建议把"接口契约 CI 检查"作为防文档漂移的根本对策推广。

### 2026-05-28 | 文档漂移防线：docs 跨引用完整性检查器落地 + 修复 2 处真漂移

主题：把"防文档漂移"从纪律下沉为自动化检查（针对 markdown，区别于针对 .ts 代码的契约 CI）。

完成内容：

- 新增 `scripts/check-doc-links.mjs`（零依赖，仅 node 内置）：校验 docs/ 跨文档引用完整性。
  - E1 文件引用 `xxx.md` → 目标可解析（兼容本仓库 4 种路径写法 + 裸文件名兜底）；E2 章节引用 `xxx.md §N.N` → 目标文件存在 + 该编号标题真实存在；W2 同文件 `](#slug)` 锚点。
  - 豁免：`docs/archive/**`（append-only 历史，规定不回写）、占位示例（`<name>-spec.md`/`xxx.md`/`ch001.md`）、`project_*.md`（私有 memory 讨论记录，不在 docs/ 内）。
  - 设计决策：**移除**"无文件名裸 `§N`"检查——本仓库 `xxx.md §3.1 / §6.2` 写法会让后续裸 `§` 假阳性爆表（首跑 311 条 WARN）；约定改为跨文件引用必须带文件名。
- 接入：`package.json` 加 `check:docs` 脚本并并入 `verify`（→ 本地 `pnpm verify` + CI `quality` job 自动覆盖）；`.husky/pre-commit` 追加全语料扫描（毫秒级）。
- `eslint.config.js` 加 `scripts/**` override（`disableTypeChecked`）——纯 Node 脚本不纳入 app tsconfig 类型图，否则 strict-type-checked 把内置导入当 any 刷屏。
- **修复 2 处真漂移**（文档大改后遗留的悬空指针）：
  - `git-governance.md` 指向 `architecture.md §12.3`（已不存在）→ 改指真相源 `data-model.md §3 Git 仓库布局`。
  - `phase1-scope.md` 指向 `eventstore-spec.md §4.6.1`（不存在，stylist 事件在 §4.7）→ 改 §4.7。

验证：

- `node scripts/check-doc-links.mjs` 退出码 0，31 份 md 全部引用完整。
- `pnpm format:check` 全仓通过；`eslint scripts/check-doc-links.mjs` PASS。

遗留：

- 进阶文档检查（TS 代码块抽取编译比对 canonical 类型 / 重复 schema 块检测 / spec 头部约定 lint）未做，按需再加。

### 2026-05-28 | 状态控制枚举跨层审查 + F1/F2/F3 落地

主题：审查各层级状态控制枚举的完整性与一致性，修复 1 处真跨层不一致 + 数据层中文 enum 违反自家 i18n 约定 + 补转移矩阵真相源。

完成内容：

- **审查结论**：各层状态枚举设计完整（项目 / 章节 / Agent 任务 / LLM / 幂等 / 审核 / pending / 扩展点 / Director 引导档），按层归属清晰；4 类问题中 3 类本轮已修。
- **F1 跨层不一致修复**：`KG` vs `KNOWLEDGE_GRAPH`——架构 §5 用 `KNOWLEDGE_GRAPH`，但 API/data/前端/计划用 `KG`。统一为 `KNOWLEDGE_GRAPH`（与架构对齐，3 处 IMPORT 简写顺手也统一为 IMPORT_ANALYSIS），共 14 处真正的 enum 引用跨 5 份文档（PlantUML 里 `database KG as ...` 别名和 `KG Service` 服务名简称不动）。
- **F2 数据层中文 enum 替换**：违反 `i18n-and-error-codes.md §3` 禁止数据层 CJK 字面量的约定。
  - `foreshadowings.status`: 埋设/延续/兑现/遗忘 → `setup` / `developing` / `paid_off` / `forgotten`（与 setup_event_id / payoff_event_id 命名对齐）
  - `plotlines.type`: 主线/角色线/爱情线/支线/真相线/主题线 → `main` / `character` / `romance` / `subplot` / `mystery` / `thematic`
  - data-model.md 改存储值；architecture.md PlantUML 与 prose 同步（保留 Chinese gloss 做文案翻译参考）
- **F3 补转移矩阵真相源**：架构 §5.1 / §5.4 PlantUML 是可视化但非可消费数据。在 `m1-api-contract.md §8.1` 末尾新增机器可读常量：
  - `ALLOWED_PROJECT_TRANSITIONS: Record<ProjectStatus, ProjectStatus[]>`
  - `PROJECT_INITIAL_STATES`
  - `ALLOWED_CHAPTER_TRANSITIONS: Record<ChapterStatus, ChapterStatus[]>`（含 USER_REVIEW/APPROVED → REVIEWING 的 toggle 条件、BLOCKED → BACKLOG 的回流注释）
  - `CHAPTER_INITIAL_STATE`
  - 将作为 `transitionTo()` 校验器和 `project.invalid_transition` / `chapter.invalid_transition` 错误码的唯一数据源；PlantUML 退化为可视化文档。

验证：

- `node scripts/check-doc-links.mjs` 退出码 0；新加的 JSDoc 内 `architecture.md §5.1 / §5.4` 引用被检查器一并校验通过。
- `pnpm format:check` 全仓通过。
- `grep KG` 真相源残留为零（仅剩 PlantUML 变量别名）；`grep 主线 \| 角色线 / 埋设 \| 延续` 在 data-model 与 architecture 真相源处为零。

遗留：

- F4（SSE chunk type / Writer UI state 无 TS 联合类型）待 `packages/contracts` 落地时一并补；目前优先级低。
- 下游 spec（graphbuilder / reviewer / director）prose 里"主线、支线、角色线"等自然语言表述未动——读起来更顺，且真相源已英文化，无歧义。
- `architecture.md §5` 的 PlantUML 状态机图未自动从转移矩阵生成；目前是"两份手写但同源"的关系，PlantUML 改了得回看转移矩阵。后续可加一个"PlantUML ↔ 转移矩阵一致性"校验脚本进 doc-link 检查器。

### 2026-05-28 | 补两处遗漏的运行状态机转移契约

主题：用户校准"状态控制 = 运行时状态迁移枚举"严格口径后，重审发现 2 处真·遗漏（有迁移行为但无显式枚举 + 转移表），按 F3 同模式补齐。

完成内容：

- **伏笔状态机（ForeshadowingStatus）**：值已英化但缺转移规则。在 `graphbuilder-spec §7.5` 新增机器可读 `ALLOWED_FORESHADOWING_TRANSITIONS` 常量 + 初始状态 + 迁移驱动方注释（抽取驱动 / 源头驱动 / 修复驱动 三类）。`paid_off` 设为终态、`forgotten → paid_off` 不直接允许（须经 developing），保证派生层不绕过"引用建构"阶段。
- **扩展 Agent 运行状态机（ExtensionStatus）**：原 `extension_agent_configs.enabled boolean` 三态丢失，把"用户主动禁用 vs 熔断器禁用"两种语义压平了。改为：
  - data-model 把字段从 `enabled boolean` 改为 `status enum`（enabled / disabled_by_user / disabled_by_circuit_breaker）+ 新加 `consecutive_failures int default 0` 用于熔断器计数
  - `stylist-spec §2.9` 新增机器可读 `ALLOWED_EXTENSION_TRANSITIONS` 常量 + 初始状态 + 5 条迁移驱动方注释；显式禁止"任何状态 → enabled 自动发生"（必须用户显式动作）和"disabled_by_user → disabled_by_circuit_breaker"（已禁用不会被熔断器进一步降级）
- **索引化 m1-api-contract §8.1**：在 F3 已加的 const 块末尾追加跨域索引注释，指向 graphbuilder §7.5 / stylist §2.9 / architecture §5.4（DraftSubstate）/ 事件驱动状态的位置，让"§8.1 = 全仓状态机注册表"成立。

验证：

- `node scripts/check-doc-links.mjs` 退出码 0；新加 JSDoc 引用（§6.1 / §2.4 / §2.7.4 / §2.7.5）全部通过校验。
- `pnpm format:check` 全仓通过。
- `grep extension.*enabled` 残留检查：原 `enabled boolean` 字段被替换，无悬空引用。

遗留：

- 事件驱动的"状态"（agent.task*\* / llm.call*\* / provider health）目前从事件流派生当前态，没有 `agent_tasks.status` 这类 status 字段。这是与事件溯源架构（架构 §8.6）一致的有意设计，不算遗漏；只是查询当前态需要 EventStore replay 或聚合视图。Phase 2 视性能再决定要不要加 status 投影表。

### 2026-06-01 | 进入编码阶段：Linear M1 任务拆解落地 + Phase 2 tracker 重建

主题：设计阶段全闭环后启动「构建工程骨架」第一步——把 `implementation-plan.md §4` 的 M1 拆解映射成 Linear issue（team=AxiomMind / project=Narrative_Maestro / key=AXMI），归档过时的旧 Phase 2 issue 并按当前设计重建。

完成内容：

- **归档旧 Phase 2 issue**：AXMI-1~~7 / 15 / 16（仍 active 的 9 个）全部 Canceled；AXMI-8~~14 早已 Duplicate/Canceled。理由：内容已过时（写「固定 5 Agent」「8 维 Reviewer」，与当前「4 核心+N 扩展」「9 维 Reviewer」不符）。
- **创建 M1 里程碑**：`M1 — 单用户单项目最小闭环`（target 2026-08-22），描述含范围真相源指针与不做项。
- **创建 28 个 M1 task issue（AXMI-27~54）**，1:1 映射 plan §4，按附录 A 依赖图设 blocked-by：
  - 已完成入档 Done（5）：A.01=27 / A.02=28 / C.01=29 / D.01=30 / D.02=31（与 commit b8961ec 等一致：bootstrap 已落地，业务层待按定稿契约重建）
  - Track A 待办 Todo/High（10）：A.03=32 / A.04=33 / A.06=34 / A.05=35 / A.10=36 / A.07=37 / A.11=38 / A.08=39 / A.09=40 / A.12=41
  - Track B Backlog（5）：B.01=42 / B.02=43 / B.03=44 / B.04=45 / B.05=46
  - Track C Backlog（6）：C.02=47 / C.03=48 / C.04=49 / C.05=50 / C.06=51 / C.07=52
  - Track D Backlog（2）：D.03=53 / D.04=54
  - 每个新模块 issue 按 issue-workflow 规范补「API 对齐（引用对应 spec 章节 + 关键签名/字段/错误码 + 跨层契约字段）」+「mock/fixture 自测证据门槛（无证据不勾 Done）」
- **重建 Phase 2 tracker（AXMI-55 父 + 56~62 子）**：按当前设计修正——4 核心+N 扩展 / 9 维 Reviewer；7 条子工作流（deriveChildContext 基础设施 / Reviewer 9 维并行 / GraphBuilder 10 类并行 / 导入文件级并发 / Director 反质询=子 agent / Writer tool_use / 扩展框架演进），父 tracker 正文含完整路线图，是 Phase 2 唯一现行真相源。

验证：

- 全部 issue 经 Linear MCP 创建成功并回读确认（id、milestone、blocked-by、parent 关系无误）。
- 当前编码入口（plan §4.0）：A.05/A.06/A.07/A.10/A.11/A.08 六个 task；真正可立即开工的是 A.03、A.06（仅依赖已完成的 A.01）。

遗留：

- Linear MCP 走的是已过移除日期的 SSE 传输，写操作约 1/3~1/2 概率被「pre-removal deprecation」随机拒绝，靠重试逐个成功（最多重试 ~6 次）。后续如需大批量 Linear 写操作，建议先迁移到 `https://mcp.linear.app/mcp` 新端点。
- M2~M5 暂不在 Linear 落地（用户决策「仅 M1 task 级」）；按 plan「M1 完成 80% 时再细化」原则，临近启动再建。
- 代码尚未开始写；下一步从 A.03（TenantContext/Repository 类型契约重建）+ A.06（Hono 错误码/trace 管线）两个无前置阻塞的入口启动，每 task 一个可独立 PR。

### 2026-06-01 | bootstrap 代码审查 → 推倒重建（含 A.01）

主题：用户要求实测 `pnpm verify && pnpm build` 并审 bootstrap 代码。审出 2 个明确 bug，用户决策「趁早期全部推倒（含 A.01）、按定稿契约重建」。

审查结论：

- `pnpm build` ✅ 通过（api `tsc -p apps/api` + web `next build`）。
- `pnpm verify` 🔴 失败（exit 2，卡 `tsc --noEmit`）。**dev 分支 CI 的 quality job 一直是红的**（自 2026-05-28 加 `check-doc-links.mjs` 起；之后全是 docs 提交没人注意）。
- 🔴 缺陷 1：根 `tsconfig.json` 把 `scripts/**/*.mjs` 纳入 `checkJs:true` 全 strict，与 `eslint.config.js` 明确把 scripts `disableTypeChecked`「不纳入类型图」的意图冲突 → `check-doc-links.mjs` 报 17 处 implicit-any/possibly-undefined。
- 🔴 缺陷 2：`0001_business_foundation.sql` 的 `project_status` 枚举用 `'KG'`，而真相源（`m1-api-contract.md §8.1` ProjectStatus + `ALLOWED_PROJECT_TRANSITIONS` / `data-model.md` / `architecture.md`）全是 `'KNOWLEDGE_GRAPH'`。`fec16fc`「状态枚举跨层统一」只改了文档没改 migration。会在 A.05/A.08 联调时炸 `invalid input value for enum`。
- 🟡 其余：FORCE RLS 下 `tenants`/`tenant_members` 缺系统/受控角色（A.07 `ensureDefaultTenant` 先有鸡蛋问题，需 A.05 落实）；`quota_monthly_buckets` 缺 `scope ⟺ project_id` 一致性 CHECK；表无 `updated_at` 自动 bump trigger（靠 A.05 手动 set）。
- 做得对的：业务表全 FORCE RLS + WITH CHECK、`llm_usage_events` append-only trigger、`draft_revision`/`revision` 分离、chapter/draft 枚举与契约一致、idempotency 表对齐 §1.3b。

动作：

- 新建分支 `feature/s1-bootstrap-rebuild`；teardown commit `85b3a56` 删除 43 个跟踪文件（apps/ packages/ deploy/ .github/ scripts/ tests/ + 根构建配置 + .husky + .env.example），保留 `docs/ codex-rules/ AGENTS.md CLAUDE.md .gitignore .claude`，未跟踪的 `.env`（真实密钥）原样保留。全部内容可从 git 历史恢复。
- Linear reopen `AXMI-27/28/29/30/31`（A.01/A.02/C.01/D.01/D.02）→ Todo（A.01 升 High）。

重建原则（待执行）：

- 同样的栈与严格度（pnpm workspace + 全 strict tsconfig + eslint strictTypeChecked），但把 2 个 bug 设计掉：① scripts/\*.mjs 要么补类型标注、要么单独宽松 tsconfig（与 eslint 意图对齐，二选一待定）；② migration `project_status` 直接用 `KNOWLEDGE_GRAPH`，且补一条「migration 枚举 ↔ 契约 ProjectStatus 一致性」检查防再漂。
- 每 task 一个可独立 PR；先 A.01 再 A.02/C.01/D.01/D.02。

遗留：

- 重建尚未开始；待与用户确认重建方式（scripts 类型处理路线 / 是否一次性重搭 vs 逐 task PR）后动手。
- `AXMI-28/29/30/31` 描述里的「状态：已完成 / DoD [X]」为旧文案，重建对应 task 时刷新。

### 2026-06-01 | bootstrap 重建完成（脚手架一次性重搭 + 2 bug 设计掉）

主题：用户拍板「scripts 补 JSDoc 标注 / 脚手架一次性重搭」。执行重建并验证全绿。

完成内容（commit `d8047e4`，分支 `feature/s1-bootstrap-rebuild`）：

- 从 `85b3a56^` 取回已验证脚手架做基线（44 文件），按定稿契约修复：
  - **bug #2**：migration `project_status` `'KG'` → `'KNOWLEDGE_GRAPH'`（对齐 `m1-api-contract.md §8.1` ProjectStatus）；加真相源注释，A.05 落 Drizzle enum 时补「Drizzle == migration == 契约」自动一致性测试（已写入 AXMI-35 待办语义）。
  - **bug #1**：`scripts/check-doc-links.mjs` 补完整 JSDoc 标注（typedef + @param/@returns + undefined 守卫，对齐 `runtime-check.mjs` 既有约定），过根 tsconfig strict checkJs。根 tsconfig 维持把 scripts 纳入类型图（用户选 A：补标注而非排除）。
  - **🟡 硬化**：`quota_monthly_buckets` 加 `quota_scope_project_match` CHECK（`(scope='project') = (project_id IS NOT NULL)`）。
- 验证：`pnpm install --offline` 成功；`pnpm verify` 全绿（check:docs / format / typecheck / lint / test 1 passed）+ `pnpm build` 全绿（api tsc + next build）。**这次 verify 是真绿**（exit 0 显式确认），修好了 dev 分支 CI quality job 自 05-28 起的红。

状态/遗留：

- 分支未推；CI（含 `database` job 真实 PG migration up/rollback + AGE/RLS/trigger）尚未在远端跑过。migration 的真实 PG 执行仍挂在 CI database job / `AXMI-53`（M1.D.03 实机验收，需 Docker，本机沙箱起不了）。
- `AXMI-27/28/29/30/31` 仍为 Todo（用户刚 reopen，未擅自回 Done）；建议推分支 → CI 绿后再关 27/29/30/31，A.02 待 database job + D.03。
- 下一步业务编码入口不变：A.03（AXMI-32）+ A.06（AXMI-34）。

### 2026-06-02 | bootstrap 重建 PR #1 合并 + 远端 CI 全绿，AXMI-27~31 闭环

主题：把 `feature/s1-bootstrap-rebuild` 推上 GitHub、开 PR #1、CI 实跑验证后合并进 dev。

完成内容：

- PR #1（feature/s1-bootstrap-rebuild → dev）**远端 CI 两个 job 全绿**：
  - quality（verify + 集成 + build + runtime smoke）pass 49s。
  - database（真实 PG：docker 起 `apache/age:dev_snapshot_PG16` → `db:migrate`（CREATE EXTENSION citext/age + 9× CREATE TYPE 含 `KNOWLEDGE_GRAPH` + CREATE POLICY RLS）→ db:check → rollback → 再 migrate）pass 46s。**本机无 Docker 验不了的真实 PG 迁移缺口已补上。**
- 合并方式 merge commit `68d31d4`，删除 feature 分支。
- `AXMI-27/28/29/30/31` 全部置 Done（bootstrap 这批真闭环）。
- 副作用修正：gh 合并删分支切回 dev 时把 3 个 `.claude/*_claude_code.env`（已 `git rm --cached` 撤跟踪的）磁盘本体一并删了；已从历史（`35070e2^`）恢复到磁盘（未跟踪 + 已 gitignore）。陈旧远端分支引用已 prune。

遗留 / 后续：

- 安全：旧 token 仍在 git 历史（按决策不洗历史），靠用户轮换密钥兜底（用户负责）。
- CI 有 Node.js 20 actions 弃用警告（checkout@v4 等，2026-06-16 起强制 Node 24）——后续顺手升 action 版本。
- 下一步：业务编码 A.03（AXMI-32 类型契约）+ A.06（AXMI-34 Hono 管线），各起独立 feature 分支 + PR。

### 2026-06-03 | AXMI-32 动手前契约对齐（7 处跨文档修复）+ 合并进 main

主题：A.03（AXMI-32 类型契约重建）动手前按「先对齐 API」通读真相源，批判性扫出 9 处 domain/wire 与命名不一致，与用户逐条确认后改 7 处并合并进 main。

决策（用户拍板）：

- 包边界：建 `@narrative-maestro/core` + `@narrative-maestro/shared`（M1 子集），依赖方向 core→shared（core 只 import 词表枚举/标量/错误码，不 import wire DTO）。
- ID 策略：全栈 `UUIDv7 = string`（有意覆盖「branded type 防混用」的全局 TS 规范；ProjectId 等落纯别名，后续可非破坏升级 brand）。
- service 边界：service facade 只说 domain（command 入 / record 出），wire↔domain 映射收口到 `apps/api` 边界 → core 传输无关。
- F9 幂等去 HTTP 化：唯一作用域 `method+route_scope` → 传输无关 `operation_type`；`request_hash = sha256(operationType + command_input)`；idempotency key 的 scope 前缀降级为「须等于 operation_type」的可读冗余。

完成内容（commit `cf98f58`，PR #3 → main `e42032f`）：

- 改 7 处共 22 edit / 5 文件：repository-and-transaction-contract（9）+ m1-api-contract（7）+ data-model（3）+ eventstore-spec（1）+ migration 0001（2）。
- F2 EventStore 命名消歧 / F3 TenantContext 去重 / F5 ErrorCode 归属（A.03 出枚举+映射表、A.06 出 AppError）/ F6+F7 domain↔wire 分层 + mappers 落 apps/api / F8 microunits 安全区间（bigint→number）/ F9 见上。
- pre-commit `check-doc-links` 零悬空；远端 CI 双 job 全绿后 PR #3 merge commit 合并；dev 保留为工作分支。

坑点：

- 本仓库 main 合并一律走 dev→main PR（PR #1/#2/#3 同模式），不直接 push；push 前先 `git fetch`（本地 remote-tracking 易过期，曾被「remote 有你没有的提交」挡下，未强推）。
- commitlint `subject-case` 拒绝拉丁大写/编号开头的主题（"A.03…" 被拒），中文开头才过。

遗留 / 下一步：

- A.03 代码未写：待 bootstrap 两个包 + 落 ~15 个类型文件 + DoD mock 自测（stub Repository + 正常/跨租户两类输入，证据贴回 AXMI-32）+ `pnpm typecheck`。
- 连带提醒：A.05（AXMI-35）落 Drizzle schema 时 idempotency_keys 已是 `operation_type`（非 method/route_scope），且需补「Drizzle enum == migration == 契约」一致性测试；A.06（AXMI-34）的 AppError 复用 A.03 的 ErrorCode 枚举。

### 2026-06-03 | AXMI-32 类型契约落地（shared + core 两包 + mock 自测全绿）

主题：bootstrap `@narrative-maestro/shared` + `@narrative-maestro/core` 两个 workspace 包，落 M1 类型契约层，`pnpm verify` 全绿，证据贴回 AXMI-32。AXMI-32 已置 In Progress（PR #3 自动关联）。

完成内容（commit `a3db8bd` feat(shared) + `0447848` feat(data)）：

- shared（6 文件）：common（标量/枚举/OperationType/状态机转移表）+ errors（ErrorCode 全集 + ERROR_HTTP_STATUS 映射 + 409 封套）+ auth/projects/chapters；全部 zod 单源、`type = z.infer`。装 zod 3.25。
- core（14 文件）：context（TenantContext/RequestContext/CommandContext/ID 别名=string/分页）+ domain（9 record 对齐 migration 0001 + 3 command）+ 6 Repository 接口 + I/O 类型 + TenantDb/SystemDb + 三个事务 helper 签名 + Project/Chapter/Auth service 接口（domain 入/出，无 PG 实现）。
- mock 自测（tests/core/axmi32-type-contract.test.ts）：stub Repository 模拟 RLS 隔离 + 参考 ProjectService，3 用例（正常创建 / 跨租户 not_found / 错误码映射）全 pass。
- DoD 全满足：无 InMemory\*Store 残留；tenant 隔离 / 跨租户不可见 / 错误码映射入口覆盖；verify 五项全绿。

坑点（沉淀）：

- 项目 commitlint scope-enum 无 `core`（仅 api/web/shared/agents/data/llm/docs/infra/tests/repo）；core 包提交用 `data` scope。
- `verbatimModuleSyntax` 严格：schema 只在 `typeof` 用 → 必须 `import type`（凑数 import 会被 consistent-type-imports 拒）；`prefer-optional-chain` 会抓 `x === undefined || x.y` 析取形态，要拆成独立 undefined 守卫的 if。
- PostToolUse 安全 hook 每次 Write/Edit 跑 tsc+eslint，按 leaf-first 依赖顺序写文件可保持图始终可编译。

遗留 / 下一步：

- **migration 缺口**（转 A.05/AXMI-35）：migration 0001 chapters 表无 `volume_id`/`rule_id` 列，volumes/outlines/rules 表未建，但 API 契约有 volume_id；ChapterRecord 已按 migration 省略，M1 wire volume_id/rule_id 由边界忽略，A.05 决定补列还是恒 null。
- 次要文档不一致：m1-api-contract §2.3 示例用了 `quota.daily_token_limit_reached`（不在 §9 矩阵），§9 用 `quota.monthly_limit_reached`；已按 §9 矩阵落 ErrorCode，示例可后续清理。
- AXMI-32 待用户 review 后置 Done；A.03 → main 走 dev→main PR；下一并行入口 A.06（AXMI-34 Hono 管线，复用 ErrorCode 枚举）。

### 2026-06-03 | A.03 落地后两处缺口就地修复（volume_id 补列 + 配额错误码细粒度）

主题：用户拍板把上一条「遗留」的两处不一致就地修掉（不再转后续），全仓收敛。📌 本条覆盖上方「migration 缺口 / 次要文档不一致」两条遗留。

完成内容：

- **volume_id 补列**（commit `9dd065e` fix(data)）：data-model + ChapterResource 都有 volume_id，唯 migration 0001 chapters 缺——补可空 `volume_id` 列（volumes 表未建故暂不加 FK，落地后 ALTER ADD）；联动 ChapterRecord/ChapterInsert/CreateChapterCommand 加 volumeId。修正口径：`rule_id` 非 chapters 列（rule↔chapter 经 rules.chapter_number 关联），不进 domain。
- **配额错误码细粒度**（commit `d9b37c6` fix(shared)）：§9 矩阵原用笼统 `quota.monthly_limit_reached`，与 §2.3 + i18n §4 两张示例表 + 4-配额设计的 `quota.daily_token_limit_reached` + `quota.project_monthly_cost_limit_reached` 冲突；用户定以细粒度为准。改 shared ErrorCode ABI（穷尽校验自动保证 ERROR_CODES 与 ERROR_HTTP_STATUS 一致）+ §9 矩阵拆两行 + §2.3 示例 + 三处 endpoint Errors 列表 + m1-frontend §8.2（用 `quota.*` 通配）。i18n §4 本就细粒度。
- 两次 `pnpm verify` 全绿；tsc 的 Record<ErrorCode,number> 穷尽校验在改 ABI 时正确报错、强制同步映射表——证明单源设计有效。

遗留 / 下一步：

- AXMI-32（含两处缺口修复）待 review；A.03 → main 走 dev→main PR（dev 领先 main：a71b67b 进度 + a3db8bd/0447848 + eed4d1a + 9dd065e + d9b37c6）。
- 下一并行编码入口 A.06（AXMI-34 Hono 管线，复用 A.03 ErrorCode/AppError）。

### 2026-06-04 | A.03 落地后 max-effort code review + 修复 8 项缺口

主题：A.03 合并后跑 `/code-review max`（9 角度 fan-out + 1 票验证 + sweep），扫出 12 项；用户逐条拍板，就地修 8、转 A.05 两项、整洁度 4 项暂不修。📌 本条覆盖上方「AXMI-32 待 review」——AXMI-32 已 Done。

发现与修复（3 commit：`1d3a76f` data / `55f01ca` shared / `e99aa5e` docs，已推 dev）：

- **rule_id 丢弃**（契约缺陷）：POST chapters 契约 §951/§957 收 rule_id 且文档 rule.not_found，但 CreateChapterCommand 漏 ruleId → 边界映射静默丢弃、service 永远无法校验/返回 404。修：CreateChapterCommand 加 `ruleId?: RuleId|null`（service 入参，不存 chapters 行）+ 改正错误的「非列即不进 command」注释。
- **event_store 无 DDL**（契约缺陷）：records.ts 新声明 EventStoreRecord/Repository 且 §7.2 要求与业务写同事务 append，但 migration 0001 无建表、注释却称「对齐 0001」。修：按 eventstore-spec §3.1 在 0001 补建 event_store 表（15 列 + 唯一约束 + 5 索引 + RLS + down drop）。
- **chapters 漏 story_arc_id/summary**：data-model §1.1 声明两列，migration+ChapterRecord 都缺（这次只补了 volume_id）。修：补两列（story_arcs 未建故 story_arc_id 可空无 FK，同 volume_id 待遇）+ 联动 ChapterRecord + 新增 StoryArcId 别名。
- **draft_revision 可空性三方打架**：契约 §8.4 `number|null` + data-model「int NULL」vs migration `NOT NULL DEFAULT 1` vs domain 非空。深挖判定 migration 是离群值（draft_content_temp/draft_updated_at/draft_revision 是「无草稿即三者皆 null」一组）。修：统一可空——migration 去 NOT NULL/DEFAULT、ChapterRecord.draftRevision→number|null、wire 保持可空。
- **monthly_cost 无 .max()**：zod 只 `.min(0)`，超 2^53 精度丢失/超 bigint 溢出 500，违反 data-model §149「0-300_000_000」。修：create+patch 加 `.max(300_000_000)`。
- **revision 裸 int**：ChapterResource/DraftPatchResponse/两个 409-current 的 revision 字段裸 `z.number().int()`，入站却用 RevisionSchema。修：全部复用 RevisionSchema（保留各自可空性）。
- **IsoDate 只验长度**：`z.string().max(40)` 放任 "not-a-date"。修：加 `.datetime({offset:true})`。
- **§7.2 文档示例漏 operationType**：UoW 调用示例 opts 缺 operationType（IdempotentCommandContext 要求）。修：补回。
- **幂等 key CHECK 魔数 39**：真实最短 key 48（`rule.update:`+uuid）。修：改结构正则 `^<scope>:<uuidv7>$`。

转 A.05（AXMI-35，已贴评论）：① operation_type 由 text 升 PG 枚举 + 一致性测试；② 跨租户测试覆盖补 list/update/softDelete + 「存在但隐藏」断言。
暂不修（整洁度低优）：7 个 \*Id 别名全等 UUIDv7、ProjectInsert/Patch 重复 CreateProjectCommand 字段组、replay_success/failure 同负载、records 内联枚举联合（第三份枚举拷贝）。

坑点（沉淀）：

- 添加 import 后再补用它的字段，中间态会被 PostToolUse eslint 抓 `no-unused-vars`（hook 的 eslint 单文件能跑规则，但报「未找到配置」警告）；下一编辑补上用法即解，最终 `pnpm verify` 为准。
- 同一 review fix 常跨 data+shared+docs，按 commitlint scope-enum 拆 3 个 commit（data/shared/docs）比塞一个干净。

收尾：`pnpm verify` 全绿（check:docs/format/typecheck/lint/4 tests）；AXMI-32 贴 review 记录评论、AXMI-35 贴转入评论（Linear SSE 随机拒，各重试 1-2 次成功）。

**补记（同日，用户追问后反转 #6）**：用户问「草稿这些非空原本能填什么值」，逐字段一查发现——四个草稿列里 `draft_content_temp`/`draft_session_id`/`draft_updated_at` 都没有诚实的非空空值（本就可空），**只有 `draft_revision` 是计数器、初值 1 天然有意义**，所以 migration 原来的 `NOT NULL DEFAULT 1` 不是手误。关键洞察：「有没有草稿」这个信号 `has_unpublished_draft` 布尔位已单独承载，不需靠 draft_revision=null 表达；可空反而让高频草稿保存的乐观锁多一条 `IS NULL → 1` 首存特判。用户拍**方案 B**：draft_revision 改回非空 `NOT NULL DEFAULT 1`，**反向**把契约 §8.4 + data-model 这两个「可空方」对齐成非空（commit `4ea2201` fix(data) migration+domain、`da2e4c0` docs+shared）。即上方 #6「统一可空」那条作废，以本补记为准。坑点：`fix(shared)` commit 主题以 `ChapterResource` 拉丁大写开头被 commitlint subject-case 拒，chapters.ts 遂被并入 `da2e4c0`（docs commit）——scope 略错但已推，不 rewrite dev 历史。dev 现领先 main 13 提交，待 dev→main PR。

### 2026-06-04 | 外部 review（Codex 扫描）6 条全接受 + 修复

主题：第二份外部 review（Codex）扫出 6 条，逐条核对代码/文档后**全接受**（无反驳）——其中 #4 打到我这次自己写的 event_store CASCADE、#2 是我那轮 max-effort review 的盲区。已全修，PR #4 合并后的 3 个新 commit 推 dev、CI 真 PG 全绿。

修复（commit `99cb4b8` data / `fd40139` shared / `1f3a668` docs）：

- **#1 bootstrap 撞 RLS**（P1）：FORCE RLS 下登录阶段无 tenantId 查不了 membership。用户拍方案 a——`withSystemTransaction` 连 **BYPASSRLS 专用角色**（contract §5.3 写明）+ migration 加 `tenant_members(user_id) WHERE role='owner'` partial unique 兜底 bootstrap 幂等。
- **#2 publish 无法原子校验**（P1，我的盲区）：`ChapterPublishInput` 只有 expectedRevision，补 `expectedDraftRevision` + `expectedBaseGitRef`（同条 UPDATE 校验三把锁 + 清草稿），contract §6.3 写明禁「先 SELECT 后 UPDATE」。
- **#3 zod 不 .strict()**（P2）：§212 要求未知字段拒绝，但裸 z.object() 是 strip。8 个入站 DTO 加 `.strict()`（伪造 tenant_id 本就被 auth context 覆盖、非越权，但违契约 + 丢纵深）。
- **#4 ON DELETE CASCADE 撞 §584**（P2，含我的 event_store）：projects/chapters/chapter_versions/event_store FK 由 CASCADE 改 RESTRICT（event_store 永不删、绝不 cascade）；auth 表 + llm_usage SET NULL 保留。
- **#5 drizzle.config 指向不存在的 schema.ts**（P2）：是 A.05 交付物，CI 走裸 SQL 不经 drizzle-kit，当前不 breaking；加注释标待 A.05。
- **#6 operation_type 示例漂移**（P3）：§80 `writer.generate` → `chapter.generate`（否则前端照抄被判 invalid_idempotency_key）。

坑点（沉淀）：

- 加 `.strict()` 后 prettier 会把 `z.object({...}).strict()` 重排成多行链式；format:check 先红，`prettier --write` 一把过——直接接受其排版。
- migration 多张表的 `tenant_id ... REFERENCES tenants(id) ON DELETE CASCADE` 行字字相同，Edit 必须带上下文（后随的表专属列/注释）才能唯一匹配。

收尾：`pnpm verify` 全绿；dev push CI（含 Dev services and migration 真 PG）全绿，验证 FK RESTRICT + partial unique 索引建得成。dev 领先 main 3 提交，待新一轮 dev→main PR。

### 2026-06-04 | A.04（AXMI-33）LLM Gateway 计量契约重建

主题：建全系统唯一 LLM 业务入口 `meteredLlmCall` 的**计量契约 + 计量逻辑 + mock 自测**。真相源 llm-gateway-spec §8 + quota-billing §1 + context-orchestrator §3.1（TaskKind）。路由/重试/五层兜底/SSE 流式属 A.12，不在本任务。

动手前对齐（6 gap 决策）：G1 三列全补（llm_usage_events 补 call_id/task_id/is_byok，commit `4ef2c7a` 地基先行）/ G2 taskKind 收紧 string→TaskKind / G3 microunits 用 `number`（§1.5.1 安全区间）/ G4 TokenUsage 补 cache_creation / G5 context_capacity 仅随 result 返回**不入 ledger** / G6 命名按 A.03。

落地（commit `a275d4c`，主体）：

- **shared**：`TaskKindSchema` 单源——形状是「6 固定值 + `extension_${string}` 模板字面量」联合，故 `z.union([z.enum(6 固定), z.custom 校验 extension_ 前缀])`，**不能裸 z.enum**（穷举不了模板字面量）；`z.infer` 出来正好等于 spec 联合类型。
- **新建 `@narrative-maestro/llm` 包**（packages/llm，依赖 core+shared+zod，已进 workspace + 根 deps）：
  - `cost.ts`：token 计费系数表（input×1/output×1/cacheHit×0.1 仅 DeepSeek/cacheCreation×1）+ `computeCostMicrounits`（**公式在 src，模型单价是注入配置**，A.12 供正式价；缺登记抛 `UnknownModelPricingError`）；cache 类 token 走 inputPerToken，末尾 `Math.round` 取整微元。
  - `metered-call.ts`：`meteredLlmCall`「先用后记账」——①归因校验（chapterId 非空⟹projectId 非空，章节成本必须能归项目）②调 provider（**事务外**，不能持 PG 事务等 LLM 返回）③算成本（失败/partial 的已耗 token 照计）④**短 tenant 事务**原子写 usage event + user/project 双 bucket ⑤写失败抛 `MeteringWriteError` 阻断业务（「用了但没记账」绝不允许）。不参与业务幂等 UoW，形态对应 contract §7.3。
  - `mock-provider.ts`：注入式确定性 `MockLlmProvider`（responder 回调，测试 + 本地无 key 开发共用）。
- **tests/llm/metered-call.test.ts**（仓库第 2 个测试套）：内存 UsageRepository + withTenantTransaction 替身，5 条——成功记账（手算 cost=5040 核对 + 双 bucket）/ 失败也记账（status=failed，input token 仍计入）/ 归因拒绝（不调 provider 不写流水）/ 跨月分桶（注入时钟跨月，periodMonth 不混）/ 记账写失败阻断（抛 MeteringWriteError）。

事务边界判定（动手前读 contract §7 定死）：LLM 是慢网络调用，**不能**夹在 PG 事务里；故 meteredLlmCall 调完 provider 再开自己的短事务记账，等价 §7.3「外部副作用夹在短事务之间」。provider.call 若抛传输层异常（无 usage/callId）直接上抛，由 A.12 重试/兜底接管。

A.04 留作下游（非本任务阻塞）：真实 PG UsageRepository（A.05）、DeepSeek/Kimi/GLM provider adapter + 路由 + 正式单价表（A.12）。

坑点（沉淀）：

- 新增 workspace 包：除 packages/llm/package.json 外，**根 package.json deps 也要加 `@narrative-maestro/llm: workspace:*`** 否则根 vitest 解析不到；改完跑 `pnpm install` 重链。
- 模板字面量类型（`extension_${string}`）做 zod 校验只能 `z.union([z.enum, z.custom<T>(fn)])`，z.custom 的类型参数固定 T、运行时跑 fn，二者缺一不可。
- `z.object().strict()` 同前坑：prettier 会重排多行；新文件 format:check 先红，`prettier --write` 一把过。

收尾：`pnpm verify` 全绿（check:docs/format/typecheck/lint + 9 tests，含本任务 5 条）；commit `4ef2c7a`(G1 地基) + `a275d4c`(主体) 推 dev，CI（含真 PG）全绿。dev 领先 main 待新一轮 dev→main PR。

**核对 DoD + 强校验下沉（同日续）**：用户让核对 AXMI-33 是否完整交付——逐条比对验收清单发现一处不忠：DoD 点名 `partial_failed` 单测，我原写成 `failed`，已改真 `partial_failed`（commit `d813754`）。读 `get_issue` 通、`save_issue` 重试通——AXMI-33 置 **In Progress** + 贴 DoD 勾稽证据评论（SSE 写随机拒，重试 1 次过）。随后用户拍板「把 `chapter ∈ project` 强校验也下沉到计量层」：

- 做法（commit `7c3c181`）：新增**注入式** `ResolveChapterProjectId` 钩子（返回章节实属 projectId / 不可见返回 null）；`assertChapterAttribution` 在**调 provider 之前 fail-fast**——结构性（chapterId⟹projectId）+ 强校验（解析 project 须等于归因 project；跨项目/不可见/缺钩子一律 `AttributionError`，不调用不写流水）。
- **关键分层洞察**：计量层**拥有不变量**（比对逻辑），但把 chapter→project 的 **DB 查询委托注入方**（chapter-service 持 repo），`meteredLlmCall` 仍 DB 无关——既满足「强校验在计量层」又不破 DB 无关。校验放调用前是为**跨项目归因 fail-fast 省一次 LLM 调用**。
- 单测 5→**8**（归因拆 结构空/跨项目/不可见/缺钩子 4 条）；真相源 `llm-gateway-spec §8.1.1` 补「成本归因校验（调用前 fail-fast）」。`pnpm verify` 全绿（12 tests），CI 全绿。
- 遗留：给 AXMI-33 的「强校验下沉」跟进评论 SSE 连续拒未贴，待 MCP 缓过来补；dev 领先 main 5 提交待 dev→main PR。

### 2026-06-05 | RLS 超级用户绕过风险审查

主题：按用户要求审查当前设计/实现里是否存在「超级用户绕过 RLS」地雷。

结论：

- **存在 P1 配置地雷**：dev compose 的 `POSTGRES_USER=narrative` 是数据库初始化用户，按 PostgreSQL 官方镜像语义会成为超级用户；`.env.example` 的 `DATABASE_URL` 也直接使用该用户。若后续 API/worker 复用这个 URL，PostgreSQL 超级用户会绕过 RLS，`FORCE ROW LEVEL SECURITY` 也挡不住超级用户。
- 设计文档本身已经写清 `app_user/app_worker/app_migrator/app_maintenance` 四类 role 边界，并禁止普通业务使用 `BYPASSRLS`；migration 也对业务表启用了 `ENABLE + FORCE ROW LEVEL SECURITY`。
- 当前代码仍是事务/Repository interface 骨架，尚无真实 PG pool / Drizzle transaction 实现，因此没有发现普通业务代码已经实际调用系统事务绕过 RLS。

遗留 / 下一步：

- A.05 落 PG 实现前，需先补 role/bootstrap migration 或 init SQL：普通 API URL 必须是 `NOSUPERUSER NOBYPASSRLS` 的 `app_user`，系统/bootstrap URL 必须单独命名和注入。
- `db-check` / CI 真 PG 测试需要增加 `current_user`、`rolsuper`、`rolbypassrls`、跨租户 SELECT/INSERT 拒绝断言，避免以后把超级用户 URL 接进业务池。

### 2026-06-05 | A.05-1 双角色 RLS 地基落地（AXMI-35 子任务 1/5）

主题：把上一条「RLS 超级用户绕过审查」的遗留项变成代码——物理双角色 + 启动硬断言，闭掉「业务连接绕过 RLS」的口子。

完成内容（commit `5367cbc`，dev）：

- **migration 0001**：建 `app_user`(NOSUPERUSER NOBYPASSRLS 业务池) + `system_role`(NOSUPERUSER BYPASSRLS 系统池)；按表精确 GRANT（append-only 的 event_store/llm_usage_events 只授 SELECT/INSERT）+ ALTER DEFAULT PRIVILEGES；CREATE 包 DO 块幂等、安全属性用 ALTER ROLE 强制；down.sql 对称回收（撤默认权限解 pg_default_acl 依赖后 DROP ROLE）。
- **scripts**：`db-roles.sh` 从环境变量注入 LOGIN+密码（密码不入 migration SQL，psql `:'pw'` 安全引用）；`db-check.sh` 加角色属性硬断言（不符 RAISE EXCEPTION→CI 红）；CI database job 每次 `db:migrate` 后接 `db:roles`。
- **packages/core/src/db**：`client.ts` 双池 + `createDbClient` 启动硬断言（业务池须 NOBYPASSRLS、系统池须 BYPASSRLS，不符拒启动）；`env.ts` 用 zod 统一校验 APP/SYSTEM_DATABASE_URL；`raw-sql.ts` 用 `set_config(...,is_local=true)` 实现 SET LOCAL 白名单（bind 参数防注入）。
- **证据**：`pnpm verify` 全绿（21 tests，含本任务 9 条角色断言/env 校验单测）；真 PG 跑 rollback→migrate→roles→check 两轮往返全 exit=0、断言 NOTICE 通过、rollback 后残留角色数=0；app_user(f/f) 与 system_role(f/t) 用 `.env` 凭据**真登录**、属性正是 client.ts 启动断言期望值。

踩坑：

- **PG16 `system_user` 是保留关键字**（`pg_get_keywords` 返回 R），作裸标识符 `CREATE ROLE system_user` 直接语法错误，`app_user` 不撞。→ 改名 `system_role`（不和保留字硬刚，比双引号稳），known-issues 留档。
- 本地 `.env` 是旧文件无新变量（CI 从 `.env.example` 新拷无此问题）→ `cp .env.example .env` 重生成。
- Edit 前必须用 Read 工具读过（Bash cat 读的不算）——db-check.sh / .env.example / progress.md 各踩一次。

遗留 / 下一步：

- 本地 dev 领先 origin/dev 1 提交（`5367cbc`），**未推**（CI database job 在 push 触发，会在干净 ubuntu PG 重证一遍）。
- A.05 余下 4 子任务：#9 Drizzle `schema.ts` + 枚举一致性测试 / #10 事务 helper PG 实现（`withTenantTransaction` set_config + `withSystemTransaction`）/ #11 PG Repository ×6 / #12 真 PG 集成测试矩阵（跨租户 SELECT/INSERT 拒绝 + append-only + 幂等 4 态 + handler 不 import db）。
- AXMI-35 整体 Done 待 5 子任务全闭环；Linear 评论待累积（SSE 写仍偶发拒）。

### 2026-06-06 | A.05-2 Drizzle schema 镜像 + 三方枚举一致性测试（AXMI-35 子任务 2/5）

主题：把 migration 0001 翻成 Drizzle 类型化 schema（供 A.05-4 Repository 写带类型查询），并补 migration 第 9 行注释点名的「防跨层漂移」测试。

完成内容（随本次 A.05-2 提交，dev）：

- `schema.ts`：migration 0001 的查询层镜像——9 个 pgEnum + users + 9 张业务表（自引用 event_store.cause_event_id 用 `AnyPgColumn` 标注 / email 用 citext customType / microunits 用 `bigint mode:number`）。**不复刻**索引 / CHECK / RLS（migration 仍是唯一真相源）、**不含** auth adapter 表（accounts/sessions/verification_tokens 归 NextAuth 层）。schema.ts 刻意不进 core 公共 index——它是查询层内部件，apps 仍只碰 service/repo。
- `schema-enum-consistency.test.ts`：运行时读 migration .sql 正则抽 `CREATE TYPE` 取值，三方比对 `Drizzle pgEnum.enumValues == migration == 契约 zod options`（顺序敏感）；5 个枚举有契约对应方（project*status/guidance_level/chapter_status/draft_substate/currency_code），4 个内部枚举仅 Drizzle==migration；另加 operation_type 长度(1..64)+scope 文法(`^[a-z]a-z0-9*.]\*$`) 校验。28 测试。
- core 加 `drizzle-orm` 依赖（避免 phantom dep）。

证据：`pnpm verify` 全绿（49 tests，新增 28 条）。

设计取舍：枚举比对顺序敏感（PG enum 有序，降级/迁移可能依赖序）用 `toEqual` 而非 set；`DraftSubstateSchema` 是 `z.enum(...).nullable()` 取 options 须先 `.unwrap()`；测试白盒以相对路径 reach 进 core 内部 schema（不走包边界，是「core 内部一致性」测试的恰当形态）。

遗留 / 下一步：余 #10 事务 helper PG 实现（`withTenantTransaction` set_config + `withSystemTransaction`）/ #11 PG Repository ×6 / #12 真 PG 集成测试矩阵。

### 2026-06-06 | A.05-3 事务 helper PG 实现（AXMI-35 子任务 3/5）

主题：实现 `withTenantTransaction` / `withSystemTransaction`，把「进事务 → 注 RLS 上下文 → 建 Repository → 提交/回滚」串起来。

完成内容（随本次 A.05-3 提交，dev）：

- `transaction.ts` 加 `createPgTransactions(deps)`：用 Drizzle `db.transaction` 跑事务（**保证一个事务内所有查询同连接**——这是 `set_config(is_local=true)` 与后续查询同连接、RLS 真生效的前提）。业务池跑 `withTenantTransaction`（进事务先 `setTenantSession` 注 `app.tenant_id/app.user_id`），系统池跑 `withSystemTransaction`（BYPASSRLS，不设 tenant 上下文）。Repository 工厂 `buildTenantDb`/`buildSystemDb` **注入式**（实现留 #11），`DbTransaction` 类型从 `db.transaction` 回调参数提取。
- `raw-sql.ts`：`setTenantSession` 从 postgres.js Sql 改为 **Drizzle 执行器**（新增 `SqlExecutor` 最小接口 `{ execute(SQL) }`，Drizzle db / 事务都满足），`set_config` 仍用 `${}` bind 参数防注入；保留 UUID 兜底。
- `raw-sql.test.ts`：3 条单测（合法 ctx 发一次 set_config / 非法 tenantId、userId 抛错且不发查询）。

证据：`pnpm verify` 全绿（52 tests，新增 3 条）。**为什么选 Drizzle `db.transaction` 而非 postgres.js `sql.begin`**：后者返回类型是 `Promise<UnwrapPromiseArray<T>>`，对泛型 T 无法干净赋给 `Promise<T>`（要么 `as` 断言违规、要么类型炸），Drizzle 的 `transaction<T>` 直接 `Promise<T>` 干净。

遗留 / 下一步：`createPgTransactions` 的**真事务 RLS 行为**（set_config 真生效、跨租户真隔离）放 #12 集成矩阵验证（需真 PG + 种子数据 + test:db 门控，不能进默认跑在无 PG quality job 的 `tests/`）；余 #11 PG Repository ×6 / #12 集成矩阵。

### 2026-06-06 | A.05-4 PG Repository 实现（AXMI-35 子任务 4/5，代码完成待 #12 验证）

主题：把 6 个 Repository 接口（A.03 定义）落成真实 Drizzle PG 实现 + 工厂，注入给 A.05-3 的 `createPgTransactions`。

完成内容（随本次 A.05-4 提交，dev）：

- **createUuidV7**（落 `packages/shared/src/id.ts`，同构）：Web Crypto + DataView 实现 UUIDv7（48 位时间戳 + version7 + variant），服务端 repo（event/usage 行 id）与客户端灵感离线 id 共用；不引 node:crypto，前端可用。3 单测（过 UuidSchema / version=7 / 唯一 / 时间有序）。实测 zod 3.25 `.uuid()` 接受 v7。
- **6 个 PG Repository**（`repositories/pg/`）：project（keyset 分页 + 软删 + metadata patch）/ chapter（三类乐观锁：status revision / draft_revision / publish 三锁原子 UPDATE）/ usage（append-only 插入 + 月桶 upsert）/ eventstore（`pg_advisory_xact_lock` 串行化 + MAX+1 分配 stream_revision）/ idempotency（`SELECT FOR UPDATE` 行锁 + processing/replay/conflict/重入 状态机）/ tenant（join 查 owner membership + bootstrap 建 tenant+member）。
- **工厂** `buildTenantDb`/`buildSystemDb`（`repositories/pg/index.ts`）装配 repo，从 core index 导出供 app 注入 `createPgTransactions`。
- 辅助：`cursor.ts`（base64url keyset 游标 + toPage）/ `mappers.ts`（3 处「DB 列宽于 domain」窄化：event actorType/entityRef、idempotency operationType、usage taskKind，用 zod parse / 类型守卫不用 as）/ `errors.ts`（saveDraft 冲突错误）。

关键技术点 / 踩坑：

- **Drizzle `onConflictDoUpdate.target` 不接受 SQL 表达式** → `quota_monthly_buckets` 的 coalesce 表达式唯一索引无法用 builder 匹配，改**受控原始 sql upsert（参数化）+ 之后 Drizzle typed SELECT 取回**（避免 RETURNING 的 snake_case 手动映射）。
- **多数表 `$inferSelect` 与 domain record 结构相容**（schema 列名 camelCase 镜像 domain），repo 直接返回行；仅 3 处列可空性/类型宽于 domain 需窄化映射。
- event_store `payload` schema $type 从 `Record` 改 `unknown`（payload 按 kind 各异，写入前 service 用 zod 校验）。
- `TenantDbFactory` 去掉 ctx 参（RLS 上下文已由 set_config 注入会话，Insert 入参自带 tenantId）。

证据：`pnpm verify` 全绿（55 tests，新增 createUuidV7 3 条）；类型/lint 全过。**但 600 行 repo 尚未跑过真 SQL**——advisory lock 分配 revision、upsert 表达式索引匹配、FOR UPDATE 状态机这些 typecheck 抓不到的，留 **#12 真 PG 集成矩阵**验证。按「无证据不勾 Done」规则，#11 代码已提交但任务保持 in_progress 至 #12 通过。

遗留 / 下一步：#12 真 PG 集成测试矩阵（§11 十项 + 验证本任务 6 repo 的真实行为 + #10 跨租户真隔离）。

### 2026-06-07 | A.05-5 真 PG 集成测试矩阵（AXMI-35 子任务 5/5，A.05 收官）

主题：用真 docker PG 验证 A.05-1/-3/-4 的运行时行为，闭合「无证据不勾 Done」——给前面只过了 typecheck 的 600 行 repo 补真 SQL 证据。

完成内容（commit 待填，dev）：

- **门控 harness**：新 `vitest.db.config.ts`（只收 `tests/db-integration/**`）+ 默认 `vitest.config.ts` 加 exclude（使无 PG 的 CI quality job 不会跑到）+ `scripts/test-db.sh`（source .env 后跑 db 配置）+ `pnpm test:db` 脚本 + tsconfig include 补 `vitest.db.config.ts`。CI database job 在 migrate+roles 后接 `pnpm test:db`。
- **9 用例矩阵**（`tests/db-integration/repositories.test.ts`，自隔离：每例用 createUuidV7 造全新 tenant/user/project，无需 truncate）：
  - RLS：本租户插入/读回 ✓ / 跨租户裸 ID 读返回 null ✓ / 插他租户 tenant_id 被 RLS WITH CHECK 拒 ✓ / 双角色属性运行时复核（app NOBYPASSRLS、system BYPASSRLS）✓
  - Repository 行为：llm_usage_events UPDATE 被 append-only 触发器拒（系统池有授权也拒）✓ / eventstore 同 stream 连续 append 分配 revision **[1,2,3]**（advisory lock + MAX+1）✓ / upsertMonthlyBucket 同 key 二次累加 100→200/cost 300（**coalesce 表达式索引 upsert**）✓ / 幂等状态机 started→in_progress→conflict→replay_success ✓ / findOwnerTenantByUser 返回 bootstrap tenant ✓

证据：**`pnpm test:db` 9/9 全过**（真 docker PG）；`pnpm verify` 55 tests 全绿（默认套件正确排除 db-integration）；build ✓。typecheck 抓不到的运行时点（advisory revision 分配、表达式索引 upsert、FOR UPDATE 状态机、RLS 真隔离、append-only 触发器）全部跑通，**A.05-4 的 600 行 repo 零运行时 bug**。

收官：A.05（AXMI-35）5 子任务全闭环——#8 双角色地基 / #9 Drizzle schema + 三方枚举 / #10 事务 helper / #11 PG Repository ×6 / #12 真 PG 矩阵。#11 + #12 一并勾 Done。
下一步：A.05 整体进 dev→main PR 时机；并行入口 A.06（AXMI-34 Hono 管线）/ A.07（service facade）/ provider adapter A.12。

### 2026-06-08 | code review（max effort）P0 两处 PG 行为修复

主题：对 A.04+A.05（`main...dev`）做 max effort code review（9 finder 角度 + 对抗验证 + 缺口 sweep），落地两个必修 P0 数据完整性 bug。

完成内容（dev）：

- **Bug #1 事件回放乱序**（`pg/eventstore-repository.ts`）：`list` 排序 `created_at DESC, event_id DESC` → `created_at DESC, stream_revision DESC, event_id DESC`。根因：同事务多条同 stream 事件 `created_at` 全等（PG `now()` 取事务开始时刻），退化到随机的 UUIDv7 低位 `event_id` 定序；改用单调分配的 `stream_revision` 做确定性次级键。不改「最近 N 条」语义。
- **Bug #2 草稿诈尸**（`pg/chapter-repository.ts`）：`publishGitRef` 同条 UPDATE 加 `draft_revision = draft_revision + 1`。根因：发布清空 `draft_content_temp` 但不推进草稿乐观锁，发布前在途 saveDraft（持旧 `draft_revision`）落地仍命中锁、把旧草稿写回（lost update）。自增使在途旧请求命中 `DraftRevisionConflictError`。
- **契约真相源**：`repository-and-transaction-contract.md §6.3`（publishGitRef 推进 `draft_revision` 硬约束）+ §6.5（list 排序约束）补齐。
- **回归测试**（+2，`tests/db-integration/repositories.test.ts`，11/11 真 PG 全过）：eventstore list 同事务 3 条断言 `created_at` 全等 + 返回 `[3,2,1]`；publish 后用旧 `expectedDraftRevision` saveDraft 断言抛冲突 + 草稿未写回。

证据：`pnpm test:db` 11/11（真 docker PG）；`pnpm verify` 五项全绿（55 单元测试）。根因 + 处理 + 预防已追加 `codex-rules/known-issues.md`（2 条）。

遗留 / 下一步：review 标记的 **P1**（period_month 用户时区分桶 / event_store + chapter_versions append-only 触发器缺失 / cost.ts 缓存 token 重复计费契约歧义 / buildSystemDb 暴露业务仓库给 BYPASSRLS 系统池）待用户确认后处理；P2/P3/清理项见 review 输出。

### 2026-06-08 | code review P1 四项全修（每项单独提交）

主题：承接同日 P0 修复，把 review 标记的 4 个 P1 逐项闭环，每项单独提交 + 真 PG / 单元验证。

完成内容（dev，4 commit）：

- **② append-only 触发器补齐**（`3b0c437`）：抽通用 `prevent_append_only_mutation()` 挂 llm_usage_events + event_store + chapter_versions 三张「永不删除」表（原仅第一张有），修 migration 假注释（曾谎称 event_store 受保护），契约 §6.5 补 GRANT + 触发器双防线说明；回归测试证系统池（BYPASSRLS）改 / 删后两表均被拒。
- **③ 计量 token 不相交契约**（`5dae676`）：cost.ts 按 input×1.0 + cacheHit×0.1 + cacheCreation×1.0 三笔独立线项相加，隐含三者不相交；契约 `TokenUsage.inputTokens` 须为 cache-miss 部分（DeepSeek `prompt_cache_miss_tokens`），防 A.12 adapter 误填总量重复计费；contract.ts / cost.ts / quota-billing.md §2 三处注释。
- **① period_month 用户时区分桶**（`252cd26`）：`resolvePeriodMonth` 从 UTC 改用 `Intl` 按 user.timezone 投影取年月（缺陷：默认 UTC+8 每月初 8h 错配上月桶，违 quota-billing §3）；deps 注入 `resolveUserTimezone` 钩子（同构 `resolveChapterProjectId`），缺省 / 脏时区回退 `Asia/Shanghai`；llm-gateway-spec §8.1.2 补说明 + 2 跨时区测试。
- **④ SystemDb 收窄**（`2d51e25`）：从 `{tenants, projects, chapters}` 收窄到 `{tenants}`，业务写入经 BYPASSRLS 系统池绕 RLS 从注释纪律升级为**类型层不可达**（grep 证 `sys.projects` / `sys.chapters` 零调用方）；契约 §5.3 补说明。

证据：每项提交前 `pnpm verify` 五项全绿；②④ 另跑 `pnpm test:db` 12/12（含新增系统池删审计表被拒用例）；①③ 单元 57 全绿。

收尾：本轮 code review（P0 2 项 + P1 4 项）全部闭环，**6 commit 在 dev（未推 origin）**。遗留 P2/P3/清理项（见 review 输出，如 eventstore append/list 索引、`reclaim` 按 PK、`UUID_RE` 复用 shared、bigint `mode:'number'` 等）优先级低，可随后续相关任务顺带。下一步：dev→main PR 时机 / A.06 主线。

### 2026-06-08 | code review 剩余项清理（#7–#14，4 commit）

主题：把 review top-15 里 P0/P1 之外的剩余 9 项逐组处理，每组单独提交 + 真 PG / 单元验证。

完成内容（dev，4 commit）：

- **eventstore 自洽 #8/#10**（`6d36dc9`）：EventStoreFilter 加 `streamId?` 让 append 自定义 streamId override 有查询入口（否则 entityRef 派生名查不到）；toEventStoreRecord 用 zod 校验 `entity_ref {kind,id}` 形状（畸形 jsonb 读取即抛）。
- **#7 FK RESTRICT**（`73829e9`）：`llm_usage_events.tenant_id` CASCADE→RESTRICT，消除与 append-only 触发器矛盾、与 event_store/chapter_versions 审计表一致。
- **清理 #13/#14**（`3ed47aa`）：raw-sql 复用 shared `UuidSchema`（删手写 UUID_RE，实测 `z.uuid()` 宽松等价）；idempotency `reclaim` 改按主键更新（省 4 列复合 where）。
- **覆盖测试 #11/#12**（`a3dacaf`）：新 `schema-guards.test.ts`——Drizzle 列名/可空 vs 真 PG `information_schema` 对比 + 带 tenant_id 表 FORCE RLS+policy 的 `pg_catalog` 断言；schema.ts 头注释去 over-claim。

证据：每组 `pnpm verify` 全绿；②④ 涉 PG 的走 rollback+migrate+`test:db`；最终 `test:db` **27/27**（repositories 16 + schema-guards 11）。

**不改 / 跳过（带理由）**：

- **#9** eventstore advisory-lock / MAX 不含 project_id——符合 `eventstore-spec §9.1` 明确设计（stream_id 内嵌全局唯一 entity uuid），加 project_id 反而偏离真相源。
- **#15** upsert RETURNING（review 自承 tradeoff，引入手动 snake_case 映射）/ **bigint mode:'number'**（改 mode 类型传染大、¥ 上限下不可达）/ 纯效率项（串行 awaits、缺索引、`providerCostMultiplier` dead option）——非 bug，留后续性能任务。
- **B3** down 删 citext/age——`DROP EXTENSION age` 动 ag_catalog 有 rollback 炸裂风险，review 自承 harmless，跳过。

收尾：本轮 code review 全 15 项处理完毕（P0/P1 共 6 修 + 本轮 7 修 + #9/#15 等明示跳过）。dev 共 **10 commit 未推 origin**。下一步：dev→main PR 时机 / A.06 主线。

### 2026-06-09 | Agent 内层运行范式：任务内受控自驱 ReAct 设计落盘

主题：将 Director / Writer / Reviewer / GraphBuilder 的内层执行从固定少轮工具调用，升级为“任务内受控自驱 ReAct loop”，减少用户微操，同时保留状态机、权限、预算和熔断边界。

完成内容：

- `docs/architecture.md`：在 Agent 层与 §8.7 明确核心 Agent 的内层运行范式：Agent 可在单个 `task_id` 内自主决定工具调用次数与顺序，但必须受 Agent Runtime、Tool Registry、Layer B、预算、无新增信息停止与熔断约束；跨任务仍完全无状态。
- `docs/backend/services/context-orchestrator-spec.md`：补 `AgentNextAction` / `AgentStopReason` 契约，扩展 Layer B 为受控自驱 ReAct loop 的 live context 治理层，增加无新增信息停止条件。
- `docs/backend/services/agent-tools-spec.md`：补 Agent Runtime 自驱循环授权顺序，明确 Tool Registry 管“能不能调工具”，Runtime 管“这一轮还能不能继续”，Layer B 管 tool_result 如何留在上下文。
- `director-spec.md` / `writer-spec.md` / `reviewer-spec.md` / `graphbuilder-spec.md`：分别补充各自可自驱的场景、停止条件和越权红线。

验证：文档级变更，未运行代码测试；已用 `rg` 与 `git diff` 检查新术语、引用与旧冲突文案。未新增 / 修改 PlantUML 图，因此无图编译需求。

遗留：后续实现 Agent Runtime 时，需要把 `AgentNextAction` / `AgentStopReason` 落成 shared schema，并在 tool call 日志、EventStore 事件与 Runtime 熔断处理中对齐。

### 2026-06-09 | codex review 补 2 修（承接 2026-06-08 code review）

codex 在已推 dev 上扫出 2 个问题，核对真相源后均成立，逐个修（各一 commit）：

- **P1 Reviewer textual 维度漂移**（`bd711db`）：`ReviewReportSummary`(round=textual) 的 dimension 写成 `style|pacing|consistency_textual`，但 `reviewer-spec.md:225-227` 明确 textual 轮 = `style|character_behavior|consistency_textual`（pacing 属 structural 轮）。后果：Reviewer 产出 character_behavior issue 时 wire zod enum 拒绝 → 审核报告无法落地。改 wire `chapters.ts` + 契约 `m1-api-contract.md`。
- **P2 publishGitRef 主 revision 外泄**（`9307c6d`）：实现 `revision: input.newRevision`（caller 传），但真相源 `eventstore-spec.md:353` / `editor-and-author-mode.md:26` 要求 `revision++`，且同文件 `updateChapterStatus` 早已内部 `revision+1`。去 `ChapterPublishInput.newRevision` 改内部自增，消除跳号 / 回写同版本 / 污染 EventStore before-after 证据链风险（延续本轮 #2 草稿锁内部自增的同一哲学）。契约 §6.3 同步 + 测试加 `revision` 自增断言。

证据：`test:db` 27/27 + `verify` 全绿。两者均非本轮 code review 引入（早期 wire DTO + 既有 publishGitRef 设计），codex 扫全分支才暴露。
状态：2026-06-08 的 code review **11 commit 已推 origin/dev**；本 2 修（`bd711db` / `9307c6d`）待推。

### 2026-06-09 | A.06 Hono 请求管线骨架（AXMI-34）

主题：把 API「系统调用边界」封死——错误码 / trace / 日志契约 + AppError + 全局 onError + envelope，为 A.07 / A.08 复用打底。基础设施层（2 PD），不含业务 endpoint。

完成内容（dev `18942ca`，未推）：

- **决策**（用户确认）：logger 用 pino（成熟库）；auth-boundary / csrf 纯占位留 A.10。
- **AppError**（`apps/api/src/lib/app-error.ts`）：在 shared 错误码 ABI 之上建行为，httpStatus 默认取 `ERROR_HTTP_STATUS[code]`；`ConflictError` 带 current 快照（去泛型，current: unknown）；logMessage 仅落日志不进响应。
- **pino logger**（`lib/logger.ts`）：结构化 JSON 一行一事件（ts / level / event / request_id / trace_id），redact 脱敏；`request-context` middleware 生成 request_id（UUIDv7）+ trace_id（X-Trace-Id 优先 / 兜底）+ logger child，打 api.request_started / completed。
- **全局 onError**（`middleware/error-handler.ts`）：AppError → `{error_code,params,request_id,trace_id}`(+409 current) + httpStatus；未预期 → system.unknown 500，日志记 stack 但响应不泄露内部。
- **envelope helper**（`lib/response.ts`）：ok / okList（§1.4）；`app.ts` 固定 §4.1 管线顺序，/healthz 保持裸。
- 契约 §4.3 落地说明 + 7 个 mock 测试（Hono `app.request()` 内存打：envelope / 错误码映射 / 409 current / 未预期脱敏 / trace 优先）。

踩坑：

- tests/ 直接 `import 'hono'` resolve 失败（pnpm 不 hoist，hono 只在 apps/api/node_modules）→ 加 hono 到**根 devDependencies**（测试基础设施依赖）。
- `expect.stringMatching` 返回 any 触发 no-unsafe-assignment → 改 `JSON.stringify` + 正则验 UUID 字段（无 stringMatching / as / 新依赖）。
- onError 日志 obj 里的 `message` 字段与 pino messageKey 撞（重复 JSON key）→ message 只由 msg 参数承载。

证据：`pnpm verify` 五项全绿（64 tests，新增 A.06 7 条）。下游 A.07 service facade / A.08 业务 endpoint 复用本管线。

### 2026-06-09 | A.07 service-facade 幂等 UoW（withIdempotentUnitOfWork + request_hash）

主题：落地 A.08 endpoint 复用的地基——统一幂等 + Unit of Work 编排 helper，把 begin/replay/conflict/in_progress 判定 + markSucceeded/Failed 状态机收敛到一处，N 个 service 不再各抄一遍幂等样板。纯 PG 路径（不依赖 Gitea）；跨存储 project.create / chapter.publish 完整实现留 A.11 后。

⚠️ 动手前澄清两处真相源冲突（用户拍板 + Codex 复核）：

- **编号漂移**：memory + contract §4.3 + 我上轮收尾话称「A.07 = service facade」，但 implementation-plan §4.1 字面把 A.07 编号给了 NextAuth/Auth.js，service facade 实为 A.08 组成部分、无独立编号。用户确认先推 service-facade/UoW（口头仍叫 A.07）；修正我上轮 📌 的自相矛盾，并在 plan 标注编号现实。
- **replay 一致性定义（Codex 关键修正）**：原「逐字节相同 replay」不严谨——`ok()` 每次从当次请求生成新 `meta.request_id/trace_id`。改为 **业务 payload + status 语义一致，meta 用当次 replay 请求**；幂等表只存资源快照 + status + error_code，**不存完整 HTTP envelope**。同步修 records.ts:179 / m1-api-contract:107 / contract §6.6 措辞。

完成内容（core 代码 + 真相源对齐 + 测试）：

- **三事务编排**（`services/idempotent-uow.ts`）：tx1 `begin` 独立提交（processing/失败终态在业务回滚后存活）→ tx2 业务写 + `append` + `markSucceeded` 同事务原子 → tx3 业务抛错另起事务 `markFailedFinal`(DomainError final) / `markFailedRetryable`(未预期)。tx3 best-effort，经 `onBackgroundError` 上报后吞次级失败，不掩盖原始业务错误。
- **返回 `IdempotentOutcome<T>`**（`db/transaction.ts` 精化类型）：`{replayed:false,result}` 首次 ｜ `{replayed:true,responseStatus,responseBody}` 重放；in_progress/conflict/未预期 → throw。opts 加 successStatus/resourceType/resourceId/`toSnapshot`（A.08 注入 domain→wire 序列化器，core 不 import wire DTO）。
- **computeRequestHash**（`services/request-hash.ts`）：sha256(op + canonical_json)，递归按 key 升序（字段顺序无关）、数组保序，node:crypto。
- **DomainError**（`errors.ts`）：core 域错误携 shared ErrorCode + params + httpStatus + idempotencyFinal；apps/api 边界映射成 AppError。`IdempotencyInProgress/ConflictError` 子类。
- 测试：request-hash 8 单元（进 verify）+ idempotent-uow 真 PG 5 矩阵（首次+重放 / conflict / in_progress / failed_final 重放 / failed_retryable 重执行）。

踩坑：

- `typeof value` 存进变量后 TS 不回头收窄 value，逼出 `as` 断言 → 改直接 `typeof value === ...` 就地收窄，消 `as`。
- 测试里 `async () => { throw }` 触发 `require-await`（无 await）→ 改 `() => Promise.reject(err)`。

证据：`pnpm verify`（72 单元，新增 8 request-hash）+ `pnpm test:db` 32 集成（新增 UoW 5/5）全绿。下游 A.08 endpoint 注入 wire mapper 消费本 helper。
状态：A.06（`18942ca`/`a771879`/`409bca2`）已在 origin/dev；本 A.07 待提交。

### 2026-06-09 | A.08 切片 1：Project/Chapter 核心 service 层（纯 PG，端口注入 Gitea）

主题：在 A.07 UoW helper + A.05 PG repo 之上建 Project/Chapter 业务 service 层。完整 A.08（HTTP API + 同步建仓 + session 推 TenantContext）依赖 A.07-字面（Auth.js）+ A.11（Gitea client），二者未就绪 → 切片：本轮只交付**完全不被上游阻塞、能独立真 PG 出证据**的核心 service 层；Hono 路由 + dev-auth 缝 + `DomainError→AppError` translator 顺延 Auth.js 后（用户选「甲方案：核心优先」，且 service 层是永久层、非返工的两遍）。

完成内容：

- **ProjectService**（`services/project-service.ts`，工厂 `createProjectService(deps)`）：createProject(UoW→`IdempotentOutcome`) / listProjects / getProject / patchProject / deleteProject。
- **ChapterService**（`services/chapter-service.ts`）：createChapter(UoW) / getChapter / listChapters；**publish 顺延 A.11**（需 Gitea commit，interface 保留、impl reject）。
- **GitRepoProvisioner 端口**（`services/git-repo-provisioner.ts`）：project.create 建仓注入式，UoW tx2 内先建仓再写 PG（tx1 已提交幂等行，满足 §1.3b「先持久化幂等行再做副作用」）；真实 Gitea = A.11，要求其 createRepo 幂等（孤儿仓重试可重入）。
- **PG repo 唯一冲突映射**：`isUniqueViolation`（23505 + 约束名，兼容 postgres.js 直抛 / Drizzle cause 包裹）；insertProject / insertChapter 命中 title / number 唯一索引 → `RepositoryConflictError(code)` → service 转 `DomainError(final)` → UoW markFailedFinal（同 key+hash 重放原 409）。
- **签名演进**：service 写方法从 `Promise<Record>`（A.03 stub）改为 `Promise<IdempotentOutcome>`；契约 §8 同步（+顺延项标注 publish→A.11 / ensureDefaultTenant→A.07-字面 / 路由+translator→Auth.js 后）；axmi32 契约 demo 测试随签名演进更新。
- 读校验 tenant：get* 命中 null / 软删 / 跨租户 → `*.not_found`；listChapters 先校验 project 属租户（跨租户 404 而非空列表）。PATCH / DELETE 无 Idempotency-Key → 不走 UoW，直接 withTenantTransaction + append。

踩坑：

- service 外层方法用**非 async**（直接 return 事务 helper 的 promise），async 逻辑放回调内 → 规避本项目启用的 `require-await`。
- `prefer-optional-chain`：`x === null || x.y !== null` → 改 `x?.y === null` 正向判定，既过 lint 又让 TS 把 x 收窄为非空。
- 改 ProjectService 签名后 A.03 留的 `axmi32-type-contract.test.ts` 引用旧返回形态炸 → 更新参考 mock（补齐 5 方法 + IdempotentOutcome 解包）；契约测试本就该跟签名走。
- exactOptionalPropertyTypes：分页 `cursor: x ?? undefined` 不允许显式 undefined → guard 收窄成 string 再传。

证据：`pnpm verify` 72 单元 + `pnpm test:db` 44 集成（新增 ProjectService 6 + ChapterService 6）全绿。
状态：本 A.08 切片 1 待提交（dev）。下一步：A.07-字面（Auth.js）/ A.11（Gitea）就绪后接 Hono 路由 + `DomainError→AppError` translator + wire mapper。

### 2026-06-13 | A.07-字面（认证边界 + 默认 tenant bootstrap）— 方案甲：后端自管 session

主题：实现 plan §4.1 字面 A.07（NextAuth/Auth.js 接入边界）。**动手前探查发现假设的 auth 技术栈内部 3 处不一致**：① NextAuth 的 Credentials Provider 技术上不能用数据库 session（强制 JWT），与 migration 已建的 `sessions` 表矛盾；② 依赖 `next-auth@4` + `@auth/drizzle-adapter@1`(v5 适配器) 版本错配；③ next-auth v4 与 Next16 App Router 不搭。用户拍板**方案甲：M1 不跑 NextAuth 运行时，后端自管 session**（读 cookie→查 `sessions` 表→`ensureDefaultTenant`→`TenantContext`；dev-login 写 session 行）。用上 `sessions` 表，真 PG 可测，直接解锁 A.08 路由；NextAuth/OAuth 留 Phase 2（表+cookie 保持兼容）。先改真相源 §1.3a 再编码。

完成内容（三段）：

- **① 真相源**：重写 `m1-api-contract §1.3a`（后端自管 session 全契约：dev-login / cookie `nm.session` / CSRF 双提交 / tenant bootstrap）+ §6 路由表对齐 + plan §4.1 与 contract §8.4 📌 注记。
- **② core/data**：`UserRecord`（domain）+ `sessions` 表加进 Drizzle schema（原注释「归 NextAuth adapter」，方案甲后端自管故纳入）+ `AuthRepository`（findUserByEmail/upsertUserByEmail/createSession/findSessionUser/deleteSession，系统池）挂 `SystemDb` + `AuthService`（`ensureDefaultTenant` 返回 owner `TenantRecord`、唯一索引兜底；`startSession`/`resolveSession`/`endSession`）。真 PG 6 测。
- **③ apps/api**：`config/env.ts`（zod 校验 + 生产硬断言：`NODE_ENV=production` 且 dev 开关开 → 启动失败）+ **组合根 `createApp(deps)`**（注真 PG）+ `auth-boundary` 中间件（cookie→`resolveSession`→挂 `TenantContext`/user/tenant）+ CSRF 双提交中间件 + 路由（dev-login/logout/csrf + `/api/v1/auth/me` 出 `AuthMeResponse`）+ `server.ts` 配置校验失败即 `process.exit(1)`。中间件 6 单测 + 全流程 6 真 PG 测。

关键设计：session cookie `nm.session`（HttpOnly+SameSite=Lax+生产 Secure，值=随机 base64url token，TTL 30 天）；CSRF 双提交（`nm.csrf` cookie + 响应体 token + `X-CSRF-Token` header，中间件比对 header==cookie）；`/api/auth/*` 不经 auth-boundary（登录前无 session）；`ensureDefaultTenant` 返回 `TenantRecord`（`/auth/me` 需 name/plan，`TenantContext` 由 auth-boundary 派生）；组合根是 apps/api 唯一碰 DB 处，A.08 路由再加 project/chapter service。

踩坑：

- NextAuth Credentials + 数据库 session 不成立（强制 JWT），契约 §1.3a 原稿自相矛盾 → 方案甲绕开。
- apps/api 原本没依赖 `@narrative-maestro/core` 与 `zod` → package.json 补 + `pnpm install`。
- `zod` 只在 workspace 包、不在 root → 根目录测试 import 不到 → api-auth 测试改用 `JSON.stringify`+正则取 tenant.id（沿用 api-pipeline 既有手法）。
- `ensureDefaultTenant` 返回类型由 `TenantContext` 改 `TenantRecord`（/auth/me 需 name/plan）→ 连带改 auth-service.test 断言（`.id`/`.ownerUserId`）。
- app.ts 由模块级 `app` 单例改 `createApp(deps)` 工厂 → 现有 `api-healthz` 测试改用 `createApp(占位 service)`；`api-pipeline` 自建 test app 不受影响。

证据：`pnpm verify` 78 单元（新增 auth-middleware 6）+ `pnpm test:db` 56 集成（新增 AuthService 6 + api-auth 全流程 6）全绿。
状态：A.07甲 待提交（dev）。下一步：**A.08 业务路由**（Hono 路由消费 A.08 service + 组合根加 project/chapter service + 注入 wire mapper 作 toSnapshot + `DomainError→AppError` translator + CSRF 现可被真写路由触发）；A.11（Gitea）/ 真 NextAuth+OAuth（Phase 2）另算。

### 2026-06-13 | CI 修复 +「server 启动即连真实 DB」辐射面排查

主题：A.07甲 把 `server.ts` 从「裸 Hono app（不碰 DB）」改成「`createApp` + 组合根 `buildContainer`→`createDbClient`（启动即连双池 + 断言角色）」，DB 从此是启动硬依赖。先修 CI 红，再系统排查这一变化的全部辐射面。

完成内容：

- **CI 红根因 + 修复（commit `ab1d42a`，已推 origin/dev）**：runtime smoke check 在无 PG 的 `quality` job 跑 `pnpm dev` → server 缺 `APP_DATABASE_URL` → ZodError `process.exit(1)` → /healthz 超时。修：① `runtime-dev-check.sh` 启 server 前 source `.env`；② smoke check 从 `quality` 移到有 PG 的 `database` job（migrate+db:roles 之后）；③ `stability.yml` 补 `db:roles`。CI run 27464799907 双 job 绿。
- **辐射面排查（3 面干净）**：① 无 PG 的 quality job 测试——`tests/integration/` 三文件只 import `loadAppConfig`+`createApp`(注 stub)，无一 import container/buildContainer/createDbClient → 不连库 ✓；② `test:db` 连接峰值——`vitest.db.config.ts` `fileParallelism:false` 串行 + 双池 max10 + 7 文件全 `afterAll close` → 峰值≤20 不撞 PG 上限 ✓；③ CI `.env` 来源——database job 第一步 dev:services(dev-up.sh) `cp .env.example .env` 自动创建、后续全 source，CI 真绿非侥幸 ✓。
- **雷 A 修复（`fix(infra)`）**：`runtime-dev-check.sh` 的 `.env` 处理（上次写「存在才 source」）与全仓 db 脚本（dev-up/db-migrate/db-roles/test-db 统一「不存在则 cp .env.example + 无条件 source」）不一致 → 单独跑 `pnpm test:runtime`（未先 dev:services）会静默跳过 source、server 起不来。改成同范式自愈。
- **雷 B 修复（`fix(api)`）**：`client.ts` 的 `close()`（app.end+system.end）实现完整、`container.ts` 注释承诺「dbClient 仅供 shutdown 持有引用」，但 `server.ts` 拿 container 只取 authService、`dbClient` 引用被丢、无任何信号 handler → `kill` 重启时 postgres.js 双池不 drain（违反 concurrency-resource-safety）。补 SIGTERM/SIGINT handler：先 `server.close`（停接新连接）→ 再 `dbClient.close`（drain 双池）→ exit；10s 超时兜底（unref）防 close 卡死。

踩坑：

- `node --import tsx` 从仓库根跑找不到 tsx（pnpm 不提升 devDep 到 root）→ 验证脚本改 `cd apps/api` 跑，node 仍是顶层进程、SIGTERM 直达 handler。
- 探活循环无真实延迟（curl 对 connrefused 立即返回）→ SIGTERM 在 handler 注册前到达、走默认终止(143) → 改 `sleep 1` 轮询等 healthz 200 再发信号。
- `server.close` 回调 err 类型为 `Error|undefined`（不含 null）→ 多写的 `!== null` 触发 `no-unnecessary-condition`，去掉。

证据：`pnpm verify` 78 单元全绿；真实启动验证——healthz 第 3s 200 → SIGTERM → 日志「收到 SIGTERM，开始优雅关闭…」→ 退出码 0（非默认终止 143）。
状态：CI fix `ab1d42a` 已在 origin/dev；本次 2 修复（server 优雅关闭 + 脚本 .env 范式）待提交（dev）。

### 2026-06-13 | 对 A.06/A.07/A.08/A.07甲 整分支做 max-effort code review + 落地 3 处加固

主题：对 `main...HEAD`（A.06 管线 + A.07 幂等 UoW + A.08 service 层 + A.07甲 认证，52 文件）做多角度 code review（9 finder 角度 + sweep），去重后产出 15 条；与用户逐条复核真实性后，**只修当下便宜且现在就生效的 3 条**，其余按"等接入 A.08/前端/A.11/M2 再修"或"效率/可商榷"分类记录、不动。

复核结论（精确性回看，未改的）：

- 撤回/降级 3 条：`/api/auth/*` 写无 CSRF（被 `SameSite=Lax` 实际挡住）、auth-before-csrf"DB 放大"（伪造 cookie 仅 1 次 `findSessionUser`，非 DoS）、`not_found` 标 `idempotencyFinal=true`（契约"new key for new op"下偏 by-design）。
- 等接入再修 4 条：`toSnapshot` 在 tx2 抛错回滚成功写（A.08 注真 mapper）、`/csrf` 每次轮换 cookie 破坏多 tab（前端接入）、title_conflict 留 Gitea 孤儿仓（A.11）、`chapter.created` 事件丢 `volumeId`（M2 事件 schema）。
- 效率/清理/可商榷不动：`ensureDefaultTenant` 每请求 2 系统池事务、per-service 冲突重写重复、`NODE_ENV` fail-open、空 PATCH 发空事件等。

完成内容（本次 3 修，dev）：

- **统一 `RequestContext`**（`apps/api/src/types.ts` + `middleware/request-context.ts`）：删掉 apps/api 的本地重复定义（`startedAt: number`），改 `import type { RequestContext } from "@narrative-maestro/core"` + `export type` 复用 core 契约 §3.1 单一真相源（`startedAt: Date`）；middleware 生成改 `new Date()`，`duration_ms` 改 `ctx.startedAt.getTime()`。消除 A.08 接线时 `c.var` 传进 service 的 `Date` vs `number` 类型分叉。
- **`upsertUserByEmail` 并发安全**（`packages/core/src/repositories/pg/auth-repository.ts`）：先查后插的 insert 改 `.onConflictDoNothing()` + 同事务重查兜底——并发同 email 首次登录不再抛裸 23505 → 500；移除随之失活的 `requireRow` 导入。详见 known-issues「同一事务内 INSERT 抛 23505 会中止整个事务」。
- **日志脱敏补全**（`apps/api/src/lib/logger.ts`）：pino redact 补 `*.sessionToken` / `*.session_token` / `*.csrf_token`（`*.token` 按 key 段精确匹配，匹配不到这几个驼峰/下划线键）。

踩坑：

- `upsertUserByEmail` 的 find+insert 在**同一** `withSystemTransaction` 内 → insert 抛 23505 会中止整个事务、同事务内 `catch+重查` 必失败（`current transaction is aborted`）→ 故不能照搬 `ensureDefaultTenant` 的 catch+重查（它是两个独立事务），改用 `onConflictDoNothing`（不抛错→不中止）。已沉淀 known-issues。

证据：`pnpm verify` 78 单元全绿 + `pnpm test:db` 56 集成（含 auth-service 6 + api-auth 6）全绿；tsc / eslint / typos / format / check:docs 全过。
状态：本 3 修待提交（dev）。其余 review 项按上述分类，等对应模块接入时再处理。

---

## 2026-06-14 | A.11 createRepo 子能力 + A.08 业务路由接通（两刀，dev 提交 60ca4e5 / 94520c6）

主题：把已建好但「哑」的管线 / 认证 / service 层接成可调的 `/api/v1` 业务 API，并落地建项目所需的 Gitea 建仓真实现。先与用户对齐设计点（决策 Option A：`git_repo_path=repos/{projectId}` 保持不变，GiteaClient 映射 `nm-platform` org，改 git-governance §1 命名行而非改已合并 service），再编码。

**刀一 A.11 createRepo（`60ca4e5`，scope=infra）**：

- `packages/core/src/adapters/gitea/client.ts`：`createGiteaClient` 实现 `GitRepoProvisioner` 端口——原生 `fetch` + `AbortController` 超时；`POST /api/v1/orgs/{org}/repos`，201 成功 / 409（仓已存在）按 create-or-get 幂等视为成功满足端口契约 / 其余非 2xx + 网络失败抛错（→ UoW markFailedRetryable）；repo 名取 `git_repo_path` 末段。
- `packages/core/src/adapters/gitea/env.ts`：`loadGiteaConfigFromEnv`（zod 统一校验层，token 必填 → 启动期 fail-fast）。
- `scripts/gitea-init.sh`（幂等）+ `dev-up.sh` 接线 + `package.json gitea:init`：建 admin → 生成平台 token 写回本机 `.env` → 建 `nm-platform` org；`.env.example` 加 `GITEA_ORG` / `GITEA_ADMIN_TOKEN` 占位（解决「dev-up 不自动生成 token」）。
- `docs/cross-cutting/git-governance.md §1` 命名行对齐 M1 实际路径映射。
- 测试 `tests/integration/gitea-client.test.ts` 5 例（201/409 幂等/5xx/网络失败/非法路径）。

**刀二 A.08 业务路由（`94520c6`，scope=api）**：

- 组合根 `container.ts` 装配 project/chapter service，注入真 GiteaClient + wire mapper 作幂等 `toSnapshot`（core 不 import wire DTO，由边界注入序列化器）。
- `routes/projects.ts`：POST/GET/GET:id/PATCH/DELETE + 嵌套 POST/GET `:id/chapters`；`routes/chapters.ts`：GET:id。写路由经 `requireCommandContext` 取 `Idempotency-Key`（scope 须等 operation_type，缺失/不符 → 400），按 `outcome.replayed` 分流首次 vs 重放（重放用首次快照 + status，meta 当次请求）。
- `lib/wire/{project,chapter}-mapper.ts`：domain→wire 经 `schema.parse` 兜底（剔 `git_repo_path`、Date→ISO、契约校验，收口 review #8）；PATCH 空 body 短路不发空事件（收口 review #15）。
- 配套 `lib/idempotency.ts` / `route-helpers.ts`（UUID 参数→not_found、分页 clamp、PageMeta）/ `domain-error-translator.ts`。
- 测试 `tests/integration/api-projects.test.ts` 14 例（envelope/幂等头/CSRF/错误翻译/空 PATCH 短路/domain↔wire）。

踩坑：

- **Hono `app.route()` 子 app handler 抛错，父 `app.use` 中间件 `try{await next()}` catch 收不到**——起初把 DomainError→AppError 翻译做成中间件，结果业务路由抛的 DomainError 直达根 `onError` 被吞成 500。改为在全局 `onError` 里归一化翻译（onError 才是「一定收到」的边界），删掉失效中间件。已沉淀 known-issues。
- `buildContainer` 现会装配 GiteaClient（要求 Gitea token），不碰建仓的 db 测试（api-auth）需注入 dummy Gitea env 才能 build container（生产仍 fail-fast）。

遗留 / 顺延：

- publish / versions / diff / revert 路由 + `ChapterService.publish` 真实现留**完整 A.11（#16）**（需 Gitea commit）。
- GiteaClient 的真·端到端建仓未实跑（避免动用户 `.env`/Gitea 状态）；已只读验证 gitea CLI 经 compose 可达 + healthz pass。用户跑 `pnpm dev:up`（或 `pnpm gitea:init`）即生成 token 后可联调。
- A.09（#19，blocked-by A.08）可启动。

证据：`pnpm verify` 97 单元全绿（+14 路由 +5 gitea）+ `pnpm test:db` 56 集成全绿；tsc / eslint / typos / format / check:docs 全过。两刀已提交 dev（`60ca4e5` / `94520c6`），未推 origin。

---

## 2026-06-14 — A.11 publish 链：就绪评估 + 设计 + 切片拆解（未写代码）

主题：评估「完整 A.11 publish 链」可否开工 → 6-agent 工作流通读 service/adapter/schema/contract/governance/uow + 亲自核验 crux 文件 + 权威 spec。

结论：**地基全就绪可开工**——`publishGitRef`（三锁，A.05 已建）/ `chapter_versions` 表（含 append-only 触发器）/ `PublishChapterCommand` / `ChapterVersionRecord` / GiteaClient createRepo 范式 / 全部错误码已在 shared ABI / 跨存储流程已规范（`eventstore-spec §8.2` + `repo-contract §7.3`）。`ChapterService.publish` 现为 `Promise.reject` 占位，路由未挂。Gitea 已 `pnpm gitea:init` 就绪（用户已跑，admin=narrative_admin/org=nm-platform/token 写 .env）→ P6 真集成测试无前置阻塞。

两项用户拍板：① 推进方式=**分片逐个闭环 + GitHub 子 issue 跟踪**；② 事务架构=**扩展 `withIdempotentUnitOfWork` 在 tx1/tx2 之间加外部副作用钩子**（贴 §7.3 + 迁移现有 createProject）。

产出：

- 设计文档 `docs/backend/services/chapter-publish-spec.md`（D1–D8 抉择 + UoW 钩子 + content_hash 幂等机制 + publish 时序图[已编译] + 版本读 + revert）。
- GitHub：父 #16 挂拆分 tracker；建子 issue #20(P1 UoW 钩子)/#21(P2 commit 内核)/#22(P3 publish 切片)/#23(P4 版本读)/#24(P5 revert)/#25(P6 真集成测试)；DAG `P0→(P1,P2)→P3→(P4,P5)→P6`；#18 去冲突（基础 CRUD 路由勾掉=已落地 `94520c6`，版本类路由归 A.11 切片）。

关键勘误（防漂移）：

- `chapter.reverted` 事件**并非缺口**——`eventstore-spec.md:92` 已有 catalog 条目（`{from_git_ref,to_git_ref,reason?,previous_revision,next_revision}`），但形状预定于「revert=新前向 commit」明确前、无 zod、与兄弟 `chapter.published` 分叉。设计文档 §6.2 提议对齐（待确认后才改真相源 spec）。
- 正文不在 publish 请求体——读服务端 L2 草稿 `draft_content_temp`（`m1-api-contract ChapterPublishRequest` 无 content）。
- publish 返回类型需纠偏：现 interface 裸 `{chapter,version}` → 统一为 `IdempotentOutcome`。

遗留：设计文档待用户确认（尤其 D7 `chapter.reverted` 形状）后方可进 P1 编码。未写任何生产代码。

---

## 2026-06-15 — A.11 publish 设计评审收口（8 点，仍未写代码）

主题：用户对 `chapter-publish-spec.md` 做了一轮硬核评审（8 点），全部处理 + 校准 Gitea 真实 API。**未写生产代码**。

逐条收口：

1. **「不产生孤儿 commit」是空头承诺** → 重写诚实一致性模型（§1 ⚠️ + 新 §3.5）：commit 前钩子读事务**预校验三锁**（常见冲突无孤儿）/ 残留崩溃·并发窗口归 `failed_retryable` + content_hash 自愈收敛（草稿未清→重试复用 HEAD SHA 补登）+ 月度对账兜底。不变量：**重复永不发生 + 数据永不丢**（非「绝无孤儿」）。
2. **`chapter.reverted` 先改真相源** → 已改 `eventstore-spec §4.1` catalog 行 + 补 zod registry。定稿 payload `{git_ref(新), target_sha, from_git_ref, idempotency_key, commit_message, content_hash, change_size}`（对齐 `chapter.published` + revert 专属；旧 `to_git_ref/reason/prev/next_revision` 废弃，无消费者非破坏）。
3. **revert 复用 publishGitRef 会删草稿** → 新增 `revertGitRef`（`repo-contract §6.3`）：仅校主行 revision、不碰 `draft_content_temp`/`draft_revision`，保留未发布草稿。
4. **revert 错误码不符 API** → revertGitRef 错误面仅 `chapter.revision_conflict`（+not_found/gitea.\*），与契约 revert 矩阵一致（不外露 draft/git_ref conflict）。
5. **首发文件不存在** → `getFile` 404→`null`→`PUT /contents` 不带 sha 创建文件分支（§4.1）。
6. **Gitea endpoint 校准**（按运行实例 swagger **1.24.6**）：raw=`GET /raw/{filepath}?ref=`（ref 是 query 非路径段）；`/compare` 仅返回 `{commits,total_commits}` **无 diff 文本** → diff 改 **TS 端**用两版 raw 正文计算（unified+增删行+1e6 截断）。
7. **无变化发布语义**（不同 key 发相同内容非重放）→ tx2 step0 `findByGitRef` 命中→幂等无操作返回既有版本(200)、不发事件、不重复登记（D10）；未命中才登记（含 §3.5 自愈）。
8. **错误码名错** → `chapter.invalid_state_transition` → `chapter.invalid_transition`（ABI 实名）。

真相源改动：`eventstore-spec.md`（chapter.reverted catalog+zod）、`repository-and-transaction-contract.md §6.3`（revertGitRef 接口+语义）。设计文档新增 D9/D10/D11 + §3.5 + 时序图重编译（预校验/findByGitRef/TOCTOU/诚实 note）。GitHub #16/#22/#24 已贴评审收口评论。

环境勘误：Gitea 实例在 **端口 3001**（非 3000；3000 被 Privoxy 占），curl 需 `--noproxy '*'`；版本 1.24.6。

遗留：设计（含 8 点修订）待用户最终确认 → 进 P1（#20 UoW 钩子）。

---

## 2026-06-15 — A.11 publish 设计评审第二轮收口（6 点「机制能否落地」，仍未写代码）

主题：用户第二轮评审聚焦「新增机制能否真实落地」，6 点全处理。

1. **无变化短路把草稿留 L2**（发布成功却 has_unpublished_draft=true）→ 无变化路径**仍 `clearPublishedDraft`**（清草稿+推 draft_revision，不增版本/事件/主 revision）；新增 `ChapterRepository.clearPublishedDraft`（repo-contract §6.3）。
2. **D10 想返 200 但 UoW successStatus 固定**（`transaction.ts` `successStatus: number`）→ 放弃动态 200，**所有 publish 成功统一 201**（含无变化/重放），不改共享 UoW。
3. **TOCTOU 自愈过度乐观**（request_hash 含原 command，expected\* 不自动变当前值）→ 拆两类：(a) 崩溃/DB 抖动（PG 未变，tx2 **抛错**）= retryable 同 key 自愈；(b) **真并发**（tx2 `publishGitRef` 返回 **null**）= **failed_final 409 冲突**，不承诺同 key 收敛，残留 commit 交对账。§3.3/§3.5 重写。
4. **复用 repo HEAD SHA 语义不稳**（一仓多文件，HEAD 可能别章节 commit）→ 复用 contents **`last_commit_sha`**（本文件最后 commit），绝不用 repo 分支 HEAD；新增 D12。
5. **ChapterVersionRepository 缺契约** → 写入 repo-contract §6.3：`insertVersion`/`findByGitRef`/`listVersions`（排序 `created_at DESC, git_ref DESC` + 唯一冲突 + append-only）。
6. **eventstore-spec §8 旧 publish 描述不一致** → 同步 §8.2/§8.3：body 不含 content（读 draft_content_temp）/ 首次 201 / 文件 last_commit_sha / 诚实孤儿措辞。

真相源改动：`eventstore-spec §8.2/§8.3`、`repository-and-transaction-contract §6.3`（clearPublishedDraft + ChapterVersionRepository 接口/语义）。设计文档 §3.3/§3.5/§4.1/§4.2/§4.3/§6.1/§8 + D3/D9/D10/D12 重写，时序图重编译（255 行，exit 0）。GitHub #16/#21/#22 已贴第二轮收口评论。

遗留：设计两轮评审全收口，待用户最终确认 → 进 P1（#20 UoW 钩子）。仍未写任何生产代码。

---

## 2026-06-16 — A.11-P1（#20）落地：UoW 外部副作用钩子 + createProject 迁移

主题：实现 A.11 publish 链第一切片——扩展 `withIdempotentUnitOfWork`，在 tx1(begin) 与 tx2(业务) 之间新增可选「外部副作用钩子」`externalEffect`，并把 `createProject` 的 Gitea 建仓 `createRepo` 从 tx2 回调内上移到该钩子。**首次写生产代码**。

落地内容：

- **类型（`packages/core/src/db/transaction.ts`）**：新增 `ExternalEffectFn<E> = (ctx) => Promise<E>`（落地较设计初稿的 `(ctx, beginResult)` 简化为只收 ctx——钩子自管只读短事务，不需 begin 记录，也不泄露 idempotency record 形状）、`IdempotentUowFn<T, E = undefined>`；`IdempotentUowOptions<T, E = undefined>` 加可选 `externalEffect?`；`WithIdempotentUnitOfWork` 改 `<T, E = undefined>`。**默认 E=undefined 保证所有无钩子旧调用签名/行为完全不变**。
- **编排（`idempotent-uow.ts`）**：钩子在 tx1 提交后、tx2 前执行，与 tx2 **同处一个 try** → 任一失败都走 tx3 `markFailure`（`classifyFailure` 决定 final/retryable）；replay/in_progress/conflict 均在钩子**之前** return（不触发副作用）。实现改显式泛型 arrow（`async <T, E = undefined>(...)`）使钩子产出能按名收窄到 E。
- **迁移（`project-service.ts`）**：`createRepo` 移到 `externalEffect`，tx2 只剩 insert + append（不再在 Gitea HTTP 往返期间持 PG 连接）；createRepo 幂等契约不变。
- **设计文档**：`chapter-publish-spec §3.2` 同步落地签名（钩子只收 ctx）；修 3 处悬空引用 `m1-api-contract §7.6`→`§7.5 / §8.4`（端点实际在 §7.5、DTO 在 §8.4）。

测试与门禁：`pnpm verify` 97 单测 + `pnpm test:db` 64 真 PG（idempotent-uow +7 钩子用例 / project-service +1 建仓失败用例）全绿；tsc/eslint/prettier/check:docs 全过。

code review（max-effort 三视角并行：类型安全 / 失败语义 vs §3.3·§3.5 / 测试覆盖）→ 处理：

- 🔴 major 补测：**钩子成功但 tx2 抛错 → failed_retryable → 同 key 重试钩子重跑 + 自愈**（§3.5-③ 前置，最贴近生产 publish 失败形态）。
- 🟡 补测：有钩子时 conflict / in_progress 早退**不执行钩子**（钉死「钩子仅 started 触发」）。
- 🟡 `IdempotentUowFn` 加 `= undefined` 默认；`as E` 注释改诚实（健全性依赖调用约定，未类型层强制）。
- ⏸️ 延后（建 **#26**）：`E` 与 `externalEffect` 未类型层关联的不健全洞（「钉死非 undefined E 却省略钩子→运行期 TypeError」）——现有两消费者都安全，且条件类型/重载收紧会退化 E 推断，故作 follow-up 不阻塞。

遗留：P1 收官，dev 待提交。下一步按 DAG 进 **P2（#21 GiteaClient commit 内核）**（P3 blocked-by P1+P2）。

---

## 2026-06-16 — A.11-P2（#21）落地：GiteaClient commit 内核 getFile + commitFile（content_hash 幂等）

主题：实现 A.11 publish 链第二切片——给 GiteaClient 加「读单文件 + 幂等提交单文件」两个方法，作为 P3 publish 钩子的 Gitea 端基建。

落地内容：

- **新端口（`packages/core/src/services/git-content-store.ts`）**：`GitContentStore`（`getFile` + `commitFile`）。与 `GitRepoProvisioner`（建仓，项目级）分属两个**窄端口**，按消费者切分；`createGiteaClient` 改返 `GitRepoProvisioner & GitContentStore`（既有以 `GitRepoProvisioner` 注入的 container 零改动）。
- **共享哈希（`content-hash.ts`）**：`sha256Hex(content)`——content_hash 唯一真相源，P2 commitFile 比对与 P3 钩子算 event payload 必须字节级一致，故单点抽出。
- **实现（`adapters/gitea/client.ts`）**：`getFile` GET contents（base64 解码 + 返 `{content, blobSha, lastCommitSha}`，404→null）；`commitFile` content_hash 幂等——提交前 getFile 比对 `sha256(当前正文)==contentHash` → 命中复用**本文件 last_commit_sha**（非分支 HEAD，D12）不发 PUT；否则首发不带 sha 创建 / 内容不同带 blob sha 更新（文件级乐观锁）。committer 固定 `narrative-maestro<noreply@nm.local>`、author 取自入参（git-governance §2）；抽 `fetchWithTimeout` 复用（含 createRepo）；token 仅在 header 不进 URL/message。
- **偏离 issue 文本**：① 弃 `baseBlobSha` 入参——commitFile 自读当前 blob sha（乐观锁值更准，且 Gitea 自身校验 sha 不符即 409/422）；② `getFile` 增返 `lastCommitSha`——对齐真相源 `chapter-publish-spec §4.1 D12`（issue 文本早于该决策）。设计未变，无需改 spec。

测试与门禁：`pnpm verify` **115** 单测（gitea-client +18：getFile/commitFile 矩阵 + 评审补测）+ `pnpm test:db` **64**（P2 无 DB 改动）全绿；tsc/eslint/prettier/check:docs 全过。

code review（max-effort 四视角并行 Workflow：契约一致性 / 幂等并发 / 类型安全资源 / 测试覆盖 → 对抗式复核）：13 findings **全 P2，零 P0/P1**（repo-missing vs file-missing 404 歧义经复核降为 P2：M1 仓必随项目建好，仓真缺失会在后续 PUT 自爆，按 spec「404→首发」处理，不加每次发布多一次往返的 repo 探测）。采纳并折进本提交的加固：

- contentHash 自洽守护：commitFile 入口断言 `sha256(content)==contentHash`，把「调用方口径漂移→静默坏幂等」升级为提交即炸。
- 空文件容错：`GiteaContentsSchema.content` 放宽 nullable + 解码 `?? ""`（空正文章节是合法可达态，否则被误判 503）。
- zod 解析失败归一：`parseGitea` 用 safeParse，畸形 200（漏 last_commit_sha / 漏 commit.sha）→ 受控「响应不符预期」错误（可被 service 映射），不让裸 ZodError 钻过错误映射。
- 连接卫生：早返回路径（201/409/404）`discardBody` 主动取消 body，undici 及时归还连接。
- 补测：折行 base64 解码 + content_hash 命中、空正文首发/复用、口径漂移即抛、PUT 阶段超时、403、响应畸形。

遗留：P2 收官，dev 待提交（与 P1 共 3 commit 未推 origin/dev）。下一步按 DAG 进 **P3（#22 publish 跨存储时序：钩子内预校验+commitFile → tx2 原子）**（blocked-by P1+P2，现已解锁）。

## 2026-06-17 — A.11-P3（#22）落地：ChapterService.publish 真实现 + POST /publish 路由（含对抗复核收口）

**主题**：把 `ChapterService.publish` 从 `reject` 占位做成真实现——UoW + 外部副作用钩子（P1）+ `commitFile`（P2）拼成跨存储 publish 时序，端到端可用。

**落地（13 处源码 + 2 处测试）**：

- core 契约：`TenantContext.userName`（commit author 身份，可选非破坏，auth-boundary 注入）+ 新建 `ChapterVersionRepository`（`insertVersion`/`findByGitRef`）+ `ChapterRepository.clearPublishedDraft`（无变化收口）+ `TenantDb.chapterVersions` 接线 + index 导出。
- core PG：`PgChapterVersionRepository`（`insertVersion` 探测 23505 唯一索引 `chapter_versions_git_ref_idx` → `RepositoryConflictError(chapter.git_ref_conflict)`；`findByGitRef`）+ `PgChapterRepository.clearPublishedDraft`（只清 `draft_content_temp`+推 `draft_revision`，不动主行）+ 工厂装配。
- `ChapterService.publish`：UoW `successStatus=201` + 钩子（只读短事务读草稿 + 预校验三锁 + submit_for_review 状态前置 + `commitFile` content_hash 幂等；Gitea 失败包 `gitea.unavailable` retryable）→ tx2 原子（无变化短路 `findByGitRef`→`clearPublishedDraft` / 自愈 fall-through / `publishGitRef` 三锁终校 / `insertVersion` / append `chapter.published` / `submit_for_review` 迁 REVIEWING + `chapter.status_changed`）。返回纠偏为 `IdempotentOutcome<ChapterPublishResult{chapter,version,commitMessage}>`（`message` 需 commit msg 而版本表不存它）。
- apps/api：wire mapper `chapterPublishResultToVersionResource` + container 注入 `gitContentStore`/`toChapterVersionSnapshot`（同一 GiteaClient 实例既是 `GitRepoProvisioner` 又是 `GitContentStore`）+ `POST /chapters/{id}/publish`（强制 Idempotency-Key+CSRF / `replayed` 分流）+ auth-boundary 透传 userName。

**对抗复核（ultracode Workflow，4 视角 × 对抗验证，16 agent）**：12 finding，确认 9 / 剔除 3（误报：change_size 自愈=0 符合「相对 HEAD」定义 / 双 getFile 窗口无害 / fake 忽略 ref 单分支等价）。**确认项已全部收口**：

- **P1**：无变化短路漏 `submit_for_review` 迁移（USER_REVIEW/APPROVED + 内容未变 + submit→静默不进审核流）→ 抽 `applySubmitForReview` helper，短路/正常分支共用。
- **P2**：`insertVersion` 唯一冲突 `RepositoryConflictError` 未翻译→冒泡 500 → tx2 加 try/catch 翻 `DomainError(chapter.git_ref_conflict)`（同 createChapter 范式）。
- **P2**：失败终态重放经 `okWithStatus` 误包成 `{data:{error_code}}` 成功封套（系统性，三写路由都有）→ 新增 `replayResponse` 分流 helper（2xx→data 封套 / 非 2xx→错误封套），projects+chapters 三处统一切换。
- **P2/P3**：`chapter.published` payload 零断言 / `submit_for_review` 缺终值断言 / git_ref 正则锁死 fake / 无变化 message 漂移（文档化 §4.2 step0）/ eventstore 注释空头承诺（改诚实）→ 全部补齐。

**坑点 / 决策**：

- `submit_for_review` 状态前置移到钩子预校验（非法迁移 commit 前拒，无孤儿）+ tx2 step4 再校（防御）。
- `chapterTransitionAllowed` 先赋 `readonly ChapterStatus[]` 再 `includes`，绕开 `as const` 元组把实参收窄到字面量（无 as 断言）。
- 文件路径 M1 固定 `chapters/v01/ch{num:03d}.md`（volumeId 恒 null）；author = userName 回退 userId + `<user_id@nm.local>`。

**门禁**：`pnpm verify` 123 单元（api-projects 22）+ `pnpm test:db` 74 集成（chapter-service 16：首发/重放/无变化收口/崩溃自愈/submit_for_review 正反/无变化+submit/change_size 符号/三冲突 commit前拒/跨租户/insertVersion 冲突）全绿。

**遗留**：① dev 待提交（P3 全部改动未 commit）。② **review #7 不在 P3 修**：`chapter.created` 事件 payload 漏 `chapter_id`（A.08 既有代码、出 P3 范围；id 已在 entity_ref，spec §4.1 catalog 本身不自洽——留 follow-up，倾向更新 catalog）。③ P3 用真 PG + 假 Gitea，真 Gitea 端到端矩阵留 **P6（#25）**。下一步按 DAG 解锁 **P4（#23 版本读 list/getVersion/diff）+ P5（#24 revert）**。

---

## 2026-06-17 A.11-P4（#23）版本读切片落地 + 对抗评审收口（dev 待提交）

**主题**：`ChapterService.listVersions / getVersion / diffVersions` 三读方法 + `GET /versions`、`/versions/{sha}`、`/diff` 三路由真实现。版本列表 = PG 行（source/author/sha/created_at 权威）联 Gitea commit message（D5）；单版本正文 = PG findByGitRef + Gitea getFile；diff = 两版正文 TS 端 jsdiff 算。

**落地（新增 + 改动）**：

- core 端口：新窄端口 `GitHistoryReader.listCommits`（与 GitRepoProvisioner / GitContentStore 并列，GiteaClient 实现三端口交集）；GiteaClient `listCommits`（GET /commits?sha&path&limit，URLSearchParams，404→[]，zod 收窄）。
- core 仓储：`ChapterVersionRepository.listVersions`（keyset 游标，`created_at desc, git_ref desc`，git_ref 次级键）。
- core 工具：`services/chapter-diff.ts`（依赖 `diff`/jsdiff ^9 MIT 零运行时依赖）——`structuredPatch` 统计增删行 + `createTwoFilesPatch` 出 unified 文本 + 1e6 截断（增删行取截断前全量）。
- core service：三读方法均「短租户事务读 PG（校验章节属租户）→ 事务外调 Gitea → 组装」，**不**在 Gitea HTTP 往返期间持 PG 连接；`callGitea` 统一把端口裸错翻 `gitea.unavailable`、返回值（含 null）透传由调用方判 `gitea.version_not_found`；listVersions 以本页最新 sha 为历史起点拉 commit（深页正确）+ 孤儿缓冲 + 空串回退；空版本页不调 Gitea。
- apps/api：3 wire mapper（`versionResourceFields` 共享 + content/diff）+ container 注入 `gitHistoryReader=giteaClient` + 3 GET 路由（读不走幂等/CSRF，diff 的 base/head 走 `requireGitRef` 校验 → `request.validation_failed`，版本列表 limit 上限 50 §7.5）。

**对抗复核（ultracode Workflow，4 视角 × 对抗验证，18 agent）**：14 finding，确认 11 / 剔除 3。确认项处理：

- **P1 测试**：diff 截断路径零覆盖 → 新建 `tests/core/chapter-diff.test.ts`（纯函数单测：精确增删行 / `--`·`++` 行回归 / 1e6 截断且统计取全量 / identical）。
- **P2 正确性**：`computeUnifiedDiff` 旧「文本前缀 + 三连号排除」对以 `--`/`++` 开头的正文行（markdown 水平线 `---`、front-matter `---`/TOML `+++`）系统性少计 → 改走 `structuredPatch` 的 hunk.lines（无文件头歧义）。
- **P2 契约**：版本列表 limit clamp 偏离 §7.5（全局 100 vs 声明 50）→ `parsePageQuery(c, maxLimit?)` 参数化，/versions 传 50 + 路由测试锁。
- **P2 测试**：getVersion「PG 有行但 Gitea 取不到正文（file===null）」分支补测；diff 增删行断言 `toBeGreaterThanOrEqual` → `toBe` 精确锁。
- **P3 文档**：/versions/{sha}、/diff 的错误面补 `gitea.unavailable`（m1-api-contract §7.5 + chapter-publish-spec §5）。
- **P3 测试 + 真 bug（bonus）**：补 keyset tiebreaker 测试（同事务多版本 created_at 全等），**暴露并修复**真精度 bug——游标 created_at 来自 JS Date（毫秒），PG 存微秒，同毫秒批量行因 µs>游标 ms 被整组漏翻（跳页）→ keyset 两侧 `date_trunc('milliseconds', created_at)` 统一到毫秒粒度。

**坑点 / 决策**：

- diff 增删行**必须**走 structuredPatch 结构化 hunk 而非扫 unified 文本——文本里删行 `---`→`----`、增行 `++…`→`+++…` 与文件头前缀撞，三连号排除规则会少计正文行。
- keyset 游标含时间戳时，JS Date 毫秒 vs PG 微秒精度差会让同毫秒行跳页——ORDER BY 与 keyset 谓词须用**同一** `date_trunc` 表达式统一精度。
- getVersion 的 `file===null`（404→version_not_found）必须在 `callGitea` **外**判：callGitea 只翻「抛出」的错为 unavailable，「返回 null」透传，否则 version_not_found 被吞成 unavailable。

**门禁**：`pnpm verify` 138 单元（chapter-diff 7 + api-projects 新增 versions/diff 路由）+ `pnpm test:db` 81 集成（chapter-service 新增 listVersions 倒序+message+分页 / 空页不调 Gitea / Gitea 不可用 / getVersion 正文+message+未登记+跨租户+file===null / diff 增删行+不存在 / keyset tiebreaker）全绿。

**遗留 / follow-up**：① **#27**（cursor 健壮性：畸形/跨列表 cursor 应 400 + project-repo 同款毫秒精度收口，pre-existing 跨切片）。② **#28**（`chapter_versions.source` 加 PG CHECK + 读侧防御不对称，pre-existing）。③ 孤儿缓冲空串回退路径（M1≈0）未针对性测，低值留观。④ 真 Gitea 端到端矩阵留 **P6（#25）**。下一步 DAG 解锁 **P5（#24 revert）**。

## 2026-06-17 — A.11-P5（#24）章节 revert 落地 + 对抗复核收口（dev 待提交）

**目标**：`ChapterService.revert` 真实现 + `POST /chapters/{id}/revert` 路由。revert ≠ git reset：取 `target_sha` 历史版本正文作为**新前向 commit** 重提，新 SHA + `chapter.reverted` 事件。DAG `P3→(P4,P5)→P6` 的 P5。

**落地**：

- 新增 `RevertChapterCommand`（仅 `chapterRevision` 主行锁 + `targetSha`，**无** draftRevision/baseGitRef）+ `revertGitRef`（repo-contract §6.3：仅校主行 revision、set git_ref+revision++、**不碰草稿列**——revert 操作发布线，与草稿正交）。
- service `revert`：钩子内「读+预校验主行 revision+取目标正文 getFile(target_sha)+commitFile（content_hash 幂等）」→ tx2「revertGitRef + insertVersion(source=revert) + chapter.reverted（§6.2 同构 chapter.published + 专属 target_sha/from_git_ref）+ submit_for_review 迁 REVIEWING」。无变化短路（target==当前 HEAD）返回既有版本、**不清草稿**（与 publish D10 相反）；崩溃自愈 fall-through（reused 但无版本行）补登。
- `applySubmitForReview` 提到模块级（publish/revert 共用单源），publish 原内联闭包同步重构为调用它（行为等价，回归由既有 publish 用例守护）。
- 错误面：冲突族仅 `chapter.revision_conflict`（不外露 draft_revision_conflict/git_ref_conflict）+ not_found / gitea.version_not_found / gitea.unavailable；`chapter.invalid_transition`（submit_for_review 非法迁移，与 publish 共用守护）。结果与 publish 同形（`ChapterVersionResource`，201），复用 `chapterPublishResultToVersionResource` + `ChapterPublishResult`（不改名）。
- apps/api：POST /revert 路由（幂等 scope=chapter.revert + CSRF + replayed 分流）；container 无需改（revert 用既有 gitContentStore + toChapterVersionSnapshot，不依赖 gitHistoryReader）。

**对抗复核（ultracode Workflow，4 视角 × 对抗验证，10 agent）**：6 finding，确认 3 / 剔除 3，全部收口：

- **P2 测试（cov-2）**：revert 崩溃自愈 fall-through（reused=true 但无版本行）零覆盖 → 补真 PG 用例，额外锁死 revert 独有不变量（source=revert + **不动草稿**，区别 publish 经 publishGitRef 清草稿）。
- **P3 测试（cov-1）**：revert+submit_for_review 非法迁移 → invalid_transition 零覆盖（publish 有对应用例）→ 补对称用例（commit 前拒 + 无孤儿 + 不发 chapter.reverted）。
- **P3 文档（rev-1）**：`chapter.invalid_transition` 不在 §7.5 revert/publish 错误面 → 两端点 Errors 行补列（诚实化）+ chapter-publish-spec §6.1 澄清「错误面仅 revision_conflict」指冲突族。
- **剔除 3**（验证无害）：revert-1（与 rev-1 同源，publish/revert 对称非 P5 引入）/ cov-3（负向断言冗余，现有"期望成功"断言已截获回归）/ cov-4（短路 source 误写被 DB 唯一约束 + 零事件断言双拦截）——cov-4 的 `source` 断言顺手折进。

**坑点 / 决策**：

- revert 与草稿**正交**是其独立存在根因：`revertGitRef` 绝不动 `draft_content_temp`/`draft_revision`；无变化短路 + 自愈 fall-through 均**不清草稿**（与 publish D10/§3.5-③ 相反）——revert 三处独有不变量，cov-2 专门锁死。
- `chapter.invalid_transition` publish/revert 共用（applySubmitForReview）但**不属冲突族**——契约 §7.5 两端点 Errors 原均遗漏，按对称诚实化补列；它是 submit_for_review 状态机前置守护，commit 前拒（无孤儿）。
- `insertVersion` 23505 在 revert 翻成 `revision_conflict`（不外露 git_ref_conflict，对齐错误面）——revertGitRef 主行锁已串行化，此分支正确运行下不可达，纯防御。

**契约真相源更新**：chapter-publish-spec §6.1（措辞）+ §6.3（P5 落地细化 7 点）/ m1-api-contract §7.5（revert+publish Errors 补 invalid_transition + revert 冲突族说明）。

**门禁**：`pnpm verify` **147** 单元（api-projects 新增 revert 路由 9 例）+ `pnpm test:db` **90** 集成（chapter-service 新增 revert 真 PG 9 例：幸福路径含保草稿+事件逐字段+负 change_size / revision_conflict / version_not_found / 重放 / submit_for_review 迁 REVIEWING / 跨租户 / 无变化短路不清草稿 / invalid_transition / 自愈 fall-through）全绿。

**遗留 / follow-up**：① 真 Gitea 端到端矩阵 **P6（#25）**——P5 完成后 DAG 仅剩 P6。② #27（cursor 健壮性）/ #28（source PG CHECK）不变。

## 2026-06-18 — A.11-P6（#25）真 Gitea e2e + commitFile POST/PUT 修复（A.11 publish 链收官，dev 待提交）

**目标**：DAG 最后一片。用**真 GiteaClient**（HTTP 调真 Gitea 1.24.6）替代 P1–P5 的内存 fake，验证 fake 假设与真实例一致。

**落地**：新建 `tests/db-integration/chapter-publish-e2e.test.ts`（真 Gitea + 真 PG），5 用例：①幸福路径全链路 create项目(建仓)→章节→草稿→publish→versions→getVersion→diff→revert ②幂等重放 ③无变化发布 ④崩溃自愈 ⑤冲突+跨租户。门控 `describe.skipIf(无 GITEA_ADMIN_TOKEN)`（CI 无 token 整组 skip，test:db 仍绿）+ beforeAll 探测不可达即抛错；每用例建真仓 `nm-platform/{projectId}`，afterAll best-effort 删仓。

**P6 抓到并修复 2 个 fake-vs-真 Gitea 差异**（前 5 片用内存 fake 掩盖，正是 P6 存在意义）：

- **创建必须 POST，非 PUT**：Gitea 1.24.6 `PUT /contents` 无 `sha` → 422「[SHA]: Required」（PUT 语义=改已存在文件、必带 blob sha）。`commitFile` 改 `current===null ? POST : PUT`；3 处创建路径单测（gitea-client.test.ts）从 PUT 改 POST。
- **commit message 尾换行**：git 存储在 message 末追加 `\n`，Gitea API 原样返回 → `listCommits` 映射加 `trimEnd()` 在适配器边界归一化（round-trip 一致，不泄漏 git artifact 到 wire）。

**对抗复核（ultracode Workflow，3 视角 × 对抗验证，11 agent）**：8 finding → 确认 2 / 剔除 6：

- **P6-1（P2）**：真相源 spec 仍写「首发用 PUT 创建」与已修代码漂移 → chapter-publish-spec §2 D3 + §4.1 step3 + 端点清单 + eventstore-spec §8.3 全量校准为 POST 创建 / PUT 更新。
- **P6-2（P3）**：`parseGitea` context 标签硬编码「commitFile PUT」→ 随 `method` 动态化（POST 创建失败排障不误标 PUT）。
- **剔除 6**（验证无害）：blobSha 乐观锁失配统一塌缩为 `gitea.unavailable` 非冲突（service 不消费 Gitea 409/422 差异）/ createRepo 409 自 Gitea 1.8.0 文档级稳定 + unit 已覆盖 / 空正文·深分页·SHA-256 仓·beforeAll 池泄漏均 M1 不可达或已注释。

**坑点**：① Gitea 1.24.6 `PUT /contents` 强制要 sha（连创建），建文件必须 POST——fake 仅建模逻辑（建/改都产 commit）掩盖了动词差异，真 e2e 才暴露；② Gitea commit message 回读带 git 追加的尾换行，适配器边界须 `trimEnd` 归一；③ 真 Gitea SHA-1=40 hex（fake 用 64 hex），e2e 断言用 `/^[0-9a-f]{40}$/` 锁真实形态。

**门禁**：`pnpm verify` **147** + `pnpm test:db` **95**（含 5 真 Gitea e2e）全绿。

**A.11 publish 链 P1–P6 全闭环**（#16 收官）。follow-up #27/#28 不变；空正文/深分页真 Gitea e2e（M1 不可达）留观。

## 2026-06-29 — Codex 全局工程规范补充

**主题**：补充编码纪律，明确禁止为了交付进度用多余兜底掩盖问题。

**完成内容**：

- `codex-rules/global-AGENTS.md` 的默认工作流新增约束：编码时避免埋雷，问题应暴露、定位并解决根因。

**验证**：文档规范更新，无代码改动；未运行 typecheck / lint / test。

**遗留**：无。

## 2026-07-06 — 项目六维度全面评估（只读，无代码改动）

**主题**：5 路并行调查（设计文档完整性 / 架构耦合 / 工程质量 / 7×24 稳定性 / 安全性），按设计完整性、可迭代性、内聚耦合与扩展性、可维护性、稳定性、信息安全六维度出评估报告（会话内交付）。

**关键结论**：

- 设计完整性优：20/20 子系统有真相源、活跃 spec 零真实 TODO、check-doc-links 自动守护；缺口在运维文档（威胁模型 / SLO / runbook / 容量规划零着落）；`implementation-plan.md` 勾选状态滞后实际约 1.5 个月（进度真相在本文件）；`docs/README.md` 未索引 `chapter-publish-spec.md`。
- 架构优：包依赖单向无环（shared←core←{llm,api}）、三窄 Git 端口 + 组合根标准六边形、领域/wire 三层零字段泄漏、手写源码零 `as any`/`@ts-ignore`；坏味道集中在 `chapter-service.ts` 845 行 + publish/revert 钩子体结构性重复；llm 包是已建契约未接线孤岛。
- 工程质量优：tsconfig/eslint 严格度拉满、221 用例（92 真 PG + 5 真 Gitea e2e 门控）、CI 验迁移 down/up 重放；**零依赖安全扫描**（无 pnpm audit / Dependabot / CodeQL）。
- 稳定性是六维中最弱（正确性内核生产级、可用性外壳缺失）：无应用 Dockerfile / compose 无 restart / 无 supervisor、无 unhandledRejection 兜底、healthz 纯 liveness 不探 DB、无 statement_timeout / pool error 监听、对账 sweeper 仅设计、**`container.ts:41-43` 未接 `onBackgroundError`（bug 级：tx3 markFailure/补偿失败被静默吞）**、配额只记账不拦截、无备份自动化、压测只打 /healthz。
- 安全：数据层示范级（9 业务表 FORCE RLS + 双物理角色启动断言 + SystemDb 类型收窄 + append-only 触发器 + 全库零 SQL 拼接 + logger redact）；**生产环境目前无可用登录方式**（dev-login 被生产硬断言禁用、真实认证未落地）、无 TLS/安全头方案、无认证限流/安全审计、session token 明文入库、无 session GC。
- 迭代摩擦：`db-migrate.sh:18` 硬编码 0001 单迁移文件（加第二个迁移必须改脚本）；schema 守护不盖列类型/默认值/索引/CHECK；main 落后 dev 31 commits。

**改进优先级**：

- P0（上生产前阻断）：真实认证 + 认证限流；部署外壳（Dockerfile + restart + 反代 TLS + 安全头）；备份自动化 + 恢复演练；进程兜底（unhandledRejection / readyz 真探测 / statement_timeout / pool error 监听）；onBackgroundError 接线。
- P1：迁移 runner 多文件化；对账 sweeper 落地；配额执行 + HTTP 限流（LLM 接线前）；CI 加 pnpm audit + Dependabot；metrics（/metrics + 慢查询）。
- P2：chapter-service 拆分与 publish/revert 收敛；implementation-plan 勾选同步机制；session token 哈希入库；README 索引补漏；压测覆盖真实业务路径。

**验证**：只读评估，未改产品代码；未运行门禁。

**遗留**：P0–P2 清单待拍板后按 issue-workflow 拆子 issue 跟踪。

## 2026-07-13 — Dependabot 依赖清理 + zod v4 迁移 + dev/main 分叉修复

**主题**：处理积压的 14 个 Dependabot PR，完成 zod v3→v4 破坏性迁移，并修复 dev 落后 main 的分叉、把 Dependabot 改冲 dev。

**完成内容**：

- **12 个存量 Dependabot PR 全部落地**（#48-#59）：10 个绿灯直接 squash 合入 main；#52（prettier 3.9.4）修一个测试文件格式后合并；#53/#56/#59 因 lockfile 串行冲突逐个 `@dependabot rebase` 后合并。
- **#58 zod 3.25.76→4.4.3 破坏性迁移**（`fix(shared)` 6235964）：装 zod 4 后用 `tsc`+`eslint` 取权威破坏清单（1 编译硬破坏 + 8 处 `no-deprecated`，`strict-type-checked` 默认启用），改 4 文件——`mappers.ts` 去掉 v4 已删的 `z.SafeParseReturnType` 具名标注交推断（连带删未用 import）；`common.ts` `UuidSchema` 用 **`z.guid()` 而非 `z.uuid()`**（v4 `z.uuid()` 按 RFC 9562 校验 version/variant 位，比文档「只校验格式」意图更严、实测打挂 setTenantSession UUID 兜底测试，`z.guid()` 保 v3 宽松语义零漂移）；`IsoDateSchema` `z.string().datetime()`→`z.iso.datetime()`；`env.ts`/`auth.ts` `z.string().email()`→`z.email()`、`z.ZodIssueCode.custom`→`"custom"`。verify 156 测试 + CI database（真 PG）全绿。
- **新 2 个 Dependabot PR**：#60 hono 4.12.28→4.12.30、#62 development-minor-patch 组 3 个 dev 依赖（#61 被 Dependabot 以「可用别的方式更新」关闭、由 #62 取代），均 retarget 到 dev 后合入 dev。
- **dev/main 分叉修复**：Dependabot 此前默认冲 main 导致 dev 落后 13 commits。`git merge origin/main` 合回 dev（无冲突，156 测试绿）→ 给 `dependabot.yml` 两生态加 `target-branch: "dev"` → 开 **dev→main 发布 PR #63** 把配置送上默认分支 main 使其生效（Dependabot 只从默认分支读配置）。至此 Dependabot 未来 PR 改冲 dev，恢复 dev→main 单向流。
- **known-issues 新增 2 条**：`gh run list --commit` 过滤恒空须用 `--branch`+`headSha`；`gh pr edit --base` 撞 GraphQL projectCards 弃用须用 `gh api PATCH`、`gh pr checks` 不支持 `--json` 须用 `gh pr view statusCheckRollup`。

**验证**：每次 push/merge 后均用 `--branch`+`headSha` 判据观察 CI 至转绿；main、dev 最新 CI 三 job（typecheck+lint+156 测试 / test:db / audit）全 success；open PR 清零、远程只剩 dev/main。

**遗留**：无。dev 现领先 main（正常主干态）；后续依赖 PR 由 Dependabot 自动冲 dev。

## 2026-07-13 — 幂等 UoW bug 收口：#29 / #10 关闭 + #8 修复（toSnapshot 失败分类）

**主题**：核对三个幂等 UoW 相关 open issue 的真实状态，关闭已在 A.11 落地的 #29（onBackgroundError 未接线）与 #10（孤儿仓补偿），修复仍真实敞口且已被 A.11 组合根激活的 #8（toSnapshot 在 tx2 内抛错把成功写误判为 failed_retryable）。

**完成内容**：

- **#29 关闭（已修，贴证据）**：`container.ts:46-56` 已把 `onBackgroundError` 接线到 rootLogger.error（event `idempotency.background_error`），tx3 markFailure / 补偿的次级失败不再被静默吞；测试 `idempotent-uow.test.ts:583` 覆盖。
- **#10 关闭（已修，贴证据）**：`project-service.ts:84-88` createProject 走 UoW 时提供 `externalEffect: createRepo` + `compensateExternalEffect: deleteRepo`；UoW 补偿仅在 `cls.final && effectRan && compensateExternalEffect` 三条件同时满足才拆孤儿仓（`idempotent-uow.ts:200-206`）；`project-service.test.ts:162-163` 证 title_conflict 回滚后 deleteRepo 以同参被调一次、`:145` 证成功路径不拆。
- **#8 修复（本次核心，commit `08b2745`）**——根因：tx2 内**裸调用** `opts.toSnapshot(value)`，mapper 违反纯函数契约抛错时逃出 tx2 → 已提交的「业务写+append+markSucceeded」整体回滚 → 外层 catch 落 `classifyFailure` 默认分支误归 `failed_retryable` → 本应成功的写被回滚 + 确定性 bug 被判可重试的**重试风暴** + 次级失败静默（违反不埋雷）。A.11 组合根接入真实 wire mapper 后激活。修复 4 文件：
  - 先改真相源 `docs/backend/data/repository-and-transaction-contract.md` §7.2 补「toSnapshot 失败分类」条款；
  - `errors.ts:77-82` 新增 `SnapshotSerializationError`（独立于 DomainError，内部序列化缺陷的确定性子类，原始错误挂 `cause`）；
  - `idempotent-uow.ts:172-178` tx2 内对 toSnapshot 显式 try/catch → `onBackgroundError("idempotency.toSnapshot", err)` 响亮上报 + 转抛 `SnapshotSerializationError`，tx2 照常回滚（拿不到有效快照不留半成品成功行，原子性不变量不破）；
  - `idempotent-uow.ts:71-73` `classifyFailure` 默认分支**之前**新增 `SnapshotSerializationError → final:true`（`failed_final`，杜绝重试风暴），对外仍 `system.unknown`/500 不泄露内部；
  - `idempotent-uow.test.ts` 新增 2 真 PG 例：①抛 `SnapshotSerializationError` 且 `.cause` 一致 + onBackgroundError 被调 + `countChapters===0`（证 tx2 回滚）；②failed_final replay 二次同 key → `replayed:true`/500/`{error_code:"system.unknown"}` 且业务 fn 未被二次调用（证 final 不可重试）。

**验证**：`pnpm typecheck` 全绿；非 DB 套件 156 passed；`pnpm test:db` 103 passed（8 文件，含 2 新例 + chapter-publish-e2e 真 Gitea 链路经同一改造后 UoW 回归）。commit `08b2745`（`fix(data)`，scope 白名单无 `core` 故归 data 层，pre-commit prettier/eslint --fix + 引用扫描通过）落 `dev`。三 issue 均以 completed 关闭并贴 file:line + 测试证据评论。

**遗留**：修复在 `dev`（本地已 commit，**尚未 push**，故暂无 CI 触发）；随下一次 dev→main 发布 PR 一并推送并观察 CI。follow-up #26（UoW 泛型联合收紧）/#27（cursor 健壮性）/#28（source PG CHECK）仍开，非本轮范围。

> 📌 后续：#8/#29/#10 及 dependabot #62 已随发布 PR **#64** 合入 `main`（merge commit `997b9dc`，main CI `29259786260` 全绿）。

## 2026-07-13 — #14 收敛 repo 冲突→DomainError 翻译（translateRepositoryConflict）

**主题**：清理 A.11 max-effort review 遗留的 #14——createProject/patchProject/createChapter/publish/revert 五处 insert 路径各自手抄 `catch → instanceof RepositoryConflictError + code 匹配 → throw DomainError(补 params)` 样板，重复五份、漏抄即丢 params 或忘 rethrow（维护成本 + 漂移风险）。纯重构、无行为变更。

**对原 issue 建议的修正（关键）**：原建议「让 RepositoryConflictError 携带 params，由 classifyFailure 统一透传，删掉 per-service catch」**会引入回归**，未采纳。原因：`classifyFailure` 只决定幂等记录（replay 路径）落库形状；而**首次（非 replay）**冲突请求的 HTTP 响应由 UoW 外层 catch（`idempotent-uow.ts:207`）**原样 re-throw** 后交 apps/api 全局 `onError`（`error-handler.ts:30`）映射，而 onError **只认 `DomainError`/`AppError`**——放任 `RepositoryConflictError` 冒泡会被吞成 **500 而非 409**。故翻译必须留在 service 边界，让「首次经 onError」与「replay 经 classifyFailure」两路同码同 params。另：实际 **5 处**（非原文 3 处），且第 5 处 revert 是**语义改写**（`chapter.git_ref_conflict → chapter.revision_conflict`，§6.1 不外露内部索引冲突），非透传。

**完成内容**：

- **新增 `packages/core/src/services/conflict-translation.ts`** + barrel 导出 —— `translateRepositoryConflict(err, conflictCode, domainCode, params)`：命中预期冲突码即抛等价 `DomainError`（final），否则返回 void 交调用点 `throw err` 上抛。返回 void 而非 `never`+内部 `throw err`：后者 `throw <unknown>` 触发 `only-throw-error`；把 rethrow 留在调用点的 catch 绑定 `throw err`（规则接受）既 lint 干净、又让编译器强制补 rethrow（漏写则变量 used-before-assigned 编译报错，堵住吞错）。签名允许 `conflictCode ≠ domainCode`，天然覆盖 revert 改写。
- **5 处 catch** 从「4 行样板」降为「1 行数据 + `throw err`」，消除新增唯一索引写漏抄丢 params 的漂移。
- **`classifyFailure` 内 `RepositoryConflictError` 分支保留**（不删），改注释讲清「死分支→防御网」：它是 #8 教训的 defense-in-depth，漏翻译时兜 `failed_final`（确定性错误重试必再抛，绝不落 `failed_retryable` 重试风暴）。
- **文档** `repository-and-transaction-contract.md §10` 补翻译收敛点 + 边界架构理由。
- **tests/core/conflict-translation.test.ts** 5 例（命中翻译含 final/409/params、改写 git_ref→revision、子类 `DraftRevisionConflictError` instanceof、码不匹配放行、非冲突异常放行）。

**验证（零回归）**：`pnpm typecheck` 全绿；非 DB 套件 **161 passed**（14 文件，+5 新单测）；`pnpm test:db` **103 passed**（8 文件，project-service/chapter-service/publish-e2e 真 PG 回归）；api-pipeline 集成测试实测 `POST /revert → 409 chapter.revision_conflict` 证改写路径端到端经 onError 仍正确。commit `06af22a`（`refactor(data)`）落 `dev`，pre-commit eslint --fix + markdown 引用扫描通过；#14 以 completed 关闭并贴证据评论。

**遗留**：commit 在 `dev` 本地，**尚未 push**（dev 领先 origin/dev 1）；随下次 dev→main 发布一并推送观察 CI。follow-up #26/#27/#28 仍开。

> 📌 后续：#14（`06af22a`）+ 本条 progress（`722a0d7`）已 push 到 `origin/dev`，dev CI `29263368704` 全绿。

## 2026-07-13 — #15 patchProject 空 command 短路 no-op

**主题**：清理 #15——全 undefined 的 `PatchProjectCommand` 原会走 `updateProjectMetadata`（`set` 恒含 `updatedAt`）→ 返回非 null → service append **空 payload** 的 `project.metadata_updated` 事件 + bump `updated_at`：无实际变更却污染事件流 + 击穿 `updated_at` 缓存。

**关键判断**：`apps/api` 路由层其实已挡空 body（`routes/projects.ts:87` 空 body 短路，`api-projects.test.ts:267` 锁定「patchProject 不被调」），但那只护 HTTP 入口。issue 点名 bug 在 **service 层**——传输无关的不变量强制层，非 HTTP 调用方 / 未来别的路由传空 command 仍中招。故守卫补在 service（与 #14「翻译必须落 service 边界」同源）。空 PATCH 语义定为 **no-op（非错误）→ 200 + 当前资源**（与已落地的路由层行为一致，未改 400）。

**完成内容**：

- `project-service.ts` `patchProject` 顶部短路：`hasWritablePatchField(command)` 为假 → 不 UPDATE / 不 append / 不 bump，`findProjectById` 回当前资源，**仍强制 not_found**（不存在 / 软删，`current?.deletedAt === null` 同 `getProject` 可见性）。
- 新增模块级纯函数 `hasWritablePatchField`（`Object.values(command).some(v => v !== undefined)`，自适应新字段）。
- **路由层空 body 短路保留**为传输层快路径（defense-in-depth，两层不同职责、各有测试；非 #14 那种可漂移重复）。
- 文档 `repository-and-transaction-contract.md §8.5` 补「空 patch no-op」条款。
- **对抗复核**（多 agent workflow：3 维度 review → 对抗验证）：5 原始发现 → 1 CONFIRMED（空 patch 打**软删项目** → not_found 分支无测试，原测试只覆盖随机不存在 id）+ 4 REFUTED（均「假设性未来重构风险 / 非当前 bug」正确驳回）。据 CONFIRMED 补软删分支用例。

**验证**：`pnpm typecheck` 绿；非 DB **161 passed**；`pnpm test:db` **104 passed**（#15 用例覆盖：空 command → 回当前资源 + updated_at 未 bump + 事件流只 `[project.created]`；空 command 打不存在 id / 已软删项目 → 均 not_found）。commit `169c145`（`fix(data)`）push `origin/dev`，dev CI **全绿**；#15 completed 关闭贴证据评论。

**遗留**：dev 已领先 main（#14+#15 两批，正常主干态），随下次 dev→main 发布 PR 一并入 main。follow-up #26/#27/#28、#9(CSRF 等前端)/#11(volumeId 属 M2)、P0 簇 #30-#35 仍开。

## 2026-07-14 — follow-up 加固三连 #28 / #27 / #26（逐项闭环 + 合 main 前对抗复核）

**主题**：清掉三个 A.11 review 遗留的加固 follow-up，逐项本地验收 + 单独 commit，合 main 前跑一轮多 agent 对抗复核。

**#28（`e930076` `fix(data)`）chapter_versions.source 加 PG CHECK + 读写防御不对称收口**

- 读写不对称：写侧 TS 已限 `ChapterVersionSource`（writer|author|revert），但 DB 层 source 是裸 text 无约束；读侧 mapper 仅 wire `z.enum` 兜底，越界值 → 裸 ZodError → onError 吞成 `system.unknown/500`（listVersions 单条坏行令整页 500）。
- 治本：migration **0002** 加 `CHECK source IN ('writer','author','revert')`（越界值写入即拒，连 BYPASSRLS 系统池也逃不掉）；读侧 enum 退化为纯冗余。source 取值集合三处同步（DB CHECK / core 类型 / wire enum）沉淀到 chapter-mapper 注释 + known-issues。
- **附带修 #36**：`db-migrate.sh` / `db-rollback.sh` 原硬编码只跑 0001 单文件 → 改为按序遍历目录（migrate 升序、rollback 降序），否则 0002 永不被应用。
- 测试：`repositories.test` 原 raw `source='commit'`（越界）改合法 `'author'` + 新增 CHECK 拒绝越界值的正向证据用例。

**#27（`b30b6db` `fix(data)`）keyset 游标健壮性：畸形/跨列表 cursor 翻 400 + 时间戳毫秒精度**

- `cursor.ts` 新增 `decodeAndParseCursor(cursor, schema)`：把「字符集合法但非 JSON」（SyntaxError）与「跨列表/缺字段」（ZodError）都翻 `DomainError('request.invalid_cursor')`（400），否则裸抛经 onError 落 `system.unknown/500`（把「客户端传坏游标」误报成服务器错误）。三个 list repo 统一改调，不再各自裸 parse。
- `project-repository.listProjects` 的 `(updated_at,id)` 游标补 `date_trunc('milliseconds')`（keyset + ORDER BY 两侧），与 listVersions 同款——同毫秒不同微秒的行不再被整组漏翻（跳页）。chapter 游标用整数 chapter_number 无此问题。
- 文档 `repository-and-transaction-contract.md` 补「keyset 游标健壮性约定（三列表 repo 统一）」小节。

**#26（`2b848a8` `refactor(data)`）收紧 IdempotentUowOptions——「E≠undefined ⟺ 提供 externalEffect」类型层强制**

- 原 externalEffect 是与泛型 E 无关的可选属性：钉死非 undefined E 却省略 externalEffect 编译零报错、运行期 effect=undefined 漏给 fn → TypeError（潜在地雷）。
- 改判别式：`IdempotentUowOptions<T,E> = [E] extends [undefined] ? NoEffect : WithEffect`（WithEffect 的 externalEffect 必填）→ 非法组合类型层不可达。实现体用内部宽类型 `IdempotentUowOptionsAny` 承接（避开未解析条件类型的成员访问报错），靠参数逆变整体赋给条件类型签名，无需断言。
- 消费者适配：project-service 把 createProject 的 fn 提取为 `const persistProject: IdempotentUowFn<ProjectRecord, void>`（E=void 由 fn 反推，避开 inference-into-conditional 退化 + eslint no-invalid-void-type）；chapter-service `buildVersionUowOptions` 返回 WithEffect 变体。**零运行时行为变更**。
- 新增 `tests/core/idempotent-uow-types.test.ts`：`@ts-expect-error` 编译期守卫锁定两类非法组合（收紧被移除则 tsc 因「未使用的 @ts-expect-error」失败）。

**合 main 前对抗复核**（多 agent workflow：5 维度 review → 逐条 REFUTE-default 验证，8 agent）：3 CONFIRMED（2 REFUTED），全部采纳，收敛到 `f704bc4`（`fix(data)`）：

- **[HIGH #28]** `0002...down.sql` 缺**表级** `IF EXISTS`——`DROP CONSTRAINT IF EXISTS` 只护约束不护表；stability.yml 是 rollback-first（空库先 db:rollback），降序先跑 0002.down 时 chapter_versions 表尚不存在 → `relation does not exist` → ON_ERROR_STOP 令整个 rollback 挂掉（本地 rollback 在 populated 库跑故没暴露，复核在空库端到端复现）。修：`ALTER TABLE IF EXISTS`。
- **[#27]** 游标「结构合法但取值非法」子集仍冒泡 500：schema 只校验字段为 `z.string()`，不校验合法时间戳/UUID，`{u:"x",i:"y"}` 直到 keyset `::timestamptz`/`::uuid` 强转才在 PG 报错。修：`u/c→z.iso.datetime()`、`i→z.guid()`（宽松、兼容 UUIDv7），非法值直接 ZodError→400。
- **[#27]** chapter/version 列表游标错误路径零测试覆盖（原 diff 只测 project）：补 listChapters/listVersions 的畸形+跨列表+值级非法游标用例。

**验证（每项独立 + 复核后全量）**：`pnpm verify` 绿（typecheck/lint/非 DB **163 passed**，+2 = #26 类型守卫 + #27 api 边界）；`rollback×2`（第二次空库，Fix A 验证）exit 0 + migrate 恢复；`pnpm test:db` **111 passed**（8 文件，+6 = #28 CHECK 拒绝 / #27 project 畸形·跨列表·值级 / chapter·version 游标错误路径 / project 同毫秒不漏页）。四 commit（`e930076`/`b30b6db`/`2b848a8`/`f704bc4`）落 dev，pre-commit markdown 引用扫描通过。

**遗留**：四 commit 在 dev（本地），push origin/dev 观察 CI 后关闭 #26/#27/#28；dev 领先 main 四批（#8 已随 #64 入 main；#14/#15/#26/#27/#28 待本次 dev→main 发布 PR 一并入 main）。#9(CSRF 等前端)/#11(volumeId M2)、P0 簇 #30-#35 仍开。

> 📌 收官（同日）：本批经发布 PR **#65** squash 入 `main`（merge `b31d7694`，main CI run `29273890791` 全绿），#14/#15/#26/#27/#28 均已关闭并贴证据评论。#63/#64 squash 造成的 dev↔main 分叉（仅 append-only 文档冲突）经 `merge origin/main` 回 dev（`c2ee685`，内容 no-op、记录 main 为第二父）消除。另注：**#36「迁移 runner 多文件化」部分已随 #28 的 `db-migrate.sh`/`db-rollback.sh` 目录遍历落地**，只剩「迁移台账表」未做，#36 保持 open。

## 2026-07-14 — #31 DB 连接池加固收口（连接事件走 logger + statement_timeout 双池分档）

**主题**：清 P0 生产就绪簇里的 #31。承 `a60ccff`（超时/回收/GUC 硬上限，已在 main）补齐剩余三项验收；`c651954`（`fix(data)`）落 dev。

**关键认知修正——issue 原文按 node-postgres 心智写，本项目实为 postgres.js**

- **无 `pool.on('error')` 事件**。连接错误实际去向：在途查询被强杀 → reject 到调用方 → service → `onError` 记 error（既有路径）；空闲连接被强杀 → postgres.js 内部透明重连（**无进程崩溃风险**，不像 node-postgres unhandled `'error'` 会崩进程）。故 criterion 2 落为**可见性**而非新增 pool error 事件。
- 源码实证：`src/index.js:425` 用户回调 `options.onclose(c.id)` 只收 connId、error 被内部消费；`connection.js:915` `onnotice(parseError(x))` 只在收 NoticeResponse 时触发（连接终止是 ErrorResponse/socket close，不触发 onnotice）。

**改动（4 文件 + 2 测试 + 文档）**

- **验收项2 连接事件走 logger**：新增 `DbClientLogger` 端口（core 不依赖 pino；apps/api 用 rootLogger 适配注入）。`createPoolEventHandlers`：`onnotice` 从 `()=>{}`（静默吞一切）改为放行 severity≥WARNING（V 字段，回退本地化 S）到 warn——**修掉原本埋掉 PG 警告的雷**；`onclose` 记 debug 连接生命周期（拿不到关闭原因，不谎报 error）。
- **验收项3 statement_timeout 分档**：`DbPoolTimeouts` 加 `systemStatementTimeoutMs`（默认 5min），app 池用严格 `statementTimeoutMs`（30s）/ system 池用宽松值——维护/bootstrap/长任务（对账 sweeper #37）落 system 池不被业务 30s 砍。确认 `meteredLlmCall` 不跨 LLM HTTP 持事务，故分档落**双池角色**而非 per-tx `SET LOCAL`（避免过度工程）。env 加 `DB_SYSTEM_STATEMENT_TIMEOUT_MS`。`idle_in_transaction_session_timeout` 两池同 60s（谁都不该开着事务空转持锁）。
- **验收项4 真 PG 验证**：`tests/db-integration/db-pool-hardening.test.ts`——慢查询触发 57014 + 连接归还（`max=1` 证不拖垮池）/ 双池分档行为 / onnotice 端到端 wiring（`RAISE WARNING`→注入 logger.warn，守接线回归）/ idle-in-tx 事务中止 + 宽 idle 对照钉因果。快线 `tests/core/db/pool-event-handlers.test.ts` 补 severity 过滤单测。docs `repository-and-transaction-contract.md` 补 §5.4。

**对抗复核**（4 视角 workflow：review → 逐条 REFUTE-default 验证，7 agent）：correctness/postgres-api **零发现**；3 CONFIRMED 全收敛——

- **[MEDIUM 诚实]** container.ts 注释笼统写「连接被后端强杀…可见」归因 onnotice/onclose，但 onnotice 不应连接终止、onclose 记 debug 在 prod info 级被吞，与 docs/client.ts 诚实叙述自相矛盾 → 改诚实版（分事件点明可见性边界，在途强杀走既有 onError）。
- **[MEDIUM 测试]** onnotice 端到端 wiring 零覆盖（纯函数单测走不到 buildOptions→postgres()；集成用 NOOP logger 且不触发 notice），删 `onnotice: handlers.onnotice` CI 仍全绿 → 补 RAISE WARNING wiring 测试。
- **[LOW 测试]** idle-in-tx 旋钮无运行时测试（回归保护对称性缺口）→ 补 25P03/连接终止 + 对照用例（实测超时发生在事务空闲瞬间，postgres.js surface 的是 `CONNECTION_CLOSED` 非 25P03，故断言用 `.rejects.toThrow()` + 宽 idle 对照钉因果）。

**验证**：`pnpm verify` **175 passed**（+12）；`pnpm test:db` **115 passed**（+4）；dev CI run `29297905524` success。#31 关闭并贴证据评论。

**遗留**：`c651954` 在 dev，随下一发布 PR 入 main（`Closes #31` 在 dev 不自动生效）。P0 生产就绪簇剩 #30(容器化)/#32(readyz)/#33(生产登录·需设计)/#34(部署外壳)/#35(备份)；轻量自足剩 #13(NODE_ENV fail-open)/#12(resolveSession 每请求 ensureDefaultTenant)/#46(env zod)；#36 迁移台账表仍 open。

## 2026-07-14 — #13 NODE_ENV fail-open 收口（改必填 fail-closed）

**主题**：清轻量自足簇里的 #13（安全加固，非功能 bug）。用户选型「NODE_ENV 改必填」；`3f73bb6`（`fix(api)`）落 dev。

**根因（含 issue 前提修正）**：`config/env.ts` 里 `NODE_ENV: z.enum([...]).default("development")` —— **唯一 fail-open 口子是这个静默默认**。生产漏设 NODE_ENV → 回落 development → `isProduction=false` → session/csrf cookie 无 `Secure`（明文 HTTP 可截获）+ 生产禁 dev-login 硬断言被架空（若 `AUTH_DEV_CREDENTIALS_ENABLED=true` 则可达）。安全网只在 NODE_ENV 精确等于 `"production"` 时生效。

- **修正 issue 原文一处前提**：「写成 prod/staging 也触发」实际**不会**——`z.enum` 早已拒绝未知值（那部分本就 fail-closed，启动即失败）。真正的漏洞只有静默默认。

**改动（3 文件 + 1 新测试）**

- `env.ts`：`NODE_ENV` 删 `.default` 改必填，附 zod v4 `error` 自定义提示。缺失/错值一律校验失败 → `server.ts` `loadConfigOrExit` → `process.exit(1)`，误配置一律**拒启动**。
- `.env.example`：补 `NODE_ENV=development`（经 `set -a; source .env` 喂 `pnpm dev` / `test:runtime`；否则改必填后 smoke check 会红）。
- `tests/integration/config-env.test.ts`（新，此前零覆盖）：缺失/错值拒启动、production→Secure、development/test→非 Secure、生产硬断言不可再被漏设绕过、dev 凭证不全/齐全收窄、ttlMs 换算，共 **8 例**。
- 设计真相源 `security-boundary.md` §6 记录 fail-closed 姿态。

**对抗核实**（体量小，针对性 grep 而非多 agent workflow）：①deploy 仅 `docker-compose.dev.yml`（只起 infra，**不启动 apps/api**），**尚无生产启动路径**（#30/#34 open），故改必填不砸任何现存 prod boot；未来建容器须设 `NODE_ENV=production`（漏设即响亮拒启动＝要的护栏）。②全仓仅 `loadAppConfig` 一处消费 NODE_ENV，无旁路直读、无遗漏。

**选型留痕**：选「改必填」而非「独立 `SESSION_COOKIE_SECURE` flag」——enum 已拒拼写错，唯一漏洞是静默默认，删默认最小且一刀堵住 cookie-Secure 与 dev-login 两处；引入 M1 暂无场景的旋钮属过度工程。代价：所有部署/本地须显式声明 NODE_ENV（本就应如此）。

**验证**：`pnpm verify` **183 passed**（+8 config-env）；dev CI run `29303712591` 三 job 全绿——其中 **database job 的 runtime smoke check 真启动服务器**，端到端验证 `.env.example` 的 NODE_ENV 生效。#13 关闭并贴证据评论。

**遗留**：`3f73bb6` 在 dev，随下一发布 PR 入 main。轻量自足剩 #12(resolveSession 每请求 ensureDefaultTenant)/#46(env zod)；P0 生产就绪簇 #30/#32/#33/#34/#35 全开；#36 迁移台账表 open。

## 2026-07-14 — #12 resolveSession 热路径去重（2 事务 → 1）

**主题**：清轻量自足簇里的 #12（perf 缺陷，非功能 bug）。用户确认按方案修复；分支 `bugfix/issue12-resolve-session`。

**根因**：`resolveSession` 对每个 `/api/v1/*` 请求跑 2 个系统池（BYPASSRLS）事务——`findSessionUser`（事务 1）+ `ensureDefaultTenant → findOwnerTenantByUser`（事务 2），即便 tenant 早已 bootstrap。auth 热路径固定成本翻倍；M1 单用户无感，量上来后每请求白跑一个系统池事务往返。

**改动（3 代码文件 + 1 测试 + 2 文档）**

- `repositories/auth-repository.ts`（port）：`findSessionUser` → `findSessionUserWithOwnerTenant`，返回 `{ user, tenant: TenantRecord | null } | null`（新增 `SessionUserWithTenant` 类型）。仅 `resolveSession` 消费，替换无旁路。
- `repositories/pg/auth-repository.ts`：单查询 `sessions ⨝ users ⟕ tenant_members(owner) ⟕ tenants`。选**整表对象**（`{ user: users, tenant: tenants }`）而非散列——drizzle 对 LEFT JOIN 的整表选择把 tenant 推断为「整个对象可空」，无 owner tenant 时 `row.tenant === null`，narrowing 干净。唯一索引 `tenant_members(user_id) WHERE role='owner'` 保证 LEFT JOIN 至多一行，`limit(1)` 确定。
- `services/auth-service.ts`：① `startSession` 登录时 eager 调一次 `ensureDefaultTenant`（bootstrap 从热路径前移到登录一次）；② `resolveSession` 三态——`null`→401 语义不变；`tenant!=null`→稳态直接返回（**1 事务收工**）；`tenant==null`→自愈退回 `ensureDefaultTenant` 补建（老 session / bootstrap 漏跑不锁死用户）。
- `tests/db-integration/auth-service.test.ts`：加自愈用例（直接建裸 user+session 跳过 bootstrap → resolveSession 补建并幂等）。
- 文档：`m1-api-contract.md` §1.3a「默认 tenant bootstrap」+ /auth/me side-effects、`repository-and-transaction-contract.md` §8.4 同步「登录 bootstrap + join 读 + 自愈」。

**事务账**：稳态请求 **2→1**；成本移到登录（30 天一次）：复登 2→3、首登 2→4。

**刻意不做（避免过度工程）**：①**不折叠事务**——`ensureDefaultTenant` 并发幂等依赖唯一冲突后在**新事务**里重查（PG 插入失败会 abort 当前事务），合并 upsert/bootstrap/createSession 会破坏该不变量（正是 `auth-service.ts` 头注释的坑）；②**不做 Valkey 会话缓存**（issue 标「可选」，M1 低流量不需要，引入缓存失效复杂度属过度）。

**验证**：`pnpm verify` **17 files / 183 passed**；`pnpm test:db` **9 files / 116 passed**（+1 自愈用例，真 PG 下 join 查询与自愈分支均过）。外部契约（`resolveSession` 返回 `{user,tenant}`、401 语义、`/auth/me` 响应）不变，现有 6 用例保持绿。

**遗留**：改动在 `bugfix/issue12-resolve-session`，待 push + 合 dev（本地 bwrap 沙箱坏，git/gh 走 `dangerouslyDisableSandbox`）。轻量自足剩 #46(env zod)/#36(迁移台账表)；P0 生产就绪簇 #30/#32/#33/#34/#35 全开。

## 2026-07-14 — #46 env 收口（PORT 纳入 zod + .env.example 清 NextAuth 残留）

**主题**：清轻量自足簇最后一项 #46（[P2][hardening] config 卫生，非功能 bug）。分支 `bugfix/issue46-env-hardening`；`44f1993`（`fix(api)`）落 dev。

**根因（issue 两条）**：①`server.ts` 直读 `process.env['PORT']` 手写 `readPort` 校验，是「禁止直接 process.env，必须走统一校验层」纪律的最后一处出入；②`.env.example` 陈旧——仍含方案甲已弃的 `NEXTAUTH_URL/SECRET`（误导），却缺 `PORT/AUTH_DEV_CREDENTIALS_ENABLED/DEV_AUTH_*` 等 zod loader 必需/常用项。**环境变量真相源是三个 zod loader**（`apps/api/config/env.ts`、`core/db/env.ts`、`core/adapters/gitea/env.ts`），`.env.example` 只是样例清单。

**改动（2 代码 + 1 测试 + 1 配置 + 1 文档）**

- `apps/api/config/env.ts`：`PORT` 纳入 `EnvSchema`（`z.coerce.number().int().min(1).max(65535).default(3002)`），`AppConfig` 加 `readonly port`，`loadAppConfig` 回填 `port: env.PORT`。默认值命名常量 `DEFAULT_API_PORT` 单一真相源。
- `apps/api/server.ts`：删 `DEFAULT_PORT` + `readPort()`，`serve` 改用 `config.port`。改进：`z.coerce.number()` 用 `Number()`，比原 `parseInt` 更严——`"3002abc"` 原宽松截断成 3002，现 NaN → 抛（fail-closed，对齐「不埋雷」）。
- `tests/integration/config-env.test.ts`：补 PORT 三组——缺省→3002 / 合法 `"8080"`→8080 / 非法 `["0","-1","70000","abc","3002abc"]`→抛。
- `.env.example`：删 `NEXTAUTH_URL/SECRET`；补 `PORT`、`AUTH_DEV_CREDENTIALS_ENABLED`、`DEV_AUTH_*`（可选项注释态）、`SESSION_TTL_DAYS`、`GITEA_TIMEOUT_MS`；顶部加真相源导航（三个 loader）+ 标注 `POSTGRES_*/VALKEY_*/MAILDEV_*/DATABASE_URL` 是 docker-compose/迁移用、不经 loader。**保留** `DATABASE_URL`（`drizzle.config.ts` 迁移 fallback 读它）与全部 docker 基建变量。
- `deployment-and-operations.md` §11：两条「待清理/建议收编」→「已收口 #46」。

**对抗核实**（体量小，针对性 grep 而非多 agent）：①`PORT` 全仓仅 `server.ts` 消费，无旁路；`NEXTAUTH` 全仓 `.ts/.tsx` 零引用（仅遗留在 doc + .env.example），删之不砸 web(:3000) 启动。②smoke check（`runtime-dev-check.sh`）`cp .env.example .env; set -a; source` 后探针**硬编码** `:3002`——`.env.example` 设 `PORT=3002` 且 zod 默认亦 3002，端口一致不会红；新增 `AUTH_DEV_CREDENTIALS_ENABLED=false` 经 `BoolFromEnv`→false、`NODE_ENV=development` 不触发生产硬断言。③`DATABASE_URL` 由 `drizzle.config.ts:11` 用（保留）。

**选型留痕**：判为「刚刚好」——纯边界/配置卫生，无状态机/契约变更，issue body 即规格。PORT 默认沉进 zod `.default()` 而非留 `server.ts` 常量，与 `SESSION_TTL_DAYS` 一致的单源姿态。

**验证**：`pnpm verify` **17 files / 186 passed**（+3 PORT 用例）；prettier `--check` 三改动 TS 文件全过。未跑 `test:db`（本次不碰 DB 层）。

**遗留**：`44f1993` 在 dev（`Closes #46` 在 dev 不自动生效），随下一发布 PR 入 main。轻量自足簇**清空**（#13/#12/#46 全收口，#36 迁移台账表另属 #36 主线仍 open）；P0 生产就绪簇 #30/#32/#33/#34/#35 全开（#33 生产登录需先设计讨论）；M1 功能 #17(LLM Gateway)/#19(章节状态机) 待启。

---

### 2026-07-14 | 开主线前清障批次：CSRF #9/#42 + 审计 #39 + 迁移台账 #36

**主题**：进 M1 功能主线（#17 LLM Gateway / #19 章节状态机）前先「打扫」——清可干净收口的真 bug + 补轻量设计缺口。用户圈定 4 项：#9/#42/#39/#36。

**完成内容**：

1. **#9 CSRF token 签发幂等（真 bug）** —— `GET /api/auth/csrf` 原每次 `randomBytes` 轮换 token 覆盖 `nm.csrf` cookie，多 tab / React 重挂载再拉一次就把 cookie 轮成新值，令另一 tab 在途写的 header（旧 token）与 cookie（新 token）不符 → 误判 403 `auth.csrf_invalid`。改 **read-or-mint**：有 cookie 复用、无（或空串）则新建，多 tab 收敛同一 token。补 `tests/integration/api-auth-csrf-token.test.ts` 3 用例。（`b7cd7e2`）
2. **#42 子项 · CSRF 双提交常数时间比较** —— `csrfProtection` 裸 `header !== cookie` → `crypto.timingSafeEqual`（`timingSafeStrEqual` 先判长度再等长比较），消按字符短路的时序侧信道（纵深防御，token 定长 base64url、长度非机密）。补中间件「等长不匹配」用例。**#42 整体仍 open**（session 哈希入库 / 过期 GC / users RLS 三子项需设计）。（`b7cd7e2`）
3. **#39 依赖审计门禁 + Dependabot（验证关闭）** —— §10 早标「已实现」：CI `dependency-audit`（`pnpm audit --audit-level high --registry=官方源`）+ `.github/dependabot.yml` 均在 `origin/main` 生效，Dependabot 已开 `#48/#49/#50` actions 升级 PR。本地实测 high+ **exit 0**（余 3 moderate 交周更）。贴证据关闭 #39。
4. **#36 迁移 runner 台账（闭合）** —— 多文件遍历已随 #28 落，本次补 `nm_meta.schema_migrations` 账本：`db-migrate.sh` 引导账本→读已应用集合→升序扫、已记录跳过 / 未记录外层事务 apply+记账（原子）；`db-rollback.sh` 按账本 `version DESC` 回滚+销账、空账本 no-op。账本**刻意放 `nm_meta` 非 public**：躲开 0001 `GRANT ON ALL TABLES public → system_role`，否则 0001.down `DROP ROLE` 因残留 ACL 依赖失败令 CI rollback 红。（`9afa6b8`）

**验证**：`pnpm verify` **18 files / 190 passed**（+#9 三 + #42 一 用例）；prettier `--check` 全过；文档链接 check:docs 无悬空。#36 用**独立 throwaway 容器**跑真迁移 SQL 4 阶段全通过——账本表未授权 system_role（解耦成立）、**DROP ROLE 无 ACL 阻塞**、幂等跳过、回滚销账、账本表留存、干净重放。#36 完整 bash 往返交 CI（fresh 容器 migrate→rollback→migrate）。

**对抗核实**：#9 全仓仅 `/csrf` 一处签发 token、`csrfProtection` 一处比对；#42 `timingSafeEqual` 要求等长否则抛→先判长度短路；#36 核实两个守护测试（#11 drift 用显式表白名单 / #12 RLS 只扫带 tenant_id 的 public 表）对 `nm_meta` 账本表双双隐形。

**选型留痕**：均判「刚刚好」——#9 恢复 §1.3a 双提交既定意图（非改契约）；#42 只做低风险常数时间子项，其余留设计；#39 零代码验证；#36 自建裸 SQL 账本（issue 预定，不引 drizzle-kit），过渡态采「一次性重置 dev 库」不做 baseline 采纳逻辑（避免过度工程）。

**遗留**：`b7cd7e2`/`9afa6b8` 在 dev，随下一发布 PR 入 main。**过渡态雷**：现存无账本的 dev 库下次 `db:migrate` 会撞「表已存在」，需一次性重置（`docker compose rm -sf postgres && docker volume rm narrative_maestro_postgres-data` 再 migrate，详 deployment §8）。#42 三子项 / #36 已闭 / #39 已关。下一步进 M1 功能主线或 P0 生产就绪簇（#33 生产登录需先设计）。

### 2026-07-14 | 清障续：#43 文档补漏 + #41 拆分 chapter-service

**主题**：清障批次收官后，继续清两项 P2（用户「开#41、#43」）——#43 纯文档零决策、#41 纯重构（测试保护下小步、行为不变）。

**完成内容**：

1. **#43 文档维护补漏（`c520118`）** —— ① `docs/README.md` 目录树 + 「按问题找文档」表补 `chapter-publish-spec.md`（A.11 真相源）；② `implementation-plan.md` 顶部加**进度真相源横幅**（勾选冻结于规划期、进度以 `archive/progress.md` + GitHub Issues 为准；取 issue 提供的「顶部明示」选项而非逐项勾选——批量勾 30 个 task 本身还会再腐烂）；③ 文档头两套风格统一为**真相源行式**：8 份 backend spec（5 agents + agent-tools/context-orchestrator/llm-gateway）版本戳头 → `定位 | 真相源 | 与 …联动`（路径 token 原样保留不动链接校验），README §维护原则第 2 条明示约定（真相源 spec 用真相源行、不用会腐烂的日期戳；例外顶层规划总览与 `market-research/` 时点调研保留版本戳）。选真相源行为准：版本戳里的冻结日期正是本 issue 抱怨的漂移同源。

2. **#41 拆分 chapter-service.ts 843 行 + 收敛 publish/revert 重复（`67ff6a5`）** —— 单文件读写混装、全仓唯一超 400 行 → 6 个 <400 行内聚文件（最大 262）：
   - `chapter-service.ts` 80（facade：契约 + 组合 + re-export 结果类型，**公开面不变、不改 index.ts**）
   - `chapter-service-support.ts` 200（读写共享 helper + `commitAndMeasureChange`）
   - `chapter-version-read.ts` 181（listVersions/getVersion/diffVersions）
   - `chapter-version-write.ts` 262（写链契约类型 + `createChapterOp` + 共享机制 `buildVersionUowOptions`/`buildVersionTx2Handler`/`VersionWritePlan`）
   - `chapter-publish.ts` 186 / `chapter-revert.ts` 173（两操作各自钩子体，读+预校验+gitea I/O 语义分歧大不合并）
   - publish/revert 共同 tx2 骨架经 `buildVersionTx2Handler` 单源，差异（三锁+清草稿 vs 单锁+不碰草稿 / 事件 kind/payload / source / 冲突码）用 `VersionWritePlan` 策略注入；依赖单向无环（support←write-core←publish/revert←facade，write-core 不 import publish/revert）。

**验证**：`pnpm verify` **18 files / 190 passed**；`pnpm test:db` **9 files / 116 passed**——与重构前基线逐一吻合（行为零变化）；`check:docs` 35 份无悬空。dev CI `29326879793`（Dependency audit + Dev services and migration + Typecheck/lint/tests）全绿。

**两处保真坑**：① **#26 inference-into-conditional 在编排层复现**——泛型 E 传 UoW 条件类型 options 时 WithEffect 变体不可赋 → 让 publish/revert 各用**具体 E** 直调 UoW、tx2 骨架单独抽 handler；② **revert 取 targetSha 正文属 retryable 面**（`idempotencyFinal:false`）——抽取时**不能**用 `callGitea`（那是 final），否则幂等键分类从 retryable 变 final，故保留内联 retryable 包装、只 commitFile 段走共享 `commitAndMeasureChange`。

**选型留痕**：#41 二次拆分（先 4 文件、write.ts 仍 548 → 再切出 publish/revert 各成文件）判「刚刚好」——issue 前提即「845 是全仓唯一超 400」，压到最大 262 才诚实收口；publish/revert 各自 ~180 行是两操作独立不重复的钩子体（重复部分已被 `buildVersionTx2Handler`/`commitAndMeasureChange` 消除），一文件一操作非过度碎片化。

**遗留**：`c520118`/`67ff6a5` 在 dev，随下一发布 PR 入 main。#43/#41 已贴证据关闭。P2 剩 #42 三子项（需设计）/#44 压测；M1 功能主线 #17 LLM Gateway / #19 章节状态机；P0 生产就绪簇 #30/#32/#33/#34/#35（#33 生产登录需先设计）。

### 2026-07-15 | #41 保真点②补回归测试 + 依赖审计门禁迁 osv-scanner

**主题**：用户追问 #41 拆分时提到的两个「坑」是否仍在/有无 issue 跟踪 → 核实后补测试收口 ②；期间 push 触发发现 npm 退役 audit 端点致 #39 门禁全仓 CI 红 → 迁 osv-scanner。

**完成内容**：

1. **#41 两坑核实**（均已消化，非遗留 bug）：① 条件类型退化——已解决，残留仅 publish/revert 各一段 ~13 行 UoW 调用壳（TS 条件类型限制强制、匹配原结构，不值 issue）；② revert targetSha 读 retryable——代码正确但**不变量此前仅注释守、无测试**（盲区早于 #41）。用户选「现在补测试」。

2. **#41 ② 回归测试**（`25d2da5`）—— `chapter-service.test.ts` 加 `revert targetSha 读网络失败 → gitea.unavailable 且幂等 retryable`：`fakeGit.setDown(true)` 令 getFile 抛通用 Error → revert 内联 retryable 包装成 503（幂等键 failed_retryable）；恢复后同 key 同 hash 重试**重新执行成功**（replayed=false）。若误改成 callGitea（final）则重试重放 503 而非重跑 → 用例失败拦回归。test:db 116→117 全绿。

3. **依赖审计门禁迁 osv-scanner**（`4b4ba86` + `536d191`）—— npm 2026-07 退役 `/-/npm/v1/security/audits/quick`（及旧 fallback）端点（410），`pnpm audit`（含 pnpm 10.30.2）命中即 `ERR_PNPM_AUDIT_BAD_RESPONSE` 整体报错退出、`dependency-audit` job 全仓变红（**非查出漏洞**，本地复现确认）。改用 **osv-scanner**（读 `pnpm-lock.yaml`、查 osv.dev）+ `scripts/audit-osv-gate.mjs`：
   - CI 动态解析最新 release 的 linux-amd64 资产下载（避免硬编码版本/资产名猜错）+ scan→JSON + schema 探针
   - gate 分级**优先 GHSA 标签**（`database_specific.severity`，对齐旧 `--audit-level high` 口径）、CVSS 分（`groups[].max_severity`）仅标签缺失回退——**不擅自收紧成 CVSS 阈值**
   - fail-closed：报告缺失/非法 JSON/有漏洞却全无法分级（schema 漂移）→ 阻断
   - 真相源 §10（security-boundary.md）同步更新

**关键坑**：首版 gate 按 CVSS `max_severity`（>=7=high）判，把 uuid `GHSA-w5hq-g745-h8pq`（CVSS_V3 7.5 但 GHSA 标签 MODERATE）误升级 high 阻断——与旧 npm audit 的**标签口径**不符。查 osv.dev 实测 3 通告（esbuild/postcss/uuid）标签均 MODERATE，改标签优先后放行、CI 绿。另坑：repo tsc 开 checkJs 连 `.mjs` 一起查，脚本隐式 any（`score` 参数 / `buckets[sev]` 索引）挂 typecheck job → 加 JSDoc 类型 + 分级桶改 Map。

**验证**：dev CI `29391928206` 三 job（Typecheck/lint/tests 含 117 测试 + Dev services and migration + Dependency vulnerability audit）全绿。gate 本地 5 情形单测全过。

**遗留**：`25d2da5`/`4b4ba86`/`536d191` 在 dev，随下一发布 PR 入 main。osv-scanner CI 用「latest」未 pin（fail-closed 兜 schema 漂移，可后续 pin 版本）。#39 已关（本次为外因 CI 回归修复，贴评论留痕不重开）。

### 2026-07-15 | 精炼 Agent 项目入口

**完成内容**：将根 `AGENTS.md` 收敛为「设计硬门槛 + 按需导航」；移除已由 `docs/` 或 `codex-rules/` 承载的技术栈、选型理由、通用执行纪律与解释细则，并要求已知问题按关键词检索，降低重复注入与上下文噪声。

**验证**：核对全部导航目标存在；本次仅改规则文档，无代码门禁与 UI 验证项。

**遗留**：无。

### 2026-07-15 | codex-rules Topic 化与语义压缩

**完成内容**：新增 `codex-rules/README.md` 唯一工程规则入口，按工作流、TypeScript、测试、资源、Python、Git/CI、Issue、语言、Markdown 图、失败处理和已知问题路由；根 `AGENTS.md` 与 `docs/README.md` 收敛为单入口导航。重写全局入口及 10 份规则文档，删除版本戳、重复清单、可由配置读取的枚举和跨 topic 复述。`known-issues.md` 从事故长文改为四类 Topic 检索表，只保留关键词与稳定规避不变量；历史细节仍由 Git / issue / progress 承载。PlantUML skill 与脚本按需加载且属于可执行实现，保持不变。

**压缩结果**：`codex-rules/` 总量由 75,455 B / 1,230 行降至 28,091 B / 517 行（含未改动的 8,473 B skill + 脚本），减少 62.8%；`known-issues.md` 由 37,772 B 降至 4,813 B；根 `AGENTS.md` 进一步降至 648 B / 13 行。

**验证**：`git diff --check` 通过；`pnpm check:docs` 扫描 35 份设计文档，无悬空引用；新入口与规则间 Markdown 链接逐项核对目标存在。本次无代码、UI 或运行时改动，不运行对应门禁。

**遗留**：`check:docs` 当前只扫描 `docs/`，本次以逐项文件存在性核对补足 `AGENTS.md` / `codex-rules/` 链接；若未来希望自动覆盖工程规则，可单独设计扩展检查器范围。

### 2026-07-15 | 清理失效 known issues

**完成内容**：核对 22 条 Topic 后删除已失效的 `ENV-04`（已停用的 Markdown HTML 预览后台启动路径）与 `GH-01`（当前仓库实测 `gh run list --commit <精确 headSha>` 已正常返回 run）；`GH-02` 删除新版 CLI 已支持的 `gh pr checks --json` 旧限制，仅保留本机 `gh 2.45.0` 仍适用的 `pr edit/projectCards` 故障，并改成“优先升级、旧版复现时才走 REST”的版本限定规则。

**验证**：`git diff --check` 与 `pnpm check:docs` 通过；本次仅改规则索引与历史进度，无代码、UI 或运行时验证项。

**遗留**：本机 `gh` 升级后应重新核对 `GH-02`，若不再复现即可删除。

### 2026-07-15 | #66/#68/#69 收口

**完成内容**：

1. **#66 章节读取补齐所属项目可见性** —— `getChapter` 在同一事务内先取可见章节，再经 `requireOwningProject` 校验所属项目；项目软删除而章节本身仍未删除时，统一精确返回 `chapter.not_found`。补真 PostgreSQL 回归测试，并审计其余章节读取路径均已有同类守卫。
2. **#68 PostgreSQL cursor 参数边界** —— `ChapterCursorSchema.n` 收紧为 PostgreSQL `int4` 可表示范围内的正整数，拦截小数、负数和溢出值，避免扩展查询协议参数触发 `22P02`/`22003` 后冒成 500。按 issue 要求审计同类 cursor 后，同时封住 `timestamptz` 不接受 ISO year `0000`、PostgreSQL text 不接受 NUL 的两条实参路径，并补项目/章节/版本 cursor 真库测试。发现但未顺手改变既有 `{v,sort,...}` 文档与实现 `{u,i}`/`{n}`/`{c,g}` 的接口漂移，留待独立设计确认。
3. **#69 Gitea 响应体超时** —— 将 timeout 生命周期从“收到 headers”延长到 response handler 完整消费 body；create/delete/get/commit/list 五条路径全部覆盖。用真实本地 HTTP stub 发送 headers 和半截 body 后停住，五条路径均在约 150ms 中止；commit 路径确认仍映射为 retryable `gitea.unavailable`。
   **验证**：`pnpm verify` 全绿（18 files / 195 tests）；`pnpm test:db` 真 PostgreSQL 全绿（9 files / 117 tests）；文档链接、Prettier、TypeScript、ESLint 均通过。#69 五个停滞 body 用例实测约 151–156ms 中止。

**遗留**：cursor payload 的文档/实现漂移另立契约任务处理，不与 #68 的输入防御混改。尚未推送或关闭 GitHub issues。

### 2026-07-16 | #67 冲突 current 与幂等重放

**完成内容**：为章节 revision、draft revision、git ref 三类 409 引入强制携带 current 的 `ConflictDomainError`；由 API 注入纯 Zod mapper，把 `ChapterRecord` 映射为各错误码的 wire current。首次失败与同 key 重放冻结同一份 `{ error_code, params, current }`，并精确固定 expected/actual 参数。publish/revert 在条件更新未命中时于同事务重读；若锁仍匹配则按不变量破坏返回 final 500。`insertVersion` 的防御性 23505 因事务将回滚、无法提供可信 committed current，同样 fail closed 为 `system.unknown` 500。普通 `DomainError`、泄漏的 repository conflict、mapper 失败及缺 current 的旧失败快照均不得伪装成 409。

**验证**：`pnpm verify` 全绿（19 files / 207 tests）；`pnpm test:db` 真 PostgreSQL 全绿（9 files / 123 tests）；定向冲突链路测试 4 files / 64 tests 全绿。

**遗留**：尚未推送或关闭 GitHub issue #67。

### 2026-07-16 | #70 LLM 物理 attempt 计量边界

**完成内容**：`resolveUserTimezone` 前移到 provider 外呼前；新增 concrete `ProviderAttemptPlan`，由 Gateway 预选实际 provider / model，adapter 单次只执行一个 attempt。实际模型价格、provider 身份与 multiplier 均在外呼前 fail-fast；失败或 partial usage 与后续重试 / 降级分别落独立流水。M1 Gateway 接线基线定为 `DeepSeek / deepseek-v4-flash`。

**验证**：计量定向测试 19/19；`pnpm verify` 全绿（20 files / 239 tests），文档链接、Prettier、TypeScript 与 ESLint 均通过。

**遗留**：#17 实现 concrete adapter 时须校验 provider 响应 model 不得暗中换模，并对同一 LLMRequest 的归因 / 时区查询做 request-scoped memoize。

### 2026-07-16 | Review 五项已知缺陷修复

**完成内容**：OSV 门禁同时校验扫描器退出码与顶层 `results` schema，异常不再伪装零漏洞；`chapter.create` 在规范化主 hash 外兼容 0003 前 optional 字段省略/null 的等价旧 hash，非等价请求仍冲突；0003 up/down 取消 succeeded 快照的 TTL 截断，并以 0004 修复已记账跳过旧迁移的数据库；`db-rollback.sh` 先捕获并验证账本查询，失败不再误报 no-op；Rule PATCH 使用 JSON/JSONB 规范化比较，`-0`/`0` 同值不推进 revision 或追加事件。

**验证**：`pnpm verify` 全绿（22 files / 246 tests）；`pnpm test:db` 真 PostgreSQL 全绿（10 files / 139 tests）；0002→0003→0004→0004.down→0003.down 隔离迁移往返、`pnpm build`、`pnpm db:check` 均通过。本机已执行旧版 0003 的开发库应用 0004 时实修 421 条成功快照。

**遗留**：改动尚未提交；`db-migrate.sh` 另有同类 process-substitution 状态传播风险，但不属于本轮 review 的五项已知缺陷，未混入本次修复。

### 2026-07-17 | Open Bug Issues 排雷（#75/#76/#78–#84）

**完成内容**：

1. **开发环境安全（#75/#81）** —— Compose 的 PostgreSQL、Valkey、Gitea HTTP/SSH、Maildev Web/SMTP 六个宿主机端口全部显式绑定 `127.0.0.1`；新增统一 `.env` 安全 helper，文件在创建、读取前修复为 `0600`，敏感值通过同目录临时文件原子更新，并拒绝符号链接、非当前用户文件及非普通文件。
2. **项目 API（#76/#78/#79/#83/#84）** —— PATCH 项目标题唯一冲突稳定映射为 `project.title_conflict`；入站 `model_preferences` / `style_config` 增加 16 KiB UTF-8 与 20 层深度边界；项目列表支持严格 `status` 过滤；项目事件 payload 改为稳定 snake_case 字段集并补齐删除时间；DELETE 响应固定为 `{ project_id, deleted: true }`。
3. **章节 API（#79/#80）** —— 章节列表支持严格 `status` / `volume_id` 过滤并保持 keyset 分页；详情新增严格 `include_content=true|false`，内容读取在短事务内确定可见章节、所属项目及权威 Git 定位，事务外读取 Gitea，并区分版本不存在与服务不可用。
4. **分页与资源释放（#82）** —— 项目、章节、版本 cursor 统一为文档规定的固定完整 payload，旧缩写一次性失效；`limit` 改为严格正十进制安全整数并继续按上限截断；双连接池关闭改为全部尝试且不吞错误。
5. **既有修复复验（#66–#69）** —— 所属项目可见性、409 `current`、cursor PostgreSQL 参数边界及 Gitea body 超时均已在当前历史实现，本轮随完整门禁和真依赖测试再次通过。

**验证**：`pnpm verify` 全绿（25 files / 289 tests）；`pnpm test:db` 真 PostgreSQL + 配置启用的真 Gitea E2E 全绿（10 files / 144 tests）；定向新增回归 6 files / 121 tests；`bash -n scripts/*.sh scripts/lib/*.sh`、Compose 配置解析及 `git diff --check` 均通过。

**设计门槛遗留**：#73 需要持久化 createProject operation identity，涉及数据模型/UoW 语义；#74 要求 publish/revert 已提交短路也执行最终 CAS，与当前真相源明确语义冲突；#77 需要新增稳定 413/error code。三项均须先更新真相源并获确认，未混入本轮实现。远端 issue 状态未改，改动尚未提交或推送。

### 2026-07-17 | Open Bug Issues 排雷收口（#73/#74/#77）

**完成内容**：

1. **#73 跨存储幂等恢复身份 + 真实资源 ID** —— 新增 migration 0005：`idempotency_keys.operation_context` 为 nullable、严格 JSON object、最大 4 KiB，并由数据库触发器禁止首次插入后改写。UoW 在 tx1 新记录保存候选，retryable/超时 reclaim 忽略新候选并复用首次值；operation 专属 decoder 在任何外部副作用前 fail closed。`project.create` v1 固定保存 `project_id/default_volume_id`，Gitea path、项目与默认卷都只用持久化身份。成功 `resource_id` 改由 `resourceIdOf(tx2Result)` 提取，publish/revert 无变化短路不再记录未使用的候选版本 ID。两类确定性结果投影失败均回滚 tx2、结构化告警并冻结 final 500。
2. **#74 publish/revert 无变化短路最终并发校验** —— publish 的 `reused+existing` 改为单条三锁条件 UPDATE，匹配才清草稿并推进 `draft_revision`；失配绝不先清草稿。revert 的同类短路改为 `SELECT ... FOR UPDATE` 校验主 revision，仍不碰草稿。两条路径在 Gitea effect 与 tx2 之间发生并发推进时均返回带 current 的 409，不再拼旧版本假成功，也不新增版本/业务事件。
3. **#77 JSON body 解析前硬上限** —— 新增统一动态 body-limit 中间件与 `request.body_too_large`/413：compact 32 KiB、Project 64 KiB、Rule/Outline 256 KiB、Draft 4 MiB；覆盖可信 `Content-Length` 快拒与未知长度流式计数，精确允许上限、`+1 byte` 拒绝。管线固定在业务 auth/CSRF 后、JSON parse 前；auth 路由单独走 compact，未分类写路由 fail closed 到 compact，响应只带 `max_bytes`。
4. **设计与护栏同步** —— 数据模型、Repository/UoW、章节发布、API、安全边界、i18n/error-code 真相源已先更新并获用户确认；PlantUML 抽取编译 1/1 通过。新增 operation context 编译期非法组合守卫、数据库不可变/容量守卫、恢复重试、真实资源 ID、结果投影失败、并发 barrier 与 body-limit 分档/顺序测试。

**验证**：`pnpm verify` 全绿（26 files / 304 tests）；`pnpm test:db` 真 PostgreSQL + 配置启用的真 Gitea E2E 全绿（10 files / 152 tests）；定向非 DB 3 files / 99 tests；migration 0001→0005 fresh apply、roles 重建、完整 down/up 链与 `git diff --check` 通过。

**过程告警**：本次验证曾把 `pnpm db:rollback` 误按“只回最新”理解，但仓库 runner 实际会降序回滚**全部**已应用迁移，因而清空了本机开发库业务数据。随后已 fresh apply 0001–0005、重建 roles 并通过全量真库测试，schema 已恢复；原开发数据无法恢复。稳定规避已新增 `known-issues.md` 的 DB-05：全链 rollback 只用于可丢数据环境，单迁移往返必须使用隔离库。

**遗留**：本轮圈定且具备设计结论的 Open Bug issues 已全部实现；远端 issue 状态未改，改动尚未提交或推送。

### 2026-07-17 | 强化 Git 提交与 CI 工作流规范

**完成内容**：扩充 `codex-rules/rules/git-workflow.md`，明确工作区保护、分支操作授权、完整双语提交信息模板、提交前变更与敏感信息检查、特殊风险边界声明、`git commit -F` 使用要求，以及 push / merge 后必须观察 CI 至 `completed` 且 `conclusion=success` 的完成判据；保留仓库既有分支命名、commitlint 与 GitHub CLI 约束。

**验证**：`pnpm check:docs` 通过（扫描 35 份 Markdown，无悬空引用）；`git diff --check` 通过。

**遗留**：无。

### 2026-07-17 | 全仓一方文件补齐作者与内容摘要

**完成内容**：为 229 个一方维护、支持原生注释的源码、测试、脚本、migration、文档与工程配置统一补齐 `lyty1997（Vincent-lu）`、GitHub 地址和逐文件职责摘要；其中 227 个新增、2 个沿用本轮已写头部。Markdown / HTML comment、TypeScript / JavaScript block comment、Shell / YAML comment、SQL comment 与 PowerShell comment 均按格式适配；BOM、shebang 和 GitHub / Skill front matter 保持解析要求的位置。`.claude/skills` 外部资产、自动生成文件、锁文件、二进制及 JSON 等不支持注释的机器格式明确排除，未错误标记第三方作者。

**规则同步**：在 `codex-rules/rules/language.md` 新增文件头适用范围、固定身份字段、摘要质量、前导内容与排除规则；`codex-workflow.md` 从任何仓库修改都会加载的工作流入口引用该规范。历史 migration 仅增加注释，SQL 语义未改变。

**验证**：全量头部审计 229/229；`pnpm verify` 全绿（26 files / 304 tests）；`pnpm test:db` 真 PostgreSQL 全绿（10 files / 152 tests）；隔离库完成 0002→0003→0004→0004.down→0003.down migration 往返；`pnpm db:check`、Shell `bash -n`、Node `--check`、Prettier 与 `git diff --check` 均通过。

**遗留**：未新增独立 CI 文件头检查器；后续新增文件由工程规则与代码审查约束。

### 2026-07-17 | 测试套件有效性审计与空转用例清理

**完成内容**：逐一审查 36 个测试文件及 459 个运行时用例，结合 AST 扫描核对无断言、条件断言、skip/todo/only、弱断言、纯 mock、自建参考实现和编译期占位。删除 `axmi32-type-contract.test.ts` 的 3 个自测用例：其项目仓储与服务均由测试文件自行实现，无法验证生产实现；将 `idempotent-uow-types.test.ts` 从伪装成 Vitest 的运行时占位迁为纯 `typecheck` 契约文件，保留全部 `@ts-expect-error` 类型护栏但不再计作运行时测试。

**补强内容**：UUIDv7 时间测试改用受控系统时间，精确验证同毫秒与跨毫秒的 48-bit 时间戳；Rule JSONB 改为精确验证 16/32 KiB 上限可接受且上限加 1 字节被拒；`setTenantSession` 断言编译后的 SQL 占位符和 tenant/user 参数，避免只数调用次数；真 PostgreSQL 的 system timeout 与合法 chapter version 写入改为断言查询哨兵和持久化结果；Gitea 请求测试去掉可被后续 optional chain 掩盖的冗余存在性断言。审计后运行时测试为 34 个文件、455 个用例，未发现无断言、无保护条件断言或未说明的 skip。

**验证**：`pnpm verify` 全绿（24 files / 300 tests；docs、Prettier、TypeScript、ESLint、Vitest 均通过）；`pnpm test:db` 真 PostgreSQL + 配置启用的真 Gitea E2E 全绿（10 files / 155 tests）；Gitea 客户端定向 34/34；AST 静态扫描确认唯一条件 skip 仍是显式依赖环境的真 Gitea E2E 门禁，当前环境实际执行而未跳过。

**边界**：本轮只清理测试资产并强化断言，不改变生产代码、接口、数据模型、外部状态或安全边界；未发现需保留为后续任务的已知空转用例。

### 2026-07-18 | #86 PostgreSQL text/jsonb NUL 入站边界

**完成内容**：按已确认设计新增共享 `PostgresTextSchema`，在 API schema 层统一拒绝 PostgreSQL `text` / `jsonb` 无法表示的 U+0000；bounded JSON 递归检查所有层级的 object key、字符串值与数组字符串元素。Project 与 Rule create/patch 全部覆盖，并同步封住审计发现的 Chapter title、L2 草稿、模型名、publish/revert commit message 与 Git ref 入站路径；cursor 改为复用同一共享边界。非法请求稳定返回 `request.validation_failed`，不进入 service、幂等 UoW 或 Gitea。

**验证**：`pnpm verify` 全绿（25 files / 308 tests）；`pnpm test:db` 真 PostgreSQL + 配置启用的真 Gitea E2E 全绿（10 files / 156 tests）；定向共享/API 回归 4 files / 102 tests。真库用例确认 NUL 建项目请求返回 400、`idempotency_keys` 0 行、projects 0 行、fake Gitea create/delete 均 0 次。

**边界**：未触碰真实生产接口、账户、隐私或资金；GitHub issue 在改动提交并推送前保持打开。

### 2026-07-18 | #94 tx2 歧义提交与 poisoned 幂等记录恢复

**完成内容**：幂等成功、可重试失败与终态失败全部收紧为仅允许从 `processing` CAS；失败 CAS 未命中时在同一事务锁定重读，若发现 `succeeded` / `failed_final` 则返回原持久化快照，UoW 直接 replay，不再用迟到失败覆写终态，也不执行外部补偿。新增带稳定 `operation_context` 的 `recoverCommittedResult` 类型边界：恢复器只读并严格核验已提交业务结果，命中后由 UoW 在同一短事务补回成功快照；确定性不匹配冻结 final `system.unknown` 并告警，普通查询故障仍保持 retryable。

**Project 恢复证明**：`project.create` 在任何 Gitea 调用前核验 context 指向的项目、指定默认卷及 `project.created` / `volume.created` 两条事件；项目初始命令字段、空配置、CNY、Git 路径、未删除状态、默认卷全部字段、事件 stream/revision/actor/entity/payload/trace 与同事务时间均须精确一致。历史 poisoned 行完全匹配时原子恢复 `succeeded`，不再建仓、重插项目/卷或追加事件；主资源存在但任一证据不匹配时不调用或删除 Gitea、不改业务行，冻结 500 交人工对账；主资源不存在才继续原 create-or-get 流程。

**验证**：`pnpm verify` 全绿（25 files / 308 tests；文档、Prettier、TypeScript、ESLint、Vitest 全通过）；`pnpm test:db` 真 PostgreSQL + 配置启用的本地真 Gitea E2E 全绿（10 files / 163 tests）。故障注入在真实 PG transaction resolve/COMMIT 后才向调用方抛错，确认当前请求 replay success、后续同 key 直接 replay，Gitea 仓、项目、默认卷及两条事件均只创建一次；另覆盖 final 分类时禁止补偿、历史 poisoned 精确恢复、不匹配冻结、两种终态不可逆与迟到成功拒绝。

**边界**：未批量迁移或猜测修复历史 poisoned 行；只在用户同 key 重试时按完整审计证据恢复。未触碰真实生产接口、账户、隐私或资金；真实外部调用仅限本地开发 Gitea 测试资源并由套件清理。GitHub issue 在改动提交并推送前保持打开。

### 2026-07-18 | #93 OSV UNKNOWN advisory fail-closed

**完成内容**：供应链审计门禁不再把 `UNKNOWN` advisory 并入 moderate/low 放行桶；任一漏洞缺少可识别 GHSA severity 且无法从 OSV group CVSS 聚合分回退时，无论同报告是否另有可分级漏洞，均列出 package/advisory 后 fail-closed。CI 步骤继续直接执行 gate 脚本并传播非零退出码，已知 LOW/MODERATE 仍交 Dependabot 周更，HIGH/CRITICAL 仍立即阻断，既定严重度策略未收紧。

**验证**：定向 `pnpm exec vitest run tests/scripts/audit-osv-gate.test.ts` 11/11 通过；完整 `pnpm verify` 全绿（25 files / 316 tests，文档链接、Prettier、TypeScript、ESLint、Vitest 均通过）。脚本回归矩阵覆盖非法/缺失 schema、空报告、LOW/MODERATE 放行、HIGH/CRITICAL 阻断、全 UNKNOWN、MODERATE+UNKNOWN 混合报告、CVSS 回退及 GHSA 标签优先级；混合恶意包通告真实启动 gate 子进程，确认非零退出并在 stderr 精确列出 `package + MAL-*`。CI workflow 继续以独立 step 直接执行该脚本，非零退出码无吞错路径；远端 CI 待提交推送后验收。

**边界**：仅改变 CI 供应链审计的未知分类安全边界；不安装或升级依赖，不访问真实账户、生产环境、隐私或资金。GitHub issue 在改动提交、推送且 CI 验收通过前保持打开。

### 2026-07-18 | #91 request-hash 源码裸 NUL 清理

**完成内容**：将 `request-hash.ts` 中嵌入的真实 0x00 改为源码转义 `"\u0000"`，运行时分隔符及既有 request hash 字节语义不变；Repository 与 API 真相源同步明确 NUL 分隔符，避免后续按无分隔拼接误改。新增 `check-no-nul.mjs`，从 Git 索引与未忽略的新文件中选择一方源码/文档扫描，明确排除二进制扩展、vendor/third_party 与外部 `.claude/skills` 资产；门禁接入 `pnpm verify` 和 pre-commit。

**验证**：修改前 request-hash 9/9 基线通过；修改后定向 2 files / 12 tests 通过，同一组 golden/兼容 hash 完全不变，fixture 精确识别裸 NUL offset，真实仓库扫描为 0。`file` 已将目标识别为 UTF-8 JavaScript；`git check-attr` 确认 `text=set` / `diff=set` / `merge=text`，普通 diff 恢复逐行展示。完整 `pnpm verify` 全绿（26 files / 319 tests；文档链接、裸 NUL 门禁、Prettier、TypeScript、ESLint、Vitest 均通过）。

**边界**：不改变 request hash、幂等 key、API、数据库或外部状态；不扫描明确的第三方/二进制资产。GitHub issue 在提交、推送且 dev CI 验收通过前保持打开。

### 2026-07-18 | #88 migration down 与账本读取 fail-closed

**完成内容**：`db-migrate.sh` 不再用 process substitution 承载账本查询；改为先在 `pipefail` 下以受守卫的 command substitution 捕获输出，连接/SQL/schema 任一失败都明确退出，只有查询成功的空输出才解释为 fresh 账本。0005 down 同时使用表级 `ALTER TABLE IF EXISTS` 与列级 `DROP COLUMN IF EXISTS`，缺少 `idempotency_keys` 时可在 `ON_ERROR_STOP=1` 下安全空跑。运维真相源补齐账本失败与 safe-empty 规则，已知问题记录 Bash 子进程退出码和父/子对象两级 IF EXISTS 陷阱。

**测试护栏**：新增 fake-docker runner 单测，覆盖账本失败不下发 migration、合法空账本原子 apply、已有账本重复 migrate 全跳过；新增隔离 PostgreSQL 脚本，用随机临时数据库与合成 migration 实跑 empty → up → repeat → down → empty rollback，并构造缺 `version` 列的真实畸形账本验证 `psql -v ON_ERROR_STOP=1` 非零会阻断，另直接空跑 0005 down。CI database job 接入该隔离脚本，既有完整 0001–0005 rollback/re-apply 链保持不变。

**验证**：迁移/回滚 runner 定向 2 files / 5 tests 通过；`bash -n` 与 `git diff --check` 通过。`pnpm test:migrations` 在真实 PostgreSQL 中完成 empty/repeat/up/down/safe-empty/query-failure 六段隔离矩阵，`ON_ERROR_STOP=1` 下 0005 缺表仅 NOTICE、畸形账本明确非零且未创建 marker，结束后数据库目录回读 0 个 `nm_mig_runner_%` 残留。完整 `pnpm verify` 全绿（27 files / 322 tests），`pnpm test:db` 真 PostgreSQL + 本地 Gitea E2E 全绿（10 files / 163 tests）。完整 0001–0005 rollback/re-apply 待 dev CI 在一次性环境复验。

**边界**：测试只创建并清理随机临时数据库，不对开发业务库执行全链 rollback，不访问生产库、真实账户、隐私或资金。GitHub issue 在提交、推送且 dev CI 验收通过前保持打开。

### 2026-07-18 | #17 LLM Gateway 流式计量接口落地

**完成内容**：按已确认的流式计量设计完成 transport-neutral `callStream(request, observer)`：Gateway 持有并持续消费 provider 流，客户端断开只分离 observer，不取消上游计量；终态 Promise 在准确 usage 写入不可变 ledger 后才返回 `usage_event_ids`。每个物理 attempt 使用独立 `call_id`、provider/model 与计量流水，M1 只允许在尚未输出 content/thinking 时对网络、超时或短 `Retry-After` 限流重试一次，语义输出后失败不重试。HTTP/Writer mapper 统一生成单调 sequence、稳定错误码与唯一 `done` 终帧，并强制成功终态至少关联一条 succeeded usage。

**Provider 与防御边界**：新增 mock 与 DeepSeek OpenAI-compatible streaming adapter；DeepSeek 请求强制 terminal usage，严格解析 UTF-8/SSE、限制行与事件尺寸，校验响应 model/request id、terminal usage 位置、token 算术及 cache hit/miss 拆分，成功缺 usage 或协议漂移均 fail closed。timeout、reader、AbortSignal 和 response body 资源在所有终态释放；本轮未调用真实 DeepSeek，也未读取或写入真实 API key。

**测试护栏**：新增 adapter、Gateway、SSE wire mapper 与计量集成回归，覆盖流中断、超时清理、错误重试边界、observer detach、ledger 失败、stream/terminal 内容不一致、大 chunk Unicode 安全切片、usage 先落账后发帧及终态不变量。

**验证**：定向 LLM 测试 4 files / 50 tests 通过；`pnpm verify` 全绿（文档链接、裸 NUL、Prettier、TypeScript、ESLint，完整 Vitest 30 files / 370 tests）；`pnpm test:db` 真 PostgreSQL + 本地测试依赖 10 files / 167 tests 全绿；`pnpm build` 完成 API typecheck 与 Next.js production build；未调用真实 LLM provider。

**边界 / 遗留**：Writer / Agent 将 logical aggregate 写入 `llm.stream_completed` / `llm.error_occurred` 的业务接线仍归对应 Track B 任务；M3 五层路由、跨 provider 降级、切片与用户介入不提前进入 M1。当前改动尚未提交、推送或关闭 #17，任务在合并主干并通过远端 CI 前保持 `[→]`。

### 2026-07-18 | Issue 子任务拆解与批量推进规则

**完成内容**：扩充 `codex-rules/rules/issue-workflow.md`，把复杂任务的标准颗粒度固定为“一个主要不变量 + 一套独立验收证据”，要求每个子任务写明范围 / 非范围、`blocked-by / blocks`、正常与反例证据、实际关闭证据；删除旧的按模块数量机械拆分口径，改为按真相源、状态机、事务边界、fixture、可独立失败 / 回滚能力判断是否继续拆分。

**批量执行与交接**：父任务设计和拆解经确认后，主执行者按真实依赖顺序自主推进，不再要求逐项重复确认；每个子任务完成后记录不变量、稳定失败形态、接口 / 数据 / 事务变化、验收命令、偏差风险与下游禁止重新解释的约束。跨会话时依靠持久化真相源和交接摘要恢复，并在下一项启动时只定向重载直接相关上下文。同步明确 subagent 只承担边界独立的复核或实现，主执行者仍对共享契约、diff、独立验收与父 issue 最短集成链负责。

**验证**：`pnpm check:docs` 通过（扫描 35 份 Markdown，无悬空引用）；`git diff --check` 通过。

**边界**：仅修改项目工程规则、索引与进度台账，不改变产品设计、生产代码、接口、数据模型或外部状态；未执行 push 或其他远端写操作。

### 2026-07-18 | ContentSafetyService 与发布 L3 合规门禁

**完成内容**：实现由版本化 YAML 驱动、启动时严格校验的 `ContentSafetyService`，文件加载器与内存工厂共享非空、字段、重复项和 PostgreSQL 文本安全边界，禁止空表静默放行；使用 Aho-Corasick 单遍扫描草稿正文，并统一以 UTF-16 半开区间返回命中位置。新增共享结果与专用 422 错误契约；发布链路在任何 Gitea 调用前执行合规检查，命中时冻结 `failed_final` 幂等快照，同 key 重放返回完全相同的 `blocked_terms`，不会创建 commit、revision 或 version。适配器返回畸形结果时 fail closed 为终态 `system.unknown` 500，避免可重试死循环。

**事务与审计边界**：幂等 UoW 新增窄化的 `onFinalFailure` 钩子，仅在当前请求成功把 `processing` CAS 为 `failed_final` 后、同一 PostgreSQL 事务内追加 `content_safety.blocked`；重放、retryable、既有终态和 tx2 歧义成功均不会重复或误写事件。EventStore 只记录来源、最高严重度和 `SHA-256(term) + category + severity + occurrence_count` 汇总，不保存命中明文、草稿正文或位置。

**验证**：Content Safety 与 API 定向回归 2 files / 114 tests 通过；`pnpm verify` 全绿（31 files / 384 tests，含文档链接、裸 NUL、Prettier、TypeScript、ESLint 与完整 Vitest）；`pnpm test:db` 在真 PostgreSQL及配置启用的本地 Gitea 环境全绿（10 files / 169 tests），覆盖 422 首次请求与精确重放、零 Gitea 副作用、业务行不变和单条脱敏审计事件；`pnpm build` 完成 API typecheck 与 Next.js production build。17,500 UTF-16 code units / 38 词本地 warm benchmark 平均 0.903 ms，满足既定 5 ms 门槛。

**边界 / 遗留**：未调用生产接口、真实 LLM 或真实账户，也未接触资金与隐私数据。该实现消除了 #19 验收所依赖的 Content Safety 缺口，但 #19 的草稿 PATCH 主功能仍须按其独立验收项实现；本轮不关闭 #19，改动尚未提交或推送。

### 2026-07-19 | Issue 树形拆解与调试记录归档规则

**完成内容**：扩充 `codex-rules/rules/issue-workflow.md`，允许复杂任务递归拆成父 / 子 Issue 树，并要求需要独立验收、跨会话协作或持续调试的子任务创建独立 issue、挂到直接父节点。规则明确父子关系只表达范围归属，执行顺序仍由 `blocks / blocked-by` 单独表达；叶子节点继续遵守“一个主要不变量 + 一套独立验收证据”的颗粒度。

**记录与关闭边界**：要求调试输入、基准环境、排查命令、脱敏日志、已排除假设和根因结论按时间归档到最近的问题节点，跨节点决议归档到共同父节点及相应真相源。节点移动时必须保留关系与历史去向；父 issue 只有在全部后代闭环、最短集成链通过且必要调试 / 关闭证据已归档后才能关闭。

**验证**：`pnpm check:docs` 通过（扫描 35 份 Markdown，无悬空引用）；`git diff --check` 通过。

**边界**：仅修改工程执行规则与进度台账，不改变产品设计、生产代码、接口、数据模型或外部状态。

### 2026-07-19 | 内容安全可达缺陷簇 #98 / #99 / #100 闭环

**背景**：承 2026-07-19 代码审查双视角复核（tracker #72），落地 A 组三条**可达**内容安全缺陷（B 组 7 条仍挂 #17/#19 作接线前置项）。

**完成内容**：
- **#99**（`c35b1cc` fix(api)）revert 回退历史版本补 L3 内容安全门禁：externalEffect 取到目标正文后、任何 Gitea 写之前 `check(target.content,"commit")`，命中 commit 前终止（零副作用）。决策 (b) 用专属 `content_safety.revert_blocked`（≠ publish `content_safety.blocked`）驱动前端"改选其他版本/从当前正文重编发布"引导；两码单源 `CONTENT_SAFETY_ERROR_CODES`、冻结体 schema 放宽枚举、response 重放按集合识别；publish/revert 脱敏审计收敛单源 `buildContentSafetyAudit`（publish 同步去重）。
- **#98**（`f4dc2a5` fix(api)）匹配前归一化抗规避：词表/正文统一段级 NFKC（starter+组合记号整体重组 NFD）+ 剥零宽/不可见字符 + 段对齐偏移映射（positions 回指归一化前原文、非规避纯中文退化恒等）；term 归一化空则 fail-loud。
- **#100**（`f4dc2a5`，随 #98 合并）scan 改 Map 惰性分配 + 只遍历命中项，去除全词表分配与重扫。

**验证**：core 16 用例（含零宽/全角/NFD/空词/精确位置 evasion）+ 门禁 `pnpm verify` 全绿（31 files / 389 tests）+ `pnpm test:db` 全绿（10 files / 170 tests，publish 精确位置与 revert 拦截均回归）；dev CI `29673423236` 三 job（typecheck-lint-test / dev-services-migration / 依赖审计）success。三 issue 贴证据关闭 + #72 tracker 更新。

**真相源**：`content-safety.md` §1/§2/§3、`m1-api-contract.md` §9/§2.2b、`chapter-publish-spec.md` §1/§3.2/§6。

**边界 / 遗留**：前端 i18n `zh-CN.ts` revert 专属引导文案顺延至前端 i18n 落地（后端 `error_code` 契约已就位）；未触及生产接口 / 真实 LLM / 资金隐私。两 commit 分批入 origin/dev。

### 2026-07-19 | #19 章节状态机 + L2 草稿保存端点闭环（M1.A.09）

**背景**：先设计 / API 对齐经用户确认（四决策）→ 改真相源文档 → 编码。#19 依赖的状态机基建（`ALLOWED_CHAPTER_TRANSITIONS` / `chapterTransitionAllowed` / `applySubmitForReview` / `draft_substate`）在 A.05/A.08/A.11 已就位；本轮补齐缺口 `PATCH /api/v1/chapters/{id}/draft` + `draft_revision` 冲突 + 状态门禁 + F4 命中位置上限。

**四决策（用户拍板）**：① L2 草稿**不扫内容安全**（只 L3 publish/revert commit hook 扫）→ draft 端点错误面移除 `content_safety.blocked`；② **F4** positions `.max(100)`（截断正文序前 100，`ok=false` / count / severity 不变）；③ `chapter.draft_autosaved` 事件**延后**（本轮只落持久化）；④ 状态门禁 `{USER_REVIEW, APPROVED}` 落 **service 层**（不变量守卫不依赖前端渲染入口）→ `chapter.edit_not_allowed(422)`；`client_updated_at` schema 校验但不入 command（`draft_revision` 才是并发权威锁）。

**完成内容**：
- **F4（`1585432` fix(api)）**：`MAX_POSITIONS_PER_TERM=100` 单源 `packages/shared`（`ContentSafetyPositionSchema` 数组 `.max(100)`）+ core `content-safety-service` scan 每 term 满 100 停止收集偏移；`scan` 直接构造 `ContentSafetyResult` 不过 schema，消费方 `parseContentSafetyResult` 才校验 → 截断阈值与 schema 上限必须同源，否则 >100 命中被 fail-closed 拒。
- **saveDraft（`b7d96fb` feat(api)）**：`SaveDraftCommand` → `ChapterService.saveDraft`（`withTenantTransaction` 非幂等）：可见性 / 归属守卫 → 状态门禁 → `repo.saveDraft` 捕获 `DraftRevisionConflictError` **同一事务内重读**构造带 `current` 的 `chapter.draft_revision_conflict(409)`（`chapterWriteInvariant` 守卫锁值仍匹配的实现损坏）；不能用 `translateRepositoryConflict`（其 `domainCode` 类型层禁传 ConflictErrorCode）。wire `draftSaveResultToResource`（`sync_status:"saved_to_l2"`）+ route `PATCH /:chapterId/draft`。基建（`DraftPatchRequest/Response` schema、CSRF 覆盖非安全方法、body-limit `draft` 档、repo `saveDraft` bump `draft_revision`）早已就位。

**验证**：门禁 `pnpm verify` 全绿（31 files / 393 tests，含 +2 F4 单测）+ `pnpm test:db` 全绿（10 files / 178 tests，+8 saveDraft 集成：幸福路径 / APPROVED / 状态门禁 ×3 / 锁冲突带 current / **L2 不扫回归**含黑名单词草稿仍保存 / not_found）+ 2 HTTP（200 响应映射验 `client_updated_at` 不透传 / CSRF 缺失 403 `auth.csrf_invalid`）。分两批 commit rebase 到 Dependabot（#95/#96/#97）之上入 origin/dev，CI `29683495766` 三 job success。

**真相源**：`m1-api-contract.md` §2.2b（positions 上限）+ §7.5（draft 错误面移除 `content_safety.blocked` / L2 不扫理由 / 后端 service 层状态门禁）；`content-safety.md` §1（positions 上限）+ 编辑器应用时机（PATCH /draft 端点不扫）。

**边界 / 遗留**：`draft_autosaved` EventStore 事件顺延；未触及生产接口 / 真实 LLM / 资金隐私。

### 2026-07-19 | #17 LLM Gateway 装配点 + 真 PG 计量证据（DoD 忠实收口，保持 open）

**背景**：承 2026-07-18「#17 LLM Gateway 流式计量接口落地」（网关内核 `63f4098` 已就位）与 2026-07-19 代码审查复核「LlmGateway 生产零实例化」的 latent 结论。本轮按方案 A（DoD 忠实收口）补齐 #17 DoD 剩余缺口——「出输入输出证据」+「生产可实例化」，**不并入**完整 Writer `/generate` 端点（其依赖尚未建成的 Valkey streaming 租约 / 配额执行拦截 #38 / 上下文装配，属独立 Writer 切片）。三档范围（A DoD 忠实 / B +dev 直连端点 / C 全量 Writer）经用户确认选 A。

**完成内容**：
- **env loader（`63e1df6` feat(llm)）**：`packages/llm/src/env.ts` `loadLlmConfigFromEnv` 在系统边界 zod 校验 `DEEPSEEK_API_KEY`（**可选**，缺则 `deepseek=null` 不 fail-fast，对齐「key 未就绪先用 mock 开工」）/ base URL（`.refine` 校 http(s)，复用 gitea idiom）/ timeout / 默认模型；pricing **不入** loader（官方定价配置数据由组合根注入，`cost.ts` 不内置假价）；canonical 模型 `deepseek-v4-flash`（spec §10 单源）。
- **装配工厂（`63e1df6`）**：`gateway-factory.ts` `createLlmGateway` 是 Gateway **唯一装配点**——注册 provider、钉死 M1 极简路由、注入计量依赖；DeepSeek 有 key 优先、`mockProvider?` 兜底（dev/test）、两者皆无**装配期 fail-fast**（不静默降级到假流）；**暂不塞 container**（无消费者不建死单例，Writer 接线时再消费）。
- **真 PG 计量证据（`2050dc9` test(llm)）**：`tests/db-integration/llm-gateway-metering.test.ts` 用 mock provider + 真 `withTenantTransaction` 跑通 `callStream → WriterSseMapper 严格递增 SSE → meteredLlmStream 落 llm_usage_events`，回读校验；①幸福路径成本 322（input100×2 + output20×6 + cacheHit10×0.1×2）+ 事件序列；②retry 首 attempt `llm.rate_limited` 无输出→重试成功，两条 usage 都落库（失败也记账，成本 [200,322]）。
- **DeepSeek 真 key smoke（`2050dc9`）**：`tests/llm/deepseek-smoke.test.ts` key-gated（`LLM_DEEPSEEK_SMOKE=1` + `DEEPSEEK_API_KEY`）默认跳过、CI 不触网；W1 到 key 手跑贴证据。

**验证**：门禁 `pnpm verify` 全绿（393 passed + 1 skipped，skip = deepseek-smoke）+ `pnpm test:db` 全绿（11 files / 180 tests，178 → +2 计量集成）；分两批入 origin/dev，dev CI `29692127474` 三 job（依赖审计 / typecheck-lint-test / dev-services-migration）success。

**真相源**：`docs/backend/services/llm-gateway-spec.md §10`（M1 配置装配：配置源 `loadLlmConfigFromEnv` / 单一装配点 `createLlmGateway` / pricing 组合根注入）；`.env.example`（`DEEPSEEK_*` 段 + 四个 zod loader 清单）。

**边界 / 遗留**：**#17 保持 open**——唯一遗留是 DeepSeek 真实端点的端到端证据（等运维 W1 key 跑 smoke），本 issue 早已预期「端到端联调等真 key」，key 就绪跑绿贴证据即可 close；`implementation-plan.md` A.12 相应保持未勾。完整 Writer `/generate`（状态机迁移 / Gitea 提交草稿 / 配额执行拦截 / 四类事件）另开 Writer 切片 issue。未调用真实 LLM / 真实账户 / 资金隐私。

### 2026-07-20 | LLM 环境配置审查缺陷修复

**完成内容**：修复 `LLM_DEFAULT_MODEL` 只参与路由、未同步 provider `contextLimits` 的接线遗漏；M1 canonical id 与真实 wire id 现在共享同一集中维护的容量元数据，`deepseek-chat` 等已配置覆盖不会再于外呼前误报 `llm.provider_unsupported`。同时在导出的 Zod 字段 schema 内将 trim 后为空的可选 `DEEPSEEK_API_KEY` 归一化为未配置，使 `.env.example` 的 `DEEPSEEK_API_KEY=` 正确得到 `deepseek=null`；非空 key 仍 trim，其他非法类型继续 fail closed。

**测试护栏**：新增 `tests/llm/env.test.ts`，覆盖 key 缺失、空串、纯空白、非空值 trim，以及真实 wire 模型容量随 loader 进入 provider 并实际到达 mock fetch 边界；测试在修复前精确复现两类失败，修复后定向 LLM 套件 15 passed、真实网络 smoke 1 skipped。

**验证**：`pnpm verify` 全绿（33 files / 398 passed + 1 skipped；文档链接、裸 NUL、Prettier、TypeScript、ESLint、完整 Vitest 均通过）。首次沙箱内验证因 `check:nul` 启动只读 Git 子进程报 `spawnSync git EPERM`，按失败处理规则获批在沙箱外重跑后通过。

**边界**：仅恢复既有 LLM 配置契约，不新增环境变量、provider、模型家族或错误码，不调用真实 DeepSeek，不读取真实 key，不修改范围、架构、状态机、数据模型或公开接口。

### 2026-07-26 | 合并后新发依赖安全公告修复

**背景**：#104 / #105 的 PR 检查完成后，依赖链对应的 high / critical 公告才发布或进入 OSV，导致合并后的 `dev` 依赖审计变红；两次常规升级没有引入这些公告，#106 的开发工具周更也不能修复生产依赖链。

**完成内容**：直接升级 Next.js `16.2.12`、next-auth `4.24.15`、`@auth/drizzle-adapter` `1.11.3`（传递收敛 `@auth/core` `0.41.3`）；使用父依赖限定 override 将 `next>postcss` 固定到 `8.5.23`、`next>sharp` 固定到 `0.35.3`、`minimatch@10>brace-expansion` 固定到 `5.0.8`、`ajv@8>fast-uri` 固定到 `3.1.4`，避免无边界全局替换，并同步刷新 pnpm lockfile。

**验证**：`pnpm install --frozen-lockfile` 完成，随后纯离线 frozen install 复核可重现；经官方 SHA-256 校验的 OSV-Scanner `v2.4.0` 使用官方 npm 离线数据库扫描 lockfile 399 个包，仓库 gate 汇总 `CRITICAL 0 / HIGH 0 / MODERATE 1 / LOW 0 / NONE 0 / UNKNOWN 0`，唯一 moderate 为现行策略放行的 esbuild 公告；`pnpm verify` 全绿（31 files passed + 1 skipped，393 tests passed + 1 skipped）；`pnpm test:integration` 全绿（11 files / 216 tests）；`pnpm build` 完成 API typecheck 与 Next.js `16.2.12` production build；提交标题通过 commitlint，`git diff --check` 通过。

**边界 / 遗留**：不改变产品范围、架构、API、状态机、数据模型或错误码，不含应用源码与 migration，不接触生产账户、真实数据、隐私或资金。`next>sharp` / `next>postcss` 是上游尚未原生声明安全版本时的临时、父级限定安全 override，已由原生模块加载、CSS 编译和 production build 验证；待 Next.js 原生支持相应安全版本后移除。#106 保持独立，不与本次安全修复混合合并。

### 2026-07-26 | Dependabot / CI 治理复核与供应链加固

**决议**：`main` 保持默认、长期维护与发布分支，`dev` 继续作为 owner 人工维护的开发分支；安全修复若先进入 `main`，须在下一次发布前正向同步到 `dev`。当前私有仓库套餐不支持强制 Branch Protection / Rulesets，本项目不为此升级，合并 `main` 前人工核对三项 CI job。Stability 定时任务保持只监控默认分支 `main`。CD 仍按既有 M5 规划推进，本轮不提前实现。

**完成内容**：GitHub 远端启用 Dependency Graph、Dependabot Alerts 与 Dependabot Security Updates，并通过官方状态端点回读确认。Actions 全部改用官方 tag 解引用后的完整 commit SHA，所有 workflow 显式限制 `contents: read`；osv-scanner 固定 `v2.4.0`，下载后强制校验 GitHub release 资产 SHA-256。新增每日 `main` / `dev` 矩阵依赖审计，任意漏洞均保持专用任务红灯，弥补新漏洞只能等 push/PR 才发现及 `dev` moderate/low 无默认分支告警的窗口；PR/push 仍只阻断 high/critical。Dependabot 增加 `/deploy` Docker Compose 生态。开发 Compose 四个镜像保留 tag 并固定 OCI index digest，避免浮动镜像静默换内容。

**验证**：GitHub API 复核 checkout/setup-node/pnpm action SHA 与 OSV 资产 digest；四个 OCI digest 均通过 registry manifest 解析，`docker compose --env-file .env -f deploy/docker-compose.dev.yml config --quiet` 通过。Prettier、Node 语法检查与 `git diff --check` 通过；完整 `pnpm verify` 在沙箱外通过（32 files passed + 1 skipped，398 passed + 1 skipped；skip 为真 DeepSeek key smoke）。首次沙箱内门禁命中已知 ENV-12 `spawnSync git EPERM`，按规则在沙箱外完整重跑，不跳过裸 NUL 扫描。

**边界 / 遗留**：M1 Playwright 全链路仍依赖未完成的 Track B/C，当前静态首页不足以诚实代表 M1.D.04；核心覆盖率门禁也须合并真实 PG suite，并按工程规则对 Auth/Tenant/EventStore/LLM Gateway/状态机/Context Orchestrator 执行更严格的 80%，不能用缩小统计范围凑数。两项保留在 M1 计划，待生产模块与 UI 链路齐备后落地。本轮不改变应用接口、状态机、数据模型或 CD 范围。

### 2026-07-26 | main Dependabot 告警清零并正向同步 dev

**完成内容**：从 `main` 独立构建并通过 PR #111 合入聚合安全 hotfix，升级 Next.js、Auth.js、Hono Node adapter，并以父级限定 override 修复其余传递依赖；未把 `dev` 的未发布功能反向带入发布分支。`dev` 已人工维护其中 23 条安全升级，本轮以双亲同步提交保留 `main` 历史，并补入唯一缺失的 `@esbuild-kit/core-utils@3.3.2>esbuild=0.25.12` 精确覆盖；按 `dev` 自身 manifests 重建 lockfile，完整保留 LLM、内容安全和草稿接口依赖图。

**结果**：GitHub Dependabot API 在 `main@3a1414a` 返回 0 条 open alerts，原 24 条（2 critical / 11 high / 11 moderate）全部关闭。`dev` lockfile 不再包含 `esbuild@0.18.20` 及其平台包，只保留 `0.25.12` 与 `0.28.1`；待 Drizzle Kit 移除废弃 `@esbuild-kit` loader 或升级该父包后删除临时 override。

**验证**：`main` 的 PR CI 与合并后 push CI 三项 job 全部成功，远端 OSV gate 均通过。`dev` 本地执行离线 lockfile 重建与 frozen install、`pnpm why esbuild --recursive`、`core-utils transformSync` 配置编译 smoke、`pnpm verify`（32 files passed + 1 skipped；398 tests passed + 1 skipped）、`pnpm test:integration`（11 files / 216 tests）、`pnpm test:db`（11 files / 180 tests）、`pnpm build` 与 `git diff --check`；`dev` 远端 CI 待提交推送后复核。

**边界**：仅同步分支历史、依赖 override、lockfile 与进度台账，不改变产品范围、架构、接口、状态机、数据模型、错误码或运行时业务语义；不接触生产数据、真实账户、隐私或资金。

### 2026-07-26 | main 纯 CI 执行面加固发布

**完成内容**：从最新 `main` 单独移植已在 `dev` 验证的 CI 执行面加固，不合入开发分支的应用功能或依赖树。CI 与 Stability 的第三方 Actions 全部固定到已核实的完整 commit SHA，workflow 显式限制 `contents: read`，所有 checkout 均禁用凭据持久化；osv-scanner 固定 `v2.4.0` 并在执行前校验官方 release 资产 SHA-256。新增每日 `main` / `dev` 矩阵依赖审计，PR/push 继续只阻断 high/critical 与无法定级公告，独立定时任务则让任意已知漏洞保持专用红灯；Stability 的手动与定时入口统一固定检查长期维护分支 `main`，两条定时 workflow 使用与实际目标一致的固定 concurrency group，避免从不同 dispatch ref 重复运行同一检查。分支治理说明同步为当前私有仓库套餐下的真实人工门禁。

**验证**：离线 frozen install 复用锁文件成功；沙箱外完整 `pnpm verify` 全绿（27 files / 339 tests），包含文档链接、裸 NUL、Prettier YAML 解析、TypeScript、ESLint 与单元测试；`pnpm test:integration` 全绿（10 files / 205 tests），API 与 Web production build 通过。通过 GitHub API 逐一回读 checkout v7、pnpm/action-setup v6 与 setup-node v6.5.0 的官方 tag/annotated tag 目标，确认固定 SHA；setup-node 刻意保留 `main` 既有 v6 major，不夹带 `dev` 的 v7 升级。全仓 workflow 无浮动 `@v*` / `@main` / `@master` / `@latest` action 引用，`git diff --check` 通过。远端 PR/push 三项 CI 与新增定时矩阵在发布流程中继续验收。

**边界 / 遗留**：本批只发布 CI workflow、审计策略说明与治理文档；不修改应用代码、`package.json`、`pnpm-lock.yaml`、开发 Compose 镜像或 Dependabot Docker Compose 生态，也不提前实现 M5 CD。当前套餐仍不能强制 Branch Protection / Rulesets，合并 `main` 前继续人工确认三项 CI job 全绿。

### 2026-07-26 | 代码审查四项安全与并发缺陷修复

**完成内容**：按审查顺序修复四项缺陷。Content Safety 改为先剥离零宽字符、再按 Unicode 组合边界执行 NFKC，覆盖重音字符、半角片假名浊音与现代 / 兼容韩文 Jamo 的组合规避，并以最长策略词长度为上限的固定 `Uint32Array` 环保存原文偏移，移除 500,000 字符请求路径上的全文 JavaScript 映射数组及逐字符 `slice/join/normalize`。草稿保存事务新增无 revision 条件的章节行锁，在同一事务内以最新状态执行 `{USER_REVIEW, APPROVED}` 门禁，消除并发 revert 提交审核时仍返回 200 的 TOCTOU。LLM Gateway 统一通过唯一性注册器装配 provider，真实 DeepSeek 与同 ID mock 同时配置时立即 fail-fast，禁止静默覆盖与错误计量。

**测试护栏**：Content Safety 新增 `cafe\u200B\u0301`、半角片假名、韩文 Jamo、原文位置及 500,000 字符尾部命中回归；真 PostgreSQL 集成测试用受控并发复现“旧状态读取后转入 REVIEWING”，确认保存返回 `chapter.edit_not_allowed(422)` 且不写草稿；Gateway Factory 覆盖 DeepSeek ID 冲突、非冲突 mock、仅 mock 与无 provider 四种装配路径。

**验证**：`pnpm verify` 全绿（33 files passed + 1 skipped，410 tests passed + 1 skipped；含文档链接、裸 NUL、Prettier、TypeScript、ESLint 与完整 Vitest）；`pnpm test:db` 全绿（11 files / 183 tests）。500,000 字符 warm benchmark 的 ASCII / CJK / 全角输入约为 24 / 49 / 139 ms，原实现约 235–274 ms 且额外占用 50 MiB 以上堆内存；本轮采用审查建议的紧凑单遍偏移追踪路径，未引入新的 worker 架构。

**真相源与边界**：同步更新 `content-safety.md`、`repository-and-transaction-contract.md` 与 `llm-gateway-spec.md`。不改变公开 API、章节状态机、数据模型或错误码；不调用真实 LLM，不接触生产数据、账户、隐私或资金。提交前已以 `--ff-only` 正向同步 `origin/dev` 的 Dependabot #106，并按同步后的 frozen lockfile 重跑上述完整门禁。

### 2026-07-26 | dev → main 发布整合与依赖治理纠偏

**完成内容**：发布前先把 `main` 独有的两笔纯 CI 加固历史以双亲合并提交正向同步到 `dev`，保留两侧提交谱系，并逐项解决 CI、Dependency Audit、Stability、安全边界与进度台账冲突。合并结果统一采用 `dev` 已验证的 setup-node v7 固定 SHA，同时保留 `main` 的最小 `contents: read` 权限和所有 checkout `persist-credentials: false`；push 继续覆盖 `main` / `dev`，pull request 继续覆盖所有目标，并保留类型检查 / lint / 单测、真实服务迁移、high / critical / unknown 依赖审计三项门禁。

**治理纠偏**：按既定分支决议，Dependabot 的 npm、GitHub Actions 与 Docker Compose 三种生态全部只以长期维护分支 `main` 为目标；每日 Dependency Audit 与 Stability 也只检查 `main`，不再自动升级或定时扫描人工维护的 `dev`。`dev` 仍在每次 push 与 pull request 执行同一套 CI，并对 high / critical / unknown 公告 fail closed；若安全修复先进入 `main`，owner 在下一次 `dev → main` 发布前人工正向同步。

**验证**：`pnpm verify` 全绿（33 files passed + 1 skipped，410 tests passed + 1 skipped）；沙箱外 `pnpm test:integration` 全绿（11 files / 216 tests），真实 PostgreSQL / 本地服务 `pnpm test:db` 全绿（11 files / 183 tests）；`pnpm build` 完成 API TypeScript 与 Next.js production build。四份 workflow / Dependabot YAML 通过 Prettier，文档链接检查与 `git diff --check` 通过，仓库无未解决冲突标记。

**边界**：本轮只整合既有应用修复、两侧 Git 历史与已确认的 CI / 依赖治理策略，不新增产品范围、公开接口、状态机、数据模型、错误码或 CD；M5 CD 规划保持不变。

### 2026-08-19 | main 依赖告警最小聚合安全热修

**背景**：从远端最新 `main@544f139` 建立独立安全分支。GitHub Dependabot 当时有 8 条 open alerts，其中 4 条 high 分别来自 `nanoid`、`js-yaml`、`fast-uri` 与 `brace-expansion`，另有 4 条 medium / low 同源于 Hono；现有常规 Dependabot PR 混有较大范围的生产或开发依赖升级，不适合作为紧急安全修复直接合并。

**完成内容**：两处直接 Hono 约束仅从 `^4.12.32` 提升到首个安全版本 `^4.12.34`，锁文件明确落在 `4.12.34`，不夹带 `4.13.x`；四个传递依赖沿既有父级限定 override 策略分别收敛为 `postcss@8>nanoid=3.3.18`、`cosmiconfig@9>js-yaml=4.3.1`、`ajv@8>fast-uri=3.1.5`、`minimatch@10>brace-expansion=5.0.9`。锁文件除上述五个漏洞包及 Hono peer 引用外未升级其他依赖。

**本地验证**：使用官方 npm registry 刷新并以 `pnpm install --frozen-lockfile` 复核锁文件可重现；`pnpm list ... --recursive` 确认依赖图只解析五个安全版本。沙箱外 `pnpm verify` 全绿（33 files passed + 1 skipped；410 tests passed + 1 skipped，skip 为真 DeepSeek key smoke），`pnpm test:integration` 全绿（11 files / 216 tests），API TypeScript 与 Next.js production build 通过，`git diff --check` 通过。集成测试首次在沙箱内因回环监听被拒绝报 `listen EPERM 127.0.0.1`，按失败处理规则在沙箱外完整重跑后通过。

**边界 / 后续验收**：仅修改依赖 manifests、lockfile 与进度台账，不改变产品范围、架构、公开接口、状态机、数据模型、错误码或运行时业务语义；不接触生产数据、真实账户、隐私或资金。GitHub OSV 审计、数据库矩阵、合并后默认分支告警清零及 `main → dev` 正向同步由本次 PR 发布流程继续验收。

### 2026-08-20 | #72 / #101–#103 设计与依赖记录纠偏（已确认）

**背景**：远端 `main` / `dev` 已同在 `af5839ca2584`。复核 #72、#101–#103 与最新代码 / migration 后，发现
tracker 基线陈旧、#101 把生产启用门禁写成 mock 纵切硬 blocker、#102 把尚无表 / Repository 的上下文来源写成
已建、#103 把随机 UUID owner token 误称 fencing token，且 Valkey 淘汰、Writer 失败收敛、SSE 错误面与
`budgetTokens` 输入 / 输出双重语义互相冲突。

**已确认设计基线**：

- #102 以 active Rule 非空细纲作为 Writer M1 唯一必须项；默认卷目标字段虽可读，但当前没有更新写链且创建值为空，
  因此只在真实非空时装配，空值记 `items_unavailable:missing_source` 而不让纵切永久失败。plotline、角色、世界规则、
  Arc、伏笔缺数据地基时进入 `items_unavailable`，不得造空内容。Orchestrator 通过注入式 source port 取数并拥有
  最终确定性 `messages` 序列化；metadata 冻结 Chapter / Rule revision 与 base git ref，Writer 在 HTTP 200 前以
  单个 PG 事务复核该快照后才进入 streaming，避免 Rule 并发 PATCH 造成校验 / prompt 混版。Writer M1 的
  `rule_id + rule_revision` 同时必填，自动解析留后续，避免同一幂等键重试时绑定到另一版 Rule。
- Gateway 新增纯 `planCall()`，把 `input_budget_tokens` 与 `max_output_tokens` 分开；现有代码
  `budgetTokens` 后续统一改名为 `maxOutputTokens`，provider 只消费输出上限。
- #101 的 M1 不提供用户 pause/resume 或 chunk replay；浏览器断开只 detach，后台继续。成功在 terminal usage、
  L3 内容扫描、expected-base Gitea commit 与最终 PG/EventStore 收敛后进入 REVIEWING；流内失败 / 取消 / 租约丢失
  进入 `DRAFTING.paused`。Gitea 已成功但 PG 结果不明时，只能以持久化 task identity、commit trailer、正文 hash 与
  usage 证据精确恢复，不能重新生成后猜测复用；L3 命中使用 SSE 专用
  `content_safety.generated_blocked`，避免复用 publish 文案误导用户编辑尚未落盘的正文。
  新 key 恢复 orphan streaming 前还必须确认 Gitea file ref 未越过 PG git_ref；若旧任务可能已 commit，则保持原状态，
  交旧同 key 恢复 / #37 对账，不能先推进 revision 破坏恢复证据。
  同 key processing 与不同 key 租约争用分别返回幂等冲突 / 423；成功 replay 只发 terminal 短 SSE。进程崩溃遗留的
  orphan streaming 只能在新任务取得已过期租约后审计恢复。
- #103 key 固定 `nm:v1:lease:chapter-stream:{tenant_id}:{chapter_id}`，UUIDv7 是 owner token；NX/PX 30s、
  10s 续租、Lua compare-and-PEXPIRE/DEL。租约 fail-closed，HTTP 用抽象
  `system.dependency_unavailable(503)`；共享 Valkey 采用 `noeviction`，临时 key 仍带 TTL；PG revision 与 Gitea
  base SHA 才是最终写护栏。
- 依赖收敛为：#72 → #101 → #102/#103；#101 的编码硬 blocker 只有 #102/#103，#17 真 key smoke 与 #38 quota
  预检是生产启用门禁。#103 同时向下解锁 #38 与 #32 的共享 Valkey client，三处不得各建连接。

**确认记录**：用户于 2026-08-20 明确回复“确认 #72/#101–#103 设计与依赖纠偏”。上述新增错误码 / SSE union、
事件载荷、状态收敛与依赖边界的设计门禁已解除，可按 #102 / #103 → #101 的顺序进入后续实现与独立验收。

**边界**：本轮只修改设计真相源与 issue 记录，不修改 TypeScript、migration、依赖或运行时配置；设计确认不代表实现完成，
#72、#101–#103 在各自代码、测试、证据与合并 DoD 完成前继续保持开放。

### 2026-08-20 | #102 Writer 最小确定性上下文装配实现

**完成内容**：新增纯 core `ContextOrchestrator` 与注入式 `ContextSourcePort`，按已确认的 Layer A 基线装配
Writer `messages`、结构化 bundle、source snapshot、token 估算和缓存诊断。active Rule 的非空细纲是唯一必需内容；
卷目标、Rule JSON 扩展与近期章节均只在真实非空时注入，缺源、尚未持久化、不适用和预算丢弃分别记录，禁止以空内容
伪装可用。消息顺序、换行、JSON 序列化、哈希与 fingerprint 均确定；task id、时间戳和 trace 不进入 prompt。
Rule 归属 / active / revision、Project / Chapter / Volume 归属及近期章节来源不一致均 fail-loud，Gitea 稳定错误原样传播。

**Gateway 契约纠偏**：共享层新增 transport-neutral `LlmMessage`；Gateway 增加纯 `planCall()`，分别返回模型、
`inputBudgetTokens`、`maxOutputTokens` 与 context window。旧的双义 `budgetTokens` 已从 provider / metered call 路径移除，
DeepSeek 只把 `maxOutputTokens` 映射为 `max_tokens`；外呼前校验输入估算与输出上限未越过 context window。

**验证**：Context Orchestrator 定向套件 13 tests 通过，覆盖确定性、stable / dynamic hash 分层、空细纲、预算丢弃、
首章、Rule 缺失 / 归属 / revision 冲突、Gitea 失败与来源不一致反例；V8 覆盖率为 statements 92.90%、
branches 90.16%、functions 97.05%、lines 92.59%。`pnpm verify` 全绿（34 files passed + 1 skipped；
425 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）；沙箱外连接本机 PostgreSQL / Gitea 的
`pnpm test:db` 全绿（11 files / 183 tests）；`git diff --check` 通过。

**边界 / 交接**：本切片不新增 migration、公开 HTTP route、章节状态或错误码枚举，不实现尚无表 / Repository 的
plotline、角色、世界规则、Arc 与伏笔，也不调用真实 LLM。生产 PG / Gitea source adapter、租约，以及 HTTP 200 前的
单事务 snapshot 复核仍由 #101 在消费该接口时接线；#102 在提交、PR、合并与 issue 关闭证据完成前保持开放。

### 2026-08-20 | #102 review P1：补齐 TenantContext / RLS 来源契约

**复核结论**：review 指出的缺陷属实。原 `ContextOrchestrator.assemble(request)` 与
`ContextSourcePort.loadWriterContext(input)` 均未携带请求级 `TenantContext`；按 API 组合根复用无状态单例
service / adapter 的既有模式，生产 adapter 无法在类型契约内调用 `withTenantTransaction(ctx, ...)` 设置
`app.tenant_id / app.user_id`，只能诉诸未声明的请求闭包或绕过 RLS，存在并发租户隔离风险。

**修复**：将 `TenantContext` 作为 `assemble(ctx, request)` 与 `loadWriterContext(ctx, input)` 的显式首参并原样
贯穿；真相源和关联 Agent / 实施计划示例同步声明 ctx 来自服务端 auth boundary，不进入 wire DTO、prompt、hash 或
诊断 metadata，单例 adapter 禁止保存请求租户状态。新增回归测试验证两个不同租户调用均把各自 ctx 原引用交给
source port，且租户 / 用户标识不改变 messages 与 cache hashes。生产 PG / Gitea adapter 仍按 #101 接线。

**验证**：Context Orchestrator 定向套件 14 / 14 通过；沙箱外 `pnpm verify` 全绿（34 files passed + 1 skipped；
426 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）。

### 2026-08-20 | #103 共享 Valkey client 与 Writer streaming 短租约实现

**完成内容**：在 core 新增唯一共享 Valkey adapter，以 Zod 强校验 `VALKEY_URL`，组合根只建立一个连接并仅暴露
`PING`、`SET NX PX` 与 Lua `EVAL`。client 禁用断线命令排队，连接错误响亮记录并广播给在途任务；每次故障递增
connection epoch，重连只允许新任务继续，旧任务永久 fail-closed。命令与关闭均有 5s 上限；关闭超时强制销毁
socket，API container 先停止并等待租约续租任务，再完整释放 Valkey / PostgreSQL，启动中途失败也汇总并清理已建连接。

**租约语义**：章节 key 固定为 `nm:v1:lease:chapter-stream:{tenant_id}:{chapter_id}`，owner token 使用 UUIDv7，
但明确不把它宣称为 fencing token。acquire 使用 `SET NX PX 30000`；renew / owner check / release 分别通过单条 Lua
完成 compare-and-PEXPIRE / compare / compare-and-DEL，release 可重复且不会删除后继 owner。续租以 10s 单次 timer
串行调度，上一轮未 settle 时绝不重入；断线、epoch 变化、失去 owner 或 service 关闭都会停止并清理 timer / Promise。
最终防迟到覆盖仍由 #101 的 PostgreSQL revision CAS 与 Gitea expected-base 承担。

**部署与测试护栏**：开发 Compose 将共享 Valkey 固定为 `maxmemory=96mb`、`maxmemory-policy=noeviction`，容器内存与
memory+swap 上限同为 160mb；新增配置断言、mock adapter / lease 单测和真实 Valkey 串行矩阵。真实矩阵覆盖 PING、
租约竞争与租户 / 章节隔离、TTL 续租、非 owner、迟到 release、TTL 回收、幂等关闭，并精确终止新建测试 client，
验证真实 error event、epoch 递增、旧任务失效和仅新任务可在重连后继续。CI database job 在 PG 矩阵前执行该矩阵。

**本地验证**：`pnpm install --frozen-lockfile`、Compose 配置校验与服务健康等待通过；定向套件 3 files / 21 tests、
真实 Valkey 1 file / 7 tests、`pnpm verify` 36 files passed + 1 skipped / 443 tests passed + 1 skipped、
`pnpm test:integration` 11 files / 216 tests、`pnpm test:db` 11 files / 183 tests、API / Web production build 以及
runtime smoke（API 12 requests、Web 8 requests，均 0 failed）全部通过。生产构建与完整校验首次在沙箱内分别因
嵌套 TypeScript 输出捕获和已知 `spawnSync git EPERM` 环境限制失败，沙箱外原命令完整重跑后通过。

**边界 / 交接**：本切片不实现 #101 的 Writer route / SSE、PG / Gitea 最终写入，不提前实现 #38 quota 或 #32
`/readyz`；只提供三者复用的连接与租约地基。不新增 migration、公开 HTTP 接口、状态机或错误码。当前改动直接位于
`dev`，尚未提交、推送或关闭 issue；远端 CI 与 #103 关闭证据留待发布动作完成后验收。

### 2026-08-20 | #103 review P1：将 Valkey 新文件纳入待提交补丁

**复核结论**：review 指出的缺陷属实。Valkey adapter、章节短租约 service、单元 / 真实服务测试、专用 Vitest 配置与
测试脚本虽然存在于本地工作区，但仍是 Git 未跟踪文件；因此 tracked diff 引用了无法随补丁进入干净检出的模块和命令。

**修复**：将上述 8 个 #103 新文件显式加入 Git 索引，其中 `scripts/test-valkey.sh` 保留 `100755` 执行位。此修复仅补齐
待提交补丁边界，不改变已确认的租约设计、运行时语义或既有源码内容；仍未提交、推送或关闭 issue。

**验证**：`git diff HEAD --name-status` 将 8 个文件全部报告为 `A`，`git diff HEAD --check`、`pnpm typecheck` 与
`pnpm check:docs` 通过；真实 `pnpm test:valkey` 在取得 Docker socket 权限后 1 file / 7 tests 全部通过。

### 2026-08-20 | #101 Writer `/generate` 最小纵切实现

**完成内容**：新增 `POST /api/v1/chapters/{chapter_id}/generate` 与 Writer SSE 映射，显式校验 session、CSRF、
`Accept: text/event-stream`、幂等键及固定 `rule_id + rule_revision`。生产组合根以请求级 `TenantContext` 装配
Context Orchestrator、PostgreSQL Repository、共享 Valkey 章节租约、LLM Gateway、L3 内容安全与 Gitea；mock provider
仅允许非生产环境使用，生产真实 provider 仍受 #17 / #38 门禁约束。服务关闭会先停止 Writer、撤销在途生成并释放租约，
再等待 HTTP 与容器资源排空，避免长连接阻塞优雅停机。

**并发与恢复护栏**：任务 identity 与幂等终态快照保留 60 分钟；同 key processing 返回幂等冲突，不同 key 租约争用
返回 423。Writer 在返回 HTTP 200 前以单个租户事务复核 Chapter / Rule / Gitea base snapshot，生成成功后依次校验
terminal usage、执行 L3 扫描、以 expected-base 提交 Gitea，再用 PostgreSQL revision CAS 收敛到 REVIEWING 并追加事件。
新 key 只在取得过期租约后审计 orphan streaming；若 Gitea 已前进则保持原状态。Gitea 已提交但最终 PG CAS 失败会保留
`failed_retryable` 终态及正文 hash、commit trailer、usage 证据，只有原同 key / task 的精确恢复可以完成收敛，禁止重生成
猜测复用或迟到 holder 覆盖后继提交。provider、内容安全、续租 owner 丢失和服务关闭分别按既定错误面收敛到
`DRAFTING.paused`。

**测试证据**：`pnpm verify` 全绿（37 files passed + 1 skipped；449 tests passed + 1 skipped，skip 为真实
DeepSeek key smoke）；真实 PostgreSQL / Gitea 的 `pnpm test:db` 全绿（13 files / 199 tests），覆盖完整 mock 纵切、
上下文与 Rule race、同 / 异 key 竞争、Valkey 故障、provider 失败、续租丢失、停机取消、orphan 审计、Gitea
expected-base 冲突及 Gitea 后 PG 冲突精确恢复；真实 `pnpm test:valkey` 全绿（1 file / 7 tests）。API / Web
production build 通过，`pnpm typecheck`、ESLint、Prettier、文档链接与裸 NUL 检查均包含在完整门禁中。

**边界 / 交接**：M1 不提供用户 pause / resume、chunk replay 或真实模型调用；浏览器断开只 detach，后台任务继续。
本轮不新增 migration。改动当前直接位于 `dev` 工作区，尚未提交、推送或关闭 #101；远端 CI 与 issue 关闭证据留待
后续发布动作完成后验收。

### 2026-08-20 | #101 review：Writer 恢复、计量、取消与 Git 冲突加固

**复核结论**：8 条 review finding 均属实且现已全部修复。其中 7 条不改变既有范围或数据模型，直接按现行契约修复：Writer runtime
持续保留已落账 usage id，任何 post-stream fallback 都不再丢失计量引用；同 task / 同 key reclaim 会加载并校验全部
usage journal，成功终态、幂等快照与 `llm.stream_completed` 统一聚合全部 id / 成本 / 币种。live SSE mapper 允许终态携带
前一连接已发送的有序 usage 前缀，同时仍要求本连接已发送 ledger 是精确有序后缀；wire 上限与 terminal snapshot 对齐为
64。服务在不可逆 Git write 的最后一刻重查 abort signal，避免 provider 已返回后才发生的 shutdown 继续提交。显式
`model_override` 不受支持时在建连前稳定返回 400 `request.validation_failed`。

**冲突修复**：章节 Git 冲突构造器改为显式接收真正参与比较的 expected / actual ref，orphan recovery、恢复校验与最终
PG CAS 不再从同一 Chapter 快照伪造相等值；流内 Gitea race 的错误参数补齐 `chapter_id`。Gitea contents 写入收到
409 / 422 后重新读取文件，把竞争后的最新 `lastCommitSha` 交给 Writer，重读失败则保留依赖失败而不报告陈旧 SHA。

**无变化正文恢复**：用户确认采用 EventStore 检查点方案后，API、EventStore 与事务真相源新增
`writer.output_prepared`：Writer 在 terminal usage 落账、commit 级内容安全通过并再次确认租约所有权后，以独立短事务
只持久化 task / chapter / base ref、正文 SHA-256、final call 与有序 usage ids，不保存正文。若 Git 因正文未变化复用旧
SHA，而最终 PG 事务失败，同 key reclaim 只有在 task start、当前 file ref / 正文 hash 与完整 usage journal 全部精确匹配
且证据唯一时才复用旧 SHA 完成最终事务，不再调用 provider；缺失检查点或 hash 不同仍按正常重试执行，歧义 / 损坏证据
fail closed。检查点提交后到 Git 调用前仍重检取消信号。

**回归证据**：新增或强化 final snapshot 失败仍保留 usage、同 key 两次计费完整聚合、provider 已完成后的 shutdown
竞态、unsupported override、orphan / stream Git 冲突参数、Gitea race 二次读取、17 条 usage 的 wire 映射，以及正文
无变化、最终 PG CAS 失败后凭检查点恢复且 provider / Git 均只调用一次的真实 PG 用例。定向非 DB 套件 2 files / 42 tests
全绿；真实 PostgreSQL / Gitea `pnpm test:db` 13 files / 204 tests 全绿；沙箱外
`pnpm verify` 全绿（37 files passed + 1 skipped；449 tests passed + 1 skipped）。沙箱内第一次完整门禁仅因已知的
`spawnSync git EPERM` 中断，按工具故障规则原命令外移后通过。

### 2026-08-20 | #101 review：Writer 执行权、重试预算与空 Context 闭环

**复核结论**：新增 6 条 finding 均属实，但只有计量证据基数是未闭合的新取舍。建连前、Git in-flight / 返回后与
same-key reclaim 清理窗口属于既有租约生命周期遗漏；`writer.output_prepared` 短事务又放大了 owner check 到 Git 之间的
陈旧窗口。空已发布章节则是旧 Context 校验与“最近原文可选”契约冲突。用户确认采用 task 级 provider 重跑硬上限，
不再继续抬高 usage 数组常数。

**执行权与幂等修复**：Writer 以统一 guard 同时检查本地 abort 与 Valkey 当前 owner，覆盖进入 streaming 前、严格恢复
最终化前、provider 真正外呼前、Git 真正调用前，以及 Git 返回后 / 最终 PG 前。Git 已可能成功后失权只保留 task
trailer / checkpoint 恢复证据并落 `failed_retryable`，不再推进 Chapter 或误报成功；恢复路径即使已短暂切回 streaming，
也会在最终化前失权时收敛回 paused。acquire 后启动续租监督器若同步失败会立即 compare-and-release，HTTP 200 已准备但
尚未 acknowledge 时的 shutdown 则稳定收敛 `done.cancelled`。不同 key 的活租约争用仍冻结 final 423；同 key 的
`failed_retryable` reclaim 若撞上旧 attempt 尚未 release 的短窗口，则保持 retryable，避免永久毒化原 key。

**计量重试预算**：M1 同一 `task_id` 最多累计 6 条已提交 usage 的物理 attempt；当前单次 Gateway 最多产生 2 条，严格
恢复未命中后按 append-only journal 预留最坏容量，已有 5 条时在 plan / Context / streaming / provider 前返回 final
`llm.gateway_circuit_tripped` 503，params 标记 `scope=task` 与 used / limit。同 key 随后精确 replay，用户 refetch 后以新
key 创建新 task。该方案不新增数据库字段或错误码；64 项 wire / snapshot / checkpoint 上限只保留为兼容性与损坏护栏。
同时澄清 `attempt_no` 只在单次 Gateway 逻辑调用内递增，same-key reclaim 的跨连接去重以 `usage_event_id` 为准。

**Context 修复**：已发布的空 / 纯空白 recent chapter 在完成重复、tenant/project/volume、章号与 git ref 校验后作为可选
来源省略；混合来源只装配非空正文，全部为空时稳定记录 `recent_chapters:missing_source`，不再把合法零字节文件升级为
建连前 500。

**验证**：相对上一轮新增 11 个 DB 回归 case，覆盖各阶段 owner / coordination 丢失、续租启动与释放次级失败、ack 前及
严格恢复状态迁移后的 shutdown、same-key 清理窗口，以及 task 预算真实重跑；后者连续制造 5 次同 key Gitea 失败，确认第 6 次不再调用
provider / Git、旧 key 冻结并可重放，refetch + 新 key 后正常完成，同时证明 6 条 usage 已耗尽时合法 Git 证据仍优先
恢复。Context 定向 1 file / 16 tests、沙箱外真实 PostgreSQL / Gitea `pnpm test:db` 13 files / 215 tests 全绿；沙箱外
`pnpm verify` 全绿（37 files passed + 1 skipped；
451 tests passed + 1 skipped）。沙箱内 DB 回环连接与裸 NUL 的 `spawnSync git` 分别因 EPERM 中断，均按失败处理规则以
相同命令外移重跑通过；`git diff --check` 通过。

### 2026-08-21 | #101 review：Writer 事件 ABI、shutdown、usage 索引与 SSE 协商修复

**复核结论**：本轮 7 条 finding 均属实。shutdown 全链路取消是既有资源生命周期门槛的再次遗漏；LLM completion
聚合不完整是前轮 usage 聚合修复的残余；task/chapter usage 查询无索引由恢复查询新增后未同步补 migration 引入。内容安全
审计字段、Gateway attempt 元数据、task failure 字段和 `q=0` 协商此前均未正确覆盖。

**事件与恢复 ABI**：`content_safety.blocked` 统一只写脱敏的 `blocked_terms_summary`；安全拦截与成功路径的
`llm.stream_completed` 均携带 `final_call_id / usage_event_ids / total_chunks / total_tokens / cost_microunits / currency`。
Gateway adapter 保留最后一次物理 attempt 的 `call_id / attempt_no / retry_count` 并写入 `llm.error_occurred`；
`agent.task_failed` 补齐 `retryable / duration_ms`。`writer.output_prepared` 新增 `total_chunks`，严格恢复的 trailer、checkpoint
与完整 usage journal 必须唯一且精确一致，恢复后不再产生畸形 completion 聚合事件。

**有界关停与协议边界**：任务级 `AbortSignal` 贯穿 Context source、内容安全和 Gitea 读写，Writer tenant transaction
使用 2 秒局部 `statement_timeout`；服务关闭等待暂停、租约 compare-and-release 与后台 Promise settle，API 强退上限扩为
45 秒以覆盖 app pool 的 30 秒全局 SQL 上限及清理窗口。恢复建连期间丢租约也统一映射为既有
`chapter.streaming_locked`，不泄露内部异常。`Accept` 解析现在拒绝 `text/event-stream;q=0` / `q=0.000`，并在任何章节或
幂等状态变更前返回 400。

**数据库与验证**：新增可回滚的 `0007_llm_usage_task_chapter_index`，列序固定为
`(tenant_id, task_id, chapter_id, occurred_at, id)`；隔离 migration runner 覆盖目录、EXPLAIN、down / 二次 up 与 safe-empty，
本地开发库已成功应用到 7 条迁移。沙箱外 `pnpm verify` 全绿（37 files passed + 1 skipped；459 tests passed + 1 skipped），
真实 PostgreSQL / Gitea `pnpm test:db` 全绿（13 files / 217 tests），`pnpm test:migrations` 与 Gitea client 37 / 37 定向套件
通过；`git diff --check` 通过。

### 2026-08-21 | #101 Writer `/generate` 验收完成

**验收结论**：#102 Context Orchestrator 与 #103 Valkey 租约两个编码硬前置均已独立验收并关闭。
`dev` 提交 `7fcf51ef10f70dd835e8b6390696c8cf50c24430` 交付 mock Writer 纵切：HTTP / SSE 入口、Context snapshot、
Valkey 执行权、terminal usage、L3 内容安全、Gitea expected-base commit、Chapter / EventStore 最终事务与
same-key 严格恢复全部可回读。成功 SSE sequence、空默认卷目标、Rule / Chapter 并发修改、同 / 异 key
争用、断连 detach、租约丢失 / Valkey 故障、失败 / 取消暂停、orphan 接管、L3 零 Git 写、迟到 holder
拒绝覆盖、Gitea 已成功后的精确恢复和终态短重放均有会让错误实现变红的定向用例。

**门禁证据**：本地 `pnpm verify` 为 459 passed + 1 skipped，真实 PostgreSQL / Gitea `pnpm test:db` 为
217 passed，迁移往返、索引 EXPLAIN、Gitea 客户端 37 / 37 与 `git diff --check` 均通过。对应远程
CI run `32447023173` 在同一提交上为 `completed / success`：依赖审计、TypeScript / lint / 测试 / 构建，
以及真实服务、迁移回滚重放、Valkey / PostgreSQL 矩阵与 runtime smoke 全绿。M1.B.04 因此从
`[→]` 收敛为 `[x]`。

**范围边界**：#17 真实 DeepSeek key smoke 与 #38 quota 调用前执行拦截仍是生产启用门禁，不属于
#101 mock 纵切的关闭 blocker；关闭 #101 不表示真实 provider 流量已放行。用户主动 pause / resume、
chunk replay 和 Director 协商式恢复仍保持在本 issue 的 out-of-scope 边界。

### 2026-08-22 | #128 ToolRegistry 静态授权骨架本地实现

**完成内容**：shared 新增单源 `AgentType`、L1/L2/L3 工具名、`ToolDefinition`、
`AgentToolboxRequest` 与 `AgentToolbox`；Context Orchestrator 改为复用同一 `AgentType`，不再维护平行联合类型。
core 新增冻结的 `STATIC_TOOL_REGISTRY` 注入端口，以编译期白名单显式登记 Director 的
`director_translate / director_verify`、Writer 的 `writer_chapter_draft`、Reviewer 的 `chapter_review`、
GraphBuilder 的 `graphbuilder_extract / import_analysis` 与 Stylist 的 `extension_stylist`。其余合法语法形状的
`extension_*` 也不会获得通配权限，未知或跨 Agent 组合统一抛 `AgentToolboxNotAuthorizedError`。

**权限与不可变护栏**：所有合法组合按规范顺序返回 7 个 L1 公共工具及对应 Agent 的精确 L2 工具；
GraphBuilder / Stylist 使用显式、可审计的占位映射，不以空实现回退到全量列表。8 个 L3 Orchestrator 私有定义
单独注册，不进入公开 `AgentToolbox` 或 `getLlmToolList()`。模块加载时检查各层无重复且 L3 与 Agent 可见集合不相交；
注册表、toolbox、数组和每个 definition 均运行时冻结，相同授权组合跨 project/task identity 复用同一稳定对象与顺序。

**验证**：定向 `tests/core/tool-registry.test.ts` 为 7 / 7 通过，覆盖 Director / Writer / Reviewer golden、
GraphBuilder / Stylist 占位、跨 Agent L2 反例、全部 L3/raw 序列化隔离、固定 TaskKind 矩阵与未知 extension
deny-by-default、深比较确定性、去重及调用方修改失败。沙箱外 `pnpm verify` 全绿（38 files passed + 1 skipped；
466 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）。沙箱内首次完整门禁仅因已登记 ENV-12
`check:nul -> spawnSync git EPERM` 中断，按失败处理规则以同一命令外移后通过。

**边界 / 交接**：本切片不实现 #134 的参数 schema、执行器、自驱 ReAct、预算 / 熔断或 tool-call EventStore 审计，
不接 PG `project_config`，不新增 HTTP、migration、状态机或错误码。`ToolDefinition` 当前只承载静态可见性所需的
名称与说明，不伪造尚未确认的可执行参数契约。改动仍在本地 `dev` 工作区，提交、远端 CI、Issue 回贴与关闭证据尚未完成；
因此路线图暂标 `[→]`，不提前标成已验收。

### 2026-08-22 | #128 ToolRegistry 静态授权骨架验收完成

**验收结论**：未发现阻断缺陷。实现提交 `eff6ec49f858922871cf75100b346fe6f9f7472c` 已进入 `dev`，并经
PR #136 合入 `main`（merge commit `f5f21b4fc50c73d6df1282ea0586f13b96d44a6a`）。共享类型与 core
公开出口可直接注入后续 Agent Runtime；全部固定 TaskKind 与 Phase 1 唯一扩展实例均由显式白名单授权，未知、跨 Agent
或未登记 extension 组合统一 fail-loud，不存在空箱或全量箱静默回退。

**DoD 复核**：定向测试以 golden 固定 Director / Writer / Reviewer 的 7 个 L1 公共工具与各自精确 L2 工具；
GraphBuilder / Stylist 占位映射非空且不扩权；Writer / Director 交叉反例证明 L2 不串权。全部 8 个 L3/raw 工具对
5 类 Agent 的所有合法组合均不进入 `AgentToolbox` 或 provider 可见列表。相同授权输入复用顺序稳定的深冻结结果，
工具名无重复，调用方修改失败；未授权组合稳定抛 `AgentToolboxNotAuthorizedError`。

**门禁证据**：本轮定向 `pnpm exec vitest run tests/core/tool-registry.test.ts` 为 1 file / 7 tests passed；沙箱外
`pnpm verify` 为 38 files passed + 1 skipped、466 tests passed + 1 skipped，唯一 skip 是需要真实 DeepSeek key 的 smoke。
实现提交 CI run `32553106343` 与 `main` 合并提交 CI run `32555584819` 均为 `completed / success`，覆盖依赖审计、
TypeScript / lint / 测试 / 构建、真实服务、迁移往返、Valkey / PostgreSQL 集成和 runtime smoke。M1.B.02 因此从
`[→]` 收敛为 `[x]`。

**范围边界**：#134 的参数 schema、工具执行器、自驱 ReAct、预算 / 信息增益 / 熔断和 tool-call EventStore 审计仍为
独立后续任务；PG `project_config` 也仍只能在后续接线中收窄静态最大权限集。本次验收不把这些 out-of-scope 能力解释为
已交付，也不改变 HTTP、数据库、状态机或错误码。

### 2026-08-23 | #129 review：主会话、持久化 fencing 与消息 exactly-once 设计整改

**复核结论**：验收前审查指出的 3 个 P1 阻塞与 5 个跨文档 P2 不一致均成立，当前只整改设计、不进入编码或提交。
主问题是旧 `conversations.messages jsonb` 无法用数据库约束证明主会话身份、消息唯一性、回复配对和迟到 holder 拒写；
单靠可续租 owner token 也不是 fencing。相关真相源已按以下合同收敛，等待用户确认后再推进 #132 / #129 实现。

**主会话与消息 envelope**：M1 改为每项目恰好一条服务端主 conversation，API 保持 project-scoped；新项目与默认卷
同事务创建，migration 为既有项目补齐并对多会话脏数据 fail loud。消息从 JSONB 数组规范化为
`conversation_messages` 行：`client_message_id == user.id`，user/director 共享 `task_id`，Director 以
`reply_to_message_id` 配对；conversation `revision / last_message_id` 与 message `sequence` 提供稳定 cursor、anchor 与
CAS。EventStore 新写使用 `project.created` v3、`conversation.message_added` v2、`project.stage_advanced` v2，旧版本只读
兼容且不回写历史事件。

**串行、重试与安全顺序**：Director 主 turn 与 `project.stage.advance` 争用同一 Valkey lease；lease 只协调，最终回复
必须以 anchor revision/last pointer + 项目仍为 `INSPIRATION` 的 PG CAS fencing，失败稳定收敛
`director.turn_superseded`。`director.message.create` 的 idempotency begin 先于 L1，首次冻结
conversation/user/director/task IDs；blocked 结果 frozen failed-final 且无消息/provider。same-key retry/reclaim 复用原
task 与消息身份，严格恢复完整成功证据或只在 anchor 仍当前时重试 provider，不重复消息/事件；物理 provider attempt
不承诺 exactly-once，真实 usage 逐次记账。

**跨端与流程一致性**：M1 Director HTTP 全链统一为 sync-only，内部固定
`Gateway.callStream → meteredLlmStream` 聚合后一次性返回；前端用 client/task/reply IDs 对账，HTTP abort 后 refetch，
不盲目追加 optimistic 消息。普通创建路径的 `auto_advance` 明确不作用于 `INSPIRATION → OUTLINE`。阶段推进必须显式、
与活跃 turn 串行，并以 task/reply 关联判定临时成功消息对；`user_decision_id` 在 `project.stage_advanced` v2 中必填。

**验证边界**：本条只记录待确认设计；未修改生产代码、migration 或 shared schema，未宣称 #129/#132 可验收。文档门禁
与 GitHub issue 同步证据在本轮完成后另行回填。

### 2026-08-23 | #132 唯一主会话与持久化 fencing 地基本地实现完成

**设计确认与范围**：用户已确认上一条设计组合，依赖顺序固定为先 #132、后 #129。本切片只交付主 conversation、规范化
消息、Repository append/CAS 与项目创建接线，不抢跑 Director HTTP、LLM 编排、Valkey 主 turn lease 或阶段推进；这些继续
归 #129。

**迁移与兼容**：新增可回滚 `0008_main_conversations_and_messages`，为每个既有项目（含 soft-deleted）确定性派生独立
UUIDv7 形态主会话，回填前后显式断言 1:1，且不伪造 `conversation.*` 历史事件。`conversations` 以
`revision / last_message_id` 固化尾指针，`conversation_messages` 以 client message 主键、sequence、task、role 与
reply 复合关系建立 exactly-once envelope；复合 FK、partial unique、RLS、最小授权和 append-only trigger 阻止跨项目挂接、
重复配对与 transcript 篡改。隔离库 up/down/up 证明派生 ID 稳定，第二条主会话由
`conversations_tenant_project_main_idx` fail loud。

**仓储与项目创建**：新增 `ConversationRepository` 及 PG 实现。user append 在锁定 project/conversation 后复核
`INSPIRATION`，exact envelope retry 复用，ID 被不同 envelope/tenant 占用时无副作用返回冲突；Director append 同时验证
project 状态、anchor sequence、last pointer、同 task user 与未配对状态，竞争或迟到 holder 返回 `fence_miss`，不落回复。
消息列表采用 `(sequence DESC, id DESC)` cursor，anchor 快照按 `sequence <= anchor.sequence` 重装，成功消息对只按
`task_id + reply_to_message_id` 判定。新项目现与默认卷、主会话和 `project.created` v3 / `volume.created` /
`conversation.created` 三条事件同事务提交；歧义提交恢复严格兼容历史 v1/v2 迁移行和新 v3 事件证据。

**验收证据与边界**：隔离 migration 回归通过；本地开发库原子应用 0008 并回填 6742 个既有项目；真 PostgreSQL 全矩阵
14 files / 228 tests passed，含双 holder 并发竞争只允许一条 Director 回复；`pnpm verify` 全绿（38 files passed +
1 skipped；467 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）；`git diff --check` 与新增 shell `bash -n`
通过。当前仍是本地未提交实现，尚无远程 commit / CI 证据，因此只判定 #132 代码与本地验收完成，不提前关闭 issue；
交接给 #129 的稳定输出是 `ConversationRepository`、0008 schema 和项目创建 v3 事件链。

### 2026-08-23 | #129 Director TaskKind / 同步接口与主 turn 编排本地实现

**接口与权限**：shared 已加入 `director_inspiration / director_side_query` 固定 TaskKind、sync-only 消息 DTO、按 role
判别的 message envelope、显式阶段推进请求及 3 个 Director 并发错误码。M1 HTTP 现提供项目作用域的消息 GET/POST 与
`stages/advance`；`stream` 在 schema claim 幂等前拒绝。`director_inspiration` 和预留旁路 TaskKind 只获得冻结的 L1
公共工具箱，不继承 `workflow.transition / user_decision.apply` 等 Director L2 写能力。

**主 turn 与恢复**：新增 Director Context source/模板，以唯一 conversation + user anchor 装配截至 sequence 上界的完整
task 消息组，预算不足只按整组裁剪，`guidance_level` 仅改变提示策略。DirectorService 在首次 idempotency begin 冻结
conversation/user/director/task IDs；L1 后取得共享可续租 lease，user/event/task-start 同事务落库，再经
`Gateway.callStream` 内部聚合并逐 attempt 计量。最终回复、completion 事件、task completed 与幂等 success 在 PG
anchor/status CAS transaction 内提交。same-key retry 严格恢复 success 或当前 user anchor；暂时 lease 争用为
failed-retryable，用户显式重试复用首次身份。client ID 被不同 envelope 占用返回公开 409，不降级为内部错误。

**显式推进与资源生命周期**：`project.stage.advance` 与消息 turn 争用完全相同的
`nm:v1:lease:director-main:{tenant}:{conversation}`，事务内锁 project/main conversation 并按 task/reply 复核至少一组
成功消息对后才允许 `INSPIRATION → OUTLINE`，同时写必填 `user_decision_id` 的 v2 事件与幂等快照。HTTP 断开不作为
provider cancel signal；DirectorService 跟踪受管 Promise，shutdown 停止接收新任务并等待在途任务持久化终态，随后才停
续租监督器并关闭共享 Valkey/PG。

**验收证据与边界**：共享 DTO、ToolRegistry、Context、API 与 lease 定向测试全绿；真实 Valkey 2 files / 10 tests 通过；
真实 PostgreSQL/Gitea 全矩阵 15 files / 234 tests 通过，其中新增 6 例覆盖推进后成功重放、活租约争用后同 key reclaim、
迟到回复 PG fencing、retryable provider 同 task 恢复、L1 failed-final 与 client ID 冲突。`pnpm verify` 全绿（41 files
passed + 1 skipped；484 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）；migration runner 隔离回归与 0008
历史回填/UUIDv7/唯一主会话/不伪造事件/up-down-up 确定性回归均通过，`git diff --check` 与新增 shell `bash -n` 通过。
当前仍是本地未提交实现，尚无远程 commit / CI 证据，因此不提前关闭 #129/#132，M1.B.03 继续标 `[→]`。

### 2026-08-23 | #129 / #132 Director 主会话远程验收完成

**提交与 CI 证据**：实现提交 `e91664df75af8dbd7316b51697d53010a9f6bfef` 已推送 `dev`；GitHub Actions
[CI #136](https://github.com/lyty1997/Narrative-Maestro/actions/runs/32646799538) 三项 job 全绿。远程重新通过
TypeScript / ESLint / unit / integration / build，migration up/down/runner、0003/0004 与新增 0008 专项回归，Valkey / PG
真实服务矩阵、runtime smoke 和 dependency vulnerability audit。

**验收结论**：#132 的唯一主 conversation、规范化消息 envelope 与持久化 anchor fencing 已成为 #129 的稳定地基；
#129 的 sync-only Director API、`director_inspiration` TaskKind、Context / ToolRegistry、共享可续租 lease、PG 最终 CAS、
same-key 恢复和显式阶段推进已形成完整可运行闭环。设计 review 的 3 个 P1 阻塞与 5 个 P2 一致性问题均有实现和反例测试
证据，M1.B.03 由 `[→]` 更新为 `[x]`，#129/#132 可按本条远程证据关闭。

**后续边界**：隔离旁路线程只读检索问答继续由 #137 独立交付；`InspirationBrief` 结构化确认对象与 OUTLINE 门槛替换继续
由 #138 独立设计。两项均未混入本次验收，也不影响主线程闭环判定。

### 2026-08-23 | #137 Director 隔离旁路线程编码前契约确认

**参考与范围**：对照 `/home/lyty/work/personal_projects/ref/codex` 的 `/side` 实现，保留“ephemeral fork、继承历史只作
reference、hidden boundary、主/旁路线程可切换、关闭取消”的产品价值；Narrative Maestro 进一步收紧为项目内只读能力，
不允许参考实现中的显式 mutation。本切片只设计 #137 后端，前端切换 UI、provider function tools、通用 evidence 检索与
InspirationBrief 仍不在范围。

**公开契约**：新增 project-scoped side thread PUT/GET/message POST/DELETE。客户端 UUIDv7 side/message identity
分别承担创建与消息的生命周期内幂等，不把问答快照写入 PG `idempotency_keys`；服务端解析唯一主 conversation 与已提交
user/director anchor sequence，冻结规范化 snapshot hash。每个主 conversation 最多一个 open side、owner 限
tenant/project/user、side 内串行且禁止 side-of-side；同 logical message 可在 retryable failure 后最多 3 个真实 task
attempt，每次独立计量审计。

**Store、取消与审计**：问答正文唯一副本放共享 Valkey，30 分钟 idle / 2 小时 hard TTL、最多 8 个 logical message
与 8 组成功 pair；PUT/claim/publish/close 全部以 Lua 原子维护 meta/state/open/lease。side lease 与 main lease 完全分离，
最终发布以 Valkey owner + expected revision CAS；HTTP abort 只 detach，DELETE 先清正文并使在途 holder 失权。持久层仅写
无正文 `agent.task_started` v2、terminal `agent/llm` 与真实 usage；Valkey 重启丢失后稳定 not-found，不从审计重建。

**计划与门禁**：Phase 1/implementation plan 已加入 M1.B.03b（3 PD），Track B 与总工日相应重算。当前仅修改设计文档，
未改 shared schema、生产代码或 migration；上述公开契约已获用户确认，编码门禁解除。下一步进入
service/store/API/测试实现，未完成前不得把 #137 判为功能验收通过。

### 2026-08-24 | Director 主会话 review 缺陷修复

**核实结论**：review 的 6 条评论均可由当前控制流或 SQL 契约复现，不属于误报。Director 首次 live 请求确实会把已分类的
Gateway / budget / coordination 错误重新抛成普通 Error；provider 成功后的输出安全拒绝与 PG fence miss 缺
`llm.stream_completed`；provider NUL 可越过输出边界；acquire 的 epoch 后检查会遗留已取得的 owner token；消息列表 SQL
缺 project 索引前缀；cursor discriminator 与公开契约不一致。

**修复与回归**：失败收敛现在向 live caller 抛出与冻结结果同码同 params 的 `DomainError`，租约依赖统一抽象为
`coordination`；provider 已完成且操作进入 final failure 时，先按 usage journal 追加唯一 `llm.stream_completed`，再写安全
证据和 `agent.task_failed`。provider 输出在 conversation PG 写入前经 `PostgresTextSchema` 拒绝 NUL，并冻结为不可重试
protocol failure；epoch 后检查失败会以 owner-token Lua CAS 尽力释放。ConversationRepository 的读取端口与 SQL 现同时携
`project_id + conversation_id`，匹配既有复合索引；cursor 固定为 `message_sequence_desc`，旧错误值按 invalid cursor 拒绝。

**验收证据**：TypeScript typecheck 通过；Director/lease/API 定向单元测试 3 files / 13 tests 通过；真实 PostgreSQL/Gitea
全矩阵 15 files / 238 tests 通过；真实 Valkey 2 files / 10 tests 通过。新增回归覆盖 live/frozen provider 错误等价、输出
安全与 fence 后 terminal audit、NUL 只计量一次、epoch orphan cleanup、project 复合谓词及 cursor ABI。`pnpm verify`
全绿（41 files passed + 1 skipped；485 tests passed + 1 skipped，skip 为真实 DeepSeek key smoke）。

### 2026-08-24 | #137 Director 隔离旁路线程本地实现与完整补测

**后端闭环**：shared 已落地严格 sync 的 side thread / message DTO 与稳定错误 ABI；API 提供 project-scoped
PUT/GET/POST/DELETE，继续执行认证、CSRF 与 L1，但不要求或写入 PG `Idempotency-Key`。Core 新增唯一主会话 anchor
只读解析、冻结快照 Context、Valkey meta/state/open/lease Store、独立可续租 side lease、脱敏 task/LLM audit 与
DirectorSideService。问答正文和 active input 只存在 Valkey；30 分钟 idle / 2 小时 hard TTL、8 logical messages、每条 3
attempt、8 组 pair 均由 Lua 原子维护。最终发布同时复核 owner token、task、expected revision 和完整 message envelope；关闭
先清正文与 lease，迟到 provider 只能补齐真实 usage/audit，不能发布或写主 conversation。

**并发、隔离与补测**：真实 PG + Valkey barrier 证明主 turn provider 悬挂时旁路可独立完成，既不取消、插队或写入主线；
主线随后追加及显式推进到 OUTLINE 后，同一 side 仍只装配创建时冻结的 anchor，reference bytes/hash 不漂移。伪造
`workflow.transition` 形状只作为文本，显式推进前项目保持 INSPIRATION。随机、未提交、跨 project/tenant、别项目 Director
reply 与 side message anchor 均统一 fail-loud；第二 side、side-of-side、side 内并发和篡改 pair envelope 均无半成品。
本轮额外补齐 success replay / same-ID conflict、输入安全 failed-final 冻结、输出安全 terminal audit、retryable attempt 新 task
与 attempt_no、L1 不重扫、idle 强制到期、Valkey 全量丢失及固定上限反例；同时移除会在固定绝对时间到点后随机失败的 TTL
测试写法，全部改为相对时间。

**本地验收证据**：Director side DTO/Context/lease/API 定向 4 files / 16 tests 通过；真实 Valkey 全矩阵 3 files / 15 tests
通过；真实 PostgreSQL/Gitea 全矩阵 16 files / 245 tests 通过；`pnpm build` 通过；`NODE_ENV=development pnpm test:runtime`
smoke 通过（API 12/12、Web 8/8，零失败）；`pnpm verify` 全绿（44 files passed + 1 skipped；498 tests passed + 1
skipped，skip 为真实 DeepSeek key smoke）。`git diff --check` 与最终工作区复核继续作为提交前门禁。
本地 `.env` 未显式设置 `NODE_ENV` 时 runtime 首跑按 #13 正确 fail-fast，测试进程补充既有必填值后通过，未修改用户私有
配置。当前实现仍未提交/推送，尚无包含本 diff 的目标分支 CI 证据；因此 M1.B.03b 继续标 `[→]`，#137 保持 open，不能把
本地通过冒充远程关闭条件。

### 2026-08-24 | #137 Director 隔离旁路线程远程验收完成

**提交与 CI 证据**：实现提交 `645e0b02f29f22ff1654bfd67293a4d63922cd76` 已推送 `dev`；GitHub Actions
[CI run 32677537242](https://github.com/lyty1997/Narrative-Maestro/actions/runs/32677537242) 三项 job 全绿。远程重新通过
dependency vulnerability audit、migration up/down/runner 与历史迁移回归、真实 Valkey/PG 集成矩阵、runtime smoke、
TypeScript / ESLint / unit / integration tests 和生产构建。

**验收结论**：#137 的严格 sync API、唯一已提交主线 anchor、冻结 reference snapshot、Valkey-only 正文、独立 side lease、
revision/owner/message-envelope fencing、生命周期内幂等与最多三次真实 attempt 已形成完整闭环。主 turn provider 悬挂时 side
可独立完成；关闭、TTL、Valkey 丢失、跨 tenant/project/user、嵌套旁路、第二 open side、side 内并发、输入/输出安全与迟到
provider 均有成功路径和反例测试。持久 EventStore 只保留无正文 task/LLM/usage 证据，主 conversation、项目阶段与
InspirationBrief 均不受旁路写入。

**状态与边界**：M1.B.03b 由 `[→]` 更新为 `[x]`，#137 已满足关闭门槛。前端主/旁路切换、provider function tools、通用
evidence 检索与 InspirationBrief 仍按既有独立任务推进，未混入本次验收。

### 2026-08-24 | #131 Reviewer 报告与用户决策状态机契约收口

**状态与映射收口**：Reviewer 审核成功固定 `REVIEWING → USER_REVIEW`，内部 conclusion / severity 只形成报告建议，
不授权三个用户终态。M1 textual 维度统一为 `style / character_behavior / consistency_textual`；internal→wire 采用
穷尽表：`pass / proceed_with_issues → pass`、`must_revise → needs_revision`、`must_rollback → blocked`，以及
`normal → minor`、`important → major`、`blocking → blocking`，未知值禁止默认降级并 fail closed。

**已确认公开接口**：新增 `POST /api/v1/chapters/{chapter_id}/review-decisions`，幂等 scope 为
`chapter.review.decision.create`；请求携当前 `chapter_revision`、精确 `review_report_id`、三态 `decision` 与可选 `reason`，
响应为迁移后的 `ChapterResource`。完整报告新增 `reviewed_chapter_revision + reviewed_git_ref`，决策 Service 以当前
revision、最新报告身份和服务端读取的 git ref 共同防止旧报告推进新正文；随机 / 跨域报告 404，过期报告稳定 409。

**事件与门禁**：审核成功链统一写 `review.report_created`、LLM / task 终态与
`chapter.status_changed(REVIEWING→USER_REVIEW)`；用户决策另写 `review.user_decided`、`chapter.status_changed`，仅
APPROVED 追加 `chapter.approved`，same-key replay 不重复事件。用户已于 2026-08-24 确认 endpoint / DTO、映射与错误 ABI；
shared 已落地报告 / 决策 schema、两张穷尽映射、fail-closed mapper、`chapter.review.decision.create` 与
`review.report_not_found / review.report_stale`，并新增 25 条契约断言。Repository、Service 与 HTTP route 仍留给
#133 / #130 / #135，不在 #131 越界实现。仓库级 `pnpm verify` 全绿：35 份 Markdown 引用完整、NUL / format / typecheck /
lint 通过，Vitest 45 个文件 / 524 条测试通过，另有 1 个文件 / 1 条测试按既有配置跳过。

### 2026-08-24 | Director 主/旁路 review 并发与幂等缺陷修复

**复核结论**：review 提出的 11 项均可由既有控制流、Valkey 状态机或 EventStore 事务边界触发，未发现误报。主 turn
会在失败幂等终态落库前释放 owner；旁路存在本机旧执行阻断新 claim、孤儿 terminal check/append 竞态、歧义 audit
commit 被改写为失败、失败 settlement 提前停续租及关闭后 audit 只尝试一次等窗口。阶段变化后的 PUT replay、pre-claim
Store 错误翻译、blocked-freeze 重读、post-call Gateway evidence 与 side context 原生角色/完整 task group 也均不符合既定契约。

**修复收敛**：主 turn 现在把失败 CAS、task/LLM 证据与重试保持在续租 owner 内，确认持久终态后才释放。旁路以 Valkey
claim 为共享真相替换过期本机条目；terminal audit 通过同事务“候选 append 取 stream advisory lock + 对账 + 必要时整体回滚”
实现并发/歧义 exactly-once；audit、成功发布与失败 Store settlement 均在 hard TTL 内由受管执行重试，显式关闭和 shutdown
等待 finalizer。创建 Lua 先恢复同 ID 资源再执行新建阶段门禁；错误边界覆盖 claim 前 Store 操作，竞态重读按真实结果分流，
Gateway 返回后立即冻结 usage evidence。Side Context 改为 hidden user boundary、主历史原生角色和不可拆分的 task/pair 预算选择。

**本地证据**：定向 unit 2 files / 14 tests、真实 PostgreSQL/Gitea 16 files / 246 tests、真实 Valkey 3 files / 15 tests
均通过；新增回归覆盖租约释放顺序、本机 stale execution、并发 orphan terminal、歧义 completed/publish、关闭 audit finalizer、
阶段后创建 replay、Store 错误映射、blocked-freeze race、Gateway evidence 与 anchor 完整 task group。最终仓库级门禁见本次
`pnpm verify` 全绿：35 份 Markdown 引用完整，NUL / format / typecheck / lint 通过，Vitest 46 files / 535 tests 通过，另有
1 file / 1 test 按既有配置跳过。当前改动尚未提交或推送。

### 2026-08-24 | Director 旁路 replay、publish fencing 与固定 ABI 再收口

**复核结论**：后续 review 的 6 条均属实，无误报。较早 successful operation 会错误借用线程最新 revision；完成审计后的
publish 重试没有在每次新 EVAL 前复核取消与 owner；主/旁路 lease 命令异常会泄漏为 `system.unknown`。anchor hash 还纳入了
契约明确排除的 identity / `created_at`，L1 blocked freeze 则错误续期 idle deadline。

**修复与取舍**：成功响应统一从持久消息对的 sequence 还原发布时 revision，允许线程后续推进而不破坏旧请求 replay。上一轮
为避免“Valkey 已提交但回包丢失”而加入 publish 重试，本轮保留该收敛目标，但改为每轮先查 operation ledger：已提交直接恢复，
未提交才在取消状态与 owner 双重 re-fence 后发起新 EVAL；`isOwner` 的 await 前后都检查本机取消，避免检查期间 close 的窗口。
lease 边界把真实 Valkey 命令失败统一包装为 coordination unavailable，同时保留 Lua reply contract error。anchor hash 严格只含
六个固定字段；blocked freeze 使用 `SET ... KEEPTTL`，只记录冻结错误，不改活动时间或 state/open 绝对到期。

**本地证据**：定向 unit 4 files / 29 tests、真实 Valkey 3 files / 16 tests、真实 PostgreSQL/Gitea 16 files / 246 tests 通过。
`pnpm verify` 全绿：35 份 Markdown 引用完整，NUL / format / typecheck / lint 通过，Vitest 46 files / 541 tests 通过，另有
1 file / 1 test 按既有配置跳过。本轮未改变公开接口、状态机或错误码真相源，改动尚未提交或推送。

### 2026-08-25 | #133 review_reports 持久化地基本地闭环

**数据与不可变边界**：新增 `0009_review_reports` forward/down migration，以 review conclusion /
recommendation PG enum、完整 ReviewIssue/EvidenceRef JSONB CHECK、project/chapter 复合归属 FK、FORCE RLS 与
`(tenant_id, project_id, chapter_id, created_at DESC, id DESC)` 索引建立数据库双重守护。报告事实
插入后不可改写，触发器仅放行 `deleted_at` 变化；`issues` 内部 snake_case 保持 Reviewer schema
原样，textual 未生成的 `cross_chapter_signals` 明确规范化为空数组。

**Repository 与稳定读取**：Core 新增严格运行时 ReviewReport schema、Drizzle typed mirror 及
`ReviewReportRepository`，支持创建完整 internal report、按 ID 读取、按章 latest 和
`(created_at DESC, id DESC)` keyset 历史分页。写入前与读取后共用同一 strict schema；未知字段、
dimension/layer/round 错位、空/畸形 evidence、NUL 或非 JSON 值均 fail loud，不做 wire 投影或状态回写。

**本地验收证据**：Reviewer schema / enum 定向 2 files / 42 tests 通过；`test-migration-0009.sh`
在隔离真 PG 完成 up/down/up、FK/CHECK、不可变、RLS 与 EXPLAIN 索引命中；全量
`pnpm test:db` 17 files / 252 tests 通过，其中新增 5 项覆盖无损往返、同时间戳分页、跨租户/串项目
反例、非法 conclusion/evidence 和软删除。migration runner、`db:check`、生产 build 与 `pnpm verify`
均通过（verify：47 files passed + 1 skipped；553 tests passed + 1 skipped）。上述结果是提交前本地证据；本条随
#133 实现进入 `dev`，远程 CI 成功后才具备关闭证据，不把本地绿冒充远程门禁结果。

### 2026-08-25 | #133 后续 review 的计量、shutdown 与审计删除缺陷修复

**复核结论**：review 的 4 条评论均属实，无误报。Director 同 key retryable reclaim 会复用原 task，已有 usage 可累积到
共享事件 64 项上限；旧实现只在 provider 已计量后检查，越界时成功事务和 final failure 事务都会因同一证据数组失败。
Director side 的 `close()` 只取消已进入 `activeExecutions` 的 claim，identity / inspect / L1 / begin 中的受管消息仍可能在
shutdown 后取得执行权；成功 task audit 与 Valkey operation terminal 又被同一个 `taskCompleted` 条件误绑，导致发布前取消时
遗留 `processing + active_turn`。`review_reports` 虽声明只允许软删，但 0009 仅拦 UPDATE，而拥有全量 DML 的
`system_role` 可直接硬 DELETE。

**修复与反复变更取舍**：主 turn 现在于 plan / Context / provider 前按 M1 Gateway 最坏 2 条物理 attempt 回读并预留 usage
容量；超过共享 64 项护栏时以 Director 已公开的 `llm.gateway_circuit_tripped` failed-final 收敛，不把 Writer 专属 6 条策略或
`scope / metered_*` params 扩展成新公开契约。Side service 从 pre-claim 首个 await 起传播 service-wide shutdown signal；若
shutdown 与 `beginAttempt` 回包竞态，已赢得的 claim 仍进入持租约失败路径并先收敛 Store。此前 `42b515b` 正确阻止了
`taskCompleted → taskFailed` 双 terminal audit，却把“不可再写失败审计”误等同于“不再收敛临时 Store”；本轮将二者解耦，
保留 completed audit，同时仅把 shutdown 前未发布 operation 冻结为 retryable。`1733f2a` 的“每次新 publish 前重新 fencing、
歧义 EVAL 先对账”继续保留；orphan abandon 一旦开始 durable audit，即使 shutdown 到达也先完成 Valkey CAS，避免新分裂。

报告硬删守护没有回写已经进入迁移账本的 0009，而是新增可前向升级及回滚的
`0010_review_reports_delete_guard`；它把触发器扩为 `BEFORE UPDATE OR DELETE`。保留 `system_role` 的默认 DELETE grant，
与既有 append-only 表采用相同双防线：ACL 不是唯一保障，表级触发器还能抵御未来默认授权或误授权。

**本地验收证据**：Director side 定向并发测试 1 file / 17 tests 通过；隔离真 PG 的 0009/0010 完成旧库升级、
up/down/up、system_role 硬删拒绝、软删、FK/CHECK、RLS 与索引计划；当前已记录 0009 的开发库成功只应用 0010，`db:check`
通过。`pnpm test:db` 17 files / 253 tests、`pnpm verify` 47 files / 557 tests 均通过，另有既有 1 file / 1 test skipped；
migration runner、生产 build、Shell 语法与 `git diff --check` 同样通过。本条与修复一并进入本地提交；推送及远程 CI 证据仍待后续用户指令。

### 2026-08-25 | #130 Reviewer textual 单轮本地闭环

**上下文与公开入口**：Context Orchestrator 新增 `reviewer_textual` 模板，以精确
`chapter_revision + git_ref` 从 PG/RLS 与 Gitea 读取当前正文，并按完整章节裁剪最多 3 章近期已发布正文；当前章按空行确定性编号
`[P<n>]`，source snapshot 冻结正文身份与证据段落数，未提供的角色状态和当前弧摘要显式标为 unavailable。新增
`POST /api/v1/chapters/{chapter_id}/review`，固定 `chapter.review` 幂等 scope、CSRF、strict request 与 fail-closed
internal→wire 映射；M1 仅接受 textual round。

**服务事务与失败收敛**：Reviewer 严格校验 provider JSON、三种 textual dimension、内部 conclusion / severity 和非空且不越界的
paragraph evidence；M1 指标必须由后续 Context metric engine 计算，provider 自报 metrics 会按 strict schema 拒绝。服务端生成
report/task/issue identity。成功事务以 CAS 将 `REVIEWING → USER_REVIEW`，同时写完整
`review_reports`、`llm.stream_completed`、`review.report_created`、`chapter.status_changed`、`agent.task_completed` 与冻结的幂等响应；
所有 Reviewer conclusion 均不越权选择用户终态。same-key replay 不重复计费或事件，revision/ref/status/租户、quota、Gateway、schema
及事务歧义分别按既定 retryable/final 语义收敛；Gateway L2 内容过滤失败保留 call/usage/`llm.error_occurred` 证据。调用 Gateway
前为最多 2 次物理 attempt 预留共享 64 项 usage ABI 容量。

**本地验收证据与剩余门禁**：Reviewer context/API 定向 2 files / 9 tests，Reviewer 真 PG 与事务故障注入 1 file / 18 tests，
全量 `pnpm test:db` 18 files / 271 tests 均通过。`pnpm verify` 全绿：35 份 Markdown 引用、NUL / format / typecheck / lint
通过，Vitest 49 files / 566 tests 通过，另有既有 1 file / 1 test skipped；API/Web 生产构建通过。M1.B.05 当前保持 `[→]`：本地
改动尚未提交、推送并取得远程 CI 证据，且 #135 用户审核决策入口仍是 #130 的关闭门禁，不把本地 Reviewer 纵切完成等同于父
issue 已关闭。

### 2026-08-25 | Reviewer 报告语义与 Director 旁路竞态再收口

**复核结论**：后续 review 的 5 条评论均属实，无误报。Reviewer textual 输出只校验字段形状，允许
`pass + blocking` 与 blocking issue 未标记 `blocks_next_chapter` 的矛盾报告进入成功事务。Director side 的 begin Lua
又在 existing operation 前执行 revision fence，使同 ID 请求的成功重放或 hash conflict 被竞态误报为 turn in progress；
合法 hard TTL 跨越与非法日期共用 Store contract error，导致迟到 begin/publish 暴露 `system.unknown`。failure settlement
提交后丢回包时没有先对账，可能以 lease loss/fence miss 覆盖原冻结错误；损坏的内容安全冻结体也可能形成缺少
`blocked_terms` 的 422，或被构造器静默重算字段。

**修复与反复变更取舍**：provider 输出和持久 ReviewReport 现在共用报告级语义 refinement，只固化 spec 明示的
`blocking → must_revise/must_rollback + blocks_next_chapter=true`，不额外禁止 pass 携带 normal/important issue。begin Lua
先解析同 ID 的 hash 与 terminal/processing 状态，再只对全新或 retryable claim 执行 revision fence；revision 仍保护所有新写，
没有为重放放宽 CAS。hard TTL 到期在 begin/publish 边界稳定返回 not-found，非有限日期继续 fail loud。

`1733f2a` 已正确建立“publish 歧义提交先对账、未提交才重新 fencing”，本轮把同一原则补到 failure settlement：只接受
logical operation 上与当前 snapshot 完全匹配的 failed-final（或对应 retryable）终态，不持失效 owner 发起新写。
`cb2af42` 对 completed terminal audit 与临时 Store settlement 的解耦继续保留，本轮不会追加第二个 task terminal。
冻结内容安全错误按共享专用 schema 完整核验 code/params/source/severity/count/terms；缺失或漂移统一 fail closed 500，
有效快照才原样恢复 422。

**本地验收证据**：`pnpm verify` 全绿，49 files / 570 tests 通过，另有既有 1 file / 1 test skipped；完整
PostgreSQL/Gitea 集成矩阵 18 files / 273 tests、真实 Valkey 3 files / 18 tests 均通过，文档引用、NUL、Prettier、TypeScript、
ESLint 与 `git diff --check` 同样通过。本轮尚未提交或推送。

### 2026-08-25 | Director side publish 歧义提交根因收口

**根因与不变量**：此前 `publish` Lua 只支持一次 owner/revision CAS；首次提交会清除 `active_turn` 与 lease，因此同一发布在
回包丢失后重试必然得到 `fence_miss`。`1733f2a` 在 service 层增加“先 inspect、再重新 fencing”是必要止血，但通用
operation 读取只能由 service 手工比较部分字段，并且“inspect 未提交 → 再次 publish”之间仍可能恰好落入上一条在途命令。
本轮把主要不变量下沉为 Store 原子协议：同一 `task_id + expected_revision + 完整 user/director pair` 无论首次提交还是精确
重放，都必须返回同一成功 pair；任何字段漂移都 fail loud，且重放不得修改后来 turn、revision、消息或 idle deadline。

**实现与反复变更取舍**：同一 Lua 现在提供只读 `RECONCILE` 与可写 `COMMIT` 两种模式，并在 owner fence 前先按 task 定位
succeeded operation，逐字段核对 ID、sequence、role、content、关联 ID、task 与 `created_at`。完全匹配直接返回现存快照，
不要求已被首次提交删除的 lease，也不执行 SET/PEXPIRE；同 task 但 pair 不一致作为 Store contract error。`COMMIT` 在尚未
发布时仍完整执行 open/owner token/active task/expected revision/lease CAS，故没有为歧义恢复放宽新写权限。Service 只在确实
发起过 publish 后调用专用只读对账；未发布才重新 `assertActive`，而可写 publish 自身也支持精确幂等重放，封闭 probe 与第二次
EVAL 之间的竞态。若远端提交先于 shutdown，已存在的成功终态获胜；若 shutdown 先于提交，既有路径仍禁止新 EVAL 并把
operation 收敛为 retryable，不把两种时序混成同一失败补偿。

**本地验收证据**：Director side 定向 unit 1 file / 20 tests、真实 Valkey 3 files / 18 tests 通过；故障注入覆盖提交后丢回包且
线程已推进、提交后才 shutdown、未提交后 close，以及完整 pair 的时间戳漂移反例。真 Valkey 还验证精确旧 pair 重放保持
revision=2、四条消息与第二次发布后的 `expires_at` 不变。`pnpm verify` 全绿：文档、NUL、Prettier、TypeScript、ESLint 与
49 files / 571 tests 通过，另有既有 1 file / 1 test skipped；完整 PostgreSQL/Gitea 18 files / 273 tests 通过。当前改动尚未
提交或推送。

### 2026-08-25 | Director side GET 恢复、wire 运行态与主租约 fence 收口

**复核结论**：后续 review 的 3 条评论均属实，无误报。旁路孤儿恢复虽然已存在于 POST 的 operation inspect 路径，但 GET
只读取 thread state，worker 崩溃且 30 秒 lease 到期后会继续返回残留 `active_turn`，既不追加 abandonment terminal，也不把
logical operation 转为 retryable。领域快照的 `status: open` 表示临时线程生命周期仍开放，API mapper 却直接把它当成 wire
运行态，违反 `active_turn != null <=> status == running`。主 Director 的 owner probe 又只在 `isOwner()` 前检查 renewal loss；
若 probe 已读到 true、回包期间 watcher 先报失权，旧 true 仍可放行后续 PG 事务。

**根因修复与反复变更取舍**：GET Store Lua 现在于同一线性化快照读取 meta/state/lease owner，原子区分正常 running 与
lease 已消失的 orphan；service GET 接收真实 RequestContext，并与 POST 共用 `abandonOrphanedAttempt`，固定执行 task stream
durable audit 后再做 Valkey owner/task/revision CAS，GET 本身不刷新 idle TTL。wire schema 接受 `open | running` 并校验双向
不变量，mapper 只按 `activeTurn` 派生公开状态；领域 `open` 继续保留“资源未关闭”的单一含义，不新增第二份 Store 状态。
主租约在 owner probe await 返回后再次检查 watcher loss，与旁路已有的 post-await cancellation fence 对齐。

这三项不推翻前一轮 publish 根因修复：publish 处理的是“COMMIT 已成功但响应丢失”的跨存储歧义，本轮 GET 处理的是“进程在
terminal/publish 前死亡、lease 到期”的访问路径覆盖，二者是不同 crash window。此前 service 层通用 inspect 补偿确属止血，
上一轮已将 publish 幂等不变量下沉到单个 Store Lua；本轮没有再叠加 publish 猜测分支，而是复用专用原子协议和既有 orphan
terminal 顺序。状态与主租约问题则是原实现遗漏，并非前几轮修改互相反复。

**本地验收证据**：定向 unit/shared/API 3 files / 31 tests、完整 PostgreSQL/Gitea 18 files / 274 tests、真实 Valkey
3 files / 19 tests 全绿。新增故障注入覆盖 GET 原子识别失租 active turn、audit-before-abandon、operation retryable，以及
renewal 在 owner probe await 中途失权而旧 probe 仍返回 true 的竞态。全量 `pnpm verify` 同样全绿：文档引用、NUL、Prettier、
TypeScript、ESLint 与 49 files / 572 tests 通过，另有既有 1 file / 1 test skipped；当前改动尚未提交或推送。

### 2026-08-25 | #135 用户审核决策 API 本地闭环

**公开入口与读取闭环**：实现 `POST /api/v1/chapters/{chapter_id}/review-decisions`，固定
`chapter.review.decision.create` 幂等 scope，严格接收当前 `chapter_revision`、精确 `review_report_id`、三个用户终态与可选
reason。首次 `200 ChapterResource` 连同 `latest_review` 冻结为幂等快照，same-key same-hash 只读回放；same-key different-hash
稳定冲突。章节 GET 同步返回当前最新审核摘要，使客户端能够从同一资源取得下一次决策所需的 revision 与 report identity。

**事务、权限与并发不变量**：最终 tenant transaction 先按 active chapter 无条件 `FOR UPDATE`，在锁内依次执行归属项目、
revision、`USER_REVIEW` 状态、报告 tenant/project/chapter、`created_at desc,id desc` 最新身份与 `reviewed_git_ref` 校验；不同 key
并发决策至多一个成功。报告行另持 `FOR SHARE` 到事务结束，维护软删不能穿过校验与提交窗口。成功原子更新章节 status/revision，
按序追加用户 actor 的 `review.user_decided` 与带 cause 的 `chapter.status_changed`，仅 APPROVED 再写 `chapter.approved`，并在同一
事务落 succeeded 快照。Reviewer conclusion/severity 保持不可变建议事实，不替用户选择终态；跨租户/项目/章节及软删报告统一
not-found，非最新或 Git 漂移统一 stale，任一事件或幂等终态写失败则全部回滚并允许 same-key reclaim。

**本地验收证据**：#135 真 PostgreSQL 定向 1 file / 11 tests 通过，覆盖三终态事件链、冻结重放/哈希冲突、不同 key 并发、
报告归属与 stale、固定错误优先级、报告共享锁、事件及 idempotency success 故障回滚。完整 PostgreSQL/Gitea 矩阵
19 files / 285 tests 全绿；`pnpm verify` 通过文档引用、NUL、Prettier、TypeScript、ESLint 与 49 files / 583 tests，另有既有
1 file / 1 test skipped，API/Web 生产构建通过。提交、推送与远程 CI 仍待后续指令。

### 2026-08-26 | Director side 安全终态、Reviewer 证据与消息查询契约收口

**复核结论**：后续 review 的 6 条评论均属实，无误报。Side L1 blocked 分支只把 422 冻结在 Valkey，既没有持久脱敏
`content_safety.blocked`，又会在 freeze 已提交后被通用 shutdown checkpoint 改写为 503。Reviewer 成功 Gateway 适配只保留
`finalCallId`，使第二次物理 attempt 成功后的 schema failure 错记为 attempt 1 / retry 0；报告 refinement 只实现了 blocking
规则，漏掉相邻的“无 blocking 且多条 important 必须 `proceed_with_issues`”；task lifecycle 与可持续增长的 `llm.*` 过程事件
共用 newest-256 窗口，唯一 start 可被挤出。Conversation Repository 的接口片段又漏掉 `projectId`，使实现无法满足正文已
明确的复合索引前缀与 project/conversation 双身份约束。

**根因修复与反复变更取舍**：blocked 输入现在作为完整终态协议处理：第一次 freeze 发出后进入不可取消的幂等收敛段，
回包丢失时重发同一 Lua，`operation_exists` 后无取消对账；首次与 replay 都按
`side_thread_id + client_message_id` 独立审计流，以候选 append、stream advisory lock 和事务回滚实现 exactly-once，只留 term
hash/category/severity/count，且不启动 task/provider。failed-final inspect 带回 thread deadline，使 freeze 与审计之间崩溃可由
replay 补齐。这里没有撤销此前 operation race、publish 歧义、orphan 或 pre-claim shutdown 修复；那些窗口真实存在，但
`cb2af42` 把“await 后检查取消”机械延伸过 freeze 提交点，且初版 #137 没把“不启动 task 的 blocked 分支”纳入 durable evidence
模型。本轮统一为“任何 Store 写一经发出先解歧义；终态先补持久证据，再响应或取消”，不是再删除一行检查。

Reviewer Gateway success result 与失败证据现在共同携带完整 `finalAttempt(callId/attemptNo/retryCount)`；报告 provider 边界和持久
事实继续复用同一领域 refinement，并补齐 important 计数规则。生命周期读取改为单条查询只取三种 `agent.task_*` kind，以
`limit=3` 探测超过合法 `start + terminal` 的基数；重复、畸形 payload、task 身份漂移及无 start 的 terminal 全部 fail closed，
不通过扩大 256 窗口延后故障。`69b5e7d` 的 blocking 修复本身正确，但当时按单条 review 局部实现，漏读同一 merge-rule 段落，
确属不完整修复；本轮收回领域单一不变量。Conversation 查询则把 `projectId` 从规范接口、TypeScript port、SQL 到 stage caller
全链补齐，并以跨项目错配反例验证；该处是一次性契约漂移，不是此前补丁反复失效。

**本地验收证据**：定向 unit 2 files / 35 tests、完整 PostgreSQL/Gitea 19 files / 288 tests、真实 Valkey 3 files / 19 tests
通过；`pnpm verify` 全绿，含 35 份文档引用、NUL、Prettier、TypeScript、ESLint 与 49 files / 587 tests，另有既有
1 file / 1 test skipped；API production typecheck build 与 `git diff --check` 通过。首次沙箱内 DB/Gitea 连接及 `check:nul`
分别因 localhost / `spawnSync git` EPERM 无法执行，按失败处理规则在获准环境完整复跑后取得上述绿色结果。当前修复尚未提交。

### 2026-08-26 | Director side 身份、DTO 与主 Director LLM 终态复核

**复核结论**：review 的 3 条评论均属实，无误报。旁路 Store 只在 operation ledger 查
`client_message_id`，客户端复用既有 Director message ID 时会被当成全新 operation；publish Lua 随后先提交重复 ID，再由
`messagesForSuccess` 读到旧 Director 消息并在提交后抛错。共享 `DirectorSideThreadResourceSchema` 又只实现了已记录五项不变量
中的 status/pair/revision 三项，仍接受 active client ID 与成功消息重叠及非正生命周期。主 Director 在
`PostgresTextSchema` 前设置 completion evidence，使含 NUL 的 `llm.provider_protocol_error` 被失败收敛器写成
`llm.stream_completed` 而不是 `llm.error_occurred`。

**根因与反复变更判断**：历史上的 publish 回包歧义、孤儿租约、freeze 审计分别覆盖不同 crash window，并非同一补丁反复失效；
但本轮两项旁路缺陷确属不变量落实不完整。初版只围绕 operation 幂等场景测试 ID，未把 operation 与成功 message 视为同一 ID
命名空间；后续 wire 修复又只补了 review 当时命中的 status，不曾按真相源的五项清单逐项验收。NUL 问题则源于把“provider
Promise 已 resolve”混同为“逻辑流成功”，此前测试也把这一错误分类固化为预期。修复把消息 ID 冲突检查下沉到只读 inspect 及
freeze/begin 两个原子写入口，拒绝后同时核验 transcript、revision 与 active turn 未变；共享 schema 一次补齐剩余两项不变量并
用带时区的等价时刻防止字符串比较。主 Director 只在 PostgreSQL text 边界通过后构造 completion evidence，provider 协议错误
因此稳定选择 error terminal，输出安全等合法 provider 完成后的业务拒绝语义保持不变。

**本地验收证据**：共享 DTO 定向 1 file / 5 tests、真实 Valkey 3 files / 19 tests、完整 PostgreSQL/Gitea 19 files /
288 tests 通过；`pnpm verify` 全绿，包含 35 份文档引用、裸 NUL、Prettier、TypeScript、ESLint 与 49 files / 587 tests，
另有既有 1 file / 1 test skipped。沙箱内首次 `check:nul` 因已知 `spawnSync git EPERM` 无法读取 Git 索引，按失败处理规则在
获准环境重跑全量门禁后通过。当前修复尚未提交或推送。

### 2026-08-26 | #135 用户审核决策跨层链与关闭验收

**缺口与最短链**：分层验收此前分别证明了 Reviewer 与用户决策，但决策测试通过 fixture 手工插入报告，尚未证明两个真实 Service
对同一份持久事实的 revision / report identity 解释一致。本轮在同一 tenant 与真实 PostgreSQL 上串接
`ReviewerService.review()` → `ChapterService.createReviewDecision()`；只替换尚未生产放量的 LLM Gateway、只读 Gitea 与 quota
外部边界，不 mock Repository、EventStore、幂等工作单元或事务。Reviewer 产出 `must_rollback` 报告后固定推进
`REVIEWING rev7 → USER_REVIEW rev8`，用户仍可显式选择 `APPROVED` 进入 rev9，且原报告结论不被改写。

**跨阶段反例与审计**：若客户端把报告记录的 `reviewed_chapter_revision=7` 错当成当前章节 revision 提交决策，服务稳定返回
`chapter.revision_conflict`，已提交报告、usage、`USER_REVIEW` 状态和 Reviewer 事件保持不变，也不产生用户决策事件。改用当前
rev8 与同一真实 report ID 后，章节流严格为 `review.report_created → chapter.status_changed → review.user_decided →
chapter.status_changed → chapter.approved`；Reviewer / user actor 分界、decision cause 与 report ID 全部可回读。两个 operation scope
各自 same-key replay 均返回冻结快照，Gateway、usage、报告、状态与事件不重复。

**验收证据**：`tests/db-integration/reviewer-service.test.ts` 定向 1 file / 24 tests、完整 `pnpm test:db` 19 files / 289 tests
通过；`pnpm verify` 通过文档引用、裸 NUL、Prettier、TypeScript、ESLint 与 49 files / 587 tests，另有既有 1 file / 1 test
skipped。#135 的三终态、报告事实不改写、幂等/并发/隔离/stale/共享锁与事务回滚证据保持全绿；目标分支提交与 CI 链接归档到
Issue 关闭评论。关闭 #135 不自动关闭父 #130，后者仍须按父节点口径独立验收与归档。

### 2026-08-26 | #130 Reviewer textual 父节点完整闭环

**父子树与范围结论**：#131 已完成 Reviewer / 用户决策状态所有权、internal→wire 映射与事件 ABI 收口，#133 已完成
`review_reports` migration、Repository、RLS、索引与删除守护，#135 已完成显式用户决策三终态；三个原生子 Issue 均已独立关闭。
Reviewer 基线 `87e0ddc`、语义/审计收口 `69b5e7d` / `d3dec69`、用户决策 `2924288` 与跨服务证据 `0007ca4` 均已进入
`dev`。#130 只交付 M1 textual 三维，不把 structural 六维、图谱/pending、Director 转译、前端 UI 或真实 provider 放量伪装成
本节点完成。

**Reviewer 纵切证据**：真实 Context Source 按请求的 `chapter_revision + git_ref` 读取同一正文快照，确定性装配当前章段落、最近章节
与 unavailable 信号。真实 PostgreSQL 补证以当前第 5 章、同卷第 1–3 章及跨卷/跨项目干扰章驱动来源查询，并用严格 Git fixture
证明 current 与倒序选中的最近三章都只按各自 repo/path/ref 精确读取且无额外读取，Gateway 实际收到的最近章完整正文恢复为
`1 → 2 → 3`，报告 evidence 可指向最近章段落并从 PG 回读；独立越界反例证明 recent evidence 仍受已装配段落范围约束，且失败时
不写报告或成功状态。遗漏 project/volume 过滤、路径/ref 错配、prompt 顺序漂移或跳过 recent evidence 校验都会使测试失败。
Provider 输出经 strict schema、textual dimension、paragraph evidence 与报告级语义规则 fail closed。四种内部
conclusion 均只执行 `REVIEWING → USER_REVIEW`，成功事务原子写报告、usage 聚合、`review.report_created`、
`llm.stream_completed`、`agent.task_completed` 与章节状态事件；HTTP 仅返回共享 schema 校验后的摘要。

**失败与跨子任务证据**：revision/ref/status/tenant 漂移、quota、Gateway、内容过滤、畸形 JSON、未知枚举、证据越界、报告语义矛盾
及最终事务故障均有稳定错误与无伪成功审计；same-key replay 不重复 provider、usage、报告、事件或迁移。父级最短链在同一真实
PostgreSQL 状态上直接把 Reviewer 生成的 report 交给用户决策：`REVIEWING rev7 → USER_REVIEW rev8 → APPROVED rev9`；误用报告
内旧 revision 时 conflict trace 零事件，改用当前 revision 后五事件链、actor、cause 与 report identity 完整可回读，且报告建议不被
用户终态改写。

**最终验收**：Reviewer Context / domain / API 定向 3 files / 32 tests、Reviewer 真 PostgreSQL 1 file / 26 tests、完整
`pnpm test:db` 19 files / 291 tests 通过；`pnpm verify` 通过文档引用、裸 NUL、Prettier、TypeScript、ESLint 与 49 files /
587 tests，另有既有 1 file / 1 test skipped。代码基线 `0007ca4` 的 CI run `32943613674` 与路线图/父级归档提交 `27c7617` 的
CI run `32944945551` 均为三个必需 job `completed / success`，包含 app build、迁移往返、Valkey、PG integration 与 runtime
smoke；最近章节补证的最终提交及目标分支 CI 链接归档于 #130 关闭评论。M1.B.05 据此标为 `[x]`，但不会连带关闭仍有其他未完成
分支的上级 #127 tracker。

### 2026-08-26 | #127 M1.B Track tracker 完整闭环

**父树与历史事实**：#127 的六个直接子 Issue #102 / #128 / #129 / #101 / #130 / #137 及嵌套支撑
#132 / #103 / #131 / #133 / #135 均已独立关闭，原生父子与 blocked-by 关系经机器回读与规划 DAG
一致。原验收文案曾写「#132 先独立关闭，再编码 #129」；实际是 #132 先完成本地实现并通过 228 / 228
验收，随后编码 #129，两者由同一提交 `e91664d` 交付，GitHub 上 #132 反而比 #129 晚约 30 秒
关闭。本次依真实时序改写勾选项，不伪造原生关闭顺序。

**tracker 级最短组合链**：在同一 tenant / project 下使用生产 Hono 路由与 `buildContainer`，Repository、
EventStore、幂等工作单、PostgreSQL、Valkey 与 Gitea 均为真实实现，仅将尚未放量的 LLM provider
替换为确定性 mock。链路依次完成两轮 Director、same-key 冻结重放、GET 乐观重取，证明
`auto_advance=true` 仍保持 INSPIRATION；再由用户显式推进 OUTLINE，Writer SSE 生成并将 revision / git ref /
Gitea SHA 落盘，Reviewer 精确消费该 revision / ref 生成报告并进入 USER_REVIEW，旧 revision 决策稳定
409 且零事件，当前 revision 上的显式 APPROVED 才进入终态。最终以真 PostgreSQL 回读四份 usage、
task / trace 因果、报告唯一性、章节迁移顺序及 `review.*` 事件全集；这是连续的真应用命令链，不声称
Director 已自动编排 Writer / Reviewer。

**并发、断开与隔离边界**：真 PostgreSQL 用例证明 provider 悬挂时 same-key 只返回
`request.idempotency_in_progress` 且无第二次 lease / provider / message，different-key 与 stage 争用同一主租约，
turn 收敛后显式推进与迟到重放不双写；旧 holder / anchor 前进由 PG CAS fence，TTL owner 由真 Valkey
CAS 用例证明。新增 abort 链在 Hono `Request` 上模拟 abort，证明 provider execution signal 不被传播取消，
独立 GET 有界轮询最终取得唯一消息对且 same-key replay 一致；该证据边界是 Hono Request abort，不冒充
真实 waiter detach 或 TCP socket 断连。#137 已独立证明 side 与 main 在 PG / Valkey 并发下隔离。

**根因与身份边界**：本次没有发现新的生产状态机或实现缺陷，反复补的是 tracker 证据口径，不是在生产
代码上缝缝补补。叶子 Issue 分层关闭后，父节点没有恢复整体组合视角，且早期关闭证据对 stage /
abort 存在过度宣称；#127 保持开启使这些缺口在伪闭环前被捕获。本轮用一条生产组合链加对变异敏感
的并发、身份和事件全集断言一次收口。M1 当前没有 `agent_run_id`，实际验证的稳定运行身份是
`task_id + trace_id + usage / EventStore`；`agent_run_id` 对 M1 不适用，由 Execution Platform #134 承接。

**本地验收与范围**：新增三链定向真依赖 3 files / 15 tests，完整 `pnpm test:db` 20 files /
293 tests，真 Valkey 3 files / 19 tests，`pnpm test:integration` 15 files / 251 tests 通过；`pnpm verify` 通过
文档引用、NUL、Prettier、TypeScript、ESLint 与 49 files / 587 tests，另有既有 1 file / 1 test skipped；API / Web
production build 与 `NODE_ENV=development pnpm test:runtime` smoke（API 12 / 0 fail，Web 8 / 0 fail）均通过。
首次沙箱内 `check:nul` / integration 因 `spawnSync git` / localhost listen EPERM 无法执行，runtime 未显式传
`NODE_ENV` 时按 #13 正确 fail closed，均在获准且显式的配置下原样重跑全绿。本节只闭环 M1.B 的
确定性 mock tracker；#72 仍保持开启，M1.A / C / D 未完成项、#17 / #38 真 provider / quota 门禁以及
#134 / #138 后续范围均未被本次验收提前宣称完成。目标分支提交与 CI 证据将回填 #127 关闭评论并同步
#72。

### 2026-08-26 | Reviewer 恢复性、REVISING 复合状态与 Director 终态证据复核

**复核与复发判断**：review 的 5 条评论均属实。`USER_REVIEW → REVISING` 只更新 status，确实会把正常 Writer 链留下的
`draft_substate=done` 带入 REVISING，使下一次 Writer claim 固定失败；Reviewer 又把公开契约允许的空正文当成 adapter 损坏，
并把最长 500k 的当前章作为单次 16k/80k 预算内不可切 required item。Director side DELETE 会绕过 POST/GET 已有的 orphan
abandon，主/旁路 Director 的 success DTO 则只保留 call ID，使第 2 次物理 attempt 成功后的 post-call 协议错误退回 attempt 0。
其中三类是已出现模式的复发：Writer recent 空正文已在 2026-08-20 修过，Writer/Reviewer 完整 attempt 身份分别在
2026-08-21 与 2026-08-26 修过，side orphan 恢复也已在 POST/GET 收口；新增 Agent/访问路径复制了局部实现，却没有继承完整不变量。

**根因修复**：章节 Repository 的复合 CAS 从 Writer 专名提升为通用 `transitionChapterState`，审核决策进入 REVISING 时在同一
revision/git-ref fence 内把子状态归一化为 null。Reviewer Context 对空正文输出无伪段落的 `body_status=empty`，并以段落号 +
字符 offset cursor 将超预算正文切成连续、无重叠、完整覆盖的多次 Gateway 调用；每片只允许引用本片可见 evidence range，服务
合并全部输出、usage 与最终 completion 后才推进 USER_REVIEW。各 Agent 的 attempt 身份抽成共用类型，Director success 端口改为
携带完整 `finalAttempt`，主/旁路 post-call 错误直接沿用。Side GET 与 DELETE 共用 `loadThreadWithOrphanRecovery`，统一执行 durable
terminal → Valkey abandon CAS → 最终删除的顺序。可复用护栏同步写入 `known-issues.md`，避免以后按 Agent 或 HTTP method 再次漏接。

**验证**：TypeScript typecheck 通过；Reviewer Context + Director side 定向 unit 2 files / 29 tests、Reviewer/章节决策/
Director 与全套真 PostgreSQL/Gitea 20 files / 295 tests、Review/Director side API 定向 2 files / 22 tests 通过。500k 单段正文
回归真实执行多次预算内调用，逐片字符范围首尾相接到第 500000 字，最终报告、全部 usage 与单一 task completion 一致；空正文成功
生成可决策报告；第 2 attempt 的 NUL/protocol error 均回读到 call_id/attempt_no=2/retry_count=1。完整 `pnpm verify` 全绿，
包含 35 份文档引用、裸 NUL、Prettier、TypeScript、ESLint 与 49 files / 590 tests，另有既有 1 file / 1 test skipped；
`git diff --check` 通过。

### 2026-08-27 | Reviewer 任务快照、合法输入与 down migration 复发缺陷收口

**复核结论与复发根因**：本轮 review 的 7 条评论全部属实。500k 正文的串行 Gateway 最坏时长会越过 Reviewer 固定 15 分钟
processing 窗口；空章结论只写在 prompt；每片重新选择 recent；非生产 mock 固定引用 P1；UTF-16 code unit 切片会拆代理对；
Director 主/旁路都把纯空白当成功；0008/0009/0010 down 的子对象 `IF EXISTS` 都未保护缺失父表。其中合法空正文/完整切片再次命中
AGENT-01，down DDL 再次命中 DB-06；Gateway 已有代理对保护、Director 两条 flow 已有相同 post-call 边界，却因调用方复制局部条件而
没有复用完整不变量。根因不是七个独立 if 遗漏，而是任务级来源、语义输出与字符/DDL 边界分别只存在于 prompt 或单一实现点。

**根因修复**：Reviewer processing 窗口提升到覆盖 500k 公共上限与两次 120s attempt 的 60 分钟。首次 provider 前把当前章
revision/ref 与最近三章 ID/ref 写入 `agent.task_started(kind_version=2)`；所有 continuation 与 `failed_retryable` reclaim 只按该
durable snapshot 读取旧 ref 并逐项校验，`review.report_created(kind_version=2).task_id` 提供 report→task→source snapshot 的确定
关联。空章的 `must_revise/rewrite_chapter/[]` 改由 service 结合 slice metadata 强制验证。UTF-16 边界工具提升到 shared，Gateway 与
Context 共用；预算连一个完整 code point 都容不下时明确报 budget exceeded。Reviewer mock 从当前消息的 `body_status` 与真实可见
`[P<n>]` 生成输出。Director 主/旁路统一用 trim 后非空判定 protocol success。迁移侧不仅修评论点，还审计并守卫 0001/0005/
0008/0009/0010 所有 `DROP/CREATE TRIGGER ... ON parent`；0010 在父表缺失时不再遗留恢复函数，runner 对四份增量 down 真空跑。

**验证证据**：Reviewer Context/Reviewer mock/Director side/Gateway 定向 4 files / 46 tests 通过；完整真 PostgreSQL/Gitea/Valkey
20 files / 299 tests 通过，覆盖 recent 在 continuation 中重新发布、最终事务失败后的 same-key reclaim、空章错误结论和主线程
空白回复；migration runner safe-empty、0008 up/down/up 与 0009/0010 up/down/up 均在隔离 PostgreSQL 通过。TypeScript typecheck
通过，变更文件 ESLint 定向通过；完整 `pnpm verify` 的首次沙箱内运行按 ENV-12 在 `spawnSync git EPERM` fail closed，沙箱外首轮
lint 捕获 4 个实现风格问题、次轮 typecheck 捕获 2 处 unchecked index 表达，均修正根因后最终全绿：35 份文档引用、裸 NUL、
Prettier、TypeScript、ESLint 与 50 files / 594 tests 通过，另有既有 1 file / 1 test skipped；`git diff --check` 通过。

### 2026-08-27 | Writer usage 恢复测试随机排序假红收口

**根因**：`同 key 已耗尽 6 条 usage 预算` 的真 PostgreSQL fixture 在一个事务内追加六条 `llm_usage_events`，又按调用时的
插入顺序构造 `writer.output_prepared.usage_event_ids / final_call_id`。PostgreSQL `now()` 在事务内固定，因此六条流水可共享
同一 `occurred_at`；UUIDv7 只保证毫秒前缀有序，同毫秒随机尾部不单调。生产恢复契约按 `occurred_at, id` 回读稳定 journal，
两种顺序偶发不一致时严格证据校验正确地 fail closed，却被测试外层呈现为 `chapter.git_ref_conflict`，造成与依赖变更无关的 CI 假红。

**修复与边界**：fixture 追加完成后在同一事务内调用 `listTaskUsage()` 回读 Repository 定义的稳定顺序，检查恰有六条记录，
再以该 journal 生成 checkpoint 的全部 usage ID，并以最后一条记录的 call ID 作为 `final_call_id`。生产 Writer、Repository、
恢复校验、公开 API、数据模型与错误码均未改变；可复用护栏记录为 `known-issues.md` DB-08。

**验证证据**：目标真 PG 用例单次通过，随后连续 10 次通过；完整 `pnpm test:db` 为 20 files / 299 tests 全绿。
`pnpm verify` 首次在沙箱内按 ENV-12 于 `check:nul` 的 `spawnSync git EPERM` fail closed，获准环境完整重跑后通过 35 份文档引用、
裸 NUL、Prettier、TypeScript、ESLint 与 50 files / 594 tests，另有既有 1 file / 1 test skipped。

### 2026-08-27 | #178 Outline 演进契约与 #175 L2 草稿生命周期确认

**用户确认与范围**：用户确认 #178 采用“完整规范化树模型 + M1 受限命令面”，并确认 #175 的 L2 草稿读取、幂等丢弃与
统一清理方案。本轮只更新设计真相源和 Issue 契约，不写 production code、migration 或前端；实现分别由 #176/#172 与
#179/#166 承接。

**#178 决议**：项目大纲允许空树，不随模板 bootstrap；新增幂等 create 与 leaf-only soft-delete，字段/数字 order PATCH
继续只靠 row revision。M1 不允许 reparent/type-change、拖拽、批量 reorder、subtree delete/restore；这些限制只属于当前
命令面。底层从第一版保留稳定 UUID、开放 node type、parent/order/revision/soft-delete、复合 parent FK 与根层 NULL sibling
唯一；`order_index` 明确为可重编号排序键。未来 move/reorder/structure revision 以新增命令/字段演进，不重写现有树；
`outline.node_moved` 保留为后续独立事件，M1 同 parent 数字排序仍写 node_updated。

**#175 决议**：新增专用 `GET /chapters/{id}/draft` 返回完整 L2 且 no-store；显式
`POST /chapters/{id}/draft/discard` 以 draft revision + `chapter.draft.discard` Idempotency-Key 收敛未知结果。真实清理、
正常 publish 与无变化 publish 都把 content/session/server timestamp 三列归一为 NULL并推进 draft revision；discard 不动
主 revision/status/git ref，无草稿匹配请求是无事件 no-op，stale 始终 409。前端只有 success/replay 后才清 L1。
`chapter.draft_autosaved` 继续遵守 #19 已确认的后移边界，本轮只要求低频显式 `chapter.draft_discarded` 审计。

**同步与验证**：API、data model、EventStore、Repository/事务、publish、并发、前端模块/编辑器、i18n、architecture 与
implementation plan 已同步；`pnpm check:docs` 扫描 35 份 Markdown 全部引用完整，`git diff --check` 通过。

### 2026-08-27 | M1 项目阶段闭环收窄为 INSPIRATION → OUTLINE

**用户确认与范围**：M1 普通创建路径只实现用户显式确认的 `INSPIRATION → OUTLINE`。进入 OUTLINE 后允许继续使用
Outline、Rules、Chapters 模块完成大纲、细纲、章节生成、审核与用户决策最短链，但模块导航不拥有项目状态；M1 不新增
`OUTLINE → RULES → KNOWLEDGE_GRAPH → WRITING` 阶段命令、门槛、错误码或事件。

**契约收口**：工作台顶部始终展示服务端 `ProjectResource.status`，Rules / WRITING 导航只切 URL，其中 WRITING 是 Chapters
模块标签；前端不得按当前页面或章节状态推导项目已进入 RULES / WRITING。M1 Playwright 路径改为“显式进入 OUTLINE → 维护
Outline / Rule → 创建并生成章节 → Reviewer textual → APPROVED”，并验证后续项目状态仍为 OUTLINE，避免测试倒逼出未设计的
阶段接口。完整项目阶段链继续保留为 Phase 1 后续增量，不改写架构状态机的长期目标。

### 2026-08-27 | M1 Web/API 同源代理与部署边界确认

**用户确认与范围**：M1 浏览器统一请求当前 origin 的 `/api/*`；本地开发与 Playwright 由 Next.js server-side rewrite 代理到
API，正式部署预留 Caddy 同源分流。Hono API 继续关闭 CORS，前端不暴露或拼接绝对 API URL。M1.C 负责本地/CI 浏览器闭环与
代理契约，不新增 Web 生产容器、资源预算或 Caddy 根路径上线工作。

**传输与安全契约**：server-only `WEB_API_PROXY_TARGET` 不进入 `NEXT_PUBLIC_*` 或浏览器 bundle，非法配置 fail loud，不能回退
跨 origin 直连。代理透明保留 cookie/Set-Cookie、CSRF、trace、idempotency、JSON/SSE content negotiation；非 2xx JSON 仍由
typed client 转 `ApiError`，成功 Writer 流逐步透传。浏览器 abort 只收敛本地 reader/订阅，不能冒充取消后台 Writer；开发
Next 代理也不扩大受信 forwarded-header / client-IP 边界。

**验收落点**：M1.C.02 / #164 增加真实代理链测试，覆盖 dev login cookie、CSRF、JSON success/error、延迟 SSE 首个非终态
事件与 abort 后 durable refetch；部署实现仍由后续运维任务承接。

### 2026-08-27 | 作者草稿启动恢复采用三项版本围栏

**用户确认与裁决原则**：L1/L2/L3 恢复不按客户端或服务端时间戳猜“最新”，统一比较
`chapter_revision + base_git_ref + draft_revision`。时间字段只服务相对时间 UI、排障与 `committed_to_git` 7 天 GC；任一围栏
不一致、同 draft revision 正文不同、本地 revision 超前或 L1 schema 损坏都 fail loud，保留两侧内容并进入显式冲突流程。

**L1 schema 与恢复矩阵**：`LocalDraft` 新增 `schema_version=1 / chapter_revision / base_git_ref`，并明确 `draft_revision` 是本地
正文所基于的 L2 revision。围栏一致的 pending/sync_failed L1 可作为未同步正文恢复；synced L1 还必须与 L2 字节级相同；
`committed_to_git` 只作备份，不自动重新载入。用户明确选择本端覆盖后才把基线更新为当前服务端围栏；接受服务端才删本端，
稍后处理期间不自动保存。空字符串仍是草稿，损坏/未知 schema 原始值不得被同 key 覆盖。

**保存与清理边界**：onChange 到最近 L1 checkpoint 的窗口最多 5s；每个 checkpoint 先尝试 L1 再调度 L2。L1 quota/写入失败
显示本地保护失效但不阻断在线 L2，beforeunload 仅 best effort。publish 首次成功/replay 并 refetch 新围栏后把 L1 标为
committed、保留 7 天；只有 discard 首次成功/replay 才立即删除 L1，未知结果与失败均保留。

### 2026-08-27 | Outline / Rule 409 收窄为 reload-only

**用户确认与范围**：M1 Outline / Rule revision conflict 不提供“一键用本地覆盖”、自动 retry/rebase/merge、三方 diff 或
持久化冲突草稿。章节 L2 正文的数据安全与版本围栏要求更高，继续保留已确认的三选项冲突流程，不被本项改写。

**交互契约**：收到带 `current` 的 409 后冻结本次本地表单快照，展示本地值与服务端当前资源；旧 revision 保存入口禁用，
客户端不得把旧 payload 偷换成 current revision 自动重放。用户可以查看/复制本地修改；明确点击“加载服务端版本”后才以
current 替换表单并恢复编辑，随后手工重做、发起新的 PATCH。取消/稍后处理只保留当前内存快照，不恢复 stale 写入口。

**同步落点**：API `current` 语义、W+ 冲突分流、架构/Phase 1/前端手册与 M1.C.06 DoD 已统一；实现 issue #172 / #174
必须分别证明 stale 请求无第二次自动 PATCH、服务端内容零改动、本地快照未被 409 清空，以及明确 reload 后新 revision 才可保存。

### 2026-08-27 | M1 隐藏 Settings 并建立 Phase 1 后续 #180

**用户确认与 M1 边界**：M1 工作台移除 Settings 导航，不注册 `/projects/{project_id}/settings`；直接访问固定 404，不提供
空白页、“敬请期待”或临时字段表单。既有 Project PATCH API 不删除，项目创建字段与最短创作链不受影响。

**后续记录**：创建独立 Phase 1 Issue #180，原生 blocked-by #160，但不挂入 #72 / #157、不阻塞 M1 关闭。#180 在编码前
重新确认基础字段、model/style shape、成本/Stylist/路由降级的 milestone 所有权、无 project revision 下的未知结果与并发提示，
避免和 M3.C.01 重复或让延期能力只留在聊天记录。

**同步与验收**：M1 前端目录、路由表、模块职责、工作台导航、架构/Phase 1 摘要和 C.04 DoD 均改为 Settings hidden + direct
404；#160 / #157 同步引用 #180。M1 验收必须证明无导航、直达 404 和无占位内容，不能用保留后端 PATCH 冒充设置页已交付。

### 2026-08-27 | M1 Writer UI 补齐 REVISING / paused 新任务出口

**用户确认与动作矩阵**：BACKLOG 显示首次“生成章节”；REVISING 显示“按当前 Rule 重新生成”；`DRAFTING.paused` 显示
“重新生成”，两者都是完整新 task，不是作者编辑、局部改写或旧 chunk 续传。streaming 只显示进度与“停止接收”，其余审核、
用户决策、终态和 BLOCKED 不开放 generate。

**身份与收敛**：新生成点击冻结新的 `chapter.generate` key、trace 与 chapter/rule revisions。HTTP 断开、processing 或结果
未知时只沿原 key 做有界 refetch / same-key replay，未确认终态不得另造 key；客户端收到明确 failed/cancelled 后，下一次用户
点击才创建新 key/task。success replay 只消费 terminal 短流并 refetch `include_content=true`。

**正文边界与验收**：content/thinking 只属于当前 attempt 临时 preview；失败/cancelled 不写章节 cache、作者 L1/L2 或 git，
刷新继续展示旧 durable 版本。成功正文也必须从服务端重新读取，不能把内存拼接冒充 commit。前端/Writer/API/架构/Phase 1 与
C.07 DoD 已同步；#168 / #170 / #173 需以状态矩阵、unknown same-key、terminal new-key、partial 丢弃与 replay refetch 证明。

### 2026-08-27 | M1 Revert UI 冻结重审默认与 L2 保留

**用户确认与入口**：版本 list/read/diff 对所有可读章节开放，revert 按钮只在 USER_REVIEW / APPROVED 显示，避免 M1 UI 与
Writer streaming / Reviewer 执行并发。确认弹窗展示 target SHA、commit message 与当前 chapter revision；“恢复后重新提交审核”
默认开启，用户明确关闭才保持原状态。

**命令与失败边界**：一次点击冻结 `chapter.revert` key、target、revision、message 与 toggle；未知结果复用原 key，对账前禁用
第二次 revert，明确失败后的新操作才换 key。revert 始终创建前向 commit，不 reset/delete 历史；公开冲突仅
`chapter.revision_conflict`，不能伪造 git-ref conflict。`content_safety.revert_blocked` 与其它失败保持 current chapter/version/L2
零改动并引导选择其它版本。

**草稿与验收**：存在 L2 时弹窗明确说明 revert 不删除未发布草稿。成功后 invalidate/refetch chapter、versions、diff、draft；
L2 content/session/time/revision 原样保留，新 chapter revision/git ref 使旧 L1/L2 基线按已确认三项围栏进入冲突。前端、编辑器、
API、publish、架构/Phase 1 与 C.07 DoD 已同步；#167 / #162 / #173 负责入口矩阵、默认 toggle、same-key、前向 commit 与草稿保留证据。

### 2026-08-27 | 自动 Reviewer 与本章创作意图设计确认及 Issue 子树

**用户确认与问题来源**：Reviewer 在 Writer 初稿完成后必须自动执行，不要求人工点击；同理 author publish/revert 选择重审后
也不能停在 REVIEWING。作者临时加入悬念、伏笔或结构变化时，需要在当前编辑器及时更新审核基线，否则 Reviewer 会拿 stale
Rule/Outline 制造无效偏离建议。Reviewer 仍无权自动写 APPROVED/REVISING/BLOCKED，创作意图也不是质量豁免。

**自动审核决议**：任何真实 REVIEWING transition 同事务追加 `review.auto_requested`，event ID 派生唯一
`chapter.review` key。post-commit wake 只降延迟；startup + 30s periodic scan 恢复通知丢失/进程崩溃，多实例由 PG idempotency
claim。retryable 同 key，failed-final 原子写 `review.auto_failed` 并停止外呼；UI 只显示 queued/running/retrying/failed，
USER_REVIEW 后才显示报告与用户决策。M1 专用 Coordinator 不提前实现 #153。

**创作意图与冻结 basis**：Rule `hook_design.author_intents` 收纳六类稳定 UUID intent，最多 20 条，Rule PATCH revision +
reload-only。进入审核时事件冻结完整 bounded Rule snapshot；Writer 使用任务起点 snapshot，publish/revert true 携 expected Rule
revision。ReviewReport 新写冻结 reviewed Rule ID/revision/intent IDs；legacy NULL 不能证明 basis，后续 L3 false 强制 422 重审。
Reviewer 不因旧 Outline 未出现单独判错，但仍检查世界规则、人物、因果和伏笔执行。GraphBuilder 正式提升后移 #185。

**Issue 树**：#183 原生挂 #162；直接子项为 #182 自动审核设计、#184 创作意图设计、#181 shared/data frozen basis、#186
Coordinator、#188 intent side panel、#187 auto status UI。原生 DAG：#181 blocked-by #182/#184；#186 blocked-by
#182/#181/#179；#188 blocked-by #184/#181/#166/#174/#173；#187 blocked-by #182/#186/#169/#173。#185 独立、
blocked-by #181，不阻塞 M1。

**真相源与验证**：新增 `backend/services/auto-review-spec.md`，同步 architecture、API/DTO/error、data model/migration、EventStore
v3、Repository/UoW、Writer/Reviewer/Context、publish/revert、并发/安全/运维/quota、前端/编辑器、Phase 1 与 implementation plan。
本轮仅设计与 Issue，不写 production/migration/UI；文档检查与最终 DAG 回读作为关闭前证据。
原 Track C 14 PD / C.07 3 PD 已明确标为历史失效口径，待现有复合叶子继续拆分后逐叶重估，不用旧总数掩盖新增后端恢复链。

### 2026-08-27 | M1.C.02 工程所有权冻结与安全专题分流

**用户确认与分流**：本轮只冻结工程职责和 Issue 边界，不把 SaaS security 设计混入 M1.C。此前关于用户/服务 token、HTTP
redirect、XSS/session riding 与 Prompt Injection containment 的讨论已保存到独立 tracker #189；其中用户确认的风险排序与待专题
确认的候选不变量分开记录。#189 无 parent / blocked-by，不阻塞 #157/#158，后续须在自身专题逐项确认后再拆实现。

**工程所有权**：feature `api.ts` 显式声明 endpoint policy，typed client 只做 JSON/SSE transport、CSRF、ApiError 与上层 key/trace
传递；唯一透明 replay 是 CSRF 失败后的同 body/key/trace 一次重放。React Query 只对未收到 response 的 query 网络错误最多 retry
一次，mutation 全局不自动 retry。SSE parser 只做 bytes→typed chunks；Writer reducer 只做 sequence/usage/terminal/partial/durable
effects；feature hook 最后持有 operation identity、unknown 对账与 cache invalidation。通用 presentation 只提供 error/基础 status 的
保守 UI，Writer/AutoReview/Revert 与各 conflict 动作矩阵继续归消费 feature。

**Issue 树与依赖**：#158 从 3 个复合叶子拆为 5 个直接子项：#164 transport、#173 query/cache、#170 parser、新建 #190 reducer、
新建 #191 presentation。基础 DAG 固定为 `#164 → #173/#170/#191`、`#170 → #190 → #168`；页面分别 blocked-by #173/#191，
移除 #164 的冗余直连；#173 不再错误 blocked-by #181，AutoReview 专属映射仍归 #187。#72/#157 的树索引和终端节点数已同步为
26。GitHub 回读 62 个 open Issue，#158 原生 children 精确为 #164/#170/#173/#190/#191，#189 独立，受影响依赖集合与正文一致，
DAG 无环。本条后续决议覆盖同日上文把 Writer reducer/state matrix 一并归给 #170/#173 的旧验收落点：#170 现在只验 parser，
sequence/usage/terminal/partial effects 归 #190，操作身份与实际 refetch 归 #168。

**真相源与估算**：`frontend/m1-frontend-contract.md` 已写入 endpoint definition、两条 transport、四类 retry ownership 与
parser/reducer/effect 边界；architecture 只保留摘要指针，implementation plan 把 C.02 2 PD 标为历史失效并引用 #190/#191。
本轮不写 production/UI code；Rule list filter identity 仍留下一项独立工程决议，全部剩余边界确认后再逐叶重估。

**验证**：所有 17 份新建/更新 Issue 正文均以 body file 回读对比一致；GitHub 全部 62 个 open Issue 的原生关系回读无环；
`pnpm check:docs` 扫描 36 份 Markdown 全部引用完整，`git diff --check` 通过。

### 2026-08-27 | OperationType shared ABI 唯一归属冻结

**问题与用户确认**：shared `OperationTypeSchema` 比已确认服务契约少 `outline.create / outline.delete /
chapter.draft.discard`，却多出从未使用持久 Idempotency-Key 的 `project.update / project.delete / chapter.draft.save /
outline.update`；request-hash 测试仍把 `project.update` 当合法样例。#176/#179 原文都采用“先触碰者负责”，导致并行实现时谁先合入
谁修改全局 ABI、后合入者被迫猜版本。本轮确认不把 owner 偏挂任一业务纵切，而是在最近共同父 #157 下建立独立 leaf。

**物理与语义 owner**：新 #192 独占 transport-neutral `packages/shared/src/idempotency.ts`，由单一 `OPERATION_TYPES` 派生 schema /
type，并保持 `@narrative-maestro/shared` 根 import 不变。精确闭集为 13 个真实 PG 幂等 operation；DB 继续用 `text + shape CHECK`，
shared 才是应用 semantic allowlist，不为每个新增值改 PG enum。#164 只消费 Web key scope；#176 独占 Outline DTO 与
`outline.has_children` 等专属 error；#179 独占 DraftResource/Discard DTO且本轮不新增 error；#181 的 AuthorIntent/ReviewBasis 不变。

**Issue 树与依赖**：#192 原生 parent 为 #157，blocked-by #175/#178，blocks #164/#176/#179；#176/#179 已删除“先触碰者”文字，
#175/#178 补充 blocks，#164 明确不重建 union/不收任意 string。#157 现在有 7 个直接子节点（6 个路线图主任务 + #192），#72
同步把 M1.C 终端验收节点从 26 更新为 27。#192 的独立证据固定为 exact-set、新增/移除反例、root export、mapper fail-loud、
request-hash 合法样例与 production writer repo scan；不实现 migration/endpoint，也不猜清历史幂等行。

**真相源与范围**：Repository/事务手册是精确闭集与 owner 真相源；API/data model/frontend/architecture 只同步跨层消费摘要，
implementation plan 新增 #192 且继续等待全树重估。本轮仍只做设计和 Issue，不修改 production/shared 源码。

**验证**：#192 与 7 个关联 Issue 正文均通过 body-file/REST 回读一致；全量 63 个 open Issue 的 GraphQL 回读无分页、DAG 无环，
#157 直接 children 精确为 #158/#159/#160/#161/#162/#163/#192，终端叶子精确为 27。`pnpm check:docs` 扫描 36 份
Markdown 全部引用完整，`git diff --check` 通过。

### 2026-08-27 | Rule list query cache identity 冻结

**用户确认与根因**：API 已支持 `chapter_number / volume_id` 两个会改变返回集合的 Rule 业务 filter，但前端原设计只有
`qk.rules(projectId)`，会让全量、按章、按卷和章+卷四类请求共用同一 infinite cache。cursor/limit 又与业务 filter 混在未决状态，
可能把旧筛选的 pageParam 带入新筛选，或因不同 queryFn closure 共 key 而串读。

**规范化身份**：#173 唯一拥有 Rule key。`qk.rulesRoot(projectId)=[rules,list,projectId]` 只作 prefix invalidation；完整 fetch key
再追加 canonical `{chapter_number:number|null, volume_id:UUID|null}`。省略/undefined 归一 null；key null 只表示不筛选，HTTP 省略，
且缺 volume 是所有卷而非默认卷。filter 先经 shared schema，queryFn 只能从 key + pageParam 重建请求，不闭包捕获另一份 filters。

**分页与失效**：M1 固定 20 条/页且无 page-size 控件，limit 不进 key；未来开放可变 limit 时必须同时加入。cursor 不进 key，
`initialPageParam=null`，后续原样使用 next_cursor；filter change 产生新 key 并回第一页，不搬旧 cursor、不用 keepPreviousData 冒充。
Rule create/PATCH/author-intent PATCH 统一 prefix-invalidate 同项目全部 filter 变体，不影响其它项目。

**Issue 落点**：不新增叶子，终端数保持 27。#173 持有 canonical key/pageParam/invalidation；#174 Rules 页、#168 Writer Rule 选择、
#188 AuthorIntent 侧栏只消费，均禁止 project-only/self-built key。四份正文已通过 body-file + REST 回读一致；原生依赖图不改变。

**验证**：全量 63 个 open Issue 回读无分页、DAG 无环、M1.C 叶子仍为 27；#168/#173/#174/#188 parent 与 blocked-by 未漂移。
`pnpm check:docs` 扫描 36 份 Markdown 全部引用完整，`git diff --check` 通过。

### 2026-08-28 | #176 Outline 后端按业务不变量拆为七叶子

**用户确认与拆分原则**：原 #176 同时承诺 migration/RLS/树约束、shared DTO/error、完整 tree GET、create/PATCH/delete 三类命令和
child-create vs parent-delete 竞态，无法以一套独立证据关闭。本轮确认把 #176 转为父 tracker，不按 Repository/Service/Route
机械分层；每个业务命令仍保留完整纵切，共享 ABI、数据库存储模型和跨命令并发因使用不同判定中心/证据环境而独立成叶。

**新原生子树**：#193 数据库邻接树约束、#194 Outline shared wire ABI/error、#195 确定性 active tree GET、#196 幂等 root/child
create、#197 revision-guarded PATCH、#198 幂等 active leaf delete、#199 child-create 与 parent-delete 串行化均直接挂 #176。
#176 继续原生挂 #159，但自身不再保留设计/ABI 宽 blocked-by；全部七叶闭环后才允许关闭父 tracker。

**叶级 DAG 与消费者**：#178 → #193/#194；#193/#194 → #195/#197；#193/#194/#192 → #196/#198；#196/#198 → #199。
#172 保留 #160/#173/#191，把原 #176 宽依赖替换为直接 #194–#198；#199 不阻塞 UI，却以真实 PostgreSQL 两种锁顺序证明不会出现
deleted parent + active child。#192 的 Outline 消费边从 #176 收窄到 #196/#198，Outline DTO/error owner 明确为 #194。

**范围与估算**：本轮不改变 #178 已确认的 Outline API、状态、数据模型或错误码，只冻结工程边界和独立验收落点；不写 production、
migration 或 UI。M1.C 终端叶从 27 增至 33；原 C.06 2 PD 与 Track C 14 PD 明确成为历史基线，待其余复合叶全部拆完后统一逐叶重估。

**同步与验证**：#176/#172/#178/#192/#159/#157/#72 与 #193–#199 正文、原生 parent/sub-issue 和 blocked-by 均按新图同步；
`implementation-plan.md`、architecture 与 Repository/事务手册更新工程 owner 指针。最终以全量 GitHub DAG 回读、body 对比、
`pnpm check:docs` 和 `git diff --check` 为本轮关闭证据。

### 2026-08-28 | #179 L2 草稿后端按生命周期不变量拆为六叶子

**用户确认与拆分原则**：原 #179 同时承诺既有 publish 两分支修正、历史数据迁移/三列 CHECK、Draft shared ABI、完整 GET、幂等
discard 与 save-cleanup 竞态，既使用纯 schema、真实 PG migration、Gitea publish 和跨命令 barrier 等不同证据环境，也可分别失败。
本轮确认把 #179 转为父 tracker；不重开 #19 已关闭的 PATCH save，不按 Repository/Service/Route 机械拆层。

**新原生子树**：#200 normal/no-change publish 规范清理、#201 L2 规范空状态 DB 约束、#202 Draft read/discard wire ABI、#203
完整 L2 GET + no-store、#204 revision-fenced 幂等 discard、#205 save 与 cleanup 并发围栏均直接挂 #179。normal/no-change publish
保留在同一叶，因为二者是同一公开 publish 成功后置条件的两个分支；draft-write 行锁 helper 留 #204 纵切，不制造无独立证据的空叶。

**部署顺序与 DAG**：必须先 #200 再 #201：当前 publish 已清 content 却残留 session/time，若先启用 CHECK 会让已交付路径在中间版本
直接失败。原生 DAG 固定为 #175 → #200/#202；#200 → #201；#201/#202 → #203；#201/#202/#192 → #204；#200/#204 →
#205。#205 以真实 PG 六种强制时序证明 save 先提交时 cleanup 不误删、cleanup 先提交时旧 save 不诈尸。

**消费者与所有权**：#166 保留其它既有依赖，把 #179 宽边替换为 #200/#202/#203/#204；#186 只依赖 #200 后再接 publish
auto-review 事务；#192 的 Draft 消费边收窄到 #204。DraftResource/Discard DTO owner 为 #202，OperationType owner 仍仅 #192。
#205 不阻塞 UI/Coordinator，但未闭环时 #179/#162 不得关闭。

**范围与估算**：本轮不改变 #175 已确认的 API、状态门禁、数据模型语义或错误码，只冻结工程边界、部署顺序和独立证据落点；
不写 production、migration 或 UI。M1.C 终端叶从 33 增至 38；原 C.07 3 PD 与 Track C 14 PD 继续仅作历史基线，待其余复合叶拆完
后统一逐叶重估。

**同步与验证**：#179/#166/#186/#175/#192/#162/#157/#72 与 #200–#205 正文、原生 parent/sub-issue、blocked-by 均按新图同步；
`implementation-plan.md`、architecture、Repository/事务手册与 publish spec 更新工程 owner/顺序指针。最终以全量 GitHub DAG 回读、
body-file 精确比对、`pnpm check:docs` 和 `git diff --check` 为本轮关闭证据。

### 2026-08-28 | #166 作者编辑拆为八叶并提升共享 L3 re-review Policy

**用户确认与隐藏缺口**：原 #166 同时承诺 TipTap codec、LocalDraft 持久化/GC、启动恢复纯算法、L1/L2 timer controller、冲突三选项、
discard/publish settlement、入口/退出页面集成，且把 Rule/report basis 判定与 #167 revert、#188 intent 重复持有。拆分时确认两个此前
未闭合行为：超出 M1 Markdown 子集的输入必须原文 source-only fail-closed；publish 前必须强制完成最新 L1 checkpoint + L2 flush，
L2 conflict/failure/unknown 不得提交旧正文。

**新原生子树与 owner**：#166 转父 tracker，下挂 #207 editor codec、#208 LocalDraft store/7-day GC、#209 三围栏 resolver、#210
single-in-flight/coalescing sync controller、#211 conflict freeze/三选项、#212 discard settlement、#213 forced-flush publish/committed
retention、#214 entry/exit/page shell。新 #206 直接挂 #162，唯一拥有 publish/revert/intent 共用的 basis/default/conditional request
policy；blocked-by #181，blocks #213/#167/#188。

**DAG 与消费者**：#208/#202 → #209；#208/#209/#203/#173/#191/#19 → #210；#209/#210 → #211；#208/#204/#173/#191 →
#212；#208/#210/#206/#200/#186/#16 → #213；#207/#209–#213/#169/#167 → #214；#206/#214 → #188。#166 原 12 条宽
blocked-by 全部删除并分配到具体叶；#167 的 #181 由 #206 传递满足；#188 不再依赖 #166 父 tracker。

**范围与估算**：AuthorIntent 表单仍归 #188，version/revert 归 #167，backend L2/publish/auto-review 不回收进前端；PWA/IndexedDB、
CRDT、自动 merge 和复杂 HTML/table 富文本后移。本轮只更新真相源与 Issue，不写 production/UI。M1.C 终端叶从 38 增至 46；原
C.07 3 PD 与 Track C 14 PD 继续仅作历史基线，待全部复合叶拆完后统一逐叶重估。

**同步与验证**：#166/#167/#188/#162/#157/#72、#200/#202–#204/#169/#173/#191 与 #206–#214 的正文、原生 parent/sub-issue、
blocked-by 同步；editor/frontend/architecture/implementation plan 写入 source-only、forced flush、single-in-flight 与 policy owner。
最终以 body-file 精确比对、全量 GitHub DAG/叶计数、`pnpm check:docs` 与 `git diff --check` 为关闭证据。

### 2026-08-28 | #167 Versions 收敛为 immutable explorer 与 forward revert 两叶

**用户确认与拆分判断**：共享 re-review policy 已由 #206 独立后，#167 仍同时承诺只读 immutable 版本证据与会产生新 commit 的
破坏性 revert。list/read/diff 共享“chapter + SHA/pair 身份不可串、truncated 不冒充完整”的同一判定中心，因此保留为一个纵切，
不按三个 endpoint 机械造 Issue；revert 的 visibility、operation identity、unknown settlement、L2 保留和 auto request 可独立失败，
单独成叶。

**新子树与 DAG**：#167 转父 tracker，#215 负责 cursor list、immutable content、base/head diff、truncated UI；#216 负责前向
revert 与 unknown settlement。原生依赖固定为 #169/#173/#191/#16 → #215，#215/#206/#186 → #216；#214 的“对比当前版本”从
#167 宽依赖收窄到 #215，不等待 revert。#206 的 revert consumer 也从父 tracker 收窄到 #216。

**范围与估算**：#215 不执行任何写操作，#216 不重写 list/read/diff；backend API、#206 policy、作者 editor 与 L2 契约均不改变。
本轮只更新 Issue/工程导航，不写 production/UI。M1.C 终端叶从 46 增至 47；旧 C.07/Track C 估算继续仅作历史基线。

**同步与验证**：#167/#214/#206/#169/#173/#191/#162/#157/#72 与 #215/#216 正文、原生 parent/sub-issue、blocked-by 同步；
implementation plan 更新 tracker/DAG。最终以 body-file 精确比对、全量 GitHub DAG/叶计数、`pnpm check:docs` 与
`git diff --check` 为关闭证据。

### 2026-08-28 | #177 Director Chat 拆为 History/Reconcile/Turn/Shell 四叶

**用户确认与拆分判断**：原 #177 同时承诺 DESC cursor 分页→ASC 展示、optimistic exactly-once 算法、HTTP abort/processing/unknown
生命周期和实际页面，分别需要 query/page fixture、纯 reducer permutation、fake timer/abort 与 actual render 证据。本轮确认 #177
转父 tracker，不按 React 文件拆；#217 History、#218 Reconcile、#219 Turn、#220 Chat 分别持有单一判定中心。

**新增边界**：reply target 可位于尚未加载的旧页，当前页 unresolved 合法；只有全历史耗尽仍 orphan 或 role/task 不一致才
fail loud。unknown 对账固定 immediate + 1/2/4/8/15 秒、最多 30 秒，每轮 GET-first，POST 只 same-key/body；超时稳定
`outcome_unknown` 并停 timer，“继续对账”仍复用原 identity。

**DAG 与消费者**：原生依赖为 #129/#173 → #217 → #218 → #219；#219/#160/#191 → #220 → #171。#177 删除原四条宽依赖；
#171 删除 #177/#129 宽边，只消费 #220 的 successful-pair/main-turn-pending selector。#160/#173/#191 的 blocks 导航同步到具体叶。

**范围与估算**：公开 Director SSE、旁路线程、InspirationBrief、阶段 mutation 与持久客户端 operation ledger均不进入 #177；#171
继续独占用户授权。M1.C 终端叶从 47 增至 50；原 C.05 2 PD 与 Track C 14 PD 仅作历史基线。本轮不写 production/UI。

**同步与验证**：#177/#171/#160/#173/#191/#163/#157/#72 与 #217–#220 正文、原生 parent/sub-issue、blocked-by 同步；frontend
contract/implementation plan 写入跨页与 bounded schedule。最终以 body-file 精确比对、全量 DAG/叶计数、`pnpm check:docs` 与
`git diff --check` 为关闭证据。

### 2026-08-28 | #172 Outline UI 拆为 Tree/Create/Patch/Delete/Conflict/Workbench 六叶

**用户确认与拆分判断**：原 #172 同时承诺权威递归树读取、幂等 create、无 key revision PATCH、幂等 leaf delete、reload-only
冲突状态机和实际 route/page，六项分别需要 query/tree fixture、operation identity、unknown refetch、has-children、纯状态转换与
actual render 证据，且可独立失败。本轮确认 #172 转父 tracker，不按 hook/component 文件机械拆；#221–#226 各持一个判定中心。

**新增缓存与 unknown 边界**：Outline 三种 mutation 均不 optimistic 改 tree，只在 success 或对账确认目标达成后
invalidate/refetch 当前项目 `qk.outlineTree(projectId)`。create unknown 只 same-key/body；PATCH unknown 按“revision 前进且目标字段
匹配 / revision 前进但分叉 / revision 未推进”收敛，绝不自动重发；delete unknown 先以 active tree 是否仍含目标对账，仍存在时只
same-key/body。409 同时冻结 local attempt 与该响应 current；load current 零写请求，delete 后续重做使用 current revision 与新 key。
M1 仅数字 `order_index`，上移/下移与拖拽后移；metadata 仅 JSON object 文本输入。

**DAG 与消费者**：#194/#195/#173 → #221；#194/#196/#173 → #222；#194/#197/#173 → #223；
#194/#198/#173 → #224；#194/#191 → #225；#221–#225/#160 → #226。#172 删除原 #194–#198/#160/#173/#191 宽
blocked-by；#199 不阻塞 UI，但继续作为 #176/#159 关闭门禁。#174 保留自己的 Rule reload-only owner，不与 #225 合并。

**范围与估算**：create/PATCH/delete 的 endpoint wrapper、表单/controller 与独立证据留在各自纵切；selection、五态页面与响应式集成
归 #226。parent/type 修改、move/reorder/subtree/restore、自动 merge、冲突持久化、离线树和复杂 metadata editor 不进入本轮。
本轮只更新真相源与 Issue，不写 production/UI。M1.C 终端叶从 50 增至 55；原 C.06 2 PD 与 Track C 14 PD 继续仅作历史基线。

**同步与验证**：#172/#159/#176/#160/#173/#191/#194–#198/#157/#72 与 #221–#226 正文、原生 parent/sub-issue、
blocked-by 同步；frontend contract/implementation plan 写入权威 tree、零 optimistic write、unknown 与 reload-only 边界。最终以
body-file 精确比对、全量 DAG/叶计数、`pnpm check:docs` 与 `git diff --check` 为关闭证据。

### 2026-08-28 | #174 Rules UI 拆为 List/Create/Patch/Conflict/Workbench 五叶

**用户确认与拆分判断**：原 #174 同时承诺 canonical filter/cursor list、幂等 create、无 key revision PATCH、reload-only conflict 与
实际 Rules page，分别需要 query/pageParam、operation identity、unknown refetch、纯状态转换和 actual render 证据，且可独立失败。
本轮确认 #174 转父 tracker；#227–#231 各持一个判定中心，不按 hook/component 文件拆，也不为 JSON helper 单独造叶。

**新增缓存与字段边界**：Rule create/PATCH 均零 optimistic page write，只在 success 或对账确认目标达成后 prefix-invalidate 当前
project 的全部 `qk.rulesRoot` filter 变体。create null volume 是服务端默认卷，list null filter 是不过滤；unknown 只
same-key/body。`rule.chapter_conflict` 无 current，不进入 revision dialog。PATCH unknown 按“revision 前进且目标匹配 / revision
前进但分叉 / revision 未推进”收敛，绝不自动重发。writing_constraints/hook_design 是完整 object 替换，必须保留未编辑 key。

**AuthorIntent 所有权**：#181 唯一拥有 HookDesign/AuthorIntent ABI 与严格校验；Rules 页仅通用 JSON object 编辑，不实现六类 kind、
Outline picker、payoff 条件或 review-basis 提示。结构化意图交互继续只归 #188；其 query/PATCH/conflict 消费边从 #174/#173 收窄到
#227/#229/#230，仍直接保留 #181/#184/#206/#214。

**DAG 与消费者**：#18/#173/#181 → #227/#228/#229；#181/#191 → #230；#227–#230/#160 → #231；#227 → #168；
#227/#229/#230 → #188。#174 删除原 #18/#160/#173/#191 宽 blocked-by；#168/#188 删除 #174 父依赖，#188 另删除重复 #173。

**范围与估算**：list hook 可独立供 Writer/intent sidebar 消费，Create/Patch 各自持有不同 identity/error/unknown 语义，Conflict
作为 #188 共用的唯一 Rule reload-only controller，Workbench 只做 route/page 集成。Writer generate、结构化 intent UI、复杂 JSON
visual editor、自动 merge、离线 Rule 与 Settings 不进入本轮。本轮不写 production/UI。M1.C 终端叶从 55 增至 59；旧 C.06 2 PD
与 Track C 14 PD 继续仅作历史基线。

**同步与验证**：#174/#159/#160/#168/#173/#181/#188/#191/#157/#72 与 #227–#231 正文、原生 parent/sub-issue、
blocked-by 同步；frontend contract/implementation plan 写入 filter/null、zero optimistic、full-object、unknown 与 intent owner
边界。最终以分页全量 DAG、body-file 精确比对、叶计数、`pnpm check:docs` 与 `git diff --check` 为关闭证据。

### 2026-08-28 | #161 Auth/Projects 拆为 Session/List/Create/Hub 四叶

**用户确认与拆分判断**：原 #161 同时承诺 session/auth 路由、Project cursor list、幂等 create 与实际 Projects 页面，分别需要
真实 cookie/CSRF/session epoch、query/pageParam、operation identity/Gitea unknown 与 actual render 证据，且可独立失败。本轮确认
#161 转父 tracker；login/logout 保留在 #232 同一叶，因为二者共同维护“当前页面数据只属于一个已验证 session epoch”的判定中心，
不按 endpoint 机械分裂。

**Session 与 create unknown**：login 2xx/unknown 均先 auth/me 对账，不能自动重复 credential POST；logout unknown 保持
logout_pending并只幂等继续，不能重新展示 cached app。login replacement/logout/expiry 在下一页面前清全部 Query/Zustand/L2
内存状态；L1 仍按编辑器围栏保留。next 只允许单 slash 开头的站内 path。Project create 冻结 key/trace/四字段 body；
unknown/processing/retryable Gitea 只 same-key/body，title/template known failure 编辑后生成新 key，结果确认前零 optimistic row。

**范围漂移修正**：`ProjectCreateRequest` 不接受 model_preferences/style_config，M1 也不显示 monthly cost；原 frontend contract
高级 create 字段被移除。路线图/#161 一直只要求 list+create，§10.2 孤立的 Project delete UI 条目被收敛：M1 不暴露
PATCH/delete/restore，既有 soft-delete API 保留；#180 新增 Settings Danger Zone、delete unknown/提示与“无 restore 命令”设计门禁。

**DAG 与消费者**：#173/#191 → #232；#18/#173 → #233/#234；#232–#234/#191 → #235 → #160。#161 删除原
#18/#173/#191 宽 blocked-by，#160 删除 #161 父依赖并只消费 #235。

**范围与估算**：#232 负责 root/login/AuthGate/logout 与 epoch isolation，#233 只负责固定 20 条 cursor list，#234 负责四字段
create identity/settlement，#235 只做 Projects page 与精确 workspace navigation。生产 OAuth、status filter、虚拟列表、Settings、
delete/restore、advanced create 与安全专题实现不进入本轮。本轮不写 production/UI。M1.C 终端叶从 59 增至 62；旧 C.03 2 PD 与
Track C 14 PD 继续仅作历史基线。

**同步与验证**：#161/#160/#173/#191/#180/#157/#72 与 #232–#235 正文、原生 parent/sub-issue、blocked-by 同步；
frontend contract/implementation plan 写入 epoch/unknown/cache/redirect/Create DTO/后续 delete 边界。最终以分页全量 DAG、
body-file 精确比对、叶计数、`pnpm check:docs` 与 `git diff --check` 为关闭证据。

### 2026-08-28 | #169 Chapter 基座拆为 List/Create/Index/Detail 四叶

**用户确认与拆分判断**：原 #169 同时承诺 project-scoped cursor list、幂等 metadata create、列表/创建页面和供
Writer/AutoReview/Versions/Editor 共用的详情状态，分别需要 query/pageParam、operation identity/Rule assertion、actual render 与
cache/status/slot ownership 证据，且可独立失败。本轮确认 #169 转父 tracker；Index 与 Detail 不强制串行，详情路由可独立挂载下游。

**缓存身份修正**：`GET chapter?include_content=false/true` 返回字段、Gitea访问和错误集合不同，不能继续共用旧
`qk.chapter(chapterId)`。#173 新增 prefix-only `chapterRoot(chapterId)` 与显式
`chapter(chapterId,includeContent)`；base Detail固定false/零Gitea，Writer/Editor正文固定true，metadata refetch不得清正文，
详情变化按契约 prefix-invalidate两种模式。

**Create 与详情边界**：M1无独立volume selector。未选Rule发送null/default volume；选Rule只消费#227精确chapter selector并同时
发送真实volume_id+rule_id。Rule只是create assertion，不是ChapterResource长期绑定；无Rule/空细纲允许创建BACKLOG但Writer禁用。
create unknown/processing只same-key/body，number conflict无current，rule/volume stale不自动替换重放，确认前零optimistic row。
URL project必须等于response project_id；跨项目或unknown status/substate关闭所有feature slots。

**DAG 与消费者**：#18/#173 → #236；#18/#173/#227 → #237；#236/#237/#160/#191 → #238；
#18/#19/#160/#173/#191 → #239；#239 → #168/#187/#214/#215。#169删除原#18/#19/#160/#173/#191宽blocked-by，
四个消费者删除#169父依赖。#227新增#237消费者；#238无外部消费者，只完成Index闭环。

**范围与估算**：#236只负责固定50条cursor list，#237只负责metadata create identity，#238只做列表/创建route，#239只做
authoritative detail与slots。Writer/Reviewer/Versions/Editor业务动作、filters、独立volume picker、delete/reorder、正文编辑均不
进入本轮。本轮不写production/UI。M1.C终端叶从62增至65；旧C.07 3 PD与Track C 14 PD继续仅作历史基线。

**同步与验证**：#169/#160/#162/#168/#173/#187/#191/#214/#215/#227/#157/#72 与#236–#239正文、原生
parent/sub-issue、blocked-by同步；frontend contract/implementation plan写入list/create/detail/cache mode/slot边界。最终以分页全量
DAG、body-file精确比对、叶计数、`pnpm check:docs` 与 `git diff --check` 为关闭证据。

### 2026-08-28 | #168 Writer UI拆为Action/Attempt/Reconcile/Settlement/Panel五叶

**用户确认与拆分判断**：原#168同时承诺状态/Rule eligibility与请求冻结、SSE controller资源生命周期、unknown same-key对账、
partial/durable cache收敛和实际面板，分别需要纯matrix/builder、fake stream、fake timer、query/revision race与actual render证据，
且可独立失败。本轮确认#168转父tracker；#170 parser与#190 reducer保持既有owner，不在feature叶重复实现。

**Attempt与对账边界**：同operation最多一个reader，首chunk冻结task identity，后续task/chapter/trace错流fail loud。local stop只
abort reader，不取消后台或写paused；unmount/new operation清资源并fence迟到effect，成功stream零reconnect。unknown窗口固定
immediate、1/2/4/8/15秒，随后每15秒、最多5分钟；每轮metadata GET-first，DRAFTING.streaming不POST，其它状态才same-key/body
reclaim。耗尽稳定outcome_unknown，continue仍原identity。hard refresh不持久key/preview，只读durable状态，不声称续流。

**Durable与Review竞态**：partial/failed/cancelled/safety blocked永不写Chapter cache/L1/L2。success/replay校验done identity，
prefix-invalidate chapterRoot false/true、list与versions，再GET true正文。refetch时AutoReviewer可能已到USER_REVIEW，或其它tab已
推进更高revision；同revision要求git匹配，低revision继续读，高revision只展示current，不能强制仍为REVIEWING或让旧Writer回写。
普通Panel不渲染raw thinking.text，只显示progress，避免暴露内部推理/prompt内容。

**DAG与消费者**：#239/#227/#101 → #240；#240/#164/#190 → #241；#241/#239/#173 → #242；
#241/#242/#239/#173/#186 → #243；#240–#243/#191 → #244 → #165。#168删除原七条宽blocked-by，#165删除#168父依赖。
#239消费者下沉到#240/#242/#243，#227到#240，#190到#241，#173到#242/#243，#186到#243，#191到#244。

**范围与估算**：浏览器持久operation ledger、真正pause/resume、chunk replay、thinking调试UI、AutoReview/Reviewer、版本/编辑器和
backend Writer不进入本轮。本轮不写production/UI。M1.C终端叶从65增至69；旧C.07 3 PD与Track C 14 PD继续仅作历史基线。

**同步与验证**：#168/#165/#162/#164/#173/#186/#190/#191/#227/#239/#157/#72与#240–#244正文、原生
parent/sub-issue、blocked-by同步；frontend contract/implementation plan写入identity/reader/reconcile/durable/review-race/thinking
边界。最终以分页全量DAG、body-file精确比对、叶计数、`pnpm check:docs`与`git diff --check`为关闭证据。

### 2026-08-28 | #165 Reviewer UI拆为Report/Decision/Panel三叶

**用户确认与拆分判断**：原#165同时承诺只读textual报告/basis披露、用户终态授权与same-key网络收敛、以及与AutoReview/Writer
状态互斥的实际面板，三者分别需要纯projection、typed mutation/controller/cache race与actual render证据，且可独立失败。本轮确认
#165转父tracker，下挂#245 Report、#246 Decision、#247 Panel。Decision的action与settlement保留同一叶：二者共享同一冻结
operation identity、controller与网络计数证据，拆开只会制造不能独立交付的半个mutation。

**报告与授权边界**：#245固定只读展示style/character_behavior/consistency_textual、conclusion/severity与reviewed
chapter/git/Rule/intent basis；legacy all-absent只提示不可验证，绝不读取current Rule伪造历史事实。只有current USER_REVIEW、
same-chapter latest report且reviewed git匹配才开放三决定；Reviewer建议不预选、不代点。M1省略可选reason，一次点击冻结
chapter.review.decision.create key、trace、current revision、精确report id与decision。

**Unknown与权威收敛**：double-click/in-flight零第二operation；普通network unknown/processing不自动POST，“继续确认”只
same-key/trace/body，普通GET或相同status不能猜原操作成功，hard refresh不建持久ledger。success/replay冻结response不直接写
current cache，只prefix-invalidate chapterRoot false/true与list并refetch；更高revision current不得被旧snapshot覆盖。
revision/transition/report missing/stale结束旧operation，新报告必须由用户重读并以新key授权，禁止自动换报告重放旧决定。

**AutoReview所有权修正**：#187收窄为REVIEWING queued/running/retrying/failed、有界refetch/timer cleanup与USER_REVIEW
handoff；它不再解析报告、生成decision key或调用decision endpoint。#183与auto-review spec同步这一交接，#187/#244只阻塞最终
#247，不再宽阻塞#165父tracker。

**DAG与范围**：#181/#239 → #245；#164/#173/#239/#135 → #246；#245/#246/#187/#244/#191 → #247。
#165无宽blocked-by；#244旧blocks #165改为#247。structural/evidence explorer、reason输入、自动决策、Reviewer stream与持久
operation ledger不进入本轮。本轮不写production/UI。M1.C终端叶从69增至71；旧C.07 3 PD与Track C 14 PD继续仅作历史基线。

**同步与验证**：#72/#135/#157/#162/#164/#165/#168/#173/#181/#183/#187/#191/#239/#244与#245–#247正文、原生
parent/sub-issue、blocked-by同步；frontend/auto-review/implementation-plan真相源写入report/authorization/unknown/handoff边界。
最终以分页全量DAG、body-file精确比对、叶计数、`pnpm check:docs`与`git diff --check`为关闭证据。

### 2026-08-28 | #187 AutoReview UI拆为State/Polling/Panel三叶

**用户确认与拆分判断**：原#187同时承诺strict AutoReview DTO/status映射、GET轮询与request生命周期、以及failed/handoff实际面板，
分别需要table-driven projection、fake clock/in-flight/visibility与actual render证据，且可独立失败。本轮确认#187转父tracker，下挂
#248 State、#249 Polling、#250 Panel；父节点删除#182/#186/#239/#173/#191宽blocked-by，#247消费者从#187下沉到最终#250。

**Strict State边界**：#248唯一把ChapterResource映射为hidden/queued/running/retrying/failed/invalid。REVIEWING必须带
auto_review，其它状态必须省略；queued无task/error，running/retrying带task，failed带task/error/params。unknown enum、缺/多余字段
和跨状态残留全部fail closed。DTO无trace_id，failed模型不得生成或猜测trace；状态模型零fetch/timer/key/report/decision。

**GET-only观察协议**：#249 epoch固定`chapter_id + request_id`，schedule为immediate、1/2/4/8/15秒，随后每15秒、绝对deadline
5分钟且单GET in-flight。request变化建立新epoch并fence旧response；hidden/unmount清timer，deadline前visible先GET再续剩余窗口，
deadline后只一次GET并进入refresh_paused，手工刷新也只单GET。USER_REVIEW+latest_review失效chapterRoot false/true与list后交付#247；
若其它tab已推进更高revision后续状态则直接接受current，不强制观察中间态。全程零/review POST、review key与持久browser ledger。

**Panel与所有权**：#250只渲染#248/#249 child model，failed仅展示#191安全error及request/task短ID，不伪造百分比、trace、取消或
“修改/重新生成/重新审核”假入口；USER_REVIEW卸载AutoReview Panel并交#247。#165继续独占#245报告投影、#246决策授权/settlement和
#247最终Reviewer Panel，#187子树零报告字段/decision action matrix/mutation，修复两者重复范围。

**failed-final设计缺口**：当前failed-final稳定写review.auto_failed且章节留REVIEWING，而现有状态机、Writer和Editor都没有合法
自助恢复入口。本轮不把前端假按钮当修复；新建独立非阻塞#251，后续比较“基于原frozen basis的新durable retry request”和
“显式退出REVIEWING”两案，并收口event/idempotency/revision/cost/quota/security。#251不挂M1.C树、不阻塞#183/#187/#250/#247。

**DAG与范围**：#181→#248；#248/#173/#239/#186→#249；#248/#249/#191→#250→#247。M1.C终端叶从71增至73，
#251不计入；通用Jobs、Reviewer stream/cancel、failed恢复实现、报告/decision与持久browser task不进入本轮。本轮不写production/UI。

**同步与验证**：#72/#157/#162/#165/#173/#181/#183/#186/#187/#191/#239/#247与#248–#251正文、原生
parent/sub-issue、blocked-by同步；architecture/frontend/auto-review/phase1/implementation-plan写入strict state、5分钟GET epoch、
handoff和failed无假恢复边界。最终以分页全量DAG、body-file精确比对、叶计数、`pnpm check:docs`与`git diff --check`为关闭证据。

### 2026-08-28 | #186 后端自动审核拆为 Trigger/Dispatch/Settlement/Coordinator 四叶

**拆分判断与边界控制**：用户确认 #186 同时横跨三源最终事务、system workset/受控入口、Reviewer 因果结算以及进程级调度关闭，
四者分别有独立事务/鉴权/状态机/运行时证据，原复合叶无法以一套证据关闭。本轮只拆四项：#252 Trigger、#253 Dispatch、
#254 Reviewer settlement/projection、#255 Coordinator runtime；#186 转父 tracker，净增三个终端叶，不扩散到其它复合候选。

**所有权冻结**：#252 独占 Writer/publish/revert 的 version fact + REVIEWING + cause-linked request 同事务和 post-commit wake sink；
#253 独占 unsettled scan、最小 envelope、request resolver、deterministic key/hash/operation identity 与受控 `/review`；#254 独占
FrozenReviewBasis 执行、retryable same-key、success/failed-final first-wins settlement 及同一 lifecycle 的 ChapterResource 投影；#255
独占 wake/startup/30s periodic scan、进程内并发 1、container stop-admit/drain/close、日志与既有 health/readiness 诊断。
三 source 不各拆 issue，projection 不另建第五项，运维证据不脱离 lifecycle。

**DAG与消费者**：固定 `#181/#200 → #252`、`#181 → #253 → #254`、`#252/#254 → #255`；#182 只经 #181
传递。原 `#186 → #213/#216/#243/#249` 宽边下沉为 `#252/#254 → #213/#216/#243` 与 `#254 → #249`；#255 只阻塞
#186/#183/#162 tracker 闭环，不给前端叶增加宽依赖。除实现证据出现可独立 blocker、关闭或回滚边界外，本子树不再预防性拆分。

**范围与验证**：本轮只同步真相源、Issue 正文、原生 parent/sub-issue 与 blocked-by，不写 production/migration/UI。关闭前以四项
body-file 精确回读、GitHub open graph 显式分页、父子/依赖/无环/终端叶计数、`pnpm check:docs` 与 `git diff --check`作为证据。

**最终验收**：#72/#157/#162/#181/#183/#186/#200/#213/#216/#243/#249/#252–#255 共 15 份远端正文与本地
body-file 精确一致；open issue graph 显式分页为 100 + 26，共 126 项，无重复、parent/sub-issue 错位、父链或 blocked-by 环。
#157 当前有 94 个 open 后代、76 个终端叶，#186 直接 children 精确为 #252–#255。`pnpm check:docs` 扫描 36 份 Markdown
全部引用完整，`git diff --check` 通过。

### 2026-08-29 | M1.C 任务拆解冻结

**用户确认与冻结基线**：用户明确确认仅冻结 M1.C，不把 M1.D 或其余 Phase 1 后续任务纳入本轮。#157 冻结时保持 7 个直接
子节点、94 个 open 后代，其中 18 个 tracker、76 个终端叶；现有叶子主要不变量、owner、原生 parent / sub-issue 与
`blocks / blocked-by` 共同构成执行基线。冻结不改变任何已确认的 API、状态机、数据模型、错误码或业务范围。

**变更门禁**：后续不再为预防性完美主义继续拆分、合并、移动节点或调整依赖。只有实现证据表明出现可独立阻塞、验收、关闭或
回滚的边界时，才可提出调整；调整前必须先同步相应真相源并取得用户确认。逐叶工期估算、具体实现方案、关闭证据补强和不改变
边界的正文事实修正不属于冻结对象。

**执行与收敛**：主执行者只按叶级 `blocked-by` 推进，父 tracker 不作为生产实现任务；高扇出 shared/data 节点先闭环再释放
消费者。#171/#188/#199/#205/#216/#226/#231/#238/#247/#255 十个叶级汇点及全部后代证据完成后，#157 恢复父视角执行最短
浏览器链与全量回归并归档关闭证据。

**验证**：#157 正文已回读命中冻结横幅且不再含“继续拆分”旧表述，冻结确认评论已归档；全量 126 个 open Issue 回读后，
#157 仍为 94 个后代、18 个 tracker、76 个终端叶，parent / sub-issue 与依赖反向错位均为 0，父链与 blocked-by 均无环。
`pnpm check:docs` 扫描 36 份 Markdown 全部引用完整，`git diff --check` 通过。

### 2026-08-29 | #192 OperationType 单一 ABI 本地闭环

**实现落点**：新增 `packages/shared/src/idempotency.ts`，以唯一 `OPERATION_TYPES as const` 固定 13 项持久幂等操作，
`OperationTypeSchema` 与 `OperationType` 仅从该元组派生并继续由 shared 根出口提供。旧定义已从 `api/common.ts` 移除；
`project.update`、`project.delete`、`chapter.draft.save`、`outline.update` 不再是生产类型成员，request hash 回归样例改用合法的
`project.create` 与 `outline.create`。

**独立验收**：新增 exact-set/order golden、三个新增值正例、四个遗留值及 unknown/非法 grammar 反例、生产源码唯一 owner 与遗留
literal 扫描；PG mapper 对 stale/unknown 持久值直接抛错。migration 测试从真实 SQL 提取 key scope 正则，证明 13 项均满足
数据库 shape，同时以 `future.operation` 证明 shape 通过不等于 shared semantic allowlist 通过。

**本地证据与剩余门禁**：定向 Vitest 4 文件 54 项通过；`pnpm verify` 完成 docs、裸 NUL、格式、typecheck、lint 与默认测试，
结果为 52 个文件通过、1 个既有文件跳过，605 项通过、1 项既有跳过。首次 sandbox 运行因已知 ENV-12
`spawnSync git EPERM` 停在 `check:nul`，按规则在授权环境重跑后全绿。目标分支 CI 尚未产生，因此 #192 保持 open，待提交、PR
与 CI 成功后补充关闭证据。

### 2026-08-29 | #164 Web runtime 与 typed JSON/SSE transport 本地闭环

**实现边界**：新增 `apps/web/src/api/client.ts` 的 `defineEndpoint()`、`requestJson()`、`openSse()` 与 `ApiError`，每个 feature
endpoint 显式冻结 method、同源 `/api/*` path builder、request/response 或 event zod schema，以及 CSRF、幂等和 JSON/SSE
policy。transport 在 fetch 前拒绝 schema/policy/response kind、绝对 URL、非法 trace/key、`tenant_id/user_id` body；成功 JSON 与
HTTP error envelope 均在入站边界校验。SSE 只交付 byte stream + event schema，不解析 framing、sequence、Writer 状态或 cache。

**身份与重放边界**：`csrf.ts` 仅维护登录 epoch 内存 token，成功登录/logout 的 feature wrapper 可显式 reset；
`auth.csrf_invalid` 最多刷新并原样 replay 一次，body 在首次出站前只序列化一次，trace 与已有 key 不替换。普通 network error、
timeout 与成功 SSE 断流均零自动 retry/reconnect。`idempotency.ts` 直接消费 shared 根出口的 `OperationType` 闭集，只生成/校验
`<scope>:<uuidv7>`，不保存 operation lifecycle；React Query、Zustand 与共享 Web 测试依赖已安装，但运行策略仍归 #173/#191。

**同源代理与工具链根因**：Next rewrite 的 target 只从 server-only `WEB_API_PROXY_TARGET` 读取，dev/test 缺省 loopback，显式非法
配置拒启动，production 缺省不注册 rewrite、由 Caddy 分流。真实测试证明 Next 内建 gzip 会把小 progress chunk 留到 terminal，
故关闭 Next compression，由既定 Caddy `encode zstd gzip` 承担静态压缩；之后首个非终态 SSE 在 durable terminal 前到达，浏览器
abort 后后台终态仍可 GET 对账。Next 16.3 CLI checker 在当前 Node/TS6 组合下捕获 `tsc --showConfig` 空 stdout，改用 TS6 compiler
API checker 后 build 继续执行严格类型检查并通过；两项可复用坑点记录为 ENV-13/ENV-14。

**本地证据与剩余门禁**：Web 定向 5 files / 40 tests 全绿；真实 Next dev rewrite 覆盖 login `Set-Cookie`、CSRF read/write、
JSON success/error、method/body/cookie/trace/key/content negotiation、渐进 SSE 与 abort 后 durable refetch。带 sentinel target 的
`pnpm --filter @narrative-maestro/web build` 通过，target 只存在 server route manifest，`.next/static` 零命中。完整默认 Vitest 为
57 files passed、1 file skipped，645 tests passed、1 test skipped；第一次全量发现 Web inline type import 触发 #192 单源扫描，改为
shared 根包 type-only alias 后 23 项交叉回归与全量均绿。目标分支 CI 尚未产生，因此 #164 保持 open，待提交、PR 与 CI 成功后补充
关闭证据。

### 2026-08-29 | Web transport review 复核、同 realm 修复与跨 tab 门禁

**真实性与历史判断**：四条 review 均为真实缺陷，精确 Web 代码都由 `96fcec8` 首次引入，尚不存在“同一行反复修补后回归”。
但 CSRF 属于概念复发：服务端曾以 `b7cd7e2` 收口并发 token 签发、以 `9ecdee3` 绑定 login/logout epoch，浏览器仍把异步共享资源
建模成无版本标量；内容安全则是跨真相源漂移，后端/shared 已增加顶层 `blocked_terms` 专用封套，旧 frontend `ApiError` 与验收
矩阵未同步，transport 最终形成“专用 schema 校验后丢字段”。`chapter.review` 是把服务端完整持久 ABI 误当浏览器可生成集合；
`next-env.d.ts` 曾随脚手架删除/恢复，本次按 Next 指南取消跟踪时只完成一半，漏掉 ignore。

**已实现修复**：CSRF cache 改为 generation-scoped coordinator，同代 loader single-flight；waiter 同时监听调用方与 epoch signal，
最后一个 waiter 离开会 abort 独立 load controller，已 abandoned 的迟到 loader 不能再写 cache。login epoch reset 会递增 generation、
清 cache 并立即收敛旧 load；除 `/api/auth/*` lifecycle 外的 JSON/SSE 读写、错误解析、唯一 replay 与成功 body 交付均检查同一 lease，
auth 豁免只按 canonical pathname 分类，raw pathname 依赖 dot-segment 规范化的别名直接 fail loud。旧 continuation 统一以本地
`CsrfSessionEpochChangedError` 收敛。`ApiError.blockedTerms` 只接收 shared 专用 schema 的已验证 data；浏览器
幂等 schema/type 从 shared ABI 派生并排除 server-derived `chapter.review`，同时保留 `chapter.review.decision.create`；根 ignore 精确覆盖
`/apps/web/next-env.d.ts`。

**尚待确认的跨 tab 根因**：当前 generation 仍是 browser realm 本地状态，而同 origin 多 tab 共享 HttpOnly session/CSRF cookie。
若另一 tab 完成 login/logout 但本 tab 未同步 epoch，旧 mutation 仍可能先收到 `auth.csrf_invalid`、再取得新用户 token 并按既有契约
透明 replay；迟到 `/api/auth/csrf` 响应还涉及 `Set-Cookie` 顺序。彻底关闭需要 #232 Auth 状态机新增“cookie-changing transition 前
禁写并广播/持久化跨 tab generation”以及“replay 前对账 captured user/tenant”中的明确组合；这会改变跨 tab 状态机与认证接口所有权，
本轮不擅自选案，列为 Auth feature 接入前的安全设计门禁。

**回归与门禁**：新增 CSRF stale loader/cache、同代 single-flight、单/全部 waiter 取消、loader 失败重试、pending load/write/body、
csrf-none GET/SSE epoch race，以及 content-safety 两码 JSON/SSE 保真与 malformed fail-closed、review key 编译期/运行时反例。定向
3 files / 44 tests 全绿；完整
`pnpm verify` 首次按已知 ENV-12 在 sandbox 的 `check:nul` 遇到 `spawnSync git EPERM`，随后在允许读取 Git 索引的环境原命令全绿：
58 files passed、1 skipped，664 tests passed、1 skipped，文档引用、裸 NUL、Prettier、TypeScript、ESLint 均通过。

### 2026-08-29 | Auth 单账号跨 tab epoch 方案确认与 transport 基座闭环

**用户确认与历史覆盖**：用户确认 M1 不支持登录态账号热切换，同一 browser origin 同时只允许一个账号；切换必须全局
logout → 全部 tab anonymous/stale → 再 login。该决议覆盖上一条“尚待确认”的 replay 前 user/tenant 对账重方案，但不回写历史。
后端根因可追溯到 `2ce24be` 的无条件 startSession 与 `9ecdee3/#92` 的“允许替换、只轮换 CSRF”局部修复：此前已经识别跨 session
token 风险，却没有禁止有效 session 原地覆盖；本轮改 admission 规则，并同时处理旧 `/csrf` reuse 响应迟到 Set-Cookie 的根因。

**后端与 ABI**：shared 新增普通 409 `auth.session_already_active`（不属于需 `current` 的 ConflictErrorCode）。dev-login 在 provider
硬门后用既有 `resolveSession` 判定请求 cookie：有效 session 立即 409，零 startSession、零身份泄露、零 cookie 改写；无效/过期
cookie 仍可登录，多设备独立 session 与 tenant bootstrap 幂等不变。`GET /api/auth/csrf` 仅 mint 分支 Set-Cookie，reuse 只回 body，
旧 epoch reuse 响应不再能覆盖 login 新 token。

**跨 tab coordinator**：新增 `auth-epoch.ts` strict marker/factory 与 browser platform adapter。marker 固定 settled/transitioning
discriminated union；Storage 是正确性源，Broadcast 只唤醒，focus/pageshow/每个 continuation 回读，外部 settled 也必须 stale/reload。
两把 Web Lock 顺序固定为 transition-owner exclusive → 写 marker/abort → cookie-barrier exclusive；CSRF load 只持后者 shared，既等待
旧 Set-Cookie load 真实收敛，又避免“先等 loader、后 abort”死锁。capability 绑定 login/logout 精确 path、只在持锁 callback 动态有效，
返回即 revoke；unknown 只能 resume 同 epoch。marker/Storage/Locks 损坏 fail closed，listener 异常隔离，dispose 按 stop-admit → abort /
notify → await tracked fetch/read/cancel → 关 listener/channel/platform 收敛。

**transport 与范围边界**：CSRF cache 改为消费 Auth lease，不再拥有第二套 generation；普通 JSON/GET、错误 body 与已握手 SSE 都由
同 lease fencing，epoch abort 会 cancel source。通用 requestJson 禁止 auth lifecycle；专用 lifecycle/reconcile 入口只接受 coordinator
capability，cookie-changing fetch 即使收到 abort 也等待真实 promise settle 后才释放 locks。实际 AuthGate、Query/Zustand/L2 清理、
编辑器 L1 checkpoint/遮罩/reload consumer 仍由待实现 #232 接线；本轮只交付可验证 substrate，不伪造 UI 已完成。

**验证**：PlantUML 技能闭环编译 architecture 全部 5 图（0 failure）；Web/auth/CSRF 定向与后端生命周期矩阵全绿。真实 Next 16.3.2
production build 通过；完整 `pnpm verify` 为 59 files passed、1 skipped，681 tests passed、1 skipped。`pnpm test:db` 首次因 sandbox
禁止连接 127.0.0.1 PostgreSQL/Gitea（EPERM）失败，在允许本地服务访问的环境原命令重跑后 20 files / 300 tests 全绿。

### 2026-08-29 | #232 前期准备、范围校准与交付门禁

**基线交付**：将四条 transport review 修复与已确认的 auth epoch substrate 固化为 commit `95a13fe`，建立独立分支
`codex/issue-232-auth-epoch-prep` 并提交 PR #259 到 `dev`，没有直接推写目标分支。PR 正文明确只交付 server 登录守卫、CSRF
read-or-mint、跨 tab coordinator/browser adapter、双锁/lease/transport fence 与 content-safety/idempotency/Next 生命周期修复；
AuthGate、页面、Query/Zustand/L2 清理、L1 checkpoint、遮罩/reload 仍不伪报完成。

**Issue 校准**：#232 正文改为一个可证伪的 session-epoch isolation 不变量、十行状态收敛表、明确范围/非范围、normal +
counterexample 与关闭证据。旧“跨 tab BroadcastChannel 非范围”和“login replacement”表述被已确认的单账号设计替换；#161 父
tracker 同步更新边界与 DAG，跨 tab transport 基座归 PR #259、实际 Auth consumer 归 #232，不再留父子范围冲突。#232 评论归档
四条 review 根因、PR、依赖核对与开工门槛；准备阶段不实现 UI、不改变 issue 的 OPEN/blocked 状态。

**依赖与开工门槛**：GitHub GraphQL 回读确认 #232 `parent=#161`、`blocked-by=#173/#191`、`blocks=#235`，#161 的四个原生
子 issue 完整；#173/#191 的唯一前置 #164 已 CLOSED。正式顺序冻结为：PR #259 合入 → #173/#191 完成 → #232 Auth feature
consumer → #235。#232 不复制临时 QueryClient/cache policy 或 presentation，也不能用前置 substrate 测试替代页面/cache/L1 验收。

**远端证据**：#232/#161 写回后已重新读取，正文与评论完整；PR #259 为 OPEN、MERGEABLE、merge state CLEAN，首个远端 head 的
`Typecheck, lint, and tests`、`Dependency vulnerability audit`、`Dev services and migration` 三项 CI 均成功。后续仅追加本进度记录，
仍需以最新 head CI 作为合入证据。

### 2026-08-29 | #173 Query identity、cache policy 与 Zustand 边界本地闭环

**主要不变量与实现落点**：新增 `query-keys.ts`，以唯一 `qk` 工厂覆盖 auth/project/director/outline/rule/chapter/draft/version；
Rule filter 先过 shared `RuleListFiltersSchema`，省略/undefined 规范为显式 null，Chapter detail 强制显式 boolean mode。新增
`query-options.ts`，让 Project/Rule/Chapter infinite query 只从 `queryKey + pageParam` 重建请求：三类 page size 固定 20/20/50，
null filter/cursor 在 HTTP 输入中省略，cursor 不进入 key，filter change 使用新 key 与 null 初始 pageParam。

**policy 与 ownership**：根布局通过 client boundary 挂载每个 browser realm 独立的 `QueryClientProvider`；统一 policy 按资源族设置
staleTime、所有 cache 使用 5 分钟有界 gc、sha version content 为 immutable，只有 raw fetch `TypeError` 最多 retry 1 次，任意
`ApiError`/contract/abort 与所有 mutation 均零自动 retry。Rule project-prefix、Chapter detail prefix、version-list exact、draft
invalidate/remove 与 session clear 均由 `query-cache.ts` 使用 qk 生成；feature 仍拥有业务动作矩阵，不存在 transport 或全局 mutation
自动 invalidation。`workspace-ui-store.ts` 的 exact shape 只有选择、侧栏、弹窗与 tab UI 数据及 actions，未复制服务端实体。

**反例与本地证据**：新增编译期反例守住缺失 `includeContent`、tenant filter、可变 key 与 Zustand Chapter 镜像；production source
guard 拒绝 `queryKey: [...]` 旁路。定向 4 files / 20 tests 验证全部 key golden、Rule 四组合/跨项目隔离、非法 filter 零 fetch、真实
infinite pageParams、filter change 零旧 rows、Rule/Chapter prefix、metadata refetch 不清正文、version content 不随 list 失效、draft
revert 保留字节、remove/logout clear、query/mutation 调用计数与 UI store reset。根测试首次直接引用 Web 的 React Query 依赖时被 pnpm
strict resolution 拒绝，改为在根 devDependencies 显式登记同版本无 React `@tanstack/query-core`，未依赖幽灵 hoist。当前已通过
`pnpm typecheck`、上述定向 Vitest 与全仓 ESLint；完整 `pnpm verify` 首次按已知 ENV-12 在 sandbox 的 `check:nul` 遇到
`spawnSync git EPERM`，随后在授权环境原命令全绿：63 files passed、1 skipped，701 tests passed、1 skipped，docs/NUL/Prettier/
TypeScript/ESLint 均通过。Next 16.3.2 production build 完成静态 prerender。提交、PR 与 CI 仍待用户明确授权。

### 2026-08-30 | #173 review 复核与 QueryClient 生命周期根因修复

**真实性与触发边界**：复核三条 review 后均判定为真实缺陷。`QueryClient.clear()` 只删除 query/mutation cache entry，active
`QueryObserver.currentResult` 仍保留旧数据，pending mutation 也会继续执行 option callback 并可回填原 client；现阶段尚无 Auth
consumer 调用旧 helper，但 #232 一接线就会破坏跨 session epoch 隔离。Next Client Component 会参与首屏服务端预渲染，显式五分钟
`gcTime` 覆盖 TanStack 的 SSR `Infinity` 默认值，未来任一 server render query 都会按 request 注册 timer。query retry 接收整个
queryFn 的错误，裸 `TypeError` 无法区分 pre-response fetch 失败、Response body 读取失败或程序错误，确会错误重发已取得响应的 GET。

**历史与共同根因**：三处具体代码均由 `b6cd433` 首次引入，不是同一行反复回归；但其中两类属于概念复发。CSRF 曾在
`96fcec8` 用“稳定容器 + reset”允许迟到 loader 回填，直到 `95a13fe` 才改为 epoch lease/abort/fence；幂等 UoW 的 #8 也曾因按宽泛
异常 fallback 推断 retryable 造成确定性错误重试风暴，`08b2745` 才增加名义错误分类。本次直接根因仍是把“清空容器”等同于终止
存活 continuation、把异常结构等同于失败阶段；同时误把 Client Component 边界当成纯 browser runtime。可复用守卫已登记为
`known-issues` WEB-01/02/03，避免再由只检查容器为空或手造裸 TypeError 的测试固化错误模型。

**根因级修复**：新增 `session-query-client.ts`，把 QueryClient 定义为 session-generation resource；轮换先创建全新 identity，
`providers.tsx` 通过 `useSyncExternalStore + generation key` 强制卸载旧 observer 子树，旧 client 的 `clear()` 仅负责退休清理，迟到
mutation callback 最多污染不可达旧 client。#232 仍负责按既定“遮罩/关 admission → checkpoint L1 → rotate QueryClient/清其它内存
→ auth/me → settled”顺序调用；transition controller 必须留在 keyed provider 外，未在 #173 抢跑 AuthGate。QueryClient factory 按
runtime 固定 browser 五分钟、SSR `Infinity`。新增 `transport-errors.ts` 的 `ApiPreResponseNetworkError`，两个 fetch 入口只在 fetch
本身尚未返回 Response 且非 abort 时包装；query policy 只重试该名义错误，裸 TypeError、body/schema/业务错误均不重试。

**反例与验证**：新增真实 React provider 测试，证明 active observer 在轮换后 remount 且旧正文变 EMPTY；deferred mutation 在
轮换后 `onSuccess` 回填只命中退休 client；复用 client factory fail loud。SSR fake-timer 反例证明默认 factory 产生
`gcTime: Infinity` 且零 timer。transport→QueryClient 跨边界分别证明首次 pre-response 失败后恰好两次 fetch，以及 Response 已返回、
body stream 抛 TypeError 时只有一次 fetch；abort 的 TypeError reason 原样传播。定向 3 files / 47 tests 全绿。完整 `pnpm verify`
首次按已知 ENV-12 在 sandbox 的 `check:nul` 遇到 `spawnSync git EPERM`，随后在授权环境原命令全绿：64 files passed、1 skipped，
708 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 均通过。Next 16.3.2 production build 成功静态 prerender；本轮修复
尚未提交或推送。

### 2026-08-30 | #170 SSE byte framing 与 typed event parser 本地闭环

**实现边界**：新增 `apps/web/src/api/sse.ts` 的纯 `parseSse(byteStream, endpointSchema, { signal })` 异步迭代器；以 fatal
`TextDecoder` 增量拼接跨 byte 的 UTF-8、LF/CRLF/CR 行与多行 `data:` event，忽略 comment/heartbeat，只在空行后把完整 JSON
交给 endpoint zod schema 并逐个产出 typed event。非法 UTF-8、data-only 契约外 field、损坏 JSON、schema 不匹配与缺少尾部空行
分别以稳定 `SseParserError.reason` fail loud；正常 EOF 只结束迭代，不推导 Writer success/failure，也不解释 sequence、usage、
terminal、preview、retry 或 cache。

**schema 漂移收口**：既有 `WriterSseChunkSchema` 的 event envelope 与 content/thinking/progress/usage/done payload 使用了 zod
默认 strip，和已冻结的“unknown type/field 拒绝”契约不一致。现将这些 object 分支统一改为 `.strict()`；error payload 原本已 strict，
服务端 mapper/emitter 继续只生成已声明字段。该变更只落实既有 wire 闭集，不新增 event、字段或错误码。这是早期入站 DTO
“裸 `z.object()` 静默 strip”问题的概念复发：旧结论只留在历史进度，未进入检索索引，后建 SSE schema 因而再次遗漏；现新增
`known-issues` WEB-04，要求闭集 wire 的 envelope 与每层嵌套 object 都 strict，并固定未知顶层/嵌套字段反例。

**资源生命周期与独立证据**：parser 独占 reader；正常 done、source error、schema/framing error、consumer 提前结束及 AbortSignal
均移除 listener、等待 source cancel settle 后释放 lock，cancel 次生失败不覆盖既有主错误。17 项定向测试以逐 byte fixture 覆盖六类
Writer chunk、中文多字节拆分、三种换行、连续 event、heartbeat、未知 type/envelope/payload、malformed/truncated 输入，以及 pending
read abort 与同 buffer 迟到 event 竞态；源码负断言证明 parser 只注入 schema，不 import Writer reducer、QueryClient、router 或 store。
连同 Web transport、服务端 mapper 与 Writer generate SSE 回归共 4 files / 67 tests 全绿。完整 `pnpm verify` 首次按已知 ENV-12
在 sandbox 的 `check:nul` 遇到 `spawnSync git EPERM`，随后在授权环境原命令全绿：65 files passed、1 skipped，725 tests passed、
1 skipped，docs/NUL/Prettier/TypeScript/ESLint 均通过；Next 16.3.2 production build 成功静态 prerender。提交、PR 与目标分支 CI
仍待用户明确授权。

### 2026-08-30 | #170 review：SSE owner、byte framing 与 remediation 聚合上限根因修复

**真实性与历史复发**：复核确认两条 review 都是真缺陷。async generator 停在 `yield` 后若 consumer 永不再调用 `next/return`，
原实现只发 `reader.cancel()`、把唯一 `releaseLock()` 留在不会再执行的 `finally`，因此 cancel settle 后仍永久持锁；未终止 line 与
缺空行 event 则分别让 `pending / dataLines` 无界增长，且每个 chunk 从索引 0 重扫形成 O(n²)。两处具体 Web 代码都由
`81c08c6` 首次引入，不是同一行反复回归，但都是已知不变量的概念复发：`95a13fe` 的 transport stream 已正确采用 cancel-settle 后
幂等 release，`63f4098` 的 provider parser 已有 line/event/count 上限，`1585432` 也曾为 content-safety 单 term positions 加 cap；
这些结论没有形成跨 parser/聚合 payload 的统一 primitive 与反例矩阵。现新增工程规则及 `WEB-05 / API-03` 检索项。

**用户确认后的设计纠偏**：最初照搬 provider 的 1 MiB Web 上限会拒绝 schema-valid 的大 `blocked_terms`，而把 Writer 单帧放宽到
64 MiB 又会把过宽 DTO 固化成浏览器/server 数百 MiB 峰值。用户确认改为先约束 remediation 聚合：最多 256 个 term、全局 4,096
个 positions、单 term 100；扫描仍统计全部真实 term count 与最高 severity，任一 term/position 未进入快照即冻结
`blocked_terms_truncated=true`。HTTP、Writer SSE、PG/Valkey 幂等 replay、Domain/App/ApiError 与脱敏 EventStore 审计共同保留该标记；
审计 summary 明确只写 retained occurrence count，不能冒充真实总数。Writer error params 同步限制为 16 项、key 64 字符、string value
512 字符，由此服务端 emitter 与浏览器 endpoint 可同源采用 1 MiB UTF-8 event data、`+6 bytes` 单行和 4,096 data lines 上限。
真相源已同步 content-safety、M1 API、前端 transport、EventStore、UoW replay 与 publish/revert 设计。

**根因级实现**：新增 shared `BoundedSseLineFramer`，直接扫描 CR/LF bytes，以几何增长且硬封顶的 buffer 跨 chunk 拼行，只在完整
line 后 fatal UTF-8 decode；Web/provider 不再完整 decode 巨型 source chunk、不重复扫描前缀或积累百万 string fragments。两端分别
拥有 event/EOF 语义但复用同一 line primitive；真实单行 `data: JSON` 的 prefix 不再挤占 event data 预算。Web SSE endpoint definition
必须冻结 limits，`openSse()` 连同 stream/schema 交付 parser；Writer emitter 在发送前用同一 shared 上限复核 UTF-8 bytes。reader
retirement 以 memoized promise + idempotent listener/release owner 收口，abort 即使发生在 yield 后且 consumer abandon，也会自主执行
cancel → await settle → release；cancel failure、随后 resume/return 与同 buffer malformed tail 均不覆盖既有主错误或重复关闭。

**证据与边界**：定向 10 files / 262 tests 覆盖每 byte CR/LF/CRLF、BOM/非法 UTF-8、巨型单 chunk、line/event/data-lines exact/`+1`、
最大有界安全快照、真实 count/severity 截断、HTTP/SSE marker、yield abandon、cancel reject、abort→return 与 malformed tail 优先级。
完整 `pnpm verify` 在授权环境全绿：67 files passed、1 skipped，754 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint
全部通过；`pnpm test:db` 的真实 PostgreSQL/Gitea/Valkey 20 files / 300 tests 全绿；API typecheck 与 Next 16.3.2 production build 成功。
沙箱内首次 `pnpm test` 只命中已知 spawnSync/listen EPERM，随后未跳项重跑完整门禁。parser 仍不理解 Writer reducer/cache/UI；
截断提示的实际页面渲染归后续消费 feature。本轮尚未 commit/push。

### 2026-08-30 | review 复核：content-safety severity 与 Response owner 根因收口

**真实性与历史判断**：两条 review 均为真实缺陷。内容安全旧边界从 `81c8ec1` 起要求顶层 severity 与完整命中项最高等级一致，
`1585432` 又明确 position-only 截断不改变真实 count/severity；`2bd12d4` 为允许遗漏 term 的快照扩展校验时，却把同时代表
term/position 省略的 `blocked_terms_truncated` 误当“term 集合不完整”，因此回归了旧保护。SSE Content-Type 直抛分支由
`96fcec8` 首次引入且未曾局部修补，但资源 owner 属概念反复：`95a13fe` 已收口 transport fence、`2bd12d4` 已收口 parser
abandon，仍共同遗漏 fetch Response 到 fence handoff 前的 acquisition window。现行 API/前端/content-safety 真相源原本已正确，
本轮不改接口、状态机或错误码；可复发判据补入既有 `API-03 / WEB-05`。

**根因级实现**：共享 `validateBlockedSnapshot` 改用
`blocked_terms_count === blocked_terms.length` 判断是否保留全部 term：完整时 severity 必须精确等于快照最高等级；确有遗漏时
允许遗漏的 critical 抬高聚合等级，但绝不允许低于已保留快照。该单一 validator 同时约束 core adapter、HTTP 专用错误封套与
Writer SSE。Web transport 则把 session operation 包进先登记、后一 microtask 启动 I/O 的 tracked settlement；waiter 先 abort、
Response 已交付后 epoch fence 再失败、非 2xx/JSON 解析前失败及 auth capability 消费路径都显式退休尚未 handoff 的 body。
Content-Type 拒绝与 fenced reader cancel 共用“先 memoize/track retirement，再调用可同步重入的 underlying cancel，等待 settle，
清理次错不覆盖首错”的顺序；coordinator 已 dispose 时由当前 owner 继续等待同一 Promise，不重复 cancel。

**反例与验证**：新增 position-only 截断夸大 severity、遗漏 term 却降低 severity 的 core/HTTP/Writer SSE 反例；资源测试使用
never-closing body、pending/rejected cancel、waiter abort 后迟到 Response、post-delivery epoch fence、fetch/cancel 同步重入
dispose 以及已交付 stream consumer cancel，逐项证明 cancel exactly once、调用方与 coordinator 都等待收敛。定向 3 files / 107
tests 与 Web 全套 13 files / 140 tests 通过。完整 `pnpm verify` 首次按既有 ENV-12 在沙箱内因 `spawnSync git EPERM` 停于
`check:nul`，随后在授权环境原命令全绿：67 files passed、1 skipped，764 tests passed、1 skipped；文档引用、裸 NUL、Prettier、
TypeScript 与 ESLint 全部通过。本轮尚未 commit/push。

### 2026-08-31 | #190 Writer stream reducer 本地闭环

**主要不变量与边界**：新增 `apps/web/src/features/writer/stream-reducer.ts`，以纯
`WriterStreamState + WriterStreamInput → { state, effects }` 消费 #170 已校验的 typed chunk。`sequence <= lastSequence` 原样去重，
gap 继续应用已收到 chunk 但冻结 `desynced` 并发出刷新提示；`usage_event_id` 独立去重为有序多 attempt journal，终态携带的
`usage_event_ids` 必须包含该 journal 作为有序后缀，避免把最后一条 usage 冒充逻辑请求总成本。`error` 只记录流错误，只有服务端
`done.succeeded/failed/cancelled` 能建立业务终态；`progress.completed` 仍停在 awaiting-done 的 `updating_chapter`，terminal 后更高
sequence 语义 chunk 以稳定 `WriterStreamReducerError.reason` fail loud。

**partial / durable effects**：content 与 thinking 只保留当前 stream attempt preview，thinking 字段显式标为诊断用途。failed、
cancelled、无 done EOF 与 local abort 均把 preview 标成 `discarded`，effect 只携原因和是否存在片段，不携正文；EOF/abort 另发
metadata-only reconcile，绝不伪造服务端 failed/cancelled。success 与 terminal-only replay 即使无 content/usage 也只发
`refetch_durable_chapter(includeContent=true, terminal)`，preview 不进入 durable payload。reducer 不 import 或调用 fetch、
QueryClient、query cache、router、toast、L1/L2/Zustand；operation/task/chapter/trace owner、effect 执行与 settlement 仍归 #241。

**独立证据与验证**：新增 `tests/web/writer-stream-reducer.test.ts` 的 14 项 golden/反例，覆盖连续阶段、两次物理 attempt usage、
error + done、三类 terminal、terminal-only success replay、sequence duplicate/out-of-order/gap、重复 usage identity、terminal
迟到 chunk、usage/done 矛盾、partial failure/cancel、无 done EOF、local abort、cleanup 幂等与依赖负断言。定向测试为 1 file /
14 tests passed。完整 `pnpm verify` 首次按已知 ENV-12 在 sandbox 的 `check:nul` 命中 `spawnSync git EPERM`，随后在授权环境原命令
全绿：68 files passed、1 skipped，778 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web
production build 完成静态 prerender。本轮尚未 commit/push，GitHub Issue 完成证据与目标分支 CI 待后续归档。

### 2026-08-31 | #190 review：成功终态证据与长流 preview 根因收口

**真实性与历史判断**：两条 review 均为真实缺陷，具体代码都由 `ec76cdf` 首次引入，并非 reducer 内反复局部修补；但都属于已知
不变量跨层复发。live `done.succeeded` 必须观察到 succeeded usage 的规则早在 `63f4098` 的 API mapper 落实，`7fcf51e` 又只为
terminal replay 开放不重放 usage 的例外，新 Web reducer 重写 ID 后缀校验时漏了 attempt status。preview 每 delta 展开数组则在正常
16k Writer token 流上形成 O(n²)，而前一日 `2bd12d4` 才修过 SSE parser 同类前缀重复处理并登记 `WEB-05`；原规则与测试只覆盖
framing/短流，没有覆盖所有 stream accumulator。

**根因级实现**：shared 新增纯跨 chunk terminal usage validator，以显式 `live | terminal_replay` 模式单源校验 succeeded attempt、
terminal ID 唯一性与 observed journal 有序后缀；API mapper 与 Web reducer 共同调用。reducer 只把无 gap 的
`sequence 1 progress(completed) → sequence 2 done.succeeded` 识别为成功重放，裸 done、已有 live 阶段/content 却零 usage、以及全
failed/partial_failed journal 均 fail loud；API mapper 也只允许 virgin 实例进入 replay，shared/两端 switch 以 `never` 穷尽新增
violation，避免模式标签或未来枚举扩展再次静默放行。content/thinking preview 改用 Writer feature-local 的反向持久分段链；append 每次只分配
一个节点并引用旧 tail，保持纯 reducer 与旧快照不变，presentation 边界通过非递归 helper 单次 materialize。前端真相源、并发规则及
`WEB-05/WEB-06` 同步固定跨层 validator 与所有流 accumulator 的复杂度反例。

**验证**：定向 shared/mapper/reducer 3 files / 35 tests 全绿，覆盖 all-failed、partial_failed、replay-after-live-prefix、规范 replay、零 usage 非 replay、Proxy
access-bomb、旧 tail identity 与 content/thinking 各 16k 交错长流保序/不爆栈；TypeScript、相关 ESLint、docs 与 diff check 通过。
完整 `pnpm verify` 首次按已知 `ENV-12` 在 sandbox 的 `check:nul` 命中 `spawnSync git EPERM`，随后在授权环境原命令未跳项全绿：
69 files passed、1 skipped，792 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web production
build 成功完成静态 prerender。本轮未 commit/push。

### 2026-08-31 | Archify + PlantUML 文档图表双轨集成

**设计与边界**：参考 `project-scaffold` 引入 Archify，但不照搬其“替换 PlantUML”决策。新增文档图表真相源，固定两者按交付形态分工：PlantUML 继续承担 Markdown 内联、文本 diff 友好的组件/时序/活动/状态/ERD/泳道图；Archify 承担需要 GitHub canonical PNG、浏览器交互和演示级视觉的 architecture/workflow/sequence/dataflow/lifecycle 图。同一插图只允许一种可编辑源码，现有 15 张 PlantUML 不迁移；本次不改变产品范围、运行时架构、接口、状态机、数据模型或错误码。

**集成实现**：将 MIT 许可 Archify `v2.16.0`（commit `c826e6c3a7abad19c0f3cd1ca57207d54b1ad8de`）以审核后的运行时子集固定到 `.claude/skills/archify/`，保留无 Google Fonts、禁自动更新检查、PlantUML coexistence、Viewer-native 文档 PNG 与 runtime-only package metadata 五项本地边界；`docs/contracts/archify.json` 固定上游身份、Claude/Codex 双入口和 vendored tree SHA-256，`.gitattributes` 防跨平台换行改写。新增 `archify:doctor`、`check:diagrams`、`gen:diagrams`、`review:diagrams`，其中联合门禁校验 Skill 入口/离线摘要、Archify 三联产物与 HTML 新鲜度，并逐张编译 PlantUML；CI 独立 job 固定 PlantUML 1.2026.1、jar SHA-256 与 setup-java commit。

**根因修正与证据**：PlantUML 1.2026.1 已用 `--stop-on-error --svg` 取代旧 `-failfast2 -tsvg`；Node `spawnSync` stdin pipe 在本机出现“已产出 SVG 但进程不退出”的 ETIMEDOUT，因此门禁改为每图抽取到独立临时 `.puml`、文件编译、验证非空 SVG，并在 `finally` 清理。Skill Creator 的 canonical/bridge `quick_validate` 均通过；`archify:doctor` 全项通过。临时 workflow smoke 为 showcase 9/9、0 error、0 warning，四档包含性 `status=pass`（自动回执仍诚实保留 `visualReview=pending`），Viewer-native PNG 为 4384×2736、×4、`canonical=true`。联合门禁为 0 个仓库 Archify 源（当前只完成工具集成）+ 15 个 PlantUML block 全部通过；非法 Archify type 与损坏 PlantUML 反例均被拒绝。完整 `pnpm verify` 在授权环境全绿：69 files passed、1 skipped，792 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。本机无 PowerShell，未直接执行 Windows 专用 `.ps1`，但同一新 CLI 参数已由 Node/Java 全量链验证。本轮未 commit/push，未新增运行时第三方服务、用户数据收集或遥测。

### 2026-08-31 | 首批 Archify 文档插图迁移

**选型与范围**：按“高层架构/跨组件流程用 Archify，精确状态机/ERD/局部时序保留 PlantUML”盘点 15 张既有图。最终把 `architecture.md` 导入语义重建、Stylist 扩展执行管线、LLM Gateway 五层兜底、生产单机部署拓扑 4 张图迁为 Archify 三联产物；项目/章节状态机、知识结构与数据 ERD、GraphBuilder/Reviewer/Writer/publish 时序继续保留 PlantUML。系统总览与安全信任边界也做了候选，但两轮修复后仍各剩 1 个 showcase 布局错误，按 Skill 上限撤回候选并保留原图，没有用手工坐标或删语义标签硬过门禁。

**交付物与视觉证据**：4 份 Typed JSON 均为单一可编辑真相源，生成同名自包含 HTML 与 Viewer-native canonical PNG；Markdown 已改为 PNG 主图 + 交互 HTML + JSON 源三联引用。最终 PNG 分别为扩展管线 3812×2112、导入流程 3892×2112、五层兜底 4520×2608、部署拓扑 5200×2088，全部使用安全倍率 ×4 且 `canonical=true`。真实 Chrome 在 1440×900、1600×1000、1920×1080、2048×1320 四档无横纵溢出；人工逐张检查最小/最大视口的浅色与深色截图及 canonical PNG，确认无裁切、Viewer chrome 污染、文字溢出、错误连线或明显留白失衡，故最终 `visual_review: passed`。扩展管线初版四泳道 + 重复说明卡导致真实视口溢出，收敛为三责任泳道并删除正文已完整解释的重复卡后通过，没有缩字体或隐藏 overflow。

**验证**：最终 4 张 `deliver` 均为 showcase 9/9、0 error、0 warning，specification/artifact SHA 与对应 visual-check 回执逐张一致；`pnpm check:diagrams` 为 4 个 Archify source + 11 个剩余 PlantUML block 全部通过。完整 `pnpm verify` 全绿：69 files passed、1 skipped，792 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。格式化后重新执行了受影响图的 validate/deliver/visual/native-export 闭环，视觉证据与格式化前逐字节相同。本轮未改变产品范围、接口、状态机、数据模型或错误码，未 commit/push。

### 2026-08-31 | #191 通用错误/状态映射与保守 UI 基元本地闭环

**主要不变量与映射边界**：新增 `apps/web/src/api/errors.ts`，以 shared `ErrorCode` 穷尽约束 54 个 zh-CN 文案常量，纯 formatter
只替换有界标量参数；catch 边界对 error code、HTTP status、params 与 request/trace UUID 做跨 realm 结构校验，未知、畸形或 getter
异常统一收敛到不含原始 message/params/伪编号的 `system.unknown` 展示。新增 `statuses.ts`，完整映射 8 个 Project、7 个 Chapter 与
`null/streaming/paused/done` Draft 基础标签；已知态仅声明 `actionAuthority=feature`，未知态固定 `actionAuthority=none`，共享层不拥有
Writer、AutoReview、Revert 或其它 feature 动作矩阵。

**组件与 fail-closed**：新增 loading/empty/error/unauthorized/not-found 状态组件、统一运行时判别联合、响应式 CSS Module 与
`conflict-dialog`。动作必须由调用方显式传入 `kind/id/label/intent/onSelect`，缺动作即零按钮；unknown kind、重复/畸形 action、损坏
snapshot、超界文本与抛异常 Proxy 均关闭全部动作并进入安全 fallback。错误态只显示常量文案、稳定错误码和已验证 UUID 的
`8 字符头部…4 字符尾部`短编号；conflict 只并排/移动端串列展示 server/local snapshot，不内建覆盖、retry、merge、fetch、
QueryClient 或 mutation。该实现严格落实既有前端与 i18n spec，未改变范围、接口、状态机、数据模型或错误码。

**证据与验证**：新增 4 个 Web 测试文件，38 项 golden/反例覆盖 ErrorCode 全集、参数格式化、结构合法/畸形错误、全部基础状态、
unknown 零授权、五类页面状态、显式动作、conflict 缺动作及 malformed props，并以源码守卫拒绝 presentation import transport/cache/
feature 或直接 fetch。真实 Next 16.3.2 临时验收页在 Chromium 1440×1800 与 390×3000 完整渲染，人工检查无文字/控件重叠、横向
溢出或按钮误开放，截图检查后已删除临时路由。Web production build 完成 compiler-API 类型检查、静态 prerender；完整
`pnpm verify` 首次按已知 ENV-12 在 sandbox 的 `check:nul` 命中 `spawnSync git EPERM`，随后在授权环境原命令未跳项全绿：73 files
passed、1 skipped，830 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。本地实现证据已闭环；Issue 评论、
目标分支 CI 与关闭动作不在本提交内，推送后按远端真实状态回读。

### 2026-08-31 | #191 review：冲突快照、错误参数与 modal 根因收口

**真实性、历史与根因**：复核确认四条 review 均为真实缺陷。`git log/blame/-S` 显示相关实现都由 `6c29129` 首次引入，期间没有
同一缺陷被反复局部修补；但 getter 安全属于同一提交内测试门槛不足：原测试只覆盖“读取即抛异常”，遗漏“首次合法、再次漂移”与
inherited property。进一步审计同批 presentation normalizer 后发现 `AppState.title` 也先校验、后再次读取。其余三项分别源于把
单字段 20,000 字符上限误当通用序列化快照上限、实现顺序未对照 local-left 真相源，以及只声明 ARIA modal 而没有建立真正的
浏览器 modal 生命周期。本轮依既有 API/frontend/concurrency spec 纠偏，不改变范围、接口、状态机、数据模型或错误码。

**根因级修复**：冲突文本不再用展示层任意长度判损坏，完整保留 Rule 的细纲/32 KiB 约束/16 KiB hook 组合视图及 500,000 字符
L2 草稿，布局继续由 210px 滚动视口约束；DOM 固定本地快照在前、服务端 current 在后。组件改用原生 `<dialog>.showModal()`，
由浏览器提供 top-layer、background inert 与 focus trap；组件显式把焦点移入安全“关闭”按钮，关闭按钮/Escape 均关闭并恢复
原焦点，unmount cleanup 幂等收尾，fallback/零解决动作仍始终可退出。错误 params 在 unknown 边界只枚举并读取一次 own
enumerable 标量，复制成冻结快照后再格式化，缺失/inherited key 只显示“未知”；`AppState.title` 同步改为单次局部快照。
可复发判据登记为 `WEB-07/WEB-08`。

**反例与验证**：新增 getter 两次返回不同值、inherited params、AppState getter 漂移、Rule 组合大快照、500,000 字符草稿、
local/server DOM 顺序、native `showModal`、初始焦点、Escape/关闭与焦点恢复、滚动视口源码守卫。反例在旧实现上先稳定得到 7 项
失败，修复后定向 3 files / 21 tests 全绿。完整 `pnpm verify` 首次按已知 ENV-12 在 sandbox 停于 `spawnSync git EPERM`，随后在
授权环境原命令未跳项全绿：73 files passed、1 skipped，835 tests passed、1 skipped；docs/NUL/Prettier/TypeScript/ESLint
全部通过。Next 16.3.2 Web production build 通过；真实 Chromium 1440×1000 与 500×844 窄屏断点确认 backdrop、初始焦点、
本地优先布局、滚动边界及无横向溢出，临时验收路由与 dev server 已删除/关闭。本轮未 commit/push。

### 2026-09-01 | #233 Project cursor query 与 authoritative projection 本地闭环

**主要不变量与读取边界**：新增 `features/projects/api.ts`，以显式 GET endpoint 固定同源
`/api/v1/projects?limit=20`、禁止 CSRF/idempotency/body/status 输入，并让后续 opaque cursor 只由 `pageParam` 原样回传。列表成功
必须携带与请求 cursor 精确一致的 page meta、固定 limit=20、相互一致的 `has_more/next_cursor`；缺 page、cursor 回显漂移、空值或
自循环 next cursor 均以稳定的本地 contract failure fail loud。`ProjectSummarySchema` 收紧为 strict 四字段公开形状，服务端
`tenant_id/git_repo_path` 等额外身份字段不能被静默剥离后进入页面；返回 page、items 与 item 均冻结为只读快照。

**权威投影与生命周期**：新增 `use-project-list.ts`，只复用 #173 的 `qk.projects()` 与
`createProjectListInfiniteQueryOptions`，没有 feature-local key、filter、retry 或缓存。纯投影同时校验 `pages/pageParams` 等长、从 null
开始逐页吻合上一 `next_cursor`、cursor 不回环且 project ID 不跨页/页内重复，再按服务端顺序输出唯一扁平只读 `projects`；断链、
重复页或重复实体不做猜测性去重。hook 不暴露原始 pages/previous-page 命令，只提供状态、refetch 与 `loadMore`；后者固定
`cancelRefetch:false`，因此同一 render 的重复点击共享当前第二页请求。production source 不 import Zustand、`useState` 或 query cache
写 API，没有 optimistic/local entity row；create、Hub route/page、detail、PATCH/delete、status filter 与虚拟列表仍分别留给后续 issue。

**反例与验证**：新增 mock browser GET、真实既有 Hono GET、empty/single/two-page、opaque cursor、严格 summary/page meta、
`request.invalid_cursor`、旧 cursor、重复页/ID、双击 load-more、pre-response 网络仅重试一次及 response/schema 零 retry 证据；编译期
反例拒绝 tenant/status/可变 page-size、内部身份字段与权威 row 原地修改。定向 5 files / 132 tests（其中 Project suite 9 tests）
全绿。完整 `pnpm verify` 首次在 sandbox 命中已知 `spawnSync git/bash EPERM` 与 localhost listen EPERM，
随后在授权环境原命令未跳项全绿：74 files passed、1 skipped，846 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint
全部通过；Next 16.3.2 Web production build 成功完成 compiler-API typecheck 与静态 prerender。本轮未改变既有范围、接口、状态机、
数据模型或错误码，未实现 UI，未 commit/push。

### 2026-09-01 | #233 review：load-more 并发与错误快照边界根因收口

**真实性、历史与根因**：复核确认两条 review 都是真实缺陷。TanStack Query 5.102.8 对同一 query 只保留一个 active fetch；
`fetchNextPage({ cancelRefetch:false })` 撞上 focus/失效触发的后台 refetch 时只返回现有 Promise，不会发送 next cursor。`git log/blame/-S`
显示该问题随 `684a58d` 的首个 Project list hook 引入，没有更早同类实现可复用。错误路径则是已登记 `WEB-07` 后的重复回归：
`1feaa85` 已修复 normalizer 内部的 getter 二次读取，但回归只覆盖 empty/title；`AppState` 把已归一化 error 交给
`AppErrorState` 后又执行一次 normalizer，仍会重新读取原始跨 realm error，说明根因是 normalized/raw 边界结构不明确，而非单个 getter。

**根因级修复**：Project hook 现在由单一 in-flight Promise 持有一次 load-more 意图；双击和重入加入同一 Promise，后台 refetch 先以
`cancelRefetch:false` 等待收敛，再由已去重 owner 发出 forward fetch；最后一步使用 `cancelRefetch:true` 关闭“render 判断 idle 后又插入
refetch”的竞态窗口，既不静默丢请求也不重复推进 cursor。页面状态 normalizer 以模块私有 WeakSet 登记并冻结自己产生的快照，重复
归一化保持同一 identity；normalized error 只保留冻结的 `presentation`，不再携带 getter-backed raw error。公共 raw
`AppErrorState` 输入无法伪造登记身份，仍会完整校验并安全降级。`WEB-07` 已补上 nested normalizer 幂等约束，新增 `WEB-09` 固定
TanStack infinite query 的同 key fetch 并发语义。

**反例与验证**：新增 background refetch + double-click、旧 render 快照竞态、error getter 首次/再次漂移、normalizer identity/freeze 与
伪造 presentation 反例；旧实现先稳定得到 3 项失败，修复后定向 5 files / 36 tests 全绿。完整 `pnpm verify` 首次按已知
`ENV-12` 在 sandbox 的 NUL 扫描命中 `spawnSync git EPERM`，随后在授权环境原命令未跳项全绿：74 files passed、1 skipped，
850 tests passed、1 skipped；docs/NUL/Prettier/TypeScript/ESLint 全部通过。Next 16.3.2 Web production build 通过。本轮不改变
既有范围、接口、状态机、数据模型或错误码，未 commit/push。

### 2026-09-01 | #233 review 二次复核：分页 owner 生命周期与 retry trace 根因收口

**真实性、历史与根因**：两条 review 均为真实缺陷；旧实现的反例稳定得到同一次 query retry 的两个 `X-Trace-Id` 不同，以及
后台 refetch 等待期间卸载后总请求数由 2 增至 3。分页缺陷是 `042124d` 收口 `WEB-09` 后的第二次 review 遗漏，且与
`95a13fe` 的 CSRF generation lease、`eae3445` 的 QueryClient retirement 属同一类“取消后 userland continuation 仍可启动资源”
问题：`activeLoadMoreRef` 只有去重所有权，没有 mount generation。trace 行由 `684a58d` 首次引入，未曾在该行反复修补；但
`b6cd433` 的公共 `CursorPageFetcher(request, signal)` 从类型层丢失 operation context，迫使 HTTP attempt leaf 生成身份，回归了
此前已冻结的 caller-owned trace 契约，并会让后续 Rule/Chapter cursor query 复制缺陷。现行前端真相源与资源规则原本已正确，
本轮不改变范围、架构、接口、状态机、数据模型或错误码。

**根因级修复**：Project load-more owner 增加 mounted/generation fence；cleanup 先关闭 admission、推进 generation 并释放 active
slot，入口与后台 refetch 的 await 后都核对 owner，已退休 Promise 正常收敛但不再调用 detached observer。公共 cursor query
现在强制 page fetcher 接收 `{ signal, traceId }`；query-operation owner 以 TanStack 每次 `Query.fetch` 独有、retry/多页共用的
`AbortSignal` 为 WeakMap key，懒建并冻结 context。同 operation 的 retry 与一次 infinite refetch 多页复用 trace，新
load-more/refetch 使用新 trace；Project API leaf 不再生成 UUID。`WEB-03/WEB-09` 同步登记 operation identity 与卸载围栏判据。

**反例与验证**：新增普通 unmount 与 session keyed-remount 两条反例，证明后台 signal abort、旧 load-more 零续发、退休 client
cache 零重建；真实 `InfiniteQueryObserver` 证明 retry/多页 context identity 稳定而新 operation 换 trace，编译期反例禁止退回
signal-only fetcher。定向 4 files / 35 tests 全绿；完整 `pnpm verify` 首次按已知 `ENV-12` 在 sandbox 的 `check:nul` 命中
`spawnSync git EPERM`，随后在授权环境原命令未跳项全绿：74 files passed、1 skipped，853 tests passed、1 skipped，
docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web production build 通过。本轮未 commit/push。

### 2026-09-01 | #232 Auth session-epoch consumer、route guard 与内存隔离本地闭环

**判定中心与页面接线**：新增 Auth feature 的冻结判别联合与纯 reducer，覆盖 booting、anonymous、authenticated、login
transitioning/unknown、logout pending、external stale 与 fatal；闭集外 state、非法迁移和畸形 `auth/me` 一律收敛到零业务动作
fatal。`features/auth/api.ts` 独占 auth/me、dev-login、logout endpoint definition，lifecycle/reconcile 只消费 #259 的精确
capability wrapper；`/`、`/login`、Projects 子树 `AuthGate` 与 logout controller 接入同一状态机。`next` 只接受单 `/` 开头的站内
path/query，拒绝 external/protocol-relative/scheme/backslash/control/fragment 后固定回 `/projects`；已认证访问 login 不显示热切换
表单。

**隔离与 unknown settlement**：controller 位于 generation-keyed QueryClientProvider 外、共享同一 session owner；coordinator
写 transitioning 后立即遮罩/stop-admit，并同步快照可注销的 L1 checkpoint consumer，等待 checkpoint 后才清 feature/L2 memory、
Zustand 并轮换全新 QueryClient identity。checkpoint 失败仍完成内存隔离，随后 fail loud；旧 client 的 observer/mutation callback
只能污染永久退休 identity。login 无论 409、响应 unknown 或成功都只以同 transition 内一次 `auth/me` 收敛，unknown 恢复不重放
credentials；logout unknown 保留同 `epoch_id`，继续退出才重放无 body logout；普通 JSON/SSE 握手观察到 session expired 时同步等待
同一 logout 类隔离。外部 tab transitioning 只清理不发 auth HTTP，settled 且清理成功后只 hard reload；focus/pageshow 回读可补偿
漏失事件。

**证据与边界**：新增 7 个 Auth suite 共 57 项定向 normal/counterexample，覆盖凭证失败/409/unknown、双击、双 realm 单 owner、
刷新落在 transitioning、logout pending、session expiry、L1 失败、旧 query/mutation、漏事件、fatal、redirect 与组件动作；真实 Next
rewrite 扩展为 login 双 cookie → auth/me 200 → logout 双清 → auth/me 401，授权环境原命令 1 项通过。Next 16.3.2 production build
通过；真实 Chromium 等待 hydration 后检查 1440×900 与 390×844，最终登录表单无重叠、截断或横向溢出，临时 fixture、浏览器和
截图均已关闭/清理。排查同时确认 production rewrite 在 build 时冻结，稳定规避登记为 `ENV-18`。完整 `pnpm verify` 的最终结果见
授权环境原命令未跳项全绿：81 files passed、1 skipped，910 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint
全部通过；本轮不实现 #233–#235 Project UI、完整 Editor/L2 controller 或生产认证，不 commit/push、不改远端 issue 状态。

### 2026-09-01 | #232 关闭后 review：canonical redirect 与跨 epoch cleanup 根因收口

**真实性、历史与根因**：三条 review 均为真实缺陷，修复前新增反例稳定得到 3 files / 6 failures：dot-segment 可把已通过原始
检查的 `next` 规范化成 `//evil.example`；第二个外部 epoch 会在首轮 L1 checkpoint pending 时并发启动 cleanup 并提前 reload；
descendant passive effect 先于 Provider effect 执行时注册调用被静默丢弃。三处精确代码均由 `d1f206b` 首次引入，未发生同一行
反复修补；但 redirect 是 `95a13fe` 已修过的 canonical API path 边界问题的概念复发，说明根因是安全白名单只约束输入表示而未约束
最终交付表示。cleanup 则把“同 epoch 去重”误当成了共享资源串行化，延续了此前多次暴露的异步 continuation ownership 类风险；
Provider 根因是错误依赖 React 父子 effect 的碰巧顺序，没有为跨 lifecycle owner 的注册建立持久台账。

**根因级修复**：redirect 由同一安全形状谓词依次约束原始输入、解码表示和 URL canonical pathname，最终返回值始终保持单 `/`
站内 path。Auth controller 在 per-epoch 去重之外增加 realm 内单一 isolation tail；首轮仍同步进入 checkpoint 以封住 unmount 窗口，
后续 epoch 无论前轮成功或失败都等待其完整收敛，reload 只能等待对应队列节点。Auth Provider 改为持有独立于 controller effect 的
checkpoint/memory 注册台账：controller 尚未建立时先缓冲，建立或替换后统一绑定，consumer/controller 任一侧 teardown 都幂等解除
当前 binding。既有真相源已经明确这些不变量，本轮不改变范围、架构、公开接口、状态机、数据模型或错误码。

**反例与验证**：新增 raw/encoded dot-segment protocol-relative 输入、最终输出不变量、双 realm 连续 logout→login 且首轮 checkpoint
受控 pending、最大并发 checkpoint=1/reload 围栏，以及 descendant-before-provider 注册与注销证据。Auth 定向 7 files / 65 tests
全绿；完整 `pnpm verify` 首次按已知 `ENV-12` 在 sandbox 的 `check:nul` 命中 `spawnSync git EPERM`，随后在授权环境原命令未跳项
全绿：81 files passed、1 skipped，918 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web
production build 通过。本轮未 commit/push，未改远端 issue 状态。

### 2026-09-01 | #234 Project same-key create 与 unknown settlement 本地闭环

**主要不变量与出站边界**：Projects feature 新增 typed `POST /api/v1/projects`，从 shared
`ProjectCreateRequestSchema` 精确裁出 `title/template_id/guidance_level/auto_advance` 四字段 strict schema，固定 CSRF 与
`project.create:<uuidv7>` 幂等身份，并以 strict `ProjectResource` 校验成功资源。`monthly_cost_limit_microunits` 继续省略并使用服务端
默认值；`model_preferences/style_config/tenant_id/user_id` 与其它伪造字段在 fetch 前拒绝。Project list cache 只新增
`qk.projects()` exact invalidation，不写 optimistic row，也不由 create feature 承担 route effect。

**冻结 operation 与表单门禁**：新增 `useProjectCreate` 判别联合与四字段表单；首次合法提交同步冻结规范化 body、key 与 trace，
pending 双击加入同一 Promise。网络 unknown、`request.idempotency_in_progress` 与 retryable `gitea.unavailable` 锁住表单，只允许
“继续创建”复用同一 operation object；`project.title_conflict/template.not_found` 保留原表单且未编辑时拒绝再发，任一字段真实变更后
才建立新 key/trace。只有 exact ProjectResource success/same-key replay 进入 `succeeded` 并失效/refetch list；列表刷新异常作为
`refreshError` 单独暴露，不把已知 create 成功降级为 unknown。响应 Project ID 留给 #235 Hub 做精确 inspiration 导航，本项没有按标题
猜测成功、客户端 Project ID、阶段推进、PATCH/delete/restore 或 advanced settings。

**证据与验证**：新增 endpoint/controller/form 3 files / 13 tests，覆盖五种 shared template、三种 guidance、四字段/内部字段负向、
double-click、network/processing/Gitea same-key、title/template 编辑后新 key、非法表单零 identity、零 optimistic row、精确成功 ID 与
安全错误短编号；既有真实 Hono Projects API suite 105/105 通过。Next 16.3.2 production build 通过；一次性预览路由经真实 Chromium
在 1440×900 与 390×844 检查，无裁切、重叠或横向溢出，预览与截图已清理。完整 `pnpm verify` 首次按已知 `ENV-12` 在 sandbox 的
`check:nul` 命中 `spawnSync git EPERM`，随后在授权环境原命令未跳项全绿：84 files passed、1 skipped，931 tests passed、1 skipped，
docs/NUL/Prettier/TypeScript/ESLint 全部通过。本轮依既有 spec 实现，未改变范围、架构、接口、状态机、数据模型或错误码，未
commit/push，未改远端 Issue 状态。

### 2026-09-01 | #234 review：Project create 终态、离线 mutation 与刷新错误根因收口

**真实性、历史与根因**：三条 review 均为真实缺陷。精确前端代码都由 `8620c26` 首次引入，没有发生同一行反复修补；但问题族并非
首次出现：Project 跨存储创建先后经 `14bcbf3` 的 final 失败孤儿仓补偿、`4bccc7a` 的持久化 operation identity 与 `b732d36` 的
poisoned `failed_retryable` 精确恢复收口，前端却把没有终态证据的 `system.unknown` 压扁成可换 key 的普通失败；Query 生命周期也已在
`eae3445` 收紧 retry ownership，本次仍只测试 `retry:false` 的调用次数，没有覆盖 TanStack 默认离线 pause/reconnect 首次执行。
`invalidateQueries` 则直接沿用默认吞掉 active refetch rejection 的库语义，使既有 `refreshError` 状态失去真实输入。

**根因级修复与边界**：Project create 对 `system.unknown` 保守进入既有 `settlement_pending`，冻结原 body/key/trace，由 same-key
replay/reclaim 裁决；现有错误封套不暴露 retryable/final，因此没有新增 API 字段或错误码来扩大跨层范围。QueryClient 全局 mutation
policy 固定 `retry:false + networkMode:"always"`，离线也立即执行并由 feature owner 结算，不再把首次 POST 留给 owner 卸载后的重连；
所有 cache invalidation 基元统一传 `throwOnError:true`，让需要区分主操作成功与权威刷新失败的 controller 得到 rejection。前端真相源
同步明确这三项既有不变量，并登记 `WEB-10/WEB-11`，避免后续 mutation/cache feature 再依赖危险默认值。未新增产品功能、路由、数据
模型或状态 kind；把 retryability 加进错误 envelope 虽能区分 final 500，但会改变共享 API，本轮判为不必要范围膨胀而未采用。

**反例与验证**：新增 `system.unknown` same-key、离线提交→unmount→reconnect 零续发、全局 offline mutation 非 paused、真实 active
QueryObserver refetch rejection，以及 create success 后独立 `refreshError` 反例；定向 2 files / 19 tests 全绿。完整 `pnpm verify` 首次按
既有 `ENV-12` 在 sandbox 的 `check:nul` 命中 `spawnSync git EPERM`，授权环境重跑后只发现并修正两处 Prettier 排版，最终原命令无跳项
全绿：84 files passed、1 skipped，936 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web
production build 通过。本轮未 commit/push，未改远端 Issue 状态。

### 2026-09-02 | #235 Projects Hub 本地闭环

**页面装配与唯一导航证据**：新增受既有 Projects `AuthGate` 保护的 `/projects` 页面，把 #233 权威 cursor list、#234 四字段 create
controller、通用 loading/empty/error presentation 与当前 session logout 组合为同一 Hub。初始列表错误不封死创建表单；空态只把焦点
交给真实创建面板；已有数据时后台刷新/下一页失败保留权威项目行并只给对应 owner 一个显式重试入口。项目卡按 shared status
presentation 显示阶段，直接使用响应/列表中的 project ID 生成 inspiration URL。create 只有进入 exact `succeeded` 后才导航一次；即使
list refetch 写入独立 `refreshError`，仍只使用 create 响应 ID，不按标题或列表观察猜测结果。

**范围与交接**：页面只暴露 fixed 20 cursor 的“加载更多”和 title/template/guidance/auto_advance 四字段，不新增 status filter、可变
page size、optimistic row、Project PATCH/delete/restore、Settings、成本/模型/风格设置或隐藏阶段入口。实现直接消费既有 hooks 与错误/
状态基元，没有复制 fetch、cache、幂等或 auth 判定中心，也未改变范围、架构、接口、状态机、数据模型或错误码。#161 四个叶子现已在
本地闭环，`M1.C.03` 标为完成；下游 #160 Workspace Shell 可直接继承精确 `/projects/{id}/inspiration` 入口。

**证据与清理**：新增 `projects-hub` 页面级 suite 6 项，覆盖 loading/empty/error、范围外控件缺席、精确项目链接、load-more、保留已加载
行的分页失败与 refresh-error success navigation；与 Project list/create 定向合跑 4 files / 31 tests 全绿。完整 `pnpm verify` 在授权环境
无跳项全绿：85 files passed、1 skipped，942 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2
production build 注册 `/projects` 并通过。一次性 fixture 经真实 Chromium 检查 1440×900；移动端用 CDP 强制真实 390px CSS viewport
并捕获 390×1757 整页，`innerWidth/clientWidth/scrollWidth/bodyScrollWidth` 均为 390，无裁切、重叠或横向溢出。临时路由、截图、浏览器
profile、捕获脚本和进程均已清理；本轮未 commit/push，未改远端 Issue 状态。

### 2026-09-02 | #235 review：补丁完整性与 Project create canonical identity 根因收口

**真实性、历史与根因**：两条 review 均成立。Projects Hub 的四个新增文件真实存在且此前测试、build、Chromium 渲染均能读取，
但仍为 Git untracked，故干净检出只应用 tracked diff 后 `/projects` 仍缺 page；这与 #103 Valkey 新文件曾发生的交付事故完全同类，
根因是只验证运行工作树而未验证 patch 边界。known failure 问题由 `8620c26` 首次引入，精确代码未反复修补；但它延续了 raw 表示与
canonical 语义身份混淆的问题族：controller 在首次 raw edit 时丢掉已规范化 operation，又在比较前分配新 key/trace，使标题 trim 等价
或字段改后还原仍能作为“新意图”重发。两个反例在修复前稳定得到 1 file / 2 failures，均观察到第二次 `execute`。

**根因级修复与范围**：四个 #235 文件已显式进入 Git 索引，`git diff HEAD --name-status` 均报告 `A`；常驻仓库工作流新增补丁完整性
门禁，要求逐项归属 untracked 并证明预期新增产物进入 `HEAD` diff，避免再用测试/构建全绿替代交付集合检查。Project create 的 editing
状态现在保留 known-failure canonical operation/error；每次编辑先按 shared schema 规范化并与冻结 body 比较，等价时立即保持
`known_failure`，提交边界也只在 canonical body 真实不同后才分配 identity。前端真相源澄清该既有语义，并登记 `WEB-12` 的统一顺序：
先 canonicalize、再比较、最后分配 identity。本轮没有新增 route/产品能力、公开 API、state kind、后端字段、数据模型或错误码；为此
扩展全局 mutation 框架或后端幂等协议均属不必要范围膨胀，未采用。

**验证**：新增 trim 等价与改后还原反例，并在真实表单交互中证明冲突后追加空格仍保留错误且禁用提交；Project controller/form/Hub、
list 与 Query policy 定向 5 files / 42 tests 全绿。完整 `pnpm verify` 在 sandbox 首次按 `ENV-12` 命中 `spawnSync git EPERM`；授权环境
首轮捕获并修正一条测试冗余条件 lint，最终原命令无跳项全绿：85 files passed、1 skipped，944 tests passed、1 skipped，
docs/NUL/Prettier/TypeScript/ESLint 全部通过。本轮未 commit/push，未改远端 Issue 状态。

**补充 production build**：`pnpm --filter @narrative-maestro/web build` 通过，Next 16.3.2 route table 明确包含 `/projects`。

### 2026-09-02 | #235 验收补证：真实 Projects 全链与 Next readiness 根因收口

**验收缺口与根因**：严格复核 #235 时确认 Hub/Page/Auth/List/Create 的分层实现与 42 项直接测试均正确，但原 Issue 明示的
`anonymous → login → auth/me → empty/list → create → workspace entry` 真实 rewrite 最短链没有单一可执行证据。同期复跑既有
rewrite suite，sandbox 首先因 `listen EPERM` 未进入业务；授权环境随后在首个 login fetch 得到 `UND_ERR_SOCKET`。旧 helper 只要观察到
`Local:` / `Ready in` 任一 CLI 日志就当作应用就绪，没有验证 config/rewrite handlers 与 dev lock 已可服务；改用应用级
probe 后进一步暴露已有开发服务器持有默认 `.next/dev/lock`。精确 helper 由 `96fcec8` 首次引入，未反复修同一行，但属于“启动迹象
不等于真实 health”问题族。

**根因级修复与全链证据**：真实 Next 测试改用 `--port 0` 消除 reserve→release→rebind 竞态，每个实例通过受限
`NM_WEB_TEST_DIST_DIR=.next/rewrite-tests/<safe-leaf>` 获得独立 distDir，从而不杀、不复用开发者正在运行的 Next。日志只用于发现 OS
分配的 origin；测试持续请求穿过真实 rewrite 的 fixture-only marker，只有精确 200 + marker 才开放后续动作，spawn/exit/timeout
均带最后日志 fail loud。teardown 按应用 owner → Next → upstream 顺序对隔离 distDir、timer、React tree、Auth coordinator 与
QueryClient 全部尝试收敛，同时保留主失败与 cleanup failure。可复用判据登记为 `ENV-19`。

同一真实 Next/upstream 下新增 production-equivalent React 集成链：真实 `ProjectsLayout/ProjectsPage`、Auth controller、session
QueryClient owner、`AuthGate`、`useProjectList/useProjectCreate` 与 Hub 全部参与；唯一替身是只记录 URL 的内存 App Router。fetch bridge 拒绝非相对 `/api/*`，维护
HttpOnly 等价 cookie jar 并让全部 auth/list/create/CSRF 请求实际穿过 Next rewrite。测试证明 anonymous 阶段零 Project 请求，登录后
得到 empty；deferred create pending 时 URL 仍为 `/projects`、零 optimistic row；出站携带 session/CSRF/trace、`project.create:*` 与
精确四字段 body；释放成功后先权威 refetch，再只按 response ID push 一次。随后销毁 Auth/Query owner 并 fresh remount，GET list 只
渲染同一项目一行。

**范围与验证**：没有新增 Playwright/CDP 基础设施、生产 fetch/auth/query 分支或临时 `/inspiration` 页面；#235 只验证精确 URL，#160
继续拥有 WorkspaceShell。测试专用 distDir 只允许 development phase 的安全叶子；production phase 误带变量直接 fail loud，未设置时
production Next config 完全保持原路径。真实 rewrite/config + Hub/Auth/List/Create 定向
7 files / 58 tests 全绿；授权环境完整 `pnpm verify` 无跳项全绿：85 files passed、1 skipped，946 tests passed、1 skipped，
docs/NUL/Prettier/TypeScript/ESLint 全部通过。Web production build 通过并注册 `/projects`；所有 rewrite-test distDir、子进程、socket、
timer 与测试全局均已清理。页面布局未改变，沿用上一条记录的 Chromium 1440×900 与真 390px actual-render 证据。本轮未
commit/push，未改远端 Issue 状态。

### 2026-09-02 | #161 验收 review：Project 日期时区与 rewrite response settlement 根因收口

**真实性、历史与根因**：两条 review 均成立。Project 卡片由 `872a6b7` 首次引入，直接截取 ISO 前十位会把 wire 的 UTC / 原 offset
日历字段冒充用户日历；现有 `08:30Z/00:00Z` fixture 都避开日界。精确代码未反复修，但与 `252cd26` 已修过的 `period_month` UTC
错桶属于同一概念复发。deferred Project response 由 `d371840` 首次引入，`finish/close` listener 注册前若连接已关闭，事件不会重放，
Promise 永不结算；`writeHead/end` 同步异常还会越过 cleanup。该位置同样未反复修，但属于既有 `WEB-05` Response lifecycle 的
lost-wakeup 问题族。

**根因级修复与范围**：Projects Hub 从 authenticated `auth/me.user.timezone` 显式向 view/list/card 传递 IANA timezone，并用
`Intl.DateTimeFormat(...).formatToParts()` 投影稳定 `YYYY.MM.DD`；原始 instant 继续保留在 `time[dateTime]`，历史脏 timezone 仅回退
数据库既有默认 `Asia/Shanghai`。外层先完成 auth admission，只有 authenticated 内层才建立 Project query/create hooks。fixture 在
deferred route 入口、request body I/O 前登记 response；单一 `sendFixtureResponse` operation 区分“destroyed/不可再写”与
“closed/writableFinished/已结算”，使用“终态快照 → 订阅 finish/close/error → 复检”，发送异常先 destroy、再等待异步 close；cleanup
先卸载 UI 停止 admission，再用 1 秒 watchdog 有界等待且继续聚合后续清理。前端真相源、`WEB-05` 与新增 `WEB-13` 已同步。未改公开 API、DTO、产品状态机、数据
模型或错误码；未引入 Phase 2 全局 i18n/formatter、收紧 Auth schema、修改生产 HTTP 或建设通用多响应 fixture 状态机，这些均判为
不必要范围膨胀。

**反例与验证**：Hub suite 7/7 覆盖同一 instant 的 `Z/+08:00`、`Asia/Shanghai` / `America/New_York` 正负跨日、脏 timezone fallback 与
原始 `dateTime`；response settlement 5 项覆盖 `closed`、`destroyed-before-close`、`writableFinished`、close 早于 complete 及
`writeHead` 异常后异步 close。真实 Next rewrite suite 在授权环境 7/7，通过 `16:30Z + auth/me Asia/Shanghai → 次日` 证明 session
wiring，并完成 React/Next/upstream teardown；首次沙箱运行只命中已知 `listen EPERM`，未进入业务。完整 `pnpm verify` 在授权环境
无跳项全绿：85 files passed、1 skipped，952 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。本轮未
commit/push，未改远端 Issue 状态。Next 16.3.2 production build 通过，route table 保持 `/projects`。

### 2026-09-02 | #235 review：Project 标题 trim 后长度契约收口

**根因与修复**：Project create 标题的 shared schema 与 API 真相源均按 trim 后 1–80 字符校验，但浏览器输入额外声明
`maxlength=80`，会先按 raw 值截断带首尾空格的合法 80 字正文。表单已移除该 raw 长度门槛，继续由同一 shared schema 控制按钮并在
controller 提交边界生成 trim 后 canonical body；trim 后超长仍被拒绝，未改变 API、DTO、状态机、数据模型或错误码。

**反例与验证**：新增真实表单 paste 回归，输入“首尾各一个空格 + 80 字正文”时同时证明 DOM 保留完整 82 字符、创建按钮启用、
executor 只收到 80 字 canonical title；修复前稳定因 `maxlength=80` 失败。Project create form/controller/API 定向 3 files / 19 tests
全绿。完整 `pnpm verify` 在 sandbox 首次按既有环境限制命中 `spawnSync git EPERM`，授权环境原命令无跳项全绿：85 files passed、
1 skipped，953 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。Next 16.3.2 Web production build 通过，route
table 保持 `/projects`；真实 Chromium 1280×900 临时预览确认输入 DOM 无 raw maxlength 且布局正常，临时路由、截图、隔离 distDir 与
浏览器进程均已清理。本轮未 commit/push，未改远端 Issue 状态。

### 2026-09-02 | #158 M1.C.02 前端数据边界父 tracker 验收完成

**依赖与发布闭环**：GitHub 原生子项精确为 #164 Transport、#173 Query/cache、#170 SSE parser、#190 Writer reducer 与 #191
Presentation，5/5 均以 `completed` 关闭且无遗留 blocked-by；各叶子的 normal/counterexample/ownership 证据已分别归档，并经
PR #262/#266/#268 发布到 `main`。#241 是下游 Writer consumer，#189 是明确非范围安全专题，均不阻塞本 tracker；父 #157 继续保持
open，不因本项完成而连带关闭。

**跨边界复核**：全 Web 扫描确认 feature/component 无裸 `fetch` 或手写 `queryKey: [...]`，唯一 fetch 位于统一 transport，query identity
只由 `qk` 工厂生成；SSE JSON/framing 只在 `api/sse.ts`，parser 与 reducer 均不 import QueryClient/router/store 或执行网络副作用。
真实 Next rewrite 证据覆盖 login Set-Cookie、CSRF、JSON success/error、Writer 首个非终态 SSE、abort 后 durable refetch、同源
`/api/*` 与零 CORS 依赖；query、mutation、CSRF replay、Writer unknown 四类 retry/settlement owner 均有会变红的负断言。

**最终验收与同步**：本轮定向复验 16 files / 200 tests 全绿；完整 `pnpm verify` 无跳项全绿：85 files passed、1 skipped，953 tests
passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过；Next 16.3.2 Web production build 通过。远程 `main` `58860f9` 的 CI
run `33619347699` 为 completed/success，覆盖完整 verify、integration、API/Web build、依赖审计、migration/PG/Valkey/runtime 与图表
门禁。`M1.C.02` 已在实施计划标为完成；未改变接口、状态机、数据模型、错误码或既有非范围。

### 2026-09-02 | #160 项目工作台外壳与阶段导航实现完成（待发布验收）

**范围与判定中心**：按已冻结的 M1.C.04 单一叶节点直接实现，未拆新 Issue，也未改变前端/API 真相源。新增动态
`/projects/[projectId]` layout、默认 Inspiration server redirect，以及 Inspiration/Outline/Rules/Chapters 四个只承载 Shell 的 route
anchor；anchor 无 query、mutation 或业务动作，Director/Outline/Rules/Chapter Index/Detail 仍分别归 #220/#226/#231/#238/#239。
Settings、Knowledge Graph、Import Analysis、Stylist 与未知 route 均未注册，也没有 catch-all；Project PATCH、阶段 mutation、业务表单和
Chapter Detail 均未抢跑。

**权威数据与 UI 边界**：Workspace detail GET 复用 shared `ProjectResourceSchema`、统一 JSON transport 与 `qk.project(projectId)`；请求只从
完整 query key 重建，同一 Query.fetch 的 pre-response retry 复用 trace，新 refetch 才换 trace。URL UUID 先规范为 lowercase，响应 ID
必须与 canonical URL/query identity 精确相等，否则拒绝入 cache。切项目 pending/404、已有 cache 的 background refetch error、abort 后
迟到响应均不发布旧资源。只有 exact success 才向只读 Project context 挂载导航和 child；404/401/contract/error 分别稳定收敛，401
仍交唯一 Auth owner 隔离 session。Zustand 继续只存 sidebar/dialog/tab 等 UI；顶部最近保存/生成由 Shell-owned UI-only publisher 接收
子页展示投影，route/project 改变同步隐藏旧 registration，unmount cleanup 按 registration identity 撤销，不覆盖服务端项目阶段。

**导航、状态与反例**：四项 runtime allowlist 及 nav item 均冻结，伪造 `push("settings")` 不能扩展闭集。active module 只由 URL 决定，
顶部阶段只由 API `ProjectResource.status` 经共享 presentation 映射；8 个合法 status × Chapters/Rules/Inspiration 交叉 fixture 证明 route
变化不改阶段、status 变化不改四个 href，OUTLINE 下进入 Rules/Chapters 仍显示“大纲规划”且代码无阶段写入口。Chapters matcher 只接受
index 或单个合法 chapter UUID，跨项目、near-miss、额外 segment 与隐藏路径均不挂 child。收起侧栏后链接仍有独立 accessible name，
toggle 提供 `aria-controls/aria-expanded`；移动端无论 sidebar UI 值如何都显示四项导航。

**验证与实际渲染**：Project/query/Shell/route/source 直接 suite 4 files / 23 tests、相关 query/list/Hub/store 回归合计 9 files / 66 tests
全绿；授权环境真实 Next rewrite suite 7/7，证明 `/inspiration` 为真实 200 route、默认 redirect 指向 canonical URL、四个隐藏 URL 为 HTTP
404，并贯通 anonymous→login→create→detail GET→Shell 标题/服务端阶段。完整 `pnpm verify` 无跳项全绿：88 files passed、1 skipped，
974 tests passed、1 skipped，docs/NUL/Prettier/TypeScript/ESLint 全部通过。Next 16.3.2 production build 通过，route table 仅新增 Workspace
base 与四个可见 anchor。真实 Chrome CDP 在 1440×900 展开/收起及 390×844（`innerWidth/clientWidth/documentScrollWidth/bodyScrollWidth`
均为 390）渲染 80 字 CJK 标题、长活动状态与业务 child；标题 `clientWidth=scrollWidth`，sidebar/workspace、header/activity、activity/main
三组相交面积均为 0，四个移动导航 target 高 48px且唯一 `aria-current`。临时 preview、截图、Chrome profile、隔离 Next distDir 与进程均已
清理。本轮未 commit/push，未修改远端 Issue 状态；实施计划 checkbox 留待合并后的正式验收关闭。

### 2026-09-03 | #160 review：稳定加载壳层与短视口导航根因收口

**真实性、历史与根因**：两条 review 均成立，且都属于既有 M1.C.04。前端契约早已要求 loading 使用稳定尺寸 skeleton、不得让导航或
主区跳动；旧实现却在 Project query pending 时从双栏 Shell 早退为全屏 `WorkspaceStatePage`，并由测试错误固化“loading 不挂 nav”。
短视口侧栏同时采用 sticky `100dvh + overflow:hidden`，flex 导航没有 `min-height:0` 或纵向 overflow owner；真实旧布局在 844×390
已裁掉 footer 与末项 focus 装饰，默认字体下第四个链接本体仅勉强可见，更短窗口或文字放大即不可达。相关 TSX、CSS 与错误测试均只由
`0b2e908` 首次引入，Git history/blame 没有反复修补记录；共同根因是首版验收只覆盖成功稳态、1440×900 与 390×844，遗漏状态转换和
高度轴，而不是旧补丁再次回归。

**根因级修复与范围**：新增 loading/ready 判别的单一 `WorkspaceShellScaffold`，Boundary 两态复用同一 shell/sidebar/topbar/activity/main
节点；pending 只渲染 inert skeleton，零 link/button，不发布 Project context 或业务 child，exact success 才挂真实导航与 child。
骨架按真实文字行高校准，main 与 Shell-owned module mount 共用 desktop 22rem / mobile 16rem 的首屏高度下界，避免短 child 改变 document
scrollbar。侧栏保留横向裁切，由可收缩 `moduleNavigation` 独占 `overflow-y:auto`，header/footer 固定可见。404/401/error、query cache、
路由/API/状态机/数据模型/错误码与 Phase 2 移动工作台均未改；重做断点、全局 scrollbar gutter 或其它页面响应式被判为不必要范围膨胀。
可复用规避已登记 `WEB-14`，无需改已正确的产品真相源。

**反例与验收**：旧实现上的两个新增反例稳定得到 1 file / 2 failures；修复后 Shell/Project 定向 2 files / 19 tests 全绿，覆盖
pending→ready frame node identity、折叠态、context/child fail-closed、无伪交互、滚动 owner 与 main/module baseline 同步。真实 Chrome
CDP 用 production-like `WorkspaceModuleMount` 验证 844×390 两态 shell/clientWidth/main 几何完全一致，topbar 仅 0.016px 栅格差；
844×320 的 nav `clientHeight=154 / scrollHeight=321 / finalScrollTop=167`，末项滚后完整位于 nav 内且 footer 完整可见。精确 390×844
两态 main 宽高不变、Y 仅 0.125px 字体栅格差，移动 2×2 导航完整。完整 `pnpm verify` 在沙箱按已知 `ENV-12` 命中
`spawnSync git EPERM` 后于授权环境无跳项全绿：88 files passed、1 skipped，977 tests passed、1 skipped；Next 16.3.2 production build
通过且 route table 无临时入口。临时 fixture、Chrome profile、截图、隔离 distDir 与进程均已清理；本轮未 commit/push，未改远端 Issue。

### 2026-09-03 | push CI 新披露 fast-uri 高危公告根因收口

**触发与历史**：Workspace 修复提交 `7a9cc7b` 推送后，CI run `33699690567` 的质量、构建、迁移与图表 jobs 全绿，依赖审计单独因
`fast-uri@3.1.5` 命中 4 条 HIGH 公告失败。四条 GHSA 于 2026-09-02 15:41–15:44 UTC 进入 GitHub Advisory Database，晚于前一轮
`0b2e908` 成功 CI，故不是本次 UI diff 引入。历史复核发现同一 Ajv 子链已在 2026-07-26 与 2026-08-19 分别把 exact override 从
3.1.4 升至 3.1.5；上游 URI 规范化连续修洞是外因，把安全下限写成 exact 版本上限、阻止常规 lock refresh 接收兼容的 3.x 补丁，是本地
反复处置的治理根因。

**最小根治与范围**：GitHub 四条 advisory 与 fast-uri `v3.1.6` release 均确认 3.1.6 是 v3 共同首个安全版本；Ajv 8.20.0 原约束
`^3.0.1` 与之兼容。仅把既有父级限定 override 改为 `ajv@8>fast-uri: ^3.1.6`，锁文件精确落在 3.1.6 及其官方 integrity：既保留安全
下限与可复现构建，也不放开 v4。未升级 Ajv/commitlint、未修改其它 override、应用代码、接口、状态机、数据模型或运行时依赖；可复用规则
登记为 `CI-02`，避免以后继续按单个公告盲升 exact 补丁。

**验证**：`pnpm why fast-uri --recursive` 证明全仓唯一版本为 3.1.6，且唯一链为 commitlint → Ajv → fast-uri；
`pnpm install --frozen-lockfile` 通过。使用 CI 同版且 SHA-256 校验一致的 osv-scanner 2.4.0 扫描 457 packages，仓库 severity gate 返回
CRITICAL/HIGH/MODERATE/LOW/NONE/UNKNOWN 全 0。完整 `pnpm verify` 继续为 88 files passed、1 skipped，977 tests passed、1 skipped；安全
补丁保持为独立后续提交，不改写已发布的 Workspace 修复提交。

### 2026-09-03 | #160 M1.C.04 远端发布验收完成

**发布闭环**：`dev` 的 Workspace 实现、review 根因修复与 fast-uri CI 安全补丁经 PR #272 以 merge commit `f3d86b5` 合入
`main`；PR head 精确为 `91f122d`，合并前状态为 `MERGEABLE/CLEAN`，pull_request CI run `33707463841` 四个 jobs 全绿。合并后的
main push CI run `33707747978` 再次完整通过 dependency audit、quality/integration/build、migration/PG/Valkey/runtime 与 diagrams。
Issue #160 已自动关闭并补交路由树、隐藏入口、状态矩阵、actual render 与目标分支 CI 证据。

**状态同步与边界**：`docs/implementation-plan.md` 的 M1.C.04 勾选为完成；本条只同步已发生的远端发布事实，不改前端/API 真相源、
应用代码、接口、状态机、数据模型或错误码。Director/Outline/Rules/Chapter 业务 Workbench 与 Phase 1 Settings 继续由既有下游任务承接，
没有因关闭 Shell 叶节点而提前完成父 Track C 或其它任务。

### 2026-11-30 | 修复依赖审计阻断

PR #315 的文档提交在原锁文件上触发 5 项 Critical 与 19 项 High，本地用 CI 固定版本的 osv-scanner 2.4.0 复现。按公告修复下限更新 Next.js、Zod 与传递依赖，锁定 Next.js 16.4.6、Zod 4.6.7、Vite 7.3.8。Vitest 的 Vite peer 改由工作区显式提供，冻结安装通过。

同版扫描器重新扫描 461 个包，原有门禁通过。Critical、High 与未分级条目均为 0，剩余 15 项 Moderate 和 1 项 Low 继续由日常依赖更新处理。 [首次审计结果](https://github.com/lyty1997/Narrative-Maestro/actions/runs/46391217696/job/141753840012)

### 2026-11-30 | 优化 Codex 项目指令

将根目录 [`AGENTS.md`](../../AGENTS.md) 中的五条新增草稿改为带触发条件的指令，覆盖前提核验、方案复用、外部查证、对照验证和可审计的失败处理。联网查证用于新选型、外部接口和版本相关行为。 [Codex 项目指令指南](https://learn.chatgpt.com/docs/agent-configuration/agents-md)、[GPT-6.2 提示词指南](https://developers.openai.com/api/docs/guides/latest-model#prompting-best-practices)

`pnpm check:docs` 和 `git diff --check` 通过。另核对设计确认条件与两个导航目标。

### 2026-11-30 | 明确常驻工程方法

在根目录 [`AGENTS.md`](../../AGENTS.md) 明写五项工程方法及其执行要求。开始设计或实现前先联网查证，消融固定其余条件后与基线比较，对抗审查用反例和失败路径检验关键假设。

`pnpm check:docs` 和 `git diff --check` 通过。核对了五项方法、设计确认条件与导航目标。

### 2026-11-30 | #217 Director 主会话历史分页与配对

在现有 `qk.directorMessages(projectId)` 上实现[分页查询](../../apps/web/src/features/director/use-director-history.ts)。每页固定 50 条，[GET](../../apps/web/src/features/director/api.ts) 携带上一页返回的游标，校验消息结构与分页回显后写入项目缓存。#218 可直接消费[只读历史索引](../../apps/web/src/features/director/history.ts)的 `messages`、`messageById` 和 `replyTarget`。相同 ID 的完整消息只保留一次，展示顺序为 `(sequence ASC, id ASC)`。回复先到时保留目标 ID，旧页到达后校验目标角色与任务再配对。字段冲突、错误目标或末页孤立回复均暴露完整性错误。

[查询与投影测试](../../tests/web/director-history.test.ts)覆盖首批 50 条、旧页重叠一条并补齐一条，最终依序得到 51 个唯一 ID。非法游标、跨列表游标和响应回显错误均保留已有页，刷新后可沿新游标恢复。仅在 Vitest 加载源码时移除 `task_id` 校验，错任务反例由绿转红。

[滚动容器](../../apps/web/src/features/director/history-viewport.tsx)在 DOM 更新前记录首个可见消息及偏移。[锚点测试](../../tests/web/director-history-viewport.test.ts)覆盖前插、同时尾部追加及切换项目。独立 Chrome fixture 前插 90 px 并在尾部追加 117 px，原生滚动锚定开启和关闭两组均保持原消息偏移 −13 px。聊天页面集成归 #220。

本地 Node 24.18.0 下，两份 Director 定向测试共 21 项通过。`pnpm verify` 通过，998 项通过、1 项按配置跳过；`pnpm --filter @narrative-maestro/web build` 通过。目标分支 CI 待提交推送后验证。

### 2026-11-30 | #217 历史分页评审复核

针对 TanStack Query 5.102.8，用真实 QueryClient 和受控 GET 复现了四项评审反馈。原实现的六个新增用例失败，覆盖同轮调用与刷新状态已渲染两种翻页丢失、旧回调跨项目、卸载后重建缓存、回环页写入缓存，以及旧投影错误遮住新的 404。[查询回归测试](../../tests/web/director-history.test.ts)

刷新和翻页按当前在途请求的方向调度。重复翻页共享同一个 Promise，刷新成功后读取最新游标。项目切换时，订阅 observer 在 effect 中更新 key，布局阶段已经可能触发下一次操作。命令绑定创建时的 client、项目和挂载周期，每次等待结束后重新核对归属。分页 GET 在写缓存前校验本次游标链。投影完整性单独记录，出现 404 时消费者可取得原始请求错误。[查询实现](../../apps/web/src/features/director/use-director-history.ts) · [游标与消息校验](../../apps/web/src/features/director/history.ts)

本轮新增 16 项回归用例，包括在途翻页被后台刷新接管后沿新游标补页、显式取消后零续发，以及会话轮换时旧客户端保持清空。Node 24.18.0 下，Director 历史与锚点、项目列表及查询键四份定向测试共 52 项通过。`pnpm verify` 通过，1014 项通过，手动启用的 DeepSeek smoke 跳过 1 项。Web 生产构建通过。远端 CI 待提交推送后验证。

### 2026-11-30 | #217 历史查询命令的生命周期

以真实 QueryClient 和受控 GET 复核第二轮评审。原有四份定向测试共 62 项通过，新增的五个复现用例在原实现上全部失败。一次启用 effect 发出三次刷新，第二次失效刷新提交后漏取新游标，子组件布局阶段调用新项目的两种命令都没有发出 GET，显式取消翻页后又发出一次首页 GET。[查询回归测试](../../tests/web/director-history.test.ts)

同一客户端和项目共用稳定命令引用，子组件在布局阶段发起的命令等待本次挂载。命令在调用时记录正在等待的实际请求和方向。替代刷新成功后才按新游标补页，显式取消时结束等待。交叉用例覆盖连续接管、手动更新缓存、StrictMode 重挂、布局阶段取消，以及缓存同步通知中加入新的刷新。[查询实现](../../apps/web/src/features/director/use-director-history.ts)

本轮新增 13 项回归。Node 24.18.0 下，四份定向测试按默认顺序和随机种子 217 各跑一次，两次均为 75 项通过。`pnpm verify` 通过，1027 项通过，1 项外部模型测试按配置跳过。Web 生产构建通过。改动位于本地工作树，远端 CI 待提交后验证。

### 2026-11-30 | #217 排队翻页取消、离线订阅与回复唯一性

将 21 个新增用例和原有测试用在 `514bff7` 的实现上，两份 Director 测试共 71 项，其中 14 项失败。真实 QueryClient 和受控 GET 显示，旧实现会在显式取消后沿独立刷新的游标补页，也会因旧投影无下一页而漏掉刷新刚产生的游标。最后一个订阅离开后，离线请求仍在重连时向旧项目发出 GET。两个不同回复引用同一 user 时，旧索引接受了这两条记录。[回归用例](../../tests/web/director-history.test.ts)

同项目的命令现在按缓存条目的网络提交或失败推进。应用 QueryClient 在显式取消命中条目时同步结束排队命令。在 fetch 通知与底层取消器就绪之间收到的取消，会在实际 GET 或离线暂停时生效。回归覆盖回滚通知中重新排队、网络已空闲但翻页尚未启动，以及取消只命中其他项目的对照。离线查询按实际订阅数释放，覆盖 fetch 同步通知内切项目和另一订阅稍后卸载两种时序。消息索引在按 ID 去重后校验回复目标唯一性，目标 user 仍在更早页时也能识别争用。[查询策略](../../apps/web/src/api/query-policy.ts) · [历史查询](../../apps/web/src/features/director/use-director-history.ts) · [消息索引](../../apps/web/src/features/director/history.ts)

Node 24.18.0 下，Director、项目列表、查询键与查询策略五份定向测试以随机种子 217 运行，105 项全部通过。本地 `pnpm verify` 通过，1048 项通过，1 项外部模型测试按配置跳过。Web 生产构建通过。

### 2026-12-01 | #217 查询启动、取消归属与任务消息唯一性

用上一轮工作树的三个实现文件和原版 query-core 5.102.8 运行本轮两份 Director 测试，91 项中有 18 项失败。受控 GET 复现了六条评审意见。额外交叉验证发现，在 observer 收到启动通知时取消并同栈重开，旧游标 GET 可以覆盖新首页。断网清除缓存时，外层命令已完成，底层请求仍挂起。[历史回归用例](../../tests/web/director-history.test.ts)

锁版本补丁先安装本次 retryer 再通知订阅者，已取消的请求直接结算；被接管的旧请求不能再把取消错误写入新请求状态。应用层保留显式取消时已登记的命令集合，每条命令等待自己取得的请求 Promise 并记录其方向。后台刷新、共享订阅、项目切换和会话轮换复用同一套请求身份。[依赖补丁](../../patches/@tanstack__query-core@5.102.8.patch) · [命令取消](../../apps/web/src/api/queued-query-requests.ts) · [历史查询](../../apps/web/src/features/director/use-director-history.ts)

历史投影在跨页按 ID 去重后，校验同一任务中 user 与 Director 各最多一条。若该任务的 user 已知且与回复声明的目标 ID 不同，当前页就能确认完整性错误。合法重叠和仍可能由更早页补齐的回复保持原有行为。[历史索引](../../apps/web/src/features/director/history.ts)

在两个空目录分别使用冻结锁文件离线安装，运行相同的最终应用代码和 91 项 Director 测试。原版依赖下 15 项失败，加上补丁后 91 项全部通过。另用 4 组取消与重开对照检查 modern / legacy 的 ESM 和 CommonJS 四个入口，16 项均通过。本地五份定向测试以种子 217 运行，125 项通过。`pnpm verify` 通过，1068 项通过、1 项可选外部模型测试跳过；Web 生产构建通过。

### 2026-12-01 | #217 订阅交接、静默取消与退避后的缓存回收

用同项目的两个真实 React 视图交接可复现命令丢失。新子组件已请求翻页，旧订阅退出却结束了它的等待。如果旧页正在传输，TanStack 还会在通知退订之前中止该 GET。命令现在由发起它的视图结算。交接期间，新视图登记对共享请求的使用，待显示数据的订阅接手后释放临时 observer。回归同时检查 GET 的游标、次数、信号和已提交页。[历史查询](../../apps/web/src/features/director/use-director-history.ts) · [命令取消](../../apps/web/src/api/queued-query-requests.ts)

独立静默取消后，旧依赖会清除请求 Promise，但保留 `fetching` 或 `paused`。另一个反例中，离线前已取消的重试会在退避到期时重新发布 `paused`，使无订阅的缓存无法回收。补丁在当前请求结算时同步其加载状态，在重试进入暂停前检查它是否已经结算。验证覆盖保留数据与失效标志、后继请求仍在途、未取消的重试在重连后成功，以及经过 `gcTime` 后缓存条目实际消失。[锁版本补丁](../../patches/@tanstack__query-core@5.102.8.patch) · [回归用例](../../tests/web/director-history.test.ts) · [TanStack 取消选项](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation#cancel-options)

React 19 的 Activity 或 Suspense 可以保留同一个组件实例并重新连接布局。用同一个 memo 子树验证了隐藏时保存的命令不会跨到重新显示后的布局，当前子组件仍可在布局中请求翻页。另行验证了旧回调不会推迟缓存回收，StrictMode 重放也只提交一次有效分页。[React Activity](https://react.dev/reference/react/Activity) · [React Suspense](https://react.dev/reference/react/Suspense)

固定随机种子 217 和同一组 122 项 Director 测试。本轮评审开始时的工作树有 23 项失败。只更新视图和命令代码，仍有 7 项失败。只更新依赖补丁，仍有 16 项失败。两处同时修复并用冻结锁文件离线安装后，122 项全部通过。缓存回收后恢复视图时，翻页沿首页返回的新游标推进。在条目创建或首屏启动通知中显式取消时，原命令均不续页。实际安装的 modern / legacy、ESM / CommonJS 四个依赖入口另有 28 项取消、重试和回收检查通过。包含项目列表、查询键与策略的五份定向测试 156 项全部通过，Web 生产构建通过。

Node 24.18.0 下运行全仓 `pnpm verify` 通过，1099 项测试通过，1 项可选外部模型测试按配置跳过。

### 2026-12-01 | #217 挂载刷新、命令结算、批量取消与回复顺序

在提交 `0bf0524` 上用真实 QueryClient 和受控 GET 复现四项评审意见。挂载时，自身布局发起的翻页在冷缓存中提前结束，在过期缓存中直接用了旧游标。现在命令可在布局阶段登记和保活已有请求，空闲时等数据订阅完成挂载检查，再读取游标。冷缓存和过期缓存都先请求首页，新鲜缓存直接翻页。[历史查询](../../apps/web/src/features/director/use-director-history.ts) · [TanStack 挂载刷新策略](https://tanstack.com/query/latest/docs/framework/react/reference/useQuery)

去重现在记录命令实际等待的请求，包括翻页所依赖的前置刷新。首个请求在成功或失败通知中触发后继请求时，两次调用分别等待各自的结果。无需发 GET 的末页命令在判定结束时立即退出队列，同一调用栈内的新翻页仍可等刷新打开新游标。[命令回归测试](../../tests/web/director-history.test.ts)

前缀取消先固定所有匹配条目的命令和请求，再发布回滚。重入命令遇到本批即将取消的请求时，等旧请求退出后再执行。仅交换 A、B 的缓存插入顺序，原实现的 8 个用例通过 4 个；只固定批量快照时通过 7 个，补齐旧请求的等待后 8 个均通过。两种顺序都覆盖 B 空闲、共享翻页、刷新接管和嵌套取消。[批量取消实现](../../apps/web/src/api/queued-query-requests.ts)

历史索引按 ID 找到目标用户消息后，校验回复的 `sequence` 严格大于目标。目标跨页补齐前仍可显示为未解析，补齐后遇到逆序或同序会报告 `invalid_target`。这项约束来自后端以用户消息为锚点推进 revision 的写入流程。[消息追加契约](../backend/data/data-model.md) · [历史索引](../../apps/web/src/features/director/history.ts)

用同一组 181 项定向测试、相同依赖和随机种子 217 验证。原提交有 16 项失败，修复后 181 项全部通过。Node 24.18.0 下全仓 `pnpm verify` 通过，1124 项测试通过，1 项可选外部模型测试按配置跳过。Web 生产构建通过。

### 2026-12-01 | #218 Director 单次发送意图的本地对账

一次发送冻结规范化的同步请求正文、client message ID 和幂等 key。`startDirectorTurn` 生成乐观用户行，`reduceDirectorTurn` 接收 GET、同步响应与已分类的请求结局。视图独立保留用户消息是否已落库，因此重试失败、结果未知和最终失败都能展示已有的权威用户行。#219 可消费首次配对的 `pair_confirmed` 和首次冲突的 `report_conflict`，显式继续对账仍使用同一份意图。[对账实现](../../apps/web/src/features/director/turn-reconciler.ts)

历史分页与同步响应共用消息索引检查完整信封、任务、回复目标和服务端顺序。同步响应还要匹配本次发送的身份及正文。同一页出现两个同 ID 异文时，#217 抛出的错误现在可交出该次查询的冻结快照，#218 据此保留最后一次有效配对和被拒的证据。聊天正文留在本地快照中。[消息索引](../../apps/web/src/features/director/message-index.ts) · [分页投影](../../apps/web/src/features/director/history.ts)

49 项新用例覆盖正常、重放、失败与证据交接，连同既有 Director 测试共 196 项通过。将四个 GET 快照、同步成功、可重试失败与未知结果做全排列，5,040 种次序均得到同一对权威消息，确认效果恰好一次。在同一套 44 项用例上分别移除正文比对、效果去重、未知终态保护及回复顺序检查，各出现 2、2、1、3 项失败。Node 24.18.0 本地 `pnpm verify` 通过，1,173 项测试通过，1 项可选外部模型用例按配置跳过。[验收用例](../../tests/web/director-turn-reconciler.test.ts)

### 2026-12-01 | #218 发送结果与权威消息证据的复核

新幂等 key 复用旧消息 ID 和正文时，服务端还会核对任务 ID。前端现在单独记录本次 key 的同步成功或明确拒绝。GET 仍可显示已落库的消息对。若拒绝先到，后续 GET 保留原错误码且不发确认效果；若 GET 先到，随后返回的拒绝会纠正推断出的发送状态。同一条严格同步响应即使只重放已有行，也会补记 key 的结局。[服务端任务校验](../../packages/core/src/services/director-service.ts) · [对账实现](../../apps/web/src/features/director/turn-reconciler.ts)

缺字段或错误 mode 的响应按原样保留在本地，首次收到时可触发 GET 对账。已通过校验的行和任务 ID 约束后续证据，完整 GET 或同 key 同步重放可以恢复。错位角色、矛盾任务或不同的明确结局仍会冻结并留下证据。发送和重放使用同一份小写 UUID 正文，覆盖 PostgreSQL 回读时的大小写差异。71 项 reducer 测试通过，包括 5,040 种事件排列。[回归测试](../../tests/web/director-turn-reconciler.test.ts) · [PostgreSQL UUID 表示](https://www.postgresql.org/docs/current/datatype-uuid.html)

挂载中移除历史条目后，旧实现的显式刷新会正常返回，GET 总数却停在首屏的 1 次。现在当前视图将数据订阅迁移到新条目，再发起或加入刷新。连续移除两次后，每次都能读回首页，并收到随后写入新条目的数据。会话轮换在清缓存前标记旧 client 已退休，因此同步清理回调也无法重建旧条目。[历史查询](../../apps/web/src/features/director/use-director-history.ts) · [会话轮换](../../apps/web/src/api/session-query-client.ts) · [查询回归测试](../../tests/web/director-history.test.ts)

三份 Director 定向测试共 225 项通过。Node 24.18.0 本地 `pnpm verify` 通过，1,203 项测试通过，1 项可选外部模型测试按配置跳过。Web 生产构建通过。

### 2026-12-01 | #219 Director 同步发送与有界对账

一次发送先规范化正文，再冻结 client message ID、`director.message.create` key 和 trace。同步成功只接受完整消息对；半响应、错误 mode、HTTP 断开与结果未知先读取历史。处理中与未知结果的窗口按立即、1、3、7、15 秒读取，30 秒截止；每次 replay 前先 GET，重放沿用原 key 和正文。截止后停止 timer，显式继续只重开原身份的窗口。[发送控制器](../../apps/web/src/features/director/turn-controller.ts) · [同步 API](../../apps/web/src/features/director/api.ts)

`director.turn_in_progress` 在权威历史读取后等待用户显式重试；只有完整历史能证明目标用户消息不在已读集合中，读取失败或还有更早页时保留乐观意图。明确最终拒绝先交给 reconciler，旧消息对不能覆盖拒绝。Gateway 和 `system.unknown` 可能对应不同的服务端幂等终态，前端保留原身份而不猜测。`turn_superseded` 并发读取项目和历史。[发送控制器测试](../../tests/web/director-turn-controller.test.ts)

对账读取先把已校验的消息证据交给 reconciler，再与项目缓存交接。已有 GET 尚在途时不取消共享请求：等待它结算后以同一 trace 重读，整条游标链验证成功且缓存未被其他写者改变时才提交。连续两次遇到竞争则停止并暴露缓存冲突，防止无界重读。session 轮换先通知在途操作退休并中止本地等待；即使退休通知出错，也先清理旧缓存和通知新 session。组件的项目切换或卸载须调用 controller 的 `dispose()`；HTTP 断开不调用服务端取消接口。[缓存适配](../../apps/web/src/features/director/turn-ports.ts) · [会话资源](../../apps/web/src/api/session-query-client.ts) · [真实查询和 HTTP 测试](../../tests/web/director-turn-ports.test.ts)

九份 Director、session 和查询策略定向测试以随机种子 219 运行，302 项通过。测试包括真实 QueryClient、挂载中的历史视图、同栈状态通知、缓存竞争、离线提交、迟到响应和 session 轮换。Node 22.22.0 下 `pnpm verify` 通过，1,242 项测试通过，1 项可选真实外部模型测试显式禁用并跳过；Web 生产构建通过。Chat 页面集成仍由 #220 负责，远端 CI 待提交推送后验证。

### 2026-12-01 | #219 失败对账的证据与资源交接

复现了评审提出的三个问题：同一 Gateway 错误码可能对应服务端可重试或最终失败；已成功的同步响应在历史 GET 失败后会被下一轮覆盖；项目对账 GET 失败时旧项目缓存仍被视为新鲜。发送控制器现在提供显式新 turn 命令，保留旧 key、trace 和错误；普通重试仍只重放原身份。在途操作和冲突状态不能被新 turn 覆盖。[前端契约](../frontend/m1-frontend-contract.md) · [发送控制器](../../apps/web/src/features/director/turn-controller.ts)

已验证的消息行保留在当前 session 的项目证据缓存中，历史视图合并证据与真实分页；完整历史本身损坏或两份证据冲突时仍报告完整性错误。只有成功提交且没有旧共享 GET 在途的分页包含对应行后，才能释放证据。历史读取失败或超时会失效分页缓存，显式刷新可恢复；连续新 turn 不会清空尚未解决的读取错误。[证据缓存](../../apps/web/src/features/director/history-evidence.ts) · [历史视图](../../apps/web/src/features/director/use-director-history.ts)

项目对账失败或超时会保存独立的未确认标志并失效项目缓存。已挂载工作台隐藏旧阶段并可重读；自动恢复先等待旧共享请求，较早结果不能清除较新的未确认标志。缓存条目移除重建时，本地订阅重新接手，最后一个视图离开后允许回收；session 轮换先退休订阅并禁止旧请求重开。[项目未确认标志](../../apps/web/src/api/project-reconciliation.ts) · [本地缓存订阅](../../apps/web/src/api/use-local-query-value.ts) · [对抗测试](../../tests/web/director-turn-ports.test.ts)

三条评审反例在修复前均失败，额外的证据条目和未确认标志条目移除重建反例也在原普通订阅实现上失败；修复后均通过。实际挂载历史视图和工作台覆盖失败、超时、旧请求迟到、缓存冲突、手动恢复、同步重入与 session 轮换。13 份受影响测试以随机种子 219 运行，共 354 项通过。Node 22.22.0 下完整 `pnpm verify` 通过，1,268 项测试通过，1 项真实外部模型 smoke 已显式禁用并跳过；Web 生产构建通过。尚未提交或推送，远端 CI 未验证。

### 2026-12-01 | 修复 #219 推送后的依赖审计阻断

提交 `5a5c3a2` 的 dev CI `46617858583` 中，代码检查、构建、迁移与图表任务通过；依赖审计因既有锁文件中的 `cross-spawn@7.0.6` 命中 [GHSA-ghv9-86vm-4v8m](https://github.com/moxystudio/node-cross-spawn/security/advisories/GHSA-ghv9-86vm-4v8m) 而失败，该提交未改动锁文件。ESLint 10 的版本约束允许 7.x 的安全版本，因此只对其 `cross-spawn` 子依赖设置 `^7.1.0`，锁文件解析到 `7.1.2`，其他依赖版本不变。

修复后 frozen install 与 OSV 严重度门禁通过，扫描仍报告 15 项中危和 1 项低危；Node 22.22.0 下完整 `pnpm verify` 为 1,268 项通过、1 项可选真实模型测试禁用并跳过。该漏洞和上游修复针对 Windows 命令执行，本地未在 Windows 上验证。

### 2026-12-01 | #219 对账改为累计质数秒

用户确认在 30 秒窗口内立即读取一次，随后在累计 2、3、5、7、11、13、17、19、23、29 秒读取；上一轮未结束时跳过错过的时点，截止后不启动新 GET 或 replay。窗口继续对账仍沿用原 key、client ID、正文与 trace。[前端契约](../frontend/m1-frontend-contract.md) · [发送控制器](../../apps/web/src/features/director/turn-controller.ts)

旧实现的反例包括：第 16 秒已落库的消息到 30 秒仍未被重读；事件循环恢复晚于截止后，定时器或 GET/POST 结果仍可能推进；迟到分页会继续请求下一页，迟到项目 GET 会写入阶段，等待 CSRF 刷新后还会发送 POST。现由窗口所有者统一检查截止，实际发请求、逐页读取和缓存提交前复用该检查；已确认消息仍保留，未完成的历史或项目刷新显式报错。共享 CSRF 等待者的其他操作不受过期回合影响。[传输边界](../../apps/web/src/api/client.ts) · [缓存适配](../../apps/web/src/features/director/turn-ports.ts)

控制器使用单调时间防止系统时钟回拨改变相对时点，并用墙钟覆盖部分浏览器休眠期间单调钟暂停；墙钟向前跳变可能使窗口保守地提前结束。[MDN 计时说明](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now) · [控制器测试](../../tests/web/director-turn-controller.test.ts) · [真实查询和 HTTP 测试](../../tests/web/director-turn-ports.test.ts)

反例先在修改前或缺少实际请求边界保护的中间版本上复现失败，修复后通过。Node 22.22.0 下 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，1,282 项测试通过、1 项可选真实模型测试跳过；Web 生产构建通过。远端 #219 的旧时间表尚未同步，本地新改动尚无对应远端 CI。

### 2026-12-01 | #219 重放与项目读取的证据归属

两条评审意见均已复现。共同问题是把某次尝试或缓存状态当成了原操作的结算证据：首次 POST 结果未知后，replay 的 CSRF、请求校验、项目可见性及本地准备错误只能说明此次尝试未获接纳；取消项目刷新则可能把缓存状态回滚为旧的 `success`。现在发送 owner 保留未结算标记，只有确认来自 Director 幂等区内的最终失败才结算旧 key；首次请求在入口被拒仍按已知失败处理。[发送控制器](../../apps/web/src/features/director/turn-controller.ts) · [服务端处理顺序](../backend/api/m1-api-contract.md)

项目查询统一在标志产生后开始的实际请求提交时核对请求身份、标志身份及当前缓存，再决定是否恢复工作台；取消、手工写入、旧请求的通知或同步覆盖均不能冒充新读取。Director 直接读取项目和历史时，也在缓存写入通知结束后复查实际持有的数据及共享请求，发生竞争则等待并重读。[项目未确认标志](../../apps/web/src/api/project-reconciliation.ts) · [查询选项](../../apps/web/src/api/query-options.ts) · [缓存适配](../../apps/web/src/features/director/turn-ports.ts)

原实现中八种未知发送后的前置失败、卸载取消和项目/历史同步覆盖反例均失败；中间修复还暴露了成功通知内覆盖与新请求借用旧通知的问题，补齐请求所有权后通过。测试覆盖真实 CSRF token 刷新、重挂载、取消后手工写缓存、旧请求交接、自动恢复取消以及成功通知同步重入。[控制器测试](../../tests/web/director-turn-controller.test.ts) · [真实查询与 HTTP 测试](../../tests/web/director-turn-ports.test.ts)

三份定向测试共 108 项通过。完整 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，1,304 项测试通过、1 项可选真实外部模型测试跳过；Web 生产构建通过。本轮改动尚未提交或推送，远端 CI 未覆盖。

### 2026-12-01 | #219 降低对账读取密度

用户确认将单个 30 秒对账窗口改为立即及累计 5、11、19、29 秒读取。单轮在途、错过时点不补发、截止后停止和继续对账复用原身份均保持原契约。此前所有质数时点的历史记录保留在本台账，不再作为当前时间表。[前端契约](../frontend/m1-frontend-contract.md) · [发送控制器](../../apps/web/src/features/director/turn-controller.ts)

新时间表的七项控制器断言先在旧实现上失败，调整后通过。三页历史与受控 HTTP 的反例验证：持续处理中且每轮及时完成时，五轮共产生 15 次历史 GET、初始 POST 与 5 次同身份重放；30 秒截止后不再发请求。CSRF 恢复测试改用受控时钟，验证第 5 秒前不重读。[控制器测试](../../tests/web/director-turn-controller.test.ts) · [真实查询与受控 HTTP 测试](../../tests/web/director-turn-ports.test.ts)

10 份 Director、项目和 session 定向测试以种子 219 运行，共 367 项通过。`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在沙箱外通过，1,305 项测试通过、1 项可选真实模型 smoke 跳过；Web 生产构建通过。沙箱内首次门禁因 `spawnSync git EPERM` 未完成，按 ENV-12 重跑完整门禁。上述请求量来自受控用例，不代表实际并发负载测试或线上性能测量。本轮改动尚未提交或推送。

### 2026-12-01 | #219 跨视图对账责任与项目阶段证据

本轮三条评审意见均由真实 QueryClient 和受控 HTTP 复现：发送中卸载会丢失原身份和历史失效责任；`project.invalid_transition` 与 `project.not_found` 未触发项目重读；项目对账被普通 abort 中止时未确认标志丢失。共同问题是把视图或请求的结束当成了服务端结果已确认；错误码遗漏另有触发条件不完整的原因。

用户确认后，同一 session 与项目的视图共享 turn owner；最后视图离开时保留未结算或冲突证据于 session 内存，停止原请求与 timer，并失效历史。重挂载后按原身份显式继续；跨视图交接不取消接手者的请求。较早共享历史 GET 完成后仍需保持失效，但已接手的新请求不受旧请求影响。会话轮换清除缓存及旧句柄可见内容；整页刷新后的持久恢复不在本次范围。[交接 owner](../../apps/web/src/features/director/turn-owner.ts) · [前端契约](../frontend/m1-frontend-contract.md)

三类项目拒绝在发布错误前就标记阶段未确认并触发重读；取消保留标志，较早读取不能重新隐藏已由后继权威 GET 确认的项目。未知发送后的 `project.not_found` 仍不结算原 key。[发送控制器](../../apps/web/src/features/director/turn-controller.ts) · [缓存适配](../../apps/web/src/features/director/turn-ports.ts)

原评审反例以及交接期间同步重挂载、旧共享 GET 迟到、冲突状态跨卸载、session 轮换旧句柄反例均先失败后通过。10 份受影响测试以种子 219 运行，共 384 项通过；完整 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在正常执行环境通过，1,322 项通过、1 项可选真实模型 smoke 跳过，Web 生产构建通过。本次未调用真实 DeepSeek；尚未提交、推送或验证远端 CI。[测试](../../tests/web/director-turn-ports.test.ts) · [可复用规则 WEB-18](../../codex-rules/known-issues.md#L68)

### 2026-12-02 | #219 工作台读取交接与旧 turn 对账复核

两条评审意见均已复现。项目拒绝触发未确认标志后，工作台卸载 Director 子树，原项目读取随之取消；现把尚未完成的读取交给仍挂载的项目观察者，并在旧共享 GET 结束后再重读。真实渲染、旧 GET 交接、404、工作台卸载与迟到响应反例通过。[项目标志](../../apps/web/src/api/project-reconciliation.ts) · [工作台读取](../../apps/web/src/features/workspace/use-project-detail.ts) · [真实查询测试](../../tests/web/director-turn-ports.test.ts)

同一项目的历史对账原来只更新当前 turn。用户确认[前端契约](../frontend/m1-frontend-contract.md)后，共享 owner 也接收历史视图实际提交的 GET，并向所有保留 turn 归并证据；手工缓存写入和其他项目的读取不能冒充权威 GET。同步通知中覆盖缓存时保留本次 GET 证据，GET 仍不推断旧 key 的 POST 结局。[控制器测试](../../tests/web/director-turn-controller.test.ts) · [真实查询测试](../../tests/web/director-turn-ports.test.ts)

用户可指定保留的 key 显式继续对账，保留原 key、消息 ID、正文和 trace；即使已看到配对消息，也可显式重放确认 key。多个旧身份之间切换不得打断在途请求，同步通知重入不能重复发送；最后一个视图离开时，任何未结算旧身份都触发历史失效，并在 session 内存交接。测试覆盖原 key 重放中卸载和 session 轮换，确认旧请求中止且迟到回包不能恢复旧身份。[发送控制器](../../apps/web/src/features/director/turn-controller.ts) · [视图交接](../../apps/web/src/features/director/turn-owner.ts)

10 份 Director、项目、工作台和查询策略定向测试以种子 219 运行，410 项通过。首次完整门禁中，自动恢复与手动刷新各发一次 GET，旧测试重复使用同一个一次性 Response，导致第二次读正文失败，未结算的受控请求继而污染后续测试。固定读取顺序可复现该失败；测试改为每次构造独立 Response，并在 `finally` 结算请求，自动完成后手动刷新和在途接管均通过。[测试](../../tests/web/director-turn-ports.test.ts) · [可复用规则 WEB-19](../../codex-rules/known-issues.md#L69)

沙箱内 `pnpm check:nul` 因 `spawnSync git EPERM` 无法完成，按 ENV-12 在正常执行环境重跑完整 `LLM_DEEPSEEK_SMOKE=0 pnpm verify`，1,345 项通过、1 项真实外部模型测试跳过；Web 生产构建通过。本次未调用真实 DeepSeek，未提交或推送。

### 2026-12-02 | #220 Inspiration 对话页面集成

Inspiration 路由装配既有历史查询、消息投影和项目级 turn owner。页面展示权威消息与明确的 optimistic 状态，提供旧页、
输入、原身份重试、未知结果继续对账与显式新回合；用户草稿只在本轮同步响应确认权威 user 或主动清空时移除。历史 GET
没有 key，即使看到同 ID 和正文的旧消息也不能提前清除新发送的草稿。未知项目状态、
未结算回合和完整性冲突保持保守，页面不接 SSE、不自行配对或生成发送身份。[页面](../../apps/web/src/features/director/director-chat.tsx)
· [阶段只读投影](../../apps/web/src/features/director/chat-model.ts)

阶段挂载位消费已验证的完整消息对和未结算状态；最新权威 user 尚无配对回复时保持 pending，不把同 ID 的其他失败请求
当作该行终态。历史视口在前插时保留可见锚点，只有用户停在底部时才跟随尾部追加，且可由键盘聚焦滚动。[滚动容器](../../apps/web/src/features/director/history-viewport.tsx)
· [页面测试](../../tests/web/director-chat.test.ts) · [真实查询和 HTTP 接线](../../tests/web/director-chat-integration.test.ts)

受控页面测试覆盖连续两轮及翻页、原身份重试、旧未知回合恢复、非 sync 成功信封、用户自行修改草稿、未知阶段和卸载重挂载。
真实 Chrome 在桌面及 390px 工作台检查正常、空历史、错误、未知结果和长消息，390px 的 `scrollWidth=390`；输入与 Tab 焦点可用。
截图为本地临时 fixture 渲染，未连接生产服务；不代表远端 CI 或真实模型验收。

补充反例确认：旧消息与新 key 撞 ID 时，历史 GET 可能在服务端最终拒绝前出现，不能据此清除本次输入；视图卸载也曾丢失
未提交草稿和未确认输入。现将草稿及其清除所需的本轮引用保留在 session / 项目的本地查询缓存，校验当前文本仍等于提交
时文本后才自动清除；主动清空、并存视图同步、项目隔离和 session 轮换均有真实 QueryClient 用例。该缓存不写入磁盘。
草稿条目使用 `gcTime: Infinity`，避免离开视图后被默认 GC 抹掉；[TanStack Query 文档](https://tanstack.com/query/latest/docs/framework/react/reference/interfaces/QueryOptions)
说明该设置禁用条目 GC，session owner 仍在轮换时清除旧 QueryClient。

最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在正常执行环境通过，1,365 项通过、1 项可选真实模型测试跳过；Web 生产构建通过。
首次完整门禁发现 Next 集成测试仍断言旧占位页，更新为验证新聊天入口并保持未登录态不显示正文后重跑通过。没有调用真实模型；
提交、dev CI 和 issue 关闭证据尚待后续处理。

### 2026-12-02 | #220 回合证据和页面恢复复核

四条评审反例均在修复前复现：分页缓存回收后重入且 GET 失败会隐藏已保留的消息对；较早的本地终态会错误放开其他页面
最新待回复消息的普通发送；挂起的发送没有页面内退出入口；消息冲突时页面要求刷新却未提供动作。前两项共同源于页面没有
完整消费回合 owner 的身份和证据：现在共享历史查询读取交接快照，并从当前及保留 turn 合并已验证的消息行，与分页共同校验；发送门禁按
最新未配对 user 的具体未结算身份判断，不能以其他 turn 或同 ID 的已拒绝 key 代替归属。[历史查询](../../apps/web/src/features/director/use-director-history.ts)
· [阶段与发送投影](../../apps/web/src/features/director/chat-model.ts)

页面可停止等待当前本地请求；POST 结果未知时仍沿原 key 对账，服务端可能继续处理。冲突状态提供只读历史刷新，原冲突
保持冻结。定向用例覆盖当前及保留回合的缓存回收、GET 失败、同 ID 拒绝、冲突行、挂起 POST、迟到原响应和重试读取取消；
六份 Director 和 QueryClient policy 测试共 330 项通过，包含独立历史视图、未解析回复重现与补齐、冲突后真实历史 GET 及冻结状态检查。首次完整门禁在 lint 阶段发现本轮新增代码不符合
箭头函数和变量声明规则，修正并通过定向 lint 后重新验证。[页面测试](../../tests/web/director-chat.test.ts) · [真实缓存与传输测试](../../tests/web/director-chat-integration.test.ts)

真实 Chrome 以本地临时 fixture 渲染 390px 等待状态及 1440px 冲突状态；两个恢复按钮可见、可点击，窄屏无横向溢出。
该预览使用受控数据，截图仅保存在本地临时目录，不代表生产环境验证。

修正 lint 后完成过完整门禁与 Web 构建；后续又发现独立历史视图缺少交接证据，已补反例和共享查询层修复。本轮未调用真实模型，
尚未提交、推送或验证远端 CI。

最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在正常执行环境通过，1,375 项通过、1 项可选真实模型测试跳过；
包含共享查询和未解析回复修复的最终 Web 生产构建通过。

### 2026-12-02 | Director 终态证明与页面等待复核

三项评审反例均在修复前复现。相同的 `llm.gateway_circuit_tripped` 和相同参数可以分别对应持久
`failed_retryable` 与 `failed_final`；预算不足同样会冻结终态。按用户确认的接口方案，Director 服务将幂等记录的
真实重放状态传给路由，仅已持久化的失败重放附加 `X-Director-Idempotency-Status: failed_final`；冻结错误正文不变，
旧记录也能获得证明。前端只消费当前 Director POST 的有效响应头，缺头、未知值、token 请求失败仍不能证明旧 key 的结局。
持久状态与 HTTP 码矛盾时拒绝该重放，避免误发终态证明。

阶段变化与本地等待属于另外两个页面投影问题：阶段推进后仍可按原身份对账，但不能发送新消息；停止动作按实际在途
请求提供，成功结果已经结算时也可中止历史读取，交接快照不保留旧请求状态。受控页面测试覆盖当前和保留旧身份、
成功后的普通读取及对账窗口内读取、卸载交接与迟到响应。真实 Next.js rewrite 用例确认新响应头透传。

使用仓库固定镜像创建自动清理的隔离 PostgreSQL，完整 Director 服务与 HTTP 数据库定向测试 **18 项通过**，
其中包含真实预算不足、相同错误正文的两种持久状态，以及 HTTP 首次响应和原 key 重放。真实 Chrome 以临时受控 fixture
检查 390px 与 1440px：停止等待、已推进阶段的原身份重试均可点击，390px 无横向溢出；该检查不连接生产服务。

最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过：1,385 项通过、1 项可选真实模型测试跳过；`pnpm build` 的 API 和 Web
生产构建通过。隔离数据库容器及临时预览已清理；本轮未调用真实模型，也未提交、推送或验证远端 CI。

### 2026-12-02 | #177 Director Chat 跨子任务验收

只读核对 GitHub 原生关系：#217–#220 均已关闭且直接属于 #177；依赖为 #129/#173 → #217 → #218 → #219，
#219/#160/#191 → #220 → #171；#171 仅直接依赖 #220。递归检查这些节点全部上游，22 个节点、28 条边无环，
仅 #171 和 #177 尚未关闭。#177 正文中的 #220 清单仍待同步。

在[真实页面、查询缓存和传输接线测试](../../tests/web/director-chat-integration.test.ts)中增加跨子任务回归：
历史首屏包含尚未加载目标的回复，翻页后正确配对；连续两轮发送，第二轮服务端已提交但响应丢失，停止等待后先 GET、
再以相同 key、正文和 trace 重放，最终四对消息按权威顺序各显示一次。七份 Director 定向测试共 405 项通过；同 ID 异文、
task/reply 不一致、stream 损坏、30 秒截止和资源释放也由对应历史、reconciler、controller 与页面用例覆盖。

真实 Chrome 使用临时受控 HTTP 服务和实际 `InspirationChat` 执行上述链路：两轮共三次 POST，第二轮第一次请求被取消，
恢复读取先于原身份重放；8 条消息 ID 均唯一。390×844 和 1440×900 的页面 `scrollWidth` 分别为 390 和 1440。
另一次真实计时反例在 20、5019、11018、19022、29019 ms 读取，30 秒进入 unknown；截止后观察 1.5 秒无新请求，
继续对账后卸载并观察 5.5 秒无新请求。截图仅保存在本地临时目录；该 fixture 不验证真实后端或生产部署。
本次未调用外部模型，工作树改动尚未提交，远端 CI 只覆盖此前已合并版本。

随后从实际 Next.js `/projects/<projectId>/inspiration` 路由，通过工作台和同源 rewrite 接入受控上游重跑同一链路：
跨页配对、两轮发送、取消后的 GET 和原身份重放均通过，8 条消息 ID 唯一。390px 页面的 `clientWidth/scrollWidth`
均为 390；1440px 窗口因竖向滚动条的可用宽度为 1425，`scrollWidth` 同为 1425。首次验收脚本错误要求桌面
`clientWidth` 必须等于窗口宽度，改为比较是否横向溢出后完整重跑通过。认证、项目与消息响应均为本地测试数据。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在正常执行环境通过：1,386 项通过、1 项可选真实模型测试跳过；
`pnpm --filter @narrative-maestro/web build` 通过。只读回查远端 `dev@f55dcdb` 的 [CI 46886632372](https://github.com/lyty1997/Narrative-Maestro/actions/runs/46886632372)
及 `main@f757901` 的 [CI 46887873257](https://github.com/lyty1997/Narrative-Maestro/actions/runs/46887873257)，各四个作业均成功；
这两次 CI 不包含本轮尚未提交的新增测试。临时浏览器及本地测试服务已关闭，监听端口已释放。

### 2026-12-02 | #177 验收测试审查修复

核实两条审查意见：原集成用例把停止发送后自动触发的 GET 当成了继续对账后的读取，也只检查旧回复的
“提问尚未加载”消失，没有检查旧用户是否真正配对。在未改断言时，分别临时注入“继续对账直接重放”和
“已加载的旧回复返回空目标”，原用例均错误通过。

补强后先等待继续对账按钮可用，记录点击前的请求边界，要求该边界之后、原身份 POST 重放之前出现同项目、
同 trace 的首页 GET；并同时校验旧用户行已解除待回复标志、旧回复解析到精确的用户身份。重放仍须复用原 key、
正文和 trace。再次注入上述两种回归，分别触发新断言失败；额外交换两条回复的目标，即使两条用户行均不显示
待回复，也会因目标身份不符而失败。所有变异仅用于临时对照，生产文件已恢复。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 在按钮就绪断言加入后再次通过：1,386 项通过、1 项可选外部模型测试跳过。
本次只修改测试和进度记录，未连接真实模型，未提交或推送。

### 2026-12-02 | #171 显式进入大纲阶段

依现有前端和 API 契约实现阶段决策：只在用户点击时冻结 `user_decision_id`、幂等键和 trace；对话必须存在经
历史索引确认的消息对，且没有未结算主回合。结果未知时先读取项目，只有仍处于 INSPIRATION 且用户显式继续时才用原身份
重放；读取到 OUTLINE 或其后继只说明阶段目标已达成，不冒称原 POST 已结算。已确认写入后的刷新失败只允许重新读取。

决策所有者由路由层组合在工作台项目内容边界之外，复用项目权威读取和 session 隔离；同项目视图共享，最后一个视图
离开时中止请求并保留未结算身份，session 轮换清理。用户可以停止挂起的发送；项目读取有 30 秒上限和取消清理。
服务端租约冲突、最小结构、阶段冲突和 CSRF 错误均有可见处理，旧回合 owner 未接手时保持阶段入口关闭。

受控工作台集成与控制器测试覆盖重复点击、未知结果、原身份重放、其他项目的错误响应、页面重入、session 轮换、
对话在途、读取超时和各类拒绝；API 路由定向测试也通过。真实 Chrome 走实际 Next 路由和本地受控上游，验证一次
点击、一次模拟阶段事件、POST 后项目 GET 和 Outline 导航；390×844 与 1440×900 无横向溢出。该 fixture 不验证
真实 PostgreSQL、线上模型或生产部署；相关浏览器与本地服务已关闭。另用仓库固定镜像启动一次性 PostgreSQL，
运行 `director-service.test.ts` 的阶段租约与同键重放用例：1 项通过、13 项未选，实际数据库确认只存在一个关联
`user_decision_id` 的阶段事件；该用例使用模拟租约与模型。首次容器测试因启动中间阶段误判数据库就绪失败，改为等待
初始化完成并成功连接后重跑通过，容器已自动删除。Web 生产构建通过。本轮未提交或推送。

全量 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 最终为 1,415 项通过、1 项可选外部模型测试跳过。首次全量执行发现
真实 Next rewrite 测试仍按旧组件名称断言；已补充路由组合测试，确认登录前业务内容仍不可见、组合中确实挂载
Director Chat 和阶段动作后重跑通过。对照变异分别让非 INSPIRATION 状态一律视为已推进、让原身份重放跳过
新 GET，两项均触发对应测试失败；恢复后源码散列与变异前一致。

### 2026-12-03 | #171 阶段推进评审修复

四项评审反例均在修复前复现：未知决策经可重试响应后被前置拒绝错误结算；已确认推进后的旧项目读取被发布；
成功或读取确认后项目列表仍然新鲜；慢读取被工作台错误边界遮蔽，无法停止。共同原因是写入证据的寿命和读取、
页面缓存的寿命不一致：现按决策身份保留未知证据，并在共享项目读取提交前核对已确认的阶段约束。该约束在
本 session 内跨缓存回收和视图交接保留，仅由相符的权威读取或 session 轮换解除；读取在标志建立前启动、
后来才返回也不能绕过。目标达成或阶段拒绝时失效项目列表，活跃列表会重读。

界面在项目对账期间保留可访问的停止动作；主动停止后不自动启动新的读取，用户可以显式重新确认，离开页面则
仍按既有规则交接。补充 131 项定向验证，覆盖有无先前未知结果、旧 GET 晚到、重复错误读取、缓存回收后重入、
session 轮换、活跃列表重读、同步交接与停止后恢复。真实 Chrome 经实际 Next 路由和受控本地上游检查挂起读取：
390×844 和 1440×900 均可见停止按钮且没有横向溢出；一次 POST 后停止原 GET，未自动发起新 GET。此检查不代表
真实后端或生产部署，临时进程已退出。

最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过：1,425 项通过、1 项可选真实模型测试跳过；Web 生产构建通过。
本轮未调用真实模型，也未提交、推送或验证远端 CI。

### 2026-12-03 | #163 跨子任务验收准备与 #171 独立复核

**基线与依赖**：`dev` 为 `10972ad6ffc643085d8cdfade2e6c91fb167e423`，`main` 为
`3ec423a2c6c7438243106b2f6fdf7ea6ab3ae4f0`，两者 tree 相同。GitHub 原生子树中 #177 与 #217–#220 已关闭；
#171 仍开放，且其唯一直接依赖 #220 已关闭。对应 [dev CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47057477472)
与 [main CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47057927537) 均为 completed/success、四项作业通过；
这两次 CI 尚不包含本轮未提交的新增测试。

**#171 决策链复核**：Chat 只把索引验证过的消息对和未结算回合提供给阶段按钮；有权威成功 pair 且无 pending 时，
显式点击冻结一次 `user_decision_id`、`project.stage.advance` key 与 trace。重复点击共用在途命令；成功后重新读取
项目并导航。未知结果先读项目：读到 OUTLINE 或后继只确认目标已达，不冒称本次 POST 已成功；仍为 INSPIRATION 时，
只有用户明确继续才先新读、再复用原身份重放。已确认写入与旧项目读取冲突时保持项目未确认，不能重新开放旧阶段；
活跃项目列表会重读。租约冲突、最小结构、阶段冲突和 CSRF 拒绝均有定向用例，挂起读取可停止并显式恢复。

**父任务新增证据**：`tests/web/stage-advance-integration.test.ts` 新增空历史 → 同步发送在途 → 权威消息对 →
显式推进的整链用例，检查消息和回复目标、阶段 selector、请求数、双击与单次事件。临时移除成功 pair 门禁后，
新用例在空历史按钮应禁用处失败；恢复源码后与独立备份的 SHA-256 一致。真实 Chrome 经实际 Next 路由和本地
受控上游复核同一链：一条 Director POST、两条配对消息、一条阶段 POST、一条模拟阶段事件及写后的项目 GET，
最后导航 Outline；390×844 和 1440×900 无横向溢出。另复核项目读取挂起时两种视口均可停止，停止后不自动重开。

**验证边界**：Director / stage / workspace 定向测试 452 项通过；新增断言后的
`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,426 项通过、1 项可选真实模型测试跳过；Web 生产构建通过。
固定镜像的一次性 PostgreSQL 测试确认 turn 占用共享租约时无阶段事件、完成后推进和同 key 重放只留一条带决策 ID
的事件；该测试的租约与模型使用受控替身。浏览器使用受控上游，未验证真实业务后端、真实模型或生产部署；临时
浏览器、端口与数据库容器均已清理，截图只保存在本机 `/tmp`。

**交接与剩余条件**：本轮仅新增验收测试及本记录，未修改生产逻辑、未提交推送，也未修改 Issue 状态。#171 的
验收证据已整理，仍需用户授权后同步和关闭；#163 关闭条件要求 #171 先独立关闭，并需让新增测试经过目标分支 CI。
本环境没有主动触发平台上下文压缩的工具，本段为交接摘要，并非实际压缩结果。

### 2026-12-03 | #176 / #193 Outline 存储地基

**基线与顺序**：`dev@7972ea27895667f79836ee05b102049abe0934db` 与
`main@2179ee471d316fc05aca4e1c28c2eab1a17eb6f9` 的 tree 相同。#176 的七个直接子项 #193–#199 均开放，
#178 和 #192 已关闭；先实现只依赖 #178 的 #193。后续 #194 独立于 #193，#195–#198 依赖两者，#199 依赖
#196 与 #198。以下是交接摘要；本环境没有主动触发平台上下文压缩的工具，尚未实际压缩。

**本项不变量**：新迁移建立 tenant/project 复合归属、自引用 parent FK、根与子层均生效的 active sibling order
唯一索引、active tree 索引，以及强制 tenant RLS；软删历史不占用排序。Drizzle 列镜像、领域记录和数据库行映射
随迁移落地；Repository、Service、wire DTO 和 API 仍由后续子项负责。该设计沿用 #178 已确认真相源。

**反例与自审**：使用仓库固定 PostgreSQL 16 镜像在一次性隔离容器验证 fresh migration 与 0011 down/up；真实 PG
覆盖跨 tenant/project 父节点、失配项目、RLS 读写、根层/子层排序冲突、软删复用及非法字段的失败残留。
在隔离数据库副本中分别去掉根层 `NULLS NOT DISTINCT` 和 parent FK，两项行为测试均按预期失败。
首轮自审另发现 `z.record` 会静默丢弃 JSON 的 `__proto__` 键：先用新测试复现失败，再把本次数据库 mapper 改成
保持原对象的类型守卫，并用真实 JSONB → Drizzle → domain 的读取覆盖该键。现有共享 `createBoundedJsonObjectSchema`
也调用同一种解析器；实际 `ProjectPatchRequestSchema` 的 `model_preferences.__proto__` 已复现解析后丢失，
Project / Rule 出站对象也有同类解析器。#194 实现共享 ABI 时须覆盖受影响的入站与出站路径，不能把本次 mapper 修复
误认为修复了共享入口。

**验证与边界**：最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,433 项通过、1 项可选外部模型测试跳过；隔离
PostgreSQL + Valkey 上 `pnpm test:db` 为 300 项通过、9 项跳过；跳过的两套真实 Gitea 集成未配置独立 Gitea，
不能视为通过。另一独立 Compose 数据库通过仓库原生迁移脚本的首次和重复 migrate、完整 rollback、重新 migrate、
角色检查及迁移 runner。两轮均为主执行者自审，并非独立第三方审查；首轮发现并修复上述 metadata 丢失，第二轮复核
数据库所有权、RLS、回滚、约束反例和交接边界。未调用真实模型，未写入现有开发数据库或缓存。提交、推送、目标分支
CI 和 Issue 关闭均尚未执行，需按授权处理。

### 2026-12-03 | #193 交付与 #194 共享契约

#193 已按授权提交并推送到 `dev@1ca78ded269af5eb1df34b0c5221fd65d2ac9d58`；
[CI 47073102637](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47073102637) 四项作业均成功，
包含真实 PG integration 和 migration rollback/re-apply。验收证据已写入
[#193 关闭评论](https://github.com/lyty1997/Narrative-Maestro/issues/193#issuecomment-7373311845)，Issue 已按 completed
关闭，#176 直接子项索引已同步。

#194 在 shared 根出口提供 Outline flat / tree / create / PATCH / delete / revision-current schema 与错误封套；
树解析迭代检查节点和归属，保持同层确定顺序，不为合法深树引入未确认的深度上限。Issue 的“非法 UUIDv7”表述与
已确认 API §1.5.1 有歧义：现有契约只要求 UUID 格式，不强制 v7 位型，因此保留合法非 v7 UUID 兼容。

用户确认将既有 Project / Rule JSON 特殊键问题并入本项。实测旧解析器在入站和出站静默丢弃 `__proto__`，还会使
其中的 NUL、大小与深度校验失效；先用四项反例复现，再改为保留完整键、验证并冻结实际 JSON 快照。真实 HTTP 路由、
独立 PostgreSQL 的 Project / Rule 持久化与出站映射、Rule 同键重放和不同特殊键值的幂等冲突均已覆盖。
自审发现直接 Zod 递归约 1,000 层触发 RangeError；保留 `z.lazy` 的公开节点 schema、改为逐节点迭代后，
2,500 层合法树通过，循环输入明确拒绝。第二轮自审发现保留原 JSON 对象会破坏原有出站顶层快照语义；
增加安全浅拷贝后，临时取消拷贝使回归用例失败，恢复文件的 SHA-256 与备份一致。另以编译反例确认 create
请求类型曾错误要求可省略的默认字段，现区分 wire 输入与解析结果类型；独立子树 schema 原先未验证子节点
父归属，反例复现后也在该入口检查身份、归属和顺序。两轮均为主执行者自审，并非独立第三方审查；
以上为交接摘要，并非平台实际上下文压缩。

最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,450 项通过、1 项可选外部模型测试跳过；隔离 PostgreSQL +
Valkey 的 `pnpm test:db` 为 302 项通过、9 项真实 Gitea 集成因未配置独立实例而跳过。API 与 Web 生产构建通过；
临时数据库、缓存容器及测试配置已清理。当前 #194 为本地工作树，尚未提交、推送、执行目标分支 CI 或关闭；
真实模型和现有开发数据库未使用。

### 2026-12-03 | #194 交付与 #195 活动树读取

#194 已按授权提交并推送至 `dev@2181552f249ea26473096003c9932085a9769139`；
[CI 47088253859](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47088253859) 四项作业全部成功，
其中包含 migration 与真实 PG 矩阵。[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/194#issuecomment-7375690099)
已记录 UUID 版本口径、测试和两轮自审；Issue 已以 completed 关闭，#176 直接子项索引已回读同步。

#195 按既定契约加入 tenant transaction 内的 `OutlineRepository.listActiveByProject`、纯组树函数、
`OutlineService.getTree` 和项目 Outline GET。数据库查询同时约束 tenant、project 和 active，并保留 RLS；
组树按节点 ID 建索引，拒绝重复身份、跨项目/租户、软删行、孤儿和无法从根消费的环；每层按 order / UUID 排序。
真实 PG fixture 直接种入空树、多根多层、软删节点、软删父节点遗留的孤儿及不可达环，覆盖 repository、
service、认证 HTTP、跨租户 404 和损坏时 500，检查重复读取稳定且不写 EventStore。

实现前的本地对照发现：#194 的共享树 schema 可处理 2,500 层，但 Node 原生 `JSON.stringify` 对相同树
抛 `RangeError`。本项 wire 映射、完整性检查和 JSON 输出均以迭代方式处理；先完整构建响应后再发送，循环、
非 JSON 值和非有限数值失败时不发送部分成功。正常 JSON 的转义、特殊键及共享引用与原生序列化做了对照，
同时验证 2,500 层树 HTTP 往返和 12,000 层 metadata 序列化。接口仍返回完整树，内存和响应体大小随树增长，
分页不属于已确认的 M1 范围。

对抗验证分别临时去掉组树环检查、repository 显式 tenant 谓词，以及恢复原生递归 JSON 输出：对应单测、
绕过 RLS 的独立 tenant 条件测试和深树 HTTP 测试均变红，随后还原源码并逐文件核对 SHA-256。两轮主执行者自审分别复核读取/隔离、
损坏闭包与 wire/生命周期；wire 映射另显式拒绝意外节点引用环。这些均为自审而非独立第三方审查，本段是
交接摘要而非主动触发的平台上下文压缩。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,468 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL + Valkey 的
`pnpm test:db`：306 通过、9 项真实 Gitea 测试因未配置独立服务而跳过；API 与 Web 生产构建通过。未调用
真实模型，未使用现有开发数据库或缓存；临时数据库、缓存与配置目录已清理。提交、推送、目标分支 CI 和 #195
关闭尚未进行。下游 #196–#198 应复用已建立的 repository 与领域节点模型，不重新定义 wire DTO；完整树读取
不创建节点、不加写锁、不发事件。

### 2026-12-03 | #195 交付与 #196 幂等创建

#195 已按授权提交并推送至 `dev@44c0c327f70300a8ea8e7eea3d38af42a860371e`；
[CI 47094261876](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47094261876) 的四项作业均成功。
[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/195#issuecomment-7376530496) 已回读，Issue 已按
completed 关闭，#176 子项索引已同步。

#196 实现 Outline 创建纵切：请求按 long-config 256 KiB 分档，共享 schema 校验并填充默认值；service 在计算
request hash 前规范化项目/父节点 UUID 并冻结 metadata，再由持久幂等 UoW 将节点、`outline.node_created` 和
201 成功快照置于同一业务事务。根节点持项目独占锁，子节点先持项目共享锁防项目并发软删，再独占锁父节点；
同级自动追加在锁内读取末尾并分配，尾部已到 1,000,000 上界时按既有 `outline.order_conflict` 拒绝。
跨租户、跨项目或已删除父节点返回 `outline.not_found`；事件只存结构字段，不复制正文与 metadata。

真实 PostgreSQL/API 定向测试覆盖 root/child、显式排序与默认追加、同 key 等价重放和不同意图冲突、特殊 JSON 键、
非法请求在进入 UoW 前拒绝、两种项目软删先后顺序，以及事件写入、成功状态写入、快照投影失败的回滚和幂等终态。
并发 barrier 验证同级追加；另用 `pg_stat_activity` 确认请求实际等待父节点行锁，用 `pg_blocking_pids` 确认项目
软删实际等待子节点创建持有的共享锁。依次移除父锁、削弱项目锁、取消 metadata 冻结、跳过快照投影、撤销请求限额
分档，五项测试分别在预期业务断言失败；源码还原后逐文件 SHA-256 一致。两轮均为主执行者自审，不是独立第三方审查；
此处为交接摘要，并非主动触发平台上下文压缩。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,469 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL + Valkey 的
`pnpm test:db`：318 通过、9 项真实 Gitea 测试因未配置独立服务跳过；API/Web 构建通过。修复 lint 后重新运行
完整 verify 和 16 项真实 PG 定向测试；未调用真实模型或使用现有开发数据库，临时服务已清理。
下游 #197/#198 应保留项目先于节点的锁顺序，复用 shared DTO、活动节点仓储和 `outlineRecordToResource`，不得让
独立写路径绕过 revision、父子归属或事件事务边界。#199 仍负责 create/delete 两个跨命令锁序的独立竞态验收。

### 2026-12-03 | #196 交付与 #197 revision 更新

#196 已按授权提交并推送至 `dev@9d6027f00b5ed779cb75077677555e49baa6c1ce`；
[CI 47098188552](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47098188552) 四项作业全部成功。
[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/196#issuecomment-7377089849) 已回读，Issue 已以
completed 关闭，#176 索引已同步。

#197 新增 `PATCH /api/v1/outlines/{outline_id}`、活动节点查询及字段级 revision CAS。可写字段限定为
title/body/metadata/order_index；先校验 expected revision，stale 统一返回 `outline.revision_conflict + current`，
等值或只带 revision 的请求保留原时间戳、revision 和事件数。实际变化只推进一次 revision，并在同事务写入一条
不含正文的 `outline.node_updated`；同级排序冲突使用既有 409。更新前保持项目共享锁，防止项目软删期间写入。

对抗复核发现两处同源深度限制：已存历史 metadata 可深于当前写入上限，原生 JSON 序列化使成功或冲突 current
响应溢出；共享 `canonicalJson` 递归比较使用户连修复该历史值也会触发 `RangeError`。现将相关响应序列化与共享
规范化均改为迭代，真实 PG 的 2,500 层历史值可更新；HTTP 成功与冲突响应覆盖 12,000 层。规范化保留旧有限深度
行为，并以已有 create 意图 hash golden 和固定种子 1,000 组输入对照旧算法，避免改变既有幂等身份。

真实 PG/API 测试覆盖逐字段/组合更新、metadata 特殊键及等值、stale current、非法字段、跨租户、排序冲突、
双请求 CAS barrier 和事件失败回滚。临时去掉 revision 条件、跳过 stale 检查、恢复旧递归比较、跳过事件写入、
恢复原生成功或冲突序列化，六项测试分别在预期断言失败；还原后逐文件 SHA-256 一致。两轮为主执行者自审，
不是独立第三方审查；本段是交接摘要，不表示主动触发了平台上下文压缩。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,474 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL + Valkey 的
`pnpm test:db`：325 通过、9 项真实 Gitea 测试因未配置独立服务跳过；API/Web 构建通过。补充认证和 CSRF 反例后，
23 项真实 PG 定向测试、typecheck 与相关 lint 再次通过。未调用真实模型或使用现有开发数据库；临时服务已清理。
#198 继续使用同一节点仓储、wire mapper 和项目先于节点的锁顺序，#199 独立验证 child-create 与 parent-delete
的两个持锁顺序。

### 2026-12-03 | #197 交付与 #198 叶子软删除

#197 已按授权提交并推送至 `dev@ceba2ea1f3aed4d5980f6f37e0f09bdfdc96d8d1`；
[CI 47102106682](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47102106682) 四项作业全部成功。
[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/197#issuecomment-7377721990) 已回读，Issue 已以
completed 关闭，#176 索引已同步。

#198 实现 `POST /api/v1/outlines/{outline_id}/delete`：幂等 UoW 首先处理重放；首次执行按项目共享锁、目标节点
独占锁的顺序校验 active 归属，锁内先检查 revision 再检查 active child。仅叶子可用 CAS 设置软删时间并递增
revision，节点、`outline.node_deleted` 和成功快照同事务；same-key 原样重放，新 key 访问已删节点返回 not-found。
历史子节点不会级联删除；已软删子节点不阻止父节点删除。

定向反例发现 #197 同源深度问题仍存在于幂等失败快照：5,000 层历史 metadata 的 stale 请求首次返回 409，
但原生 JSON 序列化导致失败终态写入失败并停在 processing，随后无法同 key 重放。现将迭代 JSON 序列化能力放入
shared；统一 API 响应与幂等 JSONB 持久化先保留原生 JSON 行为，仅栈不足时使用迭代回退。真实 PG 验证失败快照
变为 failed-final 并可重放，另验证深层成功快照、SQL NULL、Date/undefined/非有限数与特殊键的既有语义；Rule 的
普通、列表、成功重放和冲突响应也覆盖深层数据。

真实 PG/API 测试覆盖 leaf/has-children、stale 优先及冻结 current、换 key、跨租户、认证/CSRF、非法输入、CAS 与
事件/快照失败回滚。临时移除删除 CAS、stale 或 active child 门禁、恢复原幂等快照或冲突重放、跳过事件、恢复
原生普通响应，七项测试均在预期断言失败；还原后逐文件 SHA-256 一致。两轮为主执行者自审，非独立第三方审查；
本段为交接摘要，不表示主动触发了平台上下文压缩。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,476 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL + Valkey 的
`pnpm test:db`：336 通过、9 项真实 Gitea 测试因未配置独立服务跳过；API/Web 构建通过。未调用真实模型或使用
现有开发数据库；临时服务已清理。#199 仍须强制验证 child-create 与 parent-delete 两种持锁顺序及删除任一侧锁的反例。

### 2026-12-03 | #198 交付与 #199 跨命令竞态

#198 已按授权提交并推送至 `dev@a345d0cf4a6083869954a318a19d7cc323269d25`；
[CI 47106623362](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47106623362) 四项作业全部成功。
[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/198#issuecomment-7378546677) 已回读，Issue 已以
completed 关闭，#176 索引已同步。

#199 在真实 PostgreSQL 上用事务 barrier 强制两种持锁顺序，各重复三轮，并通过 `pg_stat_activity` 确认第二个
请求确实等待 Outline 的 `FOR UPDATE` 行锁。create 先持锁并提交时，delete 返回 `outline.has_children`；delete
先持锁并提交时，create 返回 `outline.not_found`。两侧分别断言最终行、事件、成功或失败的幂等快照，并查询不存在
active child 指向 deleted parent。源码锁顺序符合已确认契约，本项无需修改生产协议。

依次临时去掉 create 锁、去掉 delete 锁、将 child 检查提前到持锁前，三项 mutation 均被定向测试捕获；最后一种
反例中 delete 错误返回 200。源码还原后 SHA-256 一致。两轮为主执行者自审，不是独立第三方审查；本段为交接摘要，
不表示主动触发了平台上下文压缩。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,476 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL + Valkey 的
`pnpm test:db`：338 通过、9 项真实 Gitea 测试因未配置独立服务跳过。未调用真实模型或使用现有开发数据库。
下一步完成 #199 的 dev CI 和关闭证据，再执行 #176 的完整生命周期集成验收及依赖图回读。

### 2026-12-03 | #199 交付与 #176 纵切验收

#199 已提交并推送至 `dev@bc3d301b8ab8d8f6f6aaa1f9f7bb2cd5fcfe0577`；
[CI 47108930405](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47108930405) 四项作业全部成功，
[验收评论](https://github.com/lyty1997/Narrative-Maestro/issues/199#issuecomment-7378908682) 与关闭状态已回读。
#176 的七个直接子项均以 completed 关闭，tracker 子项索引已同步。

父级真实 PostgreSQL 集成链通过 HTTP 依次执行空树、根/子创建、树读取、PATCH、等值 no-op、stale/current、
有子节点删除拒绝、叶子删除及同 key 重放，并断言最终活动树、历史行、逐节点事件流和幂等快照。GitHub 原生
parent/sub-issue、子项 DAG 和 #221–#225 的消费依赖均已回读；#172 无宽依赖。迁移 up / rollback / re-apply
在上述 CI 的数据库作业中通过。逐叶工日重估仍按既有计划等待全轮任务树冻结。

父级验收完成后，按用户指示保持 #176 开放，通知用户 review 和决定合并；不将 dev 合并到 main。

最终本地验证：`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 1,476 通过、1 项可选外部模型测试跳过；隔离 PostgreSQL +
Valkey 的 `pnpm test:db` 339 通过、9 项真实 Gitea 测试因未配置独立服务跳过。未使用现有开发数据库或真实模型。

### 2026-12-03 | #176 复核后的十项修复

在 `3849410` 上重放十条审查意见。真实 HTTP 创建和更新触发 PostgreSQL 写入错误时，驱动把测试正文和
metadata 写进了异常文本。现在 API 请求、后台任务和进程日志共用数据库错误识别，只记录安全动词和可用的
SQLSTATE。创建与改序复用同级锁。叶子探测带全 tenant/project/parent 条件，项目读取也在 SQL 内约束租户。
活动树索引通过增量迁移与根节点优先顺序对齐。5,020 行对照中，在选择索引扫描的条件下，旧索引需要排序，
新索引直接提供结果顺序，叶子查询用三个等值条件定位。

入站文本与嵌套 JSON 拒绝未配对代理项，合法代理对可原样往返。项目详情、大纲树与规则列表在缓存二次写入时
保留特殊自有键。旧 Rule 请求只在能证明记录于 0011 前已结算、旧形哈希一致时重放原快照。迁移后的记录、
正文或嵌套键有变的请求、缺少终态证据的记录均沿用严格匹配。

行锁用例通过独立观测连接核验实际等待，持锁者从进入屏障起就有清理路径。对手提前返回 400 后，可立即重新
取得同一行锁。双连接配置下的 59 项定向用例通过。隔离 PostgreSQL、Valkey 与 Gitea 的完整数据库套件
356 项通过。13 个迁移完成全量回滚、重施及结构核查，迁移 runner 的空库回滚检查通过。常规门禁
1,479 项通过，跳过一项可选外部模型测试。两轮自审分别复核生产入口与反例的观察、断言和清理。

### 2026-12-04 | 大纲树序列化内存修复

完整树读取没有节点总量上限。旧实现把每个 JSON 键、值和标点分别保留到最后，宽 metadata 会放大临时对象
开销；树映射还对每个 metadata 做了两次顶层快照。现在序列化器分批合并小片段，树映射只在最终共享 schema
校验时做一次顶层快照，仍先完成序列化再提交响应。

固定 400 个同级节点、每个节点含 3,000 个标量键的 28,891 字节 metadata，并保留相同映射实现，切回旧
序列化器在 Node 22 的 256 MiB old-space 下 OOM；修复后实际 Hono 读取路由返回约 11.6 MB 响应，独立
父进程校验全部节点 ID、metadata 和 children。跨批次转义、后段非法值的完整 500、特殊键及 2,500 层树
也已覆盖。使用本机已有 Ubuntu 镜像、只读挂载、禁网络且自动删除的临时容器，在 384 MiB cgroup 内存、
零 swap 和 256 MiB old-space 下分别以 Node 22.22.0 与 24.18.0 完成同一读取；容器内回读的限制为
`memory.max=402653184`、`memory.swap.max=0`。

`LLM_DEEPSEEK_SMOKE=0 pnpm verify`：1,482 项通过，1 项可选外部模型测试跳过。两轮自审分别核对生产
调用链 / 校验语义和反例 / 子进程收尾；本环境未提供主动上下文压缩，以上是交接摘要，不表示已实际压缩。
本次使用桩 service 和进程内 HTTP 请求，未测真实数据库及并发读取；完整树总量无硬上限，极端规模仍可能
超出资源预算。尚未提交或推送。

### 2026-12-04 | PR #321 章节版本消息补查

合并 PR 的 [CI 47227010197](https://github.com/lyty1997/Narrative-Maestro/actions/runs/47227010197) 中，
PostgreSQL 矩阵 355 通过、1 失败：旧 #87 测试假定最后插入的版本必排首位，但版本列表按毫秒时间戳和 SHA
排序。进一步在进程内 HTTP 路由和隔离 PostgreSQL 同事务反例确认：页首可能是较旧的 Git commit，从该 SHA
向旧历史读取会遗漏同页较新的 commit，导致已有 message 返回空串。

用户确认后更新 `chapter-publish-spec.md §5.1`：保留原有历史窗口快路径，仅对未命中的本页 SHA 精确补查；
每批最多并发 4 个，所有请求结算后才处理失败，HTTP 一页至多 50 次补查。分页顺序、cursor、PG 事务边界与
既有 `gitea.unavailable` 错误码不变。不存在或不匹配的 ref 仍回退空串。旧 50 项测试改为校验完整 SHA 集合
和消息，不再假定同毫秒插入顺序；另以真实 PG 同事务插入固定逆序 SHA 验证该反例。

旧实现的 HTTP 与隔离 PG 反例均失败，新实现通过；隔离 PG 的章节服务套件 64 项通过。HTTP 定向测试 5 项通过，
覆盖空页、真实空 message、深页、缺失 / 不匹配 ref、50 项补查、503 和失败收敛。临时放开并发上限使测试观测
49 而非 4 个并发；改成失败即返回使等待结算测试失败；恢复源码后 SHA-256 与 mutation 前一致并复测通过。
`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,487 项通过、1 项可选外部模型测试跳过。两轮为主执行者自审，
并非独立审查；环境未提供主动上下文压缩，上述记录是交接摘要。真实 PG 测试使用桩 Git 历史；真实 Gitea
正常版本链由现有 CI 覆盖，补查最坏每页可能增加 50 次请求及相应延迟。

### 2026-12-04 | 真实 Gitea 补查与同源测试复核

第二轮审查发现真 Gitea 的 50 版本测试也把最后插入误作排序首项，现改为核对 50 个已登记 SHA 的完整集合和
逐项 message。另新增真 PostgreSQL + 真 Gitea 反例：两个版本在同一事务登记，中间穿插 12 个未登记 commit；
无论同毫秒 SHA 排序选中哪个锚点，首次历史窗口都无法包含另一版本，必须精确补查才能返回两条 message。

使用随机本地端口的临时 PostgreSQL/AGE 与 Gitea 容器运行两项真实服务测试，2 项通过、7 项未选中；两容器均已
自动删除，没有连接既有开发服务。上述结果补充前一节的桩 Git 反例，不代表生产数据库已迁移。

### 2026-12-04 | #159 / #221 Outline 权威树读取与投影

前端复用共享 Outline 树 schema、项目级 query key 和统一只读重试策略。请求从 key 重建项目 ID，响应还须与请求项目一致；
空树是成功，切项目期间不借用旧树，迟到的旧响应也不进入新项目缓存。投影按服务端顺序遍历，节点身份始终使用 ID，
不新增实体缓存。真实 Hono GET 路由与前端 query 已连通；该集成测试的 service 是 fixture，不代表本次测试连接了 PostgreSQL。

首次审查发现嵌套组件在极深树上不可靠：相同的独立 Chrome 探针中，50、500 层可以渲染卸载，2,500 层旧实现超过
15 秒未完成；同等输入改为迭代投影、平面 DOM 后完整渲染并卸载。层级和同级位置通过 ARIA 明确表达；视觉缩进封顶后
显示具体层级，避免深节点在窄屏被挤出。2,500 层渲染/卸载已加入自动测试。另将 React key 临时改成 order 值后，
节点重排反例出现状态错位；恢复 ID 后测试通过，临时修改前后文件哈希一致。
对照参考：[TanStack Query Keys](https://tanstack.com/query/latest/docs/framework/react/guides/query-keys)、
[React 列表 key](https://react.dev/learn/rendering-lists) 和
[WAI-ARIA 层级属性](https://www.w3.org/TR/wai-aria/#aria-level)。

第二轮审查核对了跨项目迟到响应、HTTP 错误不重试、树内重复 ID、深层视觉层级与客户端无写请求等边界。两轮均为
主执行者自审，并非独立审查。环境未提供主动上下文压缩；上述记录是交接摘要，不表示实际发生了上下文压缩。
定向前端测试 8 项通过，前端 query 经真实路由的 fixture 集成通过；`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为
1,496 项通过、1 项可选外部模型测试跳过，Web 生产构建通过。沙箱内首轮全量检查因 `spawnSync git EPERM` 中止，
随后在正常权限下重跑通过。浏览器探针验证了组件而非工作台页面；完整页面交互和跨子任务链由 #226 验收。

### 2026-12-04 | #159 / #222 Outline 创建与未知结果

大纲创建表单及控制器消费 shared schema 和 `outline.create` 身份。一次操作冻结规范化 body、嵌套 metadata、key 和 trace；
网络未知、处理中及不能可信解析的响应只允许用户显式复用原身份继续确认。根和子节点成功后只失效当前项目权威树，
不在缓存插入临时节点。父节点从当前树消失时表单禁用提交，服务端仍是最终守卫；已知 not-found / order 冲突保留表单。

审查中用反例发现三处交接错误：unknown 通知中继续误加入旧 attempt、退休前排队的 executor 仍可能启动、创建成功后的
刷新可能复用写入前开始的旧读取。修复后均以同一反例通过；当前项目的失效会先等待旧读结算，并在会话退休或刷新超时
后阻止迟到的失效。已确认创建但刷新失败 / 30 秒超时仍保留成功结果和错误，不自动重发创建。真实 transport mock
验证 same-key / same-trace / same-body，真实后端与工作台页面的整合仍由 #226 验收。

两轮均为主执行者自审；环境未提供主动上下文压缩，本段交接摘要不表示实际发生压缩。#226 应让当前项目的页面 owner
持有创建控制器、提供来自权威树的活动父节点并在退休时 dispose；不得重建操作 key 或直接修改树缓存。
创建与查询相关定向测试 36 项通过；`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,520 项通过、1 项可选外部模型测试跳过，
Web 生产构建通过。参考 [IETF Idempotency-Key 草案](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header/)
的同 key / 同请求语义，具体错误和生命周期仍以本项目既有契约为准。

### 2026-12-04 | #159 / #223 Outline 字段编辑与未知结果对账

编辑控制器接受经共享 schema 校验的单节点或树中选中节点，冻结完整字段快照与 revision，构造最小 dirty PATCH；
不发送 parent/type/租户/用户或幂等键，也不乐观改写缓存。无改动时采用服务端同 revision 的响应。请求结果未知后
先读取权威树：完整目标字段一致且 revision 推进时收敛到观察到的节点；字段分叉进入冲突；revision 未推进时展示
服务端快照，由用户明确复核后才能再次保存。节点缺失、身份不符、revision 回退或同 revision 内容变化均 fail closed。
409 冲突保留原表单与 current，排序冲突保留表单并刷新；具体的 reload-only 交互由 #225 完成。

两轮主执行者自审中分别复现并修复了：字段已改变但响应仍返回旧 revision 被误判成功；对账开始的通知中控制器被释放后
仍启动读取；树节点携带 children 无法直接进入编辑；只比较 dirty 字段会把未编辑字段的并发分叉误判为成功。
另发现 #222 创建与本次编辑共用的 invalidation 在无活跃观察者或无缓存时不会重读树；原路径在两种条件下均以零次 GET
误报刷新完成。现在两者共用写后权威读取入口；旧读完成后会失效并确保读取写后树，会话退休和超时仍阻止迟到操作。
同一反例修复后通过，另覆盖 no-op 分叉、旧深层 metadata、非法出站字段、刷新超时及重入。#222 创建和 query 相关
回归包含在 78 项定向测试内。真实 transport mock 和预填旧树的 query 集成覆盖 PATCH 后读取，真实后端和页面整合由
#226 验收。参考 [TanStack Query 失效](https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation)。

环境未提供主动上下文压缩；上述记录是节点交接摘要，两轮审查均为主执行者自审，并非独立审查。
最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,564 项通过、1 项可选外部模型测试跳过；Web 生产构建通过。

### 2026-12-04 | #159 / #224 Outline 叶子删除与对账

删除入口仅显示当前可见叶子，确认时冻结节点快照、revision、`outline.delete` key 与 trace；服务端仍最终裁决
revision 和 `outline.has_children`。成功或未知结果均读取当前项目权威树，不乐观删除缓存；未知且目标已不在树中时
只报告观察到的结果，仍存在时由用户显式同 key、同 body 继续。409 保留原快照和 current，子节点冲突重读并提示
自底向上删除。成功但刷新失败或树仍包含目标时保留删除响应与刷新错误，不声称树已收敛。

两轮主执行者自审复现了读取失败仍能继续发送，以及合法 UUID 大小写不同导致同一目标被误判缺失；修复后同一反例通过。
后者在共享树查找处修复，并回归 #223。另覆盖确认前叶子变化、同身份 replay、子节点竞争、快照独立冻结、同栈重入、
会话退休、无缓存刷新与超时。真实前端 transport / QueryClient 加 mock 服务的测试保留同级节点；真实 PostgreSQL 与
页面装配由 #226 验收。删除、编辑、创建和 query 定向测试 109 项通过。

对照 [TanStack Query 失效语义](https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation)
和 [WAI 确认交互](https://www.w3.org/WAI/ARIA/apg/patterns/alertdialog/)；本次使用内联确认组，不标记未实现的 modal。
环境未提供主动上下文压缩；本段是交接摘要，两轮均为主执行者自审，并非独立审查。
#225 / #226 应在用户明确加载 current 后建立基于新 revision 的新删除操作和新 key；加载动作本身不发请求。
最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,595 项通过、1 项可选外部模型测试跳过；Web 生产构建通过。

### 2026-12-04 | #159 / #225 Outline reload-only 冲突

冲突状态机独立复制并冻结 PATCH/delete 本地操作与服务端 current，校验项目、节点、revision、请求快照及删除身份。
关闭、复制和稍后处理保留冻结状态；明确加载 current 才原子替换节点与字段表单，不发写请求。页面 owner 应在发起操作时
捕获 generation，收到冲突时将该 generation 交给控制器；加载后必须新建基于 current 的操作，删除再次确认使用新 key。
旧 mutation 代次和旧对话框代次的回调均不得覆盖新证据或解冻写入口。畸形 current、未知操作和身份不符均 fail closed。

两轮主执行者自审复现并修复未知事件默认解冻、关闭后的旧加载动作解冻、卸载后迟到回调抛错，以及旧复制失败污染重开
对话框；同一反例回归通过。覆盖 PATCH/delete、精确本地字段复制、深层历史 metadata 与特殊自有键、重入和零 fetch。
定向测试包含通用对话框和三种大纲命令，共 135 项通过；关闭、重开和迟到冲突的 27 组三步排列均保留首个证据。

真实 Chrome 145 使用组件 fixture 分别以 1440×900 和实际 390×844 视口渲染；对话框为 native modal，焦点在框内，
关闭恢复原焦点，两侧内容可见，无横向溢出；旧按钮不能解冻，明确加载后为 revision 2，页面 `fetch` 调用为零。
移动端对话框左右边界为 12 / 378px；测试结果与截图临时保存在 `/tmp/nm-225-browser-results.json` 和
`/tmp/nm-225-{desktop,mobile}.png`。这是独立组件 fixture，非 #226 工作台页面；Chrome 后台日志有 GCM 连接尝试，
上述零 fetch 只指页面动作，不代表浏览器后台流量隔离。参考 [WAI modal dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)。
环境未提供主动上下文压缩；本段为交接摘要，两轮均由主执行者自审。
最终 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,617 项通过、1 项可选外部模型测试跳过；Web 生产构建通过。

### 2026-12-04 | #159 / #226 Outline 工作台页面整合

Outline route 在现有 WorkspaceShell 中装配项目权威树、创建、节点编辑、叶子删除与 reload-only 冲突。页面选择只记录
node ID，操作会话按节点保留未保存内容和未结算身份；项目切换时释放旧会话，权威树移除节点后不再展示可写表单。
成功的创建按响应 ID 定位，成功的删除清除选择；所有刷新仍走 feature 的当前项目 query，不在页面手写 fetch、query key
或乐观树更新。真实 API 在首次创建后返回的父子关系、四字段 PATCH、数字排序及叶子删除均已在浏览器读回。

首轮主执行者自审复现了删除冲突加载 current 后旧确认仍使用旧 revision，以及权威树已移除父节点、旧表单尚未重渲染时
仍能发出子节点创建；修复分别在节点操作 owner 与页面创建 owner 核对当前状态。同一反例在旧实现失败、修复后通过。
根节点创建同样要求当前树可用，已发出的未知创建仍保留同 key / 同 body 继续确认。第二轮主执行者自审复核项目切换后
迟到创建响应、StrictMode 重放、已删除节点的旧引用和只读对账；两轮均非独立第三方审查。环境没有主动上下文压缩入口，
本段是交接摘要，不表示已主动压缩。

真实验收使用固定 Playwright Core 1.65.2 和本机 Chrome 145，经过实际 Next 同源代理、dev 登录、Hono API、
独立 PostgreSQL/AGE 及 Valkey，覆盖空树到根/子创建、四字段 PATCH、双标签页 PATCH/delete 409 和显式手工重做。
冲突两侧快照可见，加载 current 不发写请求，删除重做使用新 revision 与新 key。桌面 1440×900、移动 390×844 的
实际视口均无横向溢出；截图和请求记录保存在 `/tmp/nm226-artifacts` 与 `/tmp/nm226-repo-e2e-final.log`。测试项目直接
在隔离数据库中建立，Gitea 仅为未调用的占位配置；未使用现有开发数据库、缓存或真实模型。临时容器和服务已清理。
可复用入口为 `pnpm test:e2e:outline`，环境变量和仅对本机空测试项目写入的要求见脚本；该浏览器路径不属于默认 verify
或现有 CI。相关前端定向测试 145 项通过；`LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,641 项通过、1 项可选外部模型
测试跳过，Web 生产构建通过。目标分支 CI 待提交推送后按确切 SHA 记录。

### 2026-12-04 | #200 发布后的 L2 草稿规范空状态

普通 publish 与内容未变的 publish 在原有三锁条件更新中同时清空草稿正文、会话和更新时间，并恰好推进一次
draft revision。revert 的正常与无变化分支继续保留所有草稿字段。历史残留归一与数据库 CHECK 留给 #201。

修复前在隔离 PostgreSQL 中复现两种 publish 均留下旧会话；修复后回归两种路径、三项最终围栏失配、revert 和同 key
重放。事件、版本或幂等成功写失败时检查完整草稿与事务回滚；可重试故障以同 key 恢复，不重复创建业务版本。
测试使用隔离数据库和临时 Gitea，不触碰真实项目。两轮审查均由主执行者执行，环境无主动上下文压缩入口；本段是
交接摘要，不表示发生了主动压缩。隔离 PostgreSQL + Gitea + Valkey 的全量数据库套件为 367 项通过；主机 Next 测试因
现有文件监听配额耗尽返回 500，在不调整系统配置或停止现有进程的条件下，以独立 UID 的临时容器重跑 7 项均通过；
同一容器中的 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,641 项通过、1 项可选外部模型测试跳过。目标分支 CI 以 Issue
验收记录为准。

### 2026-12-04 | #159 / #181、#252–#255 自动审核联合交付组

按用户确认的联合范围，Rule 的作者意图和审核基线进入共享合同与持久报告；Writer 在任务起点冻结完整 Rule，
publish/revert 首次校验后将基线写入幂等 operation_context。内容无变化但提交重审时追加重审事实，不新增章节版本。
三种触发源均在进入 REVIEWING 的事务中持久化自动审核请求，提交后唤醒仅用于降低延迟。Reviewer 只消费请求冻结的
基线，成功报告/状态与最终失败结算分别在事务内原子落账；ChapterResource 只投影审核状态，不由 GET 启动模型。
历史 Rule PATCH 逐字段未改的 intent 原样保留，新增或实际编辑的意图才规范化摘要。

系统扫描按原始 request 事件分页并隔离损坏请求与损坏结算，允许已结算空页并继续向后；Reviewer 在租户事务内再次
验证身份、来源、成员、版本和唯一有效结算。真实 PG 反例覆盖损坏项在页首/中/后、lookahead、跨租户伪结算与微秒游标；
同一 cause 的损坏事实不会冒充成功。终态同 key replay 不读取当前 Rule；外部提交成功而 PG 回滚后恢复复用首次快照。
完整基线预算不足在调用模型前失败，历史缺快照时 fail loud，不用当前数据伪造历史事实。

Coordinator 使用 post-commit 定向唤醒、启动恢复和 30 秒周期扫描，每进程最多一个派发。用户进一步确认扫描专用
system 只读池最多 1 连接，客户端截止后销毁并在下次重建；数据库总连接耗尽时，已运行 API 不因该池主动退出，
请求保持未结算并记录安全原因。API 原有共享池启动硬断言与其他数据库请求的失败语义不变。实际隔离 PG 复现共享池
饱和时旧关闭被阻塞，修复后独占池不等待；本机故障代理证实服务端 SQL timeout 不等于客户端收到结果，运行期看门狗
可销毁并重建。独立低连接上限 PG 的全部非保留连接耗尽时得到 53300，释放一条后无需重启即可恢复；错误角色无法
访问工作集。销毁自身失败时阻止新池盲目创建，并在关闭时上报。数据库连接预算、健康检查与积压指标的限制见部署文档，
未读取或修改生产配置。

主执行者两轮自审分别复现并修复同 key replay 误读现行 Rule、损坏 settlement 隐藏请求、连接池等待绕过 SQL timeout，
以及 deadline 摘除池后销毁失败被关闭流程吞掉；对应反例均已回归。真实 PG 与 mock Gateway 还覆盖两个 Coordinator
barrier 同时竞争，仅有一条 provider/task/report/usage 链，丢失唤醒和停机提交后分别由周期扫描及重启恢复。真实
PG + 隔离 Gitea/Valkey 的生产组合根验证 Writer 自动审核到 USER_REVIEW、同 key 重放、启动失败回收和关闭失败上报。
环境没有主动上下文压缩入口；本段为交接摘要，两轮均为主执行者自审，不代表独立第三方审查。最终全量测试和目标分支
精确 SHA/CI 以交付验收记录为准。隔离 PostgreSQL/Gitea/Valkey 全量数据库回归为 26 文件、436 项通过、2 项按条件跳过；
连接耗尽实验在单独低上限 PG 中显式执行通过。相同生产代码的隔离容器 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 为 1,741 项
通过、1 项可选外部模型测试跳过；随后新增的默认 12 秒 / 5 秒计时与实验隔离检查另行通过定向验证。

### 2026-12-04 | #159 / #227 Rule 列表与精确筛选

Rule 列表按 project 与规范化 chapter/volume filter 使用独立 query key，缺省筛选在 key 中显式为 null、HTTP 中省略；
每页固定 20 条，cursor 只来自 pageParam，客户端验证响应身份、顺序与分页链。精确章节选择复用同一查询，不乐观修改缓存。

主执行者两轮审查分别复现刷新损坏后继续翻页、以及刷新已启动但 React 尚未重绘时旧状态取消刷新两个竞态；
修复后读取缓存中的实时 fetch 状态，损坏刷新不再翻页，多消费者的并发翻页合并，并验证正常新 cursor 与终页。
真实 PostgreSQL + Hono GET 覆盖四种筛选与跨页；测试仅使用隔离数据库。环境无主动上下文压缩入口，交接摘要
不代表实际压缩；精确测试总数和目标分支 CI 在 Issue 验收记录中给出。

### 2026-12-04 | #186 跨进程 Coordinator 补充验收

在同进程双 Coordinator barrier 与跨进程 Reviewer claim 之外，新增两个独立 Node 进程的 Coordinator 回归：
父进程的 provider 等待期间，子进程从真实 PostgreSQL 定向读取同一未结算请求并竞争，观察到 in-progress 且不调用
provider；放行后仅有一条 task/report/usage 链并进入 USER_REVIEW。定向扫描夹具不替代系统分页测试；测试使用隔离
数据库与 mock Gateway，不连接生产。精确提交和 CI 见 Issue 验收记录。

### 2026-12-04 | #159 / #228 Rule 创建与结果确认

创建表单直接使用 shared Rule/AuthorIntent 合同；默认卷 null 交由服务端解析，响应采用真实 Rule 与卷 ID。每次操作
冻结 key、trace 和 body，未知结果只以原身份继续确认；成功后刷新当前项目全部 Rule 筛选，不乐观插入缓存。章节冲突
保留表单并跨卷重读精确章节，空细纲只提示暂不能用于 Writer。

主执行者两轮审查覆盖双击合并、typed POST 断线后同身份重发、成功但列表刷新失败、非法或超限 JSON 零请求、
合法意图规范化、冲突旧请求迟到及会话退休。完整门禁与目标分支精确 CI 见 Issue 验收记录；环境没有主动上下文压缩
入口，交接摘要不代表实际压缩。

### 2026-12-04 | #159 / #229 Rule revision PATCH 与未知结果对账

Rule 编辑只发送 revision 和实际修改的完整字段；未修改的受控键及历史作者意图原文保留。PATCH 不携幂等 key，成功
后失效当前项目的全部 Rule 筛选；结果未知时精确重读 chapter/volume，按目标匹配、revision 分叉或未推进收敛，
没有自动重发或乐观写入。

主执行者审查以 typed GET 和 mock 响应复现返回其他项目、卷或章节时被误归为普通结果未知；修复后复用 Rule list 权威错误分类并
锁定错误身份或损坏结果。代理非 JSON 502 等无法判定的读取故障仍保留重读入口，保存继续锁定。隔离 PostgreSQL
验证历史 intent、revision 与跨项目约束；旧 GET 迟到、no-op、完整字段和三种对账分支另有定向测试。环境无主动
上下文压缩入口，交接摘要不代表实际压缩；精确门禁与 CI 见 Issue 验收记录。

### 2026-12-04 | #159 / #230 Rule reload-only 冲突

Rule 冲突冻结本地输入、请求基线和服务端 current；关闭、重新打开、迟到事件和复制不解冻或替换证据。只有明确
加载服务端版本才在本地切换到新 revision，后续保存必须由用户重新发起。损坏状态、错误身份或无效版本关闭写入口。

主执行者两轮审查覆盖 27 组事件排列、旧对话框回调、异常 getter、复制失败迟到以及零请求加载；复现并修复旧冲突的
复制失败提示在新冲突中残留，以及同一对话框较早复制失败覆盖后一次成功；提示现在按冲突代次、对话框版本和复制操作隔离。真实 Chrome 在
1440×900 和 390×900 的隔离组件夹具中确认模态焦点、视口内边界与加载动作零 API 请求；该夹具使用真实组件和
样式，不替代 #231 的 Next/API 端到端。环境无主动上下文压缩入口；交接摘要不代表实际压缩，门禁与 CI 见 Issue。

### 2026-12-04 | #159 / #231 Rules 工作台集成

项目 Rules 页面装配权威筛选、分页、创建、完整字段编辑和 reload-only 冲突控制器；页面选择只保存 Rule ID，
筛选或项目变化时解除旧选择，未结算操作和本地草稿保留在当前项目会话中。创建成功但列表刷新失败后，用户重读
按响应中的真实 ID 与卷定位；空细纲只提示不能用于 Writer。列表同 revision 的内容异常关闭写入，只有用户重新
读取并重新证明基线后才能恢复；若 revision 已前进，仍须明确放弃草稿并加载当前版本。

主执行者两轮审查复现并修复读取恢复死锁，以及刷新开始或缓存更新后、React 尚未重绘时旧表单仍能写入的竞态。
写入和选择改为在 Rule 查询 owner 读取实时缓存状态；筛选切换同步关闭旧作用域。回归覆盖刷新中、更新已入缓存
和筛选切换的同事件周期反例，并验证正常编辑、草稿保留和冲突处理。环境无主动上下文压缩入口；本段是交接摘要，
不表示主动压缩，两轮均为主执行者自审。

实际 Next、API、隔离 PostgreSQL 与 Chrome 验证 23 条规则、四种筛选、分页、默认和显式卷创建；通过转发真实请求
后丢弃响应模拟同 key 创建重放与 PATCH 未知结果三分支，验证 409 加载 current 不写入、需用户手动重做。1440px 与
390px 页面实测无横向溢出；没有访问生产数据、真实 Gitea 或模型。完整门禁与目标分支精确 CI 见 Issue 验收记录。

### 2026-12-04 | 发布和回退的完整审核基线与在审版本保护

旧实现的六个入口反例全部复现。首次提交和同 key 恢复的四例均在写入幂等上下文时触发 PostgreSQL 23514。
另外两例在已有报告、同 Rule 再次送审时成功改写正文，章节 revision 从 9 变为 10，旧请求仍绑定 9 和原 SHA。
回读原记录，详情投影报 `system.unknown`，派发报 `review.auto_request_not_found`。

迁移 0016 仅为发布、回退的完整 Rule 快照预留 3 MiB，普通恢复身份仍限 4 KiB。边界用例同时用满细纲、两组
JSON 字节额度和 20 个意图 ID，并覆盖控制字符转义及科学计数展开。实存上下文分别为 2,338,641 和 2,338,640
字节。Gitea 提交后丢响应、Rule 随后更新时，同 key 仍复用原提交，审核事件逐字段等于首次快照。
在审时两个写入口只读核对本文件 SHA 和正文，只有已登记的同一版本能复用。改变版本的请求在写 Gitea 前返回
422，重放仍为 422，原请求可完成并产出对应报告。真实 Gitea 另验证 2,000 个汉字细纲和同内容历史 SHA 的复用。

两轮自审分别核对 SQL 字节边界、降级保真，以及无变化短路、文件 SHA 漂移、孤儿补登和最终 revision 校验。
隔离库完整回滚并重施 16 个迁移。默认 `pnpm test:db` 通过 449 项，跳过 3 个条件入口，低配隔离库另通过连接耗尽用例。
宿主 Next 遇到文件监听配额耗尽，独立用户的离线容器使用相同源码和依赖执行 `pnpm verify`，通过 1,836 项，
跳过 1 项真实模型 smoke。累积多轮数据的库首个扫描页含 8 份大快照，另测扫描池关闭为 212 毫秒，超过既有测试的
200 毫秒阈值，关闭完成时共享查询仍在执行。环境未提供主动上下文压缩，本段记录交接与验证证据。

### 2026-12-04 | 审核升级、历史请求重放与工作台刷新复核

复跑上一轮两个 P1 的完整 Rule 快照首次提交、同 key 恢复及在审正文保护。两份评审另有七项重复，涉及历史 Rule
读取、来源与冻结基线预检、失败结算并发重放、Rule UUID 大小写、旧创建摘要哈希、大纲表单刷新与 Rule PATCH
只读对账。前一份评审单独指出的 Reviewer 关闭和筛选会话回收也在旧代码上复现。

旧代码中，一页二十条 Rule 只需含一条 `{"author_intents":["cue"]}`，GET 就从 200 变为 500。新 runner 在真实
0013 库停止，报告受影响 Rule ID，回读确认原始钩子、revision 和迁移账本均保留。显式修复测试记录后，
17 项迁移完成全量 up、down、up。0017 为此前已应用 0014 的库补做同一预检。旧 publish、revert 和 Rule 创建
按原始哈希读取升级前终态，新增请求继续校验完整基线和规范化摘要。

真实 PostgreSQL 验证了两个事务交错时，重复派发第一次即可重放原失败，以及外部事务仍持有行锁时 Reviewer 已关闭、
幂等记录仍可恢复。生成预算超限在 HTTP 流建立前返回可重放的 503，报告所需 token 和预算，未调用模型或写
Gitea。201 条后续状态事件也不会遮住 Writer 的首次 v2 快照。扫描池关闭用 PostgreSQL 锁屏障验证先后顺序。

本地数据库全套 465 项通过，3 个条件入口跳过，低连接配额实例另通过全局耗尽后恢复用例。独立 Valkey 套件
19 项通过。宿主 Next.js 的 `/projects` 首次编译触及 inotify 配额，独立用户的离线容器使用相同源码和依赖运行
`pnpm verify`，1,842 项通过，真实模型 smoke 跳过。真实 Chrome 在 1440px、390px 视口使用受控 HTTP 响应操作
工作台，验证干净表单追上 revision、本地草稿显式加载，以及 PATCH 结果未知时只读复核且只发一次写入。
两轮自审分别核对迁移与重放边界、并发与资源生命周期。验收范围为本地。

### 2026-12-04 | 审核升级、扫描与工作台的十二项复核

以同一批反例比较修复前后的工作树。前端 7 个测试文件先有 13 项失败，修复后原组 147 项通过。
真实 PostgreSQL 的迁移、扫描与并发执行反例先有 8 项失败，同组复跑 22 项通过。

- 在审章节预检按项目可见性取数，并与章节详情共用审核投影。已归档项目可升级，活动章节已有成功报告或最终失败凭据不匹配会阻断升级。
- 扫描按页核对请求、触发和结算事件，保留软删项目的审计事件及游标。真实连接空闲回收后撤销角色的 `BYPASSRLS`，旧实现仍执行扫描，新实现在事务回调前拒绝。
- 协调器和 HTTP 恢复请求同时审核不同章节时，修复前模型调用峰值为 2，修复后为 1。排队期间无已提交的幂等占用，第三个已结算请求可立即重放。
- 0014 回退覆盖空库、重复执行和已有基线保护。另用表锁固定并发提交时序，复现原检查漏过新写入的报告。先取 DDL 所需锁再读基线后，回退被拒绝，原行和基线列均可回读。
- 大纲创建、删除、Rule 创建和项目创建共用重放失败判断。原写入丢响应后再遇前置 403，仍可用原 key、body 和 trace 继续。大纲删除保存了确认时的未提交表单，409 后可复制原稿。
  将创建控制器接入 Hono 的实际 CSRF 中间件和 PostgreSQL，第一次提交后丢弃响应，第二次让令牌失效。旧表单放开后改标题重提，库中产生 2 个节点和 2 条事件。修复后按原身份确认，回读为 1 个节点和 1 条事件。
- Rule 创建冲突与 PATCH 对账在离线销毁后检查到缓存查询已回到 idle。项目 404 或失效游标会撤掉旧列表和写入口，可恢复的分页错误仍能重试。两个活动筛选错开刷新时，连续两次保存分别提交 revision 1 和 2。

隔离 PostgreSQL 16 完成 17 项迁移的全量升级、回退和再升级。数据库套件通过 475 项，3 个条件入口默认跳过。
六连接专用实例另通过全局耗尽恢复用例，Valkey 通过 19 项。真实 Chrome 在 1440px 和 390px 下使用受控 HTTP 响应，验证了连续保存、后续页错误、复制删除冲突草稿和显式加载服务端版本。
宿主 Next 编译 `/projects` 时触及文件监听配额。独立非特权用户的离线容器使用同一工作树源码、Node 24.18.0 和锁定依赖运行 `pnpm verify`，1,852 项通过，1 项需真实 DeepSeek 凭据的测试按默认条件跳过。

### 2026-12-05 | 跳过审核并发与恢复扫描的根因修复

按 review 的两个反例先比较旧实现和修复结果。publish/revert 在预检后、最终提交前并发修改 Rule，
旧实现六个 created/reused/recovery 组合均放行；最终事务现在按 Writer 同一锁顺序持有 Rule 共享锁并复核报告基线，
六个组合均拒绝跳过审核。真实 PostgreSQL 和 Gitea 同时验证：提交后发生并发更新时业务事务不落新版本，
同 key 重放原失败；跨存储残留 commit 仍依既有对账契约处理。

恢复扫描原先每轮遍历全部历史 request。按用户确认的工作集设计，迁移在锁定事件写入的事务内复用运行时校验回填，
新旧应用的 request/settlement 通过事件触发器维护候选，租户事务比较代次后才移除合法终态；损坏项仍留待诊断。
测试覆盖 128 条已结算历史、并发更改代次、跨租户、损坏事件及项目软删除，扫描按候选页而非历史事件推进。

后续自审用真实连接池复现旧终态清理在共享业务池饱和时无法关闭。按用户确认的方案，清理懒建独占的 app-role 单连接池，
与 system 只读扫描池共用截止和回收实现；两者均在实际事务连接上验证角色。测试覆盖业务池饱和、网络静默和断开、
权限变化、持锁超时回滚、关闭幂等及回调迟到，并在失败后检查工作项和恢复结果。

Node 22.22.0 下，隔离 PostgreSQL 16/Gitea/Valkey 的完整数据库套件通过 492 项，3 个条件入口跳过；
六连接专用库另通过全局连接耗尽后恢复用例。离线隔离容器的 `pnpm verify` 通过 1,856 项、跳过 1 项外部模型 smoke，
另有 285 项 integration 通过，应用生产构建成功。Node 22 对空隔离库实际执行全部 18 项迁移；迁移 runner 的
empty/repeat/up/down/safe-empty 和失败关闭回归通过。真实 Chrome 经本机 Next/API、隔离 Gitea 和新建数据库
再次通过 Outline 与 Rules 两条验收脚本。上述为本地证据，目标分支 CI 在提交后另行核验。

另在隔离库执行包含 5,000 条合法历史终态的真实 0018 回填：已结算候选剩余 0，待处理和损坏候选各保留 1 条，
账本记录 1 条；该数据集本机耗时约 1.6 秒，不作为生产容量承诺。环境未提供主动上下文压缩接口，审查阶段使用
交接摘要续接工作，不能将摘要视为已实际压缩。

### 2026-12-05 | 旧版在审章节升级兼容

原库只读核查发现 1,549 个活动在审章节均没有自动审核请求；旧版写链本来允许这种状态。原预检反例先失败，
按用户确认的设计，0014/0017 保留对已有损坏请求的阻断，0019 在持锁复查后只为无请求旧章节写不可变、租户隔离的
未解决标记；章节详情返回 `legacy_unresolved`，不伪造审核请求或调用模型。有标记时回退被拒绝。

在专用 PostgreSQL 容器中以 1,549 条合成章节、118 个空 Git ref 和 680 个无章节事件复现规模，完成 0013→0019、
预检失败后重试、重复迁移及回退保护；项目、章节、规则和事件的迁移前后摘要一致。真实 HTTP 路由验证可见状态、
跨租户 404 和损坏请求 fail-closed。双连接锁屏障验证并发 Rule 写入后预检不会漏读；回退并发标记测试验证先取锁再检查。

两轮自审补上无效章节 revision 的预检和测试库创建失败时的清理所有权保护。空隔离库 19 项迁移完成 up/down/up；
`pnpm test:migrations` 通过，完整 PostgreSQL 套件 501 项通过、3 项条件跳过；`pnpm verify` 1,861 项通过、1 项跳过。
代码检查及定向复测通过。原库完整复制到测试库的请求被自动审批拒绝，故没有使用原库副本验证；原库仍停在 0013，
实际升级需停写并确认备份。环境未提供主动上下文压缩接口，本次以交接摘要延续审查，不视为实际压缩。

### 2026-12-09 | 本地开发关闭诊断与待确认方案

pnpm 10.30.2 + tsx 4.23.12 的伪终端对照显示：模拟清理完成后仍可能出现 `Failed`；较慢清理时 pnpm 可能先返回，
tsx 独立运行超过 5 秒会强杀子进程。Node 22 原生 watch 的小型隔离样例等待 7 秒清理后重启了被导入的 TypeScript 依赖；
完整应用和 macOS 尚未验证。终端前台原型能等待清理，但后台直接终止 pnpm 的原型暴露了孤儿风险，不能作为完成的修复。

两个先前失去父进程的本地 API 没有监听端口，四个 PostgreSQL 连接均空闲超过五小时且无活动事务；SIGTERM 超过 45 秒无效后，
仅对这两个 PID 强制终止，并确认进程与连接消失。开发启动管理的候选设计、退出码取舍和验收条件已写入运维文档，待用户确认；
尚未修改开发启动代码，也未证明这两个旧进程由本次 Ctrl+C 产生。

补充区分外层 pnpm 退出和启动管理进程自身异常退出：后者不能靠自身保证回收，候选方案需独立监督，并保留系统故障、
强杀后的业务收尾及外部服务边界；此处仍是待确认设计，未启用 systemd 或其他监督服务。

继续只读追查发现此前保留的独立试用环境有两组共 8 个 API/Web 相关进程：启动管理器已消失，两个 pnpm 进程被 PID 1 收养，
API 仍连接试用 PG/Valkey，Web 仍监听试用端口。其临时停止脚本仅按管理器匹配，实测匹配为空时会误判已停止；
退出管理器的具体原因未知。试用 API 健康检查 200，Web 首页超时，Next 进程约占 12.5 GiB RSS 和一个 CPU 核心；
未分析其占用原因，未终止该用户此前要求保留的环境，也未调用其可能误停数据服务的停止脚本。

独立临时目录中使用实际 pnpm/tsx/Next 和模拟 API：单次 Ctrl+C 时等待 7 秒的模拟清理未完成；向后台根 pnpm 发送
SIGTERM 后约 0.1 秒根进程退出，3 秒后 8 个内部进程仍存活。实验通过独立子回收器追踪和清除自己的进程，最终无剩余；
未使用现有数据库或试用环境。本次仍仅排查并完善待确认方案，未修改项目启动代码。

进一步保持交互 shell 不退出，排除终端关闭干扰：Ctrl+C 后外层 pnpm 先退出，模拟 API 在 3 秒时仍在清理、6 秒时
已消失且未完成 7 秒清理；1 秒清理的对照正常完成，但仍出现 pnpm `Failed`。试用启动方式的独立对照向进程组发
SIGTERM 后，直接 pnpm 约 0.016 秒即退出，模拟 API 在 2 秒时仍存活并于约 7 秒完成清理；启动器只等待 pnpm，
无法据此断定整个组已退出。实验进程最后均已回收；试用管理器消失的原始触发原因仍未知。

用户授权后，通过试用 API 将唯一活动项目软删除，复核试用库活动项目 0、删除事件 1；随后向已核实的两组共 8 个
试用应用进程发 SIGTERM，约 2.75 秒后进程退出，试用端口释放且试用数据库的应用/系统连接为 0，未使用 SIGKILL。
移除带 `nm_trial_89ef249bbd` 项目标识的 4 个容器、4 个卷、网络及 `/tmp/narrative-trial-2qr0iyv7` 临时管理目录。
原生四个 Docker 服务仍健康，原库总项目 16,316、活动项目 15,892、迁移记录 19，与删除前相同。

用户确认今后共用本机原有服务，测试允许使用同一 PostgreSQL 服务内的临时测试库及共享服务内专用测试数据。
只读核对发现 `test:db` 当前直接加载 `.env`，真实 PG 测试会临时改变集群级 `app_user` 的 BYPASSRLS 属性，
迁移脚本还会改动集群角色，不能把分库误认为已隔离。该测试架构和实际保护尚未实现，不能对原库直接运行相关测试。
Linux 用户级 systemd 的临时模拟单元中，管理进程 SIGKILL 后子进程收到 SIGTERM、完成 2 秒清理并退出；
该单元和实验进程已移除。这只证明单个场景，不能代替完整进程管理方案或真实应用验收。

用户已确认开发进程关闭和统一服务内隔离测试数据方案；后续实现须保留原始迁移文件，区分本机角色映射测试与 CI
原始 SQL 验收，正常 Ctrl+C 返回 0 的退出码取舍也已确认。方案确认不等于实现或验收完成。

### 2026-12-10 | 统一本机服务与开发进程回收

已将开发入口接入独立监督者，API 使用受管监听器，保留共享源码及策略 YAML 的热重载；Next 的受管子进程留在同一进程组。
真实 API/Web 在原有服务内的专属测试数据上完成 HTTP 检查，单次 Ctrl+C 后 pnpm 返回 0，API 的 Valkey 连接关闭，
受检进程及端口均已释放。Linux 模拟进程覆盖 7 秒关闭、重复信号、外层启动器终止、启动器和监督者强杀、启动失败、
关闭失败、缩短预算的超时强退、独立 API/Web 入口及源码/YAML 热重载；11 项回归通过。针对 Next 脱离子进程的对照中，
关闭归组处理会使管理器提前返回，开启后会等待其结束。当前 API 源码与配置监听约 193 条 inotify 记录，实际数量随文件变化。

`test:db`、迁移回归和运行时检查使用原 PostgreSQL 服务内的专属数据库和角色；需要时创建专属 Gitea 组织。
本机迁移使用角色名映射副本，原始 SQL 和共享角色路径仍由 CI 配置在独立 runner 验证，尚未运行远程 CI。
数据库集成套件在增加入口保护前完成 501 项、跳过 3 项；入口保护后包含嵌套进程的审核套件复测 66 项、跳过 2 项。
0003、0008、0009、0019 和迁移 runner 回归通过；Valkey 19 项通过，断线测试从同一服务精确断开本次客户端。
数据库测试的外层进程终止、管理进程强杀和工作进程强杀均验证了进程组、专属库、角色及组织最终回收。

两轮复审修正了清理循环漏删第二个测试角色、Valkey 控制连接可能指向另一服务、Next 脱离子进程及关闭错误传播。
四个遗留测试角色按专属标记删除并复验；最终专属测试库和角色均为 0，原库项目总数 16,316、活动项目 15,892、
迁移 19 条，共享 `app_user` 和 `system_role` 的 superuser/BYPASSRLS 属性未变化。四个原有数据服务健康；
令牌不允许全局列举 Gitea 组织，21 个已知测试组织逐一查询均返回 404。

`pnpm verify` 通过，默认测试 1,872 项通过、1 项条件跳过；随后针对监听收窄等改动补跑相关生命周期、类型和 lint 检查。
macOS、远程 CI、监督者同时失效或程序自行脱离受管进程组的情况尚未验证。环境未提供在每个节点主动压缩的接口，
本次使用自动上下文压缩和交接摘要；摘要不视为主动压缩。

### 2026-12-10 | 审核迁移与测试资源清理复审

逐项复现审查意见：新增开发和测试辅助文件未进入普通 diff；大小写不同的章节流会使已有审核请求被误判为缺失；
受管迁移目录创建失败时退出清理会删除同名既有目录；项目在详情投影期间软删除会错误返回 500。真实 PostgreSQL 和
HTTP 反例在修复前失败、修复后通过。进一步构造同一章节存在不同物理事件流的反例，发现不能跨流比较 revision，现由
预检和投影拒绝这类不明确状态；同一物理流仍按最新 revision 处理。迁移回填、预检和只读投影统一识别大小写等价的
章节流。详情投影在报告证据不一致前复核项目可见性，覆盖普通请求、历史标记及含正文的详情入口。

0019 脚本只清理自身成功创建、且归属标记仍匹配的目录；迁移 runner、测试监督者及运行时检查也核验目录归属，
预先拒绝已存在的测试目录。测试覆盖同名目录、标记变化和符号链接；标记不匹配时保留目录并报错。新增依赖以
intent-to-add 纳入 diff，不暂存文件内容。以干净 HEAD 应用补丁并逐文件对照工作树成功。

`pnpm verify` 通过：1,877 项通过、1 项跳过；`pnpm test:db` 通过：511 项通过、3 项跳过，之后新增的同流最新
revision 两个反例单独通过。0019 合成旧库升级、失败重试和回退保护、`pnpm test:migrations`、`pnpm test:runtime`
均通过；运行时检查的 12 次 API 和 8 次 Web 请求成功，退出后临时端口释放。初次完整检查因测试文件格式失败，
格式修正后重跑通过；沙箱内曾出现子进程 EPERM，相关检查改在本机执行。

原库只读统计显示 1,549 个在审章节、零自动审核请求、零大小写错误标记和零多流冲突；原库项目总数 16,316、
活动项目 15,892、迁移 19 条未变，测试库及专属角色数均为零，原有四个服务健康。对当前无审核请求数据的一次
只读查询计划对照，旧查询与大小写兼容查询分别耗时约 14.5 ms 和 11.7 ms；该结果不代表存在大量审核请求时的性能。
原库已有 0019，本次未重放原库迁移；远程 CI 和 macOS 尚未验证。环境不提供主动上下文压缩接口，审查使用交接摘要，
不将摘要当作实际压缩。

### 2026-12-10 | 测试迁移目标与旧版审核结算的三项 P1

在 `dev` 的 `d0358f1` 基线上核实三项反例。postgres.js 3.4.9 解析测试 URL 时，路径给出的库和实际启动参数中的库可以不同。
旧监督者对三条带身份覆盖参数的配置都尝试了连接。新入口在连接前拒绝这类配置，先在保留的管理连接上核对建库目标，
再在引导账本和执行各版本迁移的事务内核对实际库名、管理角色、集群标识与本次库标记。真实 PostgreSQL 回归逐项替换期望身份，
验证任一不符时首条 DDL 的回调均未进入。参考 [postgres.js 启动消息](https://github.com/porsager/postgres/blob/v3.4.9/src/connection.js)
和 [PostgreSQL 16 会话及控制数据函数](https://www.postgresql.org/docs/16/functions-info.html)。

旧 Reviewer 把大写流上的成功报告和最终失败都写进了小写流。跨流版本较小时工作集未结算，较大时解析器反而接受了错误终态。
现在从解析请求起保留完整的物理流名，结算仅比较同一物理流的版本。二轮复审还复现了另一种旧数据：载荷中的章节、用户 UUID
也为大写时，扫描可以派发，但上下文组装报错。派发和业务查询改用规范 UUID，冻结载荷保留原值，恢复旧任务时按 UUID 核对章节。

同租户、同项目的损坏请求仅改流名时，旧预检通过、0019 写入不可变标记、详情返回 HTTP 200 `legacy_unresolved`，
扫描器却报告 `invalid_request`。现在预检、回填和详情均从流名、项目内的实体 ID 和载荷章节 ID 识别候选。
原反例会阻断升级，已有标记也无法掩盖损坏，详情返回 HTTP 500 `system.unknown`。真正缺失的旧请求、其他租户或其他项目的
无关请求，以及同一物理流按最新版本读取均有回归覆盖。两轮复审使用交接摘要，环境没有可调用的主动上下文压缩接口。

最终本机 `pnpm verify` 通过，默认测试 1,880 项通过、1 项跳过。`pnpm test:db` 在同一原生 PostgreSQL 服务的专属临时库中
运行，523 项通过、3 项跳过。0019 独立夹具以 1,549 个在审章节验证升级与失败重试，`pnpm test:migrations` 迁移往返检查通过。
测试前后只读核对业务库，均为 19 条迁移、16,316 个项目、1,549 个历史审核标记、零自动审核请求。测试退出后集群中的临时测试库
和专属测试角色均为零。

### 2026-12-10 | 迁移目标、历史再次送审和测试进程的 P1/P2 复审

本轮覆盖 3 项 P1 和 11 项 P2。0019 夹具从已核验的值生成私有配置，所有重建测试库登记运行标记。
在两个自有库中交叉指定配置，正向与回退均在创建账本前拒绝写入。用同一管理员和缺失、错误的标记验证拒删，
另跑 0003、0008、0009、0019 入口及迁移往返。0019 验证了 1,549 个旧在审章节。

历史审核成功后，新发布、复用发布、新回退、复用回退四条真实 HTTP 链路在旧版均是写入 201、随后详情 500；
修复后读回 200 和新请求的 queued 状态，数据库回读来源与请求位于原物理流。用固定旧提交
`d0358f1` 的 0018 SQL、分类器和回填重建已被排除的历史请求，0020 后扫描器重新报告 invalid_settlement。
同租户 8,000 条请求的 `EXPLAIN ANALYZE` 显示只加表达式索引仍会在业务角色下过滤 8,001 行。经用户确认，
改用只读生成列及部分索引；实际租户查询命中三条索引，移除索引的对照再次扫描无关请求。

连续保存、后台终端及独立 Web 参数均有旧版失败夹具。运行时检查覆盖正常关闭、异常信号和关闭超时，
并用真实监督者回收拒绝 SIGTERM 的 Web 和孙进程。真实 Gitea 组织建仓后强杀测试 worker，恢复后仓库与组织均为 404。
另以四次延迟删仓使回收超过 17 秒，测试保持成功；指向不可达 Gitea 的纯 PostgreSQL 选集成功。
六连接专用实例实测耗尽、释放、恢复，实例已停止。

本地 `pnpm verify` 为 1,889 项通过、1 项跳过，`pnpm test:db` 为 529 项通过、3 项跳过。
真实运行时检查 12 次 API 和 8 次 Web 探测全部成功。收尾只读核对业务库账本仍为 0019，临时库与专属角色均为零。
两轮自审用交接摘要核对归属、RLS 计划与关闭路径，本环境没有主动上下文压缩接口。

### 2026-12-10 | 0019 已入账后的升级、测试资源归属与开发进程复审

本轮在 `dev` 的 `63915d2` 基线上核实并修复 1 项 P1、12 项 P2、3 项 P3。
旧入口在 0019 已入账后接受了流名损坏的审核请求。现在 0020 在执行 DDL 和记账的同一事务内锁定并复核在审数据，
包括先前登记的缺失标记。1,549 个旧章节的隔离夹具分别引入了可归属的损坏请求和失配标记。两次升级均被拒绝，
账本仍为 19 条，没有生成 0020 索引。满足升级条件后重试到 20 条，再次运行时跳过已执行的迁移。

数据库测试 worker 从直接父进程的 IPC 取得资源。真实测试运行中再次移交相同编号，第二个 worker 因库已存在退出，
原测试库的 OID 和标记保持一致，原测试继续通过。管理、业务和系统三个会话分别读回各自的应用名和 30、50、60 秒超时。
建库前在同一维护连接核对集群，错误集群夹具在创建前即被拒绝。容量配置在同一打开文件上核验权限再加载，
0644、0664 均被拒绝。恢复夹具在 PostgreSQL 离线且子进程拒绝 SIGTERM 时依然回收了进程组。
Gitea 按 Vitest 生效后的文件选集分配。排除写仓套件并将 Gitea 地址设为不可达后，26 个文件有 513 项通过、3 项按条件跳过。

API 热重载编译失败后，Web 和源码监听继续运行，修正同一文件会重新启动 API。Linux 伪终端覆盖了 Ctrl+Z 暂停、
fg 恢复、Ctrl+C 退出和暂停时结束外层启动器。开发与数据库监督者在系统时钟前跳 60 秒时均继续工作。
含空格、`#` 和 `?` 的路径暴露了锁定版 tsx 的文件名解析问题，API 和测试启动器复用既有的 Node 原生 TypeScript 入口。
Next 预加载改用编码后的文件 URL。README 与试用手册补充 Bash 4+ 前提，恢复运行时 shell 入口的可执行位，
历史审核标记表也已纳入 schema 漂移检查。

本机 `pnpm verify` 通过 1,900 项、跳过 1 项。`pnpm test:db` 通过 530 项、跳过 3 项。
`pnpm test:migrations` 和 0003、0008、0009、0019 四个迁移入口分别通过。
两个真实运行时检查并行完成 24 次 API 和 16 次 Web 请求，零失败。四个监听端口均已释放，
共享 Next 类型文件在运行前后哈希一致，两条导入均可解析，临时应用目录已清空。
收尾只读核对业务库仍有 19 条迁移，最新为 0019。临时数据库、专属角色和本工作区的监督进程均为零，
全量数据库测试及两次并行检查的 Gitea 组织均返回 404。本轮在 Linux 本机验收，未运行远程 CI 或原生 macOS。

### 2026-12-10 | 再次送审的 Git 写入边界、0020 守卫和开发启动器

在上轮工作树上复核了 1 项 P1、6 项 P2 和 1 项 P3。真实 PostgreSQL 加 Git 替身复现了发布、回退均先提交再返回 500，Writer 也已放行生成。修复后，三个入口先核对历史请求流归属。最终事务持章节写锁再次核对，来源事件和请求沿用该物理流。用真实 Gitea 的已批准章节提交改过的草稿、回退到另一版本，两个操作均被拒绝，读回的 `main` 正文、提交 SHA 和数据库章节记录都与操作前一致。

含 1,549 个历史标记的临时数据库复现了直接执行 0020 绕过预检。现在 SQL 在第一条 DDL 前要求当前事务通过 0020 专属预检。直接执行被拒，实际迁移遇到损坏数据停在 0019，修复后成功重试到 0020。README 和试用手册补齐了从停写、保持数据库运行、备份到启动新版应用的顺序。[PostgreSQL 事务局部配置](https://www.postgresql.org/docs/16/functions-admin.html#FUNCTIONS-ADMIN-SET)

Linux 伪终端复现了指向前台 pnpm 的 SIGTERM 使启动器先返回 143。外层现在能在等待期间转发信号，并通过管道等待受管进程退出。慢关闭、作业 shell 或控制器被强杀、Ctrl+Z 后 fg 恢复均核对到 API/Web 子树清空。另在无网络只读容器中以 pnpm 为 PID 1 启动，两项服务收到 SIGTERM 并收尾，容器退出码为 0。热重载期间取消尚未监听的替代 API 后，下一版代码能正常启动，Web 持续运行。已监听进程意外以 SIGTERM 结束和不响应停止的进程被强退均返回失败。[Bash 等待与作业控制](https://www.gnu.org/software/bash/manual/html_node/Job-Control-Basics.html)

用锁定版 Next 的生产清理函数运行相同反例，旧目录中的实例标记被删除，新目录中的标记保留。在临时工作区中并行运行真实 Next 生产构建和运行时检查，确认构建清理自己的旧产物时，测试应用仍在运行。构建完成，12 次 API 请求和 8 次 Web 请求全部成功。三条数据库 URL 混用显式和省略的 5432 时，受管临时库通过 5 项真实数据库测试。将省略端口的连接改由 `PGPORT=15432` 解析后，在建库前拒绝了目标不一致的配置。

本机 `pnpm verify` 通过 1,910 项、跳过 1 项，`pnpm test:db` 通过 534 项、跳过 3 项。`pnpm test:migrations`、0019 升级夹具和 `pnpm test:runtime` 均通过。只读复查业务库账本有 19 条记录，最新为 0019。临时数据库、专属角色和本工作区的开发及测试管理进程均为零，抽查的五个 Gitea 测试组织均返回 404。Next 测试应用目录已清空，开发应用的两个路由类型导入均可解析。本次验收环境为本机 Linux，未运行远程 CI 或原生 macOS。

### 2026-12-10 | 测试库与 PostgreSQL 模板隔离

受管测试库原先未指定模板，PostgreSQL 默认复制 `template1`。在一次性 PostgreSQL 16 实例中，先在模板放入合成表和数据，旧版通过 `pnpm test:db` 创建的测试库包含该表；再加入与迁移同名的 `tenant_role`，旧版迁移 0001 失败。现在测试库显式使用 `template0`，与迁移测试助手一致。同一反例中迁移成功，测试库不包含模板夹具表。CI 在自己的独占数据库服务中设置该反例并运行对应选集，不触碰本地共享服务的模板。[PostgreSQL 16 建库模板说明](https://www.postgresql.org/docs/16/sql-createdatabase.html)

本机 `pnpm verify` 通过 1,910 项、跳过 1 项；`pnpm test:db` 通过 535 项、跳过 3 项。回归容器已删除，本次完整测试的专属库、角色均为零，Gitea 测试组织返回 404；业务库迁移账本只读核对仍为 19 条、最新为 0019。两轮自审核对了其他建库入口、CI 夹具和资源回收。远程 CI 尚未运行；环境没有主动上下文压缩工具，审查使用交接摘要。

### 2026-12-11 | 审核派发、跨页创建、迁移隔离与进程收尾复核

Reviewer 领取未结算请求前在章节锁内拒绝多条物理流，已结算请求保留原身份重放；Writer 送审状态沿用 generated 所在物理流。大纲和规则创建按会话及项目交接未结算身份。写入后的规则重读等待活动查询实际完成；一次刷新失败或取消时回收仍由该次持有的读取，不取消已由新 owner 接手的请求。

0019 一次归集历史请求归属键；夹具写事务核验数据库、管理员、集群及运行标记。定向迁移仅准备所需隔离角色；非终端启动器等待监督者完成服务回收。真实 PostgreSQL 集成测试覆盖跨物理流、Writer 事件顺序及混合历史请求计划。临时副本加入故意失败的 9999 后，当前 0003 定向测试通过，评审快照先执行 9999 并失败。

在隔离提交快照，`pnpm verify` 通过 1,933 项、跳过 1 项真实模型测试；`pnpm test:db` 通过 540 项、按条件跳过 3 项；0003、0008、0009、0019 与迁移 runner 通过，API 和 Web 构建通过。此记录不代表已执行原生 macOS 或远程 CI。环境没有手动上下文压缩入口，复核以交接摘要延续。

### 2026-12-11 | 章节历史物理流的实体查询

真实 PostgreSQL 反例中，历史大写流里的 Writer 生成、审核报告、发布和回退事实均未出现在章节实体查询中；历史流上的 Writer orphan 也因找不到任务身份而无法接管。现在章节实体读取合并流名仅大小写不同的物理流，指定 `stream_id` 仍精确读取，审核链的物理流归属与冲突拒绝规则不变。原反例、规范流对照、租户隔离与重放路径均通过。

同租户 8,000 条事件的对照表明，普通角色在 RLS 下无法用 `lower(stream_id)` 表达式索引避免全表过滤。0021 采用只读生成键和租户索引，实际查询计划命中索引；移除索引后再次扫描大量记录。从 0020 旧库升级、回退并重新升级后，原始事件摘要保持一致。新增存储生成列会锁表并重写既有行，升级须选择维护窗口。[PostgreSQL 行级安全策略](https://www.postgresql.org/docs/16/ddl-rowsecurity.html)

隔离提交候选的 `pnpm verify` 通过 1,933 项、跳过 1 项真实模型测试；`pnpm test:db` 通过 543 项、按条件跳过 3 项；Writer 新断言单独复验通过。0019/0021 升级往返、迁移 runner 及 API/Web 构建通过。验证使用本机 Linux 和真实 PostgreSQL，未运行原生 macOS 或远程 CI。环境没有手动上下文压缩入口，复核以交接摘要延续。

### 2026-12-10 | 试用监听地址、Writer 审核流与开发进程回收

用启用开发登录配置的隔离夹具运行 `pnpm dev`，从真实 Next 和 Hono 的监听套接字读回地址。修复前两者均为 `::`，API 日志却显示回环地址。修复后两者均为 `127.0.0.1`，API 日志取自实际套接字。独立 Web 命令仍可显式覆盖地址和端口。[Next CLI 监听选项](https://nextjs.org/docs/app/api-reference/cli/next#next-dev-options)

在专属 PostgreSQL 库中通过 Writer 入口对带有大写历史审核流的章节再次送审。原流中只有生成事件和新请求，进入在审的状态事件落在小写流上。现在状态事件复用生成事件的流名，按流版本可以依次回放这三项。另用锁定的 postgres.js 验证了 URL 中的 `[::1]` 被拆成 `[`。测试入口在建连前拒绝该写法，并给出支持的本机地址。

Linux 伪终端中，标准输出重定向后执行 Ctrl+Z 和 fg，修复前业务子进程留在暂停态，修复后同一批进程恢复并正常收尾。对失去监督者且拒绝 SIGTERM 的服务，控制器在 `ps` 失败时保留原关闭期限，经内核检查本次进程组并按期强退。运行时门禁也已区分收到信号与完成关闭，去掉已监听 API 的 SIGTERM 处理器会导致探测通过、最终退出码为 1。[Node 子进程的 killed 属性](https://nodejs.org/api/child_process.html#subprocesskilled)

两轮复核中，普通终端夹具在服务恢复与终端前台交接之间发送 Ctrl+C，导致 pnpm 返回 130。放慢交接后旧断言连续三次复现；同时等待原前台进程组和服务恢复后，三次均正常退出。最终 `pnpm verify` 通过 1,917 项、跳过 1 项，`pnpm test:db` 通过 536 项、跳过 3 项，`pnpm test:runtime` 的 12 次 API 和 8 次 Web 请求全部成功。只读核对数据库矩阵和运行时检查的运行 ID，临时库、专属角色均剩余 0 个。作业控制在 Linux 上实测，macOS 未实测。审查期间使用交接摘要，当前环境没有手动上下文压缩入口。

### 2026-12-11 | 审核派发的物理流归属、历史迁移和开发作业控制

在真实 PostgreSQL 中给同一章节放入两条各自有效、仅大小写不同的审核流。旧版详情报告冲突，扫描后仍能领取并生成报告。现在 Reviewer 持章节锁领取未结算请求时，复用详情的唯一物理流查询。两条请求均被拒绝，模型调用和幂等记录均为零，章节保留原状态和 revision。另验证了同一物理流中不同请求可独立处理，已结算的成功和失败请求在流冲突后仍可用原键重放。

四个版本夹具和迁移 runner 的库内写入与归属核验现在共用 psql 事务。旧版在标记失配时执行了全表更新，修复后同一操作保留了规则摘要。错误集群标识下的建表也被拒绝，表未创建。定向入口仅预建带本次标记的专属角色，在临时脚本副本加入故意报错的 9999 迁移后，0003 仍能独立完成升级及回退。[PostgreSQL 16 psql 事务选项](https://www.postgresql.org/docs/16/app-psql.html)

0019 先归集历史请求的流名、实体和载荷提示，再与旧章节连接。在一次性 PostgreSQL 16 实例中，固定 1,549 个待回填章节和 2,000 条其他章节的审核请求，分别执行旧版和新版实际 INSERT。按执行计划每个节点返回及过滤的行数乘以循环次数，最大值从 3,099,549 降至 6,000。两次回填均产生 1,549 行，逐字段双向比对差异为零。[PostgreSQL 执行计划与循环计数](https://www.postgresql.org/docs/16/using-explain.html)

重定向启动时强杀控制器，旧版在 API 完成慢关闭前已返回。现在启动器等待监督者关闭完成管道，返回时子树已清空，控制器退出码仍为 137。Linux 伪终端连续三轮执行两次前后台切换，逐次核验 API、Web 及其后代的暂停和恢复，最后 Ctrl+C 正常退出。用真实 Next CLI 验证了启动期间主动取消返回 0。另用可控子进程验证了意外 SIGTERM 和已就绪后的异常关闭均返回 1，运行时门禁的 API 与 Web 都遵循这一约定。[Bash 作业控制](https://www.gnu.org/software/bash/manual/html_node/Job-Control-Basics.html) · [Node 子进程关闭事件](https://nodejs.org/api/child_process.html#event-close)

本地 `pnpm verify` 通过 1,922 项，跳过 1 项需真实密钥的模型测试。`pnpm test:db` 通过 540 项，覆盖真实 PostgreSQL 和 Gitea，按条件跳过两个子进程入口和一项专用实例的连接耗尽实验。0003、0008、0009、0019 和迁移 runner 全部通过。真实运行时检查完成 12 次 API 与 8 次 Web 请求，均成功，两个监听端口已释放。按 9 个运行标识只读回查，测试库和专属角色均剩余 0 个，两个 Gitea 测试组织均返回 404。本轮作业控制在 Linux 验收，原生 macOS 和远程 CI 未执行。两轮审查用交接摘要保存了反例与验证结果，本环境没有主动压缩接口。

### 2026-12-11 | 大纲和规则创建的跨页确认、规则权威重读与试用配置

逐条复核 `4af7a2c..2685ecc` 的 18 条审查意见。在已有 13 项修复的工作树上，首批 9 个反例复现了另 5 项问题及规则创建的同类故障。大纲和规则现在按登录会话及项目保留未确认创建的表单、请求体、trace 和幂等键。离页时取消该视图的等待。返回后显式继续确认，服务端已提交但响应丢失的创建只产生一个节点。若已收到创建响应，只需重新读取。两轮复核还用离页、重读和再次返回的操作验证了成功状态能清除原先的刷新错误。

规则查询在提交每一页前核验筛选、游标和行顺序。坏页后的 404 能在工作台显示“找不到该项目”，保留卷 A 的翻页和重读回调再切到卷 B，也不会对卷 B 发起请求。规则写入后遇到离线暂停，带期限的刷新等待本次活动查询实际提交。已有空页的精确章节筛选在重连后按响应 ID 选中新规则。项目列表刷新也会替换写入前已发出的 GET，离线时把未完成状态返回给创建表单。用 Chrome 在 390 和 1440 像素宽度、可控制响应丢失与重连的 HTTP 夹具中验证了两个工作台的可见结果。[TanStack Query 网络模式](https://tanstack.com/query/v5/docs/framework/react/guides/network-mode)

README 和手册的试用示例、数据库及 Gitea 脚本共用配置加载函数。它在实际打开的文件描述符上核对普通文件、所有者、权限以及路径对应的文件身份。准备配置时可收紧额外的读权限，遇到他人可写的内容则要求恢复可信文件。实际执行两份文档的 Bash 示例，0600 配置可传给子进程，0664 文件及符号链接均在启动前被拒绝。Gitea 凭据写回也重新核验输入。[Node 文件描述符校验](https://nodejs.org/api/fs.html#fsfstatsyncfd-options)

开发启动器按控制终端和前台进程组启用作业控制，服务日志沿用调用者的重定向。在 Linux 伪终端中验证了只重定向 stdout，以及三个标准描述符全部重定向后反复执行 Ctrl+Z、bg、fg 和 Ctrl+C 的情形。受管迁移通过 0003、0008、0009、0019 和 runner 五组回归。真实运行时的 12 次 API 和 8 次 Web 请求全部成功。按本轮 8 个运行标识只读回查，临时库、专属角色均为零，3 个临时 Gitea 组织均返回 404，两个运行时端口均已释放。[Bash 作业控制](https://www.gnu.org/software/bash/manual/html_node/Job-Control-Basics.html)

最终本机 `pnpm verify` 通过 1,938 项，按配置跳过 1 项真实 DeepSeek 调用。`pnpm test:db` 通过 540 项，按条件跳过 2 个子进程专用入口和 1 项专用实例连接上限实验。`pnpm test:valkey` 的 19 项全部通过。浏览器交互使用受控 HTTP 响应，数据库集成使用真实 PostgreSQL 和 Gitea。作业控制验收环境为 Linux，原生 macOS 与远程 CI 未执行。两轮审查以交接摘要保留验证证据，期间发生过自动上下文压缩，本环境没有手动压缩入口。

### 2026-12-11 | 评审修复复核与列表刷新收尾

在已有未提交修复上复核八项评审及其调用入口。进一步构造两个查询收尾反例：无取消信号的离线刷新报告失败后仍留有暂停查询；多个规则列表同时刷新时，其中一个失败后另一读取继续运行。两个反例在修复前均失败。共享查询 owner 现在在失败或取消时取消并等待仍属自己的读取，旧 owner 不得取消由新 owner 接管的查询。修复后两个反例、重连后不续发及新旧 owner 接管均通过。

本次 `pnpm verify` 通过 1,941 项、跳过 1 项真实模型测试；受管 `pnpm test:db` 通过 540 项、按条件跳过 3 项；0003 和 0019 定向迁移均通过。另在临时副本注入必然失败的 9999：当前 0003 定向入口通过，评审快照的入口先执行全部迁移并在 9999 失败。开发进程及 0019 夹具单测在正常权限下通过 40 项。只读回查本次五个运行标识的临时数据库和专属角色均为零，集成测试组织经管理员身份查询返回 404。远端 `dev` 与本地基线均为 `2685ecc2c849aeacea2945804d85d8e76fd22e9f`。本轮未运行原生 macOS 或远程 CI；环境没有手动上下文压缩入口，两轮复核以交接摘要延续。

### 2026-12-11 | 本地启动与配置边界交付复核

整理并保留已有进度记录，复核开发 API/Web 默认回环监听、私有配置文件的描述符校验及测试库连接边界。完整工作区的 `pnpm verify` 通过 1,941 项、跳过 1 项真实模型测试；`pnpm test:db` 通过 543 项、按条件跳过 3 项；`pnpm test:valkey` 通过 19 项，迁移 runner 和 API/Web 构建通过。

真实运行时检查的 12 次 API 和 8 次网页请求均成功，退出时默认端口无监听。三次受管运行的专属数据库和角色均已回收，两个测试组织回读 404；私有配置内容与校验前一致。本地验证环境为 Linux；原生 macOS 未实测。没有主动上下文压缩入口，复核结果保存在本记录中。

### 2026-12-11 | 大纲和规则写请求期限与规则分页恢复

在 `3c19914` 上用挂起的写请求复现大纲 PATCH、规则 PATCH、两种创建及大纲删除均持续停留在提交中。五个入口现在对写入单独设置 30 秒等待期限，取消本地等待后进入既有未知结果流程；PATCH 和删除分别读取权威数据，创建保留原请求身份等待用户显式继续。后续读取仍有独立期限，超时后的迟到成功或 CSRF 拒绝不会覆盖对账结果或触发隐式重发。

规则后续页返回 500 时，旧版仍显示前缀行却无法选择或编辑。Query 在读取失败时会设置失效标记；现在结合已校验前缀、错误身份及显式失效记录，允许普通翻页失败后继续使用可信前缀。翻页期间或之后被主动失效的数据仍不能用于写入。代理返回 HTML 502 的反例也已覆盖；损坏的 200/401、项目身份和游标错误仍关闭旧列表。[TanStack Query 无限分页状态](https://tanstack.com/query/latest/docs/framework/react/reference/functions/useInfiniteQuery)

修复前六个原始反例及代理 502 反例失败，修复后通过。正常权限下 `pnpm verify` 通过 1,955 项，按配置跳过 1 项；沙箱内首次尝试因 `check:nul` 的 `spawnSync git EPERM` 中止。Chrome 在 1440×900 与 390×844 视口使用内存 API 夹具验证草稿保留、保存及翻页重试，未连接真实业务数据库。本次未重新运行真实 PostgreSQL 集成套件或远程 CI。两轮复核使用交接摘要，环境没有主动上下文压缩入口。

### 2026-12-12 | 大纲写入权限、删除确认与历史规则编辑

在独立的 `dev@3c19914` 副本上，覆盖九条评审意见的 17 个反例全部失败。保留工作区已有的写请求期限和翻页修复后，用相同反例逐项验证。切换大纲节点立即撤销旧表单的保存和删除权限，回到原节点能继续编辑草稿。树已失效或还在读取时，旧节点不能批准新写入。大纲修改和删除收到节点 404 后会冻结操作并重读本项目的树。响应丢失后读回空树、或 404 后读树暂时失败时，原始草稿均可查看和复制。子节点创建收到父节点 404 时也会重读树并保留表单。[React 事件处理与状态快照](https://react.dev/learn/state-as-a-snapshot) · [TanStack Query 失效与重读](https://tanstack.com/query/v5/docs/framework/react/guides/query-invalidation)

待确认的删除在同一登录会话中按项目和节点交接，离页会停止等待。返回时保留原 key、trace、revision、请求体和删除前草稿。若删除已获成功响应，只需读树。创建遇到已结算的排序冲突会刷新同级节点，位置释放后，作者再次点击创建才分配新 key。根节点与子节点、位置仍被占用、等待删除响应时离页和等待写后读取时离页均有回归。

历史规则通过迭代 JSON 序列化复制独立快照。API 返回的同一条 5,000 层历史约束可进入编辑器，单改细纲的 PATCH 只发送 revision 和细纲。复核还复现了连续翻页失败时重试误读第一页、以及 403 仍展示旧行的情形。现在临时翻页失败只保留本次游标对应且仍有效的已读行，连续重试沿用原游标，权限拒绝或显式失效会撤销写权限。[TanStack Query 无限分页状态](https://tanstack.com/query/v5/docs/framework/react/reference/useInfiniteQuery)

连同复核补充的情形，共 24 个反例在提交版失败、在工作区通过。本机 `pnpm verify` 通过 1,971 项，按配置跳过 1 项真实 DeepSeek 调用。Chrome 使用受控 HTTP 响应在 390×844 和 1440×900 两个视口验证了原身份删除、选取并复制冻结正文、排序冲突重试、深层规则的文本更新及分页恢复。真实 PostgreSQL 的大纲和规则两组集成测试共通过 56 项，按本轮标识回查临时数据库和角色均为零。两轮审查用交接摘要核对反例、调用入口与验证结果，本环境没有手动上下文压缩入口。

### 2026-12-12 | 大纲迟到写入的对账、规则冲突重读与游标分页

核实 #159 的 16 条评审意见。针对前十条，在独立的 `dev@3c19914` 和包含已有修复的工作区运行同一组 25 个用例。提交版有 24 个失败，工作区 25 个全部通过。后六条的评审原始反例在本轮修改前全部复现，最终版本六个全部通过。

大纲 PATCH 首次对账仍读到原版本时，后续项目树 GET 可以继续结算。新版本匹配冻结内容即完成，内容分叉则展示冲突，节点消失则保留可复制的草稿。仍处于原版本时才允许作者确认重试。写入缓存的本地数据不能充当这次读取。权威树移除选中的干净节点时，工作台同步释放该节点的会话和订阅。

创建规则遇到章节冲突后，精确章节读取失败时，作者可以单独重试该次 GET。失败后离页再返回仍保留草稿和重读入口。规则列表的视图和操作共用一个查询观察者，缓存重建后两者能取得同一批行。项目列表也复现了成功通知中漏读新游标、多个视图等待刷新后重复发出 GET 的问题。两个列表按实际在途请求合并翻页，显式取消刷新会结束排队的翻页，关闭单个视图会释放该视图的等待，其他视图仍能取得共享请求的结果。[TanStack Query 无限分页](https://tanstack.com/query/v5/docs/framework/react/guides/infinite-queries)

本机 `pnpm verify` 通过 1,985 项，按配置跳过 1 项真实 DeepSeek 调用。真实 PostgreSQL 的大纲、规则服务和规则列表 HTTP 三组测试共通过 57 项，按本轮运行标识只读回查，专属数据库和角色均为零。Chrome 在 1440×900 和 390×844 两个视口通过工作台交互与截图检查，使用受控 HTTP 响应验证迟提交只发一次 PATCH、章节冲突恢复共一次 POST 和两次精确 GET、连续翻页依次读取三个游标。两轮复核覆盖缓存通知内再次操作、多个视图同时等待、取消和离页。

### 2026-12-12 | #159 大纲与规则的浏览器和数据库端到端对照

用 Chrome 打开真实 Next.js 工作台，通过本机 API 登录、读取和写入专属 PostgreSQL 测试库。大纲和规则两套仓库浏览器脚本均通过。另在相同的后端、迁移和夹具上，对照 `dev@3c19914` 与修复后的前端。大纲用数据库行锁控制提交时序，确认 API 写事务已在等待该锁，浏览器在首次对账时仍读到原版本。用 Playwright 在浏览器端注入响应中断和首次精确章节读取的 HTTP 502。[Playwright 网络请求控制](https://playwright.dev/docs/api/class-route)

| 浏览器操作 | 已提交的 dev | 修复后的工作区 |
| --- | --- | --- |
| 大纲 PATCH 响应丢失，重新读到已匹配的版本 2 | 页面仍允许确认保存，第二次发送版本 1，API 返回 409 | 页面接受版本 2，浏览器总共发出一次 PATCH |
| 删除响应丢失，切到规则页再返回，待原删除提交后继续确认 | 草稿丢失，使用新幂等键再次删除并收到 404，数据库留下两个操作键 | 保留冻结草稿，以原幂等键、trace 和 revision 再确认并收到 200，数据库有一个操作键和一条删除事件 |
| 第 21 章创建冲突且首次精确查询失败，刷新列表并再次确认 | 创建 POST 和精确 GET 各一次，已有规则始终未显示 | 创建 POST 一次，精确 GET 两次，已有规则与本地草稿同时可见 |

修复版在 1440×900 和 390×844 两个视口均使用服务端返回的游标依次读到 20、20、1 条规则，与数据库的 41 个章节逐一对应。手机端另由第二个写入将大纲推进到版本 3，原页面显示作者草稿和服务端正文，浏览器仍只发出一次 PATCH。两个视口的页面异常计数均为零。三次运行结束后只读回查，专属数据库和角色均为零，六个临时监听端口均已释放。

### 2026-12-12 | 列表订阅、查询取消与创建冲突恢复

以本轮开始时的工作区为基线，固定 React 19.2.8 和仓库补丁版 TanStack Query 5.102.8，用同一组 21 个新增用例对照七个 Web 实现文件。修复前 17 项失败、4 项通过，修复后全部通过。复核了 [React Activity 的订阅清理](https://react.dev/reference/react/Activity)、[无限查询的刷新顺序](https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries)和[取消时的状态回滚](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation)。

- 项目和规则列表在布局阶段登记命令，等数据订阅决定首页刷新后再选择游标。隐藏只结束该视图的等待，同项目接手者保留共享请求。移除后重建条目时，分别在 `added`、`observerAdded` 和 `fetch` 通知内取消，均无额外 GET，随后显式刷新可以更新两个视图。
- 精确章节和大纲重读核验本轮 GET 的提交与当前缓存。规则创建冲突被取消后保留重读入口，手工写缓存再取消不能确认 PATCH 成功，未挂载的大纲查询也不能用回滚值完成对账。
- 大纲创建冲突后的手动重读只清除对应操作的刷新失败提示，保留草稿与排序冲突基线。

本地 `LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，2,006 项通过，1 项外部模型测试跳过。Chrome 145 用受控接口响应验证了过期缓存翻页、隐藏退订和双视图重建取消。大纲和规则工作台在 1440×900 和 390×844 下均保留作者草稿，每个冲突场景只发送一次创建 POST，无页面异常和横向溢出。本轮浏览器检查未连接真实 API 或数据库。

### 2026-12-12 | #159 大纲与规则工作台缺陷复核及修复

以 `dev@9b4bf07` 为基线。改动前，工作台的 13 个反例和 PostgreSQL 子节点 ID 较小的并发用例失败。首轮复核再用显式清空、同数量替换意图两个用例验证删除确认。修复后这两组工作台测试和两种父子 ID 顺序的数据库测试均通过。

- 规则页从当前 revision 带回遗漏的 `author_intents`，再校验完整钩子的大小和内容。显式提交的列表若移除了旧 ID，先确认移除数量。取消后保留输入，零请求。大纲与规则创建、编辑共用 JSON 文本解析，拒绝超出[安全整数范围](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/isSafeInteger)的数字，允许字符串编号。
- 409 加载后区分表单是否干净与缓存能否重建本次编辑基线。大纲修改、删除和规则修改切换条目后，手工提交的版本从 `[1,1]` 变为 `[1,2]`。创建排序冲突后按实际同级尾号判断能否追加，重读后只有手工重提才分配新幂等键。
- 规则引用校验与大纲改序统一按项目、节点 UUID 升序[加锁](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-DEADLOCKS)。原先触发 `40P01` 的交错和反向对照均提交成功，两个资源回读 revision 都为 2。Hono 路由和真实 PostgreSQL 临时用例验证钩子写入保留原意图，引用失效时创建与修改均返回 404 `outline.not_found`，过期 revision 仍先返回 409。补齐 API 错误清单与同值提交前提。

Chrome 145 以受控接口响应挂载两个工作台，1440×900 和 390×844 下确认整数拦截、切换后的版本、删除意图的取消与确认，无横向溢出。另用独立 PostgreSQL 16 和 Valkey 执行 `scripts/test-db-runner.ts`，532 项通过，16 项依 Gitea、连接上限或子进程入口条件跳过。已核验专属数据库、测试角色和容器回收。

本地门禁首轮发现两处新增测试的 lint 错误，修正后一次全量运行在测试阶段收到终止信号，退出码 143，未得到测试汇总。
以 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 完整重跑通过，2,017 项通过，跳过 1 项真实模型调用。
证据限于本地，未提交、推送或触发远端 CI。

### 2026-12-12 | 创建恢复、规则筛选与翻页、暂停回收和 Writer 事件顺序

以 `dev@9b4bf07` 加本轮开始时已有的工作区改动为对照。四个原始 Web 反例在旧实现全部失败，修复后全部通过。另在仓库补入 11 个 Web 用例，旧实现 10 项失败、普通取消对照通过，修复后全部通过。

- 大纲与规则工作台接手待确认操作时展开面板。确认失败转回编辑态后，保留作者草稿、排序冲突或已有规则。再次展开大纲草稿保留原父节点。规则页也能接手已确认章节冲突、尚未成功读回已有规则的操作。
- 手工加载的 Rule 版本按规则 ID 保留，单个筛选刷新不再释放该基线。返回旧的精确筛选后，连续两次 PATCH 的 revision 从 `[1,1]` 变为 `[1,2]`。从列表手工加载新版本也覆盖同一检查。
- 规则[无限查询](https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries)在选择游标时固定缓存条目、数据与[显式失效](https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation)代次。在仓库补丁版 TanStack Query 5.102.8 上，单在 GET 完成时检查仍会漏过写缓存前的失效。改在提交时核验，并拒绝取消回滚后已经过期的前缀。工作台补充对照中，失效后迟到的成功页原先可放行一次 PATCH，现为零次，手工重读后原草稿仍可保存。
- Linux 伪终端执行 Ctrl+Z，确认四个业务进程暂停，再强杀监督者。旧实现等到夹具的 2.5 秒期限后强杀，API 未清理。控制器先发 [SIGCONT](https://man7.org/linux/man-pages/man7/signal.7.html) 再温和终止后，API 和 Web 在前台恢复之前就已完成清理，进程组无残留，启动器仍返回 1。
- PostgreSQL 16.13 中，规范流版本较高且已有大写审核流时，旧的章节合并历史在 `REVIEWING` 前返回 `DRAFTING`。因[事务时间戳相同](https://www.postgresql.org/docs/16/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT)，Writer 在章节写锁内、第一条终态事件之前选定物理流。本次最终事务的五条事件现按同一流的 revision 倒序回放。未改动既有历史数据。

Chrome 145 使用受控接口响应，在 1440×900 与 390×844 核验了草稿、错误提示、原请求身份、父节点及实际发送的版本，未观察到页面异常或横向溢出。完整 `pnpm test:db` 通过 545 项，按条件跳过 3 项。只读回查两次运行的临时库、角色残留均为零。

本地 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 完整通过，2,029 项测试通过，跳过 1 项真实模型调用。未提交、推送或触发远端 CI。

### 2026-12-12 | 依赖安全告警修复

针对 Dependabot 未关闭的 Hono、node-server、Vitest mocker 和 minimatch 告警，升级 Hono 至 4.13.16、node-server 至 2.1.6，Vitest 及覆盖率包至 4.1.12。升级 ESLint 至 10.17.0、typescript-eslint 至 8.75.0，使其上游依赖自然解析 minimatch 11.0.12，并移除不再适用的 minimatch 10 覆盖规则。Vitest 告警的[上游公告](https://github.com/vitest-dev/vitest/security/advisories/GHSA-qxg6-89mg-rqv8)和 minimatch 的[上游公告](https://github.com/isaacs/minimatch/security/advisories/GHSA-c859-jr93-m5j4)记载了对应修复版本。

新版 lint 在原有严格规则下检出既有用法，迁移 Zod 废弃参数并整理未使用参数及类型测试，保留原检查和错误内容。最终 OSV 扫描 471 个包，各严重度发现均为零。冻结锁文件离线安装、`pnpm build` 和完整 `pnpm verify` 通过，测试 2,029 项通过、1 项真实模型调用跳过。API 定向集成 147 项通过，Node 24 下运行时冒烟检查通过。远端告警状态需在修复进入默认分支后由 GitHub 重算，本次仅完成本地修复与验证。

### 2026-12-12 | #236 Chapter 列表基座

以 `dev@43bd755` 为基线，复用 shared `ChapterSummary`、`qk.chapters(projectId)` 和公共游标查询；每页固定 50 条，游标仅由服务端响应传给下一次 `pageParam`。章节页在进入投影前校验项目、分页元数据、跨页顺序和重复身份；显式失效或缓存替换期间到达的旧页不能接续前缀。缓存不可再证明时，页面不会把旧行或空数组当成成功结果，重读从首页恢复。并发读取按公共列表 owner 合并，符合 [TanStack Query 的无限查询行为](https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries)。

`tests/web/chapter-list.test.ts` 23 项通过；临时移除失效后重读分支，两个恢复反例均失败，恢复代码后均通过。前端 query 经 Hono 认证路由的受控 service 集成测试通过。隔离 PostgreSQL 集成验证空页、50+5 条、软删除、非法游标与跨租户 404；两次运行的临时库和角色经只读回查均无残留。首次数据库夹具违反 owner 唯一约束，修正为两个用户后重跑通过。

本地 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，2,053 项测试通过、1 项真实模型调用跳过；Web 生产构建通过。沙箱内的首次完整门禁在 NUL 扫描启动 Git 时被 `EPERM` 阻断，未计为通过；上述结果来自正常权限下的完整重跑。该记录仅涵盖 #236 的本地工作，#169 的创建、页面和详情尚未实现，尚无本次改动的远端 CI 证据。

### 2026-12-12 | #237 Chapter 元数据创建

以 `dev@a685edf` 为基线，创建只接收章节号、标题与可选 Rule 断言。未选择时显式发送 `volume_id=null, rule_id=null`；选择时从当前项目的精确章节 Rule 读取真实卷和规则 ID。一次操作冻结请求体、`chapter.create` key 与 trace；未知结果或处理中只允许原身份继续，已知章节号冲突失效并刷新活动章节列表，规则或卷不存在失效并刷新活动规则列表，均不自动改用默认卷。确认成功前不插入列表行；响应按项目、章节号、标题、卷和初始状态校验。

两轮审查用反例发现：等待 CSRF 时同一 Rule 版本变化曾沿用旧资格；修改章节号曾静默清空 Rule 并降级默认卷；公开交接入口曾允许把原项目操作恢复到另一项目。三项旧实现分别在对应反例失败，修复后通过。章节创建、章节列表和规则列表定向回归共 89 项通过；隔离 PostgreSQL + Hono + 实际 ChapterService 验证默认卷、两种 Rule 卷、same-key replay、同键改 body、冲突及不存在错误，并回读数据库确认只有三章。测试库和角色只读回查均为零。

Chrome 以受控接口在 1440×900 和 390×844 检查表单及提交，无页面异常或横向溢出；移动端模拟响应丢失后，两次请求的 key、trace 与 body 一致。该浏览器检查未连接真实 API 或数据库。交接 #238：通过 `acquireChapterCreateOwner` 取得项目内 owner，只对 `succeeded.chapter.id` 导航；已确认成功与未知操作可跨视图交接，消费成功结果后显式 `startNew()`；刷新错误不把已确认创建改判为失败。实际页面导航仍由 #238 实现。

本地 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，2,085 项测试通过、1 项真实模型调用跳过；Web 生产构建通过。远端 CI 结果待推送后核对。

### 2026-12-13 | #238 章节列表与创建页面

以 `dev@c0756d4` 为基线装配 #236 的权威分页和 #237 的创建 owner。页面只按服务端顺序显示章节与摘要，加载更多沿用不透明游标；项目切换卸载旧视图。创建结果未知或失败时不导航，明确成功后使用响应 ID 构造详情地址。临时分页失败保留已验证前缀；会话失效或项目不存在时隐藏旧行和创建表单。#237 的 [CI 48993280171](https://github.com/lyty1997/Narrative-Maestro/actions/runs/48993280171) 四项通过，子 Issue 已关闭。

两轮审查分别复现了导航尚未完成时重新开放创建、以及成功通知与会话轮换交错后旧页面仍导航并访问退休控制器。相同反例修复后通过：调用 [Next.js router](https://nextjs.org/docs/app/api-reference/functions/use-router) 前核对会话和控制器，路由过渡期间关闭创建入口并保留指向已确认章节的链接。另验证 StrictMode 只导航一次、已确认创建后的刷新失败、项目切换时迟到响应、两页读取及其错误恢复。章节列表、创建和工作台回归共 86 项通过。

Chrome 以受控 API 在真实 Next 工作台渲染 1440×900 和 390×844 页面，未观察到横向溢出或页面异常。桌面创建仅发送一次请求，跳转地址使用响应章节 ID；返回并刷新后仅有一行。详情路由本轮仍返回 404，须由 #239 实现，浏览器测试未连接真实业务 API 或数据库。交接 #239：Index 链接和创建成功导航使用 `chapterDetailPath(projectId, chapterId)`；详情仍须独立验证项目身份、false/true cache 和 feature slots。

本地 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，2,105 项测试通过、1 项真实模型调用跳过；Web 生产构建通过。两轮复核以记录保留目标、反例和后续任务；环境没有主动上下文压缩入口，不能将该记录等同于实际压缩。远端 CI 结果待推送后核对。

### 2026-12-13 | #239 章节权威详情

以 `dev@b6d976a` 为基线，详情基座固定读取 `qk.chapter(chapterId,false)`；正文消费者可显式读取独立的 true key。缓存消费时再次核对章节 ID、URL 项目、状态、审核归属及正文模式；正文模式缺少已发布 ref 时拒绝成功结果。元数据重读不覆盖正文缓存，`chapterRoot` 可失效两种模式。Writer、AutoReview、Reviewer、Versions 和 Editor 只作为显式槽位接收当前项目与不可变章节快照，基座不包含其写操作或动作矩阵。

两轮审查分别复现：首次读取被失效后迟到旧响应仍开放槽位；仅标记失效、不自动重读时观察者未收到变化而保留旧槽位；true 模式曾接受没有版本 ref 的正文。修复后原反例通过。针对读取返回与缓存提交间的失效，临时移除提交校验会把旧响应写入缓存；恢复原文件并核对哈希后，同一测试通过。另验证多观察者、Query 移除、会话退休、跨项目切换、七种合法状态与 malformed 响应。章节相关组件和缓存定向回归 135 项通过。

隔离 PostgreSQL 配合实际 ChapterService 和进程内 Hono 路由验证空列表 → 创建 → 同键重放 → 精确详情，数据库仅有一行；元数据 GET 的 Git 读取次数为零，true 模式通过模拟 Git 端口读取指定 ref，无 ref、软删除、随机 ID 与跨租户返回预期错误。补充的完整 `createApp` 用真实 AuthService 和 PostgreSQL 登录并签发会话，确认未登录为 401、缺 CSRF 为 403，再经真实中间件和客户端封装完成同一条列表、创建、重放、详情链，仍只有一章。最终三项测试通过；四次运行的临时库及角色经只读回查均为零。HTTP 使用进程内 Hono 请求和测试 cookie 容器，Git 端口为模拟实现，没有连接真实 Gitea。

真实 Next 工作台在 1440×900 和 390×844 使用受控 API 显示列表与详情，无页面异常和横向溢出。桌面创建后进入响应 ID，返回并刷新只有一章；项目不匹配显示找不到章节、未知状态显示保守错误，详情请求均为 `include_content=false`。无效章节 ID 显示工作台入口未找到且未发章节 GET，但当前工作台页面的 HTTP 状态为 200；不能把局部未找到界面当作 HTTP 404。浏览器未连接真实业务 API 或数据库。最终工作树的 `pnpm verify` 通过 2,142 项测试、1 项真实模型调用按配置跳过；Web 生产构建通过。远端 CI 结果待推送后核对；本环境无主动上下文压缩入口，两轮审查以交接记录延续。

### 2026-12-13 | 章节详情和分页失效竞态复核

以 `dev@7fb1697` 为基线核实评审：元数据后台重读曾卸载详情全部槽位，丢失编辑器输入和控制器；章节首页读取在途时调用 `invalidateQueries` 会加入原请求，旧页随后提交并清除失效标记。对照 [TanStack Query 的 QueryClient 参考](https://tanstack.com/query/latest/docs/framework/react/reference/classes/QueryClient)与锁定版本源码，确认无已有数据时在途读取会被复用。

详情在后台读取期间保留已校验的原快照和槽位组件，暂停交互且不授予当前章节操作权限；完成后以新快照恢复。暂时性读取失败时保留本地状态、显示错误并提供显式重试；成功快照单独被标记失效而不重读时，以及身份不符、会话退休、权限或数据错误时，仍关闭槽位。槽位的 React portal DOM 不受父节点 `inert` 约束，额外在组件树捕获阶段阻断其交互。把查询身份和显式失效代次的读取与提交校验下沉到章节、规则、项目共用的游标查询构造层，保留续页前缀校验；失效期间到达的首页或续页不得作为权威结果，重读后才能恢复。

两轮反例还确认规则、项目首页存在相同竞态；项目续页在发送通知内失效会拼接旧前缀，而临时翻页失败后再次显式失效不会产生 TanStack 常规缓存通知。项目补上前缀证明，列表共同订阅失效代次；规则选择器也不再把失效但未重读的缓存显示为当前规则。权威重读内容与旧首页相同时，项目列表使用新快照避免复用旧代次证明。普通临时翻页错误仍可保留已验证前缀并按原游标重试。

Chrome 使用临时受控页面、模拟 API 与测试编辑槽，在 1440×900 和 390×844 检查草稿 DOM 节点及组件所有权保持、刷新期间普通和 portal 按钮的实际鼠标操作被阻断、完成后恢复操作，并验证 503 后保留草稿和显式重试；无页面异常或横向溢出。该检查未连接真实业务 API、数据库或后续功能的实际控制器。本环境无主动上下文压缩入口；两轮审查以反例与本记录交接，未将摘要视为实际压缩。

本地 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,166 项测试、跳过 1 项真实模型调用；Web 生产构建通过。沙箱内首次门禁在 NUL 扫描启动 Git 时因 `EPERM` 中止，上述通过结果来自按 ENV-12 在正常权限下重跑的完整门禁。尚未提交或推送，也没有本次改动的远端 CI 结果。

### 2026-12-13 | #169 章节前端十二条审查意见核实与修复

以本地 `dev@ed424fc` 为基线，按前端合同 §8、§10.6 和 Writer 状态迁移逐项构造反例。复现了详情 404 后 503 恢复旧槽位、失效后取消刷新复用旧游标、CSRF 预取失败后跳过规则复核、创建和规则读取的项目 404 未撤下页面，也核对了刷新命令、组合状态、日期、请求短编号和自动重试追踪。

- 详情仅在原视图保留已接纳的快照，确定失败时立即撤销。等待新读取时只发布加载态。刷新命令绑定项目、完整键和挂载周期，章节刷新只返回完成信号。项目详情和大纲读取同样释放旧视图的等待。一次实际读取的所有观察者按同一信号共享追踪编号。
- 章节、项目、规则列表从首页起逐次核对查询实例、失效代次和数据提交版本。移除缓存即撤下旧行，显式刷新可恢复。候选页入缓存前逐页校验，损坏的项目页不会遮住下一次请求错误。
- 统一记录写请求是否已进入发送阶段。首次预取失败恢复编辑，首次发送仍复核规则。真实未知结果继续保留原身份。对章节、项目、规则和大纲的同源路径分别验证。项目不存在时撤下列表和创建入口，单条规则不存在仍可局部处理。
- 共享 DTO 拒绝与主状态矛盾的草稿子状态，保留 Writer 完成后进入审阅的合法组合。章节复用登录会话日期投影，已知错误展示脱敏请求和追踪短编号。

两轮复核补测了连续错误批处理、手工回填旧对象、视图重入、刷新取消后命令返回值和坏页后的真实错误。隔离 PostgreSQL 的章节创建、列表、详情、审阅决策及服务共 5 个套件 147 项通过。Web 生产构建通过。在 Chrome 1440×900、390×844 下用受控 API 和测试编辑槽验证跨日、错误页、草稿节点保留、操作阻断、404 后 503 不再挂载旧槽位及成功后恢复，未见页面异常或横向溢出。

另用临时夹具串联本机 Chrome、Next 生产构建、Hono 和隔离 PostgreSQL。预取注入 503 时章节 POST 为零。实际冲突返回 409，首次成功写入后将响应替换成 503，继续确认沿用相同幂等键、追踪号和请求体。两次均收到服务端 201，数据库始终只有一条目标记录。软删除测试项目后规则 GET 返回 404，旧列表和创建表单消失。夹具和数据库专属资源均已回收，未连接外部 Gitea 或真实模型。

补跑 Writer 与 Reviewer 的隔离数据库服务测试，通过 125 项，主进程跳过 2 个由父用例另起进程调用的入口。合计 7 个数据库套件通过 272 项，另有上述 1 次浏览器联调。仓库完整门禁 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，Vitest 137 个文件 2,229 项通过，跳过 1 项真实模型调用。沙箱限制 Git 子进程、本地端口与 PostgreSQL，相关检查按 ENV-12 在正常权限下重跑。上述结果限于本地工作区，未提交、推送或运行远端 CI。

### 2026-12-13 | #169 章节连续刷新、项目缺失与响应校验复核

以 `dev@e8eb7cf` 为基线，按章节状态机、M1 API 合同 §1.5.1、§7.5、§8.4 和前端错误展示合同复核 8 条评审意见。固定 6 个测试文件及依赖，用临时 Vitest 配置只切换被测源码。基线 364 项中 34 项失败，工作区 364 项全部通过。失败数含同一问题的多组边界值和错误类型断言。

- 对照 [QueryCache 的订阅行为](https://tanstack.com/query/latest/docs/reference/QueryCache) 与 [React 外部存储订阅](https://react.dev/reference/react/useSyncExternalStore)，在查询提交时记录当前会话和项目的缺失证据。列表、规则和创建共用该状态，只有后续发起且提交有效的章节列表 GET 能解除。无规则创建在实际发送前也复核。规则临时失败显示映射原因、请求与追踪短编号，保留不选规则创建的入口。
- 详情视图独立保留已接纳的快照。连续成功不会提前替换编辑器正在使用的版本，确定失败或身份失效会终止保留。按 [React Portal 事件传播](https://react.dev/reference/react-dom/createPortal) 和 [inert 的作用范围](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/inert) 将交互状态传给槽位，并处理已聚焦输入框的失焦与输入事件。
- 共享章节资源和摘要拒绝缺少子状态的 DRAFTING。正文必须关联发布版本，非空引用须为 7–64 位十六进制。版本正文与差异 GET 复用相同校验，非法引用在路由返回 400。

两轮复核补测了同批 404 后 503、恢复前的旧规则缓存和迟到请求、缓存移除、独立表单、未渲染的中间版本及失焦保存。受控 API 和测试编辑槽在 Chrome 1440×900、390×844 均通过。主动设置 inert 的 Portal 和未设置的已聚焦输入框均保留输入，刷新及临时失败期间不能继续编辑，重试成功后可恢复。双视口截图未见横向溢出。

另用临时夹具联调独立运行的 Next 生产构建、Chrome、Hono 真实登录与 CSRF、规则和章节服务及隔离 PostgreSQL。在等待 CSRF 时软删除测试项目，规则 GET 返回 404，章节 POST 和落库行数均为 0。恢复测试项目后在同页触发可见性刷新，列表与原章号规则均返回 200。手动创建一次返回 201，仅写入一行，详情页 ID 与数据库记录一致。最初两次进程内启动 Next 均在加载配置时退出，改用 Web 目录的独立进程后通过。测试进程及监听已关闭，临时夹具已移出工作区。只读复核本次 5 次数据库运行，临时库、专属角色及相关连接残留均为 0。

本地 `VITEST_MAX_WORKERS=5 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过，137 个文件共 2,270 项通过，按配置跳过 1 项真实模型调用。沙箱下两项 Next 代理测试监听回环端口报 EPERM，正常本机权限下该文件 7 项全过。Web 生产构建通过。另跑章节、Writer 和 Reviewer 的 7 个 PostgreSQL 套件，通过 272 项，主进程跳过 2 个由父用例另启进程调用的入口。未调用外部 Gitea 或真实模型，未提交、推送或运行远端 CI。

### 2026-12-13 | #201 L2 草稿三列一致性

基线 `6b32b13` 的真实 PostgreSQL 缺少草稿检查约束，只有更新时间的记录可以写入。核对 #200 两条发布清理及 save 后，按 [PostgreSQL 的空值计数函数](https://www.postgresql.org/docs/16/functions-comparison.html)及 [Drizzle 表级检查](https://orm.drizzle.team/docs/indexes-constraints)落地 0022。迁移在事务内持表锁，只清理无正文记录的残留会话和时间。正文存在但缺来源时，具名约束 `chapters_draft_consistency` 拒绝升级，前面的清理也回滚。down 仅撤销约束，不伪造历史元数据。

两轮审查核对写入方、事务、目录、Drizzle 声明和最终行。基线两项失败，新增 `tests/db-integration/draft-schema.test.ts` 六项通过。六种部分 NULL 均报 23514，三种历史残留归一，空串和非空正文、草稿版本原样保留，三种损坏升级均完整回滚。临时表 up/down/up 和 `pnpm test:migrations` 通过。首次全量数据库测试误继承 6 个 worker，其他套件的审核协调器同时扫描共享数据，候选保留断言失败。定向用例通过，Vitest 实测及处理见 DB-11。取消该变量后 `pnpm test:db` 串行通过 556 项，3 个条件入口跳过。7 次隔离运行的临时库、角色和连接残留均为零。

修正测试中的类型和 lint 问题后，`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,270 项，1 项真实模型调用跳过。未操作业务库。#203/#204 应以三列同时为空或同时有值为前提，空串保留。远端结果按提交归档到子任务。

### 2026-12-13 | #202 共享草稿读取和丢弃契约

按 API §1.5.1、§7.5、§8.4，在 `packages/shared/src/api/chapters.ts` 使用 [Zod 严格对象和判别联合](https://zod.dev/api)区分完整草稿与规范空状态。空字符串是草稿，读取保留原文。丢弃请求只含版本；成功与 no-op 均须明确确认无草稿。沿用共享 UUID 格式、日期、版本和 PostgreSQL 文本约束。既有 PATCH、409 current、错误码及幂等操作集合不变。

两轮审查覆盖根导出、必填、多余字段、int4 上下界及 16 种标记和数据组合。临时放宽无草稿分支的会话，只有会话的反例变红；恢复文件核对哈希后 shared 和冲突映射 187 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,282 项，跳过 1 项真实模型调用。#203/#204 负责真实读写，#209 按权威资源处理恢复。

### 2026-12-13 | #203 可见章节的只读草稿快照

按 API §7.5 / §8.4、[RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.5) 和 [Hono Context](https://hono.dev/docs/api/context)，GET /chapters/{chapter_id}/draft 返回严格校验的 DraftResource 及 `Cache-Control: no-store`。复用章节和项目可见性检查，所有可见状态可读。普通详情仅有摘要。#210 可据此区分无草稿和真实空字符串。

两轮审查覆盖非法三列、普通详情、隐藏资源、错误响应及只读性。入口补齐前的两项反例变绿。真实认证及 PostgreSQL 验证七种状态、50 万字符、跨租户和软删，读取前后 xmin、事件数和幂等行数不变。mapper、API 和 shared 定向 142 项、数据库 6 套件 207 项通过，临时库、角色、连接无残留。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,286 项，跳过 1 项真实模型调用。

### 2026-12-13 | #204 草稿显式丢弃与幂等重放

按仓储 §6.3/7.2/8.2c、API §7.5 和事件 §4.1，复用 [PostgreSQL 行锁](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-ROWS)、[读已提交隔离行为](https://www.postgresql.org/docs/16/transaction-iso.html#XACT-READ-COMMITTED) 与 [Drizzle 事务](https://orm.drizzle.team/docs/transactions)。`chapter-draft.ts` 对保存和丢弃共用行锁，锁内看状态再看版本。三种清理共用原子更新列。POST /draft/discard 实际清理时只记录锁内会话和版本，匹配空态只冻成功回执，旧版本即使当前为空也返回带 current 的 409。#212 只在确认成功后清对应 L1。

两轮审查覆盖从真实登录、保存、读取、丢弃到新保存后重放，及同键换参数、越权、软删、状态迁移和事务回滚。入口从两项 404 变绿。临时把门禁改读加锁前状态，保存和丢弃均错误成功，两个迁移反例变红；恢复并核对哈希。事件或快照 SQL 后注入故障保留原行，无成功记录，原键可重试。相同版本 CAS 零行则冻结 500。定向 API 144 项、数据库 19 项通过。全量 `pnpm test:db -- --reporter=verbose` 566 项通过，3 个条件入口跳过，4 次运行的隔离库、角色和连接零残留。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 2,288 项通过，1 项真实模型调用跳过。跨命令时序交 #205。

### 2026-12-13 | #205 保存与三条草稿清理路径的并发验收

在 `tests/helpers/chapter-draft-race.ts` 用两条 PostgreSQL 连接运行真实命令。持锁者通过 [pg_blocking_pids](https://www.postgresql.org/docs/16/functions-info.html) 确认目标 SQL 正在等待自己，[vi.waitUntil](https://vitest.dev/api/vi.html#vi-waituntil) 只等条件成立。两轮审查后独立准备基线，排除先前清理错误掩盖竞争和后续 UPDATE 也阻塞的假阳性。最终版在 chapter-service 和 chapter-publish-e2e 跑三轮，36/36 通过，覆盖真实 PG 与真实 Gitea。

初始主版本 2、草稿 4。保存胜出时三类清理均冻结 409，正文、会话、时间与草稿版本 5 完整保留，PG 版本和事件不增加。清理胜出时三列归空、草稿版本 5，迟到保存 409。丢弃只写丢弃事件，普通发布主版本 3 且登记新 SHA，无变化发布复用原版本。重放均维持终态。按发布规范 D9 / §3.5，普通发布可能先推进 Gitea 再在 PG 最终写入败给保存，实测剩余提交未登记为权威版本，仍需对账。

消融删除清理版本条件触发两个发布反例与 #204 独立 CAS 失败，漏推进使三种清理先提交用例失败，移除共享行锁使六种顺序全部失败。每次核对恢复哈希。未改生产代码。#179 集成回归 `pnpm test:migrations`、定向 shared/API 144 项通过。`pnpm test:db -- --reporter=verbose` 覆盖 33 文件，578 通过、3 个条件入口跳过。13 组隔离库、角色和连接均已回收。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,288 项，跳过 1 项真实模型调用。

### 2026-12-13 | #206 统一发布与回退的重审判定

按编辑器、前端 §10.6 与自动审核 §3–5，在 `apps/web/src/features/chapters/review-submission-policy.ts` 复用 [Zod 解析](https://zod.dev/basics)和 [TypeScript 判别联合](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#discriminated-unions)。对齐后端 requireReviewedCurrentRule。仅规则 ID、版本及持久化意图 ID 序列一致时允许免审，发布默认关、回退默认开。缺少当前规则禁用确认。展示排序、时间和编辑器建议不改变判定。确认时须重新读取后再校验，不接受旧身份或伪造选择。#213、#216、#188 接入同一模块。

两轮审查检查了字段组合、冻结身份、陈旧选择、展示无关性及 Web 源码归属。本次尚无其他消费者。删掉版本比较有 8 项失败，绕过最新判定有 28 项失败，恢复后 `pnpm test tests/web/review-submission-policy.test.ts` 全部 54 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,342 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #240 冻结 Writer 新生成动作与请求

对照前端 §9 和 API §7.5，复用 #239 详情校验、#227 精确同章同卷规则与 #101 幂等键。[MDN 的浅冻结说明](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/freeze)与 [TanStack Query 的缓存默认行为](https://tanstack.com/query/latest/docs/framework/react/guides/important-defaults)用于核查点击时重新读依据及逐层冻结。仅首次、修改后重生成、暂停后完整重生成可创建新身份。流中、审核、终态、未知、非交互、缺失或错位规则均不能发起。操作只保留路径、标量请求正文和独立 key、trace。出站前须核验签发对象，防止替换同键正文。

两轮审查补充跨路由、旧视图、来源突变与无关时间变化。单独删除规则版本复核、放宽签发检查为浅冻结时各有 1 项失败。恢复后 `pnpm test tests/web/writer-action.test.ts tests/web/chapter-detail.test.ts tests/web/idempotency.test.ts` 通过 102 项，其中新动作测试 20 项。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,362 项，1 项真实模型调用跳过。Web 生产构建通过。网络和实际渲染分属 #241、#244。

### 2026-12-13 | #241 隔离 Writer 流身份与接收生命周期

核对 [AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController/abort)、[releaseLock](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStreamDefaultReader/releaseLock) 与前端 §9、API §3.2、§4、§7.5。仅接受 #240 的原请求，经 openSse、parseSse、reduceWriterStream 交付过程、终态或对账输入。单次 HTTP 锁定 request_id，同键跨握手锁定 task 和 trace，done 必须同章。停止只终止本地接收，换代和卸载隔离旧响应。已缓冲迟到帧由 reducer 拒绝，收到终态后不无限等对端关流。

两轮审查发现单请求换号初版误收终态，修复并验证合法跨请求换号。移除任务绑定时 2 项失败，移除换代检查时 1 项失败。恢复后核验流锁、取消、监听器最终集合、请求次数、无缓存写入。接收专项 24 项，连同 API client、解析器、归约器及动作共 137 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2,386 项，1 项真实模型调用跳过。Web 生产构建通过。真实 mock SSE/API 由 #168 集成验收。

### 2026-12-13 | #242 按原操作身份有界对账 Writer 未知结果

按前端 §6、§9 和 API §7.5，核对 [TanStack Query 取消语义](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation)、[单调时间](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now)与 [Vitest 假时钟](https://vitest.dev/api/vi#vi-advancetimersbytimeasync)。复用 #239 同代详情证明和 #173 已提交查询校验。每轮先 GET 元数据，仍在生成只读，其余状态才把同键、同 trace、同正文交 #241。第 300 秒进入稳定未知状态并清理资源，继续沿原操作。硬刷新无身份，只读至权威状态改变。

持续生成完整窗口 23 次 GET、零 POST。专项 19 项覆盖串行间隔、超时、迟到、重放和权限轮换。首审修复同一操作跨实例重复对账。二审单独改变生成中判定或跳过上一窗口 POST 退出等待各捕获 1 个失败，恢复并复查哈希。定向回归 133 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2405 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #243 从权威章节确认 Writer 终态

核对 [TanStack Query 前缀与精确失效](https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation)、[并行结果核验](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled)、前端 §9、API §7.5 与自动审核 §5–7。成功与重放先核验身份，再失效两种章节模式、项目列表和精确版本列表。只取权威正文，同版要求 Git 与审核来源一致，低版有界重读，高版接受已完成的审核及后续演进。失败只刷新元数据与列表，保留旧正文。

两轮审查复现 8→7 旧版本写入、元数据先返回后摘要滞后、同版两种模式的 Git 矛盾及列表失败吞掉元数据读取。修复在详情提交和结算层。原 #239 与 #242 两处测试时间线改为单调版本，保留原断言并补四种倒退组合。初次生成三次状态迁移与后端一致。专项 44 项通过，删除同版 Git 或来源核对各有 1 项失败，还原后核对哈希。定向回归 189 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2449 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #244 章节页接入 Writer 生成面板

沿用 #240–#243 的入口、读流、对账和版本核对。参考 [React 的 Effect 清理约定](https://react.dev/reference/react/useEffect) 和 [Playwright 可操作性检查](https://playwright.dev/docs/actionability)，验证握手前禁停、跨章卸载、停止仅关本地、短重放及正式正文读取。首次模拟 423 时旧 BACKLOG 会重开生成，改为先重读章节和可用规则。已收到成功终态但正文不可读时，5 分钟内 23 次读取，继续对账不重发生成。把思考字段接到预览的反例引发两项 DOM 泄露断言失败，恢复后通过。Chrome 配合生产包和受控流检查 1440×900、390×844 两种视口的入口、预览、已保存正文和停止，未见横向溢出，4 条流全部关闭。定向回归 214 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2476 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #244 修复 CI 开发进程探针错过退出事件

[首次 dev CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/49112271033/job/151074562344) 仅 suspend_worker_kill 失败。Web 替身看到组信号后才监听子进程退出，先退出时漏收事件，导致清理等待超时。依据 [Node 子进程状态](https://nodejs.org/api/child_process.html#subprocesssignalcode) 与 [事件分发顺序](https://nodejs.org/api/events.html#asynchronous-vs-synchronous)，改为启动时监听，收到关闭信号才等待清理完成。新增固定子进程先退出的黑盒反例，旧替身重现缺少 WEB_CLEANED。保留 2.5 秒强退阈值并检查服务信号、清理标记和进程组回收。未改动开发服务。两种时序各跑 3 次通过，完整开发进程套件 36 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 2477 项通过，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #248 自动审核状态的只读投影

用现有 [Zod 判别联合](https://zod.dev/api#discriminated-unions) 解析章节和审核摘要，按 [TypeScript 穷尽分支](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#exhaustiveness-checking) 输出三种来源及各阶段所需字段。错误参数与返回对象独立冻结，所有状态关闭人工审核入口。早期 Issue 未列出已有的 `legacy_unresolved`，依据前端 §10.6、API §8.4 和 AutoReview §7.3 保留无请求、无任务的独立历史状态。测试覆盖字段缺失、额外字段、未知枚举、外层状态和路由归属。去掉路由校验后，跨项目、跨章节两项错误通过了投影，测试均转红，恢复后通过。定向回归 236 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2535 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #249 自动审核限时观察与状态交接

参考 [Page Visibility](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API)、[浏览器时钟](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now) 与 TanStack [焦点刷新](https://tanstack.com/query/latest/docs/framework/react/guides/window-focus-refetching)、[网络模式](https://tanstack.com/query/latest/docs/framework/react/guides/network-mode)和 [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver)，按已验证的章节与审核请求串行观察元数据。首次立即读取，随后等待 1、2、4、8、15 秒，再按 15 秒间隔读取。隐藏时释放定时器和在途读取，恢复时沿用绝对截止。五分钟后只允许手工单读。离开审核时在本次提交中失效两种详情和列表，不触发正文请求。

两轮审查验证同请求读取被替换、断网单读、时钟回拨和恢复后清除旧错误。回拨 60 秒曾让实际 GET 从 23 降至 17，改为显式刷新并同时限制单调时间和墙钟时间。审核交接若使 Writer 在途正文失效，由 Writer 在原窗口内重新读取，未确认的写操作仍须拒绝失效证据。隔离 PostgreSQL 两组回归 91 项通过，2 个子进程入口按条件跳过。两个独立客户端 4 次真实元数据 GET，Git 与模型调用为零，事件和幂等记录数不变。定向回归 274 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2571 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-13 | #250 自动审核面板与章节状态交接

按 [W3C 状态消息](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)、MDN [inert](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/inert) 与 [focus](https://developer.mozilla.org/en-US/docs/Web/API/HTMLElement/focus) 检查读屏标签与键盘操作。章节工作台用 #248 和 #249 显示审核阶段、来源、短编号与安全失败文案。历史记录只提示缺失依据，损坏的成功响应关闭操作。暂停后的刷新只读一次，同一请求可恢复按钮焦点，用户已移开时不抢回。离开审核即撤下面板，报告和用户决策由 #165 跟进。

两轮审查修正交接导致同一 Git 版本正文消失、新版本提示错误和轮询期间页面跳动。Writer 只能显示本章同一提交的已校验正文，不恢复已失效的读取或写入权限。单独传入错误参数、移除版本核对均触发回归。Chrome 生产构建在 1440 与 390 像素宽度用可控响应、[时钟](https://playwright.dev/docs/clock)和可见性事件各验证十种页面，合计 20 次章节元数据 GET，零写入和幂等键。读取时操作锁定，面板位移由约 43 像素降至 0。

#187 阶段联测使用隔离的 Hono、PostgreSQL、Valkey、Gitea 和模拟模型，运行桌面提前关第二页、窄屏双页等待与不延迟审核的单页场景。每轮仅一次生成，自动审核请求、关联报告各一，页面显示待作者审核和同一提交的已保存正文。定向回归 310 项通过。`VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify` 通过 2601 项，1 项真实模型调用跳过。Web 生产构建通过。

### 2026-12-14 | #187 阶段复核 · Writer 请求、恢复与正文交接

按 [Writer 生成与对账](../frontend/m1-frontend-contract.md) 和 [API 幂等契约](../backend/api/m1-api-contract.md) 复核 11 条意见。在 `4031729` 上加入反例，首批五套测试 134 项中 28 项失败、106 项通过。核对 [响应体读取](https://developer.mozilla.org/en-US/docs/Web/API/Response/text)、[流取消](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStreamDefaultReader/cancel) 和 [浏览器时钟](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now) 后，首次握手复用 30 秒写等待，实际出站前复核章节与规则。未发送时只恢复手动操作，已发送而结果未知时保留原请求。同键争锁消耗原窗口的一轮，墙钟或单调时钟任一到期就停止。已接纳的终态在旧读者关闭后交给原操作。

按 [TanStack Query 取消语义](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation) 和 [React 外部订阅](https://react.dev/reference/react/useSyncExternalStore) 核对缓存。生成派生的读取沿用本次 trace，离开未结算章节时撤销两种详情。限时读取回滚后只保留当前视图的恢复资格，旧快照不能授权写入。已知终态只重读，未知结果先读元数据。允许审核后继续发布并保留上一份报告，正文与元数据提交不符时重读两者。

两轮审查补充旧窗口迟到拒绝、CSRF 等待期间基线变化、200 响应体中断、正文领先时旧按钮再次提交、503 后超时或退避耗尽时无法继续，以及移除活动查询时重复通知 React。最终七套测试逐文件比对，在隔离的 `4031729` 上 42 项失败、226 项通过，当前补丁 268 项全通过。扩大到 16 套定向回归，530 项通过。运行 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify`，2633 项通过、1 项真实模型调用跳过。`pnpm build` 通过。Chrome 1440 / 390 像素各验证五个场景，包括 15 秒缓存期内返回原章、断流后同键 423、元数据读取超时、聚焦读到新正文和服务暂不可用。重进时旧流关闭，读回后台生成状态，未重复生成。

`pnpm test:db` 使用隔离 PostgreSQL，579 项通过、3 项条件跳过。另用本机 Hono、PostgreSQL、Valkey、Gitea、Chrome 与模拟模型分别验证首次响应丢失后重放和成功后元数据超时。两轮均实测生成版本 4、审核版本 5、作者以 `submit_for_review=false` 发布版本 6，旧报告保留，最终页面正文与新提交一致。每轮只有一次生成事件、一次自动审核请求和一份报告。重放链两次 POST 与三次派生 GET 共用 trace，独立读取换号。临时仓库、测试库、专属角色和连接已回收。

### 2026-12-14 | 章节草稿并发、生成流与自动审核复核

按[仓储与事务契约](../backend/data/repository-and-transaction-contract.md)和[章节页面契约](../frontend/m1-frontend-contract.md)核实 8 条意见。对照 [PostgreSQL 行锁](https://www.postgresql.org/docs/current/explicit-locking.html)，保存与丢弃共用的入口先对仍可见的项目加共享锁，再锁章节并检查可编辑状态。隔离 PostgreSQL 的两条回归在旧版分别覆盖、清空了草稿，修复后软删先取得锁时都返回 `chapter.not_found`，内容、会话、时间和草稿版本不变，无丢弃事件。另用三个独立事务控制审核状态迁移、丢弃与项目软删。通过 `pg_blocking_pids` 确认丢弃已等待章节锁，旧版允许软删先提交，修复后软删被丢弃事务阻塞，项目仍可见时才允许清理。运行 `pnpm test:db`，33 个文件中 581 项通过，3 项条件跳过。测试库和专属角色已回收。

按 [TextDecoder 流式解码](https://encoding.spec.whatwg.org/#interface-textdecoder)区分尾行缺字节与非法编码。合法事件截断在字段、JSON 或中文字符内时先读元数据，必要时按原请求重放，完整坏帧仍报错。按 [TanStack Query 取消语义](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation)核对交接时序。自动审核期间统一两种详情的聚焦和重连刷新，交接前回滚在途正文读取。暂停章节重进后只展示与 Git 引用相符的正式正文。元数据刷新挂起或失败时可停止本地接收，离开未结算的生成页面同步失效所属项目的章节列表。

审核暂停后的手工刷新、跨截止补读，以及生成被拒绝后的章节与规则重读各有 30 秒上限。超时只取消当前持有的请求，保留重试入口，不重开审核窗口或重发生成。复核中补测了提示与操作一致性。四个前端测试文件逐一比对，在隔离的 `92d746d` 上 21 项失败、116 项通过，修复后 137 项全通过。扩展到 19 个文件，585 项全通过。`pnpm build` 通过。生产构建配合受控 HTTP 和 SSE 响应，用 Chrome 在 1440 和 390 像素宽度各验证 8 个场景，覆盖刷新、断流、停止接收、读取重试、审核交接和列表返回。没有遗留挂起连接。

一次全量测试收到终止信号后，单独重跑 `VITEST_MAX_WORKERS=6 LLM_DEEPSEEK_SMOKE=0 pnpm verify`，正常退出。文档、NUL 字节、格式、类型和 lint 检查通过，2660 项测试通过，1 项真实模型测试跳过。

### 2026-12-13（UTC−04:00） | M1.C.07 章节审核与编辑决议回写

在 dev `221fec4` 核对 [#162](https://github.com/lyty1997/Narrative-Maestro/issues/162) 的原生子树和 [#329](https://github.com/lyty1997/Narrative-Maestro/issues/329)。
产品方向 D1–D8 已确认。同步[审核页面](../frontend/m1-frontend-contract.md)、[编辑器](../frontend/editor-and-author-mode.md)、
[草稿来源](../backend/data/data-model.md)与[停写升级](../cross-cutting/deployment-and-operations.md)。前端、接口和数据层共同区分
“通过 A 并保留 B”与“发布换版后无改动重送”。仅状态推进也保留旧稿来源，继续编辑须本人确认。具体接口字段、冲突顺序及
`chapter.draft_base_conflict` 是[编码前待确认的候选](../backend/api/m1-api-contract.md)。

对照 [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request)、[本地存储并发边界](https://html.spec.whatwg.org/multipage/webstorage.html)
与 [PostgreSQL 行锁](https://www.postgresql.org/docs/current/explicit-locking.html)，把同分区互斥和跨设备竞争分开验收。
参考 [TipTap Markdown](https://tiptap.dev/docs/editor/markdown) 与 [jsdiff](https://github.com/kpdecker/jsdiff)，
原始字节、富文本语义与草稿逐行差异分别验证。更新并回读 18 个开放 Issue，补 22 项待验收用例，未改变原生依赖或关闭状态。

本地 Node 24.18.0。起初按 UTF-16 长度推断，25 万个单码点非 BMP 字符加一个汉字仍能通过草稿校验。
核对锁定的 Zod 4.6.7 与共享 schema，按 Unicode 码点重测空串、中文、代理对及组合字符的 13 组读写输入，
并验证 5 组逐行对比均可还原两端原文。现有草稿 PATCH 严格拒绝候选新增字段，不能当作 #329 已实现。
`pnpm exec vitest run --no-cache --maxWorkers=3` 定向运行共享草稿、重审策略、章节详情、认证清理与会话、版本读接口，
6 个文件 165 项通过。本次仅更新文档和 Issue。未执行数据库迁移、浏览器联测或新功能验收。

### 2026-12-14 | #245 章节审核报告

[报告投影](../../apps/web/src/features/reviewer/report.ts)复用共享章节校验，只展示同项目、同章、同正文的最新 textual 报告。
旧版报告解释正文换版，历史基线缺失保留提示。首审核对后端按最新报告和 Git 引用判定的顺序。
[定向测试](../../tests/web/reviewer-report.test.ts) 29 项通过，隔离移除版本检查、误用审核前后 revision 相等、忽略跨章分别使 4、6、2 项失败。
二审确认三维顺序、严重级稳定排序、冻结依据与零请求，含相邻模块共 215 项通过，Web 构建通过。
#246 仍须独立校验正式正文与独占权，#247 负责页面。

### 2026-12-14 | #246 审核决定与同键确认

[审核决定](../../apps/web/src/features/reviewer/decision.ts)须先取得同章资格，重读正式正文并核对草稿保全。
三种结论均不预选。最终点击冻结章节版本、报告与决定。未知结果仅可显式沿原键确认，成功或已知冲突均重读。
首审复现并修复锁在递交间隙未归还、读取取消回滚可恢复旧授权。观察仍可展示上次结果。
二审复现并修复离页取消接手者、撤销更高版本的问题。[定向测试](../../tests/web/reviewer-decision.test.ts)
105 项通过，分别移除报告 SHA、最新 ID、正文读取轮次检查使 1、1、2 项失败。
相邻模块合计 676 项、真实审核事务与 Writer 联测 13 项通过。此处使用可控锁与草稿，#208 和 #247 接入实际页面。

### 2026-12-14 | #208 本地工作稿、发布备份与章节锁

[章节锁](../../apps/web/src/features/chapters/chapter-lock.ts)让同页命令借用编辑权，同账号同章跨页互斥。
[本地存储](../../apps/web/src/features/editor/local-drafts.ts)分开校验工作稿与发布备份，重新登录先确认，存储失败保留原始证据。
首审修复空稿旧回调、释放瞬间的借用写入和错误回执。二审修复持有期交接、取消、失效时钟与写后回读。
[定向测试](../../tests/web/local-drafts.test.ts) 61 项，含认证和审核共 346 项通过。
隔离 Chrome 145 两页 20 轮均只有一个持有者，配额不足原值不变，异常关页可接手。账号分区仅限制应用内访问。
#209 处理版本裁决，#214 接工作台与认证切换，#162 验证完整链路。

### 2026-12-14 | #329 L2 原始依据与显式采用

[0023 迁移](../../packages/core/migrations/0023_chapter_draft_base.sql)保留旧草稿未知来源，拒绝未停写升级和有损降级。
[保存](../../packages/core/src/services/chapter-draft.ts)与[发布](../../packages/core/src/services/chapter-publish.ts)核对请求和原稿依据，只有显式采用可认领，回退与审核保留原稿。
真 PG 和 Gitea 的[并发对照](../../tests/helpers/chapter-draft-race.ts)复现旧实现会在回退后发布旧稿。
分别移除保存来源、主版本或发布预检使 2、3、3 项失败。首审修复失去项目访问后仍可返回冲突稿及落版的问题。
二审补齐提前拒绝的禁缓存响应，验证降级等待并发写入后拒绝丢失来源。
[跨层样本](../../tests/helpers/draft-fixture.ts)供 #209 至 #216 复用，部署前仍须按 D8 停写并阻止旧进程重连。

### 2026-12-14 | #215 版本历史与本地逐行对比

[版本面板](../../apps/web/src/features/versions/version-panel.tsx)按章节加载，独立核对列表游标、不可变正文和有向差异。
[本地对比](../../apps/web/src/features/versions/local-comparison.tsx)只接收两份原文，限制行数、编辑距离和计算时间，受限时仍可逐份查看。
首审用真实追加和伪首页复现游标越界与前缀丢失，补齐追加校验和章节 UUID 规范化。隔离移除五项身份或续页校验均能复现失败。
二审区分空白与同形字符，截断提示保留到选区、剪贴板、导出和回执。Chrome 145 在 1440 与 390 宽验证，工作稿不触发历史读取。
隔离 Web、API、PG、Valkey 和 Gitea 以模拟生成的章节核对三个版本，正文和正反向差异与接口一致。#216 接回退，#214 接工作稿比较。

### 2026-12-14 | #247 作者审核与正文交接

[审核面板](../../apps/web/src/features/reviewer/review-panel.tsx)按最新报告、正文与本次独占权区分只读和显式确认。有工作稿时可先对比原文。
[交接测试](../../tests/web/reviewer-handoff.test.ts)覆盖 Writer、自动审核与刷新交错。首审修复旧订阅误撤接手读取及元数据追平时误收取消回滚值。
[决定测试](../../tests/web/reviewer-panel.test.ts)覆盖草稿保留、接手、失锁和三种终态。二审复现后台换报告时出现两种重读入口，未知结果只留原操作继续确认。
移除身份、等待或复用检查的六个隔离对照均失败。相关 Web 908 项和真实依赖 41 项通过。
独立页遇到未确认的本地工作稿暂停决定。#214 接入编辑器持有权和最新副本，#162 总验收覆盖真实跨页与跨设备路径。

### 2026-12-14 | #216 版本回退、重审与草稿保留

[回退控制器](../../apps/web/src/features/versions/revert.ts)在同章独占权内复核历史目标、章节和规则。确认冻结恢复说明、重审策略和幂等键，未知结果只核对原请求。
[回执测试](../../tests/web/revert.test.ts)覆盖同版复用、前向提交、重放和原稿来源。首审修复了不一致回执被采信及自动审核抢先完成时误报读取失败。
[工作台测试](../../tests/web/revert-panel.test.ts)覆盖决定占用、只读对比、接手、取消与真实方向。二审复现补读抢占接手者、未发送就失效和错误被遮蔽，已逐项修复。
九个隔离消融均检出故障。真实浏览器、PG、Valkey、Gitea 与模拟模型核对前向恢复只新增一个版本，同版关闭重审不新增请求，开启只新增一组重审事实。
另一设备仍读到原稿和原始依据，旧保存与隐式采用均被拒绝。#214 接编辑器持有期与启动裁决，#162 汇合跨模块验收。

### 2026-12-14 | #216 恢复说明长度复核

[恢复说明校验](../../apps/web/src/features/versions/revert-api.ts)改用共享请求的原字段。包含前缀恰好 160 个码点的说明可能超过 160 个 UTF-16 单元。
[两种重审请求](../../tests/web/revert.test.ts)与[弹窗](../../tests/web/revert-panel.test.ts)复现了合法说明被拒和残缺代理项可点确认，修复后按同一字段判定并原样送出。

### 2026-12-14 | #207 作者正文编辑器

[编辑面](../../apps/web/src/features/editor/markdown-editor.tsx)接收受控的原始 Markdown，切换、撤销与显式源码编辑按输入版本隔离。
[转换测试](../../tests/web/markdown.test.ts)逐项核对 M1 节点、组合语义和未知结构，未支持结构保留源码。首审修正列表中的占位段、换行后的转义、相邻列表和代码围栏。
[组件测试](../../tests/web/markdown-editor.test.ts)复现局部强调多写空格、快速撤销漏回调、只读再进入和源码接手后重用旧正文。二审后逐项转绿，八次单项消融均能检出。
独立 Chrome 145 在桌面及 390px 验证粘贴、撤销、只读与共享草稿码点上限。超长源码行允许横滚，避免原生折行时浏览器在替换单字时异常退出。
#214 负责接入章节和草稿生命周期。编辑组件没有持久化及网络请求。

### 2026-12-14 | #209 编辑器启动恢复

[启动判定](../../apps/web/src/features/editor/startup.ts)按当前账号、编辑权、授权读取与三项版本选择正文。原账号确认旧副本后仍需核实来源。
[本地凭据](../../apps/web/src/features/editor/local-drafts.ts)在内存附带签发分区，磁盘格式不变。备份不进入工作稿优先级。云端来源未知、审批后仅主版本改变也会保留冲突双方。
[恢复矩阵](../../tests/web/editor-startup.test.ts)首审复现不可编辑时提示跨登录确认、交接期过早确认及无锁页要求重读。修正顺序后通过。
二审验证 80 次时间变形，逐一撤去三项围栏、签发身份、登录代次、来源、字节核对和长度保护或加入时钟比较，九次均能检出。
#210 使用已裁决快照，#214 编排实际获取编辑权、重读和本人确认。

### 2026-12-14 | #210 同章草稿同步

[控制器](../../apps/web/src/features/editor/draft-sync.ts)先尝试本地备份，按单一路径提交当前正文和三项版本。
[查询适配器](../../apps/web/src/features/editor/draft-query.ts)复核两种章节详情和云端草稿，编辑结束只移除本页提交的专用缓存。未知结果暂停写入，409 即使重读失败也保留比较义务。
[首审](../../tests/web/draft-sync.test.ts)修正到期后又输入、对账后未续存和旧凭据认领新稿等七项失败。
[二审](../../tests/web/draft-transport.test.ts)与重审修正同内容缓存交接、闲置回收、确认前替换原稿和迟到提交掩盖冲突等八项失败。十二次单项消融均在相应层检出。
独立浏览器在 1440px 和 390px 检查同域双页、跨会话竞争和成功响应丢失，草稿版本由 6 推进到 11，Git 历史不变。#211 处理选择，#213 使用强制同步凭据，#214 接入页面和认证退出。

### 2026-12-14 | #211 草稿冲突比较与裁决

[冲突模型](../../apps/web/src/features/editor/draft-conflict.ts)保留本机工作稿、旧云端草稿与当前正式版，重复竞争时保留已经看过的中间版本。
[确认面板](../../apps/web/src/features/editor/conflict-panel.tsx)沿用通用对话框，比较和复制不授权写入。采用只使用当前展示的三项版本，放弃本机工作稿前重读并复核原始凭据。云端丢弃另交 #212 确认。
[首审](../../tests/web/draft-conflict.test.ts)修正二次竞争、仅接受本机删除、草稿会话改变与同文换代等五项失败。
[二审](../../tests/web/draft-conflict-panel.test.ts)复现可变依据、空串和失权遮罩前的复制与拖放，补充跨账号独立样本后十三次单项消融均可检出。
Chrome 145 在 1440px 和 390px 以两设备验证审批后的依据变化、旧选择再冲突和再次明确采用。接受服务端保留云端草稿及 Git 历史。#214 负责整页接入。

### 2026-12-14 | #212 幂等丢弃与工作副本清理

[确认窗口](../../apps/web/src/features/editor/discard-dialog.tsx)展示本页、本机与云端原文。[丢弃操作](../../apps/web/src/features/editor/discard.ts)冻结原键与草稿版本，未知只同键对账，成功后读取失败只重读。
[持有期核验](../../apps/web/src/features/editor/draft-hold.ts)要求本次无稿读回、原身份和工作稿凭据。只清理工作稿，不修改发布备份。
[真实请求测试](../../tests/web/discard-api.test.ts)发现草稿 GET 丢失追踪编号，保存和回退同源，九个反例均已修正。
[首审](../../tests/web/discard.test.ts)修正旧读取可复用、拒绝后误传、在途卸载保全和暂停时旧凭据外借。
[二审](../../tests/web/discard-dialog.test.ts)修正取消重置截止时间、依据误报、失权残留和矮屏焦点不可见。十五次单项消融均能检出。
Chrome 145 在 1440px 与 390px 通过真实丢弃、过期、无稿与同键重放，六次请求只追加三条清理事件，接手页新稿及原发布备份不变。整页接入交 #214。

### 2026-12-14 | #213 作者保存版本与原文重送

[确认弹窗](../../apps/web/src/features/editor/publish-dialog.tsx)沿用 #206 策略，改动建议只影响可选重审。
[版本保存](../../apps/web/src/features/editor/publish.ts)先经 #210 核实最新正文，再重读规则、冻结请求。未知只重放原操作，已收到成功回执只重读。
[首审](../../tests/web/publish-api.test.ts)及关联反例共十四项，修复缓存退役与编辑期不同步、新建版本作者失配及[发布和回退](../../apps/web/src/features/versions/refresh-version.ts)接受不可能的审核进度。
[二审](../../tests/web/publish-dialog.test.ts)实测异步打开会丢失触发按钮，改为读取规则前记录焦点。[持锁期](../../apps/web/src/features/editor/draft-hold.ts)拒绝按推算的版本号标记本机稿。十五次单项消融均被检出。
Chrome 145 以 1440px 和 390px 实测同文对照、发布换版、切断成功响应、明确同键重送与审核完成后决定。隔离 PG 和 Gitea 核实一次关联请求、零新增重送版本。另测已批准后写入配额不足，保留旧备份并报告降级。正式页面与退出流程交 #214。

### 2026-12-14 | #214 章节作者编辑与同章交接

[章节工作台](../../apps/web/src/features/chapters/chapter-workspace.tsx)挂载[作者编辑区](../../apps/web/src/features/editor/editor-slot.tsx)。进入和接手都复核登录、项目与章节，在本次独占权内读取正式版、草稿及本人认可的本机副本。
[退出与导航](../../apps/web/src/features/editor/leave-editor.tsx)按保全结果交给原命令。真实后退先于 Next 处理，主动登出先暂停输入。会话失效后备份失败仍清理内存并告知风险。
[首审](../../tests/web/editor-progress.test.ts)用六个反例修复进度误关编辑、结果未知时开放输入及配额失败反复备份。审核同页借锁只针对正式版，保留最新工作稿，换依据需重新确认。
[二审](../../tests/web/editor-privacy.test.ts)覆盖草稿、审核、历史、回退与规则入口的撤权信号。先保留本机原字节，撤下整章各面板并清理本会话对应缓存，避免发布成功后仍从审核区看到原文。
Chrome 145 在 1440px 和 390px 联测键盘重送、原文保真、双页交接、冻结与崩溃、两设备 409、退出与本人重登。真实服务端验证 50 万码点，超长旧稿用受控读取，原文完整可对比。侧栏经可撤销的编辑资格交 #188。

### 2026-12-14 | #188 本章创作意图与审核依据

[编辑侧栏](../../apps/web/src/features/intents/intent-sidebar.tsx)读取本章和分卷的精确规则，六类意图按稳定标识保留顺序、其他钩子和未改的历史原文。
[保存](../../apps/web/src/features/intents/use-intent-rule.ts)复用规则冲突及未知结果处理，同项目全部筛选失效，核对成功回执和权威列表。送审与回退复用同一策略，拒绝后重读当前规则和报告。
[首审](../../tests/web/intent-reconcile.test.ts)复现自动保存回读打断正文及意图输入，分别保留持锁本页的键入与写命令的完整校验。失效关联不能重发，未决结果不宣称可关闭重审，未改内容单独提示。
[二审](../../tests/web/intent-handoff.test.ts)在关闭 StrictMode 后复现接手时沿用先前在途读取，等原操作结束再重新核实。准备请求和令牌刷新期间重新验证编辑权、规则和大纲。
Chrome 145 在 1440px、390px 验证二十条键盘焦点与滚动，实跑双页接手、跨设备冲突、迟到响应、六类意图保存及自动审核。另用受控身份响应核对用户和租户隔离。组合验收交 #183、#162。

### 2026-12-14 | #162 单章生成、审核、工作稿与版本的组合验收

[工作台浏览器验收](../../scripts/e2e/chapters.ts)从章节列表进入隔离的真实 Web 和 API。运行 `pnpm test:e2e:chapters`，在 1440px 和 390px 分别核对首次审核、小改重送和双页接手。
[首审](../../tests/web/chapter-integration.test.ts)发现，退出编辑后即使本机工作稿与云端完全一致，也无法通过正式版。[独立审核入口](../../apps/web/src/features/chapters/chapter-writing.ts)现复查本次登录、独占权、原始依据、会话和原文，确认和实际发送前再核对本机副本。未同步、跨登录和同文换代的旧回调仍不能提交。
[二审](../../scripts/e2e/chapter-evidence.ts)从 Git、PG、用量和请求逐笔追溯。旧报告失效后，同文重送仅增加一份报告。通过正式版保留本机工作稿、发布备份和云端原件，明确采用新依据后才续写。另测修改决定回执丢失、原键核对、同文重新生成及新报告再确认。
[断线与刷新](../../tests/web/writer-reconcile.test.ts)各走两个 300 秒窗口，均为 46 次读取、零重发，结果未知。[六种草稿并发顺序](../../tests/helpers/chapter-draft-race.ts)核对正式正文始终来自 PG 已登记引用。十四项前端单独消融均检出。
受控读取[500,001 码点正式版](issue-162/390-500001.png)，完整保留只读原文和比较。对同一份[500,000 码点工作稿](issue-162/1440-500000.png)，仅改变同步状态就能区分可保留与应阻断的决定。
提交前以 Chrome 145 和模拟模型实跑。三个场景各用独立测试项目，图中标识随运行变化。桌面查看[首次报告](issue-162/1440-report.png)、[旧报告失效](issue-162/1440-stale.png)和[同版重送后重新决定](issue-162/1440-resubmitted.png)。窄屏查看[本地对比](issue-162/390-comparison.png)和[通过并保留草稿](issue-162/390-preserved.png)。#162 保留给用户复核。

### 2026-12-14 | Director 组织起草与作者手写的设计复核

[作者工作台](../frontend/director-and-author.md)从空作品列表开始。作者点一次可以委托整章起草，也可以先聊或直接手写。
现有[试用手册](../user-guide.md)更正了章节页的说明。试用保留表单默认设置，实际创作内容用普通文字写入细纲。
[接口候选 §10.1](../backend/api/m1-api-contract.md)与已交付的 #162 分开评审。

**首轮复核**。把“只写林晚看得见的事。”分别输入大纲元数据、写作约束、钩子设计，当前三个表单都拒绝提交。
同一文字放入细纲，保留其他默认值即可创建。直接重建结尾对象能保留既有作者意图，却会丢掉陌生的同级字段。
用原对象只改结尾的对照保留同级字段、意图摘要空白和未编辑的 5,000 层嵌套数据。故新交互需在完整快照上做定点修改。
实际前端构建配内存接口在 1440px 和 390px 验证到“生成章节”，没有调用真实模型或改动作品库。

**二轮复核**。只要求作者选段会让没有想法的作者无从开始。按[角色分工](../architecture.md)改成由 Director 查阅相关作品材料、安排 Writer 起草并交回结果。
现有消息读取器拒绝新增字段，候选保留原读取形状并按需请求扩展。现有服务用同一正文和内存事务替身验证，
BACKLOG 禁止保存和送审，USER_REVIEW、APPROVED 允许。仅放开编辑按钮无法写首稿。仅检查章节版本也挡不住首次生成与草稿保存竞争。
新方案将写作建议与直接提交正式版本的生成流程分开，要求在状态更新时同时核实有无稿件。

**交接**。预设短章的独立交互示例在 1024、736、390、320 像素下走通。记录到从首页到完整一章仅一次点击，
零键盘与输入事件。另验空白手写、对话拟稿、只采用结尾、改后续写、选段变化、拒绝与撤销。
现有界面与共享契约测试 822 项、试用启动命令测试 2 项通过。以上为现状与设计验证。
新协议、服务端调度、数据库迁移、真实模型质量与首次使用者的独立试用尚未验收。

### 2026-12-14 | 章节编辑与独立审核的五项审查修复

[Markdown 转换](../../apps/web/src/features/editor/markdown.ts)在块解析触及嵌套上限、引用定义重复或未使用时保留源码。用 19 层与 20 层引文、混合列表和同址不同标签验证，改首段不再丢后文。
[工作台](../../apps/web/src/features/chapters/chapter-writing.ts)在独立审核和历史读取确认撤权时撤下正文与复制入口，清理本章缓存。复核发现元数据缺章原先仍留有历史缓存。再用[迟到响应](../../tests/web/editor-privacy.test.ts)区分仅退出编辑与重新核实权限后接手，前者仍会处理撤权。
[超限正文](../../tests/web/editor-limits.test.ts)可在本人确认后只读核对上次登录的本机副本。核对结束归还独占权，正文变短也不进入编辑。拒绝、锁忙、副本换代和未同步均不能绕过审核校验。
[意图简述](../../tests/web/intent-sidebar.test.ts)与共享校验统一按去除首尾空白后的码点计数，核对 500 与 501 的保存边界和实际请求。
同一组 228 项用例在 `3265fe5` 上失败 21 项，修复后全部通过。`pnpm verify` 通过，4,064 项测试通过，跳过 1 项真实模型测试。
Web 生产构建通过。Chrome 145 使用受控接口在 1440px 和 390px 各验证五个场景，未连接真实后端或模型。

### 2026-12-14 | 章节编辑的格式保真、自动保存与同版回退

- [Markdown 转换](../../apps/web/src/features/editor/markdown.ts)原先会在内层粗体结束时提前关闭外层粗体，仅改第二段也会把首段 `**甲 **乙** 丙**` 改成 `**甲 乙** 丙`。现在建树前识别同类粗体或斜体嵌套，保留源码。混排、相邻标记和行内代码仍可富文本编辑。
- [草稿同步](../../apps/web/src/features/editor/draft-sync.ts)原先把聚焦刷新跨过五秒保存时限误判为冲突，实际未发送 PATCH。现在仅首次发送前可补读一次，核对章节、正式正文、草稿来源、会话与原文。真实 409 和结果未知均不得自动重发。
- [同版回退](../../apps/web/src/features/versions/revert-refresh.ts)未重审时，核实一致的草稿由原编辑器接收，保留本页工作稿与独占权。首轮复核用读回慢于保存时限、缓存再次失效和编辑权交接复现了重复读取与旧页抢写，现已覆盖[交接](../../tests/web/editor-handoff.test.ts)和[出站](../../tests/web/draft-transport.test.ts)路径。
- 二轮复核确认补读失败仍保留新输入，取消退出能恢复保存。单独移除编辑器通知后，回退成功但首次读回失败时，手动重读成功仍无法保存，因此保留通知。浏览器复现短暂只读后自行切回富文本，[恢复编辑](../../apps/web/src/features/editor/markdown-editor.tsx)现保留作者的源码选择。
- 用同一组 317 项测试对照，`6570418` 失败 22 项，修复后全部通过。`pnpm verify` 通过，4,097 项测试通过，跳过 1 项真实模型测试。Web 生产构建通过。Chrome 145 在 1440px 和 390px 分别验证嵌套原文、聚焦后仅保存一次、同版回退后续写与保存，使用受控接口，未连接真实后端或模型。

### 2026-12-14 | 审核决定与草稿自动保存、Markdown 原文保真

- [审核决定](../../apps/web/src/features/reviewer/decision.ts)原先在写入后立即归还编辑权，恢复的自动保存可取消正在核对的章节读取。[同页对照](../../tests/web/editor-handoff.test.ts)固定读回延迟 500 毫秒，输入后立即申请能通过，等待 4,690 毫秒再申请则丢失确认。现在持有编辑权到核对结束，覆盖首发、同键重放和报告过期。读回失败或离页也只归还一次。
- [Markdown 检查](../../apps/web/src/features/editor/markdown.ts)原先漏掉内嵌自动链接、以注释开头的 YAML 文档头和分词后被强调标记拆开的公式。仅改末段，首段就会丢失外层链接目标、改成标题或多出转义符。现在建树前核对同类标记、头部边界和跨标记的成对定界符，含未支持结构时保留源码。高亮和标题属性也走同一检查。
- 首轮复核发现第一版会误拦相邻分隔线、分隔线间的标题和含强调的金额，也漏掉跨软换行的公式。修正后用[正反样本](../../tests/helpers/markdown-samples.ts)核对代码、转义、实体、相邻链接和普通金额。二轮在隔离副本保留修复前工作区已有的嵌套强调检查，同组 310 项测试修复前失败 22 项，修复后全部通过。
- Web 生产构建通过。Chrome 145 在 1440px 和 390px 各核对三类源码末段编辑及审批。审批各一次 POST、元数据和正文各一次 GET，没有草稿 PATCH，本机工作稿和云端旧稿均保留，章节锁已释放。浏览器使用受控接口，未连接真实后端或模型。
- `pnpm verify` 通过，4,130 项测试通过，跳过 1 项真实模型测试。另以 500,000 码点验证长注释文档头和末尾公式保留源码，行内代码里的公式字面量仍可富文本编辑。

### 2026-12-15 | 新书与迁入、长篇一致性、灵感集及外部创作边界

- [范围 §2](../phase1-scope.md)和[路线 §4.5–7](../implementation-plan.md)按作者决定更新。[M1 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 新增 #350–#355，分别跟踪 Director 与手写、历史恢复、五类 Markdown 迁入、带出处的作品档案、自助恢复、真实模型与对照验收。#251、#328 归 #354，保留 #162 原边界。
- [迁入 §5](../backend/agents/director-spec.md)区分阅读范围、批准正文和采纳推断。[图谱 §3.1](../backend/agents/graphbuilder-spec.md)承接确认过的大纲与分章细纲。[M2 #330](https://github.com/lyty1997/Narrative-Maestro/issues/330)核对跨卷证据、补跑、只读多轨时间线、恢复与分档验收。
- [M3 灵感集](../frontend/pwa-offline.md)从 M4 前移至 #347。[外部入口和常驻服务](../architecture.md)分别归 #348、#349，产品不反向驱动第三方 Agent。新稿免审、完整 Markdown 导出前移、跳章仍待裁决。
- 本次只记录产品设计与验收责任。未批准新接口或数据契约，未实施、使用私人稿件、调用付费模型或签收功能。

### 2026-12-15 | #162 已交付部分的浏览器复验

基于 dev `65704185` 和已有本地改动，在隔离账号及临时项目中使用 Chrome 145、真实 Web、API、PostgreSQL、Valkey 和 Gitea。生成、Director 对话与审核使用内置示例。范围为本地体验复验，保留 #162 供作者试用。

| 环节 | 首轮反例与修复 | 第二轮复核与交接 |
| --- | --- | --- |
| 正式正文 | 审批后刷新，历史里有正文，详情却只显示元数据。详情改为读取与当前正式版本匹配的原文。 | 核对撤权、错版、空正文和重新读取失败。修订时旧稿暂不可读仍能发起允许的重新生成。 |
| 章节与审核 | 390 × 844 的生成按钮起点在第 1436 像素，审核正文排在整段编号之后。将完整元数据、用量、审核依据收进可展开区域，保留过期提示。 | 同一书名和章节名复测，按钮起点在第 524 像素，320 × 568 也可见。退回再生成时同文新报告不再带上次决定，确认与手改各有入口。 |
| 大纲与章节安排 | 新建表单落在手机首屏外，普通路径出现 JSON。常用输入前置，可选字段折起，保留所有校验。 | 长列表选中后标题、细纲未聚焦的两项浏览器反例先失败，补齐主动定位后大纲和规则两套验收均通过。展开输入无效 JSON 后收起仍阻止保存。 |
| 编辑、保存与版本 | 打开编辑、解决冲突后正文仍在屏外，历史列表展示机器备注，回退回执被后载入内容挤走。精简工具栏与默认信息，保留完整依据。 | 核对备注超长、同秒版本、正文三连号、截断与复制。工作稿比较不读历史差异，主动比较两版只按选定方向读取一次。320 和 390 像素均实测回退及自动重审结束后可见回执。 |

- 独立组合复核从空项目进入灵感、大纲、安排、建章、生成、退回、手改、送审、历史对比、恢复和审批。两页交接时只通过正式版，草稿未混入。选择草稿并确认新依据后，另一页刷新可继续读到草稿。实际回退保留历史，再次审批后刷新正文匹配。
- `pnpm verify` 通过，4,141 项通过，跳过 1 项需真实密钥的模型测试。`pnpm build` 通过。[章节 Chrome 验收](../../scripts/e2e/chapters.ts) 在 1440 和 390 像素下的首次审批、换版后同文重送、保留草稿通过共 6/6 通过，临时库已回收。使用阶段交接摘要，未主动压缩上下文。
- 本轮未重复执行 #329 的全套升级与降级演练，也未验收真实模型、从空白手写或 Director 编排起草。未推送、未触发远端 CI、未关闭父任务。

### 2026-12-15 | 章节读回、重新生成和 Markdown 原文保真

- [自动保存](../../tests/web/editor-progress.test.ts)在本地配额不足时先写入“内容一”，读回期间再输入“内容二”。正文先返回 503 会取消元数据读取、销毁编辑器并提前归还锁。现在[两种详情分别结算](../../apps/web/src/api/query-cache.ts)，任一失败仍须核实保存结果。元数据先失败、正文随后返回 404 时仍会撤销访问。
- 元数据超时曾把恢复按钮一起冻结。[章节页](../../apps/web/src/features/chapters/chapter-detail.tsx)现在可单独重读元数据。首轮复核发现重读再次挂起时没有截止时间，统一限时又会截短 Writer 对账。只给页面同一代次的恢复读取加期限，连续超时后仍能核实并保存最新输入。
- [暂停章节和退回修改](../../tests/web/writer-panel.test.ts)使用当前章节与规则启动新任务，旧正文加载慢或暂时不可用时仍能生成。第二轮复核发现正文已读到更高版本后再返回 503 会放行旧依据。[按钮和实际出站](../../apps/web/src/features/writer/flow.ts)现在共同拦截已证实的版本矛盾，重读一致后才恢复。
- [Markdown](../../apps/web/src/features/editor/markdown.ts)在分词合并前识别反斜杠公式和行内脚注。普通方括号避免写成公式，源码编辑保留未修改区间的换行。用[真实编辑器](../../tests/web/markdown-editor.test.ts)改末段、撤销、粘贴并核对 500,000 码点边界。
- 同一组 251 项测试在修复前的工作树副本上失败 25 项，修复后全部通过。`pnpm build` 通过。生产构建配受控接口在 1440px、390px、320px 下通过 18 个场景，核对实际写入、编辑锁与恢复按钮。本机配额一直不足时，核实后仍可将最新输入写到云端，页面继续提示本地备份失败。
- `pnpm test:e2e:chapters` 另通过 6 个场景，使用本机 PostgreSQL、Gitea、Valkey 和模拟模型，专属资源已回收。
- `pnpm verify` 通过，4,168 项测试通过，跳过 1 项真实模型测试。本轮仅本地修复与验证，未提交或推送。

### 2026-12-15 | 单作者创作、迁入导出与场景卡片的验收边界

- [M1 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 补入 [#357 章节编排](https://github.com/lyty1997/Narrative-Maestro/issues/357)、[#358 自主定稿与跳章](https://github.com/lyty1997/Narrative-Maestro/issues/358)和 [#359 创作资料导出](https://github.com/lyty1997/Narrative-Maestro/issues/359)。[作者编辑](../frontend/editor-and-author-mode.md)区分自由创作、顺序定稿和历史原件。保留 #162 已定义的交付边界。
- [Director 取材](../backend/agents/director-spec.md)区分 Markdown 与 TXT 迁入、旧作摘要、准确批准版本及未来计划。预写随大纲和细纲保存。补全文件往返、缺章、原件冲突和跨卷同号的[组合验收](../implementation-plan.md)。
- [M2 #330](https://github.com/lyty1997/Narrative-Maestro/issues/330) 新增 [#360 场景卡片](https://github.com/lyty1997/Narrative-Maestro/issues/360)，待 #336、#338 完成后交付，纳入 #346。作者可接受剧情偏离，受影响的 AI 续写仍须按原条件恢复。
- 已回读 GitHub 新增 4 项、更新 14 项及新增 4 条父子关系、9 条依赖。仅回写产品设计与验收，不变更运行时、批准接口或执行付费评测。

### 2026-12-15 | M1、M2 需求评审结论与组合验收

- [M1 #72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 统一[当前定稿与导出](../frontend/editor-and-author-mode.md)的版本判据。补入候选迟到后的只读对照、揭晓时点、缺章裁决和稳定归属。[#355](https://github.com/lyty1997/Narrative-Maestro/issues/355) 汇合真实入口与文件往返，M1.D.04 单独核对 CI 冒烟。保留 #162 已验收范围。
- [M2 #330](https://github.com/lyty1997/Narrative-Maestro/issues/330) 明确[无同次报告的候选采纳](../backend/agents/graphbuilder-spec.md)和[源章退出时的进度交接](../phase1-scope.md)。保留独立段和手改，新任务默认手动。[#346](https://github.com/lyty1997/Narrative-Maestro/issues/346) 在正式盲测与独立容量复验前核对共同候选，判据见[实施路线](../implementation-plan.md)。
- 回读全部 65 个开放 Issue，更新的 27 个正文与预期一致。#72 新增 9 项、#330 直接子项 19 项的父项与直接前置逐一相符。64 条开放阻塞关系及 44 条开放父子关系未变，合并检查无环。未新增或关闭 Issue。
- 复算示例中，100 题取回 95 题、遵循 90 题、同时满足 85 题。千章样本仅第 887 章出错时，前 250 章抽查漏检，全量核对检出。两例仅检验验收方法。未改运行时，未批准接口、数值门槛或评测支出。

### 2026-12-15（UTC−04:00）| M1.D.03 开发环境验收

- 基线为 `main@d570d94` 与 `dev@e19464f` 的相同文件树。Linux、Node 24.18.0、pnpm 10.30.2、Compose v5.1.0。本机从 Git 新克隆并按锁文件安装，临时副本只为隔离替换项目名、容器名、等待目标和回环端口。原开发实例未做回退、重置或角色变更。
- `pnpm dev:services`、`dev:wait` 后四个容器均健康。Valkey 返回 PONG，Gitea 健康接口和 MailDev 首页均为 200。`db:migrate`、`db:roles`、`db:check` 核实 PostgreSQL 的 AGE、citext、计量表及双角色。23 个迁移全部应用，再执行跳过 23 个。空业务库 `db:rollback` 后账本为零，再回退为空操作，重新应用 23 个。
- 首轮审查在 Gitea 1.27.2 复现同名组织和非法名 `bad..name` 的 POST 都返回 422，回查分别为 200 和 404。旧脚本对两者均报成功。修正后只有同名私有组织能复用，另测名称不符、可见性和重定向。`dev:reset` 删除本轮独立卷，原配置未变。旧令牌被新实例拒绝（401），依 [README](../../README.md) 仅置空令牌值，再初始化生成新令牌，权限 0600，二次初始化及迁移成功。
- 二轮审查发现同实例的空库可以借用集群角色通过旧 `db:check`，扩展与业务表查询都为空仍退出 0。改为库内断言，空库与仅有扩展的库分别在对应检查退出 3，完整库退出 0。开发脚本测试 20 项通过。CI 增加重复初始化与迁移前后反例。后续浏览器测试仅通过受管专属库、角色与组织运行。无需更改业务接口或数据模型。

### 2026-12-15（UTC−04:00）| M1.D.04 从网页登录到首章通过

- [#363](https://github.com/lyty1997/Narrative-Maestro/issues/363) 增加 [`pnpm test:e2e:m1`](../../README.md#浏览器验收)。复用单章的临时进程、身份、数据库、角色与仓库组织，先核对归属，再从登录起只通过网页发出写入。实际使用 Next、API、PostgreSQL、Valkey、Gitea，Director、Writer 和 Reviewer 使用确定性模拟模型。
- 首轮审查核实登录响应、修订后的节点与规则、建章选择、审核依据和项目阶段。开启自动建议后，作者对话前不能推进，对话后仍须作者确认。在独立副本仅将阶段事件的决定编号替换为用户编号，页面虽已通过，事件与请求比对仍然失败。恢复源码后再跑通过。
- 二轮审查单独丢弃生成成功终帧。原脚本在断流对账后报告多一次生成请求，改用网页已有的 SSE 解析器，直接定位到缺少成功终帧。正常链逐帧查序号、请求、任务、用量和结束状态，再比对正式版与审核报告。两个故障试验都回收了专属资源。
- 空卷初始化后的独立环境中，Chrome 145.0.7632.116、Node 24.18.0 在 1440×960 和 390×844 各通过一次。每本书从 INSPIRATION 到 OUTLINE 仅一次，三次模拟调用。每章一次生成、一次自动审核、一次作者决定，刷新仍为 APPROVED。设置入口隐藏，直达无跳转且为 404。实拍[桌面对话](issue-363/1440-director.png)与[窄屏提交决定前](issue-363/390-approve.png)。CI 与单章对照结果在对应 Issue 归档。真实模型和新增创作方式另验。

### 2026-12-15（UTC−04:00）| M1 核心模块覆盖率核查

- [#364](https://github.com/lyty1997/Narrative-Maestro/issues/364) 的[核查记录](m1-coverage.md)列出 12 组文件范围、各自目标、命中数和分母。`pnpm coverage:m1`、`pnpm coverage:m1 default`、`pnpm coverage:m1 db` 分别通过 535、4,181、615 项，跳过 1、1、3 项。真实模型未调用。全局连接耗尽另在独立 PostgreSQL 验证，释放后扫描恢复，库和角色均无残留。
- 首轮核对 172 个源文件，遗漏 60 个零命中文件会把行覆盖率从 37.04% 抬到 47.88%。二轮核对文件归属，单独查看用量落库发现只执行了常量声明，计量调用的高覆盖会掩盖这一点。补入 6 项汇总回归。固定脚本哈希重新跑完数据库专项，两次独立核算的文件集和分母一致。
- 单测中 10 组行覆盖、11 组分支覆盖低于目标，须在 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 继续跟进。未调整验收值、业务代码、接口或数据模型。默认及真实数据库覆盖保留为独立对照。

### 2026-12-16（UTC−04:00）| M1.C.07 单章组合复验

- [#162](https://github.com/lyty1997/Narrative-Maestro/issues/162) 的 9 个直属节点在内共 50 个后代（41 叶）均已完成。核对 116 条前置，父子与阻塞关系合并无环。以下复验现有交付，不含 [#350](https://github.com/lyty1997/Narrative-Maestro/issues/350) 的空白起稿与 Director 编排。
- **首轮从作者操作检查授权。** 在 `369a9a4` 的独立副本，对[退出编辑后的决定](../../apps/web/src/features/chapters/chapter-writing.ts)每次只改一处。忽略来源有 2 项失败，忽略逐字比较有 1 项失败，一律阻止有本机工作稿的作者决定有 7 项失败。逐次还原，校验原文件后 7 份[组合与交接测试](../../tests/web/chapter-integration.test.ts)共 262 项通过。[断流与硬刷新](../../tests/web/writer-reconcile.test.ts)各经两个 300 秒窗口，各 46 次 GET、零 POST，停在结果未知。
- **二轮从最终存储回查。** [#205 与 #329](../../tests/helpers/chapter-draft-race.ts) 定向 31 项通过。真实 PG 分别配合 Gitea 和内存 Git，覆盖保存与三种清理的六种次序、回退、旧来源及再竞争。Git 先写而 PG 拒绝可留下未登记的提交，正式正文仍按 PG 引用读取，原键重放不追加提交。对账归 #37。停写升级与降级保护沿用 [#329 的演练](https://github.com/lyty1997/Narrative-Maestro/issues/329#issuecomment-7681934662)。
- **真实网页交接。** `pnpm test:e2e:chapters` 用 Chrome 145、真实 Web/API、PG、Valkey、Gitea 与模拟模型，在 1440px、390px 各跑首次通过、[小改后旧报告失效](issue-162/1440-stale-current.png)并重送、[通过正式版保留工作稿](issue-162/390-retain-current.png)。六份结果逐项对比。另用临时脚本复测 18 组锁、身份、故障、版本与保真场景。[50 万码点](issue-162/1440-limit-current.png)含非 BMP 字符，两种宽度读回原文相同。多一个码点时输入被拒，另以[受控的超长正式版响应](issue-162/390-readonly-current.png)验证只读和本地比较。
- 新版界面默认折叠版本和审核编号。旧脚本等待隐藏字段超时，改为先展开再比对原编号和双向差异。一次复测收到终止信号，退出期间另有 Turbopack 错误，未确定原因。已核对临时资源回收，单独复跑完成。临时故障脚本和历史演练均与仓库常驻命令分开记录。作者自助恢复由 #354 验收，真实模型与长篇验收归 #355。

### 2026-12-16（UTC−04:00）| M1.C 原任务树与浏览器复验

- [#162 关闭](https://github.com/lyty1997/Narrative-Maestro/issues/162#issuecomment-7759110204)后重新读取 [#157](https://github.com/lyty1997/Narrative-Maestro/issues/157) 的 7 个直接子项。94 个后代全部 completed，含 76 个叶子、18 个下级 tracker。192 条直接前置均已关闭，合并父子与阻塞关系无环。#192 统一持久幂等操作类型，#206 统一重审策略。
- **首轮跨模块审查。** 在 `a0eaa67` 文件树的独立副本分别撤去一项检查。[会话轮换](../../tests/web/stage-advance-integration.test.ts)不再中止旧决定，[大纲](../../tests/web/outline-workbench.test.ts)在父节点已删除时多发一笔创建，[生成](../../tests/web/writer-action.test.ts)在页面展示后规则版本变化时仍可发起。各有 1 项定向测试失败。逐次恢复并核对文件哈希，复跑会话、项目、阶段、大纲、规则和章节共 16 份文件，367 项通过。
- **二轮从网页到事件。** `pnpm test:e2e:m1` 分别用 1440×960、390×844 从登录开始，各建一部新作品。启用自动建议后仍须作者推进。每次 11 笔业务写请求，阶段事件的操作者、追踪和决定均匹配。修改大纲与章节安排后建章，审核使用新版本，刷新读到已通过正文。每次只有一次阶段推进和三笔模拟调用，项目仍为 OUTLINE，设置无入口且直达 404。两份计数均与 [#363](https://github.com/lyty1997/Narrative-Maestro/issues/363#issuecomment-7758545895) 相同。
- #162 的旧稿升级另以断网临时 PG、最小章节表和仓库 0022、0023 复验。旧写连接未停时拒绝迁移，DDL 后故意中断不留新增列。旧稿往返后来源仍未知。降级确实等到并发写提交才拒绝移除已知来源。未触碰保留数据的库。
- 全量验证、浏览器、目标提交与 CI 逐项记录在 #157。各阶段用交接摘要衔接，未主动压缩上下文。原前端范围交给 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 继续核对九项新增产品需求和[覆盖率缺口](m1-coverage.md)。本批未调用真实模型、合并 main 或部署。

### 2026-12-16（UTC−04:00）| M1 剩余契约与验收拆分

本轮确认[作者交互](../frontend/editor-and-author-mode.md)、[接口 §10](../backend/api/m1-api-contract.md)、[数据模型 §8](../backend/data/data-model.md)、[审核恢复 §11](../backend/services/auto-review-spec.md)及[计量 §3.1](../cross-cutting/quota-billing.md)。核查基线为 main `5736588` 和 dev `3f15d1d`，文件树相同。本次仅同步设计和任务，没有提交推送、应用代码变更、数据库迁移、付费模型调用或任务关闭。

- **作者决定。** 送审固定原件，旧定稿持续有效直到作者明确替换。作者在审核中可自己写、存、定稿并主动停止指定审核。三类材料每日首尾和有变化的 15 分钟阶段稿可找回 30 天，主动留稿长期保留。材料授权跟随选中原章的新定稿，新增材料另选。正文与来源说明分别下载。
- **回放与反例。** Node 24.18.0 下用事务替身复现新章和审核中保存被拒。取真实查询条件及上下文装配对照异卷和批准变化，定位同卷未批稿被采用、前卷证据缺席。用本地请求替身回放[官方流式样例](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)，旧适配器收到正文后拒绝同帧用量。仅拆出用量帧即成功。首字前断线时替身已收两次请求而没有用量回执。固定缓存系数与[当日命中价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)也有差异。分别交给 [#366](https://github.com/lyty1997/Narrative-Maestro/issues/366)、[#367](https://github.com/lyty1997/Narrative-Maestro/issues/367) 和 [#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) 验证。
- **设计推演。** 排列旧审核交回、B 定稿并取消 A、插入前序缺口、重启及决定重放，要求先决定后重放，共 60 种顺序。模型内完整条件未见违例。分别撤去旧结果隔离、先验证再取消、前序复核、取消后停止扫描，各出现 30、10、20、24 种反例。未模拟真实锁、崩溃或账单。故障和跨模块演练仍须另验。
- **GitHub 回读。** [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 跟踪 12 个开放直接子项，含各级跟踪项共 46 个开放后代。新增 #366–#403，更新 14 个既有任务。回读 52 个任务正文与状态，核对新增 38 条父子关系和 64 条直接依赖。先接入 #368 和 #369，再移除 #355 对完整 #38 的前置，#343 保留原要求。父子完成条件与原生依赖合并检查无环。
- **文档验证。** `pnpm check:docs`、`pnpm check:diagrams`、`pnpm check:nul`、`git diff --check` 通过。本地使用 Node 24.18.0、pnpm 10.30.2、Java 8 和校验值与 CI 一致的 PlantUML 1.2026.1。CI 使用 Java 21，本轮未运行 CI。任务表 40 个子项逐一匹配 GitHub 父项，任务引用的 22 条文档路径均存在。仅从内存副本去掉 #355 对 #368 的直接依赖，核对能发现缺边。
- **交接。** 无新增前置的叶子为 #251、#328、#366、#367、#370、#371、#384。#251 交付审核恢复设计。任务分工见[实施路线 §4.5](../implementation-plan.md)。隔离网页、真实大材料、对照、费用及目标主干门禁尚未验收。真实调用前另报测试材料、范围、模型、价格与费用上限。本轮设计确认和拆分不代表已授权实施。

### 2026-12-16（UTC−04:00）| #348 前移到 M1，先用项目 CLI 开发联验

按作者要求只同步设计、任务和前置关系。[#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 归入 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72)。本轮未编码、提交推送、关闭任务或调用平台付费模型。前一条进度记录中的统计以当时核查为准。

- **顺序。** 先由当前助手主动调用[本机工具](../backend/services/agent-tools-spec.md)，在隔离样书上核对有实际内容的候选与意见，再接真实模型。[实施路线 §4.5](../implementation-plan.md)列出 #404–#409。#408 直接阻塞 #17 和 #369，#366–#368 保留原有离线验证顺序。#409 等 #407、#381，不拦首次联验。#402 对照使用隔离会话，不接项目工具。
- **设计稿。** [网页 §3.1](../frontend/director-and-author.md)、[接口 §10.7](../backend/api/m1-api-contract.md)、[权限 §2.1](../cross-cutting/security-boundary.md)、[存储 §8.1](../backend/data/data-model.md)待编码前确认。按单书和材料版本授权，外部只交建议，作者选择才改工作稿。产品不启动第三方助手。工具演练要求平台模型零派发、零预留、零用量增量，不推断外部客户端自身费用。
- **任务回读。** 新建 6 项，更新 #17、#72、#348、#355、#369、#381、#402。逐项回读 13 份正文、标题和状态，核对新增 7 条父子关系和 8 条直接前置。59 个相关开放节点合并父子完成条件和直接依赖后无环，#72 下 13 个开放直接子项、53 个开放后代。两张任务表中的 46 个叶子含跨树前置，全部匹配实际父项。仅在内存中去掉 #369 对 #408 的依赖能检出缺边，把 #17 加为 #404 的前置能检出环。
- **基线与交接。** 在 dev `3f15d1d` 上以本机 Chrome 运行既有 `pnpm test:e2e:m1` 通过，临时测试资源已回收。它使用模拟模型，不能证明 CLI 可用。现有运行器不向运行时子进程传递标准输入，#408 要另验终端交互和清理。新增 CLI 尚未实现或实测，真实模型试调、网页实测及预算授权仍独立跟踪。

### 2026-12-16（UTC−04:00）| M1 按独立验收证据继续拆分

按 [Issue 工作流](../../codex-rules/rules/issue-workflow.md)复核 [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72)、跨树网关 #17 与费用保护 #368。原 46 个叶子中 40 个改为父级组合验收，#251、#385、#396、#405、#407、#409 继续独立验收。新增 [#410](https://github.com/lyty1997/Narrative-Maestro/issues/410) 至 [#511](https://github.com/lyty1997/Narrative-Maestro/issues/511)，其中 #511 为原 #17 的单独真实试调。拆解不代表完成、授权编码或允许付费。

- **任务关系。** 回读新增 102 条父子关系、127 条直接依赖。#72 子树有 101 个开放叶子，另有 #17 下 5 个、#368 下 2 个。按直接前置与全部子项完成条件合并检查，160 个相关任务含 52 个父项和 108 个叶子，无环。#38 的其他生产工作不计入。核对[实施计划 §4.5](../implementation-plan.md)两张表的 47 个子项与直接父项一致。
- **反例。** 在回读副本中分别去掉 #511 等待 #408 的前置、把 #416 挂到 #404、让 #410 反等 #17，检查分别检出缺边、错父项与循环。未向 GitHub 写入这些反例。
- **交接。** 20 个叶子无未完成的直接前置，#410 仍需先确认 CLI 具体契约。#415 固定回归与 #416 本轮助手实际操作分开，汇入 #408 后才进入真实接入。#489 离线验证评分，#492 另验独立盲评。#496–#506 按历史缺口补测，#370 同一候选重算 12 组。各叶子执行时须留两轮审查、失败复现、修复证据和交接，父项独立复核。未运行应用、模型或 CI 验收。

### 2026-12-16（UTC−04:00）| #348 搜书、共享对话与 Director 子代理

- **范围。** 作者确认纳入 M1。当前 Codex 可委派 Director 子代理，主助手负责凭据、材料筛选和交回。网页与 CLI 共用作品唯一主会话。书目许可与单书分开，旧问答按作者选择共享。[接口 §10.7](../backend/api/m1-api-contract.md)和[数据 §8.1](../backend/data/data-model.md)为编码前草案。
- **交接。** [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 下新增 #512 书目、#513 原轮问答、#514 共享历史、#515 子代理。#408 下新增 [#516](https://github.com/lyty1997/Narrative-Maestro/issues/516) 验搜书、跨端追问、换助手接续、撤权及费用隔离。#408 仍先于 #17、#369。#409 单独验采纳。
- **回读。** 5 个新子项、9 条新增执行前置，原 108 个叶子增至 113 个。以本轮受影响任务的 GitHub 实际关系更新前次完整图，165 个相关开放节点合并父子完成条件后无环。实施计划两表共 51 个子项均与直接父项对应。未实施或运行上述 CLI，未调用平台付费模型。

### 2026-12-16 | #348 契约确认与 M1 实现基线

作者确认[本机协作契约](../backend/api/m1-api-contract.md#107-本机外部协作348接口已确认)，含授权书目检索、单书配对、材料与历史范围、多轮对话、子代理交接、候选和审阅意见。此前各项“待确认”记录保留为当时状态。与已确认的 M1 创作、版本、审核、迁入导出、费用和验收安排一同交付。文档合并后从干净的 dev 开始 #410，按[实施计划](../implementation-plan.md)逐项验证。契约确认不代表实现通过或授权真实模型消费。

### 2026-12-16 | #348 → #404 → #410 本机直连

- 基线为合并 #517 后的 `87a029c`。本地 dev 快进后工作树、暂存区均为空。Node 24.18.0、pnpm 10.30.2，另用 Node 22.22.0 验前台客户端。各阶段保留交接摘要，运行环境未提供主动压缩。
- 入口为 `pnpm --silent maestro --api http://127.0.0.1:<端口> [--jsonl]`。仅隔离环境显式设置 `LOCAL_CLI_ENABLED=true` 才注册，生产不注册。公开码由进程内 32 字节随机值摘要生成。仅 status 请求一次，未配对返回 401 cli.grant_invalid。旧 Next 转发规则下真实上游计数为 1，改为只代理登录和网页业务后为 0，登录、写入防护和流式响应仍通过。
- 首审检查误用和输出泄露。错误路径标记出现在开始与结束日志，改由 `logPath` 统一处理后原标记消失。异机来源、代理头、网页凭据、缺失套接字元数据和伪造 Host 均不能进入专用处理器。
- 复审核对命令流和资源退出。101 响应不触发常规 HTTP 回调，原进程以 13 退出。显式拒绝升级并销毁连接后只返回一次脱敏错误，退出码为 1。中断在途请求后实际核对进程和套接字关闭，重定向及环境代理零转送。定向 `tests/integration/cli-transport.test.ts` 在 Node 22 通过 7 项。
- 交接给 #411。沿用 `scripts/maestro/` 与 `apps/api/src/routes/cli.ts`，将固定拒绝换成原会话及单书授权核验。网页仍走登录与写入防护，禁止把配对码当作凭据。

- 验证结果为 `pnpm verify` 4,188 项通过，跳过真实模型 smoke 1 项。首次因临时测试环境使用 umask 077 将 0644 夹具建成 0600，恢复默认权限后原例和全量均过。中文独立进程仅请求一次，参数、环境和输出均无原始密钥，退出后进程已消失。

### 2026-12-16 | #348 → #404 → #411 单书配对与撤回裁决

- 以 #410 的本机连接为前提，0024 迁移保存单书范围、原章依据和原登录的摘要，最长期限一小时。通过网页已有登录、CSRF 和幂等入口创建、列出、撤回。本机工具只凭原进程内的随机值查 status。验证入口在 `tests/db-integration/cli-grants.test.ts`，迁移往返在 `scripts/test-migration-runner.sh`。
- 首审用另一个事务锁住作品，等授权跨过到期时间再放行。原查询在等待前采样，错误返回 200。改为先锁授权与作品、再查数据库实时时间和原登录，同一反例返回 401。两个窗口争一个码只成功一次，换账号、重登和撤回均不恢复原授权。
- 复审核对隐私与权限。非法字段名和错误幂等前缀曾原样进入日志。公共解析层仅记录错误类别及预期操作，两个原标记不再出现。system 角色不可直接读授权表，列防护测试改查真实目录，保持最小权限。共享操作清单和迁移形状核对由 13 项更新为 15 项。
- `pnpm test:db` 通过 621 项，跳过 3 项。`pnpm test:migrations` 通过空表回退、重建和非空拒绝，临时资源已回收。`pnpm verify` 通过 4,188 项，跳过真实模型 1 项。向 #412 交接已冻结的材料种类、原版本、目标章、交回范围和授权清单，网页不得代选原文。

### 2026-12-16 | #348 → #404 → #412 作者核对与撤回

- 基线为 #411 的 `762bd4d`。工作台只在本机显式启用时展示外部助手。作者选择问题、目标章、原件和交回权限后再核对。默认不共享原文或交回权限，选章不等于选稿。实现见 `apps/web/src/features/cli/`。
- 首审在服务端返回 201 后丢弃浏览器回执。相同确认再点一次曾换操作号并报 409 配对码已用过。现保留同一确认的操作号和追踪号，重试返回 201 及同一授权。退出原账号会关闭另一个标签的确认窗口，换号后不继承原输入。
- 复审用两条同名同版本大纲，原选择列表只有一种标签。加入顺序、摘录和版本后得到两种。工作稿版本和正式版本独立，原版本变化不冒用新标签。真实浏览器检查了 16 项上限与撤回。首次同租户重名被既有规则拒绝，改用各自登录的两位作者和同名书，另给本人建一本不同作品。
- `pnpm verify` 通过 4,191 项，跳过真实模型 1 项。随后 `bash scripts/runtime-dev-check.sh cli-pair` 在 1440×960、390×844 验证空材料、指定版本只读、取消、换码、登录更换、同时打开两个独立工具、重新打开与撤回。中途某次运行收到 SIGTERM，资源回收后完整重跑。阶段交接使用摘要。#404 需独立串起授权到失效，并复核实际代理和日志。

### 2026-12-16 | #348 → #404 配对与授权组合复核

- 子项 #410（bb77f14）、#411（762bd4d）、#412（8bf85dd）各自通过 dev CI 后，主执行者重新从网页登录、浏览器代理、CLI 进程到数据库逐段核对。对同一授权再测已生效助手与另一待确认助手并存，在其他标签登出并换到另一个同名书作者。授权和未提交输入均未被接管。原工具撤回及退出后均返回 401 cli.grant_invalid，网页转发 CLI 路径返回 404。
- 首轮复核服务部署开关、回环直连、Cookie 与代理混用、登录、过期和凭据边界。独立前台进程仅请求一次，核对配对摘要、参数、环境、拒绝输出、临时文件与退出，无原始密钥或拒绝样本标记泄露。两位临时作者、只给问题、原章与选定清单、换码、丢回执重放和组合失效见 `scripts/e2e/cli-pair.ts`。
- 复审 #411 首次 CI 的模拟生成已返回 200、测试仍等请求正常结束超时。Chrome 实验固定两段事件，仅延迟流结束 250 毫秒，终帧已到而浏览器报告主动取消。远端缺最后事件记录，无法断言它与本机原因完全相同。`scripts/e2e/writer-capture.ts` 采集实际抵达字节，1 次正常及 16 次取消均完整，仍核对序列、终帧、追踪、用量、章节和 Git。保持生成流程不变。
- 本候选独立执行 `pnpm verify`（4,191 通过、跳过真实模型 1）、`pnpm test:db`（621 通过、跳过 3）、`pnpm test:migrations`、`bash scripts/runtime-dev-check.sh cli-pair` 与 `pnpm test:e2e:m1`。Chrome 1440×960 与 390×844 均通过，已检查授权核对及重开截图，专属资源已回收。未调用付费模型或使用作者原稿。
- #405 接手逐项原件读取，#512 接手独立书目授权。#348 保持开放。

### 2026-12-16 | #348 → #405 只交付授权版本

- 基线 `182caf4` 已有网页授权，空白新章请求原件实测 404。现由 `apps/api/src/routes/cli.ts` 和 `packages/core/src/services/cli-{service,basis}.ts` 核实原登录、原章和每项身份，复用现有 Gitea 端口只读指定文件版本。`scripts/maestro.ts` 仅在收到 context 后展示材料，其他命令和诊断不带正文。
- 首审核实了一处失权时间差。故意暂停文件读取并撤权，再返回缺失或服务错误。原实现分别暴露 404、503，两章样本还会继续访问第二份文件。现在每份文件返回时先重验授权，末份再核对全部依据。复测均为 401 且只访问第一份。期间改稿返回 409，撤权和换稿都不必等文件读完。
- 复审发现中文终端直接显示 third_person，改为显示「第三人称」。50 万码点的独立进程样本同时验证中文终端转义控制字符、工具端逐字保留原值和换行。首次将超过 32 KiB 的正文放进错误响应触发大小保护，改为短错误标记核验脱敏，保留超长拒绝测试。原文跨两种材料多一个码点返回 413，没有截断。
- `pnpm test:db` 631 项通过、跳过 3 项。`pnpm verify` 4,192 项通过、跳过真实模型 1 项。`bash scripts/runtime-dev-check.sh cli-pair` 通过 1440×960 和 390×844，使用两个临时作者、同名书和同标题章节。CLI 与网页逐项核对只发问题、本章安排和隔离 Gitea 中的指定正式版。原文一致，跨书未知、未授权和撤销后不能读取。各次专属资源已回收。并发故障由真实数据库与受控文件端口构造。仅用虚构材料及模拟写作，未调用付费模型。
- 交接 #413、#513 时沿用授权身份及最终事务版本检查，成功回执与原文分开。换稿后可重新核对已成功的操作，不能用早前依据发起新提交。

### 2026-12-16 | #348 → #518 共享幂等操作清单

- 经作者授权补录 [#518](https://github.com/lyty1997/Narrative-Maestro/issues/518)。原实现 [`6312cf5`](https://github.com/lyty1997/Narrative-Maestro/commit/6312cf53e859f7d7e9bb3404146650b15e1640a2) 的 [dev CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/49782924298) 已通过，该提交先于 #413 的 `bdb0c1c`。补录时 #413 已关闭，保留原验收时间。

- 共同前置覆盖 #413、#512 与 #513。按已确认的 API §10.7，在 `packages/shared/src/idempotency.ts` 登记外部提交、书目授权与撤回、Director 提问与回答。同步事务契约 §8，保持共享入口为唯一操作清单。现有 13 个业务操作加 7 个本机协作操作。本项没有开放写路由或调用模型。
- 首审独立对照 API、事务契约、根包校验器。旧文档少 7 项，旧代码拒绝已批准的 5 项，定向用例有 9 个失败。修正后七项全部对齐。真实迁移的键格式允许 6 个只读或伪审批名字，业务校验逐个拒绝，另验证删除末字、加后缀、大小写与换行共 28 个变体均被拒绝。授权、依据、种类、换行与尾空格单项变化均改变请求摘要。
- 复审确认浏览器原先只排除服务端自动审核，扩展清单会让它也能生成外部交回和代答的键，两项反例都失败。改为显式排除这两项，保留作者本人提问。服务端授权另行核对。修正测试中反射返回值的 ESLint 告警后，再次跑完整验证。
- `pnpm exec vitest run tests/shared/idempotency-contract.test.ts tests/core/db/schema-enum-consistency.test.ts tests/core/db/idempotency-mapper.test.ts tests/core/request-hash.test.ts tests/web/idempotency.test.ts` 通过 101 项。完整 `pnpm verify` 通过 4,231 项，跳过真实模型 1 项。后续只消费登记好的操作名，针对原授权、原文与当前权限独立验收。

### 2026-12-16 | #348 → #406 → #413 在原授权下交回候选和意见

- 在 dev `6312cf5` 的真实回环请求上，原提交入口返回 404。现由 `apps/api/src/routes/cli.ts`、`packages/core/src/services/cli-service.ts` 和迁移 0025 落库，原始授权、依据、种类、正文与操作号共同防重。三类交回都只追加来源明确的外部结果。授权仍绑定签发时的登录。前台操作见 `README.md`。
- 首审在实际插入前阻塞数据库表直至授权到期，原来返回 500。现用保存点撤销被行策略拒绝的插入，再核实授权，过期返回 401，无贡献或成功回执。另建临时拒绝策略，授权有效时仍为 500。测试覆盖先撤后交、先交后撤及三次并发，库中份数与返回逐次吻合。
- 复审把同一段内含 exit 和转义结束指令的正文改成 CRLF，原先会提前退出。非法 UTF-8 还会在终端丢行，HTTP 则返回 201 并写入替换字符。现仅解析控制行，保留内部换行、行首标记和尾空格。错误编码整段拒绝，HTTP 400，不占操作号。独立进程终端反例 2 项及 `pnpm test:db -- cli-contributions.test.ts` 9 项复测通过。
- `tests/db-integration/cli-contributions.test.ts` 独立执行三类交稿，逐字核实含中文、表情、CRLF 和尾空格的存量，50 万码点通过，多一字拒绝。同参重放 201 同一行，异参和另次授权同号均 409。换稿 409，越权 403，失权 401，本地内容拦截 422 仅有脱敏审计。稿件、版本、费用、审核均未被交稿改变。
- `pnpm verify` 4,237 项通过、跳过 1 项，`pnpm test:db` 641 项通过、跳过 3 项，`pnpm test:migrations` 通过空表回退、重建和有数据拒绝回退，专用资源已回收。只用虚构样书和本机检查。未调用付费模型。#414 接手断线核对回执，#406 另做提交与核对的组合实测。

### 2026-12-16 | #348 → #406 → #414 按原授权查回丢失的回执

- 基线 `bdb0c1c` 上的独立进程拒绝 receipt，接口返回 404。现用 `scripts/maestro.ts` 的 receipt 和 `GET /api/cli/v1/receipts/{operation_id}` 核对原提交。`packages/core/src/repositories/pg/cli-repository.ts` 按作者、作品、原授权、依据和操作号查回，不读正文或写业务数据。换稿不影响历史核对。
- 首审用数据库表锁让查回跨过有效期。原先有记录返回 200，没有则 404，失权后仍可区分。将原件、交稿和回执的最终登录与时限检查统一后，两例均为 401。另次授权同号和未知号均 404，两位作者各自用同号只见本人的回执。撤回和退出原登录均 401。
- 在 `tests/db-integration/cli-contributions.test.ts` 中，首次只关闭已收完的入站消息，终端仍收到 201。改为在真实 API 完成事务后、写响应前切断连接，终端明确提示结果未知。核对两次都与首次幂等快照逐字段相等，实际一次 POST 和两次 GET，仅一份原文。另用回环端点独立数请求，不自动重发。
- 复审用历史记录复现了中文界面未显示最初接收时间且暗示稿件未变。现按接收时间显示，区分本次查询和当时交稿。`tests/integration/cli-transport.test.ts` 连续注入错号、夹带正文、重定向和未找到，终端不泄露原文、不跟随跳转，仍能核对正确回执。修正夹具中的多余可选链。
- `pnpm test:db -- cli-` 真实 PostgreSQL 28 项通过，`pnpm exec vitest run tests/integration/cli-transport.test.ts -t '#414'` 2 项通过，`pnpm verify` 4,239 项通过、跳过 1 项。专属资源已回收，仅使用虚构材料。#406 单独复测失去响应后换稿、撤权和重放的组合，#513 接续跨操作种类核对。

### 2026-12-16 | #348 → #406 交稿与回执的组合验收

- 从 #413 `bdb0c1c` 与 #414 `fafe547` 的合并行为出发，独立新增 `tests/db-integration/cli-roundtrip.test.ts`。全新样书含作者正式版、已保存工作稿及不同结尾，前台进程只持本次配对，登录和数据库凭据不交给工具。真实 PostgreSQL 与回环 API，文件读取用受控端口，核实仓库、章节路径与引用。没有使用作者原稿、付费模型或正式部署。
- 首审把断线与换稿放进同一段协作。讨论和审阅意见先分别交回并查证，含中文、表情、CRLF、尾空格与伪装命令的候选稿在写入后断开。作者先改稿再查，旧依据取材和新操作均拒绝，但原回执及原键同参重放仍对应最初一条结果。改掉尾空格或由另一授权复用操作号均 409，另一授权查询 404。三份交回均逐字相符、来源 external_cli，每份只有一条成功记录。
- 反例分两次只改一个条件。让回执读取也要求最新稿与旧依据一致，断线后的首次核对失败。把换稿校验提前到交稿的幂等判断之前，原键同参重放误报 cli.basis_changed。两次本地变体均被组合测试识别，分别恢复并与独立备份逐字节及 SHA-256 比对，恢复后两组通过。变体未交付。
- 复审从网页授权到 CLI 提交、回执与持久层核实。只读写入 403，要求审阅未选稿、冒用正式报告、作者决定或伪造来源 400，撤回后再读和迟交 401。并发时按实际是否被接受核对最终贡献与成功回执。章节与正式版本整行摘要仅在夹具模拟作者改稿时出现预期变化。主会话、任务事件、自动审核工作集、报告、用量、配额均保持零。
- 两个子项各自通过 dev CI 并关闭后，主执行者在同一候选版本重新核对 CLI 命令、路由、最终授权检查、幂等顺序与持久层唯一约束。`pnpm test:db` 重跑上述组合及全量共 647 项通过、跳过 3 项，`pnpm test:migrations` 通过，`pnpm verify` 4,239 项通过、跳过 1 项。数据库与角色已回收。#407 接手网页回看和版本提示。#409 明确采纳仍须另验。

### 2026-12-16 | #348 → #407 网页按原材料和版本回看外部建议

- 基线 `c0bdf47`。在 `cli-grants.ts`、`cli-service.ts`、`pg/cli-repository.ts` 和 `features/cli/suggestions.tsx` 补齐按章与操作号查看已收建议。临时作者、独立前台工具、同名样书、回环 API、真实 PostgreSQL 和受管 Chrome。网页登录与人工改稿走现有入口，准备章节使用项目模拟模型，未向外部模型发稿。
- 首审从作者权限和分页反查。实现前 `tests/db-integration/cli-results.test.ts` 的两项请求均得到 404。实现后列表只含回执，详情保留问题、原文与版本。撤回后工具 401，本人重登可看，另一本书、另一账号或未知结果均 404。原章删除或换稿有过时提醒，删除项目后不可读。授权按编号翻页曾把同一毫秒内早 333 微秒的一条排到前面。改按数据库微秒、编号倒序，校验列表类型、作品和筛选条件，混用游标 400。历史和授权专项 8 项通过。旧授权页需重新取第一页。
- 复审在 `scripts/e2e/cli-results.ts` 暂停版本复核响应，确认切回网页时旧建议曾仍可见。改为先隐藏并等待新结果，放行后显示过时提醒，改稿后按当前章名定位、保留原版号。两位作者同名书和同一操作号交回不同文本，跨窗口退出、换账号均只见自己的记录。逐字比对三类内容、换行、表情和尾空格，脚本形状的文字保持纯文本，外部审阅没有站内通过标记。首次测试重复登录被 409 拒绝，修正同一作者建第二本书的夹具后重跑。
- `bash scripts/runtime-dev-check.sh cli-results` 与 `bash scripts/runtime-dev-check.sh cli-pair` 均通过 1440×960、390×844，人工检查列表、审阅意见、过时稿截图。`pnpm verify` 4,239 项通过、跳过 1 项，`pnpm test:db` 650 项通过、跳过 3 项，专属资源回收。留给 #415 核对整个外部协作期间的零推理与费用，#409 仍待 #381，本项没有采纳或定稿入口。

### 2026-12-16 | #348 → #512 按作者单独选择的书目检索作品

- 基线 `fec3afe`。迁移 `0026_cli_catalog` 将单书、书目的一次性配对摘要统一约束。网页 `features/cli/catalog-assistant.tsx` 展示勾选项、范围、到期时间和撤回，前台经 `scripts/maestro/`、`routes/cli.ts`、`services/cli-catalog.ts` 取获准编号、书名和时间。临时 PG、真实回环连接、两个独立作者与桌面、手机尺寸的 Chrome。无真实模型。
- 首审先用 `tests/db-integration/cli-catalog.test.ts` 跑出绑定 404、并发 201/404。实现后两作者两类抢同一码只得 201/409。混入异书得 404，不消耗配对码。仅有查书权限时提交曾因缺少提交清单而 500，改为验证许可类型后 403。模拟锁等待中改书名，曾返回新书名却仍按旧时间排序。改为按编号锁定获准且匹配的作品，再按实际更新时间及编号排名。相同用例通过，等待跨过截止点只得 401。
- 复审单独移除查询中的作品范围，保留租户与软删除检查，两个用例检出未选书，逐字节恢复后 4/4 通过。其他账号沿用旧许可列表游标曾得 200 空页，补验锚点归属及创建时间后得 400。终端传输 13 项通过，含控制符和超出三字段的正文拒显。首次手机回归因同一作者尚留撤回记录，调整为从历史页点新增，保留重登核对。
- `bash scripts/runtime-dev-check.sh cli-catalog`、`cli-pair`、`cli-results` 在 1440×960、390×844 均通过，人工检查预览和撤回截图。实测同名作品、标题子串、分页、按编号核对、后加书、取消、换码另授、撤回及旧游标。正文未开放。 `pnpm test:migrations` 通过，`pnpm verify` 4,240 项通过、跳过 1 项，`pnpm test:db` 654 项通过、跳过 3 项，临时资源已回收。交接 #513 限显式开启对话的单书许可，#516 组合验证查书后换码接话。

### 2026-12-16 | #348 → #513 在主会话接续外部问答

- 基线 `8c667e7`。迁移 0027 与 `repositories/pg/cli-director.ts` 封存原问题和交回身份。单书在 `features/cli/grant-editor.tsx` 单独勾选。作者可在 CLI 或网页接口发问，`services/cli-director.ts` 复用 `director-turn.ts` 的主会话租约、写权检查及消息事件。旧站内入口保持原有阶段限制。未调用真实模型。
- `tests/db-integration/cli-director.test.ts` 最初 3 项均在授权时得到 400。接通 API 后终端提问仍报输入不合法。补齐前台命令后两轮交替用 CLI 和网页接口提问，分别在问题和回答提交后断开，原号查回。两轮恰有 4 行主消息和 4 个 v2 事件，逐项比对消息 ID、回指、顺序、任务关联和执行方。另交讨论建议不推进主会话。平台任务、用量和预留零新增，工作稿版本不变。
- 首审用真实 PG 锁让登记操作号跨过授权截止点，提问和交稿曾返回 201。三类动作现在共用 `confirmCliWrite`，登记后按数据库实时时间复核。同一反例均得 401，无操作号、成功快照、消息或事件。原轮保持未答。交回中途主动释放真实 Valkey 租约，提交回滚，原键重试只写一对。测试覆盖输入与输出拦截、越权、跨动作重号、双问双答、跨授权、换稿、撤权。原键重放不再申请租约，改内容或执行方得 409。交稿与对话 22 项通过。
- 复审 `tests/integration/cli-transport.test.ts` 发现仅开启对话仍提示仅供阅读。改为分开说明权限，中文实进程验证连续接话、多行取消、保留换行、篡改回执拒显且不重发，14 项通过。测试清理最初用了 Node 22 不提供的资源栈，改为按创建逆序释放，系统 Node 22.22.0 单独跑 `pnpm test:db -- cli-director.test.ts` 9 项通过。
- `bash scripts/runtime-dev-check.sh cli-pair` 实际运行 1440×960、390×844 Chrome，人工检查预览。大纲阶段 CLI 接着聊，旧网页协议读回同一对消息。灵感阶段真实站内入口用模拟模型先推进，原外部回答得 409，按原号核对旧问题后可按新版本重提。`pnpm test:valkey` 19 项、`pnpm test:migrations` 通过。`pnpm verify` 4,241 项通过、跳过 1 项，`pnpm test:db` 663 项通过、跳过 3 项，临时资源回收。交给 #514 完成原窗口的来源、授权历史和追问。

### 2026-12-16 | #348 → #514 授权问答与原对话追问

- 起点 `dev b273f3d`。按 §10.7 实施。迁移 0028、`repositories/pg/cli-history.ts` 和 `services/cli-history.ts` 限定完整问答及本次授权，按问题顺序分页，游标绑定作品、会话和授权。CLI 用 `director history` 及 `director history earlier`。网页原消息入口仅在 `include_source=true` 读取来源，旧格式单独对读。授权页逐对预览问答，对话页保留站内输入并单独选外部接收方。
- `tests/db-integration/cli-history.test.ts` 最初 3 项在签发或读取时得到 400、404。实现后首审单独去掉选中消息过滤，第二页混入未选内容，只开对话也读到 6 条，3 项中 2 项失败。逐字节还原，再加应用角色直插和读到期反例，5 项通过。拼接和重复直插均报 42501，整对可用同码签发。查询在消息表锁上跨过期限后返回 401，问答与待答原文均未返回。半对、跨账号、旧游标、换稿和撤权均被拒绝。
- 复审 `scripts/e2e/cli-history.ts` 在提交成功后断开回浏览器的确认。第一次在提交中就出现核对按钮，CLI 读早于提交得到空值。分开提交中和未确认提示，等真实断开再查，原键核对两次只留一道问题。站内先继续时保留旧问题，过期回答被拒绝，作者主动重提后按新轮回答。前台进程 `tests/integration/cli-transport.test.ts` 15 项通过，错误回指和夹带字段均拒显。
- `bash scripts/runtime-dev-check.sh cli-history` 在 1440×960、390×844 Chrome 均通过，人工核对授权、待答及回答画面。站内准备使用模拟模型。两个作者同名书，旧对话三选二，实际旁路线索和未选内容均未返回。丢弃浏览器登录后重新登录同一作者，原登录在服务端仍有效。逐条比对消息 ID、回指、来源、顺序和会话版本。撤权后保留网页记录，换助手只共享最后一对。原配对 `cli-pair` 两尺寸通过。迁移回归通过，旧授权不扩权，有数据时阻止降级。
- `pnpm verify` 4,242 项通过、跳过 1 项，`pnpm test:db` 668 项通过、跳过 3 项，临时库回收。下游 #515 另验真实子代理隔离，本项的固定样书回答不作为委派证据。

### 2026-12-16 | #348 → #408 → #415 隔离样书与前台工具固定回归

- 起点 `dev 9daf982`。原 `pnpm test:cli:m1` 无入口，退出 254。新增 `scripts/e2e/cli-m1.ts`、`cli-manuscript.ts`、`cli-approval.ts`，复用受管运行器、Chrome、前台命令和两位临时作者。仅在归属复核通过的临时库预置既有正式版本，工作稿走正常保存。PG 章与正式版本逐行比摘要，Gitea 查原文和提交，整库查模型用量、配额、审核和决定。只同步待办以一段待办文字保存及重开验证，另验外部提问在前台断开后保持待答。未涉及 #347。
- 首审发现第二本样书把第一本的正式版本也计入，390 宽度误报。改为按书核对版本和其他书的交回数，费用与审核仍查整库。前台只继承测试标志，API 限制可读路径，拒绝密钥及派生进程。两路 API 用独立管道核对模型和进程计数。Node 22 与 24 的 `tests/integration/cli-runtime-audit.test.ts` 实测模拟密钥在就绪前拒绝，捕获两次调用和一次被拒进程启动也会退出 1。仅去掉模型计数，2 项中失败 1 项，逐字节还原后全过。
- 复审执行 `pnpm test:cli:m1`。Chrome 两个尺寸 1440×960 和 390×844 均逐字核对讨论、候选和意见各一份，同键重放和回执一致。工作稿、Git 版本不变，主消息、平台调用、用量、预留和正式报告均为 0。前台被强制结束后只留网页待答，同名他书、换号和撤权均拒绝。另在真实终端加载章节中按 Ctrl+C，退出 1。中断及正常退出均独立回查，临时库、两角色、运行目录与存活进程组为零，专属组织返回 404。
- `pnpm verify` 4,244 项通过、跳过 1 项。`bash scripts/runtime-dev-check.sh cli-results` 及 `m1` 两尺寸通过。原 M1 的模拟调用在另一座临时库核对。本项为固定样书回归，#416 接手真实终端答题，#515 另验隔离委派。

### 2026-12-16 | #348 → #408 → #416 当前助手在同书两次实际交稿

- 起点 `dev ad00cd2`。原 `pnpm test:cli:m1 --interactive` 在创建临时库后因不接受参数退出 1。新增 `scripts/lib/cli-input-mode.mjs`，只在实际终端明确要求交互时逐级传入标准输入，保留原运行器回收。无终端、重定向和无效选项均在分配前拒绝。复用前台 `commands`、`lines`、受限 maestro 进程和网页授权。正常命令由当前助手在终端输入，演练不给答案。
- 首审使用真实终端，首轮潮泥钥匙、次轮明日邮戳。旧稿与换词稿四次均在发送前拒绝。错号和两次只查同一份回执无法完成。另在多行粘贴未确认时按 Ctrl+C，网页关闭后工具仍等待输入，约 47 秒才强制回收进程组。改为收到停止信号主动关闭输入，同一手势 1.35 秒返回 1，未强杀。正常交回、提前结束输入、修复前后中断均回查本机临时库及角色 0、组织 404、目录和进程组无残留。
- 复审发现照搬旧答只替换物件并附零宽字符会被放行。增加失败测试，比较时忽略可忽略字符、标点和空白，交回原文不做转换。`tests/scripts/cli-interactive.test.ts` 由 1 项失败改为 5 项通过，覆盖未读、混入旧稿、不符原件不回显、取消及独立回执。
- 最终版先执行 `pnpm test:cli:m1`，再由当前 Codex 在真实终端两次 `context`、四次 `submit` 及四次 `receipt`，两次独立授权及网页退出重登。唯一变动为同一工作稿中的物件，题目相同。内侧烧穿的船票引向寻找藏在船上的孩子，意见补无钱孩子的票从何而来。带潮泥的钥匙引向续期的寄物柜，意见补刚续期的时间证据。四次原样或改名含零宽字符的旧答均被判退。两轮候选、意见的 SHA-256 前 14 位依次为 `b02bda2f36cd17`、`e9ea8b16b79c41`、`0ca9f7cbfc659c`、`588e26e378a741`，逐字回读及来源一致。各轮提交前后工作稿及 Git 原件未变，平台调用、用量、预留和报告均为 0。文字与线索的因果关系由主助手另核，机械检查只识别明确反例。
- 首次全量回归有 5 个运行时用例因隔离副本缺少输入模块而失败。在 `tests/helpers/dev_manager_probe.py` 加入该依赖后 5 项复跑通过。`pnpm verify` 4,249 项通过、跳过 1 项。`pnpm test:db` 668 项通过、跳过 3 项。`pnpm test:runtime` 通过。交给 #516 复用同一前台、读题、查回及清理检查。#515 独立核验子代理。

### 2026-12-16 | #348 → #515 独立 Director 接手原对话

- 起点 `dev b4d308e`。在 `pnpm test:cli:m1 --interactive` 加场景 2。主助手在真实前台发问取材、核对授权、原始依据、获准历史和待答问题，独立复核答复，再按原轮写回和查回执。见 `scripts/e2e/cli-{console,dialogue,director,handoff,transcript}.ts` 与 `cli-manuscript.ts`。临时客户端仅由当前助手在仓库外逐次开启，平台不启动或登录第三方服务。
- 首审发现空白上下文仍可能注册编辑和委派工具。未通过能力核对时没有传稿。用本机 Codex 0.177.3 同一订阅、独立空目录、临时只读线程、无环境、无记忆及历史、关闭插件、搜索、命令和再委派。按本机内置模型信息限制可用工具，仅保留文本，拒绝任何客户端反向请求。匿名对照中开放命令时可见执行工具，限制后开发工具数 0。每次实测均核对登录类型、普通额度、零起始消息、无指令来源和 MCP 能力。曾有一次账户路由未就绪，未交接，待答保留。另实测停止委派后主助手可接手。无 API Key 计费或购买。验证仅覆盖本机这组限制。
- 复审对照中禁用逐条历史比对，未选问答测试失败，恢复源码摘要一致。又构造本地预期和返回结果同时误带同一组旧消息，原实现放行。按配对时的版本和勾选编号另核既有历史后，相同用例通过。换书、换稿、越权问答、控制字符、旧会话、替换回答、仅声明执行方等反例见 `tests/scripts/cli-handoff.test.ts`，连同前台测试共 10 项通过。摘要供复核，不能独自证明是谁作答。
- 两轮真实运行分别使用内侧烧穿的船票、盖有明日邮戳的信。最终版先在一份授权下留下不共享的问答，重新授权后其余助手看不到，同名他书也不可读。第二、三轮使用两个相继启动和退出的独立会话，查回首问口令和工作稿物件编号，并正确交代出处。按会话指纹、交接与答复 SHA-256 前 14 位记录，分别为 `c490fc70977574 / cdc77adcabeac1 / 5b4dd19900d14d`、`f9a06733bfb980 / d90d38ad146a75 / ac261f61dfd511`。网页重登与数据库核对同一会话 8 条消息的原文、顺序和来源。
- 第四问交接 `31f48281d7598d / 06ea336151ae4c` 后在网页收回授权。客户端丢弃未交付答复 `bff78d17754f92`，状态、取材、历史及不含原文的试探写入都返回 `cli.grant_invalid`，只留 1 条待答。工作稿和 Git 内容未变，平台模型调用、用量、预留、审核和 API 派生进程均为 0。三次演练均回查库、角色、临时目录、进程组无残留，组织返回 404。
- `pnpm verify` 4,254 项通过、跳过 1 项。`pnpm test:cli:m1` 桌面和手机尺寸通过。`pnpm test:cli:m1 --interactive` 场景 2 实答通过。交给 #516 复用按轮查回、重新配对和逐字比对，另验从搜书到网页追问与交稿。

### 2026-12-16 | #348 → #515 在 Node 22 保留全量静态检查

- `31239f9` 的 [CI 49823950045](https://github.com/lyty1997/Narrative-Maestro/actions/runs/49823950045) 中数据库、迁移、M1 浏览器及另两项作业通过。质量作业在 ESLint 耗尽堆后退出 134，未执行单测。CI Node 22.23.5 回收后仍占 4,008 MB。在本机 Node 22.22.0 用 `node --max-old-space-size=4096 node_modules/eslint/bin/eslint.js .` 复现 4,009 MB 及相同退出码。Node 24 本地通过不足以排除此问题。
- 首轮对照仅把单进程堆上限调至 5,632 MiB，整仓扫描通过，进程峰值 4.75 GiB。再按原 4,096 MiB 上限分开测试与其他文件，较大一组峰值 3.50 GiB。最终将应用和包放在一起，根目录其余文件单独检查，峰值分别 2.84 和 2.57 GiB。只改根 `package.json` 的 `lint` 执行方式，保留原规则、内存配置和失败即停。
- 复审核对 `--print-config`，带前导斜杠的排除方式未命中，改用相对目录模式。用 `--format json` 比对两组 433 和 335 条路径，逐条等于本机整仓 768 条，无遗漏和重复，包含本地生成的 `apps/web/next-env.d.ts`。以应用和测试文件名分别向标准输入传入未处理的 Promise，两处均命中 `@typescript-eslint/no-floating-promises` 并返回 1。终端、委派和作品代码与 `31239f9` 完全一致。
- 调整后本机 Node 22 `pnpm verify` 4,254 项通过、跳过 1 项，最大常驻内存约 2.88 GiB。`pnpm test:cli:m1` 两种尺寸通过，另回查临时库、角色、进程与目录无残留，组织返回 404。`bash scripts/runtime-dev-check.sh cli-history` 在 `31239f9` 上另验模拟站内抢答、旁路与旧游标，两种尺寸均通过。

### 2026-12-16 | #348 → #408 → #516 同名搜书、跨端接话与两版原稿交回

- 起点 `baff78e`。原终端无场景 3，选取后退出 1。增加 `scripts/e2e/cli-journey.ts`、`cli-selection.ts`，复用授权、重登、交接及原稿核验。用两个隔离作者各自的同名书，网页只授书目，当前 Codex 亲自在终端用 `project search/show` 核对编号。其他作者的书、书目权取材或读历史、收回后再检索均被拒绝。
- 首审。实测铜哨换黄铜铃，首问口令延续。旧候选和意见、只换词加零宽字符均被拒绝。另在 `tests/scripts/cli-interactive.test.ts` 复现新旧物件混写时，插入零宽字符或改变标点能绕过上一轮线索检查。原来回答和交稿都在规整前查旧词，两项失败。改在 `cli-clues.ts` 比较规整副本，仍要求新物件逐字出现，原文不变。连同交接测试 12 项通过。首次对话去掉交稿权限。
- 复审。单独去掉两次交接逐字比较，改动前问或答案的用例失败，恢复文件摘要一致。Chrome 中两个相同问题、不同回答，旧脚本按问题取末项勾错。在 `cli-approval.ts` 改为逐对核对提问和作答，定位不唯一就停。相同样本回测只勾目标。真实书的私有旧回答故意与后续网页追问逐字相同，重新配对选择两组和一组时，预览、授权编号与 `director history` 的内容均准确，未分享那条旧记录。
- 终验。Node 22、Chrome、临时 PostgreSQL 和 Gitea。运行 `pnpm test:cli:m1 --interactive` 场景 3。用 `context` 取稿、`director chat` 首问、网页追问、`director reply` 交回。退出后换助手、重新配对并追问。按 #515 的方式逐次核对 Codex 订阅、空白只读会话、无开发工具和记忆，仅传获准样书，无 API Key 计费或购买。三次独立会话指纹、交接与回答 SHA-256 前 14 位分别为 `eacc0cb221f8ac / b9c50da1764617 / 9d41aa6eeae8c3`、`bbf48936d5c0be / 104e4a834f7d71 / c7abe40b2fc02f`、`f61baf9362e09c / 4bdccb0cd494bc / d8bfffd5e59f9e`。第二次接住上次动作并指出上下游矛盾，第三次只换工作稿物件和版本，问答与追问不变，从留下改为离开。钥匙对决定的作用偏弱，我在意见中指出并另写了打开假口信铁匣的结局。
- 本人分别读稿、用 `submit` 提交两版候选与意见、按各自操作号用 `receipt` 查回。河灯及钥匙两版正文与意见摘要为 `c8ff0d8b86f590 / aea89d39e8296e`、`eb004dc9977f30 / 7b692e3434067d`。旧稿、只换词、不可见字符或异形标点混入旧物件共六次被拒绝，未发送。撤权后原端读写与查收据均拒绝。网页重登逐字比对原文、顺序、来源和旧稿提示。临时库只一条主会话，10 条消息、4 份结果。未采纳，工作稿与 Git 未因交回而变。两路 API 的平台计划、调用和派生进程、库中用量、预留及正式报告均为 0。
- `pnpm verify` 4,256 项通过、跳过真实模型 1 项。`pnpm test:cli:m1` 1440 与 390 两种宽度通过。两次实答与最终固定场景回查库、角色、目录和进程组均无残留，组织返回 404。交给 #408 独立复跑固定与实答场景、迟到拒收及全量回归。采纳和撤销留给 #409。

### 2026-12-16 | #348 → #408 当前 Codex 调用 CLI 与网页组合验收

- 子项 #415、#416、#516 均已验收。从 `dev 73efb0b` 独立联验。归档前四文件补丁 SHA-256 前 14 位 `685cb21365e515`，全部场景使用相同代码。README 补齐接续、换助手及三种终端实测，实施计划 §4.5 更新终端输入条件。无新增产品接口、数据结构或外部调度。
- 首审。原回归未同时覆盖仍在运行的前台、网页待答与跨窗口换号。补 `scripts/e2e/cli-m1.ts` 的 `switchAuthor`，在 `cli-author.ts` 复用真实退出和隔离登录。把服务端退出临时替成浏览器清 Cookie 后刷新，网页虽已清空，本项仍失败于“旧前台仍有权限”。核对文件摘要复原后再跑。另一页退出时待答及未发追问从原页消失，切同名异书后授权列表为空，访问原书返回 404。旧前台查状态、取材、看历史、查收据、回答与交稿均报 `cli.grant_invalid`。原作者重登，旧授权仍失效，库中仅多一条待答。
- 先 `pnpm test:cli:m1`，1440×960 与 390×844 Chrome 均通过。保存带待办文字的工作稿、强制杀掉前台后在网页留待答，均未自行启动助手。讨论、候选、意见各交一份，重放仍各一份，复查正文、来源、操作号及重登结果。只验现有保存和待答，未引入 #347。固定回归与以下三场实答分库执行。
- `pnpm test:cli:m1 --interactive` 场景 1。我在真实终端用 `context` 读稿，铜哨引出救人并追问为何怕开船。只换成明日邮戳的信，再授权。改写为断笔应验后重写来信，指出收信人和动机缺口。两次分别用 `submit` 交候选及意见、`receipt` 核对四份回执，网页逐字读回。两版候选和意见 SHA-256 前 14 位 `81ca517186eedb / a57e496c1b6a5e`、`ff57d150f2d9f5 / 33b0ef88048fd6`。
- 场景 3。同名书先用 `project search/show` 核编号。书目许可无法取材、看历史或查看他人的书。单书配对后 CLI 首问、网页追问，按 `director history` 取回，经复核用 `director reply` 交回。先后选两组和一组旧问答重新配对，未选问答没有交出。第一次把船票焦孔对准烙痕，换助手能接着写票角被扯。随后只换稿件物件和版本，相同首问与网页追问改由逆流河灯引出舱底的人。我交回的两版改为验票接船和循灯救人，分别指出撕线与换气疑点。摘要 `c81e6454c7d596 / a1649c910d31a6`、`77deb6a517cd76 / 7cd47d8bab45c7`。原回答、只换词、混入异形标点或不可见字符的旧稿均被判退。网页重登与库中一条主会话、10 条消息、4 份交回一致，旧结果提示原稿变化。
- 场景 2。停止委派后问题保留，由我接手，标为主助手。后两次独立接话只从获准问答找回首问暗号，取本轮工作稿的黄铜铃和编号。最后一次交接后从网页收回授权，独立客户端丢弃结果，仅用无作品内容的对照答复验证拒写。重登仍为 8 条主消息和 1 条待答。平台两路 API 模型计划、调用、派生进程均为 0，临时库用量、预留、报告和审核决定均为 0。交回本身未改变工作稿、正式版本或 Git 原件。
- 沿用 #515 的独立核验。每次在外部重新创建空白只读的临时 Codex 会话，核对订阅、工具与记忆隔离，仅传必要的获准虚构材料，未用 API Key 计费或另购。执行方由主助手声明，另核会话指纹、交接与回答摘要，各取前 14 位。场景 3 为 `98b7df52930f6f / e8ecc6e917d2b5 / 516acdeb874d0e`、`6cbb7589903a7c / 366552dbc025f1 / aae971e1a272eb`、`5fe5be54bef2e9 / 9f388c92489381 / 41dc6ed0481125`。场景 2 为 `5e017b450027d1 / 0d63fa291e28c7 / cbca83eb0a0452`、`29874a0d734769 / 30f37f3f285d82 / 7480094961046a`。末次未交回，丢弃摘要为 `8b794cf2ebf53d / ff013ad948132c / ae2822179c628f`。
- 复审。独立串读 `test-db-runner.ts`、`cli-terminal.ts`、`maestro.ts`、服务与 PostgreSQL 的 `cli-director.ts`、`cli-history.ts` 和网页 `director-destination.tsx`。只有明选且两端为终端才透传输入。实查两个运行中的前台，环境仅有 `NODE_ENV=test`，无文件写、工作线程和派生进程授权，目标为本机回环。原登录、材料与主会话版本分别复核，获准问答按回复关系筛选。另跑 `bash scripts/runtime-dev-check.sh` 的 `cli-catalog`、`cli-pair`、`cli-history`、`cli-results`，两种宽度均通过，抽查截图。响应丢失后原号核对只留一个问题，站内模拟先推进时旧答报 409，网页保留旧题供主动重提。
- Node 22.22.0、Chrome 145。另在候选输入中按 Ctrl+C，按预期退出 1，未判通过。共回查 15 轮，包括失败对照和中断，临时数据库、专属角色、目录、进程组均无残留，Gitea 组织均返回 404。`pnpm verify` 4,256 项通过，跳过真实模型 1 项。`pnpm test:integration` 318 项、`pnpm build`、`pnpm test:valkey` 19 项、`pnpm test:migrations` 通过。`pnpm test:db` 668 项通过，两个子进程入口及共享库连接上限专项按条件跳过。`pnpm test:runtime` 和 `pnpm test:e2e:m1` 通过，后者使用另库模拟模型。
- 交接给 #348。#408 只证明隔离样书路径。#17、#369 的真实调用另需明确材料与预算。网页采纳、来源区间和撤销由 #409 等 #381 后独立验收。

### 2026-12-17 | #371 → #424 原章身份与历史文件定位

- 基线 `dev a6baa55`，归档前补丁 SHA-256 前 14 位 `90d5cbe94a78b1`。原 `GET P/catalog` 返回 404，直接将内部章号 1 改成 10 也成功。0029 保留含软删的全量唯一索引并拒绝改号（23514），持久化 `file_path` 后，章节读写、历史、Writer、Reviewer 和 CLI 都从原章取路径。目录只按作者、作品、卷和位置读取，§7 响应保持原形。
- 一审查历史和归属。原有单列外键允许把甲书原章写入乙书版本。真实插入先成功，增加租户、作品和原章的复合外键后报 23503，错误记录为零。用 `tests/db-integration/chapter-catalog.test.ts` 验登录、跨作者、双卷第 1 章、历史稿和新稿，软删后重复内部号 409，两个窗口同号分别 201、409。全量另检出两张临时草稿测试表未复制生成列和建章触发器，改为复制生成表达式并显式设置目录位置，原断言与目录共 12 项通过。
- 二审查组合顺序。只调整卷顺序时，新顺序配上了旧版本 5/4。增加卷次序与删除触发器后同例返回 6/5，单改编号仍只从 4/4 到 5/4。对照原链接逐字回读，原章内容版本仍为 1。旧第 7 章和 10001 章迁移往返分别定位 `ch007.md` 和 `ch10001.md`，有目录变更时拒绝降级。复核全链路未发现其他待处理缺陷。
- 验证使用 Node 22、隔离 PostgreSQL 和本机 Gitea。`pnpm test:db chapter-catalog chapter-publish-e2e schema-guards` 50 项通过。跨卷场景使用固定目录记录和按路径、提交号提供的测试原文，真实发布套件验证实际文件服务。`pnpm test:migrations`、`pnpm verify`（4256 通过，1 条件跳过）、`pnpm test:db`（672 通过，3 条件跳过）和差异检查通过。未调用真实模型。
- 交接 #427 按原章 ID 关联独立计划，显示号不能作外键。实际目录写入归 #372，旧接口遇内部号冲突仍返回 `chapter.number_conflict`。交接节点使用语义摘要，未手动压缩上下文。

### 2026-12-17 | #72 → #519 确认关联、主动留稿与采纳的共享操作

- 基线 `dev d7bc643`。直接验证旧 `chapter.create` 键在共享与浏览器入口均可用，三项作者操作在两处均被拒。先加反例，5 文件 119 项中 6 失败。按 API §10.3 与事务 §8 在 `packages/shared/src/idempotency.ts` 登记确认关联、主动留稿和采纳，旧 20 个操作保序。#72 父子与 #427、#432、#452 的原生前置及正文均已回读。
- 一审逐项核对表内 POST、服务端按路由确定操作、持久记录映射和浏览器 UUIDv7 键。验证不同原件、目标、版本、文件、候选及范围会改变请求摘要。拒绝读取、普通暂存、外部代采纳和拼写变体，绕过浏览器静态类型也不能发键。保持 §1.5 原有入站 UUID 兼容。
- 二审只在浏览器排除 `chapter.draft.adopt`，`tests/web/idempotency.test.ts` 立即 1 失败。恢复前后备份与原文件 SHA-256 前 14 位均为 `10aaed2b468d45`。重跑上述文件、共享清单、PG 枚举文法、幂等映射和请求摘要，共 5 文件 122 项通过。未发现其他待解决问题。
- Node 22 `pnpm verify`（4277 通过，1 条件跳过）、文档和差异检查通过。本项仅改操作清单，无迁移或模型调用。#427、#432、#452 分别验证可见性、业务并发和原子重放，#409 仍按同一作者采纳命令。各节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #371 → #427 作者确认独立安排与原章的关联

- 基线 `dev c2e8814`。真 PostgreSQL 和 Hono 会话的两卷同号原先为 201/409，历史入口 404，列表投影拒绝第二份。0030 改为卷内防重并保存作者、原章和当时的安排，`services/material-service.ts` 与网页按稳定身份确认查回。两卷各建一份均为 201，同卷重复仍 409。改卷、改稿后旧细纲、回车换行、空格与意图逐项一致。旧断言不补造关系。
- 一审实测旧建章可拿走已关联计划，返回 201。旧送审冻结在原章取空，却能给同号新章使用。改为从两端核对已有归属，建章返回 404，原章按指定计划冻结，另一章无据。专项数据库 220 项，核心及网页 94 项通过。
- 二审修正建章页默认取第一项和冲突查回串卷的风险。双方向异键争用各为 201/409，只留一份，重放不增写。复查锁顺序、跨书、伪用户、撤销可见性和版本冲突，`tests/db-integration/chapter-plan-link.test.ts` 7 项通过。浏览器首轮第二卷夹具误用只读连接触发 25006，改用隔离测试写入并保留只读观察。Node 22 + Chromium 145 的 `pnpm test:e2e:m1`（1440、390）通过，选择零写，确认一次，刷新读到原件，另一卷仍未关联。
- 首轮综合检查中断（143）后全量复跑，Node 22 `pnpm verify` 4279 通过，1 条件跳过。隔离 `pnpm test:db` 680 通过，3 条件跳过，`pnpm test:migrations` 往返及有损回退保护通过。仅用模拟模型。交 #371 复核真实文件与改卷组合，#372 接实际目录写入，#432 扩展留稿时按操作类型取回关联原件。各节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #357 → #371 原章、安排和真实 Git 文件组合验收

- 基线 `dev 2ba8364`。父项新增 `tests/db-integration/chapter-publish-e2e.test.ts` 的 #371 组合场景。独立核对 a6baa55 的 `chapter-service-support.ts` 固定 v01、至少三位补零和含软删的全局章号约束。目录仅派生显示号，详情、历史、发布、回退、Writer、Reviewer 和 CLI 均取原章的文件定位。
- 一审在本机 Gitea 的同一提交同时放入 `ch001.md` 和 `ch018.md` 两份不同正文。只把历史读改为按显示第 1 章取文件，`pnpm test:db chapter-publish-e2e -t '#371'` 从通过变为读到另一章。恢复 SHA-256 前 14 位 `e867447d64c871`，相同用例通过。
- 二审只去掉明确关联的优先匹配，原章调卷后再次发布被 `review.intent_requires_review` 错挡。按 `1cf4901a9ceceb` 还原后，同一原章从全书第 2 章改为后卷第 1 章，实际发布两版。两卷各显示第 1 章，回读两份准确正文、计划原件及绑定记录。两窗同时建章仅一份成功，另一份章号冲突。软删后旧号仍拒绝复用，19 号新章不继承 18 的文件或证据，两份未关联的同号安排仍无关系。未发现待修复组合缺陷。
- Node 22 `pnpm test:db`（681 通过，3 条件跳过）、`pnpm verify`（4279 通过，1 条件跳过）及 `pnpm test:migrations` 通过。旧第 7、10001 章用原路径，缺证的同号计划升级后仍为零关联。调卷使用固定目录变更，审核依据采用夹具。#372 实作目录命令，#507 接正式版本与决定，未调用付费模型。按节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #374 → #507 正式版本、决定证据与旧数据升级

- 基线 `dev 70e5b52`。旧库两例因无版本指针和决定表失败。`0031_chapter_decisions.sql` 保留同租户、作品、原章、文件、版本的准确指针，追加明确决定与失效事实。旧审后决定仅认作者、报告、版本和三条同事务因果事件，缺证留原件待核。用 `tests/db-integration/fixtures/0031-*.sql` 测九章。直接拼旧 SQL 被 0020 正确拒绝，改走 `bash scripts/test-migration-0019.sh` 的原预检和真实 0001–0030 账本。
- 一审在 PostgreSQL 用同租户错误用户读到 1 条旧证据，决定表为 0。视图在行级保护下也核对作者后，两处均为 0，本人各 1。`chapter-review-decision-service.test.ts` 实跑两窗批准，仅一窗成功并留一条决定。
- 二审先登记 B 后切换原先取不到指针。补按完整归属查唯一登记后，B 正确定位，另一章同 SHA 不认。拒绝异作者、挪用另一章、伪报告、跨版失效、失效再失效和重复失效。专项 86 项通过。全量 #205 又检出两例登记成功却返回空版本 ID，真 Gitea 同例复现。发布与回退共同返回登记后的主行并核对版本，Writer 同样校验。模拟与真 Gitea 的 #205、连续发布及回退、Writer 审后链 4 项重跑通过。
- 旧库升级、回退、再升级逐次确认 11 个版本、9 份报告和 23 条事件均保留。已批 A、换成未批 B、回退新版本 C 各保留原 A 的决定，仅第一章仍命中当前版本。无登记、缺失事件、格式异常、同号异章和伪作者未补造批准。加入自主决定后有损降级被拒。
- 最终候选 Node 22 `pnpm verify`（4279 通过，1 条件跳过）、`pnpm test:db`（686 通过，3 条件跳过）、`pnpm test:migrations`、上述带预检的旧库升级与差异检查通过。无付费调用。交 #508 做工作台只读判据，新增定稿命令归 #358。各节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #374 → #508 统一读取当前作者批准

- 基线 `dev 7644cab`。原工作台三例 404。新增 `GET C/workbench`，经 `chapter-service.ts` 和 `pg/chapter-version-repository.ts` 在同一只读快照回读原章、正式版本与有效决定。`tests/db-integration/chapter-workbench.test.ts` 通过登录会话存 B、固定 B 报告均保留自主批准的 A。旧式换版 B 和查看历史 A 均显示 B 待核，旧审后决定成功才认 B。同文恢复 C 不继承。旧作确认、失效、异作者、跨章同提交、只有引用或状态均分别核实。缺证保留工作稿与原文。
- 一审在 PostgreSQL 阻塞报告读取，并发换版和隐藏旧报告。仅取掉可重复读时 A 丢失报告。还原 `fef87c7b35d129` 后第一请求返回完整 A，下一请求才是 B。另用真 Gitea 在 `chapter-publish-e2e.test.ts` 回读送审排队和准确版本，未将排队当作批准。
- 二审原响应校验会接受无审核却显示失败。统一提示映射和校验后原反例及缺失、重复提示均拒绝。晚到的异版报告不覆盖本版，撤销只作用于指定决定。比较事件、决定、用量、回执、报告及章节行，无额外写入。三个专项文件 46 项通过。
- Node 22 `pnpm verify`（4279 通过，1 条件跳过）、`pnpm test:db`（691 通过，3 条件跳过）和差异检查通过。按节点留交接摘要，未手动压缩上下文。B 工作稿送审用固定证据隔离，新写入命令另验。未调用付费模型。交 #374 组合复核。

### 2026-12-17 | #72 → #374 当前批准跨模块复核

- 基线 `dev d0bfd7d`。主执行者独立核对 0031 迁移、作者与原章的复合约束、正式版本登记顺序、决定事件、工作台查询和返回校验。在 `tests/helpers/current-approval-history.ts` 增加两组真实 PostgreSQL 与 Gitea 的组合路径。先发布未批准的 A、B，前向回退得到与 A 同文而提交不同的 C。按 #374 用固定方式回放旧库的当前引用、自主与旧作确认、报告和失效。真实运行保存、审后批准、回执重放和文件读取。
- 一审以 `pnpm test:db chapter-publish-e2e -t '#374'` 验证两组。只有状态和文件时不认定稿。A 已批后新存 B 和 B 的固定报告均不切换。切到 B、查看历史 A 均保持 B 缺口。仅移去版本与文件的准确匹配，两组都把 A 的决定带到 B，响应校验拒绝。按 SHA-256 前 14 位 `567d1a716a433a` 还原，两组重跑通过。
- 二审按实测先认审后 B，再切 C，重放 B 的原请求只返回回执，C 仍无批准。本人以外无法取回工作台。再切回准确 B 并追加失效，原报告及草稿依据保留。忽略失效记录导致两组错误保留 B 的批准，按相同哈希还原后均通过。原库只有 A、B 的各一次决定及一次失效。未发现待修复的组合缺陷。
- 同一候选 Node 22 `pnpm verify`（4279 通过，1 条件跳过）、`pnpm test:db`（693 通过，3 条件跳过）、`pnpm test:migrations`、`bash scripts/test-migration-0019.sh` 及差异检查通过。旧库九章原文件、报告及事件保留，只有仍指向准确已批版本的一章命中。交下游按相同判据选取前情，授权、顺序、剧情归属和新写命令分别验收。无付费模型调用。按节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #375 → #432 准确原稿与长期留稿

- 基线 `dev be201e2`。原三种 POST 均 404。0032 将 `material_snapshots` 与 `material_points` 分开，按作者、作品、材料、编辑版本及当时章节版本复用准确原件。保留原始依据、来源范围与独立用途。通过 `apps/api/src/routes/materials.ts` 和 `tests/db-integration/material-history.test.ts` 实测正文、大纲、安排留稿 201，清空前、已存空串和改写后逐字回读，保留换行、尾空格、意图和元数据。没有活动稿才引用准确正式版，文件缺失 404，未假造原文。
- 一审在原件和用途之间制造约束失败，又在留稿回读时抛错。均无半份记录，原数据不变。异键同原件留下两个决定，同文异来源分别保留，同版本篡改来源拒绝。数据库起初接受没有出处 ID 的 AI 区间，补活动稿和历史共用的码点、出处及偏移约束后原例拒绝。修正数组测试绑定、迁移正则拼接和 #329 测试误把旧 4 字区间用于新 3 字预期，模拟与真 Gitea 等 22 项复测通过。
- 二审核对游标、异作者、失效重放、先查草稿再查章节和文件、丢弃重放。两卷同号各留一稿，只有一份确认。暂时恢复按第一条历史取关联时，`scripts/e2e/plan-choice.ts` 刷新看不到已关联章。按 `d3c2d08ea4e5a3` 还原，按操作取关联，`pnpm test:e2e:m1` 在 Chromium 145 的 1440、390 均通过，另一卷无误认。两张 linked 截图显示相同的第 2 版原文，手机宽度未截断。全量又检出 #204 两例沿用丢弃前来源的断言。定向复现后补验活动稿及其来源一起清空，丢弃前保留原来源，重放只一份。两例均通过。
- Node 22 `pnpm verify`（4279 通过，1 条件跳过）、`pnpm test:db`（703 通过，3 条件跳过）、`pnpm test:migrations`、`bash scripts/test-migration-0019.sh` 与差异检查通过。旧稿和原关联在升级、降级再升级后保真，有新留稿时拒绝有损降级。仅模拟模型。已接入主动留稿、清空、换依据替换和丢弃前保全。采纳、恢复命令各自接入同一事务，#435 接编辑日与阶段稿，#438 接引用保护。按节点留交接摘要，未手动压缩上下文。

### 2026-12-17 | #375 → #435 每日首尾与变化阶段稿

- 基线 `dev 8323354`。三类材料七例均无阶段点。0033 将编辑日期和时点与原件分开，`packages/core/src/repositories/pg/material-stage.ts` 用作者时区在原写事务内留开写和收尾。按开写起的每 15 分钟保留边界当时已同步的新内容，下一次实际改写时固定上一份，关页或失联仍有最后已存稿。新建大纲、安排只有一稿时首尾共用该稿。
- 一审按 `tests/db-integration/material-stage.test.ts` 从北京时间 23:25 开写，到 23:39:59.999、23:40、23:54:34、23:59:59.999 和次日 00:00，核对三类材料重连后均可逐字回读起点、两份阶段、前夜收尾与今晨首尾。隔夜同一原件两次留存。洛杉矶的夏季午夜也准确。旧断言曾把整个清单当关联、把已有收尾当新建回滚，改验具体操作和全新版本。三类“留灯→熄灯→留灯”都曾重复，按固定原文、依据和来源比较后去重。同文不同来源仍两份。验证同毫秒翻页、标题和约束、断连回滚、未改和原样保存不续期。
- 二审 `tests/db-integration/material-stage-race.test.ts` 固定普通改写已锁住材料再发同版清空，初版两例 200/500，PG 40P01。条件写入先取得材料锁，再以旧行追加保全和更换收尾，失败一起回滚。原例两路均 200/409，只有胜方写入。中间一次保全位置错放到创建已由类型检查发现并修正。原大纲测试缺成员关系触发 23503，补足真实 owner 数据，未放宽归属校验。定向 `pnpm test:db material-stage material-history chapter-plan-link schema-guards chapter-detail-http rule-service outline-service` 132 项通过。
- Node 22 `pnpm verify` 4279 通过、1 条件跳过，`pnpm test:db` 722 通过、3 条件跳过，`pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 通过。旧确认和手留稿保真，有阶段稿时拒绝有损回退。无付费模型。#438 接续过期与引用保护，本机未同步文字仍由本机备份保管。

### 2026-12-17 | #375 → #438 三十天清理的引用保护

- 基线 `dev 4364ab3`。正文、大纲、安排 6 例过期仍返回 200 或继续列稿。0034 增加原件引用与行锁保护，`packages/core/src/repositories/pg/material-retention.ts` 按准确时点过滤，读操作零写入。实际改稿后分批清理该材料，也可在受管租户事务单独清理。真实 PostgreSQL 以 23:59:59.999 与次日零点两份记录为锚点，恰满 720 小时仍可取，+1ms 昨晚 404、今早 200，+2ms 才回收该原件。手留、清空前和活动稿仍可回读。
- 一审用 `tests/db-integration/material-retention.test.ts` 验证审核、批准、迁入、争议与待同步依据依次解除，原文和来源到最后一份引用释放才回收。普通角色可加锁但不能更改原件，异作者读写拒绝。新增引用在途时另一事务跳过原件，提交后保护，回滚后重入可清。固定重复登记与解除的锁等待，先删引用会触发 PG 40P01，改为一律先锁原件再动引用，原例两个事务均完成。
- 二审复现已有阶段点全部过期、活动版本随后因原样保存推进，原件未能回收。每日首笔编辑和独立清理复查无引用原件后旧版清除、当前正文仍在且不续期。134 点分 128 和 6 两批，首批未破坏后续引用，次批回收，重入零删除。清理中断无部分提交，空稿与来源保持。定向 `pnpm test:db material-retention material-stage material-history schema-guards chapter-plan-link` 76 过。
- Node 22 `pnpm verify` 4279 通过、1 条件跳过，`pnpm test:db` 738 通过、3 条件跳过，`pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 通过。旧确认、原件、手留和阶段稿保真，有引用时拒绝有损降级。引用用途用隔离夹具接真实仓储，未启动后续审核、迁入或定时任务。未送达服务端的文字仍由本机备份保管。无付费模型。交 #375 组合核实跨日共稿、重连、只读与并发。

### 2026-12-17 | #351 → #375 三类材料历史组合验收

- 从 `dev 4937fc9` 独立串接 #432、#435、#438。按 #351 与 #375，原稿、留存点、作者清单要分别验收。新增 `tests/db-integration/material-journey.test.ts`，原版三类材料隔夜均列两份同稿，正文原样同步导致编辑版本推进后仍重复。现由 `packages/core/src/repositories/pg/material-stage.ts` 在分页前核对相邻阶段原件、原始依据和来源，只列较新一份，两个留稿时点仍独立可查、到期。关联、手留与操作保全各自独立。
- 一审实跑手留、确认、跨 15 分钟、午夜、清空、空闲两日、每页一条贯穿清单。清理进行时另一连接写入新稿，重开另一个 API 和数据库连接验证新稿、晨起旧稿及来源。30 天加 1 毫秒时前夜已过期，晨起仍可读。第 62 天核对活动稿、手留、清空前、确认和审核引用，解除最后用途才移除原件。缺证的大纲及安排区间仍标未知，操作者与区间分开。去除来源比较会漏掉异源旧稿，章节依据改变的对照仍过。按 925008cd940ebe 复原后两例都过。
- 二审同日折返到开写稿再现 3 例重复，按时间、编辑版本和 ID 只比较相邻阶段点修复。再加真实中间稿后两端同文对应的历史均保留。原收尾链接到期前仍可读，重开不续期。测试 `pnpm test:db material-retention material-stage material-history schema-guards chapter-plan-link material-journey` 85 项通过，包括中断、并发和来源异同。
- 同一候选在 Node 22 跑 `pnpm verify` 4279 通过、1 条件跳过，`pnpm test:db` 747 通过、3 条件跳过。`pnpm test:e2e:m1` Chromium 145 两个视口 1440 与 390 均通过。截图和网页核对第 2 版原安排，普通留稿未遮挡原关联。跨日时钟与到期由真实 HTTP 处理器及 PG 验证。未接入的审核引用为固定夹具，模型全模拟。未验后续恢复命令。组合通过，交 #376，#351 保持开放。

### 2026-12-17 | #376 → #436 无模型空白手写与续写

- 基线 `dev defa432`。在 `tests/db-integration/handwritten-draft.test.ts` 从登录会话创建无安排、无正文样书，关闭模型和 Git 写端口。基线 16 例中 7 例返回 422，含 BACKLOG 起稿、在审、退回、搁置及已核实的暂停。现在 `chapter-draft.ts` 在章锁内复核 `draft-write-guard.ts`，从未有正式版的新章可手写。生成开始的条件更新同时要求没有任何工作稿。保留旧发布与回退的独立权限。使用旧审核待核标记作固定样本，单改成在审却没有事件或标记时仍按原约定拒绝工作台读取。
- 一审在队列审核刷新时挂起元数据请求，复现整个编辑区不能输入。现由 `editor-session.ts` 与 `editor-pane.tsx` 仅向原持锁页保留输入，旧回调不能发出保存。返回后最新输入逐字同步。暂时移除已准备输出的检查，唯一已准备例被误放行。按 dc29c4a2db61 复原后 16 例全过，含流中、任务失配、缺证、旧章历史与空串。
- 二审核对新打开工作稿不发送保存、无文件不取正式正文、主动存空、重进、丢弃、重开、另窗迟到及三种审核决定后的显式采用。通过独立 API 实例回读码点、CRLF 和尾空格。旧稿缺证和依据变化均依次核实草稿、章节、Git、原始依据，刷新不会采用。检查版本、用量、任务和报告零新增。网页定向 554、数据库定向 213 通过。全量测试出现三处旧入口预期，按新状态修正，仍以正在整章直写验证禁止丢弃，保留审核失败可手写及不泄露内部信息的检查，三文件回归 139 项通过。
- Node 22 `pnpm verify` 4281 通过、1 条件跳过，`pnpm test:db` 759 通过、3 条件跳过。`pnpm test:e2e:chapters` Chromium 145 在 1440 和 390 各过首次、重审、留稿 3 条旧流程。浏览器模型为模拟实现。手写入口本项由网页组件及真实 HTTP 处理器、PG 分层验收，关模型重登整链交 #376，旧生成双连接互斥交 #439。

### 2026-12-17 | #376 → #439 旧整章生成与保存互斥

- 基线 `dev d182552`。用 `tests/db-integration/writer-generation-service.test.ts` 里两套登录请求和同一隔离 PostgreSQL，观察行锁排队，按实际请求到达顺序先后放行。无稿能生成。原有条件更新已经挡住覆盖，但首读已存稿的 3 例仍分别拿租约和读文件各一次，网页三个状态仍有生成按钮。在 `writer-generation-service.ts` 准备前拒绝，准备后按目录、原章、安排顺序锁定重读，保留条件更新。`writer/action.ts` 隐藏入口并重验过时点击，已存空稿与非空稿均生效。
- 一审只保留最初检查，临时移除锁内判断和更新条件。先保存空稿或正文时，生成均错误返回 200，反向顺序仍通过。按两文件 SHA 复原，先保存均得到 409 chapter.invalid_transition，生成事件、调用、文件、版本及审核任务都为零。生成先进入 streaming，迟到保存得到 422 chapter.edit_not_allowed。经重放仍只有一次模拟模型调用、一次文件写、一个版本和一项送审。网页 `editor-slot.test.ts` 另证被拒后本机原文及依据未清除。首次即有稿的租约和文件读取均降为零。
- 二审实跑模拟超时、暂停、作者接手写稿和重试。最初把旧键短流重放也当成新生成，实际 HTTP 200。按 §7.5 逐事件复核旧键只回原任务 completed、原超时错误和 done.failed，计数不增，正文未动。新键按最新章版本发出得 409。复用 `writer-sse.ts` 解析短流与真实生成结果。定向数据库 75、网页 257 项通过。
- Node 22 下 `pnpm test:db` 766 通过、3 条件跳过。首轮 `pnpm verify` 在单测阶段退出 143，未得结论，原样独立重跑 4285 通过、1 条件跳过。`pnpm test:e2e:chapters` Chromium 145 在 1440 与 390 各通过首次、重审和留稿三条流程。并发试验用可计数网关和文件替身，章节浏览器连接本地 PostgreSQL、Valkey 和 Gitea，模型均为模拟。关模型重登和旧审核交回的组合由 #376 复核。

### 2026-12-17 | #350 → #376 无模型手写与旧审核、生成组合验收

- 基线 `dev 72dad35`。主执行者独立检查新建章、并发保存、工作台和报告结算之间的交界。新增 `tests/db-integration/reviewer-service.test.ts` 组合用例，真实 PostgreSQL 挂起审核 A，第二个章节服务读取已保存的 B。审核交回和刷新只读，异窗写入分别命中草稿、章节、Git、原始依据冲突。作者批准 A 时 B 的内容、时间戳、会话和最初依据完全相同。明确确认一次才基于新版本继续编辑，重放仍只有 1 版本、1 报告、1 次模拟用量，正式正文保持 A。
- 一审对照 1440 与 390 截图。未填本章安排误作异常，初稿和退出面板都显示不可用的正式版保存。先补断言出现 8 处失败。修正 `editor-pane.tsx`、`leave-editor.tsx`、创建章与意图侧栏。按同一份状态判断是否提供保存版本，空安排给出手写提示，读取失败仍告警。创建、退出、保存和意图 150 项通过。README 与试用手册已按实测说明手写。扩大回归后发现两项仍断言退回和搁置时有灰色按钮，改验入口隐藏，批准状态的冲突仍验不可点，过时点击仍无写入。网页 798 项通过。
- 二审固定相同数据，只把章锁后的判断换回 `defa432`。BACKLOG、REVIEWING 两个 PATCH 均复现 422，挂起审核中新写 B 也被拒。按 SHA 复原后三例通过。复验来源缺失、晚到窗口、已存空稿或正文后生成 409，以及生成先成功时 PATCH 422 且保留本机稿。跨路径确认旧报告不能批准工作稿，没有发生未经确认的采用或发布。
- Node 22、Chromium 145。`pnpm verify` 4285 通过、1 条件跳过，`pnpm test:db` 767 通过、3 条件跳过。新增 `pnpm test:e2e:handwrite`（`scripts/e2e/handwrite.ts`）。在 1440 源码保留换行和尾双空格，在 390 富文本输入含 🔑、𠮷。网页登录新建、空白、保存、退出重登确认、清空自动保存和二次确认丢弃，依次读回草稿版本 1、2、2、3、4。浏览器本机副本、服务端工作台和 PG 一致。清空前原文、丢弃前空稿均经历史详情回读。Gitea 无章节文件，安排、版本、报告、任务和用量均为 0。API 进程退出经独立管道核实模型计划、调用和派生进程为 0。
- 同一候选另跑 `pnpm test:e2e:chapters` 双宽六条流程、`pnpm test:e2e:m1` 双宽主流程和 `pnpm test:cli:m1` 双宽隔离回归均通过。章节和 M1 使用模拟模型，CLI 禁用模型。交 #380 在保留工作稿的前提下派发独立候选。首稿直接定稿与独立送审仍属后续工作。

### 2026-12-20 | #380 → #443 明确委托的唯一派发

- 基线 `dev 036eaec`。依 [API §10.1](../backend/api/m1-api-contract.md) 扩展主会话，`director-service.ts`、`writing-basis.ts` 和 `0035_director_writings` 绑定原章、作者、阶段、草稿、文件与实际取材版本。原协议不带工作区，历史显式请求才显示引用。回复、唯一写作请求和回执一并提交。只写模拟规划用量，不写工作稿、正式版本或审核。
- `tests/db-integration/director-dispatch.test.ts` 走真实登录、HTTP、PG 和可计数替身。旧协议先拒收合法章节委托。新增后 Drizzle 默认列触发 42501，两条正常请求 500。改为仅写入十二个获准列后，双窗同键只进一次网关，同一回复只得 1 个 writing_id 和 1 个 writer_task_id。跨作者、异参、回执失败、越界和未核实的原始依据不派发。选段仅提供所选码点和当前问题。
- 一审增加三个反例。原实现缺前轮问答，夹带工具结构的解释返回 200，模拟回包丢失后同键进入网关 2 次。整书改为只引用锚点以前的完整问答，讨论、引述与旧消息不参与授权。校验作者解释和临时计划，已有未明规划不再派发。重测三例全过，网关 1 次。
- 二审只移除最终依据复查，改稿与新增大纲两例误回 200，换阶段仍被拒。按 SHA 复原后均为 409 director.turn_superseded，保留原问题和用量。另复现删章后扩展历史仍带操作引用，同次查询复核后隐藏。数据库拒绝悬空、错配和提前写入结果。四文件 43 项通过。
- Node 22，全量 `pnpm verify` 4286 通过、1 条件跳过，`pnpm test:db` 784 通过、3 条件跳过。`pnpm test:migrations`、`bash scripts/test-migration-0019.sh` 升降与有损回退保护通过。复工核实基线及改动未变。交 #446 按已登记任务认领，#449 验收读取。仅本地模拟，未调用付费模型。

### 2026-12-20 | #380 → #446 写作执行权与未知尝试

- 基线 `dev 88d4250`。按 API §10.1 与事务 §7.5，`writing-execution.ts`、`writing-lease.ts`、`writing-coordinator.ts` 和 0036 按原任务执行。主会话提交后唤醒，维护端只能枚举待办身份。Valkey 令牌、PG 实时代次与有效期共同核验。每个模拟外呼先留一份预留，按作者月份结算用量和两级月累计，收尾事件与合格正文原子交回。不写稿、不提交文件、不送审。
- 基线 `tests/llm/gateway.test.ts` 与工具矩阵 5 红，规划及候选在首字前断线均进入模拟渠道 2 次，缺登记也能交回。修复后两类各 1 次，无受管尝试不能调用，网关等四文件 58 过。旧库首个测试引用已删除的章，扫描正确排除。换用可见章后单独核对旧委托保留、升级无外呼与有尝试拒绝回退。
- `tests/db-integration/writing-process.test.ts` 按原任务启动独立 Node 进程，实连 PG 与 Valkey，IPC 屏障加 SIGSTOP，跨过 30 秒租期。正常续租只发 1 次。外呼登记前停住，接手用原身份第 2 代发 1 次。已外发和已计量后暂停，接手外发均 0，分别待核和失败。旧执行者复活未改正文、流水或累计。首字前断线与超预留两例重启也均为 0 次新增。已修正测试中按 Date 解读原始时间字符串的问题。
- 一审 `writing-execution.test.ts` 另增 4 例先红。曾接受与已收到的正文、终态或结算证据冲突的未受理回执，且扫描了已删会话。现在独立记录已响应事实，不保存片段。冲突回执均拒绝，已删会话不再扫描。确证未受理只允许原任务再尝试一次。二审去掉 PG 代次条件，旧进程续租、冒写均从 false 变 true。按字节和 SHA 复原，四文件 61 过，终态也不可改写。
- Node 22，`pnpm verify` 4293 过、1 条件跳过，`pnpm test:db` 800 过、3 条件跳过，`pnpm test:valkey` 20 过，`pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 均通过。 仅零价模拟预留与计数替身，无付费调用，真实渠道计价与额度保护归 #368 等。交 #449 在每次读取时核实可见性、原尝试与依据。

### 2026-12-20 | #380 → #449 候选可读与可用范围

- 基线 `dev dae6476`。按 API §10.1 在 `routes/director.ts`、`writing-query.ts` 与共享 `WritingResourceSchema` 增加独立只读查回。作者、主会话、项目与未删章节、原执行代次、已响应尝试、唯一结算、完整交回事件、内容和当前依据同一只读快照核对。不可见统一 404，认证错误及成功均禁止缓存。查询不取文件、不调模型、不重派也不改写任务。
- `tests/db-integration/writing-read.test.ts` 初跑 7 红，未接 GET，401 缺 no-store。建章时目录触发器推进顺序版本到 2，已校准测试。实际退出重登，原稿不变读 ready/apply。用“门🔑后”改写 [1,2)，改短到一个字与交回互换顺序，重登两组均为 superseded/compare，保留原依据与完整候选。额外改动已取用的安排、阶段或正式版则 none。只选一段不受未取用安排影响。跨作品、跨账号和删章 404。
- 一审新增 3 个反例原来分别 404、404、500。原请求大写章 UUID 与 PG 小写表示误判，现按同一身份核对正式版取材和已交回任务。送审后读旧候选误入审核版本冲突锁，PG 25006，现仅查回过期结论。二审单独移除完整交回校验，已记账却缺任务完成事件的异常记录误显示 ready/apply。cmp 与 SHA 9d3827a43520 核对复原，14 个 PG 用例、共享契约和路由等 19 项通过。独立进程 `writing-process.test.ts` 跨租期恢复，已外发或已计量后失权、残缺、内容拦截和越界均无可读正文。
- Node 22，`pnpm verify` 4294 通过、1 条件跳过，`pnpm test:db` 814 通过、3 条件跳过，`pnpm test:valkey` 20 通过。仅零价模拟。#380 独立复核组合，#452 在写入时再核实当前用途与选区。

### 2026-12-20 | #350 → #380 一次委托到重登查回

- 基线 `dev f3236eb`。主执行者独立检查主回复、异步执行、交回、重登与费用。新增 `tests/db-integration/writing-journey.ts`，从 `writer-generate-e2e.test.ts` 走实际应用组合根、两份登录会话、PostgreSQL、Gitea 和 Valkey。用“门🔑后，守门人决定留下。”发起续写，穿插一次讨论，另存“决定离开”。先交回和先改稿在重登后均按原依据逐字读回候选，仅可比较。原稿不变时可应用。任务仍挂在第一条主回复，旧登录失效，删章后查回与重放 404，历史无法读到写作引用。
- 同键抢占和异键同消息争用均为 409。成功重放的主回复完全一致，每条委托仅一个 Writer 任务和一次尝试。规划失联重放仍 503，规划期间改稿重放仍 409，均无 Writer。首字前断线没有响应与结算，截断为 `llm.output_truncated` 且不可读。分别核对物理调用、尝试、结算身份和账号、作品两级总额，工作稿第 2 或 3 版与手写原文逐字一致，正式版本和报告均 0。
- 一审补测已收到完整回答、入库前丧失执行权。只让样书自己的 Valkey 租约过期，等待数据库租期和后台扫描。响应已见，结算 0，终态待核，重登重放无正文且没有再调用。二审只把共用的改稿判断改为仍可应用，先交回与先改稿两例都误报 ready。还原后 cmp 及 SHA-256 前 12 位 `4a581bd4c3bb` 一致，`pnpm test:db writer-generate-e2e.test.ts -t '#380'` 8 例通过，另 2 例在全量运行。
- Node 22，`pnpm verify` 4294 通过、1 条件跳过，`pnpm test:db` 822 通过、3 条件跳过，`pnpm test:valkey` 20 通过。模拟网关零价，无付费调用。两会话在 HTTP 层验收，交 #381 经实际网页复核采纳、手改与撤销。

### 2026-12-20 | #381 → #452 采纳作者选中的文字，保留原稿和建议

- 基线 `dev 0daf6e1`。按作者确认同步九份设计及 #455、#381、#409、#452、#484、#398、#359、#480、#350、#348、#355、#358、#72 共十三个 Issue，正文和标题回读一致。选区仅决定当次编辑，普通保存仍传成稿。导出要求冻结预览时已知的建议采纳记录，不能推断成稿的字句归属或比例。本项未实现后续导出功能。
- `draft-adoption.ts`、`chapter-draft.ts` 和迁移 0037 复用写作依据、章节锁及幂等键。实测旧入口四例 404，接入后把“门🔑后”中间一码点换成 🦊，两侧不变，原版本 2 和结果 3 各按本章查回。已有正式版只在末尾续写，未比较整章不写。两个窗口异键为 201 和 409。同键重放与重登不重复写、调用或收费。删卷、删章、删书和跨作者隐藏，旧登录失效。最终写入后抛错返回 500，工作稿、采纳、原件和阶段稿一起回滚，原键重试一次成功。
- 一审按新要求用两次连续采纳反查，旧实现仍有字句归属和六个操作细节列。去掉区间存储与重算后，用应用角色同时检查必有列和禁有列。手改、清空后保持两条采纳，逐字读回两个原件。区分无稿、已存空稿、仅有正式版。修正发布夹具误传空词表，复用原测试词表，真实 Gitea 和 PostgreSQL 的 #371 已复测。
- 二审只去掉委托与应用选区相同校验，两句“雨停了。”中选第二句却交第一句的请求从预期 409 变成 201。还原后 cmp 和 SHA-256 前 12 位 `31760316c008` 一致。另查旧版本、未同步、合并 50 万码点与多 1 码点、正式文件暂缺时的重放、行权限与不可覆盖。`pnpm test:db draft-adoption.test.ts` 17 项通过，协议、同步与请求摘要定向 91 项通过。
- Node 22，`pnpm verify` 4296 通过、1 条件跳过，`pnpm test:db` 839 通过、3 条件跳过。`pnpm test:migrations`、`bash scripts/test-migration-0019.sh` 通过，含空库往返、非空拒绝回退和 0019 升到 0037。模拟模型，未调用付费服务。交 #440 做编辑撤销，再由 #455 复核网页重登、原稿对比和安全撤销。#409 单独验证外部建议。

### 2026-12-20 | #378 → #440 编辑撤销与重做

- 基线 `dev befb85f`。编辑器 D4 与 #378 当前编辑期。沿用 TipTap 现有撤销，新建和修改大纲、本章安排及源码用 `workspace/use-edit-history.tsx` 与 `edit-history.ts`，按现有富文本默认深度保留最近 100 步。只在内存记录，源码用反向文本编辑保留原字节。旧版 5 例失败，四处找不到按钮，原生系统菜单没有被接管。修复后按钮与 Ctrl/Cmd+Z 撤销、Ctrl/Cmd+Shift+Z 或 Ctrl+Y 重做均按次恢复，重做分支随新输入失效。
- 一审新增 3 个失败反例。原生不可取消的历史输入会把另一稿内容带进普通编辑，现由父容器截获。操作瞬间权限变更、控制器未接收的操作会消耗一步，现核对实际快照。仅切换视图会丢失源码历史，现保留到富文本真正改稿。修复后 8 个场景通过。补清理相邻测试的表单，区分同登录重载和重登后核验本机副本。未让作者额外授权。
- 二审将快照身份比较暂改为仅比字段，同文重载仍能点旧撤销。还原后 cmp 及 SHA-256 前 12 位 `cdeb6a2077ed` 一致。`tests/web` 定向 30 文件 765 项通过，含 500000 码点长稿、CRLF、尾空格、重复句及组合字符。Node 22 `pnpm verify` 4307 通过、1 条件跳过。
- `scripts/e2e/edit-history.ts` 接入 `pnpm test:e2e:handwrite`，Chrome 145 在 1440 与 390 各实跑登录、三类多段编辑、清空、逐步撤销重做及重开回读。以 Chrome 组合事件输入 y、yu、雨，整字一步。源码第 2 版为带尾空格及换行的正文，重做保存第 3 版空串，重开仍有空稿。另窗先写新结尾，旧窗撤销后保存 409，保住本地旧结尾，重开读到新结尾，显式加载后旧操作不可用。切章换书不串稿，截图无横向越界。手写路径模型调用 0。`pnpm test:e2e:m1` 最初在提交成功后对旧表单截图，节点已卸载。改为等待刷新后的新编辑期并逐字复核两表单、检查撤销重做均已复位，再取截图。两宽度模拟主流程均过，未付费。跨会话一般恢复由 #441 独立验收，交 #455 查回采纳记录和原稿。

### 2026-12-20 | #381 → #455 采纳记录、原稿查回与撤销

- 基线 `dev 0107d5a`。按作者确认用同一段 Director 对话获取建议，在编辑页对比、局部采用、查回原件和撤销。`editor/draft-proposals.tsx`、`proposal-model.ts`、`draft-sync.ts` 按编辑状态和版本核对。`GET C/workbench?include_adoptions=true` 同一快照只给最近一次关联与版本，不含正文和位置。普通保存沿用旧请求。旧入口三项反例失败，接入后采纳及工作台 23 项通过，含读取期间另一事务提交采纳。
- 一审把原件换成同章另一正式版本，原校验竟接受。现核对登记版本、文件、原始依据及采纳版本。移除卷后旧窗口仍读到详情、草稿、工作台、最近记录、留稿清单和原件，迟到的撤销也成功，章节列表还有一条。统一 PostgreSQL 活动卷判断后这七个请求均为 404，列表为零。`tests/db-integration/draft-adoption.test.ts` 等五个文件 207 项通过。编辑与对比定向 24 文件 846 项通过。
- 二审暂时允许在采纳确认前更新本机草稿，`tests/web/proposal-apply.test.ts` 四项中在途、拒绝和结果未知三项失败，恢复后 cmp 与 SHA-256 前缀 `e879a51cfd35` 一致。另复现空白起稿后定稿再回看，错误显示从正式版开始。现按原件判断，组件反例转绿，17 文件 444 项通过。手改后即使文字改回也不得沿用旧预览，下一次写入前复核授权。手机核图去掉空稿撤销弹窗中的技术字段和重复副本。
- Node 22 `pnpm verify` 4319 通过、1 条件跳过，`pnpm test:db` 840 通过、3 条件跳过。`pnpm test:e2e:m1` 的 `scripts/e2e/draft-proposals.ts` 在 Chrome 145 的 1440 和 390 分别登录实测。对带钥匙、尾空格和末尾换行的稿子仅接写指定两字，重登核对建议与原稿，撤销逐字恢复第 4 版。再次采纳后手改使旧撤销消失，清空重开第 7 版仍为空。再从已存空稿和无稿起草、整稿对比与撤销，分别回到有空稿和无稿，第 12 版重开无工作稿。每个宽度恰好四次明确采纳，讨论、查看、拒绝和撤销均未追加记录。正式版、报告与决定不变。`pnpm test:e2e:handwrite` 两宽度通过。仅虚构样书和模拟模型，未付费。交 #381 独立验收双窗口、按码点替换和组合回归，#409 单独覆盖外部候选。

### 2026-12-20 | #350 → #381 只采纳选定范围并保留建议和原稿

- 子项 #452、#455 和前置 #380 均已验收。在 `dev af44ee5` 独立串读委托切片、原章和额外依据、写入锁、留稿、前端二次确认、回读与撤销。归档前同一补丁 SHA-256 前 14 位 `9364ab8fa141d8`。在 `scripts/e2e/adoption-journey.ts` 另建隔离样书，从网页创作、编辑、主会话追问到重登入手，按原件 ID 回读，不以子项结果代验。
- 首审发现只勾选指定位置便能按默认光标预览。组件和真浏览器均打开一个不应出现的确认窗。现在要明确点按、选中或移动光标。主动选择开头仍可用，重新开启不会沿用旧选择。截图发现冲突时显示 Git 字样，改成尚无正式版或正式版标识，核对保存依据仍含完整标识。首跑双窗脚本匹配到外层文章里的两条回复，限定在本章对话按本次提问定位，保留严格唯一检查。
- 二审用 Chrome 145 空页对照只读和可编辑文本框，Home 后右方向键分别停在 0 和前进至 1。整页选择会越出文本框，改由 `proposal-selection.ts` 在当前框处理左右、行首尾和扩选。原文只读，完整字符移动，当次请求换算为原文码点。仅移除确认前原稿位置复核，预览后移到开头仍采纳的反例失败，恢复后 8 项全过，cmp 与 SHA-256 前 12 位 `947726d8b16c` 相同。Web 与共享定向 14 文件 433 项通过，覆盖反向、组合字符、CRLF 和 50 万码点。
- `pnpm test:e2e:m1` 在 1440 与 390 各通过。键盘只选“门🔑后”中间的字符，退格不改原文，预览后改建议选区零写入。再次对比后只取“钟”得到“门钟后”，退出重登查回原建议和原文，撤销第 4 版逐字恢复。两次独立登录都选“雨停了。雨停了。”的第二句，先发的“石巷”请求在浏览器暂缓，另窗“钟声”先入库 201，迟到为 409。两键不同，均针对第 5 版，最终只有“雨停了。钟声”。同章两次成功共两份独立的采纳前原稿，版本分别是 2 和 5。未同步时不能委托，手改回相同文字后旧建议只可对照。删空重开第 8 版仍为空，最近采纳未变，不能旧撤销。另书复跑只讨论、拒绝、续写、无稿和空稿撤销，报告和正式版均不变。
- Node 22、隔离 PostgreSQL、Gitea 和 Valkey。`pnpm test:db draft-adoption.test.ts writing-read.test.ts chapter-workbench.test.ts` 37 项通过，含按码点取“雪🦊影”的 🦊、两请求并发、回滚和超长拒绝。`pnpm verify` 4321 通过、1 条件跳过，`pnpm test:db` 840 通过、3 条件跳过。只用模拟模型，未付费。覆盖浏览器视口，不代表实体手机或其他浏览器。交 #409 复用采纳、原件和撤销。#383、#445、#484 分别按独立依赖继续，导出只说明曾采纳哪份建议。

### 2026-12-20 | #348 → #409 作者对比并采纳外部候选，重登撤销

- 基线 `dev 07f0534`。#407、#381 已验收。归档前补丁 SHA-256 前 14 位 `636ae2ac53ed93`。原版对五组外部候选一律返回 400。现由 `draft-adoption.ts` 复用作者保存事务和 `cli-contribution.ts` 交付查回。0038 要求每次只指向一份本章候选，原稿、工作稿和采纳一起提交。选区仅供本次应用，手改和撤销不重算来源。外部工具不能采纳或替作者做决定。
- 一审复现通过预检后失去成员资格。原件写入会触发 23503 并返回 500，旧稿会收到带工作稿的 409，写入途中另一连接还能抢先锁住成员行。改为在比较版本前只锁定当前事务的作者资格直到提交。三例复测，已失效时返回 404，正常写入前另一连接不能抢锁，业务连接仍无成员表修改权限。隔离 PostgreSQL 上 `pnpm test:db cli-adoption.test.ts draft-adoption.test.ts cli-results.test.ts chapter-workbench.test.ts` 39 项通过。覆盖越权、跨章、未登录、仅意见、旧稿、同键重放与双窗异键，另用有报告的旧定稿核实只将 🔑 换成 🦊，原报告和作者批准仍指向旧版。
- 二审仅移除外部材料过期拦截。改后恢复同文借用新版本号、只改已选另章两例都从应有的 409 变成 201。还原后 cmp 一致，文件 SHA-256 前 12 位 `e679128bb29d`。核对浏览器截图后增加四个失败反例，解决同秒候选难分辨和冲突页默认露出长编号的问题。点开才取正文，用开头区分，版本编号按需展开。换选、关闭或切换账号时迟到内容不得串入。网页定向 8 文件 114 项通过。修正手册的旧入口说法，重验文档链接、NUL 检查和 20 项试用脚本检查。`bash scripts/runtime-dev-check.sh cli-results` 和 `cli-history` 另验同名书、换号、筛选与共享问答，两种视口通过。
- `pnpm test:cli:m1` 实跑 `scripts/e2e/cli-adoption.ts`，Chrome 1440、390 两种视口各用独立样书。最初发现样书间没有退出登录，另一次误把默认正式版对照当作工作稿对照，修正演练步骤后复跑。外部交两种结局、讨论和意见各一。收回授权后工具不能再读。作者重登，先预览再换选，确认前零采纳。两处独立登录以第 2 版为基础，先到的“缝进船帆”返回 201，迟到的“沉入江底”返回 409，只留一条采纳。冲突页能比较前后工作稿。第 3 版为选中稿，重新登录能查看当时建议和原稿，第 4 版撤销后换行和尾空格都恢复。第 5 版手动删空仍为空，不能用旧撤销覆盖。既有正式文件、批准和报告不变。此组平台调用、用量、预留和派生助手均为零。
- Node 22，`pnpm verify` 4326 项通过、1 条件跳过，`pnpm test:db` 853 项通过、3 条件跳过。空库、重复升级、回退和索引检查 `pnpm test:migrations` 通过，`bash scripts/test-migration-0019.sh` 通过旧库升级至 0038 与非空回退保护。`pnpm test:e2e:m1` 在两个宽度复验站内候选、重登撤销、建书及生成审核路径。站内用模拟模型，无付费调用。未测实体手机和其他浏览器。交 #348 复核组合路径，父项保持开放。

### 2026-12-20 | #381、#409 交付后的八项审查修复

基线为 `dev ae9b117`。按作者确认补充 API §7.4、§7.5 和 §10.3，未增加错误码和库表。作者无需标注文字来源。下表中的定向测试有交集。每行按失败反例、两轮复核和交接结果记录。

| 入口 | 原实现的失败反例 | 一审 | 二审与交接 |
| --- | --- | --- | --- |
| 原章与安排 | 第 4 章能把属于第 18 章的安排从第 7 版改为第 8 版。生成按钮也给错了章。Web 2 例、数据库 4 例失败。 | `chapter-plan.ts` 统一确认关联与无关联位置匹配。意图保存持有目录锁，在版本之前复核归属。关联、规则及 HTTP 28 项，侧栏、生成、发布、回退等 553 项通过。 | 手填缓存、迟到读取和旧按钮不能恢复写权。重读新关联时又发现空闲表单仍停在旧安排。现在能切换，未保存输入留在原表单且不能写往新安排。与对话合测 276 项通过。 |
| 章节委托 | 丢回执后第二次发送换了消息和操作身份。待答问题消失，来自不同响应的相同选段误判为冲突。原有入口 4 例失败。 | `use-project-turn.ts` 共用本书会话，输入按原章隔离。普通发送不能绕过另开一轮的明确选择。回信指错章、旧按钮、权限切换与历史合并等 496 项通过。 | 取令牌时断线或停止等待都意外发出一次，关闭重开也误报待核。现区分首次出站前与已出站，前者保留输入，后者按原身份先查历史。时钟推进 30 秒后核对，迟到响应不能覆盖。再补双视图历史投影与切换外部候选，9 文件 422 项通过。 |
| 撤销采纳 | 无工作稿时，另一端切换正式稿后会被误报已恢复。断线重试还会丢失正式版依据。Web 6 例、数据库 2 例失败。 | `chapter-draft.ts` 在同一章锁核对草稿、章节、文件与原始依据。拒绝缺项或同键异参，保留普通丢弃。数据库 37 项通过。 | `draft-hold.ts` 在清理本机工作稿前再比版本、引用和正文。空白稿、正式版、未知结果与失败提示 126 项通过。双窗口发现对比框挡住撤销结果，将提示移到框内，冲突和撤销 219 项通过。 |
| 跨卷授权 | 两卷同号、空梗概、同版本显示完全相同，实际交出的作者叮嘱和结尾可不同。选择与确认两例和目录一例失败。 | 目录按需在同一快照给出卷号和卷名，包含空活动卷，原有请求格式不变。数据库 31 项通过。 | 选择及确认共用交付原文的字段清单。旧材料不得套用新版本。网页 8 项通过，浏览器确认只交出选中的一份。 |
| 安排所属卷 | 软删卷后首次确认和同键重放都返回 201，历史却返回 404。 | `rule-repository.ts` 在读取和共享锁查询中核对活动卷。首次、重放、重新关联、历史与租户隔离 31 项通过。 | 两连接验证共享锁保护卷直至提交，竞争锁收到 55P03，提交后可加锁。连同助手授权 15 项通过。 |
| 阶段稿 | 同文只换原章版本、文件引用或补齐未知依据时，三例收尾稿都仍指旧依据。 | 核对同一章锁内完整快照中可能变化的字段，把两项原始依据加入保存判定。 | 从历史回读最新原件，再换会话重存不重复留稿。阶段稿、竞争和手写 37 项通过。 |
| 前文取材 | 三章空占位遮住更早定稿，或跨卷混有失效决定，两例都漏选有效前文。 | 委托与工作台共用当前决定查询。按有效顺序先核准再取最近三份，空集另查开篇。修正首版列投影后 22 项通过。 | 反转内部章号、跨卷、撤销、改版、移出正文及委托后失效，核对 Director 和 Writer 的实际输入。决定、工作台和写作 53 项通过。 |
| 选段续写 | 指定续写和自动判断为续写时，取材选段同时被当成替换目标，两例都不能对比。 | `proposal-model.ts` 按实际动作判定，续写只在章末追加，改写仍绑定原选段。 | 保留 CRLF 和非基本平面字符，核对局部与全部采用。前端 13 项，数据库采纳 19 项通过。替换原段返回 409，追加返回 201。 |

- 组合复验使用隔离数据和模拟模型。原第 1 章的安排关联到第 18 章后，只有后者显示编辑入口，保存携带原章。截断服务端已成功的委托回执后，作者能看到待答问题，按原身份核对只得到一份候选。跨卷同号的空梗概在选择和确认两步可辨认。撤回外部授权后工具读不到新资料，已提交的建议仍能比较、采纳和撤销。
- 隔离 PostgreSQL 共 57 个文件，870 项通过、3 项按条件跳过。Chrome 145 的 1440 与 390 两个宽度通过 `m1`、`handwrite`、`cli-pair`、`cli-history`、`cli-results`、`cli-m1` 演练。API 和 Web 的 `pnpm build` 通过。
- `chapters` 同样通过两个宽度的首次发布、重送审核与保留稿件。撤销弹窗打开期间在另一独立登录窗口回退正式稿，原窗口确认撤销，两次均返回 `409 chapter.revision_conflict`。工作台重读的云端工作稿和采纳记录、本机副本与撤销前一致，正式版为另一窗口回退后的正文。核对两张图及提示位置，对比框首屏可见“章节版本已变，这次没有撤销采纳”。未测实体手机及其他浏览器。
- Node 22 下 `VITEST_MAX_WORKERS=8 pnpm verify` 通过，4360 项通过、1 项真实模型测试跳过。数据库套件另计，跳过两项子进程专用入口和一项专用库连接耗尽实验。数据库与网页验收通过 `env -u VITEST_MAX_WORKERS LOCAL_CLI_ENABLED=false node --env-file=.env --experimental-transform-types scripts/test-db-runner.ts` 运行，网页加 `--runtime` 和上述场景名，均回收隔离数据库。未调用付费模型。交接补丁 `git diff HEAD -- . ':!docs/archive/progress.md'` 的 SHA-256 前 14 位为 `e2fa1aa7ccbb8b`。本轮为本地复验，未推送或变更 Issue。

### 2026-12-20 | #348 外部助手在工程之外发现工具

- 基线 `dev ae9b117`，保留上一轮八项修复。复核 #72、#348 和工具 §3.4。空目录直接运行 `pnpm --silent maestro` 失败，指定仓库绝对路径后可以启动并正常退出。传非回环目标时在连接前以 2 退出。当前逐行入口收到 MCP 初始化请求时返回参数错误。执行方校验允许既有两种 Codex 值，拒绝 `gemini`，中文终端直接写入 `codex`。无法仅靠安装说明解决接话署名。
- 在独立临时用户目录运行 Linux Gemini CLI 0.74.1。最初 `gemini skills list` 没有发现技能。复制本轮官方 Skill 草案到用户级目录后，从两个空目录均能列出并启用。另用全新配置验证 `gemini skills install`、换目录列出、比对原件、卸载，结果回到空清单。归档包只含技能文档，解压后逐字比对和结构检查通过。
- 同一无业务测试工具在一个不受信任的空目录显示禁用。在受信任的空目录，沙箱内的 Node 父子进程未能传递输入，最小对照同样失败。沙箱外用未经修改的原版客户端复验，受信任目录成功初始化、保活及退出，另一目录仍禁用。另用 `agy 1.5.17` 在临时配置登记、列出和移除工具。所有配置仅用于隔离验证。未登录或调用模型，无用户书稿。
- 作者已选本人管理的两台机器和受限 SSH。Windows 版 Gemini 桌面应用、Gemini 网页、Gemini CLI 和 Antigravity 分别核对，未将其中任何一项当作其他客户端的通过证据。工具 §3.5、接口 §10.7、数据 §8.1 和安全 §2.2 保留待确认的增量。未实现接入包、MCP 适配、SSH 部署和署名变更，尚无 Windows 实机、模型自动选用技能或两机交稿实测。

### 2026-12-20 | #348 外部助手的配对、读稿和交稿说明

- 原页面只在折叠区中解释选章与读稿，未选章时三项中只有讨论建议可用。新用例先在旧输入框复现提示不符。书目和单书现在共用“外部 Agent 助手获取的配对码”，保留本人配对提醒。交稿选项紧邻选章和选稿，分别说明缺少章节、已有章节但尚无正文、已有稿件但未选择的处理办法。确认页区分本次任务、原稿、旧问答、继续提问及交稿。未改变接口和授权范围。
- 对照选章但不分享正文、勾选别章正式版、只勾本章安排、本章已有工作稿四种情形。前端三个文件 9 项通过。Chrome 在 1440 和 390 像素宽度通过 `cli-catalog`、`cli-pair`、`cli-results`、`cli-history`，已查看截图。三项可同时勾选，模拟助手交回三类内容后可逐条回看。只选旧问答时不启用新对话，返回修改后仍需明确勾选。四次验收均使用虚构样书，临时数据库已回收。未测试实体手机、Windows 客户端或跨机连接。
- 静态检查指出配对码输入回调的简写返回了空值，改为块体后定向检查及 9 项测试通过。`VITEST_MAX_WORKERS=8 pnpm verify` 通过，4,361 项通过，1 项真实模型测试按默认设置跳过。未调用付费模型，未提交推送。

### 2026-12-21 | M1 作者界面、外部助手和试用说明

- 按作者操作检查登录、作品、灵感对话、大纲、章节安排、手写、生成、审核、历史版本和外部助手。书目和单书配对都去掉上一版的来源提醒，保留「外部 Agent 助手获取的配对码」和输入错误提示。分开说明选章、分享哪一稿、分享哪组问答及可多选的交稿内容。同步[试用手册](../user-guide.md)、终端帮助与[官方 Skill](../../skills/narrative-maestro/SKILL.md)，核过 Skill 引用的 16 个界面名称。授权范围、审批和原稿保护不变。
- 首轮复查覆盖旧数据。大纲和章节安排使用文字、段落和分卷选择，保留未编辑的附加设置。反例复现了创作意图首尾空白丢失和两卷同号、同细纲的安排无法区分。原文往返用例通过，分卷信息未能加载时可重新读取或跳过安排直接写。错误提示给出可执行的处理方式，缺失或异常的大小上限不再显示「未知 字节」。
- 第二轮复查覆盖详情、读屏、剪贴板和下载。原先生成记录和版本号会混入备注、读屏名称或复制结果。列表用来源和保存时间区分版本，恢复确认显示所选日期和可读备注。详情保留核对编号和复制原始记录的入口。默认复制和导出正文变化，选择原始差异后可获取完整记录。截断标记随两种结果保留。用错误方向、正文中的三连号、同秒版本、恢复冲突后刷新失败复验。
- Chrome 实际下载暴露了精简进程环境丢失中文文件名的问题。固定页面、正文和文件名，只给进程增加 UTF-8 环境。调整前 18 次中文文件名都变为 `download`，6 次英文正常，调整后 24 次文件名及正文全部吻合。即时或延迟释放下载地址的结论一致。保留原有下载地址释放时机，复测方法见 [ENV-21](../../codex-rules/known-issues.md)。
- `VITEST_MAX_WORKERS=8 pnpm verify` 通过，4,366 项通过，1 项真实模型测试按默认设置跳过。浏览器验收脚本补充 UTF-8 环境后另跑格式、静态检查和类型检查。`pnpm build` 通过。隔离样书在 Chrome 1440 和 390 像素宽度通过 `cli-catalog`、`cli-pair`、`cli-history`、`cli-results`、`cli-m1`、`handwrite`、`m1`、`chapters`，另跑大纲与章节安排表单。检查配对和确认页截图，并比较两个版本视图的下载文件。测试库已回收。使用模拟或停用的模型，未接入真实第三方客户端，未提交推送。

### 2026-12-21 | #348 按作者空闲时间收回协作权限

- 作者决定取消从授权开始固定一小时的限制，改为连续一小时无操作自动收回。核对现有 `sessionFields` 和迁移 0024、0026，书目及单书均限制在签发后一小时内，原登录截止时间还可能更早。当前代码保持原行为。
- 更新[空闲计时](../cross-cutting/security-boundary.md#作者离开后自动收回授权)、[网页活动](../backend/api/m1-api-contract.md#作者活动与自动收回)、存储与事务、网页及 CLI 提示和[验收反例](../implementation-plan.md#348-m1-增补验收)。提案按原网页登录接收作者活动，不让助手读写自行续期。仅在外部客户端中操作时，如何识别作者本人仍待确认。
- 本次仅调整本地设计。用 10:00 授权、10:50 写作、11:50 自动收回区分两种计时。未运行数据库迁移、浏览器或跨机验收，未修改 GitHub。

### 2026-12-21 | #348 首次添加电脑与作者活动边界

- 作者明确仅在 Antigravity 内聊天且未调用 Narrative CLI 不算活跃。未将助手的任意一次工具调用视为本人活动。
- 核对 #521 的前置假设，补入[添加电脑向导草案](../backend/services/agent-tools-spec.md#352-首次添加电脑)与[跨机配置边界](../cross-cutting/security-boundary.md#22-两台自管机器提案)。建议由两台电脑分别核对连接申请和写作机信息，允许用文件传递。安装、设备登记、连接测试和作品授权分开。管理员协助准备专用入口仍待确认。
- 本地文档检查通过。未编码、未调整 SSH 或网络配置、未做 Windows 跨机实测，未改 GitHub。

### 2026-12-21 | #348 独立客户端与跨机协作验收拆分

- 将 #520–#526 的 Windows 和 Linux 原生安装、受限 SSH、多 Agent 署名与本轮讨论一并落入[实施计划](../implementation-plan.md#348-m1-增补验收)。作者希望在任意目录使用远程工具。保留交互入口，单独验证每条命令启动新进程的情形。重新启动现有项目命令会生成不同的配对码，独立调用的授权证明、存放与清理方式尚未确认。
- #527 先登记共享操作，#528 验证书目及单书权限在作者空闲一小时后收回，#529 验证网页活动。仅在 Antigravity 聊天且未调用 Narrative CLI 不计入作者活动。作者明确发起 CLI 操作的认定仍待确认。
- #530–#532 分别核对写作机准备、首次添加电脑及移除设备。#533、#534 分别验独立命令与官方 Skill 发现。已在 GitHub 回读新增的 8 条直接父子关系与 14 条阻塞关系，#526 衔接三组增量。#348 保持开放，原 #408 的验收和 #17、#369 的前置不变。
- 仅同步设计和验收任务。未修改运行代码或系统设置，未发布客户端，未用真实设备、作者材料或付费模型验收。技术方案确认后再实施。

### 2026-12-21 | #348 区分拟议和已登记的 CLI 写操作

- [首次 CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50704752536) 的共享契约测试从 API §10.7 读到八个操作，代码实际登记七个。工作区与独立提交快照均复现 1 失败、39 通过。拟议操作名统一由事务 §8 的 #527 提案记录，API 引用其定义，保留路由草案。待确认并登记后再同步已交付清单。
- 同一用例两处均通过 40 项。独立快照另跑共享包 14 个测试文件，共 213 项通过。没有修改测试、共享清单或业务代码。

### 2026-12-21 | #348 单书交接与跨机协作技术草案

- 产品决定已经收敛。[工具 §3.5](../backend/services/agent-tools-spec.md#35-发现与连接提案)、[网页 §3.1](../frontend/director-and-author.md)与[安全 §2.1–2.2](../cross-cutting/security-boundary.md#作者离开后自动收回授权)覆盖官方 Skill、受限设备设置、分次命令、独立空闲计时和本人续期。系统登录不启动提醒，助手读写不续期，交接不默认共享历史。
- [接口 §10.7](../backend/api/m1-api-contract.md#单书交接和委托绑定)、[存储 §8.1](../backend/data/data-model.md#委托与交接增量)、[事务 §8](../backend/data/repository-and-transaction-contract.md#8-service-facade)拟区分设备、主入口、委托、逐条署名。交接失败保留原授权，旧活跃授权冲突阻止迁移。拟增三个受限写操作和一个交接冲突错误码，尚未登记。兼容旧前台和原回执。
- 已同步 [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 及 19 项开放任务。新增 #541 绑定、#542 交接、#543 本人续期、#544 提醒和 10 条阻塞依赖。回读核对 20 份正文、30 项直接归属（11 关闭）、19 个开放项的 36 条直接前置和[实施计划](../implementation-plan.md#348-m1-增补验收)，无循环。#348 保持开放。
- 本次仅设计和任务同步。现有共享测试 14 文件 213 项通过。未实现新增功能，未做数据库迁移、实机或付费验收。设计仍在本地，未提交推送。技术草案经作者确认后建议从 #522 开始，在独立干净工作树中保留现有未提交工作。

### 2026-12-21 | #348 增补项开工基线

- 独立副本取自 dev `faaf983`，包含 main `87a029c`。GitHub 原生关系与[实施计划](../implementation-plan.md#348-m1-增补验收)一致，19 项开放、36 条直接前置，无环。可独立开始 #522、#523、#527、#520。未将原工作区其他改动带入。
- `pnpm verify` 通过 4,326 项，跳过真实模型测试 1 项。旧版 `pnpm test:db tests/db-integration/cli-` 通过 9 文件 64 项，`pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 在隔离 PostgreSQL 上通过至 0038。单独应用本轮 12 份设计增量后，文档检查和共享操作契约 40 项通过。
- Chrome 145 的受管 `--runtime cli-m1` 固定输入回归在 1440 和 390 宽度均通过。核对换号、撤权、两份候选只采纳一次、重登恢复原稿。首次加载测试配置失败，改为只读取经校验的本地测试服务配置后重跑。临时库和角色回读为零，测试组织查询返回 404。平台模型调用、预留和派生进程均为零。
- #522 只把同页第二轮 Codex 改成 Antigravity，旧答复、回执、历史校验均拒绝。#523 旧贡献省略署名通过，显式署名失败。#533 在仓库外两次启动旧 CLI，LF、CRLF 均可退出，每次配对码不同，独立传入 `project list` 退出 2。
- #520 以旧入口在 Linux x64 的中文空格路径运行，PATH 不含 Node.js 或 pnpm。分别用源码、esbuild 0.28.2 打包并随带 Node 22.22.0、Bun 1.3.11 独立程序发送一次 status 再退出。两个仅回环的临时服务均返回未授权。未设代理时三者均直连一次。指定测试代理且 NO_PROXY 为空时，前两者仍直连，Bun 产物的请求改到代理且含鉴权头。只用一次性虚构凭据，不记录值。发行程序需复跑[直连边界](../../tests/integration/cli-transport.test.ts)，详见[环境问题 ENV-22](../../codex-rules/known-issues.md)。以上只验证旧基线和打包选择，未验收新增子项或 Windows。

### 2026-12-21 | #348 增补契约确认

- 作者确认 19 项增量的技术契约，按[直接依赖](../implementation-plan.md#348-m1-增补验收)从 #522 开始。每项独立交付 dev，跟踪对应 CI，验过的子项回填证据后关闭。#348 留待独立复核，不合并 main。个人设备配置、第三方账号及费用不在本次授权内。
- 复核发现将整条启动命令写入配置会在加载配置时额外启动一次。将终端命令和配置项分开写入[本机配对](../../README.md#让本机助手配对)和[试用说明](../user-guide.md#启动网页)。用临时启动替身对照，命令误填会调用两次，只写开关时调用一次。启动安全、共享操作、CLI 传输三个文件 75 项通过，未调整实际本机设置。

### 2026-12-21 | #522 Director 回复按条保留助手署名

- #522 仅扩展原轮回复的执行方。共享校验、PostgreSQL 0039、写入回执及获准历史共用五值，沿用原权限、操作号和摘要。升级先装约束和读端，旧版严格客户端须一并升级。署名只反映声明。贡献归 #523，固定入口归 #524，网页署名归 #525。
- 反例与首审。旧版只将第二次答复改成 Antigravity，真实接口返回 400。升级后五种均为 201，原号换声明 409，未知或缺失 400，撤权后 401，无多余消息或用量。首审补上真实前台进程交回、旧行往返摘要及约束名断言。缺声明时待答可留存，已答记录拒绝清空。0039 拒绝有损回退。
- 二审与复核。交接脚本将所有非 Codex 原回答都写成子代理。虚构问答反例复现，改用逐条声明后，中文历史、交接和回执均按原件显示。网页和 CLI 严格拒绝同一问答中两个不同的合法署名。未执行外部助手。
- `pnpm test:db tests/db-integration/cli-director.test.ts tests/db-integration/cli-history.test.ts` 15 项、`pnpm exec vitest run tests/scripts/cli-handoff.test.ts tests/integration/cli-transport.test.ts` 24 项、`pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 通过。
- 受管全量数据库 57 文件通过 854 项，条件跳过 3 项，本轮库和角色清零，测试组织返回 404。首次静态检查发现测试直接返回未定型的字段，改为整行比对。一次验证跨越交接脚本变更，读端加载的模块不同步，重新执行。`pnpm verify` 在固定版本通过 4,330 项，跳过 1 项。

### 2026-12-21 | #523 候选稿和建议按原件保存署名

- #523 扩展 `submit` 和交稿接口的可选执行方。服务端对原授权、依据、原文和声明共同计算摘要，在同一事务保存原件及回执。0040 的旧行保持空值，旧请求省略字段，回执仍为八个字段。与 #522 共用五值，保持原归属、允许的交稿种类和采纳条件。
- 旧接口收到同号新增声明误报 400，前台不能返回带声明的回执。首审沿命令、接口、数据库和网页投影核对。18 组交稿的原始摘要、重放、列表和详情一致。非法值 400，换签或撤去声明 409，撤权 401。前台发现回执缺少、增加或更换署名时不报成功，不自动重投。
- 二审实测错误使用受行权限约束的表所有者时，可漏看已署名的记录而删列。隔离库事务回退后按 0023 的方式让数据库在无法核对全表时拒绝降级。复测受限所有者、管理员、未署名旧行、未知声明和已署名通用助手。额外实测等待写者提交后拒绝降级，四轮四方同号竞交仅一份原件，回执一致。
- `pnpm verify` 4,331 项通过、1 项跳过，`pnpm test:db` 指定 cli-contributions、cli-results、cli-adoption 31 项通过，`pnpm exec vitest run tests/integration/cli-transport.test.ts` 16 项通过。Chrome 145 隔离副本的 cli-results 夹具以不同声明和未署名对照，1440 与 390 宽度撤权重登后声明、全文与原交稿一致，跨作者隔离。本轮浏览器的临时库与角色清零，组织回读 404。网页名称展示交给 #525，入口固定交给 #524。
- `pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 升级回退复测通过。`node --experimental-transform-types scripts/test-db-runner.ts` 全量 57 文件通过 856 项，按条件跳过 3 项。

### 2026-12-21 | #525 每条问答、建议和候选均显示原署名

- 主会话、旧对话勾选和确认、建议列表与详情、候选对比和上次采纳均使用原件。名称由客户端提供。未声明和通用助手只显示“外部助手”。保留站内回答与作者的身份，不把署名带入采纳请求，不改变可见范围。
- 首审。原版换选候选后正文正确却没有来源，两个用例失败。固定当前选择并阻断旧响应，截图核查后将小屏的名称说明另起一行。使用相同文字、不同来源的六份旧稿翻页，和两份新稿共八份。实测换选、迟到窗口、撤权重登、采纳和撤销，按交稿编号查回原件与声明，正式版及原决定不变。
- 二审。用重叠的历史页分别返回同一回复的不同署名。旧索引采用后到的名字，分享页生成两个勾选框。重放同一条只显示一次，发现署名冲突或改挂问题时拒绝冲突内容，保留已选原件。四个网页测试文件 167 项通过。
- Chrome 145 经真实网页与前台命令执行 `node --experimental-transform-types scripts/test-db-runner.ts --runtime` 的 `cli-history`、`cli-results`、`cli-m1`。1440 和 390 宽度均核对 58 组问答、跨页五种署名、只共享一组、换助手、同名书与跨账号。用隔离样书和固定内容，未访问真实助手。署名只代表交回时的声明。固定入口校验归 #524，单书交接归 #542。
- 首次全量运行在静态检查阶段收到终止信号。重跑 `pnpm verify` 通过 4,334 项、跳过 1 项。补充反例另跑 `pnpm typecheck`、Prettier 和定向测试。临时库、角色及测试组织均已回收。

### 2026-12-21 | #527 限定三种授权写入的使用入口

- 在共享操作清单第 24–26 位登记网页活动、设备本人确认和委托退出，更新事务 §8 和 API §10.7。保留原来 23 项的顺序、摘要与键格式。入口、严格字段和原登录或设备绑定分别校验。本项不开放续期、退出业务。
- 基线的冻结清单、操作号和入口测试有 8 项失败。首审又复现网页将活动键带到其他路径，CLI 查状态忽略活动键返回 200。改成共享准入条件，先核对原网页 POST，再处理对应 UUIDv7。原登录下换书和换助手入口的旧快照都不可复用。
- 二审实测取登录校验令牌时误带专用键仍返回 200，补入同一入口校验。复查转义路径、合并头、签名非规范编码和换登录。持久化核对从宽泛的匹配器改为逐条对照原命令、实际摘要及快照。签名原字节和登录令牌不写入幂等快照。
- 定向 Vitest 9 文件 187 项、真实 PostgreSQL 的 cli-grant-commands、cli-grants、idempotent-uow 共 37 项通过。包括故意失败的旧实现，临时库及专属角色回读已清零。
- `pnpm verify` 共 4,353 项通过、1 项跳过。`node --experimental-transform-types scripts/test-db-runner.ts --runtime cli-m1` 在 Chrome 145 的 1440 和 390 两个宽度实跑配对、收回、跨页 8 份候选、采纳和撤销。核对两种宽度下的对比页截图。原稿与定稿保持，派生进程和模型调用均为 0。临时库及角色清零，测试组织回读 404。
- 交接到 #528 的锁后计时、#541 的委托和 #543 的验签，后续仍须按实时权限核对。

### 2026-12-21 | #528 分别计算单书与书目的空闲时间

- 在 dev `f6ad860` 上接入原网页登录的 `POST /api/v1/cli-grant-activity`。沿用 #527 的请求校验和幂等摘要。0041 只允许受限过程在锁定授权、原登录和成员关系后按数据库实时时钟延长一份授权。新截止取活动后一小时和原登录截止的较早者。原键只返回当时的结果。网页主动上报由 #529 接入，助手自身的读写和查询不续期。
- 基线缺少路由和时间列，5 项失败。首审复现退出后两种配对仍能解析身份，交稿和提问在等待原登录行的过程中到期仍能写入。先锁定后取时间，4 个反例均转绿，数据库拒绝迟到写入时不留下操作记录。
- 二审发现作品软删后读稿已被拒绝，身份解析仍返回一行。单书分支增加同租户有效作品条件，书目保留为空清单的语义。补测等待期间原登录删除、同号换书或范围与已存回执。复测 `pnpm test:db tests/db-integration/cli-activity` 20 项通过。时间线只平移隔离样书授权的三个时刻，未改系统时钟。10:50 的操作只延长所选权限，11:50 不能再取材、交稿、续答或查回执，原作者仍可核对已收内容。
- `pnpm test:migrations` 和 `bash scripts/test-migration-0019.sh` 通过。验证升级不改旧授权、撤回和交稿，拒绝缩短仍有效的授权，已过期和已撤回权限在往返后不恢复。受管 Chrome 的 `cli-m1` 先后两次通过 1440 与 390 宽度的配对、撤权、采纳和撤销。首跑有一条响应流写入错误，复跑未再出现，两次均核对模型计划、调用及派生进程为零。
- `pnpm verify` 4,353 项通过、1 项真实模型测试跳过。首跑给进程设置的 umask 077 改变符号链接用例初始文件权限，恢复默认掩码后单测和整套通过，未改该用例。受管全量数据库回归 61 文件 878 项通过、3 项条件跳过。回读本轮临时数据库与角色均为零，测试组织均已移除。

### 2026-12-21 | #529 网页只为原登录、原范围与原授权报告前台操作

- 在 dev `cf72235` 上用现有认证代号和 #528 活动端点，按可见、聚焦和浏览器可信输入合并各页操作。只发送范围与原引用。书目与书内分别查完授权列表。失联时保留写作和保存，无活动不写；当前状态与截止只认列表回读。旧网页在有效授权下按键没有发出请求。
- 首审复现正常限频等待被误算为休眠、相差 3 毫秒的标签覆盖近期记录、过期后立即打开窗口多发一次。改按计划发送时刻判断过时，保留相邻时钟内的记录，在发送前核对截止，唤醒和近截止重新查询。
- 二审复现收回一份书目许可会吞掉另一份的末次操作。改为按被收回的引用停止。独立 Chrome 双页对照发现短锁内仍读到同一份旧 localStorage 快照，60 组有 6 组重复。参照 [HTML 共享存储](https://html.spec.whatwg.org/multipage/webstorage.html#the-localstorage-attribute) 和 [IndexedDB 读写事务顺序](https://w3c.github.io/IndexedDB/#transaction-scheduling)，只在同一事务登记摘要和时间标记，结束后才发请求。不持久化操作队列、正文、按键、授权号或登录凭据。同样 60 组零重复，时钟对齐和连续快进各 600 组均按预期合并。
- 受管 `node --experimental-transform-types scripts/test-db-runner.ts --runtime cli-activity` 使用 Chrome 145 的 1440 和 390 视口。Playwright 推进页面时钟，只平移专属样书授权的三个时刻、换算列表显示时间。实际服务在第 45、90、135 分钟更新授权，原键重放不延时。上报失败仍完成编辑器保存与正文回读。空闲 61 分钟后原前台失效。另测不可见、失焦、断网、切书、触摸、收回、换号和重开，禁用模型并回查临时资源。Windows 本人确认和跨机实测留给后续子项。

### 2026-12-21 | #520 在用户目录安装 Windows 与 Linux 原生写作客户端

- 在 dev `aabd2c9` 上保留原仓库入口，增加 `scripts/native` 下的构建、安装和客户端。原程序只接收开发入口参数，对三个安装命令均返回用法错误。复用共享校验、命令解析和回环传输，v2 前台只在预定的本机目标登记、核对状态和退出。未配置保持离线，包不改 SSH、系统搜索路径或助手配置。
- 采用 [Node.js 单可执行程序](https://nodejs.org/api/single-executable-applications.html)，锁定官方 26.15.1 x64 发行包，禁止环境注入额外启动参数，携带依赖许可证。按可信渠道提供的 SHA-256 先验归档。安装器内置清单摘要，在用户确认后自检新目录，通过才切换登记。主程序只认运行文件对应的绝对路径。升级不重选入口，卸载保留用户文件和改写。
- 首审限制单文件为 1 MiB，写入失败留半个程序，挡住重试。改为独占创建，只回收原文件且内容仍为本次前缀的残片。同限额失败后无残片、版本目录和锁，用户改写保留。二审用两进程重配，旧前台仍能发出下一条状态请求。改为发送前和回读后核对原登记，旧进程退出并要求重新配对。
- `node --experimental-strip-types scripts/native-check/toolchain.ts` 在临时目录复验 1.0.0 与 1.1.0，覆盖中文及空格路径、同名程序、错平台、损坏、链接、升级、拒绝降级与卸载。Linux x64 实跑两个版本的回环夹具。Windows PowerShell、cmd.exe 与直接执行结果按对应提交的原生 CI 另记。前台业务操作见 #524，实际服务登记见 #541，跨机与助手实测另验。无公开发布。

### 2026-12-21 | #520 Windows 短目录名核对

- [首次原生 CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50754938896) 的 Linux 任务通过。Windows Server 2025 上，构建进程取得的是 8.3 格式临时路径。程序把同一目录的[长短文件名](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file#short-vs-long-names)判断为路径被替换，尚未进入安装。用真实目录文件号和受控别名在相同位置复现。
- 保留逐层链接拒绝，改在解析前后核对卷和完整文件号。安装登记、读取和程序定位统一使用核对后的路径。定向测试从 7 过 1 败变为 8 过，指向其他目录的反例仍拒绝。两端保留使用实际临时目录的原生测试。

### 2026-12-21 | #520 用系统工作目录保留中文路径

- [短路径修复后的 Windows 任务](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50756571674/job/156625524683) 已完成首包构建。解压命令传入的目录名是 `安装 包`，系统 tar 报告无法进入 `?? ?`。打包的同种调用也会传递用户目录。
- 参照 [Windows 创建进程时设置目录](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw) 和 [Node.js 子进程工作目录](https://nodejs.org/api/child_process.html#child_processexecfilesyncfile-args-options)，打包和解压都在启动进程前设置目标目录，只向 tar 传相对归档名和包内文件名。原生验收同时在含中文和空格的目录构建、解压、安装和执行。子进程失败时仅补充白名单中的阶段或系统错误标记，不打印输入和原始错误。

### 2026-12-21 | #520 核对 Windows 外壳里的实际程序

- [中文路径修复后的 Windows 任务](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50758583384/job/156632063281) 已生成并解开两版包，通过安装和登记。Windows PowerShell 配置的版本检查退出 0，实际输出为空，断言按预期拒绝。
- 检查最小运行环境时发现测试没有保留 [PowerShell 识别原生程序的扩展名](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_environment_variables?view=powershell-5.1)。只补 `PATHEXT=.EXE`，路径仍只含同名测试程序。单独检查 `$LASTEXITCODE`，缺失或版本输出为空均失败，日志只补充已知错误类型。保留直接执行和 cmd.exe 的独立对照。

### 2026-12-21 | #524 从固定的助手入口持续交回

- 原生 `connect` 和仓库命令共用交互、[UTF-8 逐行输入](https://jsonlines.org/)、原轮回执及分页核对。旧前台的授权头和新版的委托帧各走自己的传输入口。以四种助手和 LF、CRLF 运行相同输入，旧原生程序只能查状态，新程序逐一交稿和接话，再按原号倒序查回。只允许 Codex 入口在本轮答复中显式声明已核实的隔离委派，平台保留声明，不向子代理交付凭据。
- 一审复现未知结果后同号换署名、轮次、材料或版本，以及跨书或换依据的返回值被接受。为即时和迟到的回执共用原操作校验，按已确认的授权复核后续返回，断线不自动重送。二审用四段取消输入复现正文触发交稿、读稿。统一读完被拒的段落后，四组都只留下前后两次状态查询。
- Linux 临时安装核对四入口各两种模式和两种换行、连续两轮问答、三类交稿、中文与表情、空行与尾空格、关闭输入后退出。伪终端另核对先由 Codex 子代理、后由主助手作答。旧入口在两种网页宽度完成交稿、采纳、重新登录与撤销。此处核对的是隔离进程和受控回环，双系统的原生记录见该提交 CI。服务端签发与绑定另见 #541，尚未接入个人助手。

### 2026-12-21 | #541 配对前核对设备和助手

- 迁移 0042 用同一张表保留新旧码，申请十分钟内只能由单书或书目消费一次。本机回环和受信设备入口共用委托验证。网页先核对设备和助手，旧前台单独选择。新旧凭据分开，材料、原登录、署名和授权在交付时复核。按 [I-JSON 重名限制](https://www.rfc-editor.org/rfc/rfc7493#section-2.3) 和帧长检查原始输入，六组重复键或多行帧由 201 变为 400，超限空白由 200 变为 413。
- 一审核对[行锁顺序](https://www.postgresql.org/docs/16/explicit-locking.html)和迟到响应。主会话忙时错签原报 409，改在操作号核对后、争用租约前校验，错签 400，原号换声明 409。取原件期间禁用设备，读取完毕也无法交付。二审用倒序返回的预览、换登录和旧版读写核对，过时结果不能更新当前授权页。两台设备、同名异书、同一入口双窗口分别取材和倒序交回，各自只见原委托。
- 实跑 PostgreSQL 16 升级和回退保护、Linux 临时安装的原生前台与真实回环，Chrome 在 1440 和 390 宽度核对书目和单书、交稿、历史、收回、空闲到期。保留原改动的独立副本另验配对及交稿。跨机设备用受信通道夹具，Windows 实机、个人助手和模型调用未纳入。单书独占和切换另见 #542。

### 2026-12-21 | #542 同书授权交接

- #541 之后，同书两个窗口同时授权都返回 201，另一个登录也能在未核对原授权时新增一份。0043 用[部分唯一索引](https://www.postgresql.org/docs/16/indexes-partial.html)保留每本书的唯一有效授权。旧库有重复时只报数量并整笔回滚。作者收回多余授权后，升级才归档自然失效的记录。降级会丢失归档时停止。
- 先锁作品，按序检查设备、委托、授权和原登录，持锁复核时钟。撤旧、消费新申请、发新和保存回执同一事务。新版网页按[同一语句快照](https://www.postgresql.org/docs/16/xfunc-volatility.html)核对当前授权，页外按本人本书读详情。旧端只有空位才能签发。原号重放只回原签发结果，当前状态另查。
- 首审核对同书双窗、两本书争用同一份申请、取稿途中换人、等锁跨截止和旧设备恢复。用数据库序列证明写入故障发生在撤旧并消费新申请之后，回滚后旧端仍可读，新申请仍能使用。迟到的交稿、回答和网页活动都不能恢复旧权。新助手没有旧问答、原待答或回执，作者仍能看到已收内容。
- 二审修正了同名助手交接提示和窄屏冲突提示的位置。Chrome 1440 和 390 两个登录同时确认，只有一个 201，另一页 409 后展示当前助手，由本人再次确认。丢失原回执后原键重试不改现状。保留原改动的副本另验材料版本、类型、传输和真实页面。只用隔离样书，跨机和本人验证续期另见 #521、#543。

### 2026-12-21 | #521 受限的跨机写作连接

- 在 dev `7361bff` 上接入管理员预设。原生 `connect` 只使用固定系统 OpenSSH 和已登记主机。Linux 登录程序只转交 v2 写作帧，按 [OpenSSH 配置](https://man.openbsd.org/sshd_config.5)核对实际认证公钥。写作机另验本机套接字对端、登记设备、原委托和网页权限。0044 只给系统角色执行设备核对的权限。构建和隔离复验见 [README](../../README.md#连接管理员已准备的写作机)。
- 首审复现同一待确认前台在两条连接都能读稿。新连接首次登记按委托在事务内串行化，只有原连接能重试且不续期。精确 4 MiB 通过，多一字节返回带追踪编号的错误。错误响应也先限长。Windows 上 [SIGTERM 会强行结束子进程](https://nodejs.org/api/child_process.html#subprocesskillsignal)，两平台改为先关闭输入，等待 5 秒后只清理仍存活的子进程。
- 二审核实普通启动和受管演练不能依赖主机登记。常规写作机启用协作后才加载专用组件。原 `listen_hosts` 和 `--runtime cli-m1` 两宽 Chrome 通过，未增加测试权限。自动分配的受测账号编号曾与数据服务重合，独立快照复现后分离测试账号，并核对断网前后的实际进程。
- 本地原生 Linux x64 与临时 Ubuntu 24.04.5 来宾经真实 SSH 测试错指纹、附加命令、SFTP、转发和普通文件访问隔离。真实写入后断开来宾网卡，客户端从发出交稿到退出 14.221 秒，服务端从落库检查到登录进程退出 14.612 秒。按原号从网页接口只查到一次，原稿和用量未变，两端日志核验通过。
- 隔离 PostgreSQL 16.13 全量 918 项通过、3 项跳过，套接字和设备等定向复验 21 项，空库往返和旧库升级至 0044 通过。叠加保留改动后类型检查、42 项传输回归和监听地址用例通过。Windows 由 dev CI 的 `--remote` 单独验，最终记录见 [#521](https://github.com/lyty1997/Narrative-Maestro/issues/521)。普通作者准备、添加和移除设备交接给 #530–#532。

### 2026-12-21 | #530 在 Linux 写作机上准备专用入口

- 从 dev `a4f7b49` 接续。网页只引导。原生 `maestro-writer` 在本机终端预览，管理员输入 `PREPARE` 后才在空白位置创建专用账号、登录程序、受管文件与目录。按 [Ubuntu OpenSSH 片段顺序](https://documentation.ubuntu.com/server/how-to/security/openssh-server/)和 [systemd 重载语义](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)核对实际进程、监听记录、配置、普通用户对照，再以双方内核身份确认写作服务。只支持可核实的标准配置，不启动 SSH 或改个人信任文件。
- 首审复现两种错误就绪条件。格式合法但设备编号错配或已禁用时，原状态检查仍会答复。改用同一数据库快照比对受管身份，原反例通过。隔离来宾内已有数字编号 999 的服务，默认分配发生重合。按[系统账号范围](https://manpages.ubuntu.com/manpages/noble/man8/useradd.8.html)核对用户、组和在用进程，原快照复测选出 991，旧进程保留。
- 二审在 Ubuntu 24.04.5 x64 一次性来宾从空白开始。缺少服务、未启动、无权、远程终端、取消、管理冲突均未改动原有设置。磁盘校验失败撤回本次创建，普通账号生效配置与个人文件一致。重载前、权限不全、设备错配和停服时都拒绝就绪。重建运行目录、重复准备、已登记连接检查通过。真实 SSH 拒绝错主机、附加命令、文件子系统和转发，授权取材、交回、查回和撤权通过。断网后客户端 14,270 ms 退出，确认提交到专用账号进程全部退出为 25,372 ms，按原号核对只有一份。
- `pnpm verify` 4,427 项通过、1 项跳过。隔离 PostgreSQL 16.13 的 CLI 测试 131 项通过。Chrome 1440 与 390 核对引导和作品分享分开，模型计划及调用均为零。叠加原改动的独立副本通过类型检查和 37 项测试。实际演练使用临时解包的 QEMU，复验入口见[写作机准备](../../README.md#在-linux-写作机上准备连接)。设备登记仍用隔离夹具，首次添加和在线移除由 #531、#532 接续。

### 2026-12-22 | #531 两台电脑核对后再启用

- 从 dev `3425ff1` 接续。原客户端没有连接向导，预登记没有委托，发起核对得到 400。按确认的[两步核对](../backend/api/m1-api-contract.md#单书交接和委托绑定)在固定入口先核对原始申请、答复、版本和主机公钥，再在同一连接激活设备。使用[系统 OpenSSH](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement)。可选的 [Windows Hello](https://learn.microsoft.com/en-us/windows/apps/develop/security/windows-hello) 只带公开部分。网页只展示步骤，管理员本机确认后才写入预登记。私钥不跨机。
- 首审复现管理清单重复字段、同一 UUID 的大小写变体及显示名跨行。共用严格解析、原件摘要和单行校验后原反例通过。同一申请在两条连接上并发激活只新增一台设备。跳过测试、串用连接、答复变更和禁用后重试均拒绝。
- 二审用两个标为 1.2.0 的不同安装包，原实现误发申请，改为先核对现有清单后同例零申请。Linux 原生包在无源码目录通过文件交换、真实 SSH 核对和激活、重启换目录和同申请重试。隔离 Ubuntu 上两次激活均无委托、作品授权或模型调用。错主机、串申请、夹带参数、版本不符、校验码错误、取消或服务不可达保留原登记。另在独立快照分别移开系统 `ssh` 和 `ssh-keygen`，两次均拒绝并保留原登记，恢复后可生成申请。
- `pnpm verify` 4,440 项通过、1 项跳过。PostgreSQL 16.13 的 CLI 测试 132 项，含两端身份、原始帧和重试。Chrome 1440 和 390 核对引导与分享分开。叠加原工作区改动后类型检查及 49 项回归通过。Windows 无源码客户端的实测以该提交的 CI 和子项回读为准。设备移除接 #532，真实本人确认接 #543。

### 2026-12-22 | #533 在不同进程中继续同一次协作

- 接续 dev `eec8607`。[分次命令](../backend/services/agent-tools-spec.md#354-在任意目录分次调用)按原委托编号选择。正文只走标准输入。Windows 使用[本机凭据](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw)，Linux 使用 [Secret Service](https://gnome.pages.gitlab.gnome.org/libsecret/)。本地 [SQLite](https://www.sqlite.org/lang_transaction.html) 不存凭据、问题或稿件。系统存储不可用时只保留显式前台。退出先停本机，写作机仅在原委托有效时回收对应授权。0046 以单次请求时限 60 秒限制原证明核对同号结束结果。
- 旧包两次前台产生不同配对码，三个合法分次命令均退出 2。原单书和书目授权都不能通过单次命令结束。新增真实回环和专用 SSH 的验收。登录期间切换、读取期间退出、旧进程误清新委托及清理中断均有失败反例。系统存储操作前后重验，入口批量切换先一起停止旧委托。
- 首审复现 8 小时误删仍获延续的独立委托、重复提交显式填同一主助手误报冲突。只以写作机复核的授权为准，复用规范化摘要。二审延迟正文到已知截止点之后，旧实现仍交付。修复后只追加一次状态核对，原授权已延续才交付，不重读或重投。
- `pnpm verify` 4,449 项通过、1 项跳过。PostgreSQL 16.13 的 CLI 测试 138 项通过。另指定测试包执行 `cli-independent.test.ts`，跨进程查书、原文、续答、三种交回、响应丢失与原号查回、到期及撤权通过。单独的原生夹具验证提交后进程中断、离线退出、迟到正文、更换助手。Linux 两机实测多进程独立 SSH、前台断网和网页核对。叠加原有改动时保留原显示措辞，预演类型检查和 76 项通过。Windows 以提交后 CI 的运行记录为准，未验收个人设备、真实助手或本人确认。

### 2026-12-22 | #533 Windows 分次登录与环境对照

- [3317ac3 的检查](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50848251676)中 Windows 托管机在首次分次登录报告系统存储不可用。失败前等待约 31.7 秒，原记录未能区分两次 15 秒超时和其他接口错误。其余 5 项通过。
- 首审按 [Windows PowerShell 模块路径](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_psmodulepath?view=powershell-5.1)补充系统目录，固定加载系统命令。二审核对管道、启动失败、中断、超时与清理失败的日志边界。无输入对照只加载接口，实际登录仍使用系统存储。只展示固定阶段，不输出异常原文或用户数据。
- Linux 隔离原生包再次通过临时密钥环和独立进程验证。77 项回归通过。Ubuntu 24.04.5 实际 SSH 六个分次进程及服务端结束确认通过，前台断网后客户端 14,630 ms 退出，服务端 24,974 ms 回收，只交稿一次。Windows 两种环境的耗时与系统凭据结果以修复提交对应的 CI 为准。

### 2026-12-22 | #533 Windows 系统存储随包交付

- [13edf1f 的运行记录](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50851156239)显示原环境 346 ms、补齐目录后 227 ms 均失败在系统接口加载阶段，尚未访问凭据。首次登录也命中同一阶段。排除本次启动超时，无法从固定日志确定 Windows PowerShell 内部编译失败的具体原因。
- 保留 [Windows 凭据管理器](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw)及原隔离槽位。构建时用 [C# 编译器](https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/compiler-options/)生成固定依赖并写入清单。调用前按主程序或安装程序内置的摘要检查同目录文件。作者电脑无需运行编译器。系统存储单次调用回到 15 秒上限。
- 首审核对双文件旧清单、升级和卸载。二审覆盖版本包改写、附加配置、同名文件、空输入和管道中断。隔离 Mono 6.8 以 C# 5、x64、警告视为错误构建，非法槽位返回 22、输出为空。原生及传输回归 77 项通过，叠加原工作区变动后复验通过。真实系统凭据、清理和独立 SSH 仍按 Windows CI 核实。

### 2026-12-22 | #532 从 Linux 写作机移除一台电脑

- 接续 dev `f29e477`。[移除电脑](../../README.md#在写作机上移除电脑)由管理员在写作机的终端确认。沿用内核核对的本机管理通道。0047 先独立提交禁用，按原指纹停止[对应的连接](https://nodejs.org/api/net.html#socketdestroyerror)，再按[锁序](../backend/data/repository-and-transaction-contract.md#8-service-facade)结束委托和两种授权。只删除选定的[受管公钥](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)。保留防重信息、已收交稿和其他电脑的权限。部分失败保持禁用，按原编号重试。
- 旧版单改登记和库内禁用后，空闲前台仍在线。两套独立原生客户端实测只删公钥后原连接仍能取材和交回。正式移除后旧连接退出，重连失败，另一设备仍能读另一本书。故意拦下最后一次清理，设置程序和状态都显示“已禁用待清理”。重试回读剩余公钥，重复移除未改文件。网页核对已收记录和另一台断网前提交的结果，各一份。
- 首审复现清单提前标移除、数据库未清完时误报成功。改为逐项核对本人确认公钥、委托和授权。二审复现两台电脑都缺公钥时彼此阻止清理。允许逐台处理可核对的缺失，不补回其他公钥，额外或改写的行仍拒绝。等锁实验核对先完成的交回只有一份，禁用后才拿到作品锁的交回返回 401 且无记录。迟到响应不交付。
- `pnpm verify` 4,453 项通过、1 项跳过。PostgreSQL 16.13 的 CLI 测试 146 项通过，另以 Linux x64 安装包单跑原生进程专项通过。0047 空库及升级回退、1440 和 390 两种宽度引导、叠加预演 80 项通过。来宾验收给设置与双机清理留出时间，客户端和断网回收断言不变。Windows 另核对提交 CI。#543 引入挑战表时再联验旧挑战失效。本项不使用个人设备。

### 2026-12-22 | #543 本人确认延长当前委托，待 Windows 实机验收

- 接续 dev `a60a469`。原书目状态缺少授权编号。按已确认的[最小查询](../backend/api/m1-api-contract.md#作者活动与自动收回)只向登记设备返回原委托的核对信息。普通助手、回环和旧状态不增加字段。0048 以写作机的[锁后时钟](https://www.postgresql.org/docs/16/functions-datetime.html)在最后 5 分钟发出短时挑战。按原登记公钥核对 [Windows Hello](https://learn.microsoft.com/en-us/windows/apps/develop/security/windows-hello) 签名，消费、计时和回执同一事务。单书与书目都受原登录期限限制。
- 旧版五例返回 400。首审在隔离库使四次更新保留原值，[行数仍正常](https://www.postgresql.org/docs/16/sql-update.html)，旧实现误回 200。现在逐项回读字段，失败全部回退，恢复后原签名可成功一次。次审复现等待发送时取消或过期仍发确认，以及旧安装缺少原申请时未引导回网页。现已在发送前复核，无法本人验证只回原网页。自报已确认、调换委托、网页抢先、交接、禁用后清理前及等锁跨过截止均未延长。
- `pnpm verify` 4,461 项通过、1 项跳过。PostgreSQL 16.13 的 CLI 171 项通过，另用 Linux x64 原生包单跑跨进程专项通过。升级回退、独立密钥环和叠加预演 71 项通过。受控时钟以 10:55 确认、11:55 回执核对客户端，隔离签名和服务端微秒级回读另验。Windows 构建节点只核对接口加载和空输入退出。#544 接入本人提醒。真实 Windows 交互、本人确认与写作机联验未完成，保留 #543。

### 2026-12-22 | #534 在向导中勾选官方 Skill，待 Windows Antigravity 实机验收

- 接续 dev `a587b18`。按 [Antigravity 用户目录和调用说明](https://antigravity.google/docs/skills/)生成与登记程序绑定的 Skill。向导选 5 可安装或补装，明确显示固定路径、共享目录冲突和保留选项。离线检查只核对本机程序及文件，连接、重开后的自动发现、显式调用和网页授权另验。安装步骤见 [README](../../README.md)。
- 旧包选择 5 退出 1。首审复现持续空间不足导致无法重装或恢复，现保留原件到登记完成，用户另存内容也保留。次审复现模板升级无法认领原件、手工同文被误收，现核对入口和登记摘要。只补装 Skill 保留原委托，切换助手或目标后拒绝旧入口。
- `pnpm verify` 4,476 项通过、1 项跳过。Linux x64 两版临时安装，中文空格、冲突、缺少连接、同名文件、保留用户内容与卸载通过。原生 1.2.0 另连隔离 PostgreSQL 16.13 和专属密钥环，书目及单书同时有效时补装未请求委托。重启后仍能交稿及按原号查回。叠加预演 86 项通过。未接入 Windows Antigravity，真实自然语言、显式调用和闲聊对照待验，#534 保持开放。

### 2026-12-22 | #544 按原分享安排 Windows 提醒，待本人实机验收

- 接续 dev `e4a3917`。在[专用设备通道](../backend/api/m1-api-contract.md#作者活动与自动收回)核对最小状态，提醒不查材料、不续期。独立模式以[同用户短事务](https://www.sqlite.org/lang_transaction.html)和单独的进程锁协调多份授权，最后一份结束即退出。前台只沿原连接逐帧复核。没有登录启动项。窗口默认隐去书名，打开后重查，只有本人选继续才进入 #543。详见[使用说明](../../README.md#windows-上核对到期提醒)。
- 首审复现断网跨入最后 5 分钟漏提示、卡片切换时丢失关闭或锁屏，以及本人拒绝后唤醒又给出确认入口。现按原委托和截止点统一去重，取消动作可打断同一张卡片的等待。次审在旧任务取列表前后分别延期，原先都误删新记录。现按原快照更新和清理，交接期间退出、到期或网页延期均重新核对。前台先查书不再阻塞已完成的命令或重复请求。遇到[主程序被占用](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilew)保留同版依赖并提示。
- `pnpm verify` 4,506 项通过、1 项跳过。PostgreSQL 16.13 的 CLI 172 项含 Linux x64 1.2.0 原生程序，单书和书目用隔离测试签名区分回执确认和结果未知。两版 Linux 临时安装、独立密钥环、Node.js 26.15.1 的 26 项受控提醒及叠加预演 116 项通过。隔离窗体和托管测试不能替代真实 Windows 本人验证、休眠和重启。#544 保持开放。
- 升级复验更正。[首次 Windows 2025 运行](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50880545989/job/157050707207)中受控提醒和窗体通过，随后读取旧目录失败。曾据此推断旧程序仍在运行。[补测](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50886622349/job/157071844317)发现升级前没有占用。两套独立安装复现测试服务沿用了上一份登记，程序首行回错并退出。现在先核实本次入口、首帧配对结果及请求次数，收到错误首行就停止。另设卸载对照核对系统本身的行为。
- 当前 Windows 程序共用本版空文件上的[读锁](https://www.sqlite.org/lockingv3.html)，切换登记后才尝试独占。拿不到锁或早期提醒包无法核对时保留整版并提示。重审补测登记在取锁前变化、同名用户文件和异常占用文件。Node.js 26.15.1 双进程实测正常退出一个仍有保护，强制结束另一个即释放，未写入内容。Linux 两份真实安装验证切换成功后原前台不再发起请求。
- [Windows 2025 同机对照](https://github.com/lyty1997/Narrative-Maestro/actions/runs/50889681048/job/157082380402)确认错误首行不会触发升级。真实配对后升级，旧版完整保留，退出后释放。单独尝试删除运行中的程序，系统返回 `EPERM`。保留整版占用核对，以便动文件前就能判断，保护主程序和随后才加载的同版依赖。
- 同次跨机检查未收到提醒确认。在 Linux 虚拟机复现，客户端两次查到授权有效，宿主等 65 秒仍超时。来宾脚本的整行筛选漏了 `NM-REMINDER`。补入后 16 种状态都能转发，257 行附加内容等反例都被拦下。另将 Director 双答测试按实际主租约分开检查提交前忙、提交后原轮失效。连续 16 轮通过，全量数据库集成 961 项通过、3 项跳过。
- 前台只查 `status` 等待授权时，原先会漏掉生效后的单书提醒。单书生效后仍有 `state` 字段，书目没有。用隔离库原通道复现，单书只发普通查询，书目还会核对截止。现在按 `pending` 的值判断。两组都通过，初次提示只含截止，打开后再核对。分别移除待授权和错误结果保护，两组都能检出额外请求。Node.js 26.15.1 的提醒与续期 35 项通过。

### 2026-12-22 | #534 分开核对状态和历史中的待答问题

- [接话步骤](../backend/services/agent-tools-spec.md#355-官方-skill-发现)复验。旧指引在 `director history` 一行写了 `pending_turn_id`，按它取值拿不到问题编号。安装包现在明确区分 `auth status` 的编号与 `director history` 返回的 `pending_turn.turn_id`。逐项核对原轮、版本与材料后才接话。只读历史不会自动发起新问题。
- 首审核对授权开关、无待答和状态变化。两套 Linux x64 临时用户从旧包升级，一份更新官方原件并保留入口，另一份保留手工改写，卸载后也未改写。次审从网页提第二问，旧会话版本被拒，用原委托核对后答复，重启仍能按原号查回，截止不变。按[输入约定](../backend/api/m1-api-contract.md#15-入站字段边界zod-实现基线)，提问去掉首尾空白。答复和交稿的换行、空行与尾空格完整保留。实际 Windows Antigravity 发现与调用仍待验，#534 保持开放。

### 2026-12-22 | #526 隔离样书与本机 Codex 预验，待 Windows 双机联验

- 接续 dev `aad8b9b`。新增[两台电脑上的写作联验](../cross-cutting/cli-acceptance.md)。分开核对 Skill 发现、实际程序、设备登记、Windows Hello、到期提醒和网页回读。受信测试入口用同一设备上的三个独立委托，同名书跨作者、近名书同作者。先取甲再取乙，乙先交审阅，甲后交候选。接续问答、回读和交稿均未延长权限。
- 首审额外触发甲的作者活动，测试能识别误延。次审刻意在发送前裁掉尾空格，原测试比较了已经裁剪的帧，未能识别。改用独立原始输入后，两组均能发现差异。移除对照改动，PostgreSQL 16.13 上的 CLI 175 项通过，含 Linux x64 原生包。平移仅限测试授权，核对 10:50 只写乙、11:00 仅乙可用、11:50 到期或 11:46 用隔离签名延至 12:46，另验持续 125 分钟后原登录退出。
- 当前 Codex 经交互终端实际读取两轮随机线索，逐轮交候选和审阅，共四份按原号查回。Chrome 在 1440 和 390 两种宽度另验署名、重登、采纳和撤销，原件未改。隔离 API 的模型计划、调用和退出后子进程均为零。测试库、角色和组织已回收。尚无 Windows Antigravity 实际选用工具、本人验证和两台实机联验记录，#526 保持开放。
- 另在临时副本用已安装的 Linux 原生程序复验。两个窗口分别授权，两种宽度各有 40 个分次进程，换目录和重启专属密钥环后查回。换手后未选历史为空，原授权迟到写入被拒。当前 Codex 再以交互终端和新版独立入口读两轮新线索，24 个进程、四份交回。改稿后网页能逐字查看上一轮内容并标明依据已变。

### 2026-12-22 | 章节安排与正文写入的四项回归

- 发布和回退关闭重审时，旧实现先锁安排再写章，与侧栏保存反序。[并发测试](../../tests/db-integration/chapter-service.test.ts)按两种操作、是否复用、谁先持锁组合，旧版 8 例均出现 PostgreSQL `40P01`。首轮核对项目、章、安排的统一锁序，第二轮核对复用、草稿清理和同键重放。侧栏先保存时旧审核依据失效，保留稿件并返回 `review.intent_requires_review`。
- 确认关联不推进章节版本。旧版在模型返回前或 Git 写入后变更任一端，4 例均错误送审。作者确认采用[确认优先](../backend/api/m1-api-contract.md#75-chapters--draft--versions)。准备检查点与最终事务都复核两端，冲突暂停旧生成并返回 `rule.not_found`。首轮重现等锁期间丢失租约后仍成功，补查失权信号。第二轮重现未写 Git 却因已有检查点阻止手改，将检查移入准备事务。[回归](../../tests/db-integration/writer-generation-service.test.ts)覆盖两端、四个时点、同一对确认后改文和失权重领。Git 已写时保留失败事件的 SHA、检查点和用量，交 #37 对账。
- [旧结尾](../../tests/web/rules-workbench.test.ts)清空再输入会丢失 `ending_hook` 键。首轮用编辑起点确定原键，复核时检查删除、还原原文和保留其他字段。仅修原键后仍有 3 例换行被改写。[大纲](../../tests/web/outline-patch.test.ts)、细纲、要求和结尾共用编辑器的原文映射，首轮检查局部修改，第二轮检查混合换行、撤销和重做。Chromium 145 在 1220 和 390 像素宽度均通过真实输入及受控提交内容核对。
- 本地 `pnpm verify` 通过 4,374 项，跳过真实模型 1 项。仅读取本机测试所需配置运行隔离数据库脚本，PostgreSQL 16.13 通过 888 项，跳过 2 个子进程入口和 1 项专用集群连接上限测试。另在隔离副本中用真实 Gitea 和 PostgreSQL 复验发布、回退 8 例及 Writer 10 例，模型使用固定输出。回查 18 次隔离运行，临时库和角色无残留，测试组织查询均为 404。
- 交接时工作区仍基于 dev `faaf983`。远端 `6279aec` 与原工作区试合并有 18 个文件冲突，仅在隔离副本处理并通过类型检查、265 项数据库和 267 项相关单元及界面测试。正式同步仍需逐处保留双方改动。

### 2026-12-22 | 在 dev 新增的 37 笔提交上整合作者工作台与外部助手

- 经作者确认，整合原工作区全部 293 个文件，含 11 个新文件。以 `6279aec` 为起点，逐项核对 41 个双方改动的文件，解决其中 18 个冲突。远端已有的 5 份文档改动沿用新版，同时适配新拆分的配对预览、终端和授权验收脚本。
- 首轮检查发现配对预览和中文终端仍按旧入口工作，5 项测试失败。将原文核对、配对方式和未知回执的处理接入新版入口，保留交接、本人续期、按书计时和 JSONL 协议。相关测试 179 项通过。
- 第二轮跨模块复查覆盖同名书、跨卷关联、断线查回与重新开书。旧授权脚本仍在等改名前的按钮和保存提示，更新定位后，继续核对草稿回读、重放不续期、上报失败仍可保存及空闲收回。Chrome 在 1440 和 390 两种宽度通过手写、章节、创作流程、配对、书目、授权、历史和交稿等 9 组验收。
- 整合版通过 `pnpm verify`（4,564 项，未启用真实模型，跳过 1 项）、`pnpm test:integration`（336 项）和生产构建。真实 Valkey 通过 20 项。PostgreSQL 16.13 与 Gitea 隔离回归通过 998 项，跳过两个子进程入口、专用集群连接上限测试和独立原生包测试。最后一项使用本次 Linux 包单独运行通过。回读确认 17 轮临时库、角色和测试组织均已回收。
- Linux 原生客户端通过隔离安装、配对、跨进程交稿、升级和卸载测试。交接时保留 Windows 本人续期与双机实测的验收边界，见[实机步骤与记录表](../cross-cutting/cli-acceptance.md)。

### 2026-12-22 | 交稿、安排并发、历史和编辑入口的八项回归

| 路径 | 原反例与首轮审查 | 第二轮审查与交接 |
|---|---|---|
| [交稿](../../tests/integration/cli-session.test.ts) | 500 和部分 503 后能发出第二个操作号。原生和仓库前台统一在派发前记录原号，写入遇到 5xx、处理中或回执损坏只允许查原号 | Linux 安装包实测 500、503 均只发一次写入。另验错号、查无记录、原回执错签和授权失效。丢回执再换稿时，查回后才读材料，数据库仍只有原件 |
| [普通安排与确认关联](../../tests/db-integration/chapter-plan-link.test.ts) | 普通 PATCH 写规则后追加事件，经外键等作品，与正在确认关联的事务形成 PostgreSQL 死锁。改为先锁作品 | 让先行事务持有更新锁，等数据库报告另一事务阻塞再继续。最终只推进一次版本，迟到确认得到规则版本冲突 |
| [侧栏与安排页](../../packages/core/src/services/rule-service.ts) | 侧栏先锁规则再等大纲，安排页反序。两处均先固定归属，按节点编号锁大纲，最后由带版本条件的更新锁规则 | 助手混选材料时按编号也能先锁规则，实跑复现第三个死锁。统一大纲在先，回传顺序不变。复查侧栏与助手取材的竞争，另验发布、回退分别与侧栏保存的两种先后顺序 |
| [Director 历史](../../tests/db-integration/cli-history.test.ts) | 100 组合法问答单帧 4,383,945 字节。按完整封套和转义后的 UTF-8 字节从最新问答向前计数，游标取本页最早问题 | 原生回环客户端分两页逐字查回全部问答。另以 99 组恰好占 4 MiB，只改变 limit 的位数，多一字节时恰好少最旧一对。拒绝空页继续和游标原地重复 |
| [暂停章节](../../tests/web/editor-slot.test.ts) | 仅凭暂停就能打开空稿或已存稿，服务端遇到已准备输出会拒写。[工作台按需核对资格](../backend/api/m1-api-contract.md#102-通用读写与身份)与保存共用判据。缺证只读，交回编辑锁，不试写。主动选只读不取锁 | 已安全结束可手写，重开须重新核实。复核启动、冲突、生成面板和只读侧栏，移除仍建议直接写正文的提示。数据库对照原任务事件、旧版在册、读取结果和真实保存结果。未请求资格的响应保持原形 |
| [建章选安排](../../tests/web/chapter-create.test.ts) | 章号相同但已归属别章的安排仍能选。与关联页共用逐页归属读取，未核实、读取失败、已占用均禁选 | 核对第二页才有关联、选中后另一窗口抢先关联、请求失败后刷新。浏览器确认第 1 章的安排已归属第 18 章，仍可不选安排创建第 1 章 |
| [重复行换行](../../apps/web/src/features/workspace/textarea.ts) | 从 `甲\r\n甲\n乙` 删除首行误保留 CRLF。以浏览器输入前选区映射原文字节，删除首行和次行分别保留 LF 和 CRLF | 插入同文行再删原行，表面回到原文也要保留新行的 LF。复核撤销重做、旧结尾键和 Markdown 源码。浏览器实际删除大纲和细纲首行并核对保存响应 |
| [SSH 关闭](../../tests/scripts/ssh-lifecycle.test.ts) | 主动关闭时退出 255 与正常退出无法区分。等子进程关闭后单独报告异常退出和超时强制回收 | 受控时钟核实只强制回收一次且无遗留计时器。真实本机子进程返回完整内容后以 255 退出，原回执保留。未做双机 SSH 或 Windows 实测 |

锁序对照 [PostgreSQL 行锁及死锁说明](https://www.postgresql.org/docs/current/explicit-locking.html)，字节计数与回收分别对照 [Node.js Buffer](https://nodejs.org/api/buffer.html) 和 [子进程 close 事件](https://nodejs.org/api/child_process.html#event-close)。选区和输入事件参考 [MDN beforeinput](https://developer.mozilla.org/en-US/docs/Web/API/Element/beforeinput_event)。

- 跨模块复查用 Chrome 在 1440 和 390 两种宽度完成无模型手写流程，核对已保存原文、撤销重做、跨章重开、已占用安排和只读界面。暂停状态与资格否决由浏览器受控模拟，工作稿仍由服务读取。临时库已回收，隔离 API 退出时无残留派生进程。另枚举 9,882 组混合行尾、重复文字和非 BMP 字符的选区修改，核对未编辑的两端和文本框显示值。
- `pnpm verify` 通过 4,591 项，跳过 1 项真实模型测试。其中含本机回环的集成测试单独执行也通过 340 项。API 构建和独立 Web 副本的 Next.js 生产构建通过。
- PostgreSQL 与 Gitea 测试经 `scripts/test-db-runner.ts` 隔离执行，用 Node 按配置读取本地环境文件。一次复跑收到终止信号，回收后按文件分三批重新验证。77 个文件逐一对齐，无遗漏或重复，357、248 和 399 项共 1,004 项通过，各批次正常退出并回收资源。跳过 2 个审核子进程专用入口、1 个专用集群连接上限测试和 1 个需指定安装包的独立客户端测试。最后一项用本次 Linux 包另跑通过。
- Linux 原生包通过隔离安装、升级、卸载及独立交稿测试。SSH 用本机子进程管道和受控时钟核实，双机与 Windows 验收边界不变。

### 2026-12-22 | 审核与安排锁序、撤销留稿、候选写作和协作历史的八项回归

| 路径 | 旧反例与首轮复查 | 第二轮复查与交接 |
|---|---|---|
| [审核决定](../../tests/db-integration/chapter-review-decision-service.test.ts) | 事务持有作品更新锁时，审核决定已锁住章节，插入事件又等作品外键。统一先锁作品再锁章。 | 用 PostgreSQL 的 `pg_blocking_pids` 确认等待，用 `FOR UPDATE SKIP LOCKED` 核实第二把锁可取。审核决定、[自动审核写回](../../tests/db-integration/reviewer-service.test.ts)和 [Writer 失败暂停](../../tests/db-integration/writer-generation-service.test.ts)均从取到 0 行变为 1 行，放行后核对各自终态。 |
| [撤销采纳](../../tests/db-integration/draft-adoption.test.ts) | 从非空稿局部采纳，撤销后继续写，旧实现找不到被替换的完整稿。锁内按作者、本章、采纳结果版本及原件全文核对，先留稿再恢复。 | 普通手改不额外留稿。注入留稿后异常，正文、采纳记录和历史一起回滚，重试成功。沿用原 PATCH，手工逐字改回同一份原稿也保全被换下的稿。 |
| [停机](../../tests/helpers/dev_manager_probe.py) | 挂起 HTTP 后向真实服务入口发终止信号，原先等到超时才关写作协调器。现在排空请求前已取消，容器关闭时等待退出。 | [行锁竞争](../../tests/db-integration/writing-execution.test.ts)另复现停机后才认领，任务从排队变为第 1 代运行中。取得短租约和写入认领结果前复核停机，保留原队列给下一进程。 |
| [选段取材的起草](../../tests/web/draft-proposals.test.ts) | 显式起草和自动判定起草都把取材段当替换目标，整章对比后仍返回 409。前后端按实际动作判断，只有改写绑定原选段。 | 两类起草经对比后整章采纳返回 201，未对比仍拒绝。续写只插入章末，改写限制原选段，保留表情和换行。 |
| [取材范围](../../tests/web/chapter-director.test.ts) | “只讨论”、起草和接写从选段面板发出整章请求。四个动作都读当前选区，空选区不发送。 | 明确切换后显示整章和关联安排，需再次操作才会发送。浏览器选中前三个字后点“只讨论”，核对实际请求为选段及对应边界。 |
| [取消取材](../../tests/db-integration/writing-read.test.ts) | 读取当前正式稿时取消，原先仍请求三份前情。执行信号贯穿 Director、Writer、章节版本及 Gitea，两路文件与提交历史都接收取消。 | 取消后读取次数从 4 次降至 1 次。单份前情失败时取消其它请求，等延迟读取结束才释放租约，保留最初错误且无模型调用。[版本读取](../../tests/integration/chapter-version-read.test.ts)核对两路均退出。 |
| [分次中文命令](../../tests/scripts/native-independent.test.ts) | 书目有无下一页输出相同，问答要求提供未显示的游标。列书、搜索和历史都显示相应命令及原游标。 | 从实际输出提取游标，通过单行标准输入交给同一命令，核对委托编号与搜索词。末页无提示，前台模式仍使用原翻页操作。 |
| [旧回答署名](../../tests/db-integration/cli-history.test.ts) | 关闭协作后作者拿不到历史来源，旧回答显示成 Director。作者只读来源独立于新授权开关，未登录、跨作者、外部读取和授权入口继续受限。 | [真实页面与查询缓存](../../tests/web/director-chat-integration.test.ts)复现发送核对先于首读时仍丢署名。主会话两条入口明确使用带来源的分页，章节会话仍按原协议读取。 |

跨模块用本地 Chrome 在 1440 和 390 两种宽度核对。选段讨论后再整章接写、重登撤销并继续采纳，逐一读回第 5、3、2 版原稿，确认第 3 版仍是“门钟后”。双窗口迟到的采纳返回 409。外部协作开启时分别核对 58 组问答、五种署名、翻页、撤权及更换助手。关闭开关后同一位作者的署名由实库接口和 React 视图分别验证。

锁序对照 [PostgreSQL 行锁与死锁](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS)，取消和等待对照 [Node.js AbortSignal.any](https://nodejs.org/api/globals.html#static-method-abortsignalanysignals) 与 [Promise.allSettled](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled)。数据库与浏览器运行器用 Node 按数据读取本地配置，模型使用模拟响应。

- PostgreSQL 与 Gitea 全套通过 1,012 项，跳过 4 项。补入留稿失败和等锁停机反例并修复认领后，复跑相关 8 个文件通过 230 项，跳过 2 个审核子进程入口。两轮有重叠，专用数据库和浏览器临时库均已回收。
- 独立运行 `pnpm test:integration` 通过 341 项，含 CLI 回环会话。真实 Valkey 的章节与写作租约测试通过 8 项。阶段切换夹具更新后 21 项通过，包含未答消息、结果未知和显式推进。
- 一次全量运行收到终止信号。最终 `VITEST_MAX_WORKERS=6 pnpm verify` 正常退出，4,605 项通过，跳过 1 项需真实密钥的 DeepSeek 测试。数据库套件另两个条件项为专用集群连接上限和独立原生构建包验收，本次未启用。未在真实跨机环境验收。

### 2026-12-27 | 章节取材、工作稿历史、外部提问和独立命令取消

首轮核对复现了五项偏差。无选段委托固定读本章，大写会话在 PATCH 和数据库回读后生成不同原件，外部输入和重试身份随视图销毁，旧问题误报待答，独立命令在满管道上收到 SIGTERM 后仍需强制回收。

- 本章委托默认参考本书，可显式改用本章或选段。选段丢失时阻止发送。倒序批准并逆序取回前文，核对 Director 与 Writer 实际收到的材料范围和阅读顺序。
- 工作稿在生成原件时统一会话 UUID 写法。旧快照只对会话字段作大小写等价比较，保留原始记录。交错处理大纲、章节安排和工作稿，覆盖主动留稿、丢弃和跨日保存。
- 外部提问与站内草稿共用登录会话内存，按作品、原授权保存输入，发送前记录请求身份。重挂载时只在本人选择核对后使用新请求信号重放原操作。只有会话版本匹配才显示等待。
- 独立命令复用前台输出管道，取消或写失败后不再补写。Linux 子进程覆盖正常输出和错误输出被堵住时的 SIGINT、SIGTERM。

二轮交叉检查补入旧版混合大小写、不同会话与正文冲突、发送中切页交接、迟到回执、主动清空和版本错位。Firefox 使用合成数据核对 375 和 940 像素视口。全量门禁通过 4,616 项，跳过真实模型测试 1 项。追加用例后定向复跑 9 个文件通过 180 项，计数有重叠。独立 PostgreSQL 库及 Valkey 回归 4 个文件共 79 项通过。未验证 Windows 原生管道或实机跨机链路。

核对依据包括 [PostgreSQL UUID 输入与输出](https://www.postgresql.org/docs/current/datatype-uuid.html)、[React 组件状态的保留与重置](https://react.dev/learn/preserving-and-resetting-state) 和 [Node.js 信号事件](https://nodejs.org/api/process.html#process_signal_events)。

### 2026-12-27 | Writer 改绑重领、取材取消、前台输出和续期提醒

四项故障都发生在异步操作交接时。首轮按原操作身份核实，二轮调换故障与其他业务的先后顺序，检查调用方看到的结果、持久化证据和资源回收。

| 路径 | 首轮反例与处理 | 二轮组合核对 |
| --- | --- | --- |
| [Writer 同键恢复](../../tests/db-integration/writer-generation-service.test.ts) | 原安排改给别章或原章另选安排后，四组恢复都提前返回 404。先核对任务起点、原章、Git 和用量，持锁复核归属。冲突按原键重放失败，暂停原章，已核实的 SHA 只入失败审计。 | 在 Git 核验前和核验中确认关联，交叉覆盖正在生成和已经暂停。其他任务的提交返回 409。写 Git 前临时失败、暂停、再改绑时曾因重复记录失败导致手改返回 422。保留原暂停依据，仅有新核实的提交才补记 SHA，手改恢复为 200。 |
| [多章取材](../../tests/db-integration/cli-context.test.ts) | 回环 HTTP、会话帧和 [Unix 套接字](../../tests/db-integration/cli-transport.test.ts) 断开后，文件读取收不到取消。连接、请求期限和服务关闭共同约束一次取材，取消在途 Git，停止后续读取和复核，关闭时等待在途任务结束。 | 混合大纲、安排、工作稿和正式版，顺序、逆序及正文放最后逐项比对。另验读到第二章才超时、撤权与 Git 失败交错、同授权重读、重复关闭。真实开发进程的停机夹具同时等待写作与取材取消。 |
| [前台交付](../../tests/integration/cli-transport.test.ts) | 首帧写入 `/dev/full`、交稿后读端退出都曾返回 0。共享输出器保留写入失败原因，失败返回 1，不补写、不重投。 | [原生入口](../../tests/scripts/native-independent.test.ts) 复核满设备、堵塞管道和主动退出，核对进程状态及诊断输出。 |
| [续期提醒](../../tests/scripts/native-reminder-index.test.ts) | 失联跨过旧截止后再次核实授权，70 秒内仍无复核。回收结束的任务和定时器，按在线核实的截止重新调度。 | 旧截止前 500 毫秒也能复现。补测截止当时、之后 2 秒、重复查询、待确认和失败，核对按截止去重、复用原连接和退出后定时器归零。 |

实现前对照 [PostgreSQL 行锁](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS) 和 [Node.js 可写流](https://nodejs.org/docs/latest-v22.x/api/stream.html#writablewritechunk-encoding-callback)。隔离实库采用模拟 Git 与模型，Windows 提醒采用受控时钟及模拟连接，未操作真实跨机环境。

Linux、Node 22.22.0 下，首轮全量检查发现开发进程夹具缺少取材关闭方法。补齐并增加排空前取消断言后，单独复跑和最终 `VITEST_MAX_WORKERS=6 pnpm verify` 均通过。全量通过 4,623 项，跳过真实 DeepSeek 测试 1 项。另用独立 PostgreSQL 与 Valkey 运行 24 个不同文件，Writer 与手改 180 项、取材与连接 49 项、授权与材料交叉回归 98 项共 327 项通过。三组均已回收测试专属资源。

推送后 [CI 依赖审计](https://github.com/lyty1997/Narrative-Maestro/actions/runs/52127641336) 报告 [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877)。只更新 commitlint 间接依赖 es-toolkit 至 1.54.0。冻结安装、依赖树核对及两笔修复提交的 commitlint 校验通过。

### 2026-12-23 | #348 Windows x64 客户端与 Linux 构建对照

- 两端基线 `b370eae`。Windows 11 x64 用校验过的 Node.js 26.15.1、.NET Framework 编译器和系统 tar 生成 1.3.0 测试包。安装器、客户端和两项组件均随包交付。在仓库外中文空格路径分别用直接进程、cmd.exe 和 PowerShell 验证诊断与回环配对。另用两版临时包验证升级、卸载、被改写文件保留和错误平台拒绝。
- 首轮复核发现 Windows 不能直接启动 `pnpm.cmd`，且向子进程发 SIGINT 会强制结束，旧测试有 12 项失败。Windows 测试改用相同 Node 入口，区分正常退出与强制终止，两者都要观测到套接字关闭。文档检查对 CRLF 标题和反斜杠路径误报 382 项，统一解析后 42 份通过，夹具里故意保留的失效章节仍能报错。
- 二轮复核在工作目录放同名程序，核对登记入口、UTF-8 逐行协议及入口替换后旧连接退出。Windows 原生和 CLI 传输定向测试 117 项通过，4 项按平台跳过。只改临时用户目录时，Codex 未发现同目录的两份测试技能。把隔离的 `CODEX_HOME` 指向安装生成的 `.agents` 后，`skills/list` 安装前、后、卸载后分别命中 0、1、0 条。按实际发现的 Skill 核对摘要并调用版本、诊断、目标列表和前台配对。未用个人凭据、第三方模型或真实作品。
- Linux 隔离副本默认构建生成 Linux 包，原脚本拒绝额外目标参数。用仓库 `bundleSea`、`seaConfig` 和 Node 的 `executable` 配置分步生成 Windows 客户端、安装器，Mono 6.8 编译两项组件。两包均在 Windows 回读通过。1.3.0 原生包 SHA-256 为 `a8e3bef2450d253eb118d626798cd3d60301b30fbbc5cd5007d519a00ec82d5c`，交叉包为 `4ebda9b7957e2fc0685cb9db1194b5cebf3b2b83aea5b79f9dd6fd3f81ea0033`。两包独立安装后，从隔离 Codex 发现的入口完成两轮问答、三类交回和卸载。空输入时凭据组件退出 22，提醒组件退出 0。统一构建参数、默认用户目录发现和 #526 实机验收仍待确认。
- 两包还分别安装隔离的 Antigravity 入口，按专属 Skill 登记核对后，由验收进程跑通前台回环、两轮问答和交回。未启动真实助手。Windows 类型检查和改动文件 ESLint、Prettier 通过。Linux 在基线上叠加三份验收代码，`pnpm verify` 通过，4,565 项通过，跳过 1 项 DeepSeek smoke。

### 2026-12-23 | #348 交叉构建参数与共享安装设计评审

- 已确认的构建参数为 `--target=win32-x64`。旧脚本在参数检查处失败。现由构建端选择文件名、组件和清单，安装器及运行时继续按本机验证。Linux x64 用同版官方 Windows 运行时和 Mono，Windows 原生构建保留系统编译器。两端测试包均为 1.3.1，仍沿用单入口安装模型。
- 首轮复核在 Linux 对比默认构建、显式目标、非法目标和缺少 mcs。前两种分别生成 Linux 与 Windows 包，后两种停止。交叉包不含管理组件或中间文件。二轮在 Windows 回读两份包，逐个核对四个 x64 PE、文件清单、安装器内的清单摘要和客户端内的两个组件摘要。安装器通过清单核对提醒组件，不要求再内置独立提醒摘要。Windows 原生及传输定向回归 119 项通过、4 项跳过，类型和相关 lint 通过。
- 作者要求先改[共享安装设计](../backend/services/agent-tools-spec.md#351-安装一次各入口分别验证)。原设备申请允许 1 至 4 个入口，客户端只生成并接受一个。Codex 与通用助手共用同一目录，不能用单个文件确定身份。草案拆开程序、发现文件、设备、助手绑定与委托，列明旧登记迁移、通用入口、本人核对、逐条署名及同书换手的反例。待确认后方可实现。
- 已停止旧方案的临时服务，保留隔离数据和作者已有安装。未替换同名 Skill，未通过第三方助手发送测试对话，未做 1.3.1 实机部署、本人核对和跨机业务联验。
- Linux 隔离副本首次验证 4,566 项通过、1 项失败、1 项跳过。Windows 工作树直接传输的 README 带 CRLF，示例提取测试只匹配 LF。按 Git 中的规范内容应用同一补丁并核对对象摘要，相关 20 项通过，完整 `pnpm verify` 4,567 项通过、0 失败、1 项跳过。构建与测试源码未变。

### 2026-12-23 | #348 有效委托期间无感调用

- 作者确认[无感调用](../backend/services/agent-tools-spec.md#有效委托期间无感调用)为硬性产品条件。共享安装、来源隔离、旧版迁移及[实机验收方案](../cross-cutting/cli-acceptance.md#有效委托期间无感调用)待确认。本轮仅改文档。
- 首轮对照发现旧草案允许每条命令由本人确认，不能满足跨进程续写。改为按原宿主绑定自动核验，来源不明即停。二轮核对重启、同类助手、回执及提醒的权限，补充同用户错绑拒绝和提醒最小权限。均为设计推演，未做实机验证。
- 设计确认后首先核实 Windows Antigravity 实际通道能否同时做到跨进程无额外交互和助手隔离。若缺证据，#348 不能验收。保留已有安装，暂停部署。

### 2026-12-23 | #348 已确认设计，先建立两台电脑的连接

- 作者确认共享安装和无感调用方案，指定先启动隔离写作机和 Windows 客户端，连接成功再由本人操作 Antigravity。实施计划第 0 步未完成。当前会话没有主动压缩接口，以下为交接记录。
- 首轮使用 Windows 默认临时目录，7 组中 24 项失败。只把 TEMP 和 TMP 指向同一目录的长路径即 70 项全过。登记校验按规范路径回读，测试却直接写入短路径。修正回环会话、原生分次及续期夹具。二轮扩至原生包与 Skill，另有 11 项同源失败。相同修正后在原始短路径下 13 组 138 项通过，3 项按平台跳过。生产登记校验、短路径专门对照与已安装程序未调整。改动测试文件 ESLint、Prettier 和项目类型检查通过。
- 远端指定会话在隔离副本验证原生续期、委托、设备、交接、署名和分次运行，11 组 50 项通过。Linux 1.3.1 使用专用临时密钥环，临时库和角色清理完成。随后按作者要求重新启动仅回环的模拟写作服务，核对登录页 200、API 健康和两本虚构样书。服务保留供本次联调。
- Windows 现有 1.3.0 的版本及离线诊断退出 0。Codex 发起诊断仍显示登记的 Antigravity，不能证明实际来源。独立[环境检查](../../scripts/native-check/HostContextCheck.cs)在 Codex 沙箱和普通 Windows 各启动两次，AppContainer 标志分别为有、无，均无包身份。非法参数退出 2。未把这些标志当成身份。尚未取得真实宿主调用及跨进程隔离证据。
- Windows 向导生成一份不含 Hello 的普通连接申请，仅传公开申请，两端 SHA-256 相同。Linux 管理包四项校验通过，远程调用检查按设计被拒绝。等待本人在写作机控制台准备专用账号，再重启隔离 API、核对设备申请、答复并测试连接。未授予作品权限、未部署共享安装或迁移旧版。
- 本人在 Linux 控制台完成 PREPARE 后，原进程尚未加载新登记，专用套接字不存在。指定会话核验原进程归属后只重启隔离 API。新进程已加载登记并监听专用套接字，属主及权限核对通过，网页、代理和 API 健康。设备仍须由本人在本机核对公开申请并批准，不能以服务就绪替代设备激活。
- 作者要求按 GitHub CLI 体验简化连接。已退出等待导入答复的 Windows 向导，未切换目标。新增[设备登录提案](../backend/services/agent-tools-spec.md#用-auth-登录写作机)，区分首次设备登记与各助手的作品委托。当前程序仍需旧流程，未实现新命令、开放新入口或更改 SSH。待作者确认。

### 2026-12-23 | #348 设备码登录与实机联调

- 作者确认设备码登录、Bonjour、OPAQUE、JWE 和 Linux 本机登记组件。网页的开启和取消受原登录、来源及 CSRF 保护，查询不返回短码。受限登记只接收服务账号经 Unix 套接字交来的设备申请。普通服务仍以原用户运行，业务端口保持回环。当前联调版管理员须在本机保持 `maestro-writer pairing` 进程运行。兼容构建绑定已核对的上一版 gate 摘要，原 SSH 配置不变。
- 首轮审查覆盖弱网和安装。Linux 的英文进程探针在中文环境有 7 项失败，固定测试语言后同一文件 36 项通过。Linux 隔离副本首次完整验证 4578 项通过，1 项跳过。下载固定 Windows 运行时出现三次超时，延长单次等待后交叉构建成功，归档校验及 Windows 回读版本通过。Windows 安装预览未登记用户 PATH，查明 PowerShell 输入对象错误，修正后在安装目录外核对成功。Windows 在原目录升级至 1.3.3，旧 Skill 备份摘要已核对，当前 Skill 和已登记路径相符。
- 二轮审查覆盖激活回执、并发登录失效与入口归属。首次登录暂存公开答复，重试只核对原申请。模拟错码、中断均未触发登记。已激活设备重复确认未再次写入，原登录失效不能激活。网页测试覆盖打开设置不出码、显式开启和取消携带 CSRF、取消后隐藏短码。Windows 六组 78 项通过，1 项平台跳过，另有网页交互 1 项通过。
- 指定会话在隔离环境备份、更新并重启模拟服务，登录页和健康检查返回 200，匿名直连和网页代理的设备配对请求均返回 401 和 no-store。已确认受限连接与登记套接字就绪。当前等待本人在两端完成首次配对。尚无宿主绑定证据，临时禁止通过共享设备申请或恢复作品委托。发现与设备连接、跨进程隔离及授权须分开验收。这里只记录交接摘要，未主动执行上下文压缩。
- 1.3.3 原生构建和 Linux 交叉构建在 Windows 回读版本均通过。Linux 再次全量验证通过 4582 项，按平台跳过 1 项。本人首次实机尝试未发现写作机，手填后失败。窗口开放时服务已监听，助手机对页面指定端口连接超时，SSH 正常。未产生新申请和设备。UFW 已启用，实际拦截原因待验证。Linux 回环保持接口、协议、发现时序相同，仅将接收地址由单播改为 mDNS 组播，标准库和 Bonjour 两个对照均从 0 次变为 1 次。已调整发现绑定和客户端分步提示。增量 ESLint 和 3 组 13 项测试通过。网络实测和设备激活尚未通过。
- 作者要求联调端口固定。指定会话先应用 Bonjour 修复，再将 TCP 端口固定为 43627。两次均已备份，仅重启隔离 API，复核网页、健康和两个受限套接字，确认开窗前未监听。未自动修改防火墙。端口变更后 ESLint 和 2 组 7 项测试通过，等待实机重试。
- 第二次实机配对时独立 Windows 发现探测找到一个正确端点。本人报告已通过手填固定地址连接，本次不计打包客户端自动发现通过。Windows 1.3.3 另起进程在安装目录外再次执行 `auth`，零输码，退出 0。客户端核实 4 类入口、4 个独立编号。远端指定会话只读复核新增和激活设备各 1，委托会话、书目授权、作品授权、模型用量及配额记录均为 0，配对端口已关闭。等待真实 Antigravity 的自然命中与独立进程实测。
- 在专用端口已关闭且未开始作品协作时，指定会话重启隔离写作 API。已激活设备仍为 1，书目和作品授权仍为 0。在 Windows 临时目录另起进程运行 `auth`，无须输码，退出 0，登记文件摘要未变化。这项证据只证明跨进程复用设备连接。
- Antigravity 第 1 轮由本人操作并回报。按用户级官方 Skill 登记路径，两次独立终端调用分别返回 `Narrative Maestro 1.3.3 v2` 和离线诊断。登记入口为 Antigravity，Skill 一致，写作机已指定。未登录、未申请授权、未读稿。是否自动选中 Skill 及逐次命令审批情况未报告。诊断读取安装登记，仍缺调用宿主的独立证明。第 2 轮前再次核对检查程序摘要，Codex 沙箱两次执行均为 `app_container=yes package_identity=no`，退出 0。等待 Antigravity 对照。
- Antigravity 第 2 轮在写作工作区对工作区外检查程序发起两次调用。本人回报 PowerShell 两次均返回 1 并报 `UnauthorizedAccessException`，没有进程标志输出，按「启动被拦截、两项均未知」记录。Codex 也出现初始化驱动器的警告，但能执行同一程序，不能将该警告单独归因于启动失败。准备了仅含同一检查程序的隔离测试目录，摘要与原件一致，Codex 在目录内两次独立运行均为 `app_container=yes package_identity=no`，退出 0。未改变权限、信任或安装登记。该对照仅用于区分运行环境，不证明助手身份。
- Antigravity 第 3 轮由本人在隔离测试目录执行。两次独立调用均为 `app_container=yes package_identity=no`，退出 0。初始化驱动器警告仍出现，故不能由该警告推断程序运行失败。相同检查程序在 Codex 沙箱所得两项值完全相同。第 2、3 轮的目录和运行上下文不同，未单独证明拒绝原因。两项标志无法区分助手，也不能说明二者使用同一沙箱配置。第 0 步仍缺跨进程、重启后原宿主绑定和异助手拒绝的证据。未申请或恢复委托。

### #348 Windows 沙箱配置离线对照（第 4 轮准备）

- 按[已确认的试验](../cross-cutting/cli-acceptance.md#对照-windows-沙箱配置的稳定性历史)新增 [HostProfileCheck.cs](../../scripts/native-check/HostProfileCheck.cs)。在原隔离目录保留旧程序，新程序使用 .NET Framework x64 编译，警告视为错误。Codex 工作区为仓库，当前目录为隔离子目录，Antigravity 以该子目录为工作区。两者范围不同。
- 首轮审查核对查询范围、缓冲区边界、输出及失败路径。只取当前进程的 AppContainer 状态和配置标识，校验返回长度、指针和 SID 后在内存中计算临时标签，退出前清空查询区。分别去掉试验资源、将其缩为两字节，均返回未知并退出 1。额外参数退出 2。三者都没有标签。未实测新程序的拒绝查询及无容器分支。
- 第二轮审查核对对照条件与安装边界。Codex 默认沙箱在同一目录独立调用四次，前两次各启动一次，后两次各连续启动两次，六次均退出 0。两组内部均相同，四次工具调用之间均不同。原程序两次仍报有容器、无包身份。固定一次调用，按原构建、另一随机值构建、原构建的顺序启动，仅首尾标签相同。试验程序摘要未变化，未引入产品构建、安装或业务路径。
- 反例已排除用这一配置单独识别跨调用的 Codex。未验证助手之间的权限隔离。待本人在 Antigravity 中做同一对照，两个宿主完全重启后复测同一文件。未调整沙箱、申请或恢复委托，未连接写作机或读取作品。第 0 步仍未通过。

### #348 按书隔离的需求调整

- 作者明确调用助手不影响权限判断。已在[工具规范](../backend/services/agent-tools-spec.md#按书共享委托与租户隔离)记录拟替代行为。暂停宿主配置对照，不消耗第 4、5 轮。未改授权代码或已批准的权限。
- 首轮对照旧契约，换助手继续同一本书与旧版交接、核验署名及凭据隔离要求冲突。二轮核对两本书同时授权的反例，区分禁止甲书委托跨书和允许同一设备主动选择乙书自己的委托。待核对设备共享范围后同步各契约和验收项。

### #348 自建与 SaaS 共用的租户和单书边界

- 已按作者确认的方向更新[工具规范](../backend/services/agent-tools-spec.md#按书共享委托与租户隔离)、接口、存储、事务、安全、网页和[实施顺序](../implementation-plan.md#348-m1-增补验收)。停止旧宿主标识试验，换助手继续同书是正常路径。跨书混用、切换账号夹带原回执、旧版授权自动共享均须拒绝。
- 首轮文档审查核对安装、登录、同书替换及提醒。修正原先仍以核验助手身份为前置的路线和续期说明。第二轮按同设备不同账号、同租户双书、不同租户同名书和并发确认复核，补充独立登记、原登录有效性、迟到结果隔离及旧版协议边界。这里只完成设计审查，[实机及租户对照](../cross-cutting/cli-acceptance.md#多租户隔离对照)待实现后执行。
- 交接以本节为准。已核对 #348 任务说明。建议保留 v2 设备配对，新增 v3 分次业务，旧专属授权重新批准，待确认后实施。公开 SaaS 登录、团队管理及计费另验。仅调整文档，未改运行代码、迁移或设备状态。本次未主动压缩上下文。

### #348 · MCP 主入口与 M1 边界评审稿

- 本轮仅改设计文档。核对本地与远端 dev b370eae、main 87a029c 一致，保留既有 v2、v3 在途代码及无关未跟踪技能。GitHub #72、#348、#526 等只读核对。旧版 CLI 实测、v3 临时环境和构建均不能作为 MCP 成功证据。未改个人安装、写作机、数据库或 GitHub 任务。
- 交接从[规划和直接依赖](../implementation-plan.md#子任务-dag)开始。确认前暂停实施。共 10 个已有编号和 19 个拟新增叶子，全部汇入 #526。沿用 v2 设备配对、v3 受限业务。新增 [MCP 工具](../backend/api/m1-api-contract.md#外部写作工具契约)、[角色分工](../backend/services/agent-tools-spec.md#mcp-主入口与角色分工)、任务与上下文、外部润色、章节图谱核对。#336 的完整 AGE 与跨来源验收仍属 M2。
- 首轮文档审查以旧 CLI 通过但无 MCP、宿主无法隔离子代理和定稿后误用旧稿意见为反例。纠正原先不要求 MCP 的说明，单助手对照不得抵扣真实分工，补充正文和候选分开决定。跨树依赖定位到 #372、#373、#396，保留 #408 原模型前置。
- 第二轮按无读图权预检、撤权后迟到、跨书游标、同文异版、任务取消与交回竞争核对，收紧候选反馈、来源链、回执和角色结果回读。检查新增导航锚点、节点唯一性、拓扑顺序和 #526 反向可达性，29 项全部覆盖。未主动压缩上下文，以本记录交接。后续按[实机验收](../cross-cutting/cli-acceptance.md#mcp-主入口验收)单独留证。

### #348 · Reviewer 同书独占与三阶段交付修订稿

- 本节取代上一版的数量、顺序和验收门槛。仅修订文档。复核 dev b370eae、main 87a029c 与远端对应分支一致。[三次可安装交付与 DAG](../implementation-plan.md#三次可安装交付)含 39 项，10 项沿用原编号、29 项拟新增。M1a 16 项，M1b 17 项，M1c 6 项。M05 真实双宿主门槛不能留到 #526。旧版本和模拟宿主结果不得抵扣。
- 首轮审查沿 [Reviewer](../backend/agents/reviewer-spec.md#同书独占审核)、自动请求及文本装配路径核对。旧版允许先发文字审核，现要求先生成同稿完整候选与冻结差异，服务端串行取得作品执行权，结束后 Director 才能汇总。自助定稿和本人编辑保留。站内自动请求缺分析授权时等待，不擅自启用外部助手。外部执行占用上限 15 分钟为待确认建议。
- 第二轮从反向竞争、旧代次迟到、内容相同但版本不同、合法空增量与缺段、同书双宿主及操作日志复核。现有 journal.ts:58 在前一笔失联时也拦另一回执。J01 改按原操作和依赖恢复的设计独立于审核独占。受限直调无证据时关闭，最少转交也要验证隔离。实机仍限虚构样书、作者操作、累计八轮且不加费。
- 静态核对 DAG 唯一性、拓扑、三次签收的前置闭包分别为 16、33、39 项，工具名称去重 27 个。未主动执行上下文压缩，以此摘要交接。未实现、未实测、未修改线上任务或设备。确认后再按边界推进。

### #348 · 外部角色执行不限时

- 作者确认取消上一版 15 分钟建议。外部角色无执行时限或心跳要求。[作品级审核互斥](../backend/data/repository-and-transaction-contract.md#作品级审核互斥)保留原委托、登录和输入版本校验。本人续期不换执行代次，运行不自动续权。
- 首轮复核移除任务接口、存储和网页倒计时，第二轮核对[长任务、失联、作者停止与授权到期](../cross-cutting/cli-acceptance.md#独占审核与操作恢复反例)。DAG 仍为 39 项、工具共 27 个。仅改文档，不改部署和 GitHub，尚未实测。未主动压缩上下文。

### #348 · 已确认设计及 M1a 联调

- [#72](https://github.com/lyty1997/Narrative-Maestro/issues/72) 和 [#348](https://github.com/lyty1997/Narrative-Maestro/issues/348) 已按修订版同步，原生父子关系和阻塞关系已逐项读回。[DAG](../implementation-plan.md#子任务-dag) 的 39 项、63 条直接依赖一致。29 个新叶子为 #546–#574，保留额外 20 个既有基线。不重开或关闭旧任务。
- Linux 隔离服务先备份、演练恢复，再迁移 0049、重启 API/Web。61 项数据库和临时套接字测试通过，原两书不用于模型测试。Windows 工作树基于 dev b370eae，以下为未发布工作区记录。未手动压缩上下文，以分项交接说明恢复点。
- [#546](https://github.com/lyty1997/Narrative-Maestro/issues/546) 固定 M1a 清单与两代协议。首轮发现已协商的现代连接接受后续未知版本，增加逐帧核验。二轮以重复成员、未知键、未知版本与错误脱敏复核。`pnpm exec vitest run tests/scripts/native-mcp.test.ts` 两代通过。Linux 原生与两份 Windows 1.4.2 独立包都从实际进程取得 11 个工具。交接 #548 仅按清单映射 v3，不透传宿主帧。
- [#547](https://github.com/lyty1997/Narrative-Maestro/issues/547) 原实现用同一 outstanding 拦截独立读取及另一回执。首轮改为按原委托、操作号、请求摘要和业务目标登记，第二轮补分页与旧记录缺失反例。`pnpm exec vitest run tests/scripts/native-independent.test.ts` 15 项通过，覆盖相同操作查回、异参拒绝、换委托拒绝、不同稿件独立与 51 项分页。真实双宿主断线查回仍待 #551。
- [#548](https://github.com/lyty1997/Narrative-Maestro/issues/548) 已接入官方 TypeScript SDK 和 `narrative-maestro mcp`。首轮核对工具输入、固定动作及预选作品，二轮核对错误脱敏、授权前拒绝、退出清理。Windows 1.4.2 两个独立进程与 Codex app-server 分别发现 11 项，未获权样书的 status 返回 cli.grant_invalid。尚未验证真实授权后的写入及回执，保留开放。
- [#549](https://github.com/lyty1997/Narrative-Maestro/issues/549) 首轮 1.4.1 在两个系统实际启动时暴露 jsonc-parser UMD 动态 require，换静态 ESM 后复测。二轮 1.4.2 Linux 原生安装及 Windows 原生、Linux --target=win32-x64 两份包在 Windows 含中文空格目录安装、doctor、双协议发现与未授权拒绝通过。Windows 原有 1.3.3 按清单备份并原地升级。三包 SHA-256 分别为 6d527095452564a97926152757349d8340a272c2096c282d3b5fda68dabf8bda、a1f9dc6a855e6e5f1e0715236b525be9e62dcdd5411c98fbe1c594dbda9a4fff、d6319bf60e4de53954dc4511e7a9eb546d704ac80fcc4fac500656b100e51250。旧设备归属不可推断，完整迁移与回退验收保留。
- [#550](https://github.com/lyty1997/Narrative-Maestro/issues/550) 首轮试装发现 TOML 无原型记录与空白 Antigravity 配置的兼容问题，按完整键值比对并仅允许零字节初始化。二轮用临时配置核对失败回退、同名冲突、并发改动、升级和移除，`tests/scripts/native-mcp-hosts.test.ts` 通过。Windows 已实际登记同一个 1.4.2 EXE，参数仅 mcp。Codex 读取登记和实际发现 11 工具通过。Antigravity 自然发现仍待作者实测。
- [#551](https://github.com/lyty1997/Narrative-Maestro/issues/551) 第一阶段基线。Windows 1.4.2 已登记两个宿主，官方 Skill 暂存于搜索路径以外。Codex app-server 从仓库外通过 mcpServerStatus/list 返回 11 项，经 mcpServer/tool/call 对未分享样书调用 maestro_status 得 cli.grant_invalid。未发起模型轮次。Linux 隔离库已做备份恢复演练和 0049 迁移，专用虚构样书已创建。等待本人核对旧设备归属和单书分享。未验证正向跨宿主调用、系统重启、额外审批次数与最少转交。不得据此签收。
- #534 首轮区分同一程序与各目录文件归属。Codex 和通用助手共享同一路径。二轮核对改写冲突与撤销。另用 1.4.3 测试包在临时用户目录先装程序、后选三项、再仅保留共享入口，核实用户改写文件未被移除。此测试未替换 M05 的 1.4.2，也不能代签真实自然匹配。
- Windows 全量 lint、类型检查通过。原生及关联回归 16 文件 153 通过、4 跳过，Linux 1.4.2 的 13 文件 124 项通过。Windows 原工作树 pnpm verify 在 Prettier 检查报告 995 个文件，检出含 CRLF，与仓库 LF 约定冲突。未全仓改写。两台设备间获权后的实际读写、本人续期及提醒、重启与宿主子代理隔离均未签收。
- 复测时先由本人在网页设置中临时开启配对窗，旧四入口无账号绑定时在 Windows 运行 remote add，核对新设备归属后只申请虚构样书。Antigravity 由作者本人操作，累计最多八轮，前期已用三轮。M05 期间官方 Skill 暂存于用户指定安装根的 M05-skill-backup-142，原 1.3.3 按清单备份。测试后核实归属再恢复。
- #551 第二阶段。作者授权后，Codex app-server 进程一按原申请查到有效单书授权，进程二按作品编号读到第 2 版工作稿一份。独立进程未重新登录。接着作者再次用同一写作机进行设备配对，Linux 增加设备登记，原授权仍在旧设备，Windows 当前设备按原申请读取被拒绝（cli.grant_invalid）。这是切换设备的反例，不能算作双宿主验证。已在 remote add 输入前提示后果，保留 auth 核验现有连接的行为。重复配对不自动合并登记。
- 网页确认后出现疑似错误。首轮用单书授权 POST 的正常 201 回执复现 malformed_success_envelope。根因是同一路径 GET 列表要求的分页字段误用于 POST。二轮只按 GET 选用分页校验，核对正常创建仅一次、列表缺分页仍拒绝。tests/web/api-client.test.ts 49 项通过。隔离网页已热更新并核验实际响应脚本，待作者回报真实交接。
- 配对发现复测。Linux 短时只发布 Bonjour 提示，不开放配对端口。Windows 同一等待时长下，默认接口两次未发现，指定局域网接口两次找到。按本机私网 IPv4 地址分别查询后连续三次成功，临时安装的 Windows 1.4.4 EXE 自动进入目标的输码界面，取消后未提交设备申请。发布已撤销。新增多网卡失败、去重、取消和清理用例两项通过。未验证自动发现后的完整配对。M05 日常安装仍为 1.4.2。
- #551 第三阶段。作者确认交接后网页直接显示已授权。Linux 同一快照确认前一份委托已撤销，仅有一份单书授权，范围仅本章工作稿和 draft，未开主会话。Codex 复测原申请 cli.grant_invalid，当前申请 active，另一进程按作品编号取到第 2 版工作稿及依据。两条账号绑定的设备登记均保留，最早的未绑定登记等候本人在写作机本机移除。不同申请可同名，原预览未区分。已在共享模式的预览和列表区分申请尾号，未增加设备字段，Linux 隔离网页热更新后已核验返回的 JS。
- 反例与交接。真实书目查询未经自动审批，未执行。临时索引内两本同名书分开选择，单书委托查书目、书目详情或第三本书均遭拒。网页回执、交接、申请预览、多网卡、MCP、独立调用共 6 文件 85 项通过。Codex 普通空线程发现 11 项，明确禁用继承且空环境、空工具的 isolatedDynamicTools 临时线程发现 0 项，两者历史为空。未发模型请求，不能据此认定子代理转交通过。Antigravity 第四轮提示已交本人。下一步按原操作号核实单次交稿与跨宿主查回，未明时不重投。
- Windows 全量 pnpm test --maxWorkers=3 初次运行 4514 通过、35 失败、41 跳过，11 个文件失败，包含执行过程中新增的预览反例。分项复测已修正预览、v3 读取断言和跨平台路径。旧夹具把反斜杠写进 tsconfig.extends 导致 Next.js 500，改用正斜杠后 Web 回环和幂等契约合计 50 项通过。剩余 7 个脚本套件涉及 Windows 下 Bash/WSL、迁移脚本夹具和裸 NUL 测试导入，尚未全部通过。独立 check:nul、check:docs 与 git diff --check 通过。未用定向通过替代全量验收。
- #551 第四轮。作者在 Windows Antigravity 中调用 Narrative Maestro 1.4.2，报告 maestro_status 参数未通过，maestro_context 读到第 2 版及指定线索，maestro_submit 交回整章候选。Codex 在当前宿主直接调用 maestro_receipt、maestro_status、maestro_context，按原号查到同一候选，章节、依据和线索均匹配，无未明操作。Linux 同一快照确认该操作号恰一份候选，未采纳，工作稿仍为第 2 版，有效委托恰一份。回执未填 executor，不据此推断宿主身份。未重投、未发起新配对或授权。
- 判定。Antigravity 三项操作成功两项，作者报告出现 MCP 审批，至少一次。此轮不满足零额外审批。新建进程的数量、关闭顺序和具体审批范围仍待核实。Codex 三项读回均成功。未降低宿主权限，未代替作者操作 Antigravity。整机重启与子代理转交仍待验，M05 保持开放。
- 参数提示审查。首轮在两代协议复现缺少选择器或混用时的 Invalid input，未确认作者这次实际参数。工具发现和错误消息补充三种互斥选择方式。二轮覆盖六种错误输入未进业务层、三种合法输入和列表字段说明，三文件共 19 项通过。独立 Windows 1.4.5 离线安装列出 11 项，只有作品编号时返回补全示例，补齐后因离线未授权被拒绝。SHA-256 0429053fb6a6281ed6ddc7a56c1787c503a17fa11dbc7e68b1e1faca1ac8bf06，未替换日常安装。
- #551 第五轮。作者在 Antigravity 只调用一次 maestro_context，返回 cli.grant_invalid。Codex 复核同一作品的状态得到同码。Linux 确认原委托自然到期，设备仍启用、账号归属有效，服务与受限套接字正常。北京时间 2026-12-24 16:48:03 签发，16:48:44 最后本人活动，17:48:44 到期。交稿未延长授权。首次可见拒绝与第五轮请求无法一一关联。作为到期拒绝证据，不能计作有效委托期间重开宿主的成功或失败。未重新配对、申请或交稿。作者已用五轮，余三轮。
- #551 提示审查。旧提示把设备和授权放在一起，不能从通用错误码直接断定到期。两代协议先复现原提示，再验证新增网页核对指引保留错误码、不返回作品编号。三文件 19 项、类型、lint、变更文件格式检查通过。Windows 1.4.6 离线试装发现 11 项工具，合法单书选择器在无授权时仍拒绝并提示仅授权到期无需重配。测试包 SHA-256 eb42f7e9aeb9a2ad5ada86eaebc5059d7e981a278f91d6b8ff355a789a2a0ec2，未替换联调安装。下一轮需本人确认新的单书只读分享，单独记录宿主审批，不沿用原委托的回执。
- #551 第六轮。作者报告 Antigravity 仅调用 maestro_context 一次，读取成功，MCP 审批弹窗 0 次。Codex 按相同单书授权查状态、取上下文，工作稿第 2 版、线索和依据匹配。Linux 确认仅一份只读授权，无交稿权限、主会话和历史，截止未延长，工作稿和既有一份候选均未改变。此次读取未重新配对或授权。第五轮到期后、此次测试前已由本人重新分享，不能据此证明过期委托可恢复。宿主调用和弹窗以本人反馈为据，服务端脱敏记录无法独立确认宿主或进程数。保留第四轮审批反例。整机重启及最少转交仍待验，M05 保持开放。 本轮截止北京时间 2026-12-24 20:27:39，重启前 Windows 上次启动时间 2026-12-11T17:29:50Z。剩余两轮。
- #551 第七轮。Windows 本次启动时间为 2026-12-24 11:42:17 UTC，较第六轮基线已变化。作者报告在原目录新对话内 Antigravity 读取成功 1/1，审批弹窗 0。重启后 Codex 查状态并读回同一授权、依据和第 2 版线索。Linux 只读确认仍为原单书只读授权，无写权、主会话或历史，截止不变，候选仍 1 份。服务端无法鉴别宿主或弹窗。本次重启复用通过，保留第四轮审批反例。第八轮以当前状态为基线，检查最少转交及宿主实际工具隔离。M05 保持开放。

### 2026-12-24 · #348 Windows 跨机工作台与 P01 预验

- 在 dev b370eae 及原有联调改动上核对 main 与 dev，均与远端同名分支一致。用户确认 Windows 零终端、轻量托盘、完整现有 Web 工作台与浏览器批准。同步 #72、#348 和 #582–#596。首轮对照发现 M05 的旧前置与新图不同，改为 #595，#552 增加 #596。二轮回读 28 份任务正文和实际父子、依赖关系，59 项、107 条直接依赖均与计划一致。历史验收不替代新任务。
- [P01 预验和交接](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8035368520)。第一轮发现只接受默认端口的 Linux 临时样例误拒浏览器，修订样例验证随机端口后 Windows 独占回环、TLS 1.3、页面、脚本、JSON 与两次分时事件通过。第二轮核对错误端口、错站点、重复 Host、未知路由、默认信任和资源回收。系统无法解析测试名，Chrome 临时配置未抵达本机入口，普通回环对照可达。代理影响未定位。系统默认信任拒绝测试证书。显式 SSH 执行样例只验证传输，不覆盖真实固定登录程序。未改设备、信任、DNS、网络或生产服务。
- #549 未签收，P01 未通过。下一步先核实独立子域名直达与证书条件，暂停 P02 下游。Linux 会话保留临时样例供复测，套接字已回收。此轮为文档、任务同步与隔离实验，未改产品运行代码，未跑完整构建与数据库回归。交接使用摘要，未执行主动上下文压缩。
- #551 第八轮因宿主无法强制禁用默认只读研究工具而未创建子代理。第九轮作者报告关网页后可读取第 2 版，弹窗 0。原授权签发超过一小时后，独立 1.4.3 MCP 进程查到只读有效，截止仍为 21:00:44 UTC，当前 Codex 宿主仍报 `system.dependency_unavailable`。状态查询不证明超过一小时未操作网页或双宿主读稿通过。
- [P01 专属域名复测](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8035798329)。作者新增 A 记录后，公共 DNS、Windows 和 Linux 均返回单一 IPv4 回环。首轮 Chrome 159 未到达，复核时同端口交替两次访问 IP 和域名，IP 为 DIRECT 且每次 4 个 ClientHello，域名经代理且每次 0 个本机连接。以连接计数和路由核实，不能只看页面报错。已清理临时诊断数据。路径受阻，未签发证书或修改系统设置。保留 P01 和下游门槛。

### 2026-12-24 · #348 P01 本地网关路线评审稿

- 收到作者要求后暂停原公网域名与证书路径，域名仅预留云端开发测试。拟由 Windows 回环网关处理浏览器明文，通过已配对 SSH 固定应用入口访问写作机。浏览器作者登录、设备和 MCP 单书委托分别核验。
- 第一轮检查发现现有请求默认携带 Cookie，随机端口不能隔离登录。修订为本地入口单独验证无 Cookie 的活动页适配，原站不变。第二轮按换机、端口重占、断流、跨站、错误登记与注销复查，明确本机明文残余风险及 P01 固定合成入口，避免先依赖正式托盘或生产登录。
- 拟新增 P05、P06，由 P06 接入 H01。GitHub 保持 59 项，拟议本地 DAG 61 项。此轮只修订文档，未编码、部署或调整 DNS、代理、证书和线上任务。尚未实测新路径，待确认。交接为摘要，未主动压缩上下文。

### 2026-12-24 · #348 网关修订确认与 P01 实机预验

- 用户确认本地网关路线。GitHub #72、#348 与子项同步，新增 #597、#598。回读 30 份正文及原生关系。61 个节点、110 条边均与计划一致，全部可到达 #526。
- [P01 实测与双轮检查](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8036883097)。Chrome 159 使用默认代理，在随机本地名称接入独占回环。首轮实际设备固定 SSH 已通，但页面和脚本使用本地模板。二轮改为 Linux 提供完整合成资源，Windows 严格比对字节并验证 JSON 和分时 SSE。系统默认浏览器两页完成。另以临时配置验证 5 次导航、1 次模拟登录、3 条成功事件流，异端口和另一个上下文分别拒绝，回到原来源仍可读。仅含测试资产，无真实账号登录、书稿或模型。
- 22:46:34 北京时间 Linux 联调 API 已恢复，原文件摘要一致，临时资源已清理。原 MCP 状态查询证实样书仍只读，截止未变。测试代码和默认关闭补丁只在 `scripts/remote-check/p01/`，反例在 `tests/scripts/p01-gateway.test.ts`。未改产品构建、DNS 或系统设置。
- 定向 Vitest 线程模式 2/2，隔离 Chrome 复验、类型、全仓 lint、文档、NUL、新文件格式及补丁适用性通过。原工作树 `pnpm verify` 在格式检查停止，985 份文件被报告。只将换行对照切为 auto 后全仓格式通过，未批量重写。#549 仍需完成迁移回退，P01 缺干净标准账户及默认无代理环境证据。保持开放，不代签 P02、P05、P06 或 H01。仅整理交接摘要，未主动压缩上下文。
- 回退反例。Windows 沿原配对再次发起无身份的合成页面查询，收到标准错误且无样例内容，确认临时处理器已停用。桌面测试结束后对完成信号改用一次性事件等待，后续只跑了本地回归，未再次部署。
- 默认集单独以线程模式运行，首次 10 个套件失败。#348 相关的旧断言仍依赖已停用的提醒、全局书目和 26 项操作清单。按现有授权实现补齐延长、历史键与精确顺序，改在状态复核后模拟退出和跨截止，检查不唤醒提醒。书目接口仅替代在线查询，验证两个同名作品、撤权和第三本书拒绝。相关 5 组定向测试通过 86 项。剩余 7 组脚本对照复测仍有 6 组失败，包含 Windows 文件模式、WSL 和迁移脚本差异，未确认完整根因。不将定向结果视为全仓通过。

### 2026-12-24 · #348 / #549 旧安装迁移与 P01 图形试验

- dev 同源 b370eae，main 87a029c。未发布的 1.4.4 安装器候选包，SHA-256 分别为 Windows 原生 `4a092b48a1dc498acf32e47a7b337581682541690ad178294a6792b4327659c2`、Linux 交叉 win32-x64 `9ecfcbb8cafd65e35bbce3b5ed4178c4e20539fc6b6299708a145b7cab583bcb`、Linux 原生 `e6951e1b7d2b1dda4f7b61761c8d214625451ce5dd695a8fa9b342ab51b8eefd`。交叉对照仅将官方 ZIP 的下载输入换成现存同摘要归档，保留构建器校验。未升级作者的日常安装。
- #549 首轮。Windows 的 1.3.3 备份只用清单和程序，中文临时目录使用合成登记，Linux 在隔离目录用旧包执行。两端 1.4.3 均允许带未明写入直接升级。Windows 改写旧程序也会切换。修正预览，核对旧包文件，分别展示作者指定的根、目标、待查操作和 Skill 归属。普通 YES 不再越过未明结果。一次合成夹具的入口字段顺序与实际落盘不一致，修正归属后重跑旧包与新包，不以错误夹具判断。
- #549 二轮。切换登记时在同一索引锁内再查一次。覆盖旧 outstanding 与多页待查号，以及预览后新增写入。两款 Windows 包均能选择两个根中的一个升级。待查、改写和登记占用均返回 1 并保留登记。锁定时撤回新程序，空索引目录可能保留。禁止直接降级，人工恢复已核验的程序和登记后，1.3.3 doctor 返回 0，仍在磁盘的 1.4.4 返回 2。最初只截取首行提前关闭管道，已改用完整输出核验。Linux 会话复测 1.4.2 和 1.4.3 查回后成功升级，索引锁、迟到写入和错误选根对照通过，旧委托未自动共享，已退出委托未因恢复而复活。
- P01 首轮。独立 WinForms 包通过只读目录交付，使用当前账户独立安装与原 v2 配对流程，仅做合成试验。原作者安装及设备未复制。离屏检查发现从宿主基目录定位组件不适用于测试载入，改按程序集位置寻找并核对摘要。复测窗口渲染和无效短码返回 11。二轮核对三页顺序与释放。Chrome 159 独立合成对照返回一次登录、五次查询、三条流、零 Cookie，另端口及另配置均未登录。未取得干净标准账户配对实测前，不签收 P01，不启动下游。无 TLS 时本机同权限恶意进程抢占已释放端口仍属残余风险。
- 定向 Vitest 线程模式 `tests/scripts/native-` 与 `tests/scripts/p01-gateway.test.ts` 16 组通过，131 通过、3 跳过。包摘要对应隔离构建时源码，后续静态检查改写安装器分支表达方式，图形测试辅助入口单独打包。正式交付须用最终源码重新锁定构建并复跑，不把试验包作为发行版。交接仅整理摘要，未主动压缩。
- Linux 会话补测 SSH 7 项、Skill 16 项，零跳过。Windows 原生和交叉两份安装在两代 MCP 协议下均可发现 11 个工具，离线未授权读取均返回 `cli.grant_invalid`。全仓 lint、typecheck、NUL、文档及差异空白检查通过。原配置 `pnpm verify` 在格式阶段停止，984 个文件被报告，仅将检查的换行选项改为 auto 后全仓格式通过。未批量改写文件。证据见 [#549](https://github.com/lyty1997/Narrative-Maestro/issues/549#issuecomment-8037807515) 与 [#582](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8037843346)。

### 2026-12-24 · #348 管理员账户预验与工作台隔离联调

- 作者明确暂缓干净 Windows 标准账户和无代理验收。dev、main 分别与远端 b370eae、87a029c 对齐。按 P01 → P02、P05 → P06 顺序只推进预验，保留正式依赖和签收条件。本轮以交接摘要衔接，未主动执行上下文压缩。
- [P01](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8055382149) 首轮在 Administrator 原代理、默认 Chrome、原受限设备配对下执行 `scripts/remote-check/p01/desktop.ts`。仅合成数据，三页一次登录、两条分时流，另端口无登录。独立 Chrome 159 五页登录 1、查询 5、流 3、Cookie 0，不同端口及另一配置拒绝后原页仍能读。Linux 还原原文件、删除试验素材并核实服务正常。
- [P02](https://github.com/lyty1997/Narrative-Maestro/issues/583#issuecomment-8055604113) 首轮核对 web.open 限定参数和可信归属，错设备、实例、账号、空间、代次、断线均阻断后续交付。二轮补入拒绝清单误配、分块上限与长流容量。Windows 命名管道与 Linux Unix 套接字各 5/5。Linux 临时 PATH 首次漏掉 pnpm，补齐后连同原站与 CLI 共 68/68。归属仍由夹具提供，未接生产设备归属查询和 SSH 应用流。
- P05 首轮从 P01 提取 `scripts/native/web-listener.ts`，核对实际回环、Host 和 Fetch Metadata，拒绝转发头和错误来源。二轮验证关闭时取消、迟到数据拒绝、重复关闭及新来源，未接入锁屏、托盘和安装来源核验。尚无抵御同权限本机恶意进程接管已释放端口的保证。
- [P06](https://github.com/lyty1997/Narrative-Maestro/issues/598#issuecomment-8055615918) 首轮验证匿名上下文、登录换号、并发、错账号或租户。二轮在 `scripts/remote-check/web-context-check.ts` 以真实 Chrome 运行合成 Worker，核实双页共享、异端口拒绝、独立配置注销、无效 Cookie、失联冻结与重开未登录。与原站 CSRF、认证中间件合并，五组 Windows 和 Linux 各 30/30。临时上下文只在内存中，未更改作者登录、MCP 授权或时长。
- 变更文件 ESLint 和 Prettier、全仓 typecheck 通过。原配置 `pnpm verify` 在格式阶段报告 983 个文件，改为仅检查 `--end-of-line auto` 后全仓格式通过。未改换行设置，未执行完整测试套件。
- [P05 实机回归](https://github.com/lyty1997/Narrative-Maestro/issues/597#issuecomment-8055656924) 在提取监听器后重新跑 P01 原配对三页和独立五页，两个退出码均为 0，计数与首轮逐项吻合。标准账户和无代理仍待补验，#549 仍开放。
- Linux 会话确认北京时间 12:16:15 提前还原，原件摘要一致，临时入口、资源和计时器均已回收。Web 和 API 返回 200，两个原专用套接字可用，配对端口未监听，零在途写入。未切换用户、修改系统代理或更改配对与授权。

### 2026-12-25 · #348 真实配对与生产工作台未登录预验

- 作者确认 P02 的受限归属查询、原连接 HTTP/2 流及首次在浏览器自设密码的设计，随后明确暂缓实现登录。保留原配对，未发码、创建作者、启用跨机开发登录、读取作品或调整代理。标准账户与无代理继续暂缓。dev、main 仍与远端 b370eae、87a029c 对齐。本轮仅使用交接摘要，没有主动压缩上下文。
- P02 一轮检查 0053 及系统池查询。旧函数只识别设备，新函数核对实际公钥、受管设备、不可变映射和当前 owner。Linux 隔离库升级、回退、再升级均成功。错号、错指纹、禁用、成员移除和应用角色拒绝，未扩大表权限。二轮复查首行业务分流与固定目的地，测试并发、错误通道、未登记路由、断线、撤销时拒绝交付和 64 KiB 分块。原管理连接、v2/v3 和 SSH 禁转发不变。
- [P05](https://github.com/lyty1997/Narrative-Maestro/issues/597#issuecomment-8059035553) 一轮核对 Windows 子进程、Host、来源与响应头，二轮把流测试改成实际使用的双向流转换，保留独立 Chrome 复开和窄屏对照。P06 一轮发现引用在内存 Map 用原串作键，改用摘要并同步过期清理。二轮验证非规范引用、错误 CSRF、跨上下文及超时回收。Windows 七组 49 通过，跳过 1 项非 Windows 信号测试。Linux 四组 29/29。Python 未安装 Playwright，使用仓库现有 playwright-core。
- Linux 指定会话先将备份恢复到独立空库并核对设备、归属和样书元数据，再升级隔离 trial 至 0053，保留原件与回退脚本。Windows 管理员原代理下从源码网关连续两次建立原配对 SSH，每次实际打开两个 Chrome 159 标签页。生产 /projects 返回 200，渲染“写作机已连接”，逐项取回 15 个页面引用，375 像素宽无横向溢出。Linux 日志在对应时段记录本人信息 4 次、作品列表 2 次，全部 401。开发登录、设备配对、CLI 与管理路径在网关拒绝。复核结束后 CLI 及管理套接字无残留连接，Web 和 API 均 200，43627 未监听。
- [H01](https://github.com/lyty1997/Narrative-Maestro/issues/584#issuecomment-8059037417) 暂缓。当前发布清单只接工作台壳、构建资源和两项预期未登录的 GET。真实作者登录、作品读写、业务 SSE、锁屏、托盘入口和 EXE 打包尚待后续任务。没有签收 P01 或下游。
- [P02 回归与交接](https://github.com/lyty1997/Narrative-Maestro/issues/583#issuecomment-8059090273) 旧库基线与新版都在两处过时书目测试失败。按已确认的旧书目停发规则，校验新建返回 403，在隔离夹具还原旧记录，旧证明列表应为 cli.grant_invalid 且无 data，再验证移除设备实际撤权、保留贡献及另一设备可用。Linux 最终 DB 定向 62/62，临时资源已清理。
- 全仓类型检查、变更文件 ESLint、42 份文档链接、NUL、git diff --check 通过。原配置 pnpm verify 在格式阶段停止，换行检测改为 auto 的只读全仓格式复查通过，未更改仓库格式设置或执行全量测试。

### 2026-12-25 · #348 Windows 1.5.0 图形客户端实机预验

[联调记录](https://github.com/lyty1997/Narrative-Maestro/issues/348#issuecomment-8059813409)。既有 Windows 管理员账户、默认 Chrome 和原代理。按已确认方案先做可独立验证的功能，依赖和正式签收均未跳过。以下为两轮审查与交接摘要，未在各节点主动执行上下文压缩。

| 叶子 | 首轮审查和反例 | 二轮审查与实测 | 交接 |
|---|---|---|---|
| M03 / #549 | 1.4.3 登记的用户命令路径仍在 1.4.2。仅允许同步同根、受管、唯一的旧版本目录，提交时复核快照 | 备份并校验原登记、受管文件、MCP 条目和命令路径标记，原位升级到 1.5.0。设备入口完整相同、助手其他配置语义摘要一致，命令路径已同步。没有复制设备密钥或委托 | 旧版目录有占用时保留。未对原联调库执行降级 |
| U01 / #587 | 目录切换或预览过期拒绝提交。新增缺文件反例，确认只消费一次且保留原程序 | Windows 原生包和 Linux 交叉包均在 Windows 经安装窗口跳过两类选项、安装、启动。原目录升级正确回填双 MCP、零 Skill | 干净标准账户多选、后装、取消与冲突实机仍待测 |
| U02 / #588 | 设备与作品状态分开，未配对禁用工作台。发现失败可手填，仅允许私网地址和固定配对端口。有公开答复先提供原申请核实 | 交叉包实测发现为空、手填地址与错误格式，清空输入后允许返回，登记仍为空。原机复核使用旧配对，服务端确认唯一有效作者归属 | 未在原目录创建新登记。真实新码、过期、拒绝、丢响应恢复仍待测 |
| D01 / #590 | 首个交叉包能编译但 Windows 提示缺少 Split(char, options)。改为显式字符数组，同一系统重测通过。收起前核实 Shell 图标登记结果 | 标题栏关闭命令收起，重复启动唤回同一进程。对照直接投递 WM_CLOSE，管理进程退出，原网关随之回收。正常退出按钮另有保存提示 | 不能用外部 WM_CLOSE 代替标题栏测试。Explorer 重启、隐藏区域交互及图标注册失败待实测 |
| D02 / #591 | 逐项只查原委托状态。网络失败与无授权分支分离，超时不显示过时书单。锁屏隐藏并丢弃迟到响应 | 原设备可达时窗口显示无有效单书，写作机只读核对为零。未申请新授权或读取正文 | 有效授权倒计时、同名作品、租户切换、真实锁屏与休眠待测 |
| D03 / #592 工作台部分 | 独立进程持有回环网关，管理界面只接收限定来源。退出前提示保存。换目标或通道关闭后丢弃原入口 | 两次从已安装客户端启动系统默认 Chrome，两个回环端口均显示连接成功及暂缓登录说明。Linux 侧匿名身份请求两次均 401，退出后专用连接清零，API 与 Web 均 200。退出前后各按两个宿主登记独立握手，四次各发现 11 个 MCP 工具 | 暂缓 H01、标准账户和无代理验收。浏览器批准、业务流、编辑保存和宿主真实对话未验收 |

Windows 定向 16 文件，133 通过、3 跳过。沙箱硬链接受限的用例已在本机复跑。Linux 原生与交叉构建通过，打包测试 25/25。Windows 原生归档 SHA-256 为 `c5c3ca6fba1349cf083436caa7d6132cb74d4e9936b7f0141449532427823ff4`，交叉归档为 `75eca2e40cb1522d14218de166b6ffca06ca2ea7ed3f6a518b2228b8c7ed2a29`。两包分别实测，不混用同版本清单。类型检查、变更文件 ESLint、链接、NUL 和差异空白检查通过。默认 pnpm verify 在 981 个文件格式检查处停止，单独使用换行 auto 只读复核通过，未运行全量测试。未签收 M05 或父任务。

### 2026-12-25 · #348 Windows 1.5.1 与已有作者登录

[H01 联调记录](https://github.com/lyty1997/Narrative-Maestro/issues/584#issuecomment-8060626628)。恢复登录实施。仍使用原管理员桌面、默认 Chrome 和原代理。两轮审查按交接摘要记录，未在各节点主动压缩上下文。

| 叶子 | 首轮审查和反例 | 二轮审查和实测 | 交接 |
|---|---|---|---|
| P06 / #598 | 请求体中间件会替换 Request。提前从进程内对象取归属，普通请求不能提供此绑定。验证登录后旧引用失效 | 真实 Worker 脚本配两个模拟页面端口验证身份复用、拒绝开发登录、授权预览前刷新防伪值、注销后失效。缺少匿名上下文的错误改走统一 403，已在 Windows 本地测试 | 403 增量尚未同步到 Linux。双端口夹具不替代真实双页验收 |
| H01 / #584 | 验证凭据表强制 RLS、管理员签发和设备归属。隔离库执行 0054 升降再升、错邮箱拒绝、首次设置、已用设置码拒绝、登出再登录。Linux 初轮相关检查 52 项通过 | 验证 0053 备份可恢复后迁移原联调库。写作机 API 使用 Node 26.15.1，Web 生产构建、Worker、30 个静态块均可用。真实托盘打开 Chrome 登录页，写作机仅收到匿名身份查询 401 | 本人尚未签发、设密、批准或读取样书。待核实实际登录与单书调用。P03/P04 直达、H02/H03 编辑与实时工作台仍按原依赖 |
| M03 / #549 | 备份受管文件和登记后原位升级。旧进程继承的 1.4.2 路径误报冲突，导致用户命令仍指向已移除的 1.5.0。在新终端环境用原安装逻辑重新同步到 1.5.1，核对其余条目未变 | 仅改变继承路径复现。源码改查持久系统及用户路径，两种预览均通过。两宿主登记各启动一个 1.5.1 MCP 进程，各返回 11 个工具。旧会话的内置工具返回依赖不可用，新启动的 MCP 返回原授权无效 | 安装器路径修订尚未重打包。握手不代表真实宿主已重新加载或能读取作品 |

Windows 定向 16 文件 166 项及独立 Worker 用例 1 项通过。类型检查、变更文件 ESLint 通过。默认 pnpm verify 停在格式检查，首次报告 974 项，修正两处源码格式后换行 auto 全仓检查通过。未运行全量测试。标准账户和无代理环境暂缓，未签收 H01、M05 或父任务。

### 2026-12-25 · #348 写作机原站签发与账号管理

管理员原站签发方案已确认。#72、#348、#584 与新增 [H05 #599](https://github.com/lyty1997/Narrative-Maestro/issues/599)、[H06 #600](https://github.com/lyty1997/Narrative-Maestro/issues/600) 已回读正文和新增父子、阻塞关系。#584 的直接前置为 #598 和 #600，四项跨树交付移到 #599。63 个节点及 112 条直接依赖从 #526 反查无环。以下是交接摘要，未在各节点主动压缩上下文。

| 叶子 | 首轮审查与反例 | 二轮审查与验证 | 交接 |
|---|---|---|---|
| [H05](https://github.com/lyty1997/Narrative-Maestro/issues/599#issuecomment-8061386374) | 旧脚本可覆盖未消费记录。网页与本机脚本统一比较版本，已设密不得再签，双击仅一方提交。核对查询不返回码、同源防伪、显式本人资格与跨空间拒绝 | 隔离 PG 与 Valkey 48 项通过，0055 升降升与设密复核通过。应急终端取消、首发、补发、已设密拒绝、三类 SSH 标记拒绝均通过。原站 Next 转发 6 项通过 | 0054 备份已在临时空库恢复比对。仅 API 接收部署指定的账号与空间，本机脚本不开放给 SSH |
| [H06](https://github.com/lyty1997/Narrative-Maestro/issues/600#issuecomment-8061388341) | 仅明确确认才提交。复核两次点击、切换不回显、补发丢响应后只读查回、设备配对表单与登录引导 | Windows 18 文件 169 项通过。隔离 Chrome 使用合成响应验证原站组件、单次提交及浏览器同源头。Next 生产构建和静态资源引用通过 | 原站联调为 Next dev，Windows 专用生产构建不提供发码。生产 #33 准入、标准账户及无代理环境未验收。兼容分享码验证不替代 P03、P04 或 M05 |

[H01 联调更新](https://github.com/lyty1997/Narrative-Maestro/issues/584#issuecomment-8061499211)。原联调 22 个文件已核验并升级至 0055，原配对与账号归属一致。原站 API 与 Web 正常，管理接口未登录时直连和代理均返回 401。从 Windows 1.5.1 托盘重新打开 Chrome 登录页，原授权已失效。未代签、代登、代批，等待作者在原站签发并完成 Windows 首登和再次登录。此后才申请单章只读分享并核验两次独立 MCP 调用。

全仓类型检查、lint、文档、NUL 和本次差异空白检查通过。默认 pnpm verify 停在 969 个文件换行格式差异，换行 auto 对照通过。全量测试未执行。Worker 另在本地加入严格类型检查、畸形防伪响应拒绝和管理路由隔离回归，用例通过。该增量未同步运行中的工作台。

[本人首登实测](https://github.com/lyty1997/Narrative-Maestro/issues/584#issuecomment-8062095602)。作者已在 Linux 原站完成签发，Windows 经原配对首次设密、退出、再次登录并进入样书授权页。Linux 只读核实设置码已消费，作品和授权页读取均为 200。重新登录未自动恢复旧委托，独立 1.5.1 MCP 进程的单书查询在新申请前返回 `cli.grant_invalid`。仅发起一笔兼容分享申请，等待本人批准。

### 2026-12-25 · #348 兼容分享读回和授权页样式回退

[联调记录](https://github.com/lyty1997/Narrative-Maestro/issues/584#issuecomment-8062338375)。作者在 Windows 授予虚构样书单章只读 8 小时。先用状态核实仅工作稿第 2 版，无主会话、历史或提交权限。两次独立启动 Windows 1.5.1 已登记 MCP，分别调用 `maestro_context` 回读同一依据、版本和三项线索。进程侧确认实际调用，Linux 脱敏日志只能确认请求成功。未重新配对或授权，不替代 M05 或 P03、P04。

- 首轮审查。截图仍是原生单选框和带秒日期。按 LF 比对，Linux 原站和仓库的编辑器、CSS 完全一致，生产资源却来自未同步这两项的隔离副本。对齐后仅重建 Web，保留旧资源，备份后切换首页。
- 二轮审查。Linux 8 项通过，隔离 Chrome 核对实际组件和生产 CSS，780、390、210 像素对应 4、2、1 列，均无溢出。Windows 授权页及预览 13 项通过。修订 `scripts/remote-check/workbench.ts` 以等待真实登录入口并核实当前首页引用的新组件和样式。Windows 新建匿名 Chrome 通道实测 16 个引用通过，发布后授权范围与截止未变。
- 交接。以后对齐发布副本后再构建。页面引用清单绑定连接，已打开的旧工作台应保存后退出管理再打开，勿退出作者账号或重配。实机授权页未重复签发。

### 2026-12-25 | #348 M1a U01 / D01 高 DPI

- 首轮审查。150% 远程桌面下 1.5.1 安装向导报告 96 DPI，未启用 PerMonitorV2。旧版布局在 120 DPI 测试时仍宽 588 像素。1.5.2 在创建窗口前声明感知，安装、配对、管理和授权列表共用基准坐标与像素字体。
- 二轮审查。同一 DPI 重排复用字体，避免销毁仍被控件引用的字体。恢复托盘窗口时重新核对工作区。Windows PowerShell 5.1 运行 `tests/scripts/windows-desktop-dpi.ps1 <包内 maestro-desktop.exe 路径>`，检查安装页 16 个控件的重叠、裁切、输入与勾选保留、往返漂移。两个构建均通过 96/120/144/168/192 DPI 布局模拟。
- 实测。Windows csc 与本机 WSL Mono 分别生成 1.5.2。2160×1440 远程桌面、150% 缩放，分别临时安装并跳过 MCP、Skill 与命令路径，安装向导、安装完成、管理与配对页均为 144 DPI、PerMonitorV2，外框 966×802。两包安装首页、管理及配对窗口截图逐页摘要一致。未改变现有安装和写作机。原生包相关测试 41 项、链接与 NUL 检查通过。
- 交接。实机只覆盖当前账号和 150%。真实跨屏、重连、其他缩放、小工作区、非空授权列表及标准账户仍待验证，不关闭父验收。

### 2026-12-26 | #348 单一 MCP、U01 #587 和 M06 #601

- 安装首轮审查。原来「MCP 工具」的两项实际只选宿主。1.5.3 固定显示共用 MCP，入口、Skill 和命令路径分组。安装计划按真实编辑结果报告新增、更新、保留、移除或未登记。提交异常后复读登记，不将未核实的回退报告成成功。
- 安装二轮审查。两种包在当前 150% 远程桌面临时安装，跳过登记后仍可进入「管理助手入口」。安装页 18 个控件通过五档布局模拟。验证单选、双选、取消、后装说明及用户改写路径冲突，保留另一宿主配置。
- M06 首轮审查。用 Windows 原生和 WSL 交叉安装的两个未配对目录设置 `NM_M06_INSTALLS`（分号分隔），运行 `tests/scripts/native-mcp-contract.test.ts`。不设置时只跑内存夹具。两种包分别从临时 Antigravity JSON、Codex TOML 启动，覆盖两代协议共 8 个实际进程。11 工具的定义、非法参数、无权响应逐项比对，成功派发和结果使用固定夹具，不在样书上重复写入。
- M06 二轮审查。增加必填项、错误码和路径变异反例。Windows 六份测试 49 项通过，跳过一项非 Windows 用例。Linux 会话在独立库复测 21 项通过，覆盖跨租户同名书、原号查回、异文拒绝、范围不足、跨进程与撤权。全仓 verify 停在 969 个文件格式差异，不批量改写。
- 交接。GitHub #72、#348 和原生依赖已同步。M07 #602 和 M08 #603 另有 H04 #595 前置。当前账户两个宿主有仍在运行的 1.4.3 MCP 进程，登记为 1.5.2。在 1.5.2 已配对授权到期、1.5.3 临时未配对两种条件下，新建独立 Codex app-server 配置、禁用目标 Skill 后均可发现 11 个工具，空参数拒绝，样书过期返回 cli.grant_invalid。仅记进程预验，不代替真实宿主完整验收。 两个安装首页截图摘要一致，本轮 TS 格式、tsc 和定向 lint 均通过。

### 2026-12-26 | #348 U01 首次自动登记与 1.5.4 宿主预验

- 首轮审查。直接移除助手复选框会让首次安装没有入口，也可能把升级解释为移除。图形安装按已核对的登记决定模式。首次只检测已有标准配置，升级不补登，维护页显式重新检测后才能扩展。配置缺失、用户同名项与损坏的新配置单独跳过，仍受管但无法核对的配置阻止升级。预览后若文件已变，安装失败且保留用户编辑。Skill、命令路径独立。
- 二轮审查。原生与交叉包均核对清单和归档，当前管理员远程桌面 144 DPI、PMv2，空配置安装成功，15 个控件五档往返布局模拟通过。两种包均实测单配置只登记 Codex、双配置自动登记两项，交叉包后装单配置时普通更新不新增，主动重新检测出现新增，取消保留原件。原目录从 1.5.2 升级，安装确认窗口在再次操作前已关闭，复核已完成故未重复提交。两项登记、Skill、其他配置摘要和设备一致。
- M06 回归首次因夹具固定 1.5.3 失败，修订为比对同版清单并逐项核对实际返回。两份安装共 8 个真实进程，六组 51 项通过、1 项平台跳过。TS、定向 lint、格式与文档链接检查通过。GitHub 已同步，DAG 66 节点、118 直接依赖、无环。
- 交接。独立 Codex app-server 禁用目标 Skill，首次自动登记及升级登记均发现 11 工具，空参数被拒。Linux 确认原设备有效，旧授权到期。M07、M08 仅阶段预验，H04、标准账户、无代理和完整宿主流程仍待实测。当前工具不提供主动压缩，采用交接摘要。

### 2026-12-26 | #348 作品分享码与 M08 进程实测

- 术语首轮审查。授权输入、格式错误、已用提示、核对页和工具说明使用「作品分享码」，设备连接保留「设备配对码」。协议字段和校验不变。原组件按新标签查询时 11 项失败，修订后两组 13 项通过，并验证八位设备码在作品输入框报错。
- 二轮审查。同步旧版授权、命令行、Skill、测试选择器和截图遮盖，去掉授权过期提示中的重新配对引导。含切换授权的本地三组 Web 测试 23 项通过。远端隔离环境的旧测试仍期待 v2，对照当前 v3 断言通过。沙箱内两项文件回退测试出现冲突，正常 Windows 临时目录五组测试 48 通过、3 跳过。未实跑整套浏览器端到端脚本。
- M08 复核。Windows 1.5.4 的 Codex app-server 在仓库外使用独立配置，禁用目标 Skill。按本人已批准的原申请核实单章，再起进程按作品编号读到同一工作稿第 2 版。未授权历史被拒，提交一次普通候选，在新进程按原操作号查回并复核依据、章节和署名。Linux 独立报告新增一份、未采纳、工作稿版本不变。未将进程测试计为用户界面审批、重启或子代理验收。

### 2026-12-26 | #348 工作台切换、1.5.5 升级和 M07 准备

- 首轮核对。旧工作台连接清零后切换 Linux Web，保留原资源和备份。Windows 复核 1.5.4 受管文件、两个入口和说明备份后原位升级。1.5.5 程序摘要、原设备登记、两个助手的路径和参数、其他配置摘要、官方说明和命令路径均核对一致。原授权下独立 Codex 进程可读同一章，无待查操作。
- 二轮核对。托盘重新打开工作台。独立 Chrome 通过已安装 1.5.5 打开项目页，16 个引用资源全部可读，页面无脚本错误，匿名身份请求返回 401。当前页资源含五条更新文案和时长布局，Director 提示仅在相应功能包中。Windows 项目卡仍进入授权面板，通道仅提供项目列表页面与部分 API。Linux 原站保留编辑路由。H02、H03、H04 未完成，不将授权面板计为完整工作台。
- M07 交接。经本人同意核实并临时移出两份官方 Skill，测试结束后须核对同名冲突并原样恢复。按 Antigravity 登记在仓库外独立启动 1.5.5，发现 11 工具，原授权可读。旧语言服务仍持有 1.4.3 进程，需完整重开宿主。此项只记预验，待作者操作 Antigravity 后单独核实进程版本、工具调用、实际结果与审批。
- M07 第 1 轮。Windows 核实 Antigravity 语言服务实际启动已登记的 1.5.5，两份官方 Skill 已移出。作者回传宿主发现 11 个工具，实际调用作品搜索、上下文和授权状态，工作稿第 2 版与两处细节均匹配。模型端曾报容量不足 503，随后得到有效结果。Linux 复核同一单章授权已跨一小时、无重复授权、无新增候选。服务日志不能独立区分取材和定时查询。作者确认首次调用弹出「允许使用此 MCP 工具？」。宿主审批至少一次，尚未核实是否按工具分别弹出。发现、读稿及作品授权复用成功，按当时验收条件，零额外审批未通过。保留原审批设置。
- M07 第 2 轮。本人确认首次按工具提示、后续不再提示。按修订条件，首次确认不再判失败。第二轮复用取材工具成功，宿主报告提交一次。模型服务两次 503 后恢复。Linux 核实同一授权下操作记录和整章候选各一份，采纳为零，原稿仍为第 2 版。独立 Codex 1.5.5 进程按原号查回，作品、章节、依据、候选和声明均一致，无待查操作。宿主只查看了回执工具定义，尚未实际查回。重开后重复调用与子代理隔离仍待验。
- M07 第 3 轮。Windows 核实 Antigravity、语言服务与 1.5.5 MCP 进程均在上次交稿后重启，专属和共享 Skill 仍在搜索路径外。作者报告无确认弹窗，原号两次查回字段一致，工作稿仍为第 2 版，候选新增细节未进入原稿。Linux 核实原授权与截止未变，原操作和候选各一条，本轮新增和采纳均为零。服务日志不能独立证明查询次数与弹窗。宿主重开与电脑重启分别留证。
- M07 第 4 轮准备。依据 [Antigravity 自定义子代理文档](https://antigravity.google/docs/subagents/)在全新测试目录预置工作区定义，排除默认组件、仅列出 send_message，禁用命令，不配置 MCP。已校验 YAML 和目录中没有样书、答案或主会话完整标记。第 8 轮旧测试所用的临时定义接口缺少排除默认组件的选项，本次不回退至该接口。尚未验证实际发现、工具清单和上下文隔离，直调及独立审核保持停用。测试结束后核对并恢复两份官方 Skill。
- M07 第 4 轮结束，追加额度 4/4。Antigravity 2.43.1，客户端 1.5.5。工作区定义摘要与预验一致，明确排除默认组件，只列 send_message，未配置子代理 MCP，命令关闭。独立子会话日志的起始事件包含目标单句一次，未见完整主会话测试标记、作品编号或另两段原文。日志中只有一次 send_message 调用，无 MCP 调用记录。子代理在回信中报告另见 call_mcp_tool、list_resources、read_resource 和 manage_task，按条件停止，未复述片段。日志没有宿主实际生效的工具清单，不能据此认定具有调用权，也不能证明已隔离。Linux 核对本轮新增候选与采纳均为零，工作稿第 2 版未变，原授权范围未变。服务端无法区分同一设备共享授权下的主助手和子代理。
- 最少转交未通过，#602 和 #551 保持阻塞。保留已通过的读稿、交候选、重开及原号查回证据。按现行约束仅使用主助手串行处理，停用子代理直调，不将单助手复核记为独立审核。两份官方 Skill 已恢复且摘要与安装登记一致。未追加模型调用。

### 2026-12-26 | #348 H02、H03 受限工作台与 1.5.6

- 交接范围。用户同意暂用主助手串行协作，子代理隔离继续留在 #602、#551。#593 和 #594 沿 H01 推进。限隔离测试及另建的虚构验收书，模型使用原有零计费模拟服务。未变更设备、账号、审批、代理或原书授权。标准账户、无代理与 H04 发布对照另验。本环境没有主动压缩入口，使用阶段摘要交接，未执行实际压缩。
- H02 首轮审查。1.5.5 在作品页直接替换了创建区，作品链接只挂载单书授权。即便恢复链接，网关也拒绝 PATCH、正文及规则读取。1.5.6 在固定文档内按原站模块白名单装配同一套组件，复用离开保护、身份和项目校验。保留旧作品链接和外部助手，不把动态页面请求、配对管理或发码接口引入网关。
- H02 二轮审查。核对长稿、写入方法和权限边界。三端共用精确请求清单，正文沿用 4 MiB，长配置 256 KiB，API 仍执行自身限制。通道反例用超过 64 KiB 的 PATCH，真实双向流收到预设 409，错误方法、路径和参数被拒。工作台策略使用独立浏览器模块，避免把 TypeScript 产物忽略规则下的 JS 文件漏出版本控制。
- H03 首轮审查。原响应先整包读取，Worker 也等待全文，无法交付尚未结束的 Writer 输出。仅生成请求允许事件流，写作机逐块交付并复核归属，保留 JSON 错误路径、追踪号和原操作号。浏览器转移可读流，长流保留控制请求槽位。
- H03 二轮审查。原读取可能停在等待下一条事件，增加取消读取并在交付前检查登录生命周期。测试用闸门扣住末段，先收到首段，此时另一写入仍能返回冲突。独立页面端口复用同一身份，取消传到上游。已有通道测试覆盖归属变化后停止交付。上述测试不能代替实机中断、撤销和双租户验收。
- 双端预验。Windows 与 Linux 交叉构建各生成 1.5.6，在 144 DPI 的远程桌面分别验证有、无宿主配置的隔离安装。M06 首次使用已有登记的安装目录触发夹具拒绝，换全新未登记目录后安装和 MCP 回归 51 通过、1 跳过。原位升级前备份并核实程序、登记、两份 Skill 和无关配置摘要，升级后比对通过。Linux 会话报告生产构建、通道 13 项、页面 1022 项、隔离数据库及写作回归 186 项通过，2 项条件跳过。Node 26 需关闭测试进程自带 Web Storage 以使用浏览器模拟环境。备份后已切换 Web 和 API。Windows 实装程序经原配对打开独立 Chrome 159，页面 200，24 个资源全部可读，策略模块、授权时长布局及编辑审核入口均存在，匿名读取为 401。
- H02 实机部分通过。Windows 独立 Chrome 经原配对和本人密码登录，在另建的虚构验收书完成创建、一次 Director 对话、重开读回、推进阶段、父子大纲和子段编辑。Linux 核对同一任务一问一答、零费用，子段第 2 版、排序 7。新窗口重开核对保存内容并删除该测试叶子。原样书未作写入。
- 自动化失败和交接。第一次在对话后页面检查中断，服务端已保存，未重发。第二次脚本误以按钮完整文字匹配撤销，遗漏箭头。第三次脚本用单页快捷方式创建浏览器后尝试同上下文第二页，Playwright 拒绝。清理分支误用浏览器等待方法，未保留窗口。未保存的本地冲突输入不能当作持久结果。另跑 Windows 编辑、冲突、审核、版本和恢复组件回归 330 项通过，隔离 Chrome 合成流实收首段、并行 409、一次请求及一次上游取消。H02 双页冲突及后续章节、H03 实机审核与版本恢复仍未验。
- 收到用户转达的新要求后停止实机、部署及编码。先评审 E01–E07，确认前不变更 GitHub。首轮复核现有入口、原站单一管理员与终端限制，二轮核查依赖无环、真实宿主与自动化证据分离，保留 #602、#551 的隔离阻塞。

- #348 独立环境自动化已确认，用户明确不以现有两机替跑。同步 #72、#348 和 #604–#610，原生父子与直接入边回读。#607 依赖写入一度超时，从读回结果补齐。对照 GitHub 表与本地排程，73 项、132 条直接边，内部 109、外部 23，无环，旧前置均可达。M05 仍以 #602、#603 为前置。
- E01 #604 进行中。首轮检查错库、错误身份、非零费用、占用与同号续清。申请响应丢失也须按原号查归属。二轮发现报告落盘失败可能跳过清退，改为始终尝试归属核对，错归属拒绝释放。加入文件恢复、重复清退及未完成记录对照。独立测试机的资源预置、实际观测、清退和重启仍待接入，未在原联调机执行。
- E02 #605 驱动预备。首轮对照真实账号管理页面，核对空间、邮箱、设置码补发、私网地址和单次发码。二轮核查原站会话关闭、两租户同名作品和管理员配置退出。测试账号与材料按运行号约束，拒绝复用设置码。未实际签发或切换服务。
- E03 #606 驱动预备。首轮复核安装确认窗口进程、登记、凭据和新进程读取，测试作者分属两个系统身份。二轮对照原站与回环工作台、状态字段和拒绝副作用，修正已授权行含日期的选择器。步骤缺失或乱序、绑定错租户、对照写入后计数变动均失败。网页取消与服务端拒绝分开。真实两机安装、错码及过期、明确拒绝与双包连续两轮未验证。自动化不能证明真实宿主或长篇质量。
- 交接。未主动压缩上下文，以上为工作摘要。仓库内自检见 `pnpm test:cross-machine:selfcheck`，不需要账号或桌面。专有来宾条件尚缺，后续先接 E01 的平台生命周期和测试协调通道，再按 E02、E03 → H02、H03 推进。

### 2026-12-26 | #348 E01 独立来宾与双包离线验证

- E01 首轮审查。Windows 测试来宾改名、重启后验证两个普通测试账号均无管理员权限。原先只对照主机名前缀，现同时核验完整实例 UUID。只改变最后一位和只改变包标识，分别停在身份检查与包检查。客户端两端 298 项输入有 12 项实质差异，独立开发副本补齐后重新生成交叉包。写作机管理组件另补同版的内核对端检查依赖。
- E01 二轮审查。Windows 子进程管道输入在无交互会话导致安装超时，换无敏感信息的普通文件输入后成功。桌面驱动改由系统 .NET Framework 编译 UI Automation，未改脚本执行策略。执行器拒绝非交互桌面。Windows 原生与 Linux 交叉构建的 1.5.6 各连续两轮通过离线检查，每次启动两个独立 MCP 进程和两个 Edge 临时上下文，每个进程发现 11 项工具，未配对书目查询均拒绝。收尾后无检查目录或相关后台进程。这些结果不计普通用户桌面、首配、业务隔离或真实重启复用。
- E02 准备。开发机生成 Linux 运行包，独立来宾核对 35,873 个文件及 55 项迁移。原生 Node 直接导入遇到 TypeScript 参数属性，改用项目 tsx 后 API 模块可加载。原包缺 Next 启动文件，开发机补齐 222 个文件并单独交付增量。开发机回环匿名核对生产资源 24 项、测试原站资源 43 项，确认只有测试原站装配发码入口。来宾按用户要求只放测试包，未改变主机设置、启用服务、登录或发码。
- 验证与交接。定向自检及 MCP 契约 16 通过，依赖指定宿主配置的 1 项跳过。类型检查和定向 ESLint 通过。全仓 verify 停在 Prettier，951 个文件不符合 LF 要求，同一文件集改用 `--end-of-line auto` 后全部通过，未批量改动。暂未主动压缩上下文。待 Linux 来宾允许系统准备、交互桌面就绪后再接入每轮资源管理、双端协调、实际安装配对和授权流程。

### 2026-12-26 | #348 E01 #604 独立 Linux 数据层

- 准备。开发机在独立目录打包。Docker 官方下载超时，改用经 dpkg 文件校验的同版本已装包。测试来宾保留原机名，管理员安装 uidmap、RootlessKit、slirp4netns 及其依赖。Rootless Docker 29.3.1 和 Compose 5.1.0 放准备账号目录。三份离线镜像与开发 Compose 的清单摘要一致。
- 首轮审查。首次空库检查在迁移阶段失败，原断言要求两个角色都受 RLS 限制。对照 0001 后逐角色核验，回读 55 项迁移、受限角色 1 个、匹配角色 2 个，未改数据库权限。增加阶段诊断、逐事务归属核对和卷回收前清单复核。通过真实 Valkey 适配器写回环地址，在对应容器内读回。
- 二轮审查。在资源归属校验后终止本轮检查子进程，错号回收和新一轮启动均被拒，原有三容器保留。按正确运行号恢复后容器、自定义网络、卷均归零。最终脚本连续两轮通过（运行号尾号 d70e、2437），各自重新启动引擎，核对 PostgreSQL 16 + AGE、Valkey、Gitea 和 3/1/4 项资源。每轮退出后核实 0/0/0、无清单、无监听、无引擎套接字和活动服务。仅保留预装工具、测试包和镜像缓存。
- 普通身份。管理员在来宾创建锁定登录的 nm-lab-writer，复核仅同名组、nologin、家目录和运行目录 0700。管理员侧验证该账号能写运行目录，不能进入准备账号私有目录。未改 SSH、系统服务、防火墙或主机名。开发机核实离线包只有 Playwright Core，来宾未找到原站驱动指定的系统 Chrome，字体查询未发现中文字体。
- 交接。跨机脚本自检 17 项、定向 ESLint、Prettier、类型、文档链接、NUL 和差异检查通过。全仓 verify 仍停在 951 个文件的格式检查，项目指定文件集改用自动识别行尾后通过。额外对整个目录检查时另有 91 份文档等不符合格式，未批量改写。发生自动上下文压缩，未手动压缩。此项只验空数据层、回收与账号准备。后续仍需浏览器、本机登记、桌面协调及真实跨机业务验收，未计入首配、单书授权、多租户或长篇一致性通过。

### 2026-12-26 | #348 E02 原站浏览器准备

- 首轮审查。Linux 测试来宾没有系统 Chrome 或中文字体。改用锁定的 Playwright Core 1.65.2 配套 Firefox 159.0（1572），独立提取 Ubuntu 文泉驿正黑字体。开发机和测试机分别从官方源取得的 42 个 Firefox 文件清单摘要一致。准备账号的临时目录预验确认中文表单和字形可用，内容进程 Seccomp 为 2、NoNewPrivs 为 1，关闭后无对应进程。Windows 继续使用系统 Edge 159.0.4402.78，两次独立上下文中文输入通过，无新增残留进程。
- 二轮审查。首次原站包在 Linux 上加载时报缺少 @modelcontextprotocol/client。原因是夹具校验经 Windows 联调编排模块引入桌面依赖。拆分共享夹具，用同一运行包重新导入成功。新增基于 esbuild 输入清单的隔离反例。交付包只含浏览器、字体、Node、测试运行包和原站程序，排除 .npmrc 与准备端私有目录。API 模块导入和 Next.js 版本检查通过，未启动正式服务。
- 交接。定向自检 18 项、ESLint、类型检查、文档链接、NUL 和差异检查通过。verify 在 951 个文件格式处停止，同一文件集使用自动识别行尾后通过。已核验离线包摘要并回收重复解包副本。准备账号启动测试不计入普通服务账号验收，后者需本人授权切换身份后执行自检。未验原站登录、配对或跨机创作。未主动压缩上下文。

### 2026-12-26 | #348 E02 双作者数据和原站准备

- 用户回报专用普通账号 E02 FIREFOX READY。首轮审查发现默认登录生成的工作区名与夹具期望不一致。准备端在本轮专属空库中预建两个未设密作者、精确名称的空间和 owner 成员关系，三部虚构书分别含独立正文标记。未写入会话、设备或作品授权。两个同名书的数据不能互换，带默认后缀的空间和跨轮数据均拒绝。
- 二轮审查。两轮独立实机运行（尾号 82b0、454e）通过 55 项迁移、三座非空私有仓库、同一业务角色按事务切换租户、不附加租户过滤的 2/1 章节正文回读。每轮回收后容器、自定义网络和卷均为零。原站程序与数据准备端分别打包，仅应用凭据经标准输入交给普通账号。真实登录与设置码补发需在准备端授权切换身份后验证。配对需管理员在来宾控制台准备专用入口。
- E03 环境反例。Windows 来宾可连接 Linux 来宾 SSH 端口，两个普通账号尚无交互登录记录。两种 1.5.6 安装包均在写入与自检时报空间不足，C 盘只剩约 25–30 MiB。新版执行器在首次安装前按受管文件大小合计检查空间下限，离线检查会单列 disk-space 阻塞。已在构建机打包，未在空间不足的来宾覆盖旧执行器。未变更休眠、系统更新、磁盘或用户登录策略。
- 交接。定向自检 20 项通过。全仓 verify 仍受 951 个文件的换行问题阻塞，同文件集自动识别行尾后通过。当前数据隔离证据不计 Windows 浏览器授权或 MCP 隔离。双端协调和真实桌面执行仍待接通。未主动压缩上下文。

### 2026-12-26 | #348 E02 原站诊断与 E03 双包复验

- Windows 测试来宾。PVE 扩至 128 GiB 后，710 MiB 的活动 WinRE 位于 C 盘与空闲区之间，C 盘上限仍为 31.19 GiB。临时压缩测试包，先在盘尾新建 2 GiB 恢复分区，逐一核对恢复镜像与启动文件摘要。REAgentC 切换并启用后才移除原恢复分区、扩容和还原测试包。复核 C 盘 125.88 GiB、剩余 95.04 GiB、NTFS 健康且无脏标志，BitLocker 保护开启且加密 100%。EFI 和 MSR 保留。未重启进入恢复环境。
- E03 首轮审查。保留原执行器 3，重跑曾因空间不足失败的 Windows 原生与 Linux 交叉构建 1.5.6。两个包均通过临时安装、Edge 159.0.4402.78 两个独立上下文、两次新进程发现 11 个 MCP 工具和未配对书目拒绝。二轮审查使用带容量检查的执行器 4 重复双包测试，结果相同。错实例号在 identity 阶段停止，混用摘要在 package 阶段停止。没有残留检查目录。Windows 到 Linux 来宾 SSH 的 TCP 连接成功，尚未验证产品身份或作品读取。
- E02 首轮审查。原站只等套接字存在，无法区分登记组件准备中、地址不匹配和开窗失败。现在核验 root 属主、服务组和 0660 权限，等待页面就绪并核对地址，单列首次签发、补发、开窗和取消的状态，不记录响应正文或任何码。二轮审查与开发机会话核对实际页面，初始加载也会出现刷新按钮，已改为直接等待地址控件。取消后核对成功响应和页面回到可重新生成状态。新增登记权限反例。
- 交接。开发机独立目录构建 E02e，测试机校验三个输入、脚本语法及 Node 入口。测试目录启动脚本为 `run-e02e.sh`，沿用已核验的数据层。控制端不能代替 Linux 管理员本机准备或提供 sudo 密码。真实双作者原站、两名普通用户交互桌面、首配、授权及长篇流程均待验证。未主动压缩上下文。

### 2026-12-27 | #348 E02 配对窗口和 E03 普通桌面安装预验

- Linux 首轮核对。用户回传 E02c 原站运行尾号 95c6，两名作者发码、补发完成，三部书可见数 2/1，清理 0/0/0。首张控制台截图无法确认准备结果，实查空登记文件缺失。再次由管理员在本机输入服务账号和 PREPARE 后，核实登记文件 root 与服务组 0640、运行目录 2750、写作服务套接字及 root 登记套接字 0660。登记进程首启成功，未由控制端代办管理员确认。
- Linux 二轮核对。E02e 运行尾号 68e7 在 registrar-host-a 失败，未开窗，已回收。开发机与测试机相同 Firefox 的最小页面没有复现。E02f 按唯一地址值、标签、选后回读分别校验，地址不匹配即停。最小页验证单地址、多地址和错误目标，不能替代原站复验。后续源码只在缺少登记组件时提示等待。
- 图形安装首轮。两名 Windows 普通用户登录后，在各自桌面用无触发器的临时任务运行测试。执行器 6 未完成确认，乙有人工点击，均不计。原驱动只查桌面顶层窗口。补查当前进程主窗口拥有的确认框，限定确定按钮编号和名称，分阶段回报失败。二轮使用执行器 7，甲原生、乙交叉、乙原生、甲交叉四次均通过，运行号尾部分别为 37f7、c15e、1381、6f48。每次两个 Edge 上下文、两次新进程发现 11 工具和未授权拒绝，退出码为零。复核四份独立结果，临时任务、安装进程和检查目录无残留。未计入已配对 MCP 或真实助手验收。
- 控制台。Linux 虚拟控制台改用 ASCII 分步预览和等待提示，其他终端保留中文。检查确认词、变更范围、服务未连接和登记就绪文案。开发机单独构建写作机管理程序，未提权远程调用被拒。新包单独放入测试机 `writer-console-e02`，新旧摘要均通过，保留原登记进程。PVE 上实际显示效果待复核。
- 验证。定向测试 28 项、定向 ESLint、类型检查通过。verify 在 948 个文件的格式检查停止，同文件集自动识别换行后通过。未主动压缩上下文。真实跨机首配、网页登录、作品授权、跨进程读写与创作仍待接通。

### 2026-12-27 | #348 E02f 原站通过，E03 首配前暂停

- 用户回传 E02f 运行尾号 7b71e4。两位作者各自打开和取消配对窗口，三部虚构作品、两租户可见数 2/1，数据层清理 0/0/0。此处没有 Windows 设备激活。
- E03 首轮审查。开发机会话核验生产首页 24 项资源，确认激活依赖当前 API。调整为同一作者完成首配、首次设密和重新登录后再切换。Windows 执行器 9 在乙普通桌面验证交叉包离线安装、输入框取消、工具发现和未配对拒绝。双账号原生包运行尾号 c1133a，分别完成图形安装，公开证书经控制端传至 Linux 并核验。双客户端 TLS 1.3 回环单测通过，未传业务码。开发机独立构建 E03a，测试机核对三个产物。
- 二轮审查。开发机会话指出清空活动设备后仍有移除历史。复查管理器、0047 和 PostgreSQL 仓库，缺少原库禁用行会使下一轮状态核验失败。新增空活动列表带历史记录的反例，未核实历史时阻止清库。完整跨轮恢复办法待确认。E03a 启动脚本已改名停用，未签发服务端证书、未建立设备连接。两份临时离线副本按文件逐项核对后移除，两个待机任务已停止、注销。保留执行器、原包、公开证书和阶段记录。
- 验证。跨机脚本自检 25 项、定向 ESLint、类型检查通过。verify 在 948 个文件的格式检查停止，自动识别换行时同文件集通过。交接时须用新运行号重建两端任务，复核移除历史与空库，再验真实跨机首配、Edge 密码登录、网页授权、MCP 读稿和隔离。未计入创作、长篇一致性、无人值守回收或真实助手验收。未主动压缩上下文。

### 2026-12-27 | #348 E03 人工轮次保留与双包离线回收

- 人工轮次尾号 c34147 已到 WINDOWS_READY。甲通过真实首配和无授权检查，未完成首次设密，乙未配对。Windows 两个进程已停。164 仍为 PENDING，登记和业务服务保留。此次只能在原本机移除流程结束、禁用记录归档并确认卷已释放后，才由控制端执行旧轮 Windows 回收。新批次不可追溯接手。
- 首轮审查。核对登录组件卸载重建和授权页初始状态。旧驱动在提交失效设置码后直接找确认密码框，重新挂载时默认显示登录表单。另有授权编辑器已展开和取消关闭两种分支。独立 Edge 页面反例三处均从超时变为通过，真实网关仍待验证。162 开发会话对照原始包和源码，核实登记请求按原始字节取摘要。设备移除必须串行逐台重新读取安装和 API 状态。
- 二轮审查。登记为空不能证明客户端停止。拒绝未连齐、单侧停止、跨运行、错账号或包、申请摘要不符、额外设备、时间倒退、满 8 小时、第 9 轮和重放。批次限定普通测试账号，使用独立数据库和最小禁用归档。162 构建 e03e，164 已校验制品，普通 SSH 启动按预期被拒。未在 PVE 核准新批次，未消耗批次额度。控制端预检为 168 DESKTOPS OK / 164 PENDING。
- 168 实测。执行器 13、1.5.6。Windows 原生包先后为 7c720a、2a085a，Linux 交叉包为 fc173b、b0ab24。每轮两名普通账号独立图形安装，分别由两个进程发现 11 项工具并验证未配对列表返回 cli.grant_invalid。官方卸载后复核 8 个临时客户端、16 项测试任务均无遗留。无密钥或真实账号进入报告。仅计离线安装、拒绝及回收，不计跨机、重启或真实宿主。
- 长篇对照。[120 章虚构日志](../../tests/helpers/fog-harbor.ts)使用内存仓库和真实 Writer 取材、文本上下文装配。第 120 章从同卷第 117–119 章取材。第 4 章的藏处未进入提示，移到第 117 章后可见。改写交接后旧人名关系退出。Reviewer 文本输入可定位第 117 和 120 章各自第 13 段，替换冻结版本被拒绝。尚未验证模型识别矛盾、跨卷事实、正式图谱、真实 PostgreSQL 或 Gitea 的端到端读写。
- 验证与交接。跨机和两组上下文测试共 60 项通过。扩大到核心、跨机脚本和 Web 上下文后共 30 个文件、368 项通过，含上述 60 项。定向 ESLint、Prettier、TypeScript、文档链接、NUL 和增量空白检查通过。按[运行与排查](../cross-cutting/cross-machine-automation.md#e03-运行与排查)继续。等待管理员回到本机确认旧轮，期间不重启登记或服务，不启动新业务轮次。仍需验证首次设密、网页授权、MCP 隔离、跨轮禁用归档以及双包各两轮全自动回收。未主动压缩上下文，以此记录交接。

### 2026-12-27 | #348 E03 旧轮回收及启动前检查

- 人工轮次尾号 c34147 在本机移除甲后，原终端回报 DEVICES_CLEARED、ORIGIN_FAILED_windows-a、DISABLED_VERIFIED 1。原业务仍判失败。控制端复核唯一旧设备的当轮摘要、实例、归档完整性、运行标记消失、引擎停止和准备锁释放。168 的原两项安装由本人账号分别运行官方卸载程序回收，重新检查两目录均已移除，仍留脱敏失败阶段供排查。
- 首轮审查。预检只报 preflight，无法区别两机。单独核对两账号会话均缺失，恢复交互桌面后预检通过。控制端改为分开显示原站和桌面状态，Windows 收尾写入回收凭据前也先检查两账号。
- 二轮审查。162 对照 e03e 包确认原站等待登记时提示会被过滤。控制端在首配前主动检查登记套接字和系统活动记录。旧轮未完成时实测 164 PENDING REGISTRAR READY、168 DESKTOPS OK。脚本自检 30 项、PowerShell 解析、定向 ESLint、Prettier、类型检查、文档链接及 NUL 检查通过。未主动压缩上下文。
- 后续依赖核对。162 核对了生产静态资源与浏览器 Worker，API 内的写作及审核协调器使用隔离的零计费模拟模型。E04 要通过正常界面准备大纲和章节规则，实测版本读写、正式审核结果与恢复。需核对模拟用量的计费金额，不能套用 E03 只读时用量记录为零的判据。此次未签收 E03 或后置任务。

### 2026-12-27 | #348 E03 双机连续实跑

- 隔离环境。164 由管理员一次核准 e03e 批次，普通准备账号使用 e03f1 数据层，普通服务账号运行原站。168 两个已登录的普通桌面分别用执行器 16、Edge 和 1.5.6 的真实 EXE。162 开发会话核对了首次设密、网页取消、授权查询、受管文件回收和模拟模型配置。本次未使用个人项目或真实模型。
- 首轮审查。运行尾号 5b5c70 在乙桌面核对目录时失败。单独复测可写入并读回目录，按钮可用，UI Automation 的 Invoke 抛 InvalidOperationException。改由同一用户对经核验的窗口、进程和按钮执行一次系统辅助功能默认动作。相同安装包和乙桌面复测通过。增加证书交付前的独立回收，核对两个任务、未配对登记与路径后分别使用正式卸载程序。结果不明时保留现场。
- 二轮审查。运行尾号 bc6d8c 在恢复上一轮 1 条禁用记录时失败。postgres.js 序列化 timestamptz 经过 Date 截到毫秒，恢复入参改为文本，由 PostgreSQL 解析到微秒。原归档、严格比对、系统登记、设备归属与自动回收边界不变。该轮未发起配对，服务和卷已清零，两桌面安装均确认卸载。使用相同历史重跑后连续四轮通过。

| 构建 | 轮次 | 运行号 | 双端实测 |
|---|---|---|---|
| Windows 原生 | 1 | `3bbb663d8291c6b70d34814d` | 双身份成功，移除 2，清理通过 |
| Windows 原生 | 2 | `170db76876ab964d355e8eec` | 双身份成功，移除 2，清理通过 |
| Linux 交叉 | 1 | `9b96054883307442e5a71369` | 双身份成功，移除 2，清理通过 |
| Linux 交叉 | 2 | `abdb73dff14a343706be97ad` | 双身份成功，移除 2，清理通过 |

- 证据范围。每轮全新业务库、两租户、三本虚构书。图形首配、失效设置码被拒、设密重登、作品申请、取消后仍不可读、另笔网页批准、不同进程校验单章版本和全文、越权拒绝和无副作用、禁用记录回读、服务与网络及卷余量 0/0/0、两桌面卸载均由执行器自动完成。只读验证不涵盖服务端明确拒绝、无人值守整机重启、真实助手、创作或长篇一致性。未主动压缩上下文，以上为交接摘要。

### 2026-12-27 | #348 H02、H03 工作台创作正常路径

- 在相同的隔离批次内使用执行器 17 和两个 1.5.6 包各跑一轮。Windows 原生 `939e19acf4f266836cc31bd5`、Linux 交叉 `6c9817766a1583978a8895cb` 均返回 `WORKBENCH RESTORE OK`，退出码 0。正式应用和安装包未改动。源文件另有对正文非空检查的 TypeScript 类型收窄，条件等价。
- H02 首轮审查。162 对照现有 Playwright 用例，发现跨机时页面采用哈希路由，常规页面网络等待不能覆盖 SharedWorker。以真实页面可见状态和第二页读回核验。先在各自网页结束单书授权，分别从新 MCP 进程读取原书被拒、列表为空，最后一个账号才在空白新书中创作。同一轮只允许本轮虚构账号操作。
- H02 二轮审查。编辑表单不展示父节点选择，改按重开后的真实树层级、顺序和正文校验。通过重新打开灵感对话、父子大纲编辑保存、章节安排与创建、按规则生成和手写工作稿保存。未将双页重读当作编辑冲突、离线保全或迟到响应测试。
- H03 首轮审查。同文重送可能沿用旧版。先对照送审与正式版本编号，由作者界面明确通过，另页校对正文并写入不同的两段文字，核对保存预览、正式版及有向差异界面。确认恢复前同时核对起点与目标，失败不重复提交。
- H03 二轮审查。保存页面退出后重新打开章节，避免沿用编辑器本地状态。恢复后重新启动工作台和 Edge、重新登录，按新书、章节和版本逐一回读。恢复新增独立版本，当前正文等于初稿，两份历史正文仍能按原编号逐字读回。最后再核实 MCP 书目为空。
- 最终清理。按控制端启动计 8 次，含前两次配对前失败。六次完整双机运行共新增并移除 12 台测试设备。164 的 13 条最小禁用记录含原先 1 条，校验通过。无遗留运行标记、数据引擎或业务及配对监听。168 逐轮核实客户端和临时任务均已清理。批次与登记控制台仍由管理员掌握。
- 本地回归。跨机脚本和两组上下文定向测试 62 项通过。扩大至核心、Web 和跨机脚本后，默认并发下 12 个 Web 文件有 15 项失败，包含超时。只将并发改为 4，先复测这 12 个文件的 258 项，再运行 `pnpm exec vitest run tests/core tests/scripts/cross-machine.test.ts tests/web --maxWorkers=4`，161 个文件、3,744 项全部通过。未放宽超时或断言。默认并发稳定性仍待核实。类型检查、定向 ESLint、Prettier 和 PowerShell 解析通过。
- 交接。只使用现有确定性模拟模型，未核实时序首帧、计费账本、冲突断流和服务重启等反例，未签收 E04、E05 或 M1a。120 章夹具仅验证文本近章取材与冻结证据，不能说明长篇图谱一致性已通过。未主动压缩上下文。

### 2026-12-28 | #348 M1a D01 #590 托盘恢复与锁屏复测

- 从两轮 Linux 修复已合入的 dev `f41abe1` 起验。旧版 1.5.7 在同一桌面 14 项检查中失败 5 项。重复 TaskbarCreated 可能把已有图标误判为丢失并弹出窗口。锁屏与挂起或远程断开交错后，单独恢复电源或重连可能提前恢复读取。锁定期间无托盘还可能在解锁后失去管理入口。
- 首轮审查。Shell 先修改已有图标，找不到时再登记。仅对测试窗口重复发送重建通知并移除它自己的图标，核实隐藏窗口不被唤起且图标能重新修改。分开记录锁屏、断开和休眠，暂停时关闭菜单、清空显示并只允许关闭工作台，解除全部限制后再刷新。对照解锁及无图标回退。162 独立复核事件交错顺序。
- 二轮审查。旧进程可能接收新版唤醒消息，按会话、用户和程序路径隔离。临时用户目录保留正在运行的 1.5.7，分别升级至 1.5.8 Windows 原生包和 Linux 交叉包。新版本可打开，旧窗口保持隐藏，重复运行新版唤回原窗。管理器首次打开前、显示、隐藏、正常退出和仅终止本轮管理子进程后，独立 stdio 各列出 11 个工具，未配对读稿均拒绝，无自动启动管理器，登记摘要不变。两包均卸载并清除临时用户目录。
- 复测方法。在交互式 Windows 桌面用 Framework64 v4 的 csc 编译 `tests/scripts/windows-desktop-tray.cs`，指定 x64、UTF-8 并引用 System、System.Core、System.Drawing、System.Windows.Forms。传入已按清单核对的包内 maestro-desktop.exe，可附虚构窗口截图输出路径。两包各 14 项通过，150% 远程桌面实际 144 DPI、PerMonitorV2。另用 `tests/scripts/windows-desktop-dpi.ps1` 复测安装向导，管理与安装均覆盖 96 到 192 DPI 模拟往返。
- 交接。未重启用户 Explorer、断开远程桌面、切换系统缩放或改用户显示偏好。重建消息、无图标状态和会话回调注入不能替代这些实机步骤，未配对拒绝也不能代替有效授权下的读稿。#590 继续开放，未主动压缩上下文。

### 2026-12-28 | #348 M1a #534 可选 Skill 与单书授权

- 首轮审查。1.5.7 的三份随包说明仍要求另开书目授权，且找书后提示重领分享码。旧模板缺少可逐条派发的 MCP 示例，新断言收到 0 条，预期 7 条。对照真实 stdio、网页及 162 复核，MCP 查的是本设备已核实的有效单书授权。旧 catalog 解析兼容不等于能新签。只在作者要求新分享时申请。已知书和原申请分别查状态，空列表先核对原申请，不按同名猜书。同步随包说明、仓库独立副本和用户文档。
- 二轮审查。分次 CLI 的 scope 选择器会消耗 project_id，核对书名须传 session_id 和 project_id。补正反例。将随包指引的 7 个参数示例经真实 MCP stdio 校验，业务端只记派发并返回模拟拒绝，未连真实作品。原有契约测试仍拒绝混传、缺字段及旧书目选择器。
- Windows 定向回归。Vitest 的 native-skill、native-mcp、native-mcp-contract、native-mcp-hosts、native-book-page、native-package 六文件 52 项通过。两项分别待 Linux 链接反例和双安装目录。TypeScript、定向 ESLint、Prettier、文档链接及 diff 检查通过。
- 临时中文空格目录实跑。旧包跳过后补装三份说明。共享目录已有同名文件时，命令行安装未给 BOTH 则停留 1.5.7。核对后保留共享文件并正常升级 Windows 原生 1.5.9。逐份核对归属、摘要、登记路径和新内容。工作目录同名诱饵未被使用，离线 doctor 报未指定写作机。卸载移除受管文件并保留手改副本，清理临时目录。
- 交接。未操作用户真实安装，未消费模型额度。真实宿主的自然匹配、显式调用和不触发反例仍需独立实测。#534 不据此关闭，未主动压缩上下文。

### 2026-12-28 | 自部署本地模型接入预验与接口评审

- 基于 dev `3af07c8` 核对 API 组合根、网关和已有计量。工作台目前固定注册模拟模型。只设置模型名不会调用本机服务。用现有 `planCall` 和 32,768 窗口实测，灵感对话可规划，规划对话、整章起草、候选和审核均在派发前返回 `llm.budget_exceeded`。
- 写作开发机本地 llama.cpp 单槽，`qwen4-35b-a3b`。仅发固定连通性文本。普通流输入 35、输出 2，结构化同步和流式各输入 36、输出 7，均得到预期结果。流式结束后另有空选择用量帧及结束标记。同步回执的 13 个缓存 token 已包含于输入。当前 DeepSeek 专用适配器另要求命中与未命中两个字段，不能靠更换地址完成兼容。
- 162 隔离开发副本的现有环境配置、网关工厂、网关、DeepSeek 适配器、流式解析和计量离线基线 6 个文件共 63 项通过。未执行外部付费服务试调。
- [网关 §10.1 评审稿](../backend/services/llm-gateway-spec.md#101-自部署本地推理已确认)列出本机专用配置、窗口取材、流式契约和用量。等确认后才改程序。未修改服务配置，未验工作台的真实回复、业务账本或故障恢复。此处为交接摘要，未主动压缩上下文。

### 2026-12-28 | 写作机本地模型接入、窗口与引用对照

在 dev `3af07c8` 的独立开发副本上执行。保留写作机的原有模型别名、回环监听、单槽和权重分配，备份用户服务后将 32,768 扩为 131,072。临时 262,144 只用于对照，退出后已核对原端口、单槽、模型和 131,072。原联调业务库、设备和 164、168 未切换渠道。以下均为虚构样本。

- **工作台与账本。** 162 回环 Web、API、独立 PostgreSQL、Valkey、Gitea 和无头 Chrome。从开发登录到建书、Director 对话、重开历史、编辑大纲和细纲、生成正文、审核、确认、重开、改稿和重审。第一个版本通过，第二个版本同一把唯一的铜钥匙在同一时刻熔化又完好，报告 `must_revise`，一致性问题指向本章第 1 至 2 段。四次用量的渠道均为 `local_openai`、模型 `qwen4-35b-a3b`，输入含缓存 172、110、647、642，输出 112、69、16、276，外部 API 支出均为 0。第二次审核输入拆为 175 新增和 467 命中。移除本机配置另建空库，灵感对话、起草和审核回归 `mock_writer`。各轮临时容器、网络、卷回收到 0/0/0。
- **两档窗口。** 同一模型对保管钥匙、铜钥匙状态冲突、角色知情冲突各审核一次。128K 默认缓存依次 0.88、5.76、4.84 秒，256K Q8 依次 2.17、6.09、4.82 秒。两组均通过正常样本、要求修改两份冲突样本且证据在对应段落。首例的缓存命中分别为 365 和 0，不能据此推断哪一档更快。显存余量约 1,936 与 1,308 MiB。短样本不能证明 256K 满载或长期稳定。
- **取材与引用。** 使用 `tests/helpers/fog-harbor.ts` 的 120 章原序，询问原件位置、钥匙交接、闻笙所见、末章冲突，未在问题中给答案。每章保留前后各 8 页和中间事件，经本机适配器输入 69,898 token，104.4 秒，四项与章号均正确。另对模型服务直接做容量测试，完整 24 页加事件版本输入 104,066 token，150.3 秒，事实和章节正确，但模型把夹在页间的事件推定为第 12 页。固定问题和全部正文、各章从 1 开始逐段加 `[P序号]`，输入 117,986 token，171.9 秒，模型把原先猜测的第 12 页改为正确的第 13 条。再加上只引用已有编号的要求，输入 118,005 token，172.8 秒，返回第 4、117、118、120 章的 `[P13]`，与原文核对一致。后三次直接测试本机容量，未经过业务预算或图谱，尚未验收百万字或端到端跨章一致性。
- **首轮审查。** 核对本机独占装配、容量不足、错误模型、断流、取消、重复终帧和截断。模拟端点验证同帧和独立用量均守恒，超时、重定向或离线均无云端重发。复核原有 CLI 无模型联验时，旧检查只认 DeepSeek 自身声明的方法，共用实现导致就绪失败。改为核对本机和云端共用的实际声明处，拒绝子类另开入口。吞掉异常反例仍须独立记下 5 次调用尝试和 1 次派生进程尝试。
- **二轮审查。** 分别走直接生成和编辑器「起草一版」。后者的 `director_planning` 已成功，随后 Writer 未生成候选。计量入口只允许模拟适配器，0036 的定价快照也固定为模拟。当时保留该阻断，后续修复见下节和[本机候选计价评审](../backend/services/llm-gateway-spec.md#102-本地候选稿的计价记录已确认)。此处只记录交接，未主动执行上下文压缩。
- **验证结果。** 162 隔离副本用 CI 同代 Node 22.24.0、pnpm 10.30.2 和 `LC_ALL=C.UTF-8` 运行 `pnpm verify`，文档、裸 NUL、格式、类型、ESLint 和 4,765 项测试通过，3 项按条件跳过（付费 DeepSeek、Windows 旧调度和双安装目录 M06）。`pnpm build` 通过。早先 Node 26 直接调用 Vitest 的浏览器存储和 pnpm 路径与 CI 不同。换回 CI 工具后，7 个 Bash 作业暂停探针仍固定匹配英文 Stopped；仅为测试进程设置语言后全套通过。Windows 工作区 `pnpm verify` 因 818 个文件格式检查未通过，抽查未改文件为索引 LF、工作区 CRLF，未做全库改写。Windows 改动文件的格式、项目类型、文档链接、裸 NUL 和 diff 检查通过，LLM 与 120 章定向测试 131 项通过，付费试调跳过。

### 2026-12-28 · 本机候选稿和 #17 网关回放

基于 dev `3af07c8`，Windows 开发工作区和 162 独立副本。作者确认了[候选计价](../backend/services/llm-gateway-spec.md#102-本地候选稿的计价记录已确认)与[网关尝试](../backend/services/llm-gateway-spec.md#103-网关尝试与历史价格已确认)。本轮只用虚构样本、回环替身和本机模型。未将 0056、0057 应用到原联调库或 164、168。

| 范围 | 首轮复核与修正 | 二轮复核与交接 |
|---|---|---|
| 本机「起草一版」 | 规划成功后旧逻辑在 Writer 派发前拒绝本机渠道。0056 按真实渠道生成本机零价快照。仅实际本机适配器和精确模型有资格，保留租约和真实计数。 | 162 网页在独立作者下经 Director、Writer 提交 97 字符候选。原工作稿为空，采用返回 201，保存和重开均逐字相同。Writer 输入 297 未命中、13 命中，输出 69，唯一尝试已响应并结算，外部费用和预留均为 0。回退被 23514 拒绝。Windows 回环测试覆盖冒名、本机有价、缺登记、旧库拒绝、BYOK 和断流。 |
| #417 | 旧版新增用例有 5 项失败。统一终帧校验，拒绝重复结束、终态后继续发内容和错误帧。明确中断有可信用量时按失败结算。 | 12 个选择帧和独立用量帧均还原同一段虚构文字，输入 7（5 未命中和 2 命中）、输出 11。真实数据库核验每种仅一笔。截断、缺用量、模型变化及冲突计数不交付成功。 |
| #418 | 旧路径首字前断开仍重发，甚至对已计费失败重发。改为派发前提交 0057 占位，明确未受理才可再派发。普通账号首次实跑因 ORM 补写终态列 DEFAULT 被拒绝，改为仅写获准列。 | 替身计数核对明确未受理最多两次，裸 429、首字前断线、正文后断流、取消和结算回滚均只派发一次。独立进程发出请求后被终止，按原逻辑 ID 回读待核并阻止重发。进程直接装配遗漏旧名窗口的问题已统一到工厂。 |
| #423 | 旧模型按固定 0.1 系数计命中，百万命中会得到 10 万或 20 万微元。Flash 改为取明确日历和三类独立费率，精确十进制累加后乘倍率、一次取整。 | 冻结样例百万命中平价 2 万、高峰 4 万微元。覆盖两个时段边界、周末、节日、缺日、缺价、非法别名及 50 × 0.29 取 15 的舍入边界。 |
| #426 | 原流水缺少价格版本。新增物理尝试冻结价格、月份、请求名与计划模型，实际响应名随原始用量存于唯一关联流水，数据库独立复核金额。 | 08:59:59 未受理，09:00:00 重发，5 未命中、2 命中和 11 输出乘 1.25 后为 123 微元。次日换价反算不同，原价重算相同。两级累计各 123，跨租户读取为空。重复提交和结算事务失败均无新增流水。 |

**跨模块复核**覆盖 `tests/llm`、`tests/db-integration/gateway-attempts.test.ts`、`llm-gateway-metering.test.ts` 和 `schema-guards.test.ts`。测试重建应用连接和独立派发进程，未重启整机。未通过付费渠道试调，#511 仍需独立授权、真实计价和额度保护。#368 的额度预留与 #369 的付费网页不在此次交付内。这里保留交接摘要，未主动执行上下文压缩。

**最终复验。** 162 隔离库分别在 0056 和 0057 跑通同一网页操作，均生成 97 字符候选，重开与各自的候选相同。另在临时事务内验证 0057 有待核记录时也拒绝降级。两轮工作台与全库测试各自的容器、网络和卷均回收到 0/0/0。原工作台和已有作品未作切换。35 个 TypeScript 与 SQL 文件的有序 SHA-256 校验清单摘要为 `6c09e56b4613a74488c612e70bdad5efedcb07e490e734b00473648b5b5b0665`，依据 Linux LF 副本，最终回收前逐项核验。

- Windows 的 `pnpm exec vitest run tests/llm` 通过 120 项，跳过付费试调。类型检查、改动文件格式、文档链接、裸 NUL 和差异检查通过。
- 162 使用 Node 22.24.0、pnpm 10.30.2。首次安全测试继承 077 掩码，预期为 0644 的靶文件创建时即为 0600。只为普通回归恢复默认测试掩码，保留私有父目录和配置权限。首次全库测试期间同步代码，进程仍缓存旧仓储，出现 `listByRequest is not a function`。该轮不计通过。冻结源码重跑后，`pnpm verify` 通过 4,784 项、跳过 3 项，`pnpm build` 和 `pnpm test:migrations` 通过。独立 PostgreSQL、Valkey 和 Gitea 下 `pnpm test:db` 通过 1,061 项，跳过 6 项（两个 CLI 外部环境入口、依赖 Node Argon2 的 Web 登录、专用连接数测试和两个独立子进程入口）。其中网关、计量与结构定向 47 项全过，未重复计入总数。

### 2026-12-28 | 本机 120 章一致性开发对照

**范围。** Gateway 提交 `8966cd5`、`48aa941`、`82e094d`、`2199ef2` 已同步两端 dev。[推送 CI](https://github.com/lyty1997/Narrative-Maestro/actions/runs/52246370653) 全部通过。以下是在此之后的独立开发验证，使用 162 上的 qwen4-35b-a3b、单进程串行任务和虚构的《航标日志》。复跑命令见[实施计划](../implementation-plan.md#120-章本机开发对照)。网关使用内存测试用量仓库，不读取真实作品，不推断真实作者权限，不运行 #511。

**抽取与取材。** 120 章合计 129,380 个 Unicode 字符（含段落分隔），每批 6 章共 20 次调用。按网关事件汇总输入 121,941 token、输出 7,412 token。第 4、117、118、119、120 章分别提取藏处、交接、未目睹、日期、人物说法，其余 115 章返回空增量说明。版本、原段、主体和客体逐项核对。之后复用同一次全书抽取，改动涉及的章节每次重新抽取，不把复用次数计成独立全书样本。

| 末章审核对照 | 预期与修订后实测 |
| --- | --- |
| 相同末稿，先只给近三章，再加第 4 章的唯一藏处 | 只看近期漏掉冲突。补入证据后要求修改，原文位置分别为 4 和 120 章第 13 段。两次候选版本前缀均为 `20f0cbad3ddb`。 |
| 第 4 章改为九号浮标，末稿不改 | 旧候选被拒，重新抽取后审核通过。Writer 读回由三号变为九号，未沿用旧藏处。 |
| 客观否认交接、声称在场亲见的客观叙述、雾散日变化 | 分别引用 117、118、119 章及 120 章第 13 段。每例均为同一条阻塞问题，结论为必须修改。 |
| 人物发言否认、把日期改回原值 | 均通过，不以发言代替客观叙述，不把相同日期判作冲突。 |

**审查一。** 初版在发言、日期冲突与日期改正三项出错。候选最初只用于检索，发言性质和已匹配的近章原句在审核输入里不突出。保留原正文，增补逐字引文索引和能被原句直接支持的发言归属，明确核对同一事件。修订后 8 个审核对照和 2 次下游读回符合预期。单次审核实际输入上限 5,306 token。

**审查二。** 禁止将无效报告计成成功。单去掉发言归属时仍判对，不能独立归因。单去掉近章原句索引时，冲突日期仍检出，但日期改正后模型要求修改且 `blocking` 与 `blocks_next_chapter=false` 相互矛盾。校验拒绝，带消融的诊断进程以失败退出。已加入同例回归。另覆盖引文错位、Unicode 码点、旧稿和候选变动、其他作品、取消及释放互斥。这里只保留交接摘要，没有主动执行上下文压缩。

**边界。** 取材用汉字二元组匹配，未测别名消歧、多跳因果或复杂叙事。当前是开发集的限定审核，非生产图谱合并、跨宿主调度、百万字容量或盲测签收。

**最终复跑。** 162 隔离副本使用 Node 22.24.0 和 pnpm 10.30.2。默认配置从原始 120 行候选重新开始，重做 6 次换稿抽取、8 次审核和 2 次 Writer 读回。计量输入 49,459 token、输出 1,820 token，费用 0 元，退出码 0。末次报告 SHA-256 为 `f7a6c99dc1a0126941ddd7100ad7fd462355e5a4d4365be12d8b491ad5c2f3cf`。Windows 定向测试通过 156 项、跳过 1 项，162 的 `pnpm verify` 通过 4,790 项、跳过 3 项。两组有交集，不相加。

### 2026-12-28 | #348 M1a E03 批次握手与失败收尾

- 基线。开发端 `c5a14b9` 预期 57 项迁移。独立测试机保留 55 项迁移、ff2 写作服务、e03f1 数据层与 e03g159 批次。核对 `3af07c8` 对应的控制脚本和 1.5.9 双包，分开记证。两普通用户原生包离线运行尾号 `479f1b` 通过安装、两次 MCP 发现与未配对拒绝、卸载。
- 首轮审查。工作台轮尾号 `599923` 的两个客户端均在握手时停止。接收端落盘时较证书生效早 1,412 毫秒。同一证书按两个失败秒验证均返回尚未生效，到达起始秒验证通过。实际双机偏差超出 5 秒。控制端在安装前比较读钟及往返区间，交付前按接收方读钟仅在允许范围内等待，拒绝过期或无效时间。实机预检重测在 clock 停止，未启动第二轮安装。
- 二轮审查。原站未取得双端停止证明时保留现场。失败后仍持有输入管道，父进程又在等证明。开发机 Node 26.15.1 子进程对照中，旧路径须等父端关闭写端，最终释放输入后可独立非零退出。修复仅涉及测试控制和执行进程，未改变设备回收要求。失败轮只读检查原有 13 条禁用记录与归档完全一致，配对申请为零。未计入跨机通过轮次。

### 2026-12-28 | #348 M1a E03 / E04 跨机创作复验

经作者确认，首轮已终止的两个任务均为 `failed-connect`，重新核对空活动登记、配对申请为零、旧库禁用记录和归档一致后，只回收该失败轮的独立资源，保留故障记录。168 由 164 已同步的 UTC 时间一次性校准，复测估计偏差 15 和 12 毫秒。未更改系统信任、时区、时间源或业务时限。失败轮不计入下列连续成功轮次。

实际环境为 164 独立 Linux 和 168 的两个普通用户，原站使用 Firefox，Windows 使用 Edge、独立 EXE 和标准 stdio MCP 客户端。使用虚构材料与零计费模拟模型。两种包均为 1.5.9，旧服务保留 55 项迁移。162 开发机独立复核批次摘要与成功终态。新控制脚本沿用 55 项断言，通过差异核对确认和开发版控制逻辑一致，未替换本批次已经核准的原站 Worker。

每轮从空活动设备和全新业务库开始。分别验证首次配对、补发后旧设置码拒绝、首次设密、密码重登、MCP 无书、取消后仍无书、另一笔申请获批和新进程读稿。按作品 ID 核对正文与版本，拒绝跨书跨租户访问和只读授权下的投稿，拒绝前后比对两个租户的业务状态。两位测试作者均从网页结束授权，独立 MCP 进程回读被拒且列表为空。

随后乙用浏览器创建新书，验证灵感对话、父子大纲、排序、章节安排、生成、审核决定和编辑保存。查看有向差异，将首版恢复为新版本。关闭工作台后重新登录，确认当前正文与首版一致，三个正式版本编号各不相同，第一版、第二版均能独立打开。每轮仅在甲撤权、乙恢复、设备归档、容器网络卷归零、两份临时安装均已卸载后计成功。

| Windows 客户端来源 | 轮次 | 运行号 | 控制端记录时间（UTC） | 已禁用设备数 |
|---|---|---|---|---|
| Windows 原生 | 1 | `301a615b7a9060de8527189e` | 14:33:25–14:37:41 | 13 → 15 |
| Windows 原生 | 2 | `f6a94a9632a691c505711b0f` | 14:38:10–14:42:32 | 15 → 17 |
| Linux 交叉构建 | 1 | `e5254f5fd5f80ebea50faff6` | 14:42:47–14:47:04 | 17 → 19 |
| Linux 交叉构建 | 2 | `65305598301bdb9d444b2786` | 14:47:19–14:51:39 | 19 → 21 |

四轮各自返回 `WORKBENCH RESTORE OK`。独立核对每轮开始时的禁用集合均包含于末次 21 条唯一禁用记录中。164 无待回收运行，用户态容器引擎已停，专用端口均已回收。168 五次工作台运行的两份客户端及关联任务全部清理，未残留受测进程。原生包与交叉包各两轮均通过上述范围。

开发端复测。Windows 跨机编排 34 项通过。162 隔离副本首次全量执行有 7 项挂起测试等待英文 `Stopped`，终端返回中文。改用 `C.UTF-8` 后另有两项 5 秒超时。限定该进程使用 8 个 CPU，不调整断言或超时时间，定向 76 项通过，`pnpm verify` 最终 4,792 项通过、3 项跳过。未运行付费调用。已清理独立验证副本。新原站退出逻辑仅在开发端做过进程对照，未重打本机管理员已核准的批次程序。

交接。仍缺服务端明确拒绝与既有设备独立复用对照，双页冲突、未保存断网、流中断、重启不重复生成和旧机迟到响应等故障场景。首段时序、费用流水另验。页面取消只证明没有授予权限。普通桌面上的自动化无法替代 P01 的默认浏览器、干净账户及网络对照，也不抵扣两款助手的宿主兼容验收。 #606、#593、#594、#607 保留开放。此处仅记录交接摘要，未主动执行上下文压缩。

### 2026-12-28 | #348 H05、H06 与 E02 生产原站和两租户回收

- H05 首轮审查。开发登录不能解决生产首登。显式启用原站后，受邀新户仅创建本人空间，已有用户仅按管理员指定账号和空间激活。Web 生产构建可在未启用配对时显示账号管理。确认窗口、补发、竞争和过期验证沿用 #599 原有 PostgreSQL 证据。新增迁移 0058、0059，保留原站和 Windows 两类会话边界，正常登录与旧委托摘要分开验证。脚本在 SSH 和非交互终端拒绝。
- H05 二轮审查。先复现拒绝响应缺少禁止缓存头，修复后覆盖来源不符、限流服务不可用、超大请求、查询参数与开发登录。Linux 复审发现开发 Cookie 和原站同名。隔离库复现旧会话读取 401、激活却为 409。统一入口校验后，可激活且不误撤销其他入口的会话。另验证旧凭据失效后再读失败、有效原站会话不能替换。162 使用 Node 22 管理隔离库，Node 26.15.1 执行受测进程，14 文件 113 项通过，临时容器、角色和数据库回收。Next 生产构建通过。
- H06 首轮复核首次签发和补发丢响应后只查询。二轮增加配对关闭、过期补发、离开页面后迟到响应、已设密禁用和 Web Storage 明文检查。Windows 默认 Node 24.15.0 的 17 文件 151 项通过。Node 26 自带 Web Storage 干扰 jsdom 时三项失败，限定测试进程使用 jsdom 的存储后同组通过。类型、ESLint、文档、NUL 检查通过。
- E02 首轮。新迁移在 164 两轮独立夹具通过，每轮两租户、三部虚构书、三个私有仓库，可见数 2/1，服务、网络与卷均归零。处理独立配对检查原本只认空历史的问题。运行尾号 f59770 在生产原站恢复并核对 21 条禁用记录，Firefox 两名作者分别激活、退出重登、生成、补发、打开和取消配对。复查引擎已停、测试端口均关闭、登记组件保留。该轮先于 H05 错误响应和旧 Cookie 修正。
- E02 二轮。错实例提前拒绝，运行尾号 a5eea8 经核对唯一直接子进程及当轮清单后在资源齐备时中断，残留阻止新轮，错误运行号回收被拒，原号恢复后清单消失，容器、网络、卷为 0/0/0，禁用记录文件摘要不变。不接触真实账号和收费模型。
- P01 首轮。168 乙普通账号的系统 URL 关联为 Edge，未设置手动代理或 PAC。用系统默认方式启动，合成页面首个来源、异端口拒绝、原来源复用，登录一次、两条分时事件流，临时计划任务和监听已回收。二轮对照发现旧补丁无法应用于当前受限入口，更新后在临时副本验证 `git apply --check`，不向产品安装合成路由。该账号此前已用于联调，未证明全新配置和自动代理状态，未合并为同轮真实 SSH 证据。
- 交接。当前仅验 #33、#42、#38、#77 在 H05 所需的部分。原 55 项迁移的四轮工作台成功不能计入 59 项迁移正式跨机复验。#582 尚缺默认浏览器经真实设备专用入口的同环境对照，#606 另缺服务端拒绝和既有设备复用，#593、#594、#607 仍须复验异常场景。仅整理交接摘要，没有主动触发上下文压缩。

### 2026-12-29 | #348 模型派发与回放证据

- 旧版在同一回环服务上把矛盾拒绝、普通请求、显式传入 fetch 和包装传输都派发了两次，两种顺序的重复用量均误结算。真实 PG 反例 6 项失败。修复后在 schema 前核对 JSON 成员唯一，普通限流只留待核。显式回放仅限直连计数替身与固定测试占位值。
- 首轮审查对照派发、拒绝落库、重连和月累计，补足了普通 fetch 反例。二轮从响应分片、转义等价键、不同对象和顺序回查，补充了 1,024 字节、无效编码和深层扩展边界。保留 JavaScript 数值语义。
- Linux 隔离验证通过 147 项，另有 1 项付费测试未运行。网关与设备 PostgreSQL 验证 29 项全过，临时库、角色和容器已清退。未调用实际模型。本轮按功能记录交接，未主动触发上下文压缩。

### 2026-12-29 | #348 单书选择、交付和本机时钟

- 首轮从写作机失权、同书两份授权和写入顺序反查。旧实现的 41 项对照中 19 项失败。客户端快 310 秒误清凭据，慢一天时取材越过服务端截止 10 毫秒仍可交付。现在按原委托在线确认授权和范围，再交付或结清。复核断线保留原操作号，换发不能代查。
- 二轮从管理窗口、MCP 列表、待查分页和并行创建反查。补上了两份有效授权误显示为空、读第二本时首本被替换和迟到拒绝覆盖延期的反例。真实子进程持有独立创建锁时跳时清理不会误删，强制中断后下次清理可回收。
- 7 组 109 项通过，另 1 项 Windows 双安装目录待验。隔离 Linux 原生安装、升级、四入口和 22 个独立进程通过。独立 PostgreSQL 与临时密钥环 4 组 7 项通过，测试库、角色和容器清退。未连接实机。两轮分别核对并记录交接，未主动触发压缩。

### 2026-12-29 | #348 单书授权的截止精度

- 首轮从真实 API 回读对照数据库，自定义创建、延期后再延和存量微秒三例，旧版均返回两个 409。改为写入前截到 UTC 毫秒，按原作者、空间、书、授权及回读毫秒取回完整原值，锁后保留严格相等校验。三例现在均一笔成功、一笔冲突。
- 二轮令锁等待期间数据库只改变一微秒，旧请求仍被拒，重新读取后才可延长。补上纳秒进位、时区、错租户、幂等回放和 UTC 年份越界。旧浏览器快一天会禁用合规的提交，现由写作机裁决。
- Linux 隔离 PostgreSQL 3 组 25 项通过，临时库、角色和容器归零。网页与共享校验在洛杉矶和加德满都时区各 21 项通过。无表结构或批量改写。按功能整理交接，未主动触发压缩。

### 2026-12-29 | #348 工作台编辑准入和失败回传

- 首轮从真实页面请求和原站错误码反查。旧版八项对照六项失败，资格请求被 Worker 拦下或被网关拒绝，原来可达的 GET 和 POST 也会把 423 变成 502。现由页面和三处检查共享两条精确查询，网关保留原站业务状态。混合开关、变体、错误动词、未知成功码和重定向仍被拒。
- 二轮从回读结果和资源回收复核。交替读取采纳和手写资格，验证空章和暂停章保存、真实 Valkey 争锁、跨机登录退出、越过终态前断流再以原号查回。回环测试保留真实 Worker、HTTP/2 和应用，取代 SSH 字节管道与浏览器宿主。补齐协商分片和等待超时的清理。
- Linux 8 组 78 项及隔离 PG 5 组 50 项通过，测试资源已清退。单独把 API 切到生产配置后，模拟 Writer 在争锁前返回 503，符合 #38 的额度门槛。生产门槛保留。跨机创作步骤待另验，以上不抵扣实机。本轮按功能整理交接，未主动触发压缩。

### 2026-12-29 | #348 独立来宾的计时和双向验签

- 首轮核实旧流程把时钟偏移当作安装失败。样本变量还遮蔽了创建样书的函数，握手后无法继续。改为独立解析公开验证时刻和桌面样书，按本轮样本检查证书窗口，脚本等待与桌面清退按单调计时。旧样本、超范围和截断时刻均不放行。
- 二轮在 Linux 内存签发并通过真实回环 TLS 1.3 双向认证。OpenSSL 仅对本次验证指定参考时间，覆盖正负 48 小时、同一时刻和校验前跳时。旧签发方时钟对照失败。按各自验签端错误码复核过期、尚未生效、不同客户端和地址错误，单纯断流不能作为拒绝原因。
- 洛杉矶时区 Node 22 与加德满都时区 Node 26 各 41 项通过，类型和相关 ESLint 通过。未改系统时间、信任或生产协议。Windows 签发与专用来宾执行仍须独立验收。本轮整理交接，未主动触发压缩。

### 2026-12-29 | #348 两种前台交付与原号确认复核

- 首轮复核。原生前台增加在线复核后，旧回环夹具少了状态响应，8 项失败。补齐真实帧后发现撤权时会提前释放已提交的操作号，只读许可也可能被当作写回执依据。旧版前台在取材后撤权仍会输出。三个反例修复前均失败。现把复核放在两个前台共用的交付和回执确认步骤，原请求明确失败与写入后失联分别处理。
- 二轮复核。逆序检查授权和历史，站内问答必须在作者明确分享的集合内，即使允许对话也不能扩大范围。模拟写入成功后复核连接中断，之前进程只收到两次请求就退出，现在同号查回成功，全程一次写入。原生独立命令共用范围校验，保留旧委托身份摘要。
- Linux 独立集成入口 27 文件 372 项通过，类型和定向 ESLint 通过。另验 Linux 安装、四入口与独立密钥环 22 进程，临时资源清退。双机最终验收另记。此处按两轮审查记录交接，未主动触发压缩。

### 2026-12-29 | #348 关键用例与平台门槛

- 首轮对照。原报告检查把相同文件中无关的 30 项冒烟判成通过。改为逐文件按完整用例名核对，验证报告结果、唯一性及每项执行状态。乱序和两种平台路径均通过，缺项、重复、放入无关用例或跳过任一必测用例均失败。Linux 普通报告在双包模式下被拒绝。
- 二轮复核。独立 PostgreSQL 全量试跑发现旧断言只允许三次请求。原号查回后每次还要在线复核。按实测顺序要求一次提交、两次同号查询、两次核权，并核对唯一落库。把断流与有无回执时过期的对照也列入门槛。定向复验 15 文件 124 项通过，无跳过，临时库、专属角色与容器均清退。
- Linux 检查依赖和 Argon2。Node 22 完整检查 4862 项通过，单独集成 372 项通过。普通检查未执行付费、条件提醒与 M06 双包用例。双包、实际宿主、不同平台对照和最终来宾结果均单列。门槛自身的 7 项对照、类型和 ESLint 已复验。本轮交接记录不等于主动压缩。

### #348 原站邀请权限的两种数据库角色

- 首轮复核。CI 52474900654 的邀请已消费，但测试从环境强取本轮临时角色，原始角色作业没有这个变量。改用测试库已有角色映射。临时空库执行 59 项迁移后对照，旧解析失败，原始应用角色无邀请表读取权，系统角色有读取权。
- 二轮复核。检索数据库测试，角色选择只留在共用映射和安全前检。专属角色下原站登录、书目与共享设备 3 文件 9 项均通过，清退后临时库与角色为零。原始角色完整作业由 CI 执行。上轮另外三项未执行的是两个由父测试启动的子进程入口及专用全局连接上限场景。
- 本轮保留交接记录，未主动压缩上下文。

### #348 双机卸载与创建锁

- 首轮复核。旧索引中断在登记后、凭据就绪前，卸载时即使只有 `checks`，探测也补建了 `owner`。同一临时索引先复现失败再通过。仅实际创建方建锁，探测缺失时不新建，仍在创建的委托继续受锁保护。
- 二轮复核。卸载前识别无目录、仅索引或索引带锁。清退前核实目录和全部文件身份、SQLite 结构、空记录及无活动创建。额外文件、替换、硬链接、清单变化、非空记录或在途创建均保留现场。复测原件原位清空可以正常清退。
- Linux 6 文件 137 项通过，清退 10 项完整名称加入 Linux 与 Windows 门槛。未计入 Windows 配对后双机验收。本轮保留交接摘要，未主动压缩上下文。

### #348 SSH 回执与设备移除时序

- 首轮复核。CI 52474900654 在首次查回的服务端撤权后仍期待客户端拿到回执。把有效期内同号查回和交付前撤权分为两步，第二次只接受无业务字段的失权响应，同时确认原身份无法再取材。独立回环测试覆盖已读到回执后再次撤权、断线和原号不重投。
- 二轮复核。只删公钥仍保有旧连接。先由收到回执的客户端验证操作、依据和执行方，再通过另一设备的原连接确认，触发正式移除。保留空闲连接中止、拒绝重连、另一书可用、写入失联后网页查回以及不重复写入的断言。
- Linux 4 组 57 项通过，隔离 PG 传输、交回、会话与设备 4 组 44 项通过。库、角色和容器均清退。Windows OpenSSH 来宾作业须用新提交复跑。本轮留有交接记录，未主动压缩。

### #348 生产授权与模拟创作分段核验

- 第一轮复核。按真实 API 装配验证生产与恢复后的额度预检均为 503，独立模拟阶段仍须登录并遵守租约。将两位作者撤权、原三本样书未变、登记归属核验设为切换前提。空章、暂停后手写和关闭预览使用各自的操作入口，重读保留同源页。合成浏览器首段后延迟退出 23 秒，写作机已在退出完成前验证暂停。
- 第二轮复核。真实子进程退出时重现探针连接重置，须在原期限内确认拒绝连接，重启后复核取消记录与暂停状态。保持连接与首段后断开均通过，另测行锁超时、假预览、断链、错误终态。批次打包发现 Redis 的可选摘要扩展，禁止在来宾上动态加载；按相同参数打包的租约在真实 Valkey 争用、异常释放和复获均通过。
- 组合复核。连续第六次工作台登录实际返回 429。改为同一作者跨浏览器和服务重启累计登录间隔，保持生产限流。Linux 沙箱 Chrome 在隔离工作台重测，旧码 401、其后八次登录均 200。取消核对后拒读，批准后可读，结束授权后拒读，恢复生产模式后再次核对旧样书和设备归属。
- 生成四次请求对应三个操作号，争锁 423、取消及成功各留一条终态，同号查回未二次生成。恢复后章节为 `APPROVED/done`，三个版本、一次决定和一条生成事件。四笔模拟用量均为零费用。此处是 Linux 隔离证据，Windows 真实 SSH、Edge 和同一候选双包各连续两轮须分别记录。未验收生产额度或付费模型。

### #348 E04 桌面同号查回取证

- 反例。三条数据库终态、一次生成事件和可审核页面无法区分是否实际查回。隔离 Chrome 和 Edge 各向模拟站点发出一次共享 Worker 请求，普通上下文均观察到零次，指定 Worker 均观察到一次。
- 首轮复核。按测试浏览器和工作台来源附着唯一共享 Worker。跨前后两个浏览器核对同书同章、四次响应及操作号关联。覆盖只有三次、换号、重复头、错章、提前查回、缓存和断流。观察失败不得继续提交审核。
- 第二轮复核。HTTP 200 后仍可能在流内失败。仅解析最后一次同号短回放，复用正式 SSE 解析器，检查两帧顺序、请求和任务归属、章节及成功终态。Linux 隔离 Chrome 走真实工作台和隔离 PG，四次生成返回 423、200、200、200，末次短流通过，完成审核与版本恢复。仅比较内存摘要，不落原帧。
- 交接。定向测试 99 项通过，27 项观测对照纳入必测门槛。Windows 另验 Edge 合成流可读。最终同版双包实机和 CI 仍须独立核对。

### #348 批次取消、断链和进程回收

- 反例。旧控制台收到一次取消后再关闭控制连接，子进程退出前实收两次停止调用。旧的一次性信号处理器在第一轮清理中再次收到 SIGTERM 时直接退出。未在真实来宾复现残留。
- 第一轮复核。控制连接、取消和管道错误共用一次停止。保留信号监听直到执行器清理结束。普通账号夹具启动两个独立回环进程组，覆盖取消与断开两种先后次序及清理中再次收到信号，核验仅一次转发、进程正常收回及端口释放。
- 第二轮复核。锁定的 Playwright 会自行响应 SIGINT。隔离 Firefox 159 旧配置退出码 130，未到达延迟收尾标记。批次托管时只关闭一次并完成检查。真实双向 TLS 证实已停止一端不影响另一端，未确认断开则取消同轮等待，禁用继续创作、切换及移除。PG 事务持锁时中止半帧读取，竞争检查由 55P03 转为可立即取锁。
- 组合与交接。127 项定向测试和 5 项隔离 PG 通过，Node 22 与 26 分别三轮各 14 项停止用例全过。Linux CI 核验上述 14 项，Windows CI 增验同号回放。未改变生产入口或设备登记，批次和桌面执行器均须按同一候选重建。真实双机验收由控制端另行执行。

### #348 创建锁回归的持有期限

- 首轮复核。Linux 全量检查中子进程仍在，清理却只留下另一个已登记的委托。独立运行 52 项全过，未据此排除问题。用独立进程和弱引用核实，只保持标准输入不会保留委托，垃圾回收会释放其 SQLite 锁。实际登录路径在等待答复后还会完成登记或清理，持有原委托。
- 第二轮复核。让测试子进程也等待完成登记，回收后再报告就绪。父进程核验中断前未退出，故意强制中断后核验信号才检查残留。Node 22、24、26 分别连续三轮通过，单独撤掉待完成回调，三个版本均复现原失败。核对其它创建调用与提醒进程，未发现同样的悬空持有。
- 交接。定向回归 84 项通过，另 1 项仅 Windows 执行。保留原用例名、断言、超时和门槛。只修改测试与本条记录，不改变安装包、双机执行器或任何产品逻辑。

### #348 生产原站受控退出与批次失败归因

- 首轮复核。旧批次在业务通过、设备已移除后仍停在 HOLD，原站端显示 remove，控制端停在交付证书。锁定的 Next 16.4.6 收到 SIGTERM 完成清理后主动以 143 退出，旧监督器只接受 0。用同一生产登录页复现两次。原来宾没有保存进程退出码，不能据此把那一轮补记为通过。
- 第二轮复核。只在本轮主动关停、没有信号终止且端口已释放时，分别接受 Next 143 与 API 0。真实子进程分别核对两种正常退出、两种错码、提前退出、信号中断和超时强退。API 关停失败时仍回收 Web。PVE 将关停错误归到对应服务，证书送达后控制端只报告写作机返回的受限阶段或等待结果，原有回收证明和保留现场条件不变。
- 交接。生产构建与 Node 22、26 关停核验均通过，新增 Linux CI 用同一生产构建实测。定向回归 130 项、隔离 PG 的 Writer 用例 3 项通过。对照上一轮，桌面执行器和数据检查共 12 个输出文件逐字节一致。须重封装 Linux 批次并同步控制端，双包连续实机验收另计。

### #348 同号查回的网络终态

- 首轮复核。旧执行器在页面就绪时立即检查渲染进程，既可能早于完成通知，也可能在完整回放后收到取消。单看页面和短流又会放过收到两帧后断开的连接。仅在专用浏览器中关联第四次请求的加载与完成事件，保留同号、同章、响应帧和接收字节核对。超时、事件丢失、多个候选、额外重试或任何非零网络结果都失败。
- 第二轮复核。用实际 Worker、对账器和合成响应对照。Chrome 145 逐例新开和复用浏览器各 126 次，各接受 36 个正常回放并拒绝 90 个断流，逐例新开时其中 69 个已显示完成。两次截断触发产品按原号继续查回，最终成功也因请求多于约定而拒绝。Edge 的复用对照曾在发请求前失败，具体阶段未证实，不能归因为断流。独立浏览器 14 种场景由 Windows 端另验。
- 交接。观测、矩阵和网页对账 86 项通过。与同环境上版逐字节核对，写作机批次的 Worker 和控制台均未变化。本项只需更新桌面验收执行器，两平台 CI、全量独立审查与双包实机另验。

### #348 v3 单书详情与回放复验

- 首轮复核。原生端把选书的编号从全部命令删除，导致合法的 `project.show` 在选择委托前就失败。原委托对照成功，旧版 Skill 专项断言又要求拒绝按书核对。作者确认 v3 两种输入均可用。
- 二次核对。对七个命令比较两种输入的最终命令，详情保留同一作品编号，其余命令剥离本地选择字段。拒绝混用、错号、夹带字段和 v2 越界使用。随包说明里的示例实际解析通过。Windows 定向 78 项通过、4 项条件跳过，类型、定向 lint、文档链接和 NUL 检查通过。
- 交接。168 的 Edge 159 独立浏览器回放对照五组各 14 项符合预期，细分观察阶段的版本另过 14 项。Windows 回放矩阵逐条注入跳过，50 项均被拒绝。双包、组合 CI 和整支审查另验。

### #348 未配对安装的失败回收

- 首轮复核。在控制端入口仅替代两端传输，让两台桌面报告等待且临时证书校验失败。旧版停在 `164-client-cert-validity`，没有取消安装。新版同一输入调用一次已有桌面核身回收，仍返回失败并保留原阶段。
- 二次核对。前跳、回拨、安装回执丢失和核身失败都不能判定业务成功。证书开始交付或常规回收后即使回执丢失也不再按空安装清理。任务和安装归属仍由桌面核对，无法确认时报告 HOLD。
- 复查发现管理连接丢失退出事件时会无限等待。限定本地 SSH 收尾时间，超时保留远端待核状态。交付或常规回收回执丢失时也要报告桌面 HOLD。虚拟计时下验证无退出、迟到成功、正常退出、异常退出，定向 96 项通过、1 项 Linux 专项跳过，类型和定向 lint 通过。
- 交接。168 两个普通账号离线安装 1.5.14 交叉包后，在控制端内存中触发配对前失败。保留原失败码，两份客户端和计划任务均已清除，回收凭证没有设备。未调整两机时间。1.5.14 双包 M06 三项通过，完整双包业务另验。

### #348 跨机工作台的注销与持续交付

- 首轮复核。原 Worker 在注销未送达时丢掉引用，另一页匿名退出成功后原书取材仍返回 200。送达后丢失响应也会换掉引用。现仅允许原退出轮次继续，写作机只用同通道原引用和防伪证明的摘要核对已提交的注销。引用不可用时保留待核状态。普通原站的幂等退出保持不变。
- 同源反例。错误的作品分享码返回 `401 cli.grant_invalid` 后，旧 Worker 让另一页的登录对账也返回 401。修复后另一页仍能识别原登录。未送达和回执丢失分别重试后，原书的 `maestro_context` 均被拒绝，另一独立登录的取材正常。仅登录自然过期时两书仍可读。
- 二次复核。原通道在读取草稿期间登录失效仍交付 200，Writer 首帧后也可能继续送出正文。现在交付前同时核实原登录、作者、空间和设备。背压等待或复核中注销、授权信息迟到、归属改变和结束前失效均不能报完整成功。只触发一次原业务，不补发生成。
- 交接。162 隔离 PostgreSQL 和 Valkey 七组 20 项通过，含真实原站、工作台、内存 stdio 至 v3 入口，设备和 SSH 使用夹具。前端、API 及矩阵九组 70 项通过。Chrome 145 双页模拟注销在服务处理前后分别断流，原页关闭后由另一页继续，均核实原登录。新 Worker 的 14 个合成回放对照全部符合预期。生产双机、外部宿主与整支独立审查另验。

## 2026-12-29 · #348 双端协作

- 跨页登录标记的同一决策曾由两端分别询问。已向两个会话同步[双端协作规则](../../codex-rules/rules/codex-workflow.md)。Windows 主线程汇总决策与分工，双方独立 Review，由指定负责人修改。沿用用户暂不变更标记的决定。

## 2026-12-29 · #348 Writer 回放正常结束

- 在 164 和 168 复跑 1.5.14 原生包。独立诊断确认同一次回放的网络完成事件唯一，结束码非零，未丢跟踪。收到有效 done 后的零延时取消会抢在正常 HTTP 收尾前触发。Windows 同一用例延迟 EOF 40 毫秒，修复前取消一次，修复后正常释放。现在自然结束立即释放，未结束最多等一秒，卸载与对账到期仍可直接终止。没有放宽回放断言。
- 首轮独立复核。对照旧版和修订版的正常 EOF、悬挂、迟到语义帧、卸载和窗口到期，均只发一次请求并释放读者。162 独立临时副本经真实网关对照，31 组末次核验延迟或并发从失败变为通过，8 组正常对照不变，超过预算仍拒绝。
- 第二轮独立复核。对照 45 毫秒延迟、终态前后断流、错帧、悬挂和销毁。七文件 208 项通过。保留两项收尾必测用例。页面终态不能代替网络、数据库和回收证据。
- 仍待核实和处置。跨页过期原因、失联后排队写入及仅保留申请号时的按书恢复未在本修订解决。另有已交付终态后 HTTP/2 取消传递的独立反例。新候选须重跑双包，前述失败和诊断不计入验收。

### 收尾期间的预览和用量核对

- 首轮复核。合法终态后立即用上一份已核实状态通知页面停止接收，清理未发布的预览，结算只交给最终返回值。合法终态后紧接错帧仍拒绝，卸载、切换登录及窗口到期均释放读者。
- 第二轮复核。成功、取消、失败、安全拦截在 160 毫秒时仍显示无效关闭按钮的反例已转绿。原短回放取证接受重复用量编号，改用共享校验后，完全重复与大小写变体都拒绝，首次观察的原始编号保持不变。网页和取证均接受不同编号。
- 交接。Windows 九文件 255 项通过，四组 Writer 必测清单逐名核对。两名审查员分别复验。客户端、安装器、原站驱动、批次程序和数据检查的等参数打包对照一致，Web、API 与 Windows 验收驱动需要更新。真实跨机试验仍需单独记录。

## 2026-12-29 · #348 指定作品的跨进程恢复

- 原因。新进程只查已选委托，原助手在作者批准前退出时，本机只留下申请。旧验收先按申请号查询，恰好补建了选书索引。现将跨机首次读取改为先列书，再查原号。MCP、CLI 和托盘共用候选快照，只对当前配置中明确申请过的作品核验原凭据。无作品编号的通用申请仍按原号核对。
- 首轮复核。在 `8eb6a0a` 上，新增的 7 个入口和选择反例失败。162 独立 PostgreSQL 对照中，原程序也无法在批准后首次按书读稿。首版修订恢复了读取，但另一进程在核对待批申请时换发委托，会把原调用转给新委托。同书稳定待批也会被查询两次。Windows 另以 5 个失败用例复现。
- 二次复核。网络访问前在同一事务固定已选和待核编号。换发期间的取材、清单及详情在交付前拒绝，下一次独立调用可用新委托。已指定原号不探测其他申请。待批不替换已选，断线保留凭据，明确失权只退役原委托。162 独立复核交接、迟到拒绝、未明回执及并发重试，错书与错委托未交付，未重投写入。真实 PostgreSQL、私有密钥环和 10 个独立子进程通过，临时库、角色和密钥环已回收。
- 验证。Windows 四文件 117 项通过，4 项按环境跳过。162 在 LF 隔离副本使用 C.UTF-8 及进程 umask 022 运行完整检查，5,018 项通过，3 项跳过，单元和集成必测清单通过。19 个新增用例列入必测。两份 `0.0.348` 隔离测试包分别由 Windows 原生和 Linux 交叉构建，未配对安装的 M06 与 Windows 旧入口清理共 19 项通过。未运行付费模型。
- 交接。本次只验按书恢复。此前 1.5.14 的四轮来宾记录不覆盖新客户端或新验收顺序。跨页失效、失联后排队请求和 HTTP/2 末次核验另行处理。

## 2026-12-30 · #348 登录过期与主动退出

- 反例。d6f71fc 的过期复核遇断线，换页后有效、失效两种登录均误发注销。原因仅保存在旧页面内存。现由持久标记、恢复控制器和 HTTP 动作共同核实原意。
- 首轮复核。覆盖主动退出复用原号、过期仅查询、旧版明确选择。原站和工作台共用核验逻辑，不复用新登录替旧登录撤权。
- 二轮复核。同一轮次调换原因时原持有者不能提交稳定态。用过期动作直接请求注销也未发 HTTP。界面明确区分三种选择。
- 验证。Windows 登录与 CI 清单 9 文件 97 项通过，类型检查和改动代码 ESLint 通过。将换页、动作替换、旧版和界面反例列为必测。失联后的发送隔离和通道末次交付另验。

## 2026-12-30 · #348 工作台失联与撤权

- 反例。d6f71fc 的 Worker 在核验失败后仍把保存发到旧地址，或在 401 后匿名发送。以同一实例的两个端口检查已经排队和再次提交的 PATCH。现由 Worker 在释放队列前检查登录响应与身份，失联时停止流、拒发旧代次请求并通知页面，页面先保全草稿后遮罩，停止登录和操作重放。
- 首轮复核。完整作者配缺失或错误元数据、额外字段或非法分页时，页面拒收而 Worker 仍发送。四项先红后绿。对照当前作者契约逐字段检查，新增同轮换人换空间。编辑器测试先建立工作台登录，再验证保存、423 和原号核对。
- 二轮复核。真实断网、502、超时、丢失原绑定、匿名引用被轮换、非 v7 轮次共六条反例也先红后绿。区分无法继续的连接和有完整业务响应的同轮续办。主动取消、分享码 401 与业务争锁保留原连接，未把失联当作退出成功。数据库用例单列服务端实际收到和未收到退出请求时原号取材结果。
- 验证。Windows 本轮与 HTTP/2 初稿组合 18 个文件 182 项通过。真实数据库、双包、独立复审的最终结果留待集成验收。

## 2026-12-30 · #348 HTTP/2 交付回执

- 首轮复核。原版末次核验失败后，已排队的数据与流关闭顺序可能被误作成功。网关改为同时要求本流唯一完成尾部、正常结束和未取消。旧端在执行业务前被拒。162 新增 33 项反例先红后绿，Windows 别设 JSON、SSE 各三组回环对照。
- 二轮复核。四条长流末次核验未返回时注销，旧逻辑仍占名额。登录核验期间设备退出后仍能交付后续块和尾部。改为取消立即结束等待，限制尚未收敛的后台核验，交付前再核设备。13 个新反例在首版全失败。162 在 Node 22 和 26 各通过 86 项。连续取消达到 256 项未收敛上限后，后续 16 次未增加查询，迟到结果释放后恢复。
- Windows 把两端代码组合，HTTP/2、编辑、Worker 与门禁共 107 项通过。数据库与实机结果按最终版本另列。

## 2026-12-30 · #348 Director 持久失败重放

- 反例。原站返回持久失败证明，跨机工作台在三处不同的响应头筛选中丢失它。相同消息的 503 与 500 两例跨机丢失终态，收到错误值或重复值的对照仍应拒绝。
- 首轮复核。写作机、网关与 Worker 改用同一函数，只有 Director 消息提交的失败响应能带唯一合法值。登录引用、安全策略和缓存仍归各边界控制。
- 二轮复核。以实际客户端经 Worker、回环网关和 HTTP/2 到达作者路由。检查最终错误标记、每次只提交一次，反向注入和非 Director 路由均不透传。
- 验证。两例先失败再通过，错误值、重复值对照通过。Windows 20 文件 336 项通过。13 项 HTTP/2 复审增量合入后，编辑器八项及组合回归再次通过。

## 2026-12-30 · #348 P06 第二轮独立复核跟进（浏览器）

- 5319573 上独立复现两个页面共享核验时，核验发起页取消会允许旧引用继续发出两次 PATCH。现在由 Worker 持有已登录核验的有界寿命，另页关停或正常继续取决于真实结果。明确 401 仅在已登录变匿名时通知页面。
- 真实 waitForWriteOperation 在约 30 秒时先触发，原桥接把它当成手动取消。写、读和原生限时三个反例均能再发保存。沿调用点保留限时原因后，三路均阻止续发。手动取消和登录过期后本人重新登录可继续。
- 复跑 Windows 13 文件 161 项，Worker 31 项对照强制清单一致。保留托盘来源切换、服务器取消边界、最终候选两端复验。

## 2026-12-30 · #348 P05 失联后重开

- 第二轮独立复核确认，单流失败后旧网关还活着，普通开页复用地址会重新连接已终止的 Worker。管理窗口及托盘提供本人明确确认的「重开工作台」，旧页面不自动重试。普通开页仍复用同源。
- 原版本不支持显式重开。新增入口经过关闭、等待退出、设备复核、创建新来源。独立管道对照覆盖正常开页和复核失败，Windows C# 实编、Worker 及门槛合计 40 项通过。实机业务流程与默认浏览器专项证据分别记录。

## 2026-12-30 · #348 P06 共享读取与退出回执复验

- 原始体验反例沿 waitForWriteOperation → requestJson → 冷启动防伪令牌、withQueryReadTimeout → 大纲与章节 Query 实际读取复现。共享层重建通用取消错误后导致后续写入仍能发出。原登录退出回执缺 meta 时，页面拒绝而 Worker 仍长期复用。
- 沿物理查询和共享令牌等待者传递截止原因，统一成功封套判定。新增 11 项从 8 败 3 过到全部通过，含接管、保留其他等待者、补回合法退出回执后只重放合法结果。Windows 28 文件 546 项。集成实机结果另行记录。

## 2026-12-30 · #348 P02 / P06 业务派发与完成回执

- 首次准入和换号此前只受通道级取消保护。单条登录查询迟到时能进入保存，8 条等待会挡住第 9 条。第二轮独立反例进一步定位到限流等待、正文上限读取和 JSON 解码。合法 499,000 字的内存路由对照中，曾在期限内进入路由、过期后调用保存。
- 工作台按请求持有原取消信号。共享解析层在解码和参数校验完成后复核设备、原会话、写作机期限。登录限流等待和首次身份核验限额，不能借核验重试已启动的写入。最终异步复核返回后再同步检查截止，JSON 与 SSE 的交付完成回执都受约束。
- 162 本轮两份增量先后验证，Node 22 和 26 分别复现 15 和 29 条失败。集成后各 52 条均通过。16 组限流检查未结束时第 17 组没有再扣额，结束后恢复。Windows 工作台编辑夹具原先遗漏期限断言，校正后 18 文件 237 项通过，覆盖全部准入及真实 Worker 组合。落库、浏览器和四轮双包单列，不能以本次内存断言代替。

## 2026-12-30 · #348 P05 / P06 跨浏览器写请求

- `6aa10f2` 的 1.5.15 原生包、交叉包在 164 / 168 各连续两轮完成生产登录、只读与撤权、隔离模型的创作和版本恢复。逐轮核对设备退役和双方清理。此记录只覆盖当时的工作台。
- 162 用同一生产页面和真实数据库复现 Firefox 首设返回 403，Chrome 正常。入口的 no-referrer 会使 Firefox 的 Worker 写入带空来源，未到写作机，也未创建会话。仅改引用策略并传空引用仍复现。统一在 Worker 的非 GET 请求声明同源根引用，保留全局策略、禁止重定向和原有来源核验，根 Referer 不能替代精确 Origin。
- 同一新用例在旧 Worker 上失败。换用修正版后 Windows 定向 60 项、Linux 定向 55 项通过，Chrome 145 和 Firefox 159 经真实回环入口的 CI 脚本通过。CI 另逐名核对 Worker 37 项和通道 4 项。
- 162 以最终脚本、59 项迁移、PostgreSQL、Valkey 及回环 HTTP/2 双页实跑，两浏览器各连续两轮通过。每轮精确读回第 2 版，退出无残留登录，20 次写入只带同源根，860 条内部流未转发 Referer，夹具清理完成。回环实验未覆盖真实 SSH，双机与远端 CI 在固定提交上另验。
- 首轮独立复核对照真实消息端口、带正文写入、SSE 与退出。第二轮独立复核另测来源缺失、空来源、异站和端口不符等 8 个写入反例，均未通过，精确来源 2 项通过。两表各用例逐一缺失、换名或跳过的 123 个报告均被拒。

## 2026-12-30 · #348 候选签收及 RF、长期测试计划

- 作者确认 `50cc3e7` 本轮结果。164、168 的 1.5.15 原生包和交叉包分别连续两轮，新工作台均通过生产登录、配对、只读与撤权以及隔离模拟模型创作、版本恢复，逐轮各退役两台设备并核对清理。162 的 59 项迁移和双浏览器对照、两轮独立审查、推送和 PR 各六项 CI 通过。未覆盖的工作台异常、双宿主和模型质量仍分列。#614 保持草稿，未合并 main。
- [RF 计划](../refactoring-plan.md)只登记范围和验收。#615 汇总 #616–#644，替换 A01 到 T01 的直连。首轮按 29 个叶子复算并检查阶段表，二轮回读 GitHub 原生父子和双向依赖，核对 103 个节点、171 条依赖一致。RF 仍待 A01 签收和实施授权。
- [长期测试](../cross-cutting/cross-machine-automation.md#长期无人值守方案)经作者确认。#645 汇总 #646–#655。163 对照 GitHub 复核新增 10 项、20 条依赖，合计 113 个执行节点、191 条直接依赖，未增加产品前置。162 复核实例约束和旧流程提前安装、建库的反例。明确副作用前预扣、停用优先、回收容量和未知写入查回。后台、已有交互桌面、双桌面冷启动与 120 章夹具分列。
- 规划阶段仅核验文档、任务关系及环境基线。164 普通账号引擎未启动，原短批已结束。168 两个普通账号均有交互桌面。既有测试不计入 72 小时或无桌面验收。

## 2026-12-30 · 项目许可证

- 根目录 [LICENSE](../../LICENSE) 与 GNU AGPL 第 3 版官方原文一致。[README](../../README.md#许可证) 和全部 6 份项目包清单明确采用 `AGPL-3.0-or-later`，允许选用第 3 版或后续版本。第三方组件保留原许可。
- 逐份对比确认包清单只新增 `license` 字段，均通过 Prettier 检查。

## 2026-12-30 · #645 长期联调准入、计时与回收预验

- 已推送 [无人值守规划](../cross-cutting/cross-machine-automation.md#长期无人值守方案) `d8b715d` 和 72 小时增量 `a447120`。本次实现基于 `7d396d4`，按功能分组交付到 dev。163 与 162 对照了 16 个脚本与测试的 LF 清单，汇总 SHA-256 为 `cebccd3e2eaeac72452f7738cce76e4a9962ee9261078f372ddb7b0d6c6a80ab`。规划的 GitHub CI 不替代代码测试，未合并 main。
- **#646 UAT01**。固定两台实例和双方账号，分开验证调度、两类构建和两个来宾的身份。初审发现组合候选被撤销后仍能预扣、开批的首轮与场景可替换。改后在开批时绑定原号，换实例、换人、错包、撤销和混装均拒绝。复审发现排队停用或未派发时旧回执仍能领取，改为在两个阶段分别取得 164 和 163 对本次请求的实时确认，168 落盘去重并核对两端所余时间。旧短批只收紧实例核验，保留原本机授权。
- **#649 UAT04**。初审用丢应答、重复原号与未定写入验证只扣一次，纠正待定与失败误报完成。复审用独立连接抢先停用、重开后计时从 1001 回到 801 毫秒、最后提交前等待读锁，发现原状态和新采样可能丢失。现在复核已提交的阶段与停用记录，持久记录经过时间并计入最终提交耗时。162 在相同截止条件下加入 2350 毫秒等待，旧版准备超时仍从 1 轮扣到 2 轮，新版保持 1 轮。派发与签发前已经扣到 2 轮，两项均阻止放行并保留原号。无等待时三项通过。两机无需对时。
- **#654 UAT09**。初审发现仅凭预扣和清理声明可冒充完成。改为核验原号终态、双端独立回收证据与对应设备，失败或待查时不累计。复审验证相邻回收间隔和双端剩余时间。加速夹具按首轮及之后每两小时一轮，覆盖 10 批 37 轮、3 个合成候选、最终同版两种包各两轮。实际 72 小时验收尚未启动。
- **三机预验**。试验 `nm348-recheck-cebccd3`，临时程序 SHA-256 `85583228834a20321bb28d68484ec67069c033b4f89b9da545c1f91a77cf91bb`。163 测试控制端和 164 普通身份使用合成请求，168 两个已登录的普通账号分别在独立的首轮样例领取暂存与启动意图，拒绝旧回执。两次临时任务返回 0，任务与两端专用临时目录均已回收，164 原登记服务仍在。没有安装候选、配对、签发正式许可、操作作品或调用付费模型。
- **#647、#650 与交接**。已获准仅在 164 首次本机核准时开启准备账号驻留，预验仍为关闭，见[运维边界](../cross-cutting/deployment-and-operations.md#专用来宾的长期调试已确认)。168 双桌面的 Edge、合成凭据读回和实时检查通过。无桌面 S4U 任务注册返回 `0x80070005`，保留阻塞。待核准固定管理组件、构建签发端、服务分权、自动换版、实际回收与重启恢复。上述预验不替代后台业务、图形冷启动、双包持续实跑或真实宿主验收。
- **164 驻留预检**。单列[只读脚本](../../scripts/cross-machine/inspect-linger.sh)，LF 摘要 `c8016cf753f4451d4ff1e46922db218e592925528d09ebfe0af148b4772bf1e6`。初审复现查询报错但残留输出匹配、同名服务失败误放行。复审补查目录类型、父目录可访问性、每个触发源和定义过期。162 通过语法与 58 项合成对照。164 曾按预期报 `stale-definitions`。核实只有系统更新后的两个 D-Bus 单元变更，软件包校验通过。仅让准备账号的用户级 systemd 重读配置，核对原 D-Bus 进程和激活时间未变。复检 9 项启用、11 项活动，`Linger=no`。未启用服务、开新批次或更改登录策略。
- **本轮验证**。Windows 类型、定向 ESLint、Prettier 和 4 文件测试通过 97 项，跳过 1 项 Linux 双向证书反例。162 同版 Node 22、26 定向各 56 项通过。Node 22 的 `pnpm verify` 首次中断，完整重跑 5238 通过、0 失败、3 条件跳过。Windows 专属提醒升级另在 Windows 通过，M06 真实双目录和付费渠道未重跑。Windows 现存换行差异导致全库格式检查未过，未批量改写。两轮独立复核与异常对照见 [UAT01](https://github.com/lyty1997/Narrative-Maestro/issues/646#issuecomment-8218499672)、[UAT04](https://github.com/lyty1997/Narrative-Maestro/issues/649#issuecomment-8218506295) 和 [UAT09](https://github.com/lyty1997/Narrative-Maestro/issues/654#issuecomment-8218521681)。

## 2027-01-01 · #645 四项复核与回归门禁

基线为 `85ff4a1`，范围见[独立复核记录](https://github.com/lyty1997/Narrative-Maestro/issues/645#issuecomment-8278038568)。163 负责控制端、长篇评分、联合验证和提交。162 在独立目录交接容量与登记改动，复验两轮归档。以下记录只适用于这些修改。

| 任务 | 第一轮审查及修复 | 第二轮独立审查及复验 |
| --- | --- | --- |
| #648 选版与交付 | 在最后确认期间调换工作台，旧实现仍会启动。每次等待后重读实物、选择与授权，处理准备后站点已占用的状态。 | `4b93958` 在建库、启动、登记前一刻及意图提交处复核。首帧耗时 5 秒再耗时 26 秒、策略读取耗尽更短签名有效期、同帧结束、转送报错均阻止后续交付。正常分片、完成后只丢回执保留实际结果。 |
| #652 登记、退役与回收 | 零可用块或文件节点仍能预扣。按同卷和分卷核算写入峰值，覆盖原件额外空白、回退和公钥发布前许可变化。 | `32d15ad` 修复清卷成功后重读已释放执行器导致误停。准备管道两轮各清理一次，归档从 2 行变成 4 行。归档差异、撤销、活动未清零、收尾失败继续阻止结算。 |
| #653 失联处置 | 任一端选版丢回执时，原程序没有请求停机。由预扣发出到双端清理回执持久化期间共用停机及原号核对。 | `4b93958` 加入真实停用位、清理凭证写冲突和已结算回执丢失。预扣至多一次，未明不重做，不能核实停机时保留原号与现场。 |
| #655 长篇判定 | 同引文下关系反向、知识状态颠倒或额外事实曾误通过。独立约束 120 章首稿、六次改稿及证据段落。 | `116a629` 拒绝空说明、错误冲突摘要、引用旧稿、否定式读回及重复字段。两套长篇测试 31 项通过。历史抽取缓存 `cd25d13c…c1cc4bf8` 的 120 章来源全部匹配，5 处命中，15 个逐项变化全部被拒绝。没有调用模型，理由与建议只核非空，不能评价自由文本质量。 |

- **组合验证**　Windows 8 文件 318 项通过、26 项条件跳过，调度和提醒专项另验 39 项全部通过。按文件与完整用例名逐条回查，这 26 项均在 162 Linux 通过。162 的 Node 22 和 26 各通过容量相关 132 项。Linux 子进程测试首次使用未指定版本的临时包时触发离线 Corepack，换用已缓存的 pnpm 10.30.2 并与 CI 一致使用 C.UTF-8 后 36 项通过。Linux `pnpm verify` 在字节断言与门禁自测名称调整前通过，6,051 项成功、6 项条件跳过。另一个临时副本中，288,000 字节原件的通用深比较单步曾用 6.86 秒。改为完整字节比较，不延长时限、不减样本，保留首中尾、NUL、截断和追加差异的独立对照。18 文件回归 521 项全部通过。完整并跑中另有一次未改动的 Gitea 响应体测试没有到达预置停滞点，同文件原时限重跑 37 项通过。最终候选用 `pnpm test --maxWorkers=8` 重跑，6,051 项成功、6 项按条件跳过，`check-report.ts unit` 通过。
- **门禁核对**　Linux 单元矩阵补入此前漏列的 20 个文件及新增回归。逐项复核发现 45 轮续跑用例改名但总数不变时能通过，门禁自测还存在 5 组重名。修订后两位审查者独立提取 31 个文件的 746 个完整用例名，均与清单一一匹配。Windows 门禁自测 35 项通过。用 Linux 真实通过报告逐文件删除、逐项改名、跳过或重复，2,269 组变体全部被拒绝。有条件豁免的实机专项仍然单列。
- **交接**　普通快照在停用后仍可能被拒绝，此时保留“停机未核实”。未采用待确认的专用停机核验、延长启动等待、独立控制邮箱或双端原件保留方案。未变更来宾、启动 72 小时批次或进行计费调用，未以历史抽取代替新推理、以合成控制流程代替实机回退或双包验收。

## 2027-01-01 · #348 长期联调停机与开批核实

基线为 `dev@f0d024d`。163 负责改动，162 在独立副本逐次应用差异并复验。对应[两端原始反例](https://github.com/lyty1997/Narrative-Maestro/issues/649#issuecomment-8281959255)。以下均为临时队列、受管组件和隔离账本测试。

### #649 控制端

- **首轮复核**　另一连接已写入停止，供稿、写作端预检、桌面预检和开批的 4 处等待仍未取消，预扣、选版和父取消 3 组对照有效。
- **交叉复验**　163 同一组实际计时对照修订后 7 项通过。将监测提前至首次交付之前，在每次交接处复核。复用批次的准备意图已落盘而复核因人工停用或健康失败拒绝时，原先仍遗漏停机。现由首次写入意图的进程负责，未取得意图或已前移的进程不得代停。162 在 Node 22、26 各复验 7 项，保留 2 批 2 轮，未启动下一轮。

### #646 写作端

- **首轮复核**　仅核对签名无法排除同号换批或旧轮迟到。开批未扣轮、已预扣和已结算旧轮 3 个反例在旧实现均失败。
- **交叉复验**　核对接收中、封存和重启后的原件归属。账本在同一事务检查批次、原号、候选、场景和请求摘要并提交停止。明确的归属冲突不触发驱动停机，无法核实本机账本则保留保护性停止。同一服务实例重复接收同批下一轮的原号停止时只中止一次。

### #653 失联

- **首轮复核**　开批已提交而回执丢失，或回读前停止，旧实现留有 1 个活动批次且没有在途轮。
- **交叉复验**　从开批请求可能送达起，丢包、父取消和回读失败共用原号停机。送达后活动批次清零，保留已消费的 1 批 0 轮。结算可能已提交时只按原号查询，不能再停下一轮或重复清理。写作端已停用后普通状态读取继续拒绝，证据不全仍显示停机未核实。

### 组合测试和交接

- 163 的 4 个文件 213 项通过。两端复核控制器和接收端的原号、同号异批、迟到停止、清理与重启。测试只使用合成材料，37、45 轮按夹具时间运行。
- 162 的 Node 22、26 隔离副本首次各 349/350，唯一失败为门禁自测仍要求 63 项。新增 4 项准备事务用例后实际为 67 项。修订仅改该测试的计数，保留原始失败报告。改后由 163 和 162 的两套 Node 运行时分别重跑门禁自测，均为 37/37。其余 10 文件 313 项未改，按相同文件复用原证据。
- 复核 4 组 227 个具名用例。采用 162 实跑的 190 个业务用例名和 163 的 37 个门禁自测名，其他套件用占位数据。对每个用例分别删除、改名、跳过、重复，另对每个文件删除或标为跳过，916 份异常报告均被拒绝。只证明这 4 组的门禁行为。
- 代码及测试差异摘要 `21556ecb…d8b064a4`，不含文档。受影响的 13 个 TypeScript 文件通过 ESLint 和 Prettier，仓库类型检查通过。未启用长期批次，未以局部回归替代完整 CI。

**第一阶段未签收。** 163 另将开批、预扣的原始请求各延迟一次。停机先送达时，迟到请求均被拒绝。停机未送达时，首次抵达的原请求仍分别增加一批或一轮。162 在收件、开批、预扣各复现 3 个同类边界。其中 7 项停机消息丢失，另 2 项在收件失联后控制进程已退出才停用。均未建库或启动创作。[当次停机回执与写入前复核](../cross-cutting/cross-machine-automation.md#在同次停机请求内核实写作机回执已确认)当时尚待确认。未在来宾启用新协议，未动用实机额度或付费模型。

## 2027-01-01 · #348 受管写入与停机证明

按已确认的两项增量复验。163 负责持久队列、写作端许可、停机签回与 CI。162 负责控制端字节流、转送和本机接收。双方在 `f0d024d` 的独立副本按文件和摘要交接。以下均用临时目录、合成身份和本机连接。

### 首轮独立审查和交叉复验

- **#649 交付权。** 一次性清单只能证明签发时的决定。收件、发布或复用、开批和预扣分别由写作端发起新挑战，控制端在持久队列核对意图及阶段。写作端提交前重查，扣账在取得写锁后核对检查点。162 按停机先到、停机丢失、写入已完成三种时序复跑原有 9 组对照。163 复核首次交付及重复到达、应用已退出、未等到轮询就停用、写锁等待超过许可等情况。
- **#646 归属。** 首轮实际内核 UID 夹具仍用旧清单开批，Linux 两套运行时均为 944/945。163 独立复现，并确认绕开上层直接调用旧分派函数时依然转交了开批和预扣两次。现由单清单分派函数直接拒绝，两条真实 Unix 连接先取得同一检查点的许可再竞争预扣，只有一条成功。Linux 入口 8 项连续两遍通过。受管发布漏接复核函数的两项对照修复前错误成功，修复后新件不发布、已有件不确认复用。
- **#653 停机。** 将停止与证明分开。原号停止先落账并通知驱动，使用本次挑战和准备时的检查点核对未开批、开批未扣、复用未扣、已扣四种结果。旧挑战、不同历史、扣次倒退、驱动中止失败及证明丢失均不得签收。保留停用后普通查询拒绝的对照。
- **#649、#653 通道。** 两端均复现尾块写回调受阻时对端已断开但发送方仍在等待。162 在首帧、应答及尾块延迟对照中检出 8 项失败，另在单次核对时限对照中检出 10 项失败。区分允许下一帧和停止监测断线，控制端及转送端各自约束问答耗时。163 独立复验了读端结束、关闭以及合法下一帧先于写回调到达三种结果。

### 第二轮独立审查和交叉复验

- **#649、#653 半帧断开。** 写入尾块受阻时，读端缓冲区中残留的半帧会推迟结束通知。先前仅监听结束事件的版本中，163 在 1、4096、16385、65535、65536、65537 字节后断开，六组仍等待写回调。162 独立使用 Unix 套接字，分别在断开、回调前补齐和回调后补齐三个时序测试，Node 22 和 26 各有 10/18 失败。修订后仅在交互阶段沿用原迭代器提前接收一帧。163 六组断开均停止，边界内分段补齐仍可发布，超限残帧拒绝。162 两个运行时各通过 18/18。
- **门槛。** 163 在 162 另建的独立 Linux 副本上跑过 8 个核心套件 412 项。用报告中的完整用例名逐个删除、改名、跳过或重复，再逐套删除、跳过。其余套件使用合成占位，只测门槛。1,664 份异常报告全部被拒，原报告对照通过。
- **签出之后。** 162 在新的隔离副本分别验证收件、封存发布、开批、预扣四处交付。控制端答复签出后，另一个连接停用账本、许可到期或连接断开，共 12 个反例都没有增加批次、扣次或启动业务。发布中断保留待核现场。有效许可的 4 个正常对照仅产生各自预期的结果。这 16 项单列，不与仓库套件重复计数。
- **Windows 与 Linux 对照。** 163 在 Windows 运行 11 个测试文件，393 项通过，97 项按平台条件跳过。163 在 162 独立目录使用 Node 22.22.0 分两组跑相同文件，412 和 78 项全部通过。用文件名与完整用例名逐项核实，Windows 跳过的 97 项全部在 Linux 实际通过。
- **重复投递。** 162 两个运行时分别复跑 27 项停机时序、53 项读写与分片及 7 项准备权对照。原先可能多写一次的 9 个场景，停机未送达时迟到请求及其重复投递均被拒绝，已落盘后丢回执的对照只保留第一次效果。针对 36 个文件的异常报告各 3,764 份均被拒绝。
- **双端验收。** 162 在两份独立副本分别运行 Node 22.22.0 和 26.15.1，36 个文件各 979 项通过，失败和跳过均为 0。923 个按完整名称核对的必测项一致。双方对照的 29 个实现、测试和门槛文件按路径排序、统一 LF 后的摘要为 `b2c7a046442c50649d910056f1cf3540372701108446b1d00caec82d35a0af8d`。各组数字包含重叠用例，分开记录。
- **交接边界。** 若最后确认已经发出，断线与提交仍可能交错。保留原号和已扣额度，未取得本次停机证明不得推断停机成功，取得证明也要另核实退出、退役、清理与结算。仅在隔离目录核实以上行为。没有在 164、168 替换受管组件或启动 72 小时验收，相关实机条件另验。

## 2027-01-02 · #348 M1a 两项 P1 交叉复验

以 `52f1e24` 为共同基线。163 负责样书生成、上下文、评分、持久调度和 CI。162 负责独立 PostgreSQL 对照及写作端固定入口组合。双方复核对方的失败条件与终态。只使用虚构材料和隔离实例。

### #655 · 120 章双书

- 首轮在同租户双书和异租户同名书分别交换播种顺序。162 使用 PG 16.13 和 59 项迁移，每种顺序单独建库。原实现第二次写入均触发 `23505 / chapters_pkey`，首书 120 章，次书 0 章。原生成器只用章号，取材又固定了首书编号。现按租户、作品、卷和章号稳定生成，保留原样书键与首稿摘要。四组各得到 240 个不同主键，重复播种新增 0 章。
- 163 对照 PostgreSQL 回执、测试及生成器摘要，检查业务池与 HTTP 的读回结果。相同租户使用不同书名和相同章节，跨租户使用同名作品。跨租户读取分别返回空页和 404。物理删章被 `0029` 拒绝，软清退第二本书影响 120 章、1 卷、1 书，再次清退均为 0。第一本书的正文、版本与会话保持原值。专用库、角色、连接归零，临时容器已回收。
- 二审分别置换已绑定的候选与引文，并将正文和候选同时裁为 119 章。旧入口会接受缺失的关系或截断的整书。现在评分与取材重建原文锚点，冻结与评分共用整书归属、顺序和覆盖校验。162 在 Node 22 和 26 分别复验，替换后误取材和误评分均从 7 次降到 0，12 组截断输入全部拒绝。首稿摘要和第二本书单独改稿的前情读回另有正向对照。
- 以上验证长篇夹具。真实模型质量、正式角色调度与图谱合并另验。#646 与 #605 的前置签收保持独立。

### #649 · 163 持久调度

- 首轮将结算已生效且回包丢失的队列重新打开。只调用派发入口时，完成数仍为 0。现在按持久状态选择首次派发或原号只读查回，双方清理证明齐全才结算。回放只观察到 `query` 和 `snapshot`，完成数 1，扣次 1。未派发的待核意图保留原号，重开没有新的请求。
- 二审改用原型上的命令方法，复现复制适配器后丢失方法。调度与结算改为在原对象上调用，恢复路径只取只读依赖。轮间按首轮实际派发和同一次探活计算等待。停止后不再选版。37 和 45 轮模拟均在固化终点重新打开并断言零新请求，不能据此计入 72 小时实跑。
- 162 在同一组方法与属性对照中复现首稿 3 项有 2 项读取了无关属性，二稿 3 项全部通过。163 用本机原型方法重现查回失败，修订后调度、跨机组合及预算套件合计 119 项通过。

### #647 · 写作机固定入口

- 首轮把本机核准、管理器、任务适配、受限收件接入同一服务寿命。服务持锁期间核实绑定，禁用和启用分别核对，拒绝不完整的适配。停用沿用独立的本机路径。163 在 162 另一份隔离副本打乱顺序验证真实套接字、签名、账本、准备与回收，4 套共 136 项通过。服务权限、固定镜像、专用账号和业务进程由测试夹具代入。
- 二审发现测试可能把清理失败误判为预期的监听错误。改为核对失败对象，并独立检查套接字、锁和未启动业务。两端分别注入清理断言失败，确认新用例能检出。163 复跑固定入口、本机核准、登记和收件 4 套共 67 项通过。两组均含同一入口套件，计数不相加。162 在 Node 22 顺序执行和 Node 26 随机执行均通过 10 项入口用例。

### 门禁与交接

- 162 按文件和用例名去重，Node 22、26 各 21 套 639 项通过、零跳过。其中终稿变更只涉及门禁，两端运行时在终稿直接复跑各 109 项。对 228 项单测及 4 项 PG 名称分别删除、跳过、重复或替换，加上缺文件和重复文件，共拒绝 944 份异常报告。为测试报告校验而填入的其他套件不计实测。
- CI 对 5 项归属、4 项 PostgreSQL、3 项持久调度和 10 项 Linux 固定入口用例逐名核对。抽取代表项检验文件消失、跳过和改名。Windows 不代验 Linux 入口。163 长篇、上下文及门禁共 129 项通过，类型、ESLint 和格式检查通过。15 个实现、测试与门禁文件按路径排序、统一 LF 后的清单摘要为 `4b6e0a9ec4b95061a87f070fad70fd73066da76856aa7bb26ed022efeccbdeb4`。
- #645 仍缺 163 常驻进程与固定计划的实际装配、164 普通业务与准备进程、168 实际交付、双端换包和回退、实机连续性。保持原有短批及生产入口不变。本次未部署、未清理专机、未修改预算或启用服务，未签收无人值守与图形重启。

## #348 M1a · #645 启动核验、桌面交付及停机恢复

基线 `46e68e0`。163 汇总，162 独立实现启动时限与写作机停机维护，双方按文件交接并交叉复验。自部署产品、短批、账号及批次额度不变。

### 第一轮审查与反例

- #647、#649 的准备耗时 12 秒、等待就绪再用 19 秒会触发普通请求超时。启动改为总计 300 秒，每次核验上限 120 秒。首帧与独立查询仍限 30 秒。监听完成后、启用登记前再核验。旧测试以空正文代替查账命令，已用完整命令区分查账、选版和转交启动挑战。
- #650 的布尔就绪值不能说明核对对象。控制端改验当次签名，分开控制帧、双包和答复。独占打开后检查普通文件、归属和大小。旧流程对核验后替换的同名原件仍签回执，现在逐件复查，未知文件保留现场。Windows 临时目录实测独占、错序、硬链接和重复发布。
- #648 的上一组包曾在写入新清单前被删除。写入故障在两端复现，改为先暂存验证再切换。常驻驱动停用后持续拒绝运行，停机维护另取本机独占锁，核实双端清退、相邻轮次和原制品。恢复选择不恢复任务、账本额度或作品授权。

### 第二轮审查与交叉复验

- 读完旧包后现场变化，旧实现虽报错，回退标记已经提交。现在持写锁重新核对现场，不在回调中再开账本连接。163 验证登记、归档与本机撤销，162 独立改变公钥、历史和实例，核对原件选择、回退标记、扣次及停止位。
- 桌面入口的首检曾落在计时起点之前。两端复现 270 加 30 秒、295 加 10 秒仍派发。选版及启动均从入口传递同一时钟。270 加 29 秒仍可启动，达到 300 秒即拒绝。独立核验 119 秒可通过，达到 120 秒即拒绝，不延长其他截止。
- 163 的 Windows 调度 24 项通过，含真实文件句柄与临时编译测试。桌面、控制通道和矩阵阶段复跑 151 项通过。最后一次计时调整后定向复跑 99 项通过，未选中用例不计入。Linux 复验明细按实际通过项单列。门禁逐名检查，缺文件、改名和跳过均不抵扣。
- 163 在 162 独立副本复跑终稿 Node 22 的 13 个套件，647 项通过，零失败、零跳过。覆盖控制通道、准入、桌面、双端、管理入口、登记、准备管道、轮次、执行器、协议格式、转送、写作机和门禁。162 的六项现场变化对照旧版三项误切换，终稿全部保持原状。两组有重叠，计数不相加。
- 追加复验发现桌面验包期间的现场变化也可能留下错误的恢复标记。163、162 以同一组独立反例核对。修订前正常对照通过，活动设备、未明写入、任务运行、停止位变化四项失败。修订后在写入及读回前同时复核本机状态和相邻两轮的原记录，五项均通过。Windows 同时覆盖撤销，回退与启动定向六项通过。前述 647 项为本次增量之前的组合结果。
- 本次不在 164、168 装配或启用服务。目录权限切换与回退、实际 SFTP 控制帧交付、双端停机恢复和控制端常驻仍需在专机核准及验收。未启动 72 小时实跑，未关闭父任务，未合并 main。

## PR #614 · 相对 main 的双端审查与交叉复验

审查基线为 `main@47b1f4e` 和 `dev@b84a712`。共同祖先 `ce0e499` 与主分支基线的文件树相同。163 统筹 Windows 客户端、工作台、计量、控制端和门禁。162 负责原站数据库、写作机执行和浏览器旅程。两端各由独立子代理审阅，交换按路径核对过的修订与反例。以下按子任务记录交接，不将重叠的用例计数相加。

### 首轮审查

- M1a 作者与授权。未配置设置码管理员时，两个原站入口返回非标准 404。统一返回不可用错误及禁止缓存头，保留签发权限。另一条路径中，网页会话自然到期后独立委托退出返回 401，随后读稿仍为 200。迁移 0060 在原有外层协议和锁序内按创作周期裁决，保留旧周期的会话检查。自定义截止的创建与延长统一以 UTC 毫秒计算幂等摘要，旧摘要只认原命令，数据库并发比较保留原值。
- 安装与换机。个人配置仅增加启动参数时，升级原先会留下失效的程序路径。安装预览与提交均核实依赖。换机时新设备激活中断，旧目标可连并不能确认新设备。增加原申请的核实、取消和换件对照。
- 网页与旧前台。授权卡曾依赖陈旧列表，旧脚本仍等待已经退役的入口。按原登录和原书只读回查，历史许可可核对及撤回，不再随前台活动续签。浏览器分别覆盖单书、交接、历史书目及授权活动，保留工作稿和账目断言。
- #17 计量。超长等待曾退回默认重试，矛盾明细、输出超限可能记账。以实际请求上限和渠道字段核实终帧，保留未明尝试，不对本机套用渠道特有字段。
- #645 执行与回收。待发布登记时，原号停机也会被完整安装检查挡住。改为只在同一锁内对原号及精确中间态核实停机。桌面先完成时，旧退役流程可能先于写作机完成帧进入核对。改为锁外等待本进程原号的完整结果，取得登记锁后再核实原时限。桌面选版与回收在回件验证完成后检查时限。

### 二次审查与复验

- 真实 PostgreSQL 复核原会话有效、自然到期和已清理，退出后原号只回同一结果，读稿拒绝。覆盖显式注销、跨截止锁等待、升降迁移、时区和亚毫秒同号重放、旧摘要及异参冲突。未设置管理员的 API 组合在 Windows 通过 127 项。
- 二审补到同版显式取消登记后再升级的两宿主序列。原先取消时会遗失引用，修订后仍保留个人入口所需程序。Windows 安装、换机和登记 35 项通过。
- 丢回执后，单书和旧书目操作原先可在读回前再次点击，同一弹窗切换操作还会遗失未明请求。按意图保留原号，读回失败先核对，不能凭列表推断首次提交成功。隔离 Edge 用合成服务响应对照跨页接手、迟到的旧 201、503 后手动恢复与同窗交替收回。真实 Chrome 和数据库旅程另行记录。
- 已有正文或思考却报告零输出、已有思考却明确报告零推理计数，在同帧和分帧均曾被接受。修复后网关仅尝试一次并留待核，真正的空响应仍结算有依据的输入用量。两个适配器 75 项通过，未使用付费渠道。
- 写作机开批、预扣、退役、回收及查回在收帧后再耗时 31 秒，旧实现五项均继续推进。统一让同一窗口覆盖末次核签到结果交付。迟到的结算查回只允许原号重查。保留单次启动核验 120 秒、完整启动 300 秒及已启动业务的独立生命周期。Windows 六轮连续落盘用例在原 15 秒外层测试上限下单跑仍超时，仅把该平台这一个用例的外层限时调至 45 秒，六轮实际约 15.1 秒，未改产品和 Linux 时限。

### 交接边界

- Windows 最终授权卡等 5 份前端测试 52 项通过。包含同窗甲乙两份许可切换、取消另一表单后重试、明确交接冲突后重新确认并换号。两端双机控制器 101 项通过，Linux 另验 25 项时间边界。Windows 对 7 份文件的最终 191 项结果逐名核对必测清单。
- 162 最终组合使用 60 项迁移，在真实 PostgreSQL 上验证 27 套 204 项，包含 31 项网关尝试，全部通过且无跳过。Chrome 先后通过 `cli-m1`、`cli-pair`、`cli-activity`、`cli-catalog`，最后一次交接冲突修订后复跑前台主流程和活动流程，临时资源已清理。对照组只允许 Director 发出相同的 GET，旧断言误通过，补强后必须在原弹窗同时看到核实后的对象和已恢复的确认按钮。
- 关键用例按文件、完整用例名及最低数量核验。缺文件、跳过及改名均有反例。数据库作业增加无交互的单书授权和旧版活动两条 Chrome 路径，与原章节流程分开。
- 原有 1.5.15 双包四轮属于历史证据。本次临时目录、替身、浏览器和数据库回归不替代 164/168 新候选实机、72 小时无人值守、真实助手专项或 #511 付费验收。不据此关闭父任务。
