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
2. 外部请求仅用专用 `Authorization: Maestro <base64url 密钥>` 请求头证明持有原值。仅此路由组解析，常规网页 API 不接受该头代替登录。按摘要核验授权、授权周期与撤销状态、账号、租户、作品、材料可见性、动作与版本，先验证再读取大请求。按[权限逐端点检查](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html)执行。禁止回显、记录、通过 URL 或[命令行参数传密钥](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)。
3. 单书授权只含一次选中的作品和原件。自然到期停止常规访问，仅保留下述原任务收尾权。撤权、换账号、作品不可访问均停止后续取材和提交。其他作品不得复用本次授权。原件变化后需网页重新核对。撤权与读写在服务端裁决，已交付给外部的材料无法远程收回。不能把导入阅读权限自动转成外部授权。
4. 联调由隔离测试运行器创建临时作者和虚构样书，经真实网页授权。测试权限和正式作者数据隔离，外部工具不持有登录态、数据库凭据或模型密钥。自动回归使用固定答复，真实助手演练只在用户主动交办的开发会话中执行。两者都核对平台模型外呼、授权扣减和模型用量增量为零。
5. 作者在网页选择作品后直接授予单书权限。书目仅汇总当前有效分享。材料、历史、外部对话和交回成果分项控制。历史可能含摘录，网页逐对预览，明确选择后才分享。撤权或失去原材料访问权时禁止再从缓存、历史或旧代理重取受限内容。
6. 仅用户主动使用的 Codex 可以委派 Director 子代理。使用独立上下文，禁止传递登录态、配对密钥、未选历史、其他项目或开发工具权限。无法满足时不得转交。主助手在交接与写回前复核授权，普通对话失效即停。已登记角色仅按下文收尾，主动撤权即停止并丢弃迟到回复。平台不创建、唤醒或重试外部进程。子代理执行标识为外部声明，验收需另查实际交接证据。

#### 作者离开后自动收回授权

**#348 单次创作授权（已确认，取代旧空闲计时）。** 作者在可信网页核对工作空间、设备、作品、材料版本和动作，一次选择 2 小时、8 小时（默认）、24 小时或自定义未来截止。预设从服务端签发时起算，自定义必须显示日期、时区和绝对时刻。确认页回显预计截止，回执以服务端为准。常规调用只在当前时间严格早于截止且未结束、未撤权、全部绑定仍有效时放行。不得永久授权。自定义不另加隐含时长上限。

- **有效期间。** 关闭网页、网页空闲、登录自然过期、换宿主、重启、离线重连都不改变截止。新网页登录不自动接管业务证明。服务端独立保留签发关联和撤销状态，删除网页会话或轮转 Cookie 不得误杀、延时或复活授权。本人重新登录后可管理自己同一租户内的授权。仅作者通过网页明确延长仍有效的原授权，权限和任务代次不变。键鼠活动、读写、交稿和模型运行均不延长。不启动续签守护进程、周期性 Hello 或强制提醒。允许被动显示剩余时间，离线标记未核实。
- **Windows 管理界面（已确认）。** 托盘仅持有受限状态投影，原生层按当前实例、租户、账号、配置、设备和作品逐项验权，不向界面导出委托、登入凭据、材料或正文。不得接收助手指定的任意跳转地址。浏览器入口仅允许[专用 Web 站点](#windows-浏览器专用-web-入口)，禁止 URL 中携带证明、作者会话或写操作。登录账号或原授权不匹配、锁屏、切换用户或失联时停止展示并拒绝管理动作。批准、拒绝、主动延长和撤权仍由本人网页按原权限及幂等契约执行，禁止借托盘静默管理。
- **立即停止。** 结束本次创作撤当前书的原授权和全部派生执行权，包括自然到期后尚未结束的任务。主动注销签发登录撤该登录签发的授权，其他独立登录不受影响。退出全部登录或停用账号撤该账号全部相关授权。成员移除撤对应租户内权限，设备禁用撤该设备全部委托，作品失权撤该书，均不等待客户端在线。重新加入、启用或登录不复活旧权。退出宿主不等于主动注销。关闭网页前明确提示分享仍将继续，提供随时可用的管理入口。
- **自然到期的唯一例外（M1b 起）。** [在途任务](../backend/services/agent-tools-spec.md#创作授权到期时的在途任务)凭原设备、账号、租户、委托证明、作品、任务、代次、角色和冻结依据，只能完成原任务及核对原操作的最小回执。仅豁免授权截止时间，不豁免证明校验、成员资格、权属、撤销、版本或任务约束。不签发额外通用凭据，不延长原授权。禁止预占任务、开新轮次、补读、普通投稿和读取新结果。任务号和助手自报均不能单独证明权限。旧版、前台、普通调用与未获执行权的请求没有此例外。
- **取消独立书目授权及计时。** 设备配对后默认看不到任何书。作者只在网页选择要分享的书。列表、搜索、详情仅展示当前实例、租户、作者、设备与配置下仍持有有效单书委托的作品，不列其他书名、总数或命中提示。逐书复核，结束或到期即移出，不影响其他书。无单书分享时列表为空。查看书名不赋予正文、图谱或对话权限。设备配对、作品申请码、旧前台通道和业务请求超时保持原规则。
- **存量迁移（建议）。** 旧书目只供本人在网页核对及撤销，不参与新版枚举，不转为任何单书权限，不再签发或延长。切换时保留旧单书已批准的原材料、动作、原登录约束和既定截止；冻结旧活动续期，禁用旧挑战，未到期旧权可用至原截止或更早撤回。已过期、已撤回不恢复，不自动转八小时。旧版缺周期字段只走明确标注的旧策略，原授权不可原地升级。需新周期时本人预览并原子替换，未核准或失败保留原权。旧客户端和旧服务不识别新策略时禁止降级执行。升级仅回收已核实归属的旧提醒任务和组件，不删除配对或历史。撤销语义参照 [RFC 7009 §2.1](https://www.rfc-editor.org/rfc/rfc7009#section-2.1)，授权时长由本产品自行定义。

### 2.2 两台自管机器提案

M1 #348 要求受限 SSH 实机验收。**写作机 A** 运行隔离的 Narrative Maestro 和本机 CLI，作者在 A 的网页管理授权。**助手机 B** 运行支持本地工具的客户端。已登记设备的业务调用只需要 B 能主动连接 A 的 SSH 服务。新设备的首次连接另见[设备码登录](#设备码登录)。SSH 负责验证主机、限制允许启动的进程和传输输入输出。每次取材和交回仍受 §2.1 的网页授权约束。两台设备和所选第三方助手都可能接触作者主动分享的内容。

- A 为本工具单设无管理权限的账号和专用登录凭据。管理员固定服务端程序绝对路径、最小环境和本机 API 端口，仅允许无终端的前台工具模式。按 [OpenSSH 密钥限制](https://man.openbsd.org/sshd.8)及[会话配置](https://man.openbsd.org/sshd_config.5)同时限制命令和转发。服务端强制固定入口（`ForceCommand`），禁用转发（`DisableForwarding`）、终端、隧道及用户启动脚本。不得获得通用 shell、文件传输、端口转发、代理转发或 X11 能力。拒绝客户端附加的命令和子系统请求，不能将原始命令拼入命令行。工具只需已安装的独立包，不可读取开发配置、仓库、其他用户的文件或数据库。
- 旧版由本人事先核对 A 的主机指纹并指定专用连接配置。新提案由认证后的配对通道交付主机身份，客户端自动核验并固定。只使用受信的 OpenSSH 客户端和固定目标，禁用交互式密码、连接复用和转发。主机未知、密钥变更、未配置信任或连接失败都明确停止。不得通过作品、模型参数或所在目录指定主机、可执行文件、代理、SSH 选项和远端命令。不得把私钥或个人 SSH 账号交给模型。安装工具不代改两端的 SSH 服务、密钥、信任文件或防火墙。[Windows OpenSSH 客户端](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)按实际系统核对可用性。
- #521 前台模式的隔离演练可用原 §3.4 进程，原配对密钥只在 A 的进程内存。接入 #541 后正式跨机入口必须使用下方 v2 登记协议，前台凭据仅存活于原连接，新分次业务按[单书协议](../backend/api/m1-api-contract.md#单书交接和委托绑定)另验。禁止远端指定旧模式跳过设备检查。网页确认前只显示公开配对信息。不得通过反代、转发开发 API、局域网端口或公网隧道替代。生产禁用、默认关闭和回环检查保持不变。 跨机 Web 通道只按[专用入口](#windows-浏览器专用-web-入口)单独验收，通过前保留原限制。
- 仅本人主动使用的助手或作者本人通过本地程序发起写作连接。关闭输入、显式退出、超时、崩溃和断网时停止接单，回收子进程和连接。前台空闲 15 分钟或总时长达到 8 小时后关闭，单次请求限时 60 秒，结束后先等 5 秒再强制回收。独立模式只清进程内副本。已发写入按未知处理。断线不代替网页撤权。
- 两端各自验证连接。B 按作者预先核对的主机密钥严格匹配目标，A 限定专用公钥与固定程序。SSH 登录只取得连接写作工具的能力。A 每次业务调用继续校验原授权，执行方声明不构成身份认证。命令限制、转发限制和普通文件访问隔离分别实测，缺任一项都不能签收。
- 诊断只报告失败步骤和修复建议，不记授权码、原文、问题、凭据、私钥路径或完整 SSH 诊断。工具不能阻止宿主自行保留历史或把输入发往其模型服务，配对前须提示这一边界。

**[独立命令](../backend/services/agent-tools-spec.md#354-在任意目录分次调用)与设备身份。** v2 在同一固定入口增加受限单次请求。命令结束即回收 SSH 子进程，协作仍有效可另开进程。绝不复用旧前台密钥。不得保存网页登录态或借提醒程序驻留命令通道。

**#348 按书共享的信任边界。** [客户端](../backend/services/agent-tools-spec.md#按书共享委托与租户隔离)复用连接，不从设备、Skill、进程、沙箱、助手名或公开编号推断用户权限。同一系统用户下能运行客户端的程序均能使用当前配置中已批准的分次权限，包括查回原回执和结束该份分享。授权前明确提示。不能据此声称同一操作系统账户内的程序彼此隔离。

**MCP 与任务边界（#348 已确认设计）。** 同一系统账号下的宿主共享设备信任。角色是任务约束，不能认证调用者。授权时逐项列明角色、可读稿件、能否让下游继续读本轮产物、图谱范围及允许动作。服务端以原委托与不可改绑的任务记录取交集。任务 ID 只定位，不能单独取材或交回。任何可使用该委托的本机程序都可能申请其允许的任务，不能承诺同账号程序间保密。主助手按[职责](../backend/services/agent-tools-spec.md#mcp-主入口与角色分工)最少转交，不能将主助手工具或授权交给无隔离的子代理。

- 每次请求和提交前按原绑定校验。重开 stdio、宿主自报角色、工具可见性、提示词、任务号和协议标注都不能提高权限。角色任务始终绑定原委托，截止后仅可按上文收尾，禁止甲书任务读取乙书的证据、边、母稿、问答或回执。游标、缓存和恢复索引还须绑定作用域和版本。不得以查询耗时之外的计数、名称、摘要或错误差异泄露未授权作品。
- 发现不连网。撤权、切账号或切空间使旧进程后续请求和迟到输出失效，不向新配置投递。自然到期仅保留原绑定的收尾与最小核对。MCP 无系统管理、任意文件、通用查询、提权、本人确认或内置模型工具。传输重试不代替写入裁决。独立授权仍由作者网页和原生管理面完成。
- 未来 SaaS 才按 [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) 与 [MCP 授权](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)接入 HTTPS，逐请求核验令牌发行方、受众、资源、有效期与成员关系，不透传下游令牌，不把连接号当身份。复用同一领域校验，私网登记和 SSH 不对公网开放。

#### 子代理调用边界

**M05 先实测，T04 再核任务。** 同一系统账号的普通 MCP 配置具有共享委托能力，工具过滤、模型自报角色和任务号均不足以隔离。默认采用主助手最少转交。实测须证明子代理没有继承完整历史、其他书、主助手凭据、共享 MCP 或可重新获得同等访问的命令通道。隔离失败时停用子代理，作者要求独立复核时明确阻塞。单助手只可作为另行记录的对照。

只有宿主能提供由可信适配层控制且不可转用的单任务通道，并通过服务端强制授权验证，才可启用直调。服务端从通道绑定取得原委托、任务、执行代次、原委托有效期和动作子集，只准读当前任务和交回对应类型，禁止申请授权、开新任务、通用取材或改目标。自然到期即禁读，仅保留原代次收尾动作。取消、撤权或任务结束即关闭。不得将共享证明放入角色模板或上下文。M05 用受控样本记录能否限制，未证明则关闭直调，转交路径仍须真实隔离。T04 用实际服务验证，新增宿主私有协议须另行评审。

写作机保证所有受管任务的准入与交回互斥，不能监控宿主离线推理或收回已读明文。宿主在申请独占前须结束其他角色、等候审核完成后再恢复，留存不含正文的开始和结束顺序。不把服务端拒收迟到输出描述成已经终止外部模型。

#### 按书核验与恢复

1. **身份。** 服务实例由固定目标核验。设备身份来自已认证连接。用户、租户、成员资格和原登录由服务端从本人已确认的绑定解析。未绑定时只能登记或申请，不能查询作品、其他账号或租户。切换须本人在助手输入之外确认，业务参数不得选择另一配置。
2. **权限。** 逐请求核对原委托及证明、设备启用、对应周期策略和撤销记录、当前成员资格、作品归属、材料、动作、期限及相应版本。按上文只对原任务收尾豁免时间条件。每本书都要用自己的委托。无权和不存在的受保护资源不暴露可区分的详情。不能按标题、设备、最后一次使用或任意可用委托回退。
3. **恢复。** 只有分次委托可从安全存储取用。仅对当前配置重新向原服务核验，失败不改用其他配置。失联显示未知，未明写入仅按原号查回。重启和换助手均不续期。前台绑定原进程，通道断开不重接，不能改成分次。
4. **切换与退出。** 切换先停旧配置的调度和请求派发，丢弃迟到显示，可能已提交的写入保留在原配置待查。主动注销、成员移除或设备禁用后，服务端拒绝相关委托，不依赖本机清理。

- #521、#531 在受管 Linux 专用账号上强制固定程序，结合 [OpenSSH 的 ExposeAuthInfo](https://man.openbsd.org/sshd_config.5) 核对实际认证公钥，仅接受已登记的唯一公钥。无法可信识别则拒绝跨机模式。专用账号不能写入口、配置或设备登记。固定进程到写作机服务走受限 Unix 域套接字，按系统对端身份区分传输与本机管理。固定入口的控制帧不能传入设备身份断言、套接字或 HTTP 路径。本机原生入口仍限回环，固定为本机，不接受跨机声明。旧 X 凭据路径拒绝新委托。
- 新委托由客户端生成独立的 32 字节随机凭据。公开码和验证摘要分别以 ASCII 前缀 `nm-pair-v2`、`nm-proof-v2` 拼接原字节计算 SHA-256，编码沿用 §2.1。写作机只存摘要。每次由原生客户端通过受保护的传输层出示凭据，原值不进入助手可见的协议、参数、日志、回执或标准输出。按协议核对设备、委托、证明及所属范围，旧版另核对入口。只凭公开码或设备不能读写作品。
- 仅用本人本机、禁漫游的系统安全存储，按服务实例、租户、用户、设备、范围、模式和委托隔离。Windows 可评估[用户级 DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)，Linux 评估 [Secret Service](https://specifications.freedesktop.org/secret-service/latest/description.html)。不可用时只允许显式选择前台模式，不写明文。这些存储方案只解决用户级保护，不同人员需要本机隔离时须使用独立系统账号。助手名是逐条自报，不认证厂商或模型。不能承诺防御已控制本机账号的程序。
- #530 本机程序预览差异、管理员确认、验证受限配置，失败回退。缺 SSH 仅引导安装。禁止自动启用服务、改个人密钥与信任文件、修改防火墙或开放公网。#532 移除先持久禁用设备并使所有申请、授权和挑战失效，再阻断公钥、终止现存通道并核实。部分失败继续拒绝，显示待清理并可重试。重新登记取得新 ID，不恢复旧任务。已交给外部的副本无法远程收回。

### Windows 浏览器专用 Web 入口

**#348 自部署修订稿，已确认。** Windows 从托盘打开现有创作工作台或指定申请。浏览器只连接本机 Web 网关，网关通过已有配对的 SSH 专用入口连接 Linux。作者无需配置域名、DNS、证书、代理例外或额外运行时。配对只准设备接入，作者仍在浏览器登录，由写作机本人权限决定能否创作及批准。MCP 委托仍按书独立裁决。

**路线变更。** [原 P01 对照](https://github.com/lyty1997/Narrative-Maestro/issues/582#issuecomment-8035798329)中，专属域名和 IP 均指向回环，Chrome 仅对 IP 直连。自部署撤掉公网站点名、DNS-01、Linux 站点证书和跨机透传浏览器 TLS。原联调域名 `dev.narrative.maestro.axialmuse.com` 仅预留给云端开发测试，本轮不改记录、不签证或部署。云端需独立 HTTPS、登录和租户边界，不能复用自部署临时会话或作为失败回退。

1. **浏览器入口。** 本人点击后启动独立、受管的 Windows 网关进程。每次启动生成不可复用的随机标签，采用 `http://nm-<随机标签>.localhost:<端口>`。名称仅区分浏览器来源，无授权能力。仅独占绑定系统分配的 IPv4 回环端口，核对实际对端、Host 与端口。先以无敏感数据的启动页验证默认浏览器直达，再展示登录。按 [RFC 6761 §6.3](https://www.rfc-editor.org/rfc/rfc6761#section-6.3) 验证保留名本地处理，不依赖公共解析。P01 必须实测默认浏览器、现有代理、IPv4 可达性及所需安全上下文能力。此前 IP 直达不证明随机本地名称可用。失败停在图形界面，禁止改信任、改代理、手改 hosts、跳过警告或回退云站。
2. **可信边界。** 浏览器到网关是本机 HTTP，网关能读取或篡改页面、口令、会话引用、正文及决定。网关和本机系统、浏览器、受管程序均在信任边界内。仅写作机保有正式作者会话和最终裁决权。不得宣称浏览器到 Linux 端到端保密，不能抵御恶意本机管理员、同权限进程控制网关或同源恶意脚本。网关与托盘、MCP 分进程，核验受管程序及安装来源，禁止任意加载插件。托盘只接收非秘密打开目标和最小状态，MCP 工具不提供网关接口，即使本机进程访问入口也不能仅凭设备配对复用作者登录。登录数据仅在处理所需内存中短暂存在，不写日志、缓存、诊断转储、命令行或剪贴板。不得通过本机管理接口导出会话或代办批准。
3. **跨机专用通道。** 沿用配对固定的 SSH 主机身份、设备密钥和 [ForceCommand、DisableForwarding](https://man.openbsd.org/sshd_config#DisableForwarding)。换公钥或登记不符时拒绝。只扩展固定应用协议，写作机从受信设备连接核验登记、实例、账号、空间和代次，只到固定 Web 套接字。禁止任意命令、目标、通用转发和代理。原 Web/API 仅回环，43627 只用于设备配对。两端按发布清单逐项核对规范路径、方法、内容类型与限额，清除外来身份和转发头，拒绝歧义路径、外跳、开发登录、系统管理、配对、任意文件及未登记接口。网页资源、API、SSE 同源，流式逐段传输，有界背压、取消与超时，控制流不得因长流饿死。
4. **登录隔离。** [Cookie 不隔离端口](https://www.rfc-editor.org/rfc/rfc6265#section-8.5)。回环网页不用 Cookie 认证，网关丢弃浏览器 Cookie 和上游 Set-Cookie。采用[同源 SharedWorker](https://developer.mozilla.org/en-US/docs/Web/API/SharedWorker) 在内存中代发限定的登录、JSON 和流式请求，持有仅当前通道有效的浏览器会话引用，不能导出给页面。写作机侧适配既有登录、会话及 CSRF 校验，原站不变。引用不写 Web Storage、IndexedDB、URL 或磁盘。不同端口、浏览器配置、设备、账号或租户不得共享。无持有者或 Worker 被回收后如需重新登录，不重配设备，不自动结束原 MCP 授权。详见[协议](../backend/api/m1-api-contract.md#windows-浏览器跨机工作台)。
5. **跨站和本机请求。** 未认证的顶层导航只返回无私有数据的页面壳。严格验证预期 Host、端口和来源，跨站子资源与 API 拒绝。写入和登录要求精确 Origin，拒绝缺失、null、其他端口或其他本地站点。校验 Fetch Metadata、专用请求头及 CSRF，读取和事件流也验登录与资源权限。禁止开放 CORS、嵌入、第三方脚本、持久 Service Worker、重定向及敏感缓存。外部进程可以构造 HTTP 请求，来源、回环、随机标签和端口都不是身份凭据。浏览器遇到不可信内容或脚本注入时同源隔离不足，须限制脚本来源并清理作品渲染。

6. **独立回收。** 短暂断网保留原监听和页面内存，恢复须重验身份和代次。网关与 Worker 维持可感知失联的生命周期连接，失联即冻结编辑提交并清空引用。网关结束后不得从旧页自动重发任何凭据、正文或决定。异常退出与本机恶意进程抢占端口间无 TLS 身份保证，这一残余风险须在 P01 明示，不得把随机名称当作凭证。换机、退出托盘、锁屏、崩溃或设备撤销关闭入口，销毁浏览器绑定，停止流并拒绝旧代次。正常退出先通知服务端失效再释放监听，异常失联由写作机关联连接断开与有界清理。重开生成新来源，不能把旧端口当作登录依据。设备撤销同时终止对应 MCP 权限，退出界面、失联或回收 Web 通道不触发作者注销。单项申请到期或决定不关闭其他作品页面。仅有申请页时使用结束即回收。

**门槛。** P01 先用隔离样例验证真实浏览器直达、无 Cookie 跨页登录绑定、资源和流、受限 SSH 及清理。原 0052 测试登录、显式 SSH 命令、改代理启动的浏览器和合成证书都不能代签。若默认环境不能直达或隔离登录态，停止 P02、P05 及其下游，重新评审。H01 再验证正式作者登录和生产授权入口，不能打开开发接口。

**部署范围。** Linux 管理员初次准备、受限账号与网页开配对窗口仍独立。设备配对完成后，普通作者从 Windows 完成浏览器创作和最终批准，无需再切回 Linux。

### 设备码登录

**#348 设备登录体验已确认。** [客户端 auth](../backend/services/agent-tools-spec.md#用-auth-登录写作机)需要解决首次连接的信任来源。目前未登记公钥不能走受限 SSH，普通服务进程也无权修改管理员登记。在一次性安装时配置以下最小能力，保留原业务通道。

- 作者在写作机已登录网页主动开一次配对。只在选定的私网接口短时开放专用配对入口，限设备登记，无作品、网页登录、通用代理和系统管理接口。关闭配对时停止监听和发现。业务 Web、API 保持回环。若部署不允许该入口，明确报告未就绪。
- **#348 固定配对端口，已确认。** 写作机采用固定的配对 TCP 端口 43627，仍只在本人打开的配对窗口内绑定所选私网地址。端口被占用时报告不可用，不切换端口。防火墙由管理员自行决定，仅允许指定助手机地址访问选定写作机地址及该端口。程序不得自动更改防火墙。发现失败时保留手填地址，不要求放开组播或业务端口。
- 可用[局域网服务发现](https://www.rfc-editor.org/rfc/rfc6763.html)提供地址提示。不得广播码、公钥以外的凭据、作者或作品信息。发现结果不授信，客户端不得扫描网络或向多个候选并发试码。手填地址走同一验证。
- 设备码由写作机随机生成，使用 8 位易辨字符、分两组显示，5 分钟有效。只在写作机本机页面显示，客户端隐蔽输入，不写历史或日志。采用经审查的现成口令认证密钥交换实现，参照 [PAKE 的适用条件](https://www.rfc-editor.org/rfc/rfc9382.html)，须验证平台和依赖可用性。不得自行设计密码协议、明文传码或用码的普通摘要充当网络凭据。已确认使用 Serenity Kit OPAQUE 和方向分离的 JWE，见[设备登录协议](../backend/api/m1-api-contract.md)。
- 一次只允许一台新设备完成配对。限制尝试频率和总次数，连续失败 3 次、取消、到期、原作者退出或服务重启均关闭窗口。成功认证后原子绑定本次请求并废止短码，不能换设备或再次使用。短码持有者可登记设备，提示仅输入到本人安装的客户端。
- 由本机受限登记组件处理设备写入，复用原登记锁、严格校验、预登记和回退。仅接受核验过的本次登记，不能接受远端提供的配置、命令或文件路径。网络进程和 Web 均不以管理员身份运行。预登记只允许原设备完成测试与激活，过期未完成需撤销并清理，结果不明先按原申请核实。
- 设备登录仅授予发起委托的资格。恢复须重新校验当前账号、撤销状态与单书委托。一次连接不能自动分享任何作品。

### SaaS 开放前的隔离条件

**当前只验自建。** 禁止把私网发现、43627 配对、SSH 专用入口、回环 API 或开发登录对公网发布。未来云服务使用独立 HTTPS 接入，`auth` 可引导本人浏览器登录并选择工作空间。受限设备可评估 [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628.html)。发行方、客户端认证、令牌受众、有效期、撤销和设备丢失处置需另行评审。云与自建凭据不得通用。

- 参考 [OWASP 多租户隔离指南](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)。服务端按已认证会话核对当前有效成员关系。团队权限取成员权限、作品权限和委托范围的交集，角色变更立即重算。跨租户不泄露名称、存在性、数量或错误详情。系统管理通道单独授权、最小化并审计。
- 按[事务边界](../backend/data/repository-and-transaction-contract.md#8-service-facade)设置事务级租户及用户上下文。业务角色不得拥有超级用户或 BYPASSRLS 权限，业务表启用并强制 [PostgreSQL RLS](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)。身份引导仅可解析必要归属。缺失上下文拒绝，连接池复用不得继承旧租户。RLS 之外仍要检查用户及单书授权。
- 缓存、索引与向量检索按租户和作品分区，涉及不同权限的结果另按用户、授权范围及版本区分。检索前限域、返回前核权。对象下载、Git 历史、导出与恢复均核对归属，禁止跨空间复用链接。异步任务在执行和交付前复核归属及权限，撤权后不再交付。
- 模型调用按租户核算额度、速率、并发及费用，外部助手自行作答不触发平台模型。审计隔离查询，记录实际用户、设备、授权和结果，不写正文或凭据。上线前另验正式登录、限流、审计、监控和[跨租户反例](cli-acceptance.md#多租户隔离对照)，不能用自建联通代签。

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

### 自部署已有作者登录

#### Linux 原站生产首登（#599 已确认）

本节补齐 §3.2 与 H05 之间的缺口。现有开发凭据仅供开发，Windows 的作者登录要求已绑定的设备。两者都不能让未配对的新写作机完成生产首登。下列增量仅用于显式启用的 Linux 自部署实例，默认关闭。

1. **首次进入。** 部署者通过本机受保护的管理入口给指定邮箱生成一次性邀请，有效 30 分钟。本人在 Linux 原站输入邮箱、邀请和自设的原站密码。只创建新账号及其默认空间。邮箱已存在一律拒绝，不能用 §3.2 草图的 upsert 登录旧账号。邀请不授予管理员身份。若是升级已有账号，部署者须先核实并指定确切用户和空间，仅可为尚无原站凭据的该所有者另发一次性原站激活凭据。两类用途不可互换，均不提供改密、找回或重置。
2. **再次进入。** 以后只用邮箱和原站密码。复用现有 Argon2id 参数与校验实现，凭据、用途、会话与 Windows 独立。原站登录不读取 Windows 密码、设置码、设备身份或 MCP 委托。首次提交丢失响应时先查会话，再尝试普通登录，禁止自动重发邀请或注册。
3. **管理员资格。** 部署者核实新账号与空间后，按原有 `AUTHOR_SETUP_ADMIN` 明确指定并重启 API。原站会话在重启后仍须重新核实当前所有权和配置。管理员在「设置 → 账号管理」给本人签发 Windows 初次设密用的设置码。切换指定对象立即失去原资格。全程无需先有 Windows 设备。其他所有者、其他空间和 SSH 应用流均不提供管理权限。
4. **部署边界。** 独立的自部署开关默认关闭，限定 Linux 回环、固定原站来源与受保护的配置。生产要求安全来源和 Secure Cookie。校验实际监听与精确 Origin，不信任转发头。原站账号管理与设备配对分别启用，保持其资格检查。生产禁用开发凭据，不能通过打开开发版 `LOCAL_CLI_ENABLED` 或公开通用 CLI 路由实现。云端与跨机路由均不接受原站认证。部署错误停止启动，不退回开发入口。
5. **验收。** 依 §4 持久化摘要，旧会话迁移后不强制重登，库内摘要不能充当凭据。沿用 §5 认证严格档，来源与规范化账号分别限流，认证限流异常拒绝签发会话。保留 32 KiB 上限、有效会话拒绝替换、同源校验、双 Cookie 轮换和防伪。按 [OWASP 认证](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)及[会话管理建议](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)核对统一失败响应、注销、到期与日志脱敏。仅记录操作类别、结果、请求标识及必要的内部归属。凭据不进入参数、报告或浏览器持久缓存。

**自部署步骤。** 升级前备份数据库和服务配置，再在停写窗口应用 0058、0059。已有会话不能从摘要还原，已有邀请或原站密码不能用回退脚本丢弃。降级前核实备份与期间写入。原站和 Windows 保持两套独立密码。

1. Linux 使用带原生 Argon2 的 Node.js。API 与 Web 均指定 `NODE_ENV=production`、`SELF_HOSTED_ORIGIN=http://localhost:13480`，关闭 `LOCAL_CLI_ENABLED` 与开发凭据。API 设 `PORT=13481`，Web 构建时设 `WEB_API_PROXY_TARGET=http://127.0.0.1:13481`，启动 Next 时指定 `--hostname 127.0.0.1 --port 13480`。在这台机器的浏览器打开所配的 localhost 来源。若用 HTTPS，必须配置与实际相符的受信任回环来源和前置代理。设备配对另需在完成本机准备后为两端启用 `SELF_HOSTED_PAIRING_ENABLED=true`。
2. 使用仓库 Compose 数据服务的部署者在本机终端核对项目和私有 `.env` 的数据库目标，运行 [原站邀请脚本](../../scripts/origin-invite.sh)。新账号用 `NEW`，已有账号先核实并在 `.env` 指定 `AUTHOR_SETUP_ADMIN=用户UUID:空间UUID`，再用 `ACTIVATE`。本人仅在 Linux 原站相应表单填写一次性凭据。其他数据库拓扑由部署者在目标实例调用同一部署函数，禁止把管理连接交给 Web。
3. 新户完成首次注册后，部署者在目标库按本人邮箱核对 `users.id`、`tenant_members.role='owner'` 及 `tenants.owner_user_id` 对应的唯一空间。将核实过的 `AUTHOR_SETUP_ADMIN` 交给 API 并重启。已有账号激活之前就要完成这一步。管理资格不从邀请码继承。仅在原站「设置 → 账号管理」为本人签发 Windows 设置码。

#### 写作机本机签发设置码

**#348 M1a H05 #599、H06 #600 已确认。** 默认由管理员在 Linux 写作机原站「设置 → 账号管理」签发一次性设置码，终端脚本保留应急。可以在配对前准备，也可以给已经配对的设备补做首次设密。无需重复登记。发码不产生设备、登录会话或作品权限。

**签发资格。** M1 成员角色仅有 `owner`。由部署管理员在写作机受保护的本机配置中明确指定允许管理的账号与工作空间 ID 对（API 进程私有配置 `AUTHOR_SETUP_ADMIN=用户UUID:空间UUID`，重启 API 生效），默认空，网页不可修改。每次查询和签发均核实原站登录、该对已指定且当前仍是有效所有者。M1a 仅能给当前空间的本人账号发码，不提供账户搜索、替他人发码或平台管理。首个访问者、其他空间所有者、配对设备均不自动获权。

**首位管理员的入口。** 先通过 Linux 原站的独立认证，再核实管理资格。原站登录不依赖 Windows 密码或设置码。

- 早期联调沿用仅 Linux 本机可用的样书测试登录，只指定该账号与空间。该路径不能签收生产认证。
- 新生产部署走 #33 受控准入，由部署者核实首次创建的原站账号与空间并指定，在有效原站会话中打开设置。邀请码只作新户准入，不能接管存量账号。存量管理员使用与本人和空间绑定的激活码。
- 存量管理员沿用可信原站登录。没有可用原站登录且尚未设密时，保留 Linux 本机管理员运行 `scripts/author-setup.sh` 的应急路径。脚本属于部署管理权限，仍须核对唯一目标账号和空间，不能重置已设密码。保持交互终端及 SSH 拒绝条件。没有任何可信入口时停止，禁止凭回环地址、转发头或设备配对自封管理员。

**边界。** 仅 Linux 自部署原站挂载[管理接口](../backend/api/m1-api-contract.md#写作机原站设置码接口)，校验同源、防伪、会话和归属。拒绝任何跨机绑定。Windows 网关、SSH 应用流、Worker、托盘、MCP、云端均不提供签发能力。普通写作服务不提权。遵循 [OWASP 一次性凭据建议](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)，限定有效期、使用次数与留存。

#### 隔离自动化限制

仅 164 和 168 的 [E03 批次](cross-machine-automation.md#e03-一次准备后连续调试已确认)允许管理员在本机一次核准最多 8 轮、8 小时的隔离启动和限定回收。普通执行器仅用服务账号。专用回收组件独立于生产构建，须从空活动登记开始，以受管登记和两端实测信息核对归属，拒绝任意编号和跨轮操作。手动轮次不能补作批次授权。不得持有管理员密码或增加通用免密权限。

**E01–E07 已确认。** [跨机自动验收](cross-machine-automation.md)只在预先核验的独立实验环境内，把原站指定管理员本人、测试作者本人对应的页面动作交给各自的测试驱动。允许它们经界面输入本轮新生成的凭据，完成配对、设密、登录、批准、编辑、审核决定、采纳与撤销。按账号、空间、设备和运行号分别核对，禁止交叉使用。生产、个人环境和当前共享联调机仍由本人操作。MCP 和托盘都不能批准作品访问。真实宿主审批、沙箱、额度与子代理隔离不适用这一例外。

不改原站登录与发码资格、设备核验、受限 SSH、CSRF、会话、租户及服务端裁决。设置码仍须通过本机网页真实签发，保持 30 分钟、一次性、补发失效和已设密不可覆盖。不得伪造本机终端、清除 SSH 标记、使用应急脚本代替网页、增加测试登录接口或将测试配置带入生产构建。Linux 管理员首次准备独立留证，不能在当前个人账户或真实作者系统上无人值守执行。

夹具控制权限与浏览器、MCP 测试进程分开，后者只持普通用户能力。管理权限只用于运行前准备与结束回收。不得写入会话、授权、任务结果或回执，不得向页面注入身份。不得复制已配对用户配置。重启、断网等故障由隔离实验平台在本轮专属实例上触发，不重启共享服务、不改真实网络设置。故障恢复后重新核对环境和归属。不能证明隔离时停止并标阻塞。

#### 长期实验授权已确认

**短批限制继续生效。** [长期无人值守方案](cross-machine-automation.md#长期无人值守方案)只适用于另行核准的专用实例，不能升级正在运行的批次。生产、开发机上的真实作者环境、产品管理员的本机确认以及作品授予规则均不变。

| 决策 | 已确认的 E03 | 长期实验许可范围 |
|---|---|---|
| 可授权对象 | 164 本机确认一批固定程序和两种客户端包 | 仅在 164、168 本机分别登记本实例、受信的 163 控制身份、允许的 162 与 163 构建来源、固定管理组件版本、允许动作、预算及撤销方式。机器、策略或信任变更后须重新核准 |
| 启动与登记 | 管理员在控制台运行登记，批次随退出或重启结束 | 164 允许已核准的系统服务启动专用测试登记与批次管理。开机仅复核与待命。现行[登记命令](../../scripts/remote/writer.ts)仍要求本机控制台和在线 API。由受管服务在当前轮次、API 就绪且有单独许可时启动隔离登记，收尾另验回收权限。沿用真实网页开窗、限时端口和受限 SSH。不得远程代替产品管理员、伪造终端、常开配对或由候选程序自批 |
| 日常换包 | 逐批核实摘要，换工作台需本机切换账号 | 在受信来源与预算内自动换普通候选。固定组件独立校验来源签名、提交、两种包和工作台摘要、迁移、适配版本和清单次序。新的候选只在清理确认后开新批。管理组件、登记与回收程序、验证策略及受信来源不能由候选包或调度请求更新 |
| 批次结束 | 每批最多 8 轮、8 小时，失败计数 | 保留两个上限。仅在此前已授权、前批终结且现场干净时，由 164 自行复核后启动下一批。没有自动延长中的批次，也不继承执行中的权限 |

**跨批限制。** 首次试行按一次授权累计最多 12 批、48 轮，任一耗尽即停止。每批启动和每次派发均先持久扣账，拒绝的重复运行号不重复扣账。单批 8 小时按 164 本机经过时间计入休眠，退出、重启、超时或策略变更关闭原批。未完成批次占用的额度不返还。163 与 164 各自保存授权代次、用量和停止状态，开批前核对双方记录。账本丢失、状态倒退、恢复快照不一致或无法验证经过时间均停止。上限不能通过换包、重启或另起控制进程绕过。补充预算需要本机重新核准。两机无需对时，证书仍按验证方样本签发并完整校验，作品授权由写作机裁决。

**停止优先。** 本机管理员能独立停用，163 可请求停调度、撤销候选或紧急停止。168 本机停用标志独立生效，即使 163 与 164 都已批准也拒绝新操作。无法读回任一端状态时不得继续开轮。停止记录优先于重启、待发队列和自动开批。停止后拒绝新业务与配对，终止在途驱动，只允许查询既有结果以及按既定归属完成已获准的收尾。归属、停止状态、受管程序或信任无法确认时只保留现场。撤销信任或预算耗尽不得由控制端自行恢复。每次准入、拒绝、扣账、停止、回收及人工恢复均按运行号留脱敏审计记录。

**管理面隔离。** 受信依据由固定组件从独立登记的构建身份验证，不能只凭可变分支、文件名、候选自报或同包附带的摘要。普通候选、浏览器及 MCP 不能写入审计、账本和指令目录，不能接触控制端签发能力、其他账号、宿主 Docker 套接字或 PVE 管理面。固定操作只接受预定义任务、摘要和本轮标识，不接收任意命令、脚本、路径或环境变量。禁止管理员密码托管、通用免密提权、修改登录策略或开启自动登录。具体签发机制、受管程序接口与权限清单须在实现前按仓库门槛核准。

##### UAT01 固定管理组件与准入清单（已确认）

本节已确认实施。两台实例首次启用仍需本机核准。普通短批保留作回退，普通候选、网页与 MCP 都没有管理入口。

- **信任来源。** 163 调度、163 原生构建、162 交叉构建各用独立的专用 Ed25519 密钥。密钥由各自受限的本地签发端保管，签发端只接受对应角色的固定字段，不能给任意内容代签。禁止使用现有 SSH 登录或产品密钥。来宾本机管理员分别登记上述公钥、两端实例及账号、固定组件摘要、允许动作、预算和单调递增的授权代次。来宾各自的状态回执也由独立身份签发，公钥随首次登记固定。私钥不发往其他主机，不随候选、运行记录或备份流转。密钥存储和受管配置须受本机专用账号权限保护。构建进程不能读取签发密钥，签发端独立核实来源、工具链与成品。
- **核验对象。** 由固定组件调用 [Node.js 的签名校验](https://nodejs.org/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback)。签名覆盖区分用途与角色的固定前缀以及原始 UTF-8 清单，按封闭字段集拒绝重复键、未知字段、重复来源、超限数据和类型转换。两份构建证明共同锁定仓库、提交、锁文件、迁移、适配版本和工具链。原生证明绑定原生包，交叉证明绑定交叉包与工作台。调度签名同时绑定两份证明的摘要、实例对、授权代次、操作、批次、运行号、包型和轮次。实际文件另算摘要，不能只验请求附带的值。保留 SSH 主机指纹与 E01 原始公钥文本摘要各自的校验。回执核对执行端身份、原请求摘要、阶段、结果、代次和运行号。旧代次、已撤销来源、未知状态和证据不全均停止。相同请求只查原结果，同号换输入拒绝。
- **固定接口。** 复用已固定主机密钥的 SSH，普通传送账号仅向受管组件交付限长清单及制品，不追加联网端口。164 用仅限本机的 Unix 套接字核对调用身份，168 以受限本机访问控制的收件目录和固定任务核验请求。预授权操作只含检查、按原号查询、开批、预扣本轮、暂存与切换普通候选、启动本轮、核对退役及回收、停止。开批和预扣仅由 164 裁决，168 在副作用前须见到 164 本轮核准回执。换版、启动、退役和回收各自再核对本机停用、原号及允许阶段。拒绝远程变更信任、预算、管理程序、任意命令、路径、参数或注入环境变量。管理入口采用独立限权身份，现有人工维护通道不能作为无人值守执行身份。撤销或更换公钥须在本机维护。
- **执行范围。** 164 固定系统服务只管理本实例账本、经验证的登记、退役与切换到指定普通身份。准备身份运行用户级引擎，业务身份执行写作机及浏览器。168 固定任务只调度已指定普通身份与本轮受管目录。禁用任意提权和自动登录。先用无密码的受限后台任务验证配置文件、临时凭据跨进程读回与 Edge。若系统不能提供必要能力，停止该分支，保留已登录桌面方案并另报选项。启用开机策略、持久权限或转换原有环境前先完成隔离对照和本机核准。

##### 长期传送和准备端交接（已确认）

仅适用于 164、168 这两个实例。管理账号仍只供人工维护。传送、签名、执行分开，首次启用前需在本机核准各自身份和组件摘要。未完成的服务不能预先获批。

本次复核两台来宾没有空闲的独立普通身份。164 的准备账号能控制数据引擎，写作账号运行候选。168 的甲乙账号持有各自作品和应用凭据。两边的管理员供维护使用。复用任一身份都会合并原本隔离的权限。SSH 的专用公钥只限制连接方式，文件授权仍按登录账号生效。保留现有端口、普通 SSH 传送和身份隔离这三个条件时，每机各需一个独立的受限身份。本次选定每机一个专用传送账号，不增加 163 的监听端口。

- 两机各自建立无管理权限的本机账号 `nm-lab-transfer`。仅接受来自 163 的本机专用传送公钥，经既有固定主机指纹的 SSH 交换受限的收件和状态。两机分钥，不能与维护、签名或产品登录密钥共用。禁止交互命令、转发、代理、用户脚本及任意目标路径。只读预检和停用回退验证通过后才可启用。启用前保存原有配置、检查生效规则并另验原管理通道。禁止扩大监听和防火墙规则。
- 164 本机分配空闲的同号 UID、GID，锁定密码、无附加组、无可写家目录。固定入口只向受管服务的本机套接字提交封闭请求。服务核对已登记的对端 UID、执行代次、来源、动作和实物，传送账号不能直接使用引擎、登记或系统服务。168 仅用 [Windows OpenSSH 限定的 SFTP](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-server-configuration) 交换收件和只读结果。名称、大小和归属不符时拒绝，受管程序先独立封存再验签。
- 168 固定管理服务以 [LocalService](https://learn.microsoft.com/en-us/windows/win32/services/localservice-account) 加专用服务 SID 运行。仅向该服务 SID 授予受管状态目录、回执身份及启动、停止、查询两项已核实的固定任务所需权限，不授予创建和修改任务、管理 SSH 或登录为测试用户的权限。普通候选无权写入签发目录、任务和固定执行器。两项预登记任务在本机核准运行树前只允许做停机核对。
- 164 准备程序与本机受管服务之间只用私有管道，每步核对运行号、原请求摘要和阶段。按顺序回读准备后的原任务与资源归属、停止与产品移除后的本库设备禁用行（保留微秒）、已封存归档的行数与原件及引用摘要。前三步均不得清卷。只有收到已核准的本轮回收指令、核清无待查操作且费用为零后才处理第四步，回读本轮容器、网络、卷、引擎及标记均已回收。普通运行输入、禁用行原件和私钥不发给控制端。重复只查原结果，状态不明停机保留现场。
- 撤回时先停调度，核实两端静止和回收证据，再停服务、禁用传送身份、撤销专用公钥及任务权限，保留用量与禁用归档。复核原维护和产品入口不受影响。任何额外账号、其他登录策略变化或扩大权限须另行核准。

##### 168 无桌面任务的最小权限对照（已完成）

168 的两个普通测试账号没有命中本机“作为批处理作业登录”允许项，也未命中拒绝项。按微软[任务注册和启动身份](https://learn.microsoft.com/en-us/windows/win32/taskschd/security-contexts-for-running-tasks)说明，管理员为另一用户注册 S4U 任务和普通用户自行注册的要求不同。启动还须具备批处理登录权。现有拒绝记录不能单独证明失败发生在哪一层。该权限适用于账号下的批处理作业，无法只限定到某个任务。作者仅批准一次逐账号临时对照。

限 168 的两个指定普通账号开展一次可回退对照。先读取实际本机策略、账号身份、组关系和拒绝项，不覆盖任何拒绝规则或域管理策略。每次只为一个测试账号临时增加这一项批处理登录权，由该账号本人上下文按标准接口登记无触发器的低权限测试任务。只执行固定的隔离测试，分开验证登记、非交互登录、配置、合成数据的跨进程保护、Edge 和必要网络。禁止保存登录密码、自动登录、改变交互式或远程登录权限、扩大任务目录权限、以管理员身份代跑业务。测试后核对任务和进程均已结束，按账号移除本轮新增的这一项授权，回读策略与原状态一致。发现差异或回收不明就停止并留证，不能用整份策略覆盖。

**对照结果。** 两个账号分别获权后，核对只有本人的一项允许发生变化。本人上下文调用 [RegisterTaskDefinition](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/nf-taskschd-itaskfolder-registertaskdefinition) 仍在登记 S4U 时返回 `0x80070005`。未进入批处理登录，不能推断后台运行时的网络或凭据表现。两次均已撤回并对照全部用户权限，任务、临时目录和程序均已回收。两个普通账号使用已有桌面时，1.5.15 原生及交叉包各自可验证、离线安装、启动带沙箱的 Edge 和两次独立 MCP 发现。保留现有桌面，单列 UAT06，不抵扣 UAT05。参照微软[批处理登录权说明](https://learn.microsoft.com/en-us/windows/security/threat-protection/security-policy-settings/log-on-as-a-batch-job)及[S4U 的约束](https://learn.microsoft.com/en-us/windows/win32/taskschd/principal-logontype)。

##### 168 非交互测试（已确认先做隔离预验）

- **登录方式。** 仅在 168 本机一次核准时，由管理员在 Windows 任务计划程序为两个普通账号各注册一个独立的低权限固定任务，选择无论用户是否登录都运行。采用系统的 [TASK_LOGON_PASSWORD](https://learn.microsoft.com/en-us/windows/win32/taskschd/taskfolder-registertaskdefinition)，由本人在系统界面输入这两个专用账号的新口令，允许 Windows 为固定任务保存登录凭据，并仅为这两个账号保留批处理登录权。该权利适用于这两个账号的所有批处理作业。禁止由项目、SSH、控制端、测试程序或日志接收密码，禁止管理员业务身份、自动登录及放宽任务目录权限。普通业务进程不能修改任务、安装目录中的执行器或决定下一轮。只允许固定执行器在核验本轮指令后执行指定业务，不允许任意命令。若系统策略不允许保存、登录失败或撤销，立即停机，拒绝降级。任务互相隔离，限制启动者和修改者。撤回时先停止并核对无在途任务，删除受管任务，核对凭据不再用于任务与原登录权基线，再禁用该授权代次。
- **无窗口业务。** 只在测试执行器内以普通账号走已存在的离线菜单安装与卸载。首次配对由同一候选源码构建的独立测试驱动调用正式 [authenticate](../../scripts/native/auth.ts) 的对话适配器，地址限定 164，短码仅来自该轮既有双向认证链路，内存单次消费。驱动和执行器分开核验，候选代码无权改执行器、任务或登记。保留真实网页开窗、产品码验证、设备归属及系统凭据存取。正式 EXE 不新增管道、短码或测试参数。配对前后均核对安装实例，之后用两种真实安装包的 EXE 启动工作台、网页登录、作者批准、跨进程调用 MCP 并回收。报告区分测试驱动首配与正式 EXE 图形首配，后者仍在 UAT06 独立验证。
- **验收边界。** 已批准系统托管任务的隔离预验和正式配对函数复用。常驻、开机与批处理权限的长期保留仍须本机核准。按以下顺序先做受控任务试验，分别回读非交互身份、个人配置、隔离的合成凭据跨进程存取、网络、Edge、安装与清理。保留桌面时的试验只作预验。两个普通用户均无交互会话时，重新实测两种包、真实首配与既有设备复用，验证授权收回、退役归档与无残留。未通过不得启动 UAT09 计时。

#### 已确认的密码与会话规则

#584 自部署已有作者首次在 Windows 浏览器输入邮箱、独立的一次性设置码和自设密码，成功后直接进入工作台。此后仅用邮箱和密码，无须返回 Linux。管理员初次准备时为指定已有账号和空间签发设置码（16 字节随机数，base64url 无填充，有效 30 分钟），私下交本人，库中只存摘要。该码与设备配对码、MCP 证明、开发密码和新户邀请码互不替代。一次性设置码不能改已有密码，补发使旧码失效。不开公开注册或密码找回。

写作机按账号和空间保存独立的初始化或已设密记录。原子消费设置码并写入加盐的 [Argon2id](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) 摘要（至少 19 MiB、2 次、并行度 1，独立随机盐至少 16 字节），密码 15–128 个 Unicode 码点，不截断。校验使用恒定时间比较，登录前按可信设备及绑定账号分别执行 §5 认证严格档，错误不泄露账号存在性。仅在验证当前设备归属、有效成员、作者凭据和登录防伪后创建作者会话。沿用 §4 摘要存储及既有注销、过期语义。仅接收[限定应用流](../backend/api/m1-api-contract.md#windows-浏览器跨机工作台)，不开放开发登录。隔离样书联调由本人在浏览器输入，不向会话、日志、截图或命令行传递。原站登录与云端准入不变。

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
