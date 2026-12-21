<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《安全边界设计（Security Boundary）》的设计内容、约束与维护边界。
-->

# 安全边界设计（Security Boundary）

> **状态：设计已确认（2026-07-09 用户确认关键决策，可进入编码）。** 本文是 2026-07-06 评估中「安全应用/运维边界层（评级 C）」的正式设计答复，
> 覆盖 GitHub issue #33（真实认证：邀请码/白名单）/#38（HTTP 限流：Valkey 令牌桶）/#42（会话 token 哈希 + GC + users 表 RLS 纵深）/#77（JSON body 解析前内存边界），
> 并把 #39（依赖扫描，已实现）纳入供应链基线。
>
> **决策记录（2026-07-09）**：① Gitea 用 SQLite 后端（见 deployment §5.3）；② session 迁移用**就地回填、不强制重登**（§4.1）；③ 登录端 CSRF 推迟到 M2（§6）；④ 准入用**一次性邀请码**（§3.2）。**2026-07-17 补充确认**：⑤ JSON body 使用解析前动态字节上限 + 稳定 413（§5.4）。**2026-07-18 补充确认**：⑥ CSRF token 在同一登录 epoch 内稳定、成功登录强制轮换、logout 双清（§6，#92）。
>
> **真相源关系**：本文是「安全边界」横切真相源；基础设施/网络/TLS/密钥编排在姊妹文档 [`deployment-and-operations.md`](./deployment-and-operations.md)。
> 错误码新增须对齐 [`i18n-and-error-codes.md`](./i18n-and-error-codes.md) 的 `{namespace}.{snake_case}` 约定与穷尽类型双表。

## 1. 目的与范围

M1 是**内测**：小规模、可信度较高的邀请用户。安全目标不是「抗国家级 APT」，而是**把评估实锤的几个真问题堵上**——生产无登录入口、会话 token 明文入库、无限流、无依赖扫描——并明确 M1 的信任边界与暴露面。范围是「应用与网络安全边界」；数据层多租户隔离（RLS）已在 [`concurrency-w-plus.md`](./concurrency-w-plus.md) 与数据层实现中落地，本文只做纵深回顾 + 补一处缺口（§8）。

## 2. 威胁模型与信任边界

**M1 关注的威胁**（按优先级）：① 无认证导致的未授权访问（生产 dev-login 被禁后**当前无任何登录入口**＝P0）；② 会话劫持（token 明文入库，脱库即全量会话可重放）；③ 暴力破解/撞库（登录端无限流）；④ 跨租户越权（RLS 已防，回顾）；⑤ 已认证用户用无界 JSON body 消耗进程内存；⑥ 供应链漏洞（依赖扫描，已补 #39）。**暂不在 M1 范围**：抗分布式 DDoS、WAF、密钥轮转自动化（记入 Phase 2）；#77 的单请求内存硬上限属于应用自身必须具备的资源边界，不等同于 DDoS 防护。

```plantuml
@startuml
title Narrative Maestro 信任边界与请求准入（M1）
skinparam componentStyle rectangle
skinparam defaultTextAlignment center
skinparam shadowing false

actor 用户 as user
actor 攻击者 as attacker

package "公网·不可信区" {
  [浏览器 cookie\nnm.session, nm.csrf] as cookie
}
package "边界层：Caddy + Hono 中间件链" {
  [Caddy\nTLS + 安全响应头\n唯一 443 入口] as caddy
  [request-context\nrequest_id, trace_id] as ctx
  [rateLimit 认证档\n按 IP] as rlAuth
  [auth-boundary\nresolveSession] as authb
  [rateLimit API 档\n按 userId] as rlApi
  [csrfProtection\n双提交] as csrf
}
package "应用·可信区" {
  [AuthService\n邀请码 + 白名单] as auth
  [业务 service] as svc
}
package "数据·可信区" {
  database "PostgreSQL\nFORCE RLS (app_user)\nsessions.token_hash" as pg
}

user --> caddy
attacker ..> caddy : 撞库·伪造·重放
caddy --> ctx
ctx --> rlAuth : 认证前 api.auth
rlAuth --> auth
ctx --> authb : 已认证 api.v1
authb --> rlApi
rlApi --> csrf
csrf --> svc
auth --> pg
svc --> pg
@enduml
```

**信任边界**：`Caddy` 是唯一跨越「公网→内网」的入口；`auth-boundary` 是「未认证→已认证」的关口；`FORCE RLS` 是「应用→跨租户数据」的最后防线。cookie 属不可信区（客户端可篡改），故服务端**只信服务端能验证的东西**（session 摘要比对、CSRF 双提交、RLS 由 DB 强制）。

### 2.1 M1 本机 CLI 的单次授权（#348，配对契约已确认）

[外部协作 §10.7](../backend/api/m1-api-contract.md)只在显式开启的隔离本机环境使用。新增 CLI 接口仅绑定 IPv4 回环地址。网页管理授权仍走原有同源会话和写入防护。命令行专用的 `/api/cli/v1` 不得经网页反代暴露，拒绝代理转发、跨源、重定向、非本机目标和浏览器凭据。生产及默认环境不挂载 CLI 路由。CLI 固定启动时核对的 `http://127.0.0.1:<port>` 源，不跟随环境代理或响应提供的地址。对公网服务需另做传输和客户端认证设计。

1. 前台进程在内存生成 32 个随机字节，只展示其 SHA-256 的 base64url 无填充摘要作为配对码。网页在输入框中标明配对码来自外部助手。确认页列出本次分享的作品、材料和允许助手提交的内容，由作者主动确认。码本身不能读写。拒绝或取消均无模型调用。
2. 外部请求仅用专用 `Authorization: Maestro <base64url 密钥>` 请求头证明持有原值。仅此路由组解析，常规网页 API 不接受该头代替登录。按摘要核验授权、原登录会话、账号、租户、作品、材料可见性、动作与版本，先验证再读取大请求。按[权限逐端点检查](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html)执行。禁止回显、记录、通过 URL 或[命令行参数传密钥](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)。
3. 单书授权只含一次选中的作品和原件。原登录失效、撤权、换账号、作品不可访问均停止后续取材和提交。其他作品不得复用本次授权。原件变化后需网页重新核对。撤权与读写在服务端裁决，已交付给外部的材料无法远程收回。不能把导入阅读权限自动转成外部授权。
4. 联调由隔离测试运行器创建临时作者和虚构样书，经真实网页授权。测试权限和正式作者数据隔离，外部工具不持有登录态、数据库凭据或模型密钥。自动回归使用固定答复，真实助手演练只在用户主动交办的开发会话中执行。两者都核对平台模型外呼、授权扣减和模型用量增量为零。
5. 可先单独授权检索本人选定的作品标题，可撤回。搜索、取详情和分页逐次复核归属，只列允许的最少元数据。找到书后以新码确认单书权限，原书目码不得升级。书目、材料、历史、外部对话和交回成果分项控制。历史可能含摘录，网页逐对预览，明确选择后才分享。撤权或失去原材料访问权时禁止再从缓存、历史或旧代理重取受限内容。
6. 仅用户主动使用的 Codex 可以委派 Director 子代理。使用独立上下文，禁止传递登录态、配对密钥、未选历史、其他项目或开发工具权限。无法满足时不得转交。主助手在交接与写回前复核授权，失效即停止并丢弃迟到回复。平台不创建、唤醒或重试外部进程。子代理执行标识为外部声明，验收需另查实际交接证据。

#### 作者离开后自动收回授权

**#348 已确认的计时契约。** 原版从签发起固定计时 60 分钟。新版按[原授权](../backend/api/m1-api-contract.md#作者活动与自动收回)计时。网页持续写乙书可以超过一小时，甲书与书目分别按自己的截止点收回。

- 只认原网页登录下可见且聚焦的前台输入、键盘、触控和点击。书内只涉及该书原授权，书目页只涉及原书目授权。同登录按授权合并各标签页，其他登录、租户和账号无影响。只发范围和原授权引用，不发正文、网址、按键或客户端时间。离线活动不补报。
- Antigravity 聊天、CLI 调用（含本人委托的读稿和交稿）、自动保存、轮询、模型运行、重连和提醒均不续期。只接受网页有效操作或 Windows 本人确认。参考 [OWASP 会话超时](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#idle-timeout)，由服务端锁后按数据库实时时钟判定，等于截止点即失效，原登录期限封顶。任何缓存、排队、重放或重启均不能恢复失效授权。已收内容和设备设置保留。
- #543 在设备登记时由本人绑定独立的 [Windows Hello 验证公钥](https://learn.microsoft.com/en-us/windows/apps/develop/security/windows-hello)，与 SSH 身份分开。写作机产生一次性挑战，关联用途、设备、入口、委托、授权、原截止点和操作号。本人核对助手和书名或书目，主动点“继续协作”才调用系统验证并签署挑战原字节。服务端用标准库验签，同一事务消费挑战并从此刻重新计 60 分钟。拒绝自报已验证、复用签名、替换公钥或通过 CLI 传入确认标志。不可用、取消或旧设备未绑定时只能回原网页操作。网页抢先改变截止点时旧挑战作废。
- #544 提醒程序在有授权时运行，提前 5 分钟提示。不随系统登录启动，重启后再次主动使用工具才恢复。休眠唤醒先查状态，离线不假定成功，锁屏通知不泄露书名。

### 2.2 两台自管机器提案

M1 #348 要求受限 SSH 实机验收。**写作机 A** 运行隔离的 Narrative Maestro 和本机 CLI，作者在 A 的网页管理授权。**助手机 B** 运行支持本地工具的客户端。只需要 B 能主动连接 A 的 SSH 服务。SSH 负责验证主机、限制允许启动的进程和传输输入输出。每次取材和交回仍受 §2.1 的网页授权约束。两台设备和所选第三方助手都可能接触作者主动分享的内容。

- A 为本工具单设无管理权限的账号和专用登录凭据。管理员固定服务端程序绝对路径、最小环境和本机 API 端口，仅允许无终端的前台工具模式。按 [OpenSSH 密钥限制](https://man.openbsd.org/sshd.8)及[会话配置](https://man.openbsd.org/sshd_config.5)同时限制命令和转发。服务端强制固定入口（`ForceCommand`），禁用转发（`DisableForwarding`）、终端、隧道及用户启动脚本。不得获得通用 shell、文件传输、端口转发、代理转发或 X11 能力。拒绝客户端附加的命令和子系统请求，不能将原始命令拼入命令行。工具只需已安装的独立包，不可读取开发配置、仓库、其他用户的文件或数据库。
- B 由本人事先核对 A 的主机指纹并指定专用连接配置。只使用受信的 OpenSSH 客户端和固定目标，禁用交互式密码、连接复用和转发。主机未知、密钥变更、未配置信任或连接失败都明确停止。不得通过作品、模型参数或所在目录指定主机、可执行文件、代理、SSH 选项和远端命令。不得把私钥或个人 SSH 账号交给模型。安装工具不代改两端的 SSH 服务、密钥、信任文件或防火墙。[Windows OpenSSH 客户端](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)按实际系统核对可用性。
- #521 前台模式的隔离演练可用原 §3.4 进程，原配对密钥只在 A 的进程内存。接入 #541 后正式跨机入口必须使用下方 v2 登记协议，前台凭据仅存活于原连接，独立模式另行验证。禁止远端指定旧模式跳过设备检查。网页确认前只显示公开配对信息。不得通过反代、转发开发 API、局域网端口或公网隧道替代。生产禁用、默认关闭和回环检查保持不变。
- 仅本人主动使用的助手或作者本人通过本地程序发起写作连接。#544 只能核对原授权和处理本人确认。关闭输入、显式退出、超时、崩溃和断网时停止接单，回收子进程和连接。前台空闲 15 分钟或总时长达到 8 小时后关闭，单次请求限时 60 秒，结束后先等 5 秒再强制回收。独立模式只清进程内副本。已发写入按未知处理。断线不代替网页撤权。
- 两端各自验证连接。B 按作者预先核对的主机密钥严格匹配目标，A 限定专用公钥与固定程序。SSH 登录只取得连接写作工具的能力。A 每次业务调用继续校验原授权，执行方声明不构成身份认证。命令限制、转发限制和普通文件访问隔离分别实测，缺任一项都不能签收。
- 诊断只报告失败步骤和修复建议，不记授权码、原文、问题、凭据、私钥路径或完整 SSH 诊断。工具不能阻止宿主自行保留历史或把输入发往其模型服务，配对前须提示这一边界。

**[独立命令](../backend/services/agent-tools-spec.md#354-在任意目录分次调用)与设备身份。** v2 在同一固定入口增加受限单次请求。命令结束即回收 SSH 子进程，协作仍有效可另开进程。绝不复用旧前台密钥。不得保存网页登录态或借提醒程序驻留命令通道。

- #521、#531 在受管 Linux 专用账号上强制固定程序，结合 [OpenSSH 的 ExposeAuthInfo](https://man.openbsd.org/sshd_config.5) 核对实际认证公钥，仅接受已登记的唯一公钥。无法可信识别则拒绝跨机模式。专用账号不能写入口、配置或设备登记。固定进程到写作机服务走受限 Unix 域套接字，按系统对端身份区分传输与本机管理。远端不能传入设备身份断言、套接字或 HTTP 路径。本机原生入口仍限回环，固定为本机，不接受跨机声明。旧 X 凭据路径拒绝新委托。
- 新委托由客户端生成独立的 32 字节随机凭据。公开码和验证摘要分别以 ASCII 前缀 `nm-pair-v2`、`nm-proof-v2` 拼接原字节计算 SHA-256，编码沿用 §2.1。写作机只存摘要。每次由原生客户端通过受保护的传输层出示凭据，原值不进入助手可见的协议、参数、日志、回执或标准输出。校验设备、委托、入口与证明。只凭公开码或设备不能读写作品。
- 仅用本人本机、禁漫游的系统安全存储，按写作机、设备、入口、委托隔离。Windows 可评估[用户级 DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)，Linux 评估 [Secret Service](https://specifications.freedesktop.org/secret-service/latest/description.html)。不可用时只允许显式选择前台模式，不写明文。系统用户隔离不证明同一账号下的程序身份，署名只作声明。不能承诺防御已控制本机账号的程序。
- #530 本机程序预览差异、管理员确认、验证受限配置，失败回退。缺 SSH 仅引导安装。禁止自动启用服务、改个人密钥与信任文件、修改防火墙或开放公网。#532 移除先持久禁用设备并使所有申请、授权和挑战失效，再阻断公钥、终止现存通道并核实。部分失败继续拒绝，显示待清理并可重试。重新登记取得新 ID，不恢复旧任务。已交给外部的副本无法远程收回。

## 3. 认证与准入（#33）

### 3.1 现状（评估实锤）

后端自管 DB session（方案甲，弃 NextAuth 运行时）：`createAuthService`（`packages/core/src/services/auth-service.ts:71`）编排 `startSession/resolveSession/endSession`，`PgAuthRepository` 落 `sessions` 表；HTTP 边界 `auth-boundary` + `csrf` 双中间件把守 `/api/v1/*`。**但唯一登录入口是 `dev-login`，且生产被两层硬断言禁用**（`config/env.ts:25-30` 启动 fail-fast + `routes/auth.ts:61-63` 每请求守卫）——即**生产等于无登录方式（P0）**。`accounts/verification_tokens` 表建了但 M1 不用（留 Phase 2）。

### 3.2 M1 方案：邀请码 + 邮箱白名单

内测准入不需要完整的注册/邮箱验证/找回流程，只需「**受控放行 + 可审计**」。**M1 决策（2026-07-09）：采用一次性邀请码**（可消费、每码限一人、可追责）；邮箱白名单作为可选叠加层（想再收紧到「码对且邮箱也在名单」时启用）。

- **一次性邀请码（M1 采用）**：新表 `invite_codes(code PK, used_by, used_at, expires_at)`，注册时
  `UPDATE invite_codes SET used_by=$user, used_at=now() WHERE code=$1 AND used_at IS NULL RETURNING *`
  ——**原子一次性消费**：`WHERE used_at IS NULL` + `RETURNING` 让并发抢同一码只有一个成功（数据库行锁保证），空返回即「码无效/已用/过期」→ `auth.invite_invalid`。消费成功后 `upsertUserByEmail` → `createSession`。需建迁移 + `InviteRepository`（跑 system 池，同 `auth-repository` 模式）。签发端（生成码）M1 可先用一条 admin 脚本/SQL 插入，管理 UI 留后。
- **邮箱白名单（可选叠加）**：`AUTH_EMAIL_ALLOWLIST` 环境变量 → `ReadonlySet<string>`；启用时在消费邀请码**之前**先 `if (!allowlist.has(email)) throw AppError('auth.email_not_allowed')`。零 DB，加一道门。

**接线点（改动面小，复用现有 session 内核）**：

```ts
// 1) 新错误码（packages/shared/src/api/errors.ts —— 穷尽类型双表，两处都加否则 tsc 失败）
//    ERROR_CODES        += 'auth.invite_invalid' | 'auth.email_not_allowed'
//    ERROR_HTTP_STATUS  += { 'auth.invite_invalid': 403, 'auth.email_not_allowed': 403 }

// 2) 配置层（apps/api/src/config/env.ts）
//    AUTH_EMAIL_ALLOWLIST: z.string().optional()  → config.auth.allowlist: ReadonlySet<string>
//    AUTH_INVITE_CODES:    z.string().optional()  → 静态码集合；或走 DB 表

// 3) AuthService 扩一个方法（复用 startSession 内核，不新造 token 逻辑）
interface AuthService {
  registerWithInvite(input: { email: string; name: string | null; inviteCode: string }): Promise<AuthSession>;
  // 内部：consumeInvite(code) → upsertUserByEmail(email) → createSession(...)
}

// 4) 路由（apps/api/src/routes/auth.ts createAuthLifecycleRoutes 内，与 /dev-login 并列）
routes.post("/register", async (c) => {              // 落 /api/auth/*：注册前无 session，不经 auth-boundary
  const body = await parseJsonBody(c, RegisterSchema.strict());  // strict 拒未知字段，防夹带 tenant_id
  const session = await deps.authService.registerWithInvite(body);
  setSessionCookie(c, deps.config, session);         // 复用现成 cookie 下发
  return ok(c, { user_id: session.userId });
});
```

> `dev-login` 保留作本地开发唯一入口（生产两层断言禁用不变）。真实密码注册/邮箱验证/找回是 M2（#33 的 follow-up），M1 邀请码足够。`upsertUserByEmail` 只认 email、不覆盖 name——二次注册同 email 会保留旧 name，注册逻辑需显式处理。
> 上述 register 伪码只是未来入口草图；正式实现必须沿用“有效 session 不得被认证入口原地替换”的 admission guard，或先形成新的
> 账号切换设计。OAuth callback 同理，不能绕过全局 logout-first / `auth_epoch` 边界。

## 4. 会话安全（#42）

### 4.1 token 明文入库 → 存 SHA-256 摘要

**现状风险**：`session token` 是 32 字节随机串，**明文即当 `sessions` 表主键存入**（`schema.ts:87`），cookie 里的值逐字符等于 DB 主键。`sessions` 是 bearer-token 库——一旦 DB 泄露（注入 / 备份失窃 / 只读副本 / 日志转储），攻击者拿到所有在线 token 原文即可全量会话劫持，等价于明文存密码。

**方案**：**cookie 仍存明文 raw（下发给客户端不变），入库改存 `sha256hex(raw)`**；校验时对 cookie token 现算摘要再按 `token_hash` 查。关键取舍——

- **无需慢哈希（bcrypt/argon2）**：慢哈希是为**低熵密码**抗暴破；256-bit 高熵随机 token 空间 2^256，单次 SHA-256 足够，用慢哈希纯属浪费 CPU 且拖慢每请求认证。
- **无需 per-token 盐**：盐解决低熵碰撞与彩虹表，2^256 空间下无意义。
- **可选加固**：`HMAC-SHA256(raw, SERVER_PEPPER)`——使仅泄 DB（无 pepper 密钥）时摘要也不可用。

```ts
import { createHash } from "node:crypto";
export function hashSessionToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");   // 64 hex
}
// schema: sessions PK 由 session_token(text) 改为 token_hash char(64)
// createSession(hashSessionToken(raw), ...) / findSessionUser WHERE token_hash=$1 AND expires>now
// service 层 resolveSession/endSession 先 hashSessionToken(cookieToken) 再调 repo
```

> **迁移（决策②：就地回填，不强制重登）**：因现表**已存明文 token**，可把它们就地哈希成摘要，存量 cookie（仍是明文 raw）继续命中，用户无感——不必强制重登。步骤：
>
> 1. `ALTER TABLE sessions ADD COLUMN token_hash char(64);`
> 2. 回填：`UPDATE sessions SET token_hash = encode(sha256(convert_to(session_token,'UTF8')),'hex');`
>    —— 用 PG 内置 `sha256`；`convert_to(...,'UTF8')` 取字符串的 UTF-8 字节，**与 Node `createHash('sha256').update(raw)` 逐字节一致**（token 是 base64url ASCII，两侧字节相同），保证存量摘要能被应用层校验命中。
> 3. 给 `token_hash` 建唯一索引/设为新查询键；部署改读代码（`resolveSession/endSession` 先 `hashSessionToken(cookieToken)` 再按 `token_hash` 查）。**此刻存量会话全部有效，零重登。**
> 4. 确认无旧路径后 `ALTER TABLE sessions DROP COLUMN session_token;`——此后库中只剩摘要，达成安全目标。
>
> 单实例 M1 步骤 1–3 可合成「一次迁移 + 一次部署」；未来多实例需按「加列回填 → 双读过渡 → 切主键 → 删列」分步灰度。代价仅是过渡期多一列，换来零用户打扰。

### 4.2 过期会话 GC：惰性 + 定时互补

**现状**：仅 `logout` 删行，**无定时 GC**；`findSessionUser` 读时用 `expires>now` 过滤，过期行永不物理删除→无限累积。

**方案**（两者分工，缺一不可）：

| 机制 | 职责 | 说明 |
|---|---|---|
| **惰性过滤**（已有） | **安全边界** | `expires>now` 保证过期会话永不被认证——安全**不依赖** reaper 时效 |
| **定时清理**（新增） | **存储卫生** | `DELETE FROM sessions WHERE expires<now()`（幂等，多副本并发无害），回收「用户再不回来」的僵尸行 |

定时清理优先 `pg_cron`（每小时）；无 pg_cron 时用 app 端 `setInterval` + pg advisory lock（避免多副本同跑）+ 大表分批 `LIMIT 5000` 循环，**并追踪 timer 句柄在 shutdown 时 `clearInterval`**（遵守 [并发资源规范](../../codex-rules/rules/) 「禁裸 setInterval 无清理」）。`sessions_expires_idx` 索引已存在，扫表 GC 很便宜。

> **纪律**：GC 时序 ≠ 安全边界。即便 reaper 延迟/没跑，读路径 `expires>now` 也保证过期会话不被认可——**千万别把 reaper 当成让会话失效的手段**。

## 5. HTTP 资源准入（#38/#77）

**M1 隔离验收与公开上线。** [#368](https://github.com/lyty1997/Narrative-Maestro/issues/368) 独立验收[每次外呼前的费用保护](quota-billing.md)。[网页实测 #355](https://github.com/lyty1997/Narrative-Maestro/issues/355) 仅限本机，沿用会话、租户、防伪造和凭据隔离。普通开发及 CI 仍默认模拟。生产登录、登录失败保护、安全审计、通用限流和监控保留在 [#38](https://github.com/lyty1997/Narrative-Maestro/issues/38)、[#33](https://github.com/lyty1997/Narrative-Maestro/issues/33)、[#40](https://github.com/lyty1997/Narrative-Maestro/issues/40) 对外开放前的验收范围内。限流组件的降级策略不能放开没有额度证据的模型请求。

### 5.1 算法：Valkey 令牌桶 + 单条 Lua 脚本

**现状**：全仓无任何限流。**方案**用**令牌桶 + 单条 Lua 脚本（`EVALSHA`）**：O(1) 内存（hash 两字段 `tokens/ts`）、单脚本原子无竞态、容忍合法突发（`capacity`）同时约束均值（`refill`）、天然算出 `retry_after`。为什么不选别的：固定窗口有边界突刺 + INCR/EXPIRE 非原子；滑动窗口日志 O(N) 内存高频昂贵；GCRA 参数最难调。

**原子性**靠 Valkey 单线程把整条脚本执行到完成（read-refill-check-consume 全在一次 `EVAL` 内），无需分布式锁。**时钟源用脚本内 `redis.call('TIME')`** 而非各 app 节点本地时间，规避多副本时钟漂移。

```lua
-- KEYS[1]=桶键 rl:<tier>:<dim>:<id>  ARGV: capacity, rate(每秒), cost
local t = redis.call('TIME'); local now = tonumber(t[1]) + tonumber(t[2])/1e6
local st = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(st[1]); local ts = tonumber(st[2])
if tokens == nil then tokens = tonumber(ARGV[1]); ts = now end       -- 首次满桶
tokens = math.min(tonumber(ARGV[1]), tokens + math.max(0, now-ts)*tonumber(ARGV[2]))
local allowed, retry = 0, 0
if tokens >= tonumber(ARGV[3]) then allowed = 1; tokens = tokens - tonumber(ARGV[3])
else retry = math.ceil((tonumber(ARGV[3]) - tokens)/tonumber(ARGV[2])) end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', KEYS[1], math.ceil(tonumber(ARGV[1])/tonumber(ARGV[2])) + 1)  -- ≥空桶补满耗时
return { allowed, math.floor(tokens), retry }
```

> **与 §3.3（deployment）的协同**：令牌桶键与 W+ 租约键都必须带 TTL 做闲置 / 崩溃回收；租约绝不能通过
> “不设 TTL”规避淘汰，否则持锁进程崩溃会形成死锁。共享 Valkey 采用 `maxmemory-policy noeviction`，保证已存在
> 的租约不会在 TTL 前被内存压力提前删除。达到 `maxmemory` 时新写显式报错：限流路径按 §5.3 有日志降级，
> W+ 租约路径按 `concurrency-w-plus.md §2` fail-closed。

### 5.2 双档配置与中间件位置

双档只是参数差异（`cost` 恒为 1；LLM 贵接口额度由 `quota-billing` 单独管，不叠进限流）：

| 档 | capacity | refill | 维度键 | 挂载位置 |
|---|---|---|---|---|
| **认证严格档** | 5 | 5/60（≈12s 补 1） | 按 IP（或 IP+email） | `/api/auth/*`，**在 `route('/api/auth')` 之前**（登录端不经 auth-boundary，只能按 IP） |
| **普通 API 档** | 120 | 2/s | 按 userId（匿名退回 IP） | `/api/v1/*`，**在 auth-boundary 之后、csrf/业务之前**（此时 `c.var` 已有 userId） |

超限抛 `RateLimitError extends AppError('request.rate_limit_exceeded', 429)`，走**现有 `onError` 统一封套**（不另建 429 响应体），并在 `onError` 命中该分支时补 `Retry-After` / `RateLimit-Limit` / `RateLimit-Remaining` 响应头。新错误码三处同步：`shared` 的 `ERROR_CODES` + `ERROR_HTTP_STATUS=429` + 前端 `ERROR_MESSAGES`（穷尽类型，漏登记 tsc 直接失败——这是护栏）。与既有 `quota.*`（429，额度耗尽）**语义区分别混用**。

### 5.3 降级与信任边界

- **本条只适用于 HTTP 限流**：Valkey 宕机 / 满额导致令牌桶命令失败时 fail-open + `logger.warn` 留痕，
  不让可降级的频控拖垮整站。但认证严格档 fail-open 会短暂打开撞库窗口——属安全权衡，需告警，必要时
  降级到进程内内存令牌桶兜底。W+ streaming 租约是写一致性边界，必须 fail-closed，不得复用本条。
- **`clientIp` 是信任边界坑**：`X-Forwarded-For` 可被客户端伪造，**只能信任受控反代（Caddy）注入的首跳**，否则攻击者伪造 XFF 即可绕过 IP 限流或污染他人桶。实现需显式约定「信任的代理头 + 只信最外层可信跳」。
- 认证档按 IP 单维度对 NAT/公司出口/移动网络共享 IP 会误伤，且换 IP 池可绕过；定向撞库同一账号更适合 **IP+email 组合键**，或至少只对**登录失败**计数。

### 5.4 JSON body 解析前内存边界（#77）

字段级 zod `.max()` 与 JSONB 16/32 KiB 约束发生在 JSON 已完整进入内存之后，不能防止超大 `Content-Length` 或 chunked body 先耗尽进程。所有 JSON 写请求因此必须在解析前执行原始字节限制，同时覆盖已声明长度与流式未知长度；越界即停止读取，抛 `request.body_too_large` / 413，不进入 service、UoW 或 DB，也不记录成 `system.unknown`。

限额由 API 真相源 [`m1-api-contract.md §1.5.4`](../backend/api/m1-api-contract.md) 固定：默认 compact 32 KiB、Project 64 KiB、Rule/Outline 256 KiB、500,000 字符 Draft 4 MiB。路由分类器必须有安全默认值，未来新增 JSON 路由即使漏分类也只能被 32 KiB 拒严，不能回到无限制。中间件位于 `request-context → auth → CSRF` 之后、JSON parse 之前；这样未认证或 CSRF 无效请求不会迫使应用先缓冲大 body，而合法请求仍受硬边界。

413 走既有统一错误封套，只返回 `params.max_bytes`，不回显 body、实际内容片段或敏感 header。该边界限制单请求内存，不替代 §5.1 的请求频率控制、Caddy 连接/读取超时或未来 WAF/DDoS 防护。

## 6. CSRF 与 Cookie 姿态

**现状**：`csrfProtection`（`middleware/csrf.ts`）双提交——非安全方法校验 `X-CSRF-Token` header == `nm.csrf` cookie，仅挂 `/api/v1/*`。session cookie `nm.session`：`httpOnly + SameSite=Lax + 生产 Secure + maxAge=ttl`。

**token 签发幂等（#9 + 跨 epoch 迟到响应收口）**：`GET /api/auth/csrf`（`routes/auth.ts`）采 **read-or-mint**——已有 `nm.csrf` cookie 就复用并只在 body 原样返回，**不发 Set-Cookie、不刷新 maxAge**；无（或空串）才 `randomBytes(32)` 新建并下发 cookie。原实现每次调用都轮换 token 会令另一 tab 在途写误判 403；复用分支若仍重发 Set-Cookie，则旧 epoch 响应迟到时还能覆盖 login 刚轮换的新 cookie。现在两类问题同时消除，多 tab 继续收敛同一 token；双提交前提不变（token 仍不可被跨站读取 HttpOnly cookie 或设置匹配 header）。

> **#92 生命周期增补（2026-07-18）+ 跨 tab 收窄（2026-08-29 用户确认）**：read-or-mint 只保证**同一登录
> epoch 内**稳定，不代表 token 可跨 session 永久复用。M1 不支持登录态账号热切换：`dev-login` 若解析出有效 `nm.session`，
> 固定 `409 auth.session_already_active` 且不改 cookie；账号切换必须全局 logout 后再 login。浏览器可在登录前持有匿名
> `nm.csrf`；每条成功建立 `nm.session` 的认证路径（当前为 `dev-login`，未来包括 register/OAuth callback）必须在**同一 HTTP 响应**无条件
> 生成并覆盖一枚全新 `nm.csrf`，不得复用请求携带的旧 cookie。失败登录不改变现有 session/CSRF cookie。登录响应
> payload 保持现有 ABI，不新增 `csrf_token`；客户端成功登录后必须清空内存中的旧 token，再调用既有
> `GET /api/auth/csrf`，该端点会 read 已轮换 cookie 并把新值回给前端。显式 logout 在结束服务端 session 后，于同一
> 响应同时过期 `nm.session` 与 `nm.csrf`（相同 `Path=/`，保留 HttpOnly/SameSite/生产 Secure 姿态），客户端同时
> 清空内存 token；无 session 的重复 logout 仍可幂等清理两枚 cookie。自然过期不要求 CSRF 与 DB session 做服务端
> 关联存储，但下次成功登录仍强制轮换，因此旧用户已知 token 不会保护新 session。login/logout 发请求前先推进同源
> `localStorage` 的不透明 `auth_epoch` transitioning marker；其他 tab 由 `storage` 事件、休眠恢复检查和 transport continuation
> 检查发现变化后，立即禁止业务、abort 旧请求/流、checkpoint L1、清内存敏感状态，但必须等同一 transition 经 auth/me 条件提交
> settled 后才 reload，不能在 cookie 尚未切换时重新建立旧页面。旧 epoch 永不 refresh/replay；同一稳定 epoch 内重复
> GET/多 tab 继续复用，不恢复“每次 GET 都轮换”。`auth_epoch` 不含 session/CSRF、用户、tenant 或正文，不是认证凭据。
> 两把同源 Web Lock 共同构成 cookie 所有权围栏：`nm.auth_epoch.transition.v1` exclusive 串行 login/logout owner；owner 先写
> transitioning marker/abort，再对 `nm.auth_epoch.cookie.v1` 取 exclusive，而 CSRF load 只持后者 shared。该顺序保证 transition
> 发 auth HTTP 前等待旧 cookie load 真实收敛，且不会形成“先等 loader、后 abort”的死锁。Storage 或 Web Locks 不可用时认证 transition
> 必须 fail closed；BroadcastChannel 只加速通知，不替代持久 marker 每边界回读。

**常数时间比较（#42）**：`csrfProtection` 用 `crypto.timingSafeEqual`（`timingSafeStrEqual` 先判长度再等长比较）替代裸 `!==`，避免按字符短路早退经响应时序泄漏「已匹配前缀长度」——纵深防御，token 为定长 base64url、长度非机密。

**评估点**：`/api/auth/*`（含 `/dev-login` 与未来 `/register`）**未挂 csrfProtection**——这些是 POST 状态改变端点，当前只靠 `SameSite=Lax` 防跨站。M1 决策：登录/注册类端点依赖 `SameSite=Lax` + §5 认证档限流，并在服务端先拒绝有效 session 原地替换；Lax 阻止跨站表单自动 POST 携带可用 cookie。是否给登录端也加 CSRF 留作 M2 评估项。cookie 保持 `httpOnly`（防 XSS 读取）+ 生产强制 `Secure`。

#92 与跨 tab 收窄只调整 token/session 生命周期，不把 `csrfProtection` 扩到 `/api/auth/*`，也不启用/放宽 CORS，不改变
`SameSite=Lax`、HttpOnly、生产 Secure 或 `X-CSRF-Token == nm.csrf` 的常数时间校验。

**M1 浏览器同源约束**：浏览器只调用当前 origin 的 `/api/*`；本地/Playwright 经 Next.js server-side rewrite，正式部署经
Caddy 分流。两条路径都不构成启用 CORS 的理由，也不得把 API target 暴露为 `NEXT_PUBLIC_*` 后让 feature 代码直连。开发期
Next 代理只解决同源传输，不自动获得生产可信代理身份；涉及限流/审计的客户端 IP 仍按 §5.3 的受控代理规则解析，不能因收到
任意 forwarded header 就扩张信任边界。

**NODE_ENV fail-closed（#13）**：cookie `Secure`（本节）与 §3.1 的 dev-login 生产禁令都从 `isProduction = NODE_ENV === "production"` 派生。为杜绝「生产漏设 NODE_ENV → 静默回落 `development` → cookie 非 Secure（明文 HTTP 可截获）+ 硬断言被架空、dev-login 可达」这条 fail-open，`NODE_ENV` 在 `config/env.ts` 改为**必填、无默认值**：缺失即 `z.enum` 校验失败 → `server.ts` `loadConfigOrExit` 打印后 `process.exit(1)`，绝不带病启动。`z.enum(["development","test","production"])` 同时拒绝拼写错值（`prod`/`staging` 等 → 启动失败）——即误配置一律 fail-closed（拒启动），而非 fail-open（不安全态运行）。代价：所有部署与本地开发都必须**显式声明** `NODE_ENV`；本地在 `.env` 写 `NODE_ENV=development`（`.env.example` 已含），CI/测试均已显式传 `NODE_ENV`，故不受影响。

## 7. 网络暴露面

**最小暴露原则**（与 [`deployment-and-operations.md`](./deployment-and-operations.md) §2/§5 同步）：

- **只有 Caddy 对公网映射 443/80**；PostgreSQL(5432) / Gitea(3000) / Valkey(6379) / api(3002) **全部只在 compose 内网 bridge**，宿主不 `ports:` 映射它们到公网。
- 本机 `pnpm dev` 启动的网页和开发 API 都默认绑定 `127.0.0.1`。网页的同源代理也能转发开发登录请求；如需局域网联调，须显式指定 Web 监听地址并核对准入范围。
- dev compose 的确需 host 访问端口也全部固定到 `127.0.0.1`，默认不监听 `0.0.0.0`；局域网联调必须显式修改绑定并同步检查主机防火墙，不能由默认配置静默暴露。
- Gitea `HTTP_ADDR=127.0.0.1`（只让 Caddy 连）；`/metrics`（#40）仅内网或加 basic-auth，不经公网。
- 云服务器安全组只放行 22(SSH，最好限源 IP) + 80 + 443；数据库/缓存端口一律不对公网开。
- **TLS 强制**：生产全站 HTTPS + HSTS（Caddy 自动，见 deployment §5.2）；HTTP(80) 仅用于 ACME 与 301 跳转。

## 8. 数据层纵深回顾（含 #42 补缺）

**已具备（回顾）**：多租户 `FORCE ROW LEVEL SECURITY` on 9 表 + 双物理角色（`app_user` NOBYPASSRLS 承业务 / `system_role` BYPASSRLS 仅登录期 bootstrap），启动期角色硬断言（配错角色即拒启动）。这是**纵深防御的最后一层**——即便应用层漏过滤，DB 也按 `tenant_id` 拒绝跨租户读写。

**AutoReview system scan 例外**：Coordinator 可用 system role 只读枚举未 settlement 的 `review.auto_requested` 最小 envelope，
但 provider 调用、idempotency、报告/事件/状态写入必须按事件中已校验的 tenant/user/project 重建 TenantContext，再回普通 tenant
transaction。system scan 不返回章节正文，不能直接写业务表，也不能把随机/跨租户 auto request 的存在性暴露给 HTTP。

**补缺（#42）**：`users` 表补 RLS 纵深——登录期查用户走 `system_role`（无 tenantId，合理），但应给 `users` 也加行级策略作纵深，避免 `app_user` 路径意外读到跨租户用户行。此项与 §4 的 session 哈希、GC 同属 #42，一并落地。

## 9. 传输与响应头

生产安全响应头由 Caddy 统一注入（HSTS / `X-Content-Type-Options:nosniff` / `X-Frame-Options:DENY` / `Referrer-Policy` / CSP / 抹 `Server`/`X-Powered-By`），配置见 [`deployment-and-operations.md`](./deployment-and-operations.md) §5.2。要点：**内网 `tls internal` 站点不发 HSTS**；CSP 上线前用浏览器 Console 核对 Next.js 内联脚本拦截项；Gitea 子域不套应用 CSP（自带）。

## 10. 供应链（#39，已实现）

依赖漏洞扫描已落地（commit `436d3f3` + `2110f1a`）：`.github/dependabot.yml` 每周检查 npm、github-actions 与开发 Compose 镜像，所有自动更新 PR 只进入唯一长期维护分支 `main`；`dev` 由 owner 人工维护，不接收 Dependabot 升级 PR。PR/push 的 CI `dependency-audit` job 仍覆盖 `main` 与 `dev`，阻断 high/critical 与无法定级公告。GitHub 远端同时启用 Dependency Graph、Dependabot Alerts 与 Dependabot Security Updates；owner 须在下一次 `dev → main` 发布前把 `main` 的依赖与安全修复正向同步到 `dev`，避免开发分支重新带回已修漏洞。独立定时门禁每天固定扫描 `main`，任意已知漏洞都保持该专用任务红灯；`dev` 则由每次 push/PR 的 high+ fail-closed 门禁保护，不承担长期 all-severity 监控噪音。**首次接入即挖出并修复 1 critical + 2 high**（vitest UI RCE / hono CORS 反射 / vite 路径绕过）。这不收紧 PR/push 的既定 high+ 合并门槛，main 的 moderate/low 由专用红灯持续提示并交 Dependabot 更新链路跟进。

**2026-07-15 工具迁移（`4b4ba86` + `536d191`）**：npm 退役 `/-/npm/v1/security/audits/quick`（及旧 fallback）端点（返回 410），`pnpm audit`（含 pnpm 10.30.2）命中即整体报错退出、audit job 全仓变红（非查出漏洞）。改用 **osv-scanner**（读 `pnpm-lock.yaml`、查 osv.dev，不依赖 npm 退役端点）+ `scripts/audit-osv-gate.mjs` 按严重度裁决。**分级口径**：优先 GHSA 严重度标签（osv.dev `database_specific.severity`，对齐旧 `--audit-level high` 的口径）；CVSS 聚合分（`groups[].max_severity`）仅标签缺失时回退——**不擅自收紧成 CVSS 阈值**（如 uuid `GHSA-w5hq-g745-h8pq` 的 CVSS_V3 为 7.5、按分算 high，但 GHSA 标签 MODERATE，仍放行）。**fail-closed**：报告缺失 / 非法 JSON / 任一 advisory 无法分级（包括无 severity/CVSS 的恶意包通告或 schema 漂移）→ 阻断并列出无法裁决项；即使同一报告另有可分级漏洞，也绝不把「没读懂」当「没 high+」放绿。旧 npmmirror registry 「audit 端点不实现」坑点随 `pnpm audit` 弃用一并作废。

供应链执行面固定为可复核输入：GitHub Actions 使用完整 commit SHA，workflow 显式限制 `contents: read`，checkout 后不把 `GITHUB_TOKEN` 持久化进 Git 配置；osv-scanner 固定版本并校验 GitHub release 资产 SHA-256；开发 Compose 镜像保留可读 tag、同时钉到 OCI index digest，由 Dependabot 跟踪后续 digest 更新。这样版本更新仍可审阅，但单次 CI 与本地服务启动不会因浮动 tag、action 标签、扫描器 latest 或资产替换而静默改变执行内容。

## 11. 落地路线图

设计确认后，按此顺序推进（先设计后编码）：

| 优先级 | 项 | issue | 说明 |
|---|---|---|---|
| P0 | 一次性邀请码准入（`invite_codes` 表 + `InviteRepository`）+ 新错误码 | #33 | 堵「生产无登录」P0 |
| P0 | session token 存 SHA-256 摘要（就地回填、不强制重登） | #42 | 堵「明文入库脱库即劫持」 |
| P1 | Valkey 令牌桶限流（双档）+ 429 错误码 | #38 | #103 共享 Valkey client |
| P1 | session 定时 GC + `users` 表 RLS 纵深 | #42 | 与摘要同批 |
| P2 | JSON body 动态字节上限 + 稳定 413 | #77 | 无外部依赖；先更新 API 错误 ABI |
| — | 依赖扫描 Dependabot + CI audit | #39 | ✅ 已实现 |

> **依赖前置**：#103 先把共享 Valkey 客户端及其生命周期接进 `container.ts`；#38 复用该客户端实现令牌桶，
> 不再各自建立第二套连接 / env loader。两条路径共用连接，但故障策略分别是限流 fail-open、租约 fail-closed。

## 关联文档

- [`deployment-and-operations.md`](./deployment-and-operations.md)——网络暴露/TLS/安全头/密钥/Valkey 资源（基础设施侧真相源）
- [`i18n-and-error-codes.md`](./i18n-and-error-codes.md)——错误码 `{namespace}.{snake_case}` 约定与穷尽双表
- [`concurrency-w-plus.md`](./concurrency-w-plus.md)——Valkey 短租约（限流与之共用客户端）
- `scripts/audit-osv-gate.mjs`——osv-scanner 结果按 GHSA 标签裁决 high+ 门禁（§10，替代已被 npm 端点退役打挂的 pnpm audit）
