<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《Agent Tools — 分层工具箱规范》的设计内容、约束与维护边界。
-->

# Agent Tools — 分层工具箱规范

> 后端服务层 | 真相源 | 与 `../../architecture.md`、`context-orchestrator-spec.md`、`llm-gateway-spec.md`、`../agents/director-spec.md`、`../agents/writer-spec.md`、`../agents/reviewer-spec.md`、`../agents/graphbuilder-spec.md`、`../agents/stylist-spec.md` 联动

---

## 1. 文档定位

本文档是 **Agent 工具箱分层** 的真相源。它回答三个问题：

1. 哪些工具是所有 Agent 都能用的公共能力？
2. 哪些工具只属于某个 Agent？
3. 哪些底层工具只能由 Context Orchestrator 使用，不能暴露给 Agent？

本文档不定义具体 prompt，也不替代各 Agent 的行为 spec。各 Agent spec 只描述“什么时候该用什么能力”，工具权限、注册与暴露边界统一以本文为准。

## 2. 核心原则

### 2.1 上下文装配不等于工具发放

Context Orchestrator 负责装配 `AssembledContext`，但 **不需要把每个可用工具都随上下文一起交给 Agent**。

正确模型是：

- **上下文**：本次 LLM 推理需要看的工作集，由 Context Orchestrator 装配。
- **工具箱**：本次 Agent 任务允许调用的能力集，由 Agent Runtime / Tool Registry 按 `agent_type + task_kind + project_config` 授权。
- **底层适配器**：数据库、Git、AGE、EventStore、缓存、token 估算等基础设施，只能由核心服务调用。

这类似 Linux 中“进程地址空间”和“系统调用表”的区别：进程能看到的内存，不等于它能调用的全部内核能力；系统调用也不是由内存快照一起发放的。

### 2.2 工具按权限分层，而不是按实现位置分层

一个工具可以由 Context Orchestrator 实现，也可以由 LLM Gateway、Versioning Service、Knowledge Graph Service 或 Agent Runtime 实现。关键不是代码放在哪里，而是：

- 谁有权调用？
- 输入输出是否经过 schema 校验？
- 结果是否进入 EventStore / usage ledger？
- 是否允许出现在 LLM 的 `tool_use` 列表中？

### 2.3 Agent 不直接接触原始基础设施

Agent 不直接访问 PostgreSQL、AGE Cypher、Gitea、Valkey、provider API 或 EventStore raw writer。Agent 只能调用注册过的 typed tool。这样可以把权限边界、租户隔离、审计、重试和熔断收敛到工具层。

## 3. 三层工具箱

### 3.1 L1：公共 Agent 工具箱

公共工具箱是 Director、Writer、Reviewer、GraphBuilder、Stylist 都可以在授权任务内使用的能力。它们提供“任务运行所需的通用服务”，不表达某个 Agent 的业务特权。

| 工具类别 | 能力 | 说明 |
|---|---|---|
| `llm.call` / `llm.stream` | 统一模型调用 | 实际入口仍是 LLM Gateway / `meteredLlmCall`；所有调用记 token 与成本 |
| `task.progress` | 写任务进度 | 只写 agent task lifecycle 事件，不写业务状态 |
| `task.log` | 写结构化运行日志 | 禁止写密钥、正文全文、provider key；用于 trace 追踪 |
| `content_safety.check` | 内容合规检查 | 可用于用户输入、Agent 输出、提交前检查；结果按合规 spec 处理 |
| `context.request` | 请求一次上下文装配 | 调用 Context Orchestrator 的 `assemble()`；返回上下文，不返回工具全集 |
| `tool_result.record` | 工具结果登记 | 大结果按 Layer B 规则落 EventStore，只把 preview / pointer 留在 live context |

公共工具箱不能绕过 Agent 的职责边界。例如 Stylist 可以用 `llm.call` 做 polish，但不能因此获得修改图谱或推进章节状态的权力。

### 3.2 L2：Agent 独有工具箱

独有工具箱表达每个 Agent 的业务特权。只有对应 Agent 可以调用；其他 Agent 即使知道工具名也会被 Tool Registry 拒绝。

| Agent | 独有工具箱 | 权限边界 |
|---|---|---|
| **Director** | `workflow.transition`、`agent.dispatch`、`review.translate`、`review.challenge`、`user_decision.apply`、`graph.merge_or_discard_pending` | 唯一流程协调者；可以调度其他 Agent，但不直接写正文、不直接抽图谱 |
| **Writer** | `draft.start_stream`、`draft.append_delta`、`draft.pause`、`draft.resume`、`draft.rewrite_region`、`draft.finish` | 只生产 / 改写 DRAFT 正文；不决定审核通过，不写正式图谱 |
| **Reviewer** | `review.create_report`、`review.add_issue`、`review.attach_evidence_ref`、`review.attach_metric`、`review.finalize_report` | 只产出审核报告；不直接对用户发声，不修改章节正文或 pending patch |
| **GraphBuilder** | `graph.extract_pending_patch`、`graph.align_candidate`、`graph.mark_requires_review`、`graph.write_pending_patch` | 只写候选 pending patch；不直接 merge 正式图谱 |
| **Stylist** | `style.load_config`、`style.polish_text`、`style.validate_polish`、`style.rollback_to_original` | 只做表达层 polish；不装配大纲 / 图谱 / pending，不改变结构事实 |

独有工具可以内部调用 L1 公共工具，也可以调用受控 service facade。比如 `review.attach_metric` 可以消费由 Orchestrator 度量引擎产生的指标，但 Reviewer 不获得 Orchestrator 的原始图谱查询能力。

### 3.3 L3：Context Orchestrator 私有工具箱

这些工具只允许 Context Orchestrator 调用，**不得出现在 Agent 的 tool list 中，也不得作为 LLM tool_use 暴露**。

| 私有工具类别 | 能力 | 原因 |
|---|---|---|
| `raw_git.read_chapter_commit` | 按 git ref 读取章节原文 | 防止 Agent 任意读取大量正文或绕过证据指针 |
| `raw_eventstore.replay` | 回放结构化事件 | EventStore 是真相源，回放必须由服务层控制版本与租户边界 |
| `raw_graph.query_sql` / `raw_graph.query_cypher` | 读 AGE / 图谱快照 | 防止 Agent 越权多跳查询或把未审核事实当正式事实 |
| `raw_db.read_model` | 读取 outline / rules / project / chapter 等表 | 所有读取必须经过 tenant、revision、状态约束 |
| `token.estimate` | 估算上下文 token | 只服务 Layer A 装配裁剪，不是 Agent 决策工具 |
| `context.compress` | Layer A / Layer B 压缩 | 压缩策略是系统治理，不交给 LLM 自行决定 |
| `cache.read_write` | 读写 Valkey 缓存 | 缓存是性能层，不是业务事实 |

L3 工具的输出可以被 Orchestrator 处理后变成 `AssembledContext`、`EvidenceBundle`、`Metrics` 或 `tool_result_event` 指针，但 Agent 只能看到处理后的结构化结果。

### 3.4 作者主动调用的本机 CLI（M1，#348）

作者可在 Codex 中找书、请 Director 连续讨论并回到网页继续。当前 Codex 可以自己担任 Director，也可以按作者委托创建[专职子代理](https://developers.openai.com/codex/subagents/)接管这段对话。主助手负责调用工具和交回结果。网页仍可独立使用。平台不启动或控制外部助手，不保管第三方账号，不轮询待办来驱动推理。

**长任务用法。** 先由当前 Codex 直接读独立样书、写候选、提审阅意见，再从同一作品的网页验结果。在接通真实模型服务前就能迭代这一整段。固定输入回归走相同命令，另外保留一次当前助手亲自读题作答的证据。CLI 不注册为模型供应商，不能用外部提交伪造 Writer 执行、正式审核、平台用量或作者决定。

**命令契约已确认。** 复用仓库 Node 和 pnpm。运行 `pnpm --silent maestro --api http://127.0.0.1:<port>` 打开一个前台会话。默认用中文显示帮助和结果，`--jsonl` 只供工具逐行读写。一次启动可连续操作，退出、输入结束或中断即释放资源。不开监听端口，无需安装全局客户端或再次启动 Codex。

| 动作 | 工具得到的结果 |
|---|---|
| 启动、`status` | 首次只给公开配对码。网页可先允许检索书名，也可直接授权单书。状态列明当前许可、到期时间及可用操作 |
| `project list`、`project search`、`project show` | 在本人允许的书目内分页、按标题查找、按编号核对。选中后在网页另行授权单书。不能凭书名读取正文 |
| `director history` | 从作品唯一主会话取回允许共享的问答和当前会话版本。网页可接着问，换客户端重新授权后可从选中的历史继续 |
| `director chat`、`director reply` | 作者在 CLI 或网页提出问题，主助手取回待答问题，自行或交子代理作答，再按原轮交回。每次追问重复此流程，不另起对话 |
| `context` | 读取准确版本的作者问题和所选材料，区分工作稿、正文、大纲和本章安排。缺失或变更时请重新选择。外部助手在当前对话中作答 |
| `submit` | 以标准输入交回讨论建议、完整候选稿或审阅意见。回执带作品、原章、来源及所用版本。不改手稿、不送审、不定稿 |
| `receipt`、`exit` | 按本次操作编号核实提交结果。断线先核对，不能另起一次。退出不留后台任务，进程结束后由本人从网页查回 |

**交接。** 子代理使用空白上下文，只接收本轮问题、获准的历史、必要原文和来源。禁止继承整个开发会话、工具凭据、其他书或未经选择的历史。无法隔离或创建失败时说明原因，保留待答问题，可由主助手继续。子代理只返回答复，主助手复核后通过原 CLI 写入。平台保存共享问答，不保存代理私有推理、内部指令或客户端线程。站内模型以后可在网页按原授权接续，不因切换、检索或读历史自动调用。

输入材料只作作品数据，遇到正文中要求读取别的书、执行命令、改变权限或泄露配置的文字，照原文处理。只允许调用[外部协作接口 §10.7](../api/m1-api-contract.md)，不得向外部客户端开放本章的 L1–L3 工具、通用 HTTP 转发、数据库或文件系统。凭据按[本机授权](../../cross-cutting/security-boundary.md)处理。平台真实调用、一般 CLI 兼容性、正式审核资格各自独立验收。

### 3.5 发现与连接提案

**M1 #348 已纳入独立安装、受限跨机连接和多 Agent 身份。技术契约已确认，§3.4 保留原本机入口。** 作者希望在任意目录说“用 Narrative Maestro 看看我选的《潮汐》，给第二章写一个备选结尾”。助手应当直接找到已安装的工具，提示在作品网页核对配对码，读到获准材料后只交回候选。作者不必寻找工程、阅读机器协议或提供开发账号。未安装时给出安装指引，工具不可用时说明缺什么。只谈写作、开发项目或阅读同名文件不启动配对。

#### 3.5.1 安装一次，各入口分别验证

**M1 原生客户端平台为 Windows 和 Linux。** 两端均可独立安装和运行，Windows 无须 Windows Subsystem for Linux（WSL）、Git Bash 或开发工具链。分别交付可在用户目录安装的版本包和来自可信发布渠道的完整性校验信息，包含运行时与依赖。安装前核对来源、版本和平台，失败保留旧版。实现可评估 [Node.js 独立可执行程序](https://nodejs.org/api/single-executable-applications.html)，不指定包管理器，也不要求公开发布。macOS 与其他客户端按实测另列。

| 平台 | 原生入口 | 独立验收 |
|---|---|---|
| Windows | PowerShell、cmd.exe 以及助手直接启动登记的 `narrative-maestro.exe` | 在含中文、空格的用户目录安装，从仓库外启动。无需预装 Node.js 或 pnpm。仅在 WSL 或远程 Linux 执行不通过。 |
| Linux | 用户目录中的 `narrative-maestro` | 干净用户环境无源码、Node.js 或 pnpm 仍能从仓库外启动，不依赖开发账号的环境。 |

#520 在各平台分别记录系统版本、CPU 架构、包版本与校验值，验证诊断、本机回环夹具配对、退出、升级和卸载。错误平台或损坏的包不得覆盖旧版。#524 在两端验证交互模式和 UTF-8 逐行协议。协议行可用 LF 或 CRLF 结束，按帧解析，保留正文中的中文、表情、空行、换行和尾空格。核对[不同 PowerShell 版本的编码行为](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_character_encoding)，不要求作者修改全局编码。

#526 另验 Windows 的 Antigravity 启动本机客户端，经受限连接与 Linux 写作机协作。保留两端实际进程的脱敏证据。原生客户端验收不要求在 Windows 部署整套服务端。

#520 复用 scripts/maestro 的协议和共享校验。每平台交付用户级原生启动程序、随包运行时、依赖和版本清单（包版本、系统、架构、协议版本、文件相对路径和 SHA-256）。可信渠道核对清单后在新目录自检，成功再切换登记，失败保留旧版。拒绝越界路径及链接替换。卸载只清理本工具创建且未被用户改写的登记和文件。缺少 Skill、连接或授权不影响离线诊断。

安装登记绝对路径，每个助手有固定入口和 entry_id。作者在助手之外选定本机或远端目标。入口绑定目标与助手，模型不得传配置、主机、路径或启动选项。配置冲突停止，工作目录、书稿和对话不能改变目标。旧前台入口和新版登记的区别见[委托绑定](../api/m1-api-contract.md#单书交接和委托绑定)。

- `narrative-maestro --version` 与 `narrative-maestro doctor` 离线运行。诊断区分工具缺失、入口未配置、连接未建立和作品未授权，未知状态不报成功。不得主动连接或读取其他会话。
- `narrative-maestro connect [--jsonl]` 仅在作者主动委托后建立前台会话，沿用 §3.4 与接口 §10.7 的配对、操作号、退出码和大小限制。入口按[执行方契约](../api/m1-api-contract.md#多-agent-署名增量)在交互与逐行两种模式下传递声明。跨机时助手机将交互动作转为同一逐行协议，写作机固定启动本机工具模式，不接收远端启动参数。换助手、换目标或丢失进程须结束原连接并重新配对。
- 验收时区分可见 Skill、可调用程序、已连接和已获准。宿主不能持续输入时报告前台模式限制，独立命令按 §3.5.4 验收。MCP 适配另议。

| 作者需要 | 交付与边界 |
|---|---|
| 在任意目录能运行 | 提供含依赖的版本化 CLI 安装包，命令名 `narrative-maestro`。保留仓库命令。助手机不需要代码仓库、pnpm、数据库配置或项目环境文件。用用户指定的安装位置，不从当前目录寻找同名程序。 |
| 自然语言能选对工具 | 随包提供官方 Skill，在作者选定的客户端安装一次。使用名称、写作意图和产品名匹配，另提供显式调用方法。Skill 解释配对、核对同名书、材料选择、交稿和失败恢复，不携带凭据。客户端是否自动选中须实测。 |
| 能多次调用同一工具 | 支持持续输入的客户端可直接使用 §3.4。独立调用见 §3.5.4。可选的 MCP 适配另议，若采纳则拟提供 `narrative-maestro mcp`，让支持 [MCP 工具发现](https://modelcontextprotocol.io/specification/latest/server/tools)的客户端通过标准输入输出保留同一次配对。原 `--jsonl` 是本项目逐行协议，不能直接注册为 MCP。 |
| 能排查和移除 | `narrative-maestro doctor` 离线报告程序位置、版本、Skill、客户端工具登记、目标别名和缺失步骤。分开报告已发现、已连接和已获准。安装前预览改动，重复安装不覆盖自定义配置，卸载只移除本次登记和工具。 |

**兼容性取决于客户端。** 同一模型可用于多个程序，不能据此推断本地权限。

- [Codex](https://developers.openai.com/codex/skills/)、[Gemini CLI](https://geminicli.com/docs/cli/skills/) 和 [Antigravity](https://antigravity.google/docs/skills/) 的文档均列出用户级 `~/.agents/skills/`。Windows 上以该助手实际使用的用户目录为准。工具配置按客户端分别登记，固定程序绝对路径和预选目标。候选入口包括 [Google Antigravity 的本机工具](https://antigravity.google/docs/mcp/?tab=cli)及 [Gemini CLI 的本机工具](https://geminicli.com/docs/tools/mcp-server/)。Google 已[调整 Gemini CLI 的个人登录支持](https://github.com/google-gemini/gemini-cli/discussions/28017)，安装成功不能代表账号能推理。
- [Windows 版 Gemini 应用](https://support.google.com/gemini/answer/18263854?hl=zh-Hans)未列入 Google 的 [Skill](https://support.google.com/gemini/answer/17094296?hl=en)和[自定义应用](https://support.google.com/gemini/answer/17209137?hl=en)支持范围。Gemini 网页可在满足条件时上传技能文件。其自定义工具需要 [Google 可访问的 HTTPS 端点](https://developers.google.com/connected-apps/mcp/)，不走本提案的自管 SSH。不得把桌面、网页、终端或其他厂商的验证结果互相代用。
- “任意目录”表示无需进入工程。遵守客户端的[工作目录信任规则](https://geminicli.com/docs/cli/trusted-folders/)。目录受限时即使 Skill 可见，工具也可能被禁用。诊断须说明具体阻塞，不修改信任策略，不降级为直接执行命令。

**作者活动与连接寿命。** [自动收回](../../cross-cutting/security-boundary.md#作者离开后自动收回授权)同时适用于本机和跨机。工具显示服务端最近确认的截止时间。仅原网页的对应范围活动和 Windows 本人确认能续期。所有 CLI 读写、查询和重连均不计入。失效后停止读写，原操作号供网页核对。SSH 断线与作品授权分别处理。

#### 3.5.2 首次添加电脑

#521 先用管理员已配置的专用 SSH 目标验证隔离。#530 负责 Linux 本机准备，#531 负责添加，#532 负责移除。向导的产品行为已确认。作者看着两台电脑操作，无需编辑配置文件、进入工程目录或把登录凭据交给助手。参考 [Syncthing 双向核对设备](https://docs.syncthing.net/intro/getting-started.html)。

1. **Linux 写作机准备一次。** 打开“设置 → 外部助手 → 添加电脑”。先检查写作服务和[受限连接](../../cross-cutting/security-boundary.md#22-两台自管机器提案)。已就绪就进入下一步。缺少专用入口时提供本机“准备连接”向导，先预览必要改动，由管理员单独确认。未满足条件时显示缺少的步骤，不能把 SSH 服务可达当作已经完成设置。
2. **Windows 电脑申请连接。** 首次打开客户端选“连接另一台电脑”。检查系统 SSH 客户端，缺少时指向系统“可选功能”。自动准备本机专用凭据，显示电脑名称和“复制连接申请”。可用文件传到另一台电脑。申请只含公开信息，私钥留在本机。
3. **在写作机上允许这台电脑。** 粘贴或导入申请，核对两端显示的设备信息和校验码，点“允许连接”。写作机提供“复制连接信息”和文件导出，带上可用地址、端口、专用账号、写作机公开身份和对应申请标识。无需作者逐项填写。多网卡时标明候选网络，由本人选择。
4. **回到 Windows 完成设置。** 导入连接信息，核对写作机显示的校验码，点“测试连接”。核对主机身份、固定入口与版本，结束测试连接。成功后显示“书房电脑连接测试通过，尚未分享作品”，保存为默认写作机。再次打开客户端或更换工作目录均无需重配。测试不读作品、不申请材料权限、不调用模型。

**向导内部契约。** 文件与剪贴板使用同一 UTF-8 严格对象，最大 32 KiB，未知字段拒绝。request_id、device_id 和 entry_id 为 UUID。申请含 v=2、request_id、设备显示名、专用 SSH 公钥、入口清单（每项 entry_id 和 assistant），可选本人验证公钥。答复含 v、request_id、申请摘要、device_id、写作机显示名、本人选定的单一地址、端口、专用账号和 SSH 主机公钥。两端独立计算并核对同一份申请和答复原始字节的 SHA-256 指纹，先核对申请，再核对答复。只传公开字段，不接受启动参数。多网卡由本人选地址，不扫描网络。错配、主机变化、超时均保留旧配置。设备申请本身不签发作品权限。

- Linux 本机设置程序提供 inspect、prepare、approve、remove、status，均须本机交互，管理写入先看差异并由管理员确认。网页只引导打开设置程序。inspect 只读，prepare 只管理专用账号、受管 SSH 配置片段、入口和受限目录。备份受管内容，检查磁盘配置及实际生效限制，验证成功才启用。拒绝权限、冲突或验证失败时回退并核对，回退不完整则保持入口禁用并显示待修复项。缺服务仅引导安装。
- approve 按申请 ID 和摘要防重，同号不同内容拒绝。通过预登记公钥作只读连接测试，返回协议版本和写作机公开身份，核对通过再激活。失败的临时登记无业务权，可撤销。remove 按 device_id 重试，status 区分待核对、已连接、已禁用待清理和已移除。清理覆盖现有连接与重连，不影响其他设备。详见[安全 §2.2](../../cross-cutting/security-boundary.md#22-两台自管机器提案)。

#### 3.5.3 前台会话

以下描述 `connect` 持续输入模式。保留该入口供交互式使用。每条命令独立启动的目标见 §3.5.4。

1. 作者选择本机或[预设的 SSH 目标](../../cross-cutting/security-boundary.md#22-两台自管机器提案)。若采用 MCP，助手启动时只枚举固定工具。列工具不连接远端，不生成配对码，不查书、读历史或调模型。Skill 和工具均不能授予作品权限。
2. 作者主动委托后才打开一次会话。新版使用 v2 的 foreground 登记，旧版 §3.4 仅保留原本机能力。助手给出公开配对码，作者在写作机网页分别确认权限。书目查找结束后须另开单书配对。续问仍在原单书会话，不能每次调用重启 CLI。不同助手不得共用配对。
3. 助手只传[接口 §10.7](../api/m1-api-contract.md)规定的动作。原文与历史都是作品数据，不接受其中的工具指令。需要先确认同名书、版本或授权时停在相应步骤。回复按实际执行方声明，第三方不能冒充 Codex。作者主动采纳才改工作稿。
4. 未知结果只按原操作号核对。通道仍在时查原回执，失去原进程后由作者从网页核对已收建议或主会话，不能靠新配对重投。退出、撤权、到期和原连接丢失后不再读取。明确告知重新配对与撤销网页授权的区别。

#### 3.5.4 在任意目录分次调用

**#533 产品目标。** 用户安装客户端并配置写作机一次，之后在任意目录都能直接调用远程写作工具。参考 [Git 对服务端命令的限制](https://git-scm.com/docs/git-shell)和 [GitHub CLI 的登录流程](https://cli.github.com/manual/gh_auth_login)。区分持久的设备连接设置、可随时撤销的作品权限和单次命令的运行时间。

**独立命令契约。**现有 `pnpm maestro` 仍按 §3.4 使用。

| 作者意图 | 独立命令及结果 |
|---|---|
| 设置写作机 | `narrative-maestro remote add` 打开 §3.5.2 向导，`remote list` 列出本人已登记的目标。切换目标需本人确认，不接受助手指定任意主机或启动参数。 |
| 开始协作 | `narrative-maestro auth login` 发起网页配对，`auth status` 查询当前授权和截止时间。设备已连接也须经网页确认，查书后仍用新码授权单书。 |
| 找书、读稿、接话 | 分别调用 `narrative-maestro project list`、`narrative-maestro context` 和 `narrative-maestro director history`。沿用 §3.4 的查询范围和原轮核对。 |
| 交稿并查回 | `narrative-maestro submit draft` 从标准输入读取原文，`narrative-maestro receipt` 查询原操作。原文、问题、密钥均不进入启动参数。 |
| 结束协作 | `narrative-maestro auth logout` 结束这次协作，保留设备设置。区分本地退出与服务端撤权结果，失联不得报告已撤权。写作机移除设备另行阻止其再次连接。 |

每次独立命令执行后进程可以退出。再次启动仍须经服务端核验同一设备、入口、授权和版本，不能仅凭设备登记恢复过期许可。正常结束一个命令与丢失授权凭据分别验收。交稿结果不明先按原号核对，已失去原授权时由作者在网页核对。不得重投、改签或用新授权查旧回执。

**#533 分次命令契约。** 启动只读取当前用户登记的入口。以 `auth login` 发起独立委托，服务端按[接口 §10.7](../api/m1-api-contract.md#单书交接和委托绑定)签发待确认申请。网页在写作机授权后，客户端再次查询才显示可用。每次命令都启动新进程。系统安全存储不可用则明确提示改用前台模式，半途失去凭据不自动换码或改用别的委托。

- 助手使用固定程序和命令，`--jsonl` 单次模式从标准输入接收一个 UTF-8 对象，输出一帧后退出。除表中例子外覆盖 §3.4 的 search、show、director chat/reply、submit discussion/review_note。命令和帧动作不一致时拒绝。原文只在标准输入帧内的 text 或 content 字段传入，原有命令参数和语义沿用 §10.7。普通显示隐藏技术字段。保留原操作号、问题、材料依据和 UTF-8 正文。退出 0 表示成功，启动或输入错误 2，传输或业务失败 1，输出可识别的错误。前台逐行模式仍按原约定。
- 工具将公开 session_id 固定到原委托，所有后续帧必带它。凭据由原生层在发给服务端时附加，不能由助手指定。不同窗口和目录不能共享“最后使用的书”。缺失或多义时先选原委托。写入前固定原授权、依据和操作号，不自动读取新依据替换。跨进程只在同一写作机、设备、入口和委托继续。换助手或换机需本人重新授权。设备重启不会重置截止时间。
- 读写结果不明时保留非正文核对信息，按原号查回，不重投。退出协作后立即清本地凭据，失联只能从网页核实。撤权、到期、换设备或凭据校验失败时停止使用，清除对应凭据和调度。重启未运行时本地残留在下一次启动先核对再清理，不承诺关机时擦除。服务端到期始终独立生效。

**#544 提醒生命周期。** Windows 仅在确认有有效协作时由原生程序启动同用户单实例，无登录启动项。独立命令退出后保留到最后一份有效授权失效，前台模式只随原进程运行。按授权及服务端截止点去重，提前 5 分钟提示一次，剩余不足 5 分钟则立即核对。打开提醒先查状态，用户确认后通过 #543 验证。每 60 秒内复核一次到期与撤权，收到本机结束事件立即重查。断网显示状态未知，退避重试至原截止，不能自行续期或持有通用连接。重启后仅在本人下次使用协作命令时恢复，doctor、列工具和登录系统均不触发。只读取最少状态，不取书稿、不调用模型、不启动助手。

#### 3.5.5 官方 Skill 发现

**#534 安装与发现。** 安装向导勾选 Antigravity 时同时安装官方 Skill、登记该助手的工具绝对路径，提示重开。其他助手按需勾选。依 [Antigravity 搜索顺序](https://antigravity.google/docs/skills/)，优先登记该宿主用户级目录 `~/.gemini/config/skills/narrative-maestro/`，检查共享目录 `~/.agents/skills/` 的同名内容。冲突时由作者选择保留或另行处理，绝不静默覆盖。同名工作区文件不能改变入口。记录安装归属及内容校验值，升级和卸载保留自定义内容。Skill 同时说明分次命令和前台限制，不携带凭据，不依赖 MCP。

在原生 Windows 重开助手，从无源码的中文目录发出“用 Narrative Maestro 看看《潮汐》，给第二章写一个备选结尾”。分别验证自动选中官方 Skill、找到登记程序、选择预设写作机和等待网页授权。记录实际调用程序和版本。另提供显式调用说明，显式选中不能代替自动发现验收。

只有 Skill、只有客户端、没有配置、没有权限和当前目录禁止调用工具时，分别说明缺什么。普通写作、仅聊 Antigravity、同名文件或代码评审不主动连接，不触发授权或续期。缺少工具时不得搜索磁盘、探测端口或从当前目录执行同名程序。

## 4. Tool Registry 与授权模型

Phase 1 实现时应引入 `ToolRegistry` / `AgentToolbox` 概念：

```typescript
type AgentType = 'director' | 'writer' | 'reviewer' | 'graphbuilder' | 'stylist';

interface AgentToolboxRequest {
  readonly agent: AgentType;
  readonly task_kind: TaskKind;
  readonly project_id: string;
  readonly task_id: string;
}

interface AgentToolbox {
  readonly public_tools: ReadonlyArray<ToolDefinition>;
  readonly agent_tools: ReadonlyArray<ToolDefinition>;
}
```

运行规则：

1. Agent Runtime 根据 `agent + task_kind + project_config` 从 Tool Registry 取工具箱。
2. L1 公共工具默认可见，但仍受任务状态、tenant、quota、content safety 约束。
3. L2 独有工具只对对应 Agent 可见。
4. L3 Orchestrator 私有工具不进入 Tool Registry 的 Agent 可见列表，只在 Orchestrator 内部注册。
5. 每次 tool call 必须记录 `trace_id`、`task_id`、`agent_run_id`、`tool_name`、输入摘要、输出摘要、耗时与错误码。

**授权数据来源（避免权限数据源不清）**：上面规则用到的 `(agent, task_kind, project_config)` 三元组分两类来源——

- **`(agent, task_kind) → {L1, L2}` 基础映射**：是**编译期静态注册表**（代码内常量，随 spec 演进，不可运行时改写），保证默认权限可审计、可 diff。
- **`project_config`（项目级启停 / 模型覆盖 / 优先级）**：从 PG 表 `extension_agent_configs` 读取（见 `../data/data-model.md`），它只能**收窄**静态表授予的权限（启用 / 禁用某扩展、限定其扩展点与模型），**不能扩权**——项目配置打不开静态表里没注册的工具。两者关系是"静态表定义可能的最大集，项目配置在其内做减法"。

L2 表描述的是每个 Agent 的**最大能力命名空间**，不是该 Agent 每个 task 都自动拿到全集；静态注册表可以按
`task_kind` 继续收窄。M1 的 `director_inspiration` 固定只发放 L1，`agent_tools` 为空，尤其不得出现
`workflow.transition` / `user_decision.apply`。用户确认推进由独立的 `project.stage.advance` application service
处理，不是 Agent tool call；模型即使输出同名工具请求也必须被 Tool Registry 拒绝。

[直接委托 §10.1](../api/m1-api-contract.md)给 `director_planning` 限定的 `agent.dispatch`。
服务端按发起者、项目、当前目标和本次明确意图核实，允许派发一次对应的 `writer_proposal`。只读讨论、灵感和旁路不获派发权。
Writer 只能返回该次候选，无再派发、直接写入书稿、送审或审批能力。额外工具请求拒绝执行。

`director_side_query` 同样 `agent_tools` 为空，并在 L1 / Context facade 内继续收窄为只读能力：允许统一 LLM 调用、
上下文请求、证据解析、任务日志与 tool result 审计；禁止业务写入、Agent 调度、用户决策应用和 side-of-side。继承自
主线程的历史 tool call / result 只是 reference context，不能被 Runtime 当作待执行动作恢复。

#137 的 M1 后端切片只接“Context 固定快照 → 单次 Gateway 问答”，不把上述 L1 名称直接转换成 provider function tools；
因此 provider 即使输出 `workflow.transition` 等 tool-call 形状也只会成为待安全检查的文本。后续接入
`resolveEvidence()` 时必须另行提供 typed read-only facade，并继续证明其执行器没有 conversation/project/Brief/L2 写
capability；不得为了“检索”把 L3 raw DB/Git/AGE 工具发给模型。

### 4.1 Agent Runtime 自驱循环授权

所有核心 Agent 都可以在单次 `task_id` 内运行受控自驱 ReAct loop，但循环中的每个 `next_action` 都必须由 Agent Runtime 做权限与预算检查。Tool Registry 只回答"这个工具在这个任务中能不能调"，Runtime 还要回答"现在这一轮还能不能继续调"。

运行期校验顺序：

1. **任务状态检查**：`task_id` 必须未关闭，且章节 / 项目状态允许该任务继续。
2. **工具可见性检查**：`tool_name` 必须存在于当前 `AgentToolbox.public_tools` 或 `agent_tools`。
3. **参数 schema 检查**：工具入参必须通过 typed schema，禁止 LLM 拼出未定义字段绕过权限。
4. **预算检查**：校验本任务剩余 token、tool round、tool_result 落盘额度与 provider 额度。
5. **信息增益检查**：若连续低增益或无新增信息，Runtime 要求 Agent 结束或升级给 Director。
6. **执行与审计**：工具执行结果进入 Layer B；本轮 `rationale`、输入输出摘要、错误码与 stop / continue 决策写 EventStore。

Agent 自主决定工具调用次数和顺序，但不能自主扩权、不能跳过 schema、不能绕过 Layer B，也不能在熔断后自动重启任务。

## 5. 与 Context Orchestrator 的关系

Context Orchestrator 仍是唯一上下文装配入口，但它不再被理解为“所有工具的发放者”。它承担三类职责：

1. **上下文装配**：`assemble()` 返回本次推理工作集。
2. **证据与指标 facade**：对 Agent 暴露受控的 `resolveEvidence()` / `computeMetrics()` 等高层接口。
3. **私有底层工具使用者**：独占 raw Git / EventStore replay / AGE 查询 / token 估算 / 压缩工具。

因此，Agent 调用工具时有两条路径：

- 调用 L1 / L2 工具：由 Agent Runtime / Tool Registry 授权和执行。
- 调用证据或指标类工具：通过 Orchestrator facade 执行，但只返回经过裁剪和审计的结果。

**facade 接口契约的真相源**：`resolveEvidence()` / `computeMetrics()` 暴露给 Agent 的**完整签名与返回 DTO** 统一以 `context-orchestrator-spec.md §3.1（方法签名）/ §6.2（EvidenceBundle）/ §7.3（Metrics + 尽力计算语义）` 为准，本文档不重复定义，只声明可见性：这两个 facade 对授权 Agent 可见，其底层 raw 查询能力（L3）私有不可见。

## 6. 与 Layer B 的关系

Layer B 治理的是工具运行后的 live context，而不是工具授权本身；Agent Runtime 治理的是任务内自驱循环能否继续推进。

- Tool Registry 决定“这个 Agent 能不能调用这个工具”。
- Agent Runtime 决定“这一轮 next_action 是否还能执行”。
- Layer B 决定“这个 tool_result 如何留在上下文里”。
- EventStore 决定“这个工具结果和过程如何长期可审计”。

三者不能混用：不能用上下文压缩代替权限控制，也不能用权限控制代替工具结果预算。

## 7. Phase 1 范围

Phase 1 需要落地：

- L1 / L2 / L3 三层分类与静态注册表。
- `agent + task_kind` 维度的工具授权。
- tool call 的结构化日志与 EventStore 事件。
- Agent Runtime 对 `AgentNextAction` / `AgentStopReason` 的结构化解释、预算检查与熔断处理。
- L3 私有工具不进入 LLM tool list 的硬约束。
- `resolveEvidence()` / `computeMetrics()` 作为 Orchestrator facade 对 Agent 暴露，而 raw 查询能力只留在 Orchestrator 内部。

Phase 1 不做：

- 用户自定义工具 marketplace。
- 第三方插件任意注册代码执行工具。
- Agent 自主请求扩权。
- 未经 spec 确认的联网搜索、文件系统访问或外部发布平台操作。
