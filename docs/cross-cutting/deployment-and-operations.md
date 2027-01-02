<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《运维与部署设计（Deployment & Operations）》的设计内容、约束与维护边界。
-->

# 运维与部署设计（Deployment & Operations）

> **状态：设计已确认（2026-07-09 用户确认关键决策，可进入编码）。** 本文是 2026-07-06 六维度评估中「运维外壳缺失（稳定性最弱维）」的正式设计答复，
> 覆盖 GitHub issue #32（readyz）/#34（部署外壳）/#35（备份自动化）/#36（迁移 runner）/#40（metrics），
> 并把 #31（连接池加固，已实现）纳入运维基线。
>
> **决策记录（2026-07-09）**：Gitea 用 **SQLite 后端**（§5.3，2C2G 省一套 PG 连接与常驻进程；章节正文是磁盘裸 git 仓不进库，SQLite 写串行化无压力）。其余安全侧决策见 [`security-boundary.md`](./security-boundary.md) 决策记录。
>
> **真相源关系**：本文是「部署与运维」的横切真相源；与既有文档的边界——
> 备份策略沿用并扩展 [`git-governance.md`](./git-governance.md) §6（原仅覆盖 Gitea，本文补 PostgreSQL）；
> 安全相关的认证/限流/会话/威胁模型在姊妹文档 [`security-boundary.md`](./security-boundary.md)，本文只管「基础设施与网络编排」。

## 1. 目的与范围

M1 内测阶段要让后端系统能在**一台资源受限的服务器**上稳定跑起来、可备份可恢复、失败可观测。本运维切片的部署范围
**只含后端 API + 数据/版本存储**；M1.C 仍在本地/CI 交付并验收完整浏览器闭环，但不把 `apps/web` 生产容器、Caddy 根路径
启用或约 200MB 前端常驻预算塞入 Track C。Web 正式部署由后续部署任务承接，预留的同源路由见 §5。

**为什么单机 docker-compose 而不是 K8s**：M1 是内测，用户只有一台轻量云服务器，单机 compose 用最小运维成本换「一份声明式清单管起全部服务」。类比：compose 之于一组容器，约等于 `systemd` 之于一组服务——一个文件描述「起哪些、谁依赖谁、崩了怎么重启」。多机高可用是 Phase 2 的事，本文不展开。

### 1.1 两阶段部署

| 阶段 | 环境 | 域名/TLS | 触发 |
|---|---|---|---|
| **A｜内网测试** | 内网虚拟机 | 无公网域名；Caddy `tls internal` 自签或 LAN 直连 HTTP | 现在 |
| **B｜生产** | 公网轻量服务器 2C2G | 子域名 `app.<域名>` + Caddy 自动 Let's Encrypt | 内测通过后 |

两阶段**拓扑同构**，只有「证书签发方 + 对外主机名 + 是否暴露公网」不同（见 §5）。这样内网验证过的 compose 编排，升生产时改动面最小。

## 2. 部署拓扑

下图是**生产阶段（B）**拓扑；内网阶段（A）差异仅在 Caddy 证书来源与对外主机名（见 §5.1）。前端为 M1 运维切片未部署项，以虚线标注。

[![Narrative Maestro 单机部署拓扑静态预览](../diagrams/m1-single-host-deployment.archify.png)](../diagrams/m1-single-host-deployment.archify.html)

[打开交互架构图](../diagrams/m1-single-host-deployment.archify.html) · [查看 Typed JSON 图表源](../diagrams/m1-single-host-deployment.architecture.json)

**要点**：① 只有 Caddy 对公网开 443，PostgreSQL/Gitea/Valkey 全在 compose 内网，宿主不映射它们的端口到公网（安全边界详见 [`security-boundary.md`](./security-boundary.md) §7）。② 后端调 Gitea 走容器内网 `http://gitea:3000`，与对外 `ROOT_URL` 解耦。③ 备份到 COS 走同地域内网，不吃公网流量包。

M1 AutoReviewCoordinator 与 API 同进程，不新增 queue 容器、端口或 Valkey 权威状态。扫描独占最多 1 条 system 连接并只暴露
只读仓储；连接、语句和客户端扫描截止、网络静默时的销毁重建，以及角色校验见 `../backend/services/auto-review-spec.md §6`。
专用池不可用时不会主动退出已运行的 API，审核请求保留并按周期恢复；数据库全局不可用仍可能使业务请求失败或令既有共享池启动断言失败，
`/healthz` 不代表审核可用。shutdown 先 stop-admit/停 timer，
并限时回收扫描池，同时交 ReviewerService drain；进程重启只丢低延迟通知，`review.auto_requested` 与 PG idempotency 仍可恢复。

## 3. 资源预算与调优（2C2G 硬约束）

2GB 内存要挤下 PostgreSQL+AGE、Gitea、Valkey、Node，外加 OS/dockerd——**核心纪律是「谁都不能独占内存」**：给每个容器设 `mem_limit` 硬顶，真突发交给 swap 兜底，`mem_limit` 之和留出宿主余量。用你熟的话说：`mem_limit` 是 cgroup memory 硬上限，不是预留；靠「四服务不会同时打满峰值」共存，swap 是 OOM 前的最后一道缓冲垫。

### 3.1 组件 → 内存上限分配表（主机 2048MB）

| 组件 | `mem_limit`（硬顶） | 内部自限 | `memswap_limit` | 说明 |
|---|---|---|---|---|
| PostgreSQL 16 + AGE | 768M | `shared_buffers=192MB` | 896M（+128M swap） | 最重，给一点 swap 余量防 OOM |
| apps/api（Node/Hono） | 384M | `--max-old-space-size=256` | 448M（+64M） | 堆 256 + 非堆 ~100 |
| Gitea（SQLite） | 256M | `GOMEMLIMIT=200MiB` | 256M（不给 swap） | git 子进程尖峰记同一 cgroup |
| Valkey | 160M | `maxmemory 96mb` | 160M（**禁 swap**） | 同实例承载 W+ 租约，禁止提前逐出；满额时显式拒绝新写并告警 |
| OS+journald+sshd+dockerd | ~320M（预留，不装容器） | — | — | 宿主基线 |
| swap file / zram | 2048M | — | — | 仅突发兜底 |

`mem_limit` 之和 = 768+384+256+160 = **1568M**；+ 宿主预留 320M = 1888M < 2048M，留 ~160M 松弛 + 2G swap 接突发。**诚实提醒**：这套配置是「能内测」，不是「睡得安稳」；预算允许时升到 4GB 会宽裕很多。

### 3.2 PostgreSQL + AGE 调优（`postgresql.conf`）

AGE 没有独立图内存池——它把 Cypher **编译成普通 SQL**，一条变长路径 `MATCH (a)-[*1..3]-(b)` 会展开成很多 join/hash/sort 节点，每个节点独立申请一份 `work_mem`，所以**单查询峰值 ≈ `work_mem` × 节点数**。因此 `work_mem` 必须压低、按需 `SET LOCAL` 临时抬，不能全局调大。

```conf
# --- 内存 ---
shared_buffers = 192MB              # ≈容器 25% / 全机 9%，刻意保守（四服务共享 page cache）
effective_cache_size = 512MB        # 只是规划器提示，不实占；按共享后诚实值给，勿谎报 1GB
work_mem = 8MB                      # 压低！AGE 变长路径会成倍申请；重查询用 SET LOCAL 临时抬
maintenance_work_mem = 64MB
max_connections = 30                # 上限带余量；真实并发靠 app 池 ≤15 压制（见 §9）
# --- 2 核机：砍并行与 JIT，防 work_mem 被乘、CPU 被抢 ---
max_parallel_workers_per_gather = 0
max_parallel_workers = 1
jit = off
# --- SSD ---
random_page_cost = 1.1
effective_io_concurrency = 200
# --- WAL/checkpoint 收敛写放大 ---
min_wal_size = 256MB
max_wal_size = 1GB
checkpoint_completion_target = 0.9
huge_pages = off
```

### 3.3 Valkey / Node / 宿主 sysctl

```conf
# valkey.conf —— 同实例承载限流 key 与正确性租约；已存在租约绝不能被内存策略提前逐出
maxmemory 96mb
maxmemory-policy noeviction         # 满额时新写报错；租约 fail-closed，限流按 security-boundary.md 有日志降级
appendonly no
save ""                             # 关 RDB 后台 save，免 fork COW 尖峰
```

令牌桶、租约与 #137 ephemeral side state 等临时 key 仍各自设置业务 TTL；side state 另受 8 pair、30 分钟 idle、2 小时
hard lifetime 限制。`noeviction` 只禁止它们在 TTL 到期前被内存压力提前删除，
不等于允许永久 key 堆积。Valkey 重启会丢失所有非持久化租约，因此 API 必须把连接断开广播给在途 Writer 任务，
令其 abort；任务在不可逆写入前还要再次校验租约所有权。租约的完整语义见
[`concurrency-w-plus.md §2`](./concurrency-w-plus.md)。

```conf
# /etc/sysctl.d/99-nm.conf
vm.swappiness = 10          # 优先回收 page cache，匿名页尽量不换出
vm.overcommit_memory = 1    # Valkey/Redis 后台 save fork 的硬性要求（漏了偶发 save 失败）
```

```bash
# 2GB swap（SSD）——突发兜底，不是常驻运行区
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

**OOM 纪律**：不要 `oom_kill_disable`（内存打满会冻死整机）；让容器被杀 + `restart: unless-stopped` 自愈。可选用 `oom_score_adj` 分级——PostgreSQL 调低（更难被杀），无状态的 Node/Gitea/Valkey 调高（先牺牲）。**Valkey 绝不进 swap**：`memswap_limit=mem_limit`，换出会让限流/租约延迟爆炸；达到 `maxmemory` 时显式失败和告警，不能以逐出租约换取表面可用。

## 4. 容器化与生产编排

**现状缺口**（评估实锤）：仓库只有 `deploy/docker-compose.dev.yml`（dev 用，含 maildev），**无 Dockerfile、无生产 compose、无 restart 策略、apps/api 未容器化**。要补：

1. **`apps/api/Dockerfile`**：多阶段构建（`pnpm install --frozen-lockfile` → `pnpm build` → 运行期只带 `dist/` + 生产依赖），`NODE_OPTIONS=--max-old-space-size=256`，非 root 用户，入口 `node dist/server.js`。
2. **`deploy/docker-compose.prod.yml`**：装配 postgres(AGE)/gitea/valkey/api + 独立 Caddy，关键资源项如下骨架（非 swarm，用顶层 `mem_limit`，不是 `deploy.resources`）：

```yaml
services:
  postgres:
    image: apache/age:pg16
    mem_limit: 768m
    memswap_limit: 896m
    restart: unless-stopped
    shm_size: 128m
    volumes: [ "pgdata:/var/lib/postgresql/data", "./postgresql.conf:/etc/postgresql/postgresql.conf:ro" ]
    healthcheck: { test: ["CMD","pg_isready","-U","postgres"], interval: 10s, retries: 5 }
  api:
    build: { context: ., dockerfile: apps/api/Dockerfile }
    mem_limit: 384m
    memswap_limit: 448m
    environment: [ "NODE_OPTIONS=--max-old-space-size=256" ]
    restart: unless-stopped
    depends_on: { postgres: { condition: service_healthy } }
    healthcheck: { test: ["CMD","node","-e","fetch('http://127.0.0.1:3002/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"], interval: 15s, retries: 3 }
  gitea:
    image: gitea/gitea:1.24-rootless
    mem_limit: 256m
    memswap_limit: 256m
    environment: [ "GITEA__server__ROOT_URL=https://git.<域名>/", "GOMEMLIMIT=200MiB" ]
    restart: unless-stopped
    volumes: [ "gitea:/var/lib/gitea" ]
  valkey:
    image: valkey/valkey:7.2-alpine
    mem_limit: 160m
    memswap_limit: 160m            # 缓存禁止 swap
    command: ["valkey-server","/etc/valkey/valkey.conf"]
    restart: unless-stopped
  caddy:
    image: caddy:2
    ports: [ "443:443", "80:80" ]  # 唯一对公网映射端口的服务
    restart: unless-stopped
    volumes: [ "./Caddyfile:/etc/caddy/Caddyfile:ro", "caddy_data:/data", "caddy_config:/config" ]
volumes: { pgdata: {}, gitea: {}, caddy_data: {}, caddy_config: {} }
```

> **坑**：`caddy_data` 必须是命名卷持久化，否则容器重建丢证书/ACME 账号，生产会触发 Let's Encrypt 速率限制。

3. **应用容器 healthcheck 探 `/readyz`**（见 §7），配 `depends_on: condition: service_healthy` 保证起停顺序。
4. **优雅关闭**：`apps/api/src/server.ts` 接收 SIGTERM/SIGINT 后停止新连接和自动审核接单、收敛 Agent、再释放共享连接；进程级
   强退上限为 45 秒，并保留 `uncaughtException/unhandledRejection` fatal 兜底。生产 compose 应将 `stop_grace_period` 设置为
   大于 45 秒并实测部署配置；这里是设计要求，不表示已完成生产配置或部署验收。

### 本地开发进程关闭

`pnpm dev` 及 API、Web 的独立开发入口由 `scripts/dev.sh` 和 `scripts/dev-manager.mjs` 管理。
启动器和独立监督者用单调时钟检查双向心跳；监督者负责 API、Web 及其 POSIX 进程组。API 和数据库测试入口由 Node 22 的 `--experimental-transform-types` 加载，
受管监听器跟踪 API 和共享包源码及配置，等待旧进程关闭后再重启。之前的 `tsx watch` 最多等待 5 秒，
与 API 的 45 秒关闭预算冲突；[上游实现](https://github.com/privatenumber/tsx/blob/v4.23.12/src/watch/index.ts)
和 [pnpm 信号退出问题](https://github.com/pnpm/pnpm/issues/16964)分别记录了相关行为。

- 终端单次 Ctrl+C 正常完成时，等待受管进程全部退出，根 `pnpm dev` 返回 0；因此调用方不能把 130 当作唯一的中断识别方式。
  API 关闭预算为 45 秒，监听器最多等待 47 秒，监督者在约 50 秒仍未收敛时报告错误并强制终止进程组。
- 在终端前台或后台向 pnpm 发出 SIGTERM，启动命令都会等待本次服务收尾。重复信号沿用正在进行的关闭。终端断开、启动器或监督者异常退出时，存活的一侧负责回收本次进程组。
  `pnpm test:runtime` 的真实 API/Web 由数据库测试监督者在自己的进程组内启动和等待。
  运行时探测结束后最多等待服务关闭 50 秒。已报告监听的 API 和 Web 须在收尾完成后以 0 退出。管理器主动取消尚未就绪的服务时允许 SIGTERM 退出。超时会通知进程组所有者强退。
- 连续保存在旧 API 关闭期间合并为一次重启。已正常监听的 API 若在下一轮重载编译失败，保留 Web 和源码监听，下一次保存会重试。
  初次启动失败、已监听进程崩溃及异常信号会使组合命令失败。前台作业支持 Ctrl+Z 暂停和 fg 恢复，后台作业保留原前台进程组。
  网页及开发 API 默认分别监听 `127.0.0.1:3000` 和 `127.0.0.1:3002`。局域网联调时先核对登录配置和主机防火墙，再分别启动 API 和 Web，给独立 Web 入口显式传入 `--hostname <本机局域网地址>`。Web 仍通过回环地址代理 API。独立 Web 入口也支持 `--port`。
- Next 开发进程可能为遥测发送创建 `detached` 子进程；受管进程的 `spawn` 和 `fork` 将此类子进程留在本次进程组，
  避免 Next 先退出后监督者误判全部结束。此处理依赖 Node 启动选项与 Next 的内部关闭行为，升级 Node 或 Next 时应重新验证。
- 进程组不是 Linux cgroup：程序若自行调用 `setsid` 或通过未受管方式脱离进程组，仍可能逃逸；监督者同时失效、系统崩溃或
  内核不可中断任务也不在回收保证内。若回收失败，不得仅凭启动器消失就停止依赖服务或声称子进程已结束。
- 数据服务不是本次启动管理的子进程。退出后系统会回收进程内存、文件和 socket，数据库处理断线事务；
  已提交的外部操作不能仅凭进程退出视为撤销。不得停止包含其他程序的共享登录会话来回收本项目进程。

Linux 本机已用真实 API/Web 和专属测试数据验证 HTTP 200、单次 Ctrl+C、Valkey 关闭、端口和进程释放；
模拟进程覆盖 7 秒慢关闭、重复信号、后台 SIGTERM、启动器/监督者被强杀、启动失败、热重载及缩短预算的超时强退。
另以脱离子进程做对照：未归组时管理器提前返回，归组后等待其完成。macOS 尚未实测。

### 本机统一服务与测试数据边界

开发、调试、测试和验收共用本机原有 PostgreSQL、Valkey 和 Gitea，不维护独立常驻试用环境。数据库集成测试和
运行时检查从 `scripts/test-db.sh` 进入，先确认配置指向本机同一数据库服务，再以 `template0` 为每次运行创建随机专属库和业务/系统角色；
需要 Gitea 的用例另创建专属测试组织。测试结束后核对归属标记并删除。测试管理账号需具备创建数据库和角色的权限；原有业务库和共享角色不参与测试写入。
直接调用数据库 Vitest 配置而没有专属资源时会拒绝运行。`pnpm test:db -- <测试文件>` 可限定选集。
数据库选集按 Vitest 文件过滤器分配外部资源。真实写仓用例为 `chapter-publish-e2e` 和 `writer-generate-e2e`。
仅 PostgreSQL 的选集可以在 Gitea 停机时运行。回收专属组织时先核对标记、组织 ID 及各仓库的 owner，
逐页清仓，再删组织并验证 404。工作进程持续发送心跳，直至回收和完成通知结束。
运行时检查和 rewrite 测试在工作区 `.vitest/next-apps/` 为每次运行创建独立应用根和类型入口，生产构建可以同时清理自己的 `.next`。API 与 Web 各自绑定回环随机端口，检查读取已绑定地址，并核对健康响应与本次 Web 实例标记。
测试 worker 通过监督者的父子 IPC 接收资源。恢复者先核实并回收进程组，再清理专属目录、组织和数据库，数据库离线也会报告独立清理结果。

三条数据库 URL 的库名放在路径中，角色放在用户名位置。主机填写 `127.0.0.1` 或 `localhost`；当前 postgres.js 无法正确解析 URL 中的 IPv6 字面地址。测试入口先取 URL 显式端口，省略时取 `PGPORT`，两者均省略时使用 5432。测试入口允许连接串携带 `ssl`、`sslmode`、`connect_timeout`、
`idle_timeout`、`max_lifetime`、`application_name` 和 `statement_timeout`，其余查询参数在连接前会被拒绝。
管理连接在建库前核对本机服务的实际库名、角色和集群标识。建立迁移账本和执行每个版本的事务都先向 PostgreSQL
核对这三项及临时库的本次运行标记，任何一项不符便终止该事务。
定向迁移测试只预建带本次归属标记的专属角色。夹具在已核验的维护连接上建库，随后应用该测试所需的版本。对夹具库执行的表结构变更、数据写入、迁移回退和账本引导，都在各自的写入事务内核验目标。
0019 夹具只写入已核实的管理员、临时库名和临时连接串。重建的临时库也须登记本次标记；创建成功后若在标记前中断，清理会保留该库并报告归属问题。

全局连接耗尽实验使用专用本机 PostgreSQL 实例。其管理库为 `nm255_capacity`，连接上限为 6，
为超级用户保留 1 个连接，其他保留连接为 0。将该实例的三条连接串、`POSTGRES_USER` 和 `POSTGRES_DB`
写入私有配置文件后，可执行下列命令。监督者仍会在该实例内创建并核对本次临时库和角色。

```bash
NM_TEST_GLOBAL_CONNECTION_LIMIT=1 NM_TEST_CAPACITY_ENV_FILE=/path/to/capacity.env \
  pnpm test:db -- auto-review-coordinator-saturation.test.ts -t '全局非保留连接'
```

PostgreSQL 角色属于整个集群，仅分库不足以隔离角色修改。本机测试对迁移 SQL 的内存副本映射专属角色名，原始迁移文件保持不变；
本机结果因此不能替代逐字执行原始迁移。CI 配置仍在其独立 runner 上执行原始迁移和共享角色路径，实际 CI 结果需单独核验。
`pnpm test:migrations` 和旧迁移回归使用同一监督者及专属资源；`pnpm test:runtime` 使用随机端口和专属 Web 构建目录。
`pnpm test:valkey` 以测试连接自己的 ID，通过连接同一服务的控制连接断开，不使用连接列表差集；测试租约使用独立键并回收。

监督者在正常结束、启动器被终止或工作进程被强杀后先等待本次进程组，再回收自身资源；清理失败返回非零。
若监督者同时失效或服务不可用，资源可能保留，须先按输出的运行标识核验归属后处理；不能清空共享数据库、共享角色或服务。

### 专用来宾的长期调试（已确认）

仅适用于[长期无人值守方案](cross-machine-automation.md#长期无人值守方案)。普通短批仍按[原有流程](cross-machine-automation.md#e03-运行与排查)操作。以下流程在专用来宾完成本机核准后适用，不能沿用旧批次的权限。

首次核准前以准备账号运行[只读驻留预检](../../scripts/cross-machine/inspect-linger.sh)。脚本只适用于当前 164 首次启用前的基线，核对现有启用项、活动项、默认依赖、套接字和定时器触发的服务、覆盖配置及现有驻留状态。发现差异输出 `STOP` 并以非零码退出，原配置保持不变。正常结果也不能代替本机核准，不可在启用驻留后用它判定服务是否健康。

**168 系统托管的隔离预验。** 按[非交互测试授权](security-boundary.md#168-非交互测试已确认先做隔离预验)由本人在任务计划程序分别登记两个受限账号。核对固定实例、账号 SID、无触发器、最低权限、执行文件及目录权限、参数、摘要和执行时限。每次只启动一个任务。检查原有用户权限和拒绝项，临时许可只对受测账号生效，结束后撤回并逐项核对基线。任务已登记不代表具备批处理登录权。若状态仍为从未运行，先核对本次启动记录及对应账号的批处理失败状态码，不能凭旧结果或任务处于就绪状态判通过。遇到 [0xC000015B](https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-10/security/threat-protection/auditing/event-4625) 先核实该登录类型的授权，不重试密码。恢复前必须确认没有在途任务。

非交互进程分别核实 Session 0、批处理登录、非管理员身份、单独的配置目录和跨进程合成数据保护。独立记录 Edge、到指定写作机的网络、原生及交叉包安装、两次离线 MCP 发现和正式卸载的结果。只报告步骤和退出码。保留桌面时的结果不计作双方均注销后的验证。预验任务没有真实业务启动权限，不能原地替换任务指向的文件来升级为长期任务。完成预验后按任务名、配置与摘要核对再清退。

**164 用户服务驻留已获准，首次本机核准时启用。** 仅限指定实例的准备账号 `lyty`（UID 1000）。现有服务身份 `nm-lab-writer` 不变。先在本机核实实例、账号、用户单元及覆盖配置，保存原有 `Linger` 值。基线包括 D-Bus、发行版的会话迁移、套接字和缓存清理定时器。若出现无关常驻项、用户自定义覆盖或无法说明的新增项，停止启用并核对，不能自行停用其他服务。首次本机核准后才可用 `loginctl enable-linger lyty`，回读 `loginctl show-user lyty -p Linger` 并验证最后一次 SSH 断开及重启后仍只待命。驻留不会授予业务账号访问容器的权限。Rootless Docker 只按轮启停，不启用常驻 Docker、自动登录或通用免密提权。撤回时先验证用量封存、两端已停和所有权。仅当开关原为关闭且仍由本实验独占时恢复原值并回读，否则交本机核实。

1. **准备与分权。** 首次由本机管理员核对两台实例、管理组件版本及配置、账号权限、允许来源和剩余额度。164 的固定系统服务只负责核准动作。准备账号单独管理用户服务和 Rootless Docker，业务账号无权读引擎套接字，候选制品不能成为特权服务的可执行文件、配置或依赖。若需要用户服务在注销后继续运行，先核准涉及的账号及开机策略。参照 [Docker 用户服务说明](https://docs.docker.com/engine/security/rootless/tips/)与 [systemd 服务重启限制](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)，管理服务能重新启动不代表原任务、旧授权可恢复。
2. **换版。** 两端先验证受信清单和各自制品，安装在独立暂存目录。只有空闲、无活动设备、无待查操作、历史封存完整时才可同时选用新版本。强制校验入口、构建身份、版本组合、文件摘要与迁移清单，拒绝不兼容、旧代次或混装。两端回读同一个候选后再启动。任一端失败则双方停调度，回到上一仍受信版本并复核。旧版已撤销或无法对齐时保留现场，不带旧业务库降级。

   **双端回退的保留与复核细节（已确认）。** 当前 168 按轮清退原件，164 只有本机恢复选择的检查函数。停止后不能将旧清单、旧回执或单端恢复当成已回退。由两端固定组件独立保留同一代次内最近一次已清退且已通过的候选原件、签名清单与选择依据，168 的双包保存在受管区，不留在当轮安装目录、用户配置或传送目录。每端只留一组，计入各自容量，空间不足时停止换版。失效、淘汰和代次结束时经归属核实再清退。

   只允许在两端停机、无活动设备、无在途执行、无未明写入且新轮从未写入启动意图时，由本机固定维护组件核对相邻两轮、上轮已结算的双端回执、同一候选、本机实物与当前信任。分别恢复选择后交叉核实回读。任一条件未知或对不上则保留现场和停止位，单边成功也不得运行。保留失败扣次与历史，不恢复旧库、旧任务、旧凭据或业务权限，不增加远程恢复命令或自动续批。覆盖首次即失败、撤销、旧包缺失、单端恢复后中断和重复核验。

3. **限量自愈。** 对尚未派发的只读探活、状态查询或制品传输，最多补试 2 次。业务失败、响应不明、身份和摘要不符不自动补发。连续 2 轮运行失败暂停自动开批，同一环境或程序的失败不能通过换包消除记录。身份、归属、预算、旧写入或清理异常首次即停止。只有查明原因、确认清理和记录处理决定后才能恢复。平台中断按原号查进度，禁止将旧设备指派到新业务库。
4. **冲突与保留。** [登记组件](../../scripts/remote/pairing.ts)会定期清退超期待核的设备，不能将 HOLD 简化为保留数据库。测试服务须让配对、过期处理、回收和封存共享同一实例的互斥控制与执行代次。出现异常先关闭本轮入口，阻止新登记并停用实验服务，排空在途操作，再回读最终登记、归档、受管公钥和数据库。记录已发生的过期处理，不能把它当成本轮主动回收的证明。尚未核实的残留保持隔离，不得重新放行或删卷。不改生产环境的过期规则。
5. **容量预检。** [禁用归档](../../scripts/cross-machine/removal-history.ts)同时受 8,192 条和 2 MiB 限制。[写入登记](../../scripts/remote/registry.ts)的登记文件与公钥清单分别限 1 MiB，[移除路径](../../scripts/remote/remove.ts)还要能写回。开轮前按两台设备的上界和临时文件所需空间保守预留。实际答复在[登记过程中](../../scripts/remote/approve.ts)才生成，落盘前在登记锁内按真实序列化字节复算，逐步覆盖登记、依次移除、归档和原子替换的峰值。保留申请摘要、指纹、原禁用时间的 UTC 微秒和旧记录校验。任一指标预计达到 80% 时预警。不能证明有空间走完登记、移除及归档则拒绝开轮，保留完整禁用历史。规范归档可能先达到条数上限，含移除记录的登记文件可能更早超限。分别验证条数上限、字节上限和临时空间。对现行格式无法达到的组合用边界夹具验证，另测写盘失败、移除空间不足与历史不匹配。
6. **维护与回退。** 人工停止后先封存运行号、用量和退役证据，核对双端停止、登记与禁用归档一致。容量维护只能离线进行，禁止自动截断、删除禁用记录或恢复配对快照。若无已批准的无损迁移方案，保持停止，另审维护设计。恢复前以已撤销的测试设备核对旧权限仍不可用，再用新设备独立首配。撤回长期模式须先停发任务、回收已核实资源、撤销自动开批与开机登记权限，复核受管组件已停止，再恢复本人本机开启的短批次。状态不明时保留数据库和两端现场，不清空账本。

## 5. 反向代理与 TLS（Caddy）

**为什么选 Caddy**：它把「申请 + 续期 TLS 证书」全自动化——生产写一个域名它就自动跟 Let's Encrypt 签好、到期自动续，你不碰证书细节。对无运维经验的场景，这一条省掉最多坑。

### 5.0 浏览器同源路由边界

- 浏览器始终请求当前 origin 的 `/api/*`，不直接访问 `:3002`，Hono API 继续不启用 CORS。
- 本地开发与 Playwright 不要求启动 Caddy；Next.js rewrite 将 `/api/:path*` 代理到 server-only
  `WEB_API_PROXY_TARGET`（dev/test 缺省 `http://127.0.0.1:3002`）。该配置不进入浏览器 bundle，也不能成为业务代码的 API base URL。
- 正式部署时 Caddy 在同一应用域名下把 `/api/*` 转给 API、其余路径转给 Web。M1.C 只冻结并验证这条路由契约；实际增加
  Web 容器、资源限额和启用根路径反代仍属于部署任务。
- 两种代理都必须保留 cookie/`Set-Cookie`、CSRF、trace、idempotency 与 content negotiation headers，并对 Writer SSE
  逐步转发而非 terminal 后缓冲。浏览器 abort 只关闭下游订阅；Writer 是否继续与最终 durable 状态仍由后端任务契约决定。
- 代理不可用或 target 非法时启动/请求 fail loud；禁止退回浏览器跨 origin 直连、通配 CORS 或带 credentials 的临时白名单。

### 5.1 阶段 A：内网测试 Caddyfile（`tls internal` 自签）

```caddyfile
{
    admin off
    # 内网：不申请任何公网证书，只用 Caddy 内置本地 CA
}
https://nm.local, https://192.168.1.100 {
    tls internal                     # 本地 CA 自签（含域名/IP SAN），自动续期
    encode zstd gzip
    handle /api/* { reverse_proxy api:3002 }
    # 内网阶段刻意【不发 HSTS】，避免浏览器对该 IP/主机名长期 pin HTTPS
}
```

> 客户端需信任本地 CA：容器部署时导出 `caddy_data:/data/caddy/pki/authorities/local/root.crt`，在各测试机导入信任库；命令行 `curl --cacert root.crt`。或内网阶段直接走 HTTP、连 `http://<VM-IP>:3002` 也可（内网最省事）。

### 5.2 阶段 B：生产 Caddyfile（自动 Let's Encrypt + 安全头）

```caddyfile
{
    email ops@<域名>              # ACME 账号 + 证书到期提醒
}
(security_headers) {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options    "nosniff"
        X-Frame-Options           "DENY"
        Referrer-Policy           "strict-origin-when-cross-origin"
        Permissions-Policy        "camera=(), microphone=(), geolocation=()"
        Content-Security-Policy   "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
        -Server
        -X-Powered-By
    }
}
app.<域名> {
    import security_headers
    encode zstd gzip
    handle /api/* { reverse_proxy api:3002 }
    # handle { reverse_proxy web:3000 }   # 前端上线后启用
}
git.<域名> {                         # Gitea 独立子域（优于子路径，见 §5.3）
    header { Strict-Transport-Security "max-age=31536000; includeSubDomains"; X-Content-Type-Options "nosniff"; -Server }
    reverse_proxy gitea:3000          # 不套应用 CSP，Gitea 自带
}
```

> **坑**：① `handle /api/*` 不剥前缀（Hono 路由已带 `/api`）；若改用 `handle_path` 会剥掉 `/api` 导致后端 404——二选一必须和后端路由基址对齐。② HSTS 只在生产加，内网 `tls internal` 站点加了会让浏览器长期 pin、日后难撤。③ CSP 上线前用浏览器 Console 核对拦截项，Next.js 内联脚本可能需放宽（nonce 优于 `unsafe-inline`）。

### 5.3 Gitea 反代约定

- **用独立子域 `git.<域名>` 而非子路径**（Gitea 对子路径支持有限、部分 git 操作易碎）。
- `app.ini`：`PROTOCOL=http`（Caddy 终结 TLS 回源明文）、`HTTP_ADDR=127.0.0.1`（只让 Caddy 连，不暴露公网）、`ROOT_URL=https://git.<域名>/`、`REVERSE_PROXY_TRUSTED_PROXIES=<compose 网段>`。**`PROTOCOL=http` 但 `ROOT_URL=https` 是正常的**，写反会重定向死循环。
- 后端调用 Gitea API 走容器内网 `http://gitea:3000`（`LOCAL_ROOT_URL`），绕过 Caddy 省延迟；只有对外 clone/Web UI 才经 Caddy。
- Gitea SQLite 省内存配置（`app.ini` 关 Actions/cron/SSH/LFS/注册/索引，`PASSWORD_HASH_ALGO=pbkdf2` 别用内存密集的 argon2）详见 §6.2 与 Gitea 调研结论。

## 6. 备份与恢复

> 沿用并扩展 [`git-governance.md`](./git-governance.md) §6（原定 Gitea RPO 24h / RTO 4h，仅覆盖 Gitea）——**本文补上 PostgreSQL 备份**，合成「一次任务备齐结构化数据 + 章节版本库」。

### 6.1 存储与传输：腾讯云 COS

- **客户端用 `rclone`（S3 兼容，`provider=TencentCOS`）为主，`coscmd` 为轻量备选**。
- **同地域内网上传，不吃公网流量包**：同地域轻量服务器与 COS 默认内网互通，直接用默认域名 `<Bucket-APPID>.cos.<region>.myqcloud.com` 即可；`nslookup` 返回 `10./100./169.254.` 内网 IP 即确认走内网。**桶与服务器必须同地域**（跨地域走公网甚至不通）。
- **加密**：桶级开启默认 SSE-COS（AES256，COS 托管密钥，免费），脚本无需改动；本方案再叠一层 GPG 客户端加密（下方脚本）做纵深。
- **远端保留交给 COS 生命周期规则**（按 `db/` 前缀 N 天过期删除），本地保留由脚本 `find -mtime` 负责——两者分工，脚本不删远端。
- **凭据最小权限**：为备份单建 CAM 子账号，仅授目标桶 `PutObject/GetObject/DeleteObject/ListBucket`，别用主账号密钥；密钥走环境变量不硬编码。

### 6.2 备份脚本骨架（`/usr/local/bin/nm-backup.sh`）

```bash
#!/usr/bin/env bash
# pg_dump(含 AGE) + Gitea dump → 打包 → GPG 加密 → rclone 上传 COS → 清本地超期
set -Eeuo pipefail
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT      # 资源清理：无论成败都删临时目录
DATE="$(date +%Y%m%d-%H%M%S)"; BACKUP_ROOT=/var/backups/nm

# 1) pg_dump custom 格式（AGE 的 ag_graph/ag_label 作为 extension config 表会被导出）
nice -n 10 ionice -c2 -n7 pg_dump --format=custom --compress=9 \
  --host=127.0.0.1 --username=postgres --dbname=narrative_maestro --file="$WORK/pg_$DATE.dump"
# 2) 全局角色（RLS 依赖 app_user/system_role，恢复端必须先建）
pg_dumpall --globals-only --host=127.0.0.1 --username=postgres > "$WORK/globals_$DATE.sql"
# 3) Gitea（含元数据+全部仓库，停机保证一致性）
docker compose exec -u git gitea gitea dump -c /data/gitea/conf/app.ini --type tar.zst --skip-log -f /tmp/gitea_$DATE.tar.zst
docker compose cp gitea:/tmp/gitea_$DATE.tar.zst "$WORK/"
# 4) 汇总 + GPG 对称加密
tar -cf "$WORK/nm_$DATE.tar" -C "$WORK" pg_$DATE.dump globals_$DATE.sql gitea_$DATE.tar.zst
gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file /etc/nm-backup/gpg.pass \
    -o "$BACKUP_ROOT/nm_$DATE.tar.gpg" "$WORK/nm_$DATE.tar"
sha256sum "$BACKUP_ROOT/nm_$DATE.tar.gpg" > "$BACKUP_ROOT/nm_$DATE.tar.gpg.sha256"
# 5) 上传 COS（内网 endpoint + SSE-COS，见 rclone.conf）
rclone copy "$BACKUP_ROOT/nm_$DATE.tar.gpg"        cos:nm-backup/db/ --s3-no-check-bucket
rclone copy "$BACKUP_ROOT/nm_$DATE.tar.gpg.sha256" cos:nm-backup/db/ --s3-no-check-bucket
# 6) 清本地超期（远端交给 COS 生命周期规则）
find "$BACKUP_ROOT" -name 'nm_*.tar.gpg*' -mtime +14 -delete
```

用 **systemd timer** 定时（`OnCalendar=*-*-* 03:30:00` + `Persistent=true` 关机补跑 + `RandomizedDelaySec=300` 削峰），日志进 journald。

### 6.3 恢复演练（RTO/RPO 靠演练验证，不靠假设）

1. 备一台 **PG16 + AGE 版本完全一致**的实例（AGE 与 PG 大版本强绑定）。
2. 拉回对象 → `sha256sum -c` 校验 → `gpg -d | tar -x`。
3. **先恢复全局角色** `psql -f globals_*.sql`（先有 app_user/system_role，否则 RLS owner/grant 失败）。
4. `createdb` → **先装扩展** `CREATE EXTENSION age;`（关键，AGE 必须先于数据存在）→ `pg_restore`。
5. Gitea：解 `gitea dump` 产物手动归位（官方无 restore 命令）+ `gitea admin regenerate hooks`。
6. 冒烟：起服务 → 后端连 PG + `http://gitea:3000` → 跑一条读路径 → 验图谱 `SELECT * FROM ag_graph;`。
7. **季度定演**，记录实际 RTO/RPO 与踩坑。**辅备**：对每个 project 仓 `git bundle --all` 做廉价内容灾备（章节正文才是核心资产，Gitea 元数据可经 API 重建）。

## 7. 健康探针（#32）

**现状缺口**：`apps/api/src/app.ts` 的 `GET /healthz` 返回**静态** `{ok:true}`——DB/Valkey/Gitea 全挂它照样 200。这是「假健康」：当 liveness 桩尚可，但绝不能当 readiness 门禁（否则负载均衡/编排会把流量打到坏实例）。

**设计**：分层探针，语义分明——

| 端点 | 语义 | 探什么 | 失败时 |
|---|---|---|---|
| `/healthz`（现有） | liveness「进程活着」 | 不探依赖，静态 200 | 编排重启容器 |
| `/readyz`（**新增**） | readiness「能干活」 | `SELECT 1`（app+system 双池）+ Valkey `PING` + Gitea `/api/healthz` | 返回 503，编排暂不给流量（compose healthcheck 探它） |

`/readyz` 探测要**带超时**（复用 #31 的 `connect_timeout`），任一依赖超时/失败即整体 503 并结构化记录哪个依赖挂了（可见性，不静默）。探测结果可短 TTL 缓存（如 2s）避免探针放大 DB 压力。

**实现依赖**：#32 必须复用 #103 在组合根建立的共享 Valkey client 及其 `PING` 能力，不得为探针另建第二套
连接 / env loader；因此 #32 在 GitHub 原生依赖中标记 blocked-by #103。双池与 Gitea 探针可先写纯端口测试，完整
DoD 仍以三类依赖全部接线为准，不能静默省略 Valkey。

## 8. 迁移 runner（#36）

**已落地（自建裸 SQL runner + 账本）**：`scripts/db-migrate.sh` / `db-rollback.sh` 已从「硬编码单文件」升级为**多文件遍历 + 账本感知幂等**。

**账本表** `nm_meta.schema_migrations(version text primary key, applied_at timestamptz not null default now())`：`version` = 迁移文件名去扩展名（如 `0001_business_foundation`）。由 runner 用 `CREATE TABLE IF NOT EXISTS` 引导创建（它无法把「自己被创建」记进自己，故不做成编号迁移），以超级用户 `narrative`（dev）建；**无 `tenant_id`**——对 RLS 守护测试（只枚举带 `tenant_id` 的表）与 Drizzle 漂移守护（只比对显式镜像表清单）双双隐形，符合 [`data-model.md`](../backend/data/data-model.md) §7.3「migration 元数据表不启用 tenant RLS」。**刻意放独立 schema `nm_meta` 而非 `public`**：0001 的 `GRANT ... ON ALL TABLES IN SCHEMA public` + `ALTER DEFAULT PRIVILEGES IN SCHEMA public` 会把 public 下所有表授权给 `system_role`，而 0001.down 的 `DROP ROLE system_role` 只 `REVOKE ON SCHEMA public`、不撤表级 ACL——账本表又不随业务表 DROP，残留 ACL 依赖会让 `DROP ROLE` 失败、CI rollback 步骤直接红。放 `nm_meta` 后账本只归超级用户，运行时角色永不触及，彻底躲开这条依赖。

**幂等语义**：
- `db:migrate`——引导账本 → **受守卫地读取**已应用集合 → 升序扫 `migrations/NNNN_*.sql`（排除 `*.down.sql`）：已记录的**跳过**，未记录的在**外层事务** `BEGIN; <迁移 SQL>; INSERT schema_migrations; COMMIT;` 里 apply（应用与记账**原子**，杜绝半应用漂移）。重复跑 = 全跳过的 no-op。
- `db:rollback`——引导账本 → **受守卫地读取** `version DESC` 集合 → 逐个跑 `migrations/<version>.down.sql` + `DELETE` 账本行（同事务）。账本空 → 干净 no-op（空库 rollback-first 不再依赖各 down 脚本自身 `IF EXISTS`；但 down 脚本仍保留 `IF EXISTS` 作纵深，容许被直接手动执行）。
- 两个 runner 都必须先以 command substitution 捕获完整查询输出并检查退出码，再解析行；连接失败、SQL/schema 错误与合法空结果严格区分。任何账本查询失败都在执行 migration/down 之前明确退出，禁止把未知状态当 fresh/empty。Bash process substitution 的子进程退出码不受外层 `set -e` 保护，不得用于承载外部账本查询。

审核基线迁移 0014 和 0017 通过 `DATABASE_URL` 连接同一管理库，复用服务端 v1 校验器。runner 先核对 Compose 目标的集群身份、数据库与用户，再用同一事务执行预检、DDL 和记账。预检失败时按报出的 Rule 或章节 ID 核对原始数据，完成显式修复后重跑 `pnpm db:migrate`。
在审章节只检查活动项目中仍可读取的章节。预检使用章节详情的投影条件，已成功的请求不能仍处于在审状态，最终失败事件须与同一请求的 `failed_final` 幂等记录匹配。旧版无请求章节由 0019 持锁复查后写入只读历史标记，详细兼容与 fail-closed 边界见 `../backend/services/auto-review-spec.md §4.1`。升级前备份并停止旧应用写入；全部迁移完成前不得启动新应用。存在历史标记时 0019 禁止回退，不能以删除标记的方式绕过。

### 8.1 M1.C.07 草稿来源协调升级（D8、#329）

M1 先采用停写升级。新旧写服务同时在线只在生产前另行评估，本轮不承诺滚动兼容。以下是实施和演练要求，不代表已执行升级。

1. 确认目标和备份，关闭写入口，排空在途请求与后台写入，核实所有旧服务实例已停止。无法证明旧写入已停止时保持停写。
2. 用既有迁移工具按[数据模型](../backend/data/data-model.md)增加来源列和约束。核对旧稿内容、版本、会话和时间未变，
   未知来源保持未知。迁移未完成禁止新服务写入。
   `0023` 以 NOWAIT 取得章节表独占锁，发现目标库仍有业务、系统角色或已知写入池连接时中止。
   此检查只能发现当时可见的连接，不能证明断连的旧实例已退出，仍须在部署端停用其重启和重连。
3. 配套更新 API、Web 和相关写入进程。核验旧页面缺少必要比较字段时请求被拒，提示保留本地修改并更新客户端。
   用已知、未知、无稿和空串验证读写与冲突，确认旧服务无法重新参与写入后恢复入口。
4. 失败时维持停写。降级不得删除仍有价值的来源或让旧服务静默接管未决草稿。存在会丢失的来源时拒绝破坏性降级，
   优先向前修复。保留数据的库不以全量 rollback 试错。仅在隔离库演练空库往返、历史稿升级、有来源时拒绝降级及中途失败。

### 8.2 新增迁移

**加一个迁移的标准流程**：
1. 建 `packages/core/migrations/NNNN_desc.sql`（up）与 `NNNN_desc.down.sql`（down，与 up 严格对称、每条 DDL 带 `IF EXISTS` 保证可空跑）。子对象的 `DROP ... IF EXISTS` 不保护父表：例如删列必须写 `ALTER TABLE IF EXISTS ... DROP COLUMN IF EXISTS ...`。`NNNN` 四位、字典序即执行序。
2. 若改表结构：同步 `packages/core/src/db/schema.ts` 的 Drizzle 镜像（列名 / 可空），否则 `schema-guards.test.ts` #11 漂移守护会红。
3. 若**新增业务表**（带 `tenant_id`）：在 up 里 `ENABLE`+`FORCE ROW LEVEL SECURITY` + 建 policy + 给 `app_user`/`system_role` 显式 `GRANT`（写权限最小化），否则 #12 RLS 守护会红。系统/元数据表（无 `tenant_id`）不需要。
4. 若引入有限集合字段：三处枚举同步（DB CHECK/enum、`core` 类型、`shared` wire z.enum，见 known-issues 0002 条）。
5. 对需要保留数据的本地库，先核对目标、备份并停写，再按授权执行 `pnpm db:migrate` → `pnpm db:roles` → `pnpm db:check`；
   不在该库执行 `pnpm db:rollback` 做测试。原样 up/down 往返在不会影响本地共享角色的环境验收；当前 CI 的独立 runner
   执行对应迁移回归，本机共享服务的角色隔离改造及原样迁移验收边界见 §4 的待确认方案。

**过渡态（现存无账本的库）**：账本引入前用旧 runner 迁移过的库可能有业务表但 `nm_meta` 账本为空；直接跑新
`db:migrate` 可能重放 0001 并撞上已有表。此时先停止迁移，核对数据、账本和备份，再确定处理方案；
不得因它被称为 dev 库就假定数据可丢弃或删除原有数据卷。CI 自建空库的行为不能推广到需要保留的数据。

**生产遗留**：runner 仍靠 `docker compose exec` 进容器灌 psql；生产需改为**脱离 dev 容器、用连接串独立跑**（compose 一次性 job / 部署步骤），归 #34 部署外壳一并处理。

## 9. 连接池（#31 已实现，纳入基线）

`packages/core/src/db/client.ts` 双物理池（app_user / system_role）现已注入健壮性选项（commit `a60ccff`）：`connect_timeout` 10s / `idle_timeout` 30s / `max_lifetime` 30min + `statement_timeout` 30s / `idle_in_transaction_session_timeout` 60s（GUC 硬上限）+ `application_name`（`nm-app`/`nm-system`，`pg_stat_activity` 溯源）。各项经 env 可覆盖（`DB_*`，见 `.env.example`）。

**与 §3.2 的协同约束**：app/system 双池各自 `max` 默认 10，AutoReviewCoordinator 专用池再最多 1 条；单 API 实例上限为
`2 × DB_MAX_CONNECTIONS + 1`，默认最多约 21 条。容量必须按 `API 实例数 × 上式 + 其他服务/管理/备份 + PG 保留连接 ≤
max_connections` 预算；文档中的 `max_connections=30` 是设计基线，不能代替生产实测。调整 `DB_MAX_CONNECTIONS` 前须同时考虑
双池与专用池，不能用 15 假设在 30 连接上仍有管理余量。扫描不可用的日志不等于最老请求年龄指标，积压告警需另行建设。

## 10. 可观测性（#40）

**现状**：结构化日志已就绪（pino + request_id/trace_id，见 `request-context`），但**无 metrics**（无 prom-client/OTel）。

**设计（M1 最小化）**：引入 `prom-client`，暴露 `GET /metrics`（**仅内网**，不经公网 Caddy，或加 basic-auth）。首批指标：HTTP 请求量/时延/状态码直方图、双池连接使用率（`application_name` 维度）、幂等 UoW 结果分布、限流命中数（对齐 [`security-boundary.md`](./security-boundary.md) §5）、`onBackgroundError` 计数（tx3/补偿次级失败可见）。Prometheus+Grafana 接入是 `phase1-scope.md` M5 承诺项，本文只落「暴露端点 + 首批指标」的钩子，不铺全套面板。

## 11. 密钥与环境变量管理

- **生产密钥绝不落仓**：DB 密码 / `GITEA_ADMIN_TOKEN` / GPG 口令 / COS 密钥走宿主 `.env`（`chmod 600`）或密钥管理，仓库只留 `.env.example` 占位。
- **dev 自动化同样强制私有配置**。初始化通过 `scripts/lib/env-file.sh` 在 `umask 077` 下创建文件，已有普通文件若仅额外开放读取，可在准备阶段收紧至 0600。符号链接、非当前用户文件和他人可写的配置均须拒绝。执行配置内容时核验实际打开的文件并从同一描述符加载。Gitea token 写回使用 0600 临时文件原子替换。
- **dev 端口默认仅本机**：`docker-compose.dev.yml` 的 PostgreSQL、Valkey、Gitea HTTP/SSH、Maildev Web/SMTP host mapping 全部显式绑定 `127.0.0.1`；远程联调不提供隐式默认开口，需开发者自行作受控显式覆盖。
- **`.env.example` 已清理（#46，2026-07-14）**：删除陈旧的 `NEXTAUTH_URL/NEXTAUTH_SECRET`（方案甲已弃 NextAuth 运行时），补齐 `PORT/AUTH_DEV_CREDENTIALS_ENABLED/DEV_AUTH_*/SESSION_TTL_DAYS/GITEA_TIMEOUT_MS`，并在文件顶部标注**环境变量真相源是三个 zod loader**（`apps/api/config/env.ts`、`core/db/env.ts`、`core/adapters/gitea/env.ts`），`.env.example` 仅为样例清单不参与校验。
- **`PORT` 已收编（#46，2026-07-14）**：`server.ts` 不再直读 `process.env['PORT']`，已纳入 `apps/api/config/env.ts` 的 zod `EnvSchema`（`z.coerce.number().int().min(1).max(65535).default(3002)`），越界/非数字在启动配置校验阶段 fail-fast，`server.ts` 直接用 `config.port`。

## 12. 落地路线图

设计确认后，按此顺序推进（架构项，先设计后编码）：

| 优先级 | 项 | issue | 依赖 |
|---|---|---|---|
| P0 | Dockerfile + `docker-compose.prod.yml` + Caddyfile（A/B 两态） | #34 | — |
| P0 | 备份脚本 + systemd timer + 首次恢复演练 | #35 | COS 桶就绪 |
| P0 | `/readyz` 分层探针 | #32 | #103 共享 Valkey client |
| P1 | 迁移 runner + `schema_migrations` 账本 | #36 | — |
| P1 | `/metrics` + prom-client 首批指标 | #40 | — |
| — | 连接池加固 | #31 | ✅ 已实现（`a60ccff`） |

**内网测试（阶段 A）先行**：先用阶段 A 的 compose + `tls internal`/HTTP 在内网 VM 跑通冒烟（起服务 → `/readyz` 绿 → 一条业务读写 → 一次备份+恢复演练），再升阶段 B 接公网子域名。

## 关联文档

- [`security-boundary.md`](./security-boundary.md)——认证/限流/会话/威胁模型/网络暴露（安全侧真相源）
- [`git-governance.md`](./git-governance.md) §6——Gitea 备份原始约定（本文 §6 扩展之）
- [`concurrency-w-plus.md`](./concurrency-w-plus.md)——Valkey 短租约（W+ 并发；本文只管 Valkey 资源配额）
- `phase1-scope.md` §4.4 / M5——运维成本与监控的 Phase 1 承诺（本文落地其部署/备份/监控部分）
