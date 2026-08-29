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

```plantuml
@startuml
title Narrative Maestro 单机部署拓扑（M1·生产阶段）
skinparam componentStyle rectangle
skinparam defaultTextAlignment center
skinparam shadowing false

actor "用户浏览器" as user
cloud "腾讯云 COS\n同地域·内网上传\nSSE-COS 加密" as cos

node "轻量云服务器 2C2G / 50GB SSD / +2G swap" as host {
  component "Caddy\n:443 唯一公网入口\n自动 TLS + 安全响应头" as caddy

  package "docker-compose 内网 bridge（服务仅容器内互通）" as net {
    component "apps/api\nHono :3002\nmem_limit 384M" as api
    component "PostgreSQL 16 + AGE\n:5432  mem_limit 768M" as pg
    component "Gitea (SQLite 后端)\n:3000  mem_limit 256M" as gitea
    component "Valkey\n:6379  mem_limit 160M" as valkey
    component "apps/web (Next.js)\nM1 运维切片未部署" as web
  }

  component "备份脚本\nsystemd timer 每日" as backup
}

user --> caddy : HTTPS 443
caddy --> api : "handle /api/* -> :3002"
caddy ..> web : "（未来）/ -> :3000"
api --> pg : 双物理池 app_user/system_role
api --> gitea : "http://gitea:3000 (容器内网)"
api --> valkey : 限流令牌桶 / W+ 短租约 / ephemeral side transcript
backup --> pg : pg_dump (custom)
backup --> gitea : gitea dump
backup ..> cos : rclone 内网上传
@enduml
```

**要点**：① 只有 Caddy 对公网开 443，PostgreSQL/Gitea/Valkey 全在 compose 内网，宿主不映射它们的端口到公网（安全边界详见 [`security-boundary.md`](./security-boundary.md) §7）。② 后端调 Gitea 走容器内网 `http://gitea:3000`，与对外 `ROOT_URL` 解耦。③ 备份到 COS 走同地域内网，不吃公网流量包。

M1 AutoReviewCoordinator 与 API 同进程，不新增 queue 容器、端口或 Valkey 权威状态。API 启动完成 DB/event schema 校验后立即
恢复扫描，运行期周期扫描；shutdown 先 stop-admit/停 timer，再交 ReviewerService drain 当前任务。进程重启只丢低延迟通知，
`review.auto_requested` 与 PG idempotency 仍可恢复；完整生命周期见 `../backend/services/auto-review-spec.md`。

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
4. **优雅关闭已就绪**：`apps/api/src/server.ts` 已实现 SIGTERM/SIGINT → 停新连接 → drain 双池 → 10s 超时强退 + `uncaughtException/unhandledRejection` fatal 兜底（#30 已实现）。compose `stop_grace_period` 设 15s 与之对齐即可，**无需重写**。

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

**加一个迁移的标准流程**：
1. 建 `packages/core/migrations/NNNN_desc.sql`（up）与 `NNNN_desc.down.sql`（down，与 up 严格对称、每条 DDL 带 `IF EXISTS` 保证可空跑）。子对象的 `DROP ... IF EXISTS` 不保护父表：例如删列必须写 `ALTER TABLE IF EXISTS ... DROP COLUMN IF EXISTS ...`。`NNNN` 四位、字典序即执行序。
2. 若改表结构：同步 `packages/core/src/db/schema.ts` 的 Drizzle 镜像（列名 / 可空），否则 `schema-guards.test.ts` #11 漂移守护会红。
3. 若**新增业务表**（带 `tenant_id`）：在 up 里 `ENABLE`+`FORCE ROW LEVEL SECURITY` + 建 policy + 给 `app_user`/`system_role` 显式 `GRANT`（写权限最小化），否则 #12 RLS 守护会红。系统/元数据表（无 `tenant_id`）不需要。
4. 若引入有限集合字段：三处枚举同步（DB CHECK/enum、`core` 类型、`shared` wire z.enum，见 known-issues 0002 条）。
5. 本地 `pnpm db:migrate`（幂等，只 apply 新文件）→ `pnpm db:roles` → `pnpm db:check`；再 `pnpm db:rollback && pnpm db:migrate` 验证 down/up 往返干净。CI（`ci.yml` up + rollback→up、`stability.yml` rollback-first）会复跑这条往返。

**过渡态（现存无账本的库）**：账本引入前用旧 runner 迁移过的库（本地 dev / 早期环境）有业务表但 `nm_meta` 账本为空——直接跑新 `db:migrate` 会因账本判「未应用」而重放 0001 → 撞「表已存在」报错。因 CI 每次用 fresh 容器、且 M1 无生产库，采**一次性重置**过渡（不做 baseline 采纳逻辑，避免过度工程）：`docker compose -f deploy/docker-compose.dev.yml rm -sf postgres && docker volume rm narrative_maestro_postgres-data`，再 `pnpm dev:services && pnpm db:migrate && pnpm db:roles`。dev 库数据可丢弃、由迁移+seed 重建。

**生产遗留**：runner 仍靠 `docker compose exec` 进容器灌 psql；生产需改为**脱离 dev 容器、用连接串独立跑**（compose 一次性 job / 部署步骤），归 #34 部署外壳一并处理。

## 9. 连接池（#31 已实现，纳入基线）

`packages/core/src/db/client.ts` 双物理池（app_user / system_role）现已注入健壮性选项（commit `a60ccff`）：`connect_timeout` 10s / `idle_timeout` 30s / `max_lifetime` 30min + `statement_timeout` 30s / `idle_in_transaction_session_timeout` 60s（GUC 硬上限）+ `application_name`（`nm-app`/`nm-system`，`pg_stat_activity` 溯源）。各项经 env 可覆盖（`DB_*`，见 `.env.example`）。

**与 §3.2 的协同约束**：单池 `max` 默认 10，双池共用即最多 ~20 连接，须 < `postgresql.conf` 的 `max_connections=30`（留余量给 admin/备份）。生产按 §3.1 内存预算，建议 app 池 `DB_MAX_CONNECTIONS` 压到 10–15。

## 10. 可观测性（#40）

**现状**：结构化日志已就绪（pino + request_id/trace_id，见 `request-context`），但**无 metrics**（无 prom-client/OTel）。

**设计（M1 最小化）**：引入 `prom-client`，暴露 `GET /metrics`（**仅内网**，不经公网 Caddy，或加 basic-auth）。首批指标：HTTP 请求量/时延/状态码直方图、双池连接使用率（`application_name` 维度）、幂等 UoW 结果分布、限流命中数（对齐 [`security-boundary.md`](./security-boundary.md) §5）、`onBackgroundError` 计数（tx3/补偿次级失败可见）。Prometheus+Grafana 接入是 `phase1-scope.md` M5 承诺项，本文只落「暴露端点 + 首批指标」的钩子，不铺全套面板。

## 11. 密钥与环境变量管理

- **生产密钥绝不落仓**：DB 密码 / `GITEA_ADMIN_TOKEN` / GPG 口令 / COS 密钥走宿主 `.env`（`chmod 600`）或密钥管理，仓库只留 `.env.example` 占位。
- **dev 自动化同样强制 0600**：所有会创建或 source `.env` 的脚本先调用 `scripts/lib/env-file.sh`；首次复制在 `umask 077` 下完成，既有宽权限普通文件在 source 前收紧，symlink/非当前用户文件直接拒绝。Gitea token 写回使用 0600 临时文件原子替换，不能按调用方 umask 重生为 0644/0664。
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
