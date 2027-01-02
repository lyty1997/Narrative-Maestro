<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：介绍 Narrative Maestro 的产品定位、当前能力和本地开发入口。
-->

# Narrative Maestro

Narrative Maestro 是一个面向长篇作品的 AI 辅助创作项目。它希望帮助作者从灵感出发，逐步组织故事大纲和章节细纲，再借助不同角色的创作与审核能力推进作品。作者始终保留对故事方向和阶段推进的决定权。

项目仍在开发中。当前版本适合体验创作工作台和验证基础流程，尚不能作为完整的 AI 写作产品使用。

## 当前可以体验什么

| 页面 | 可以做什么 |
| --- | --- |
| 作品 | 用试用账号登录，新建一本书，或打开已有作品继续写。 |
| 灵感构思 | 和 Director 聊故事，完成一组问答后，可以进入大纲规划。 |
| 大纲规划 | 写下故事的各个段落，安排层次和顺序。 |
| 章节安排 | 写本章细纲，选择分卷，补充叙述要求和结尾。 |
| 章节创作 | 从空白开始，保存和找回工作稿。也可以生成示例正文，看审核结果，改稿后保存版本。 |
| 外部助手 | 选择愿意分享的材料和对话，接收候选稿、讨论建议或审阅意见。 |

写第一章时可以直接动笔，也可以点「和 Director 商量」，留空问题，点「起草一版」。站内助手默认使用模拟模型，回复和正文是固定示例。自部署可选用[写作机上的本地模型](#使用写作机上的本地模型)。想让你正在用的外部助手根据故事写稿，可以[开启本机协作](#让本机助手配对)。两种建议都要由你对比并确认后才会写入工作稿。

项目的设计目标和后续范围见 [Phase 1 范围](docs/phase1-scope.md) 与 [系统架构](docs/architecture.md)。设计文档中的规划不等同于当前已交付功能。

## 本地试用

按[本地试用手册](docs/user-guide.md)登录并建书。直接点“章节创作”，创建第一章，点“开始写作”就能动笔。

准备环境：Node.js 22（建议使用 22.22.2 或以上的 22.x，以满足开发测试依赖的版本要求）、pnpm 10.30.2、Docker 和 Docker Compose。以下命令用于 **Linux 或 macOS 上的本地开发环境**。

开发启动器和迁移脚本需要 Bash 4 或更新版本。macOS 自带 Bash 3.2。使用 Homebrew 时，执行 `brew install bash`，再执行 `export PATH="$(brew --prefix bash)/bin:$PATH"`。在运行 pnpm 的终端用 `bash --version` 核对版本。

> **升级已有库前，先停写并备份。** 核对目标，停止旧版 API 和所有写入该库的后台任务，等待进程退出。保持 PostgreSQL 运行，完成备份，全部迁移和检查通过后再启动新版应用。下列命令会初始化 Gitea、升级数据库并调整角色密码。开发 Compose 使用固定容器名和数据卷，复制仓库也会访问这些数据。[本地试用手册](docs/user-guide.md#1-启动前准备)

1. 获取代码并安装依赖：

   ```bash
   git clone https://github.com/lyty1997/Narrative-Maestro.git && cd Narrative-Maestro &&
   pnpm install --frozen-lockfile
   ```

   如果已经有本地仓库，从仓库根目录执行安装命令即可。

2. 仅在 `.env` 不存在时从示例创建，已有文件不要覆盖：

   ```bash
   . ./scripts/lib/env-file.sh && ensure_private_env_file .env .env.example
   ```

   首次配置时，用编辑器在 `.env` 中设置本地开发登录，邮箱和密码自行替换；修改已有行或取消对应行的注释，避免重复：

   ```dotenv
   NODE_ENV=development
   AUTH_DEV_CREDENTIALS_ENABLED=true
   DEV_AUTH_EMAIL=trial@example.test
   DEV_AUTH_PASSWORD=choose_a_local_password
   ```

   `.env` 包含密码和令牌，不要提交或分享。开发登录仅供可信的本机环境使用。

3. 首次初始化或已进入停写维护窗口的升级，依次运行以下命令。

   ```bash
   pnpm dev:services &&
   pnpm dev:wait &&
   pnpm db:migrate &&
   pnpm db:roles &&
   pnpm db:check
   ```

   首次启动会初始化 Gitea，并在需要时将生成的令牌写入 `.env`。迁移失败时请保留错误并停止，不要清空数据卷或随意回退。

4. 在同一仓库根目录加载可信的本机配置并启动网页与 API：

   ```bash
   (
     . ./scripts/lib/env-file.sh || exit 1
     set -a
     source_private_env_file ./.env || exit 1
     set +a
     pnpm dev
   )
   ```

   网页和开发 API 默认都只监听 `127.0.0.1`。打开 <http://127.0.0.1:3000>，使用 `.env` 里的开发邮箱和密码登录。默认 API 端口为 `3002`；如更改 API 端口，还需相应配置 `WEB_API_PROXY_TARGET`。按 `Ctrl+C` 停止网页和 API；Docker 数据服务和数据卷会保留。

### 使用写作机上的本地模型

写作机管理员可在开发实例的 `.env` 中同时设置以下四项，然后重启 API。以下示例适用于已在写作机运行、提供流式 Chat Completions、用量和 JSON Schema 输出的 llama.cpp 服务。请填入服务实际登记的模型名、端口和**单个请求**可用的上下文容量。

```dotenv
LLM_PROVIDER=local
LOCAL_LLM_BASE_URL=http://127.0.0.1:18081/v1
LLM_DEFAULT_MODEL=qwen4-35b-a3b
LOCAL_LLM_CONTEXT_TOKENS=131072
```

只接受写作机本机的 `127.0.0.1`、显式端口和 `/v1`。模型会收到任务所需的作品材料，请先核对本机服务及其日志设置。工作台的对话、起草和审核共用这个模型，调用失败会报错。无需填写云端密钥或调整 Windows 客户端。要恢复模拟模式，移除上面四项并重启 API。

本机模型可用于灵感对话、章节页「生成章节」、审核和编辑器「和 Director 商量 → 起草一版」。先将数据库迁移至 0056 或更高版本。候选稿会记录[实际用量和零外部费用](docs/backend/services/llm-gateway-spec.md#102-本地候选稿的计价记录已确认)，在你采用前保留原工作稿。

更改窗口配置前应先在推理服务上验证实际容量。这里填写的数字只供工作台规划输入和输出预算。较大的窗口仍按任务选取材料，详见[网关的取材和用量规则](docs/backend/services/llm-gateway-spec.md#101-自部署本地推理已确认)。

### 在用户目录安装原生客户端

要从 Windows Antigravity 连接 Linux 写作机并核对两端结果，见[实机联验步骤和记录表](docs/cross-cutting/cli-acceptance.md)。

> M1a 共用一个 MCP 服务和一份设备连接。[按书共享与租户隔离](docs/backend/services/agent-tools-spec.md#按书共享委托与租户隔离)适用于新版共享授权。旧版授权不会自动共享。当前仅用于自建环境，不要把私网配对端口或本机 CLI 接口发布到公网。
>
> [#348 的 MCP 方案与 M1 任务拆分](docs/implementation-plan.md#348-m1-增补验收)已确认。M1a 联调版提供 11 个基础工具。双宿主实机验收仍在进行。角色和图谱工具分别在 M1b、M1c 交付。

**Windows 图形安装**首次自动检测当前用户已初始化的 Antigravity 和 Codex，在安装预览中确认后统一登记。升级只更新原有受管入口。助手后装或尚未初始化时，先打开助手并完成初始化，再在原安装目录的安装向导中点击「重新检测」。Skill 可跳过或后装。

**命令行安装**可在安装器选 6，指定一个安装目录，输入 1 选 Antigravity、2 选 Codex、12 同时登记两者、0 移除本程序的 MCP 登记。先启动过对应宿主，核实用户配置目录存在。升级时仍选原目录。预览并确认后重开宿主。两者调用同一绝对路径，唯一参数为 `mcp`，不需要 Skill。其他宿主也可按此方式登记 stdio。不要填写密钥、书稿或设备配对码。旧版 `--jsonl` 命令只作兼容使用。

需要使用 Skill 时，支持多选的安装器选 5。在同一目录可以后装，连输要保留的序号，例如 `12` 选择 Antigravity 专属目录和 Codex 与通用助手共享的目录。`3` 代表 Claude Code。`0` 仅移除仍与安装记录相符的官方副本。已修改的同名文件原样保留。

首次在 Windows 管理窗口选择配对，输入写作机网页给出的设备配对码。使用命令行时由本人执行 `narrative-maestro auth`。若试用过旧四入口客户端，且旧登记尚无账号和空间归属，请本人用 `narrative-maestro remote add` 重新配对。`auth` 会复核当前设备连接。请勿用 `remote add` 测试已有连接，即使选择相同地址，重新配对也会创建另一条设备登记并切换当前目标。原登记的单书授权不会转移。设备在线不代表作品已分享。明确委托助手申请单书权限，在「外部助手」→「新增授权」的「作品分享码」栏粘贴助手提供的码，核对作品、材料和动作。首次按申请编号查状态，获批后各宿主均按同一作品编号查询。请留意同一系统账号的其他程序也能使用本次分享。未收到写入结果时通过 `maestro_status` 核对待查操作，再用 `maestro_receipt` 查原号。不要重新交稿。

**遇到 `cli.grant_invalid` 时**，先在这本书的「外部助手」核对设备、授权状态和截止时间。已有申请时先按原申请编号核实。新版按本人批准的截止时间收回，关闭网页或重启不提前结束，调用不会自动延长。若设备仍有效而分享已结束，需要继续时只申请这本书的分享。不要重新连接电脑或重交候选。

可在 Windows x64 和 Linux x64 安装含运行时的版本包。使用受信渠道提供的**本机平台版本包和独立核对的 SHA-256**。请勿从对话、书稿或当前工作目录挑选同名程序。仓库不自动发布安装包。

1. 先核对平台、版本和整个归档的校验值。PowerShell 可运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '包的完整路径'`，Linux 可运行 `sha256sum '包的完整路径'`。对照可信来源预先提供的值，不一致就停止。将验证过的 `.tar.gz` 解压到新的本机目录。
2. Windows 双击 `maestro-setup.exe`，选择当前用户的专用安装目录。核对预览，按需选择[官方 Skill](#让-antigravity-找到写作程序)。可以直接配对，也可以稍后双击安装好的客户端继续。安装无需管理员权限、项目代码、Node.js 或 pnpm。
3. 使用命令行安装时，按绝对路径启动安装器。Linux 使用 `maestro-setup`。按向导选择安装、登记 MCP 或添加 Skill。需要离线排查时，从已登记程序的绝对路径分别运行 `--version`、`doctor`。连接电脑后仍需本人批准作品分享。
4. 升级时使用原安装目录。先自检新版，再切换登记。核对安装预览和新路径。卸载移除本程序受管且未改写的文件，保留个人内容。退出或卸载后，请在网页单独收回分享。

Windows 版本目录里的 `maestro-use.lock` 是随包校验的空文件，用于检测该版程序是否仍在运行。请保留它。升级或卸载时若旧版仍在处理协作，或旧版有提醒功能但无法核实占用情况，安装器会提示并保留原目录。请等旧命令和提醒都退出，核对当前登记路径和个人文件后再清理留下的旧版。

PowerShell 以 `& 'C:\Users\作者\写作 工具\v1.0.0\narrative-maestro.exe' doctor` 运行。cmd.exe 使用 `"C:\Users\作者\写作 工具\v1.0.0\narrative-maestro.exe" doctor`。Linux 使用 `'/home/作者/写作 工具/v1.0.0/narrative-maestro' doctor`。请替换为实际登记路径。

仅在明确选用兼容前台时，原生客户端的 `connect` 可在同一前台连续核对本书、读稿、接话、交稿和查回。在[打开本机协作](#让本机助手配对)的写作机上，把入口指向本机 API 端口。启动后 10 分钟内，在网页核对作品分享码、设备、助手和分享范围。若过期或不匹配，取消并重新申请分享。安装不会启用 SSH 或更改宿主信任设置。跨机时先[核对两台电脑](#核对两台电脑)，再申请作品授权。实际助手的调用与安装分别验收。

- 以下署名规则只适用于绑定助手的兼容前台。候选、讨论建议和审阅意见始终由该入口署名。更换助手或写作机后必须重新配对。只有 Codex 主助手核实了本轮隔离和交接后，才能把这一次 Director 回答标为子代理。原生 Codex 终端逐轮询问。通过管道调用的普通文本模式按主助手交回。
- 工具使用 `connect --jsonl`，通过标准输入逐行发送 UTF-8 对象。`director.reply` 必须按本轮填写 `executor`，仅 Codex 主助手可使用 `codex_subagent`。`submit` 省略执行方时由程序补上主助手。其他改签、指定主机、声明设备或传入凭据均被拒绝。只把获准的本轮问题与必要材料交给子代理，主助手保管原进程和操作号。
- 先输入 `status` 核对授权，写入结果未知时只用 `receipt` 加原操作号查回。原进程已退出或断线时由本人在网页核对，不要用新配对重交。命令或配置错误退出 2，连接或协议失败退出 1。退出进程不会替你收回网页授权。

#### 让 Antigravity 找到写作程序

1. 在 Windows 安装向导的「安装使用说明（Skill，可选）」中选择 **Antigravity**。已有安装可填原目录补装。用命令行安装器时选 5。所有助手共用一个已安装程序，Skill 不影响 MCP 登记。按 [Antigravity 的用户目录规则](https://antigravity.google/docs/skills/)，专属文件为 `~/.gemini/config/skills/narrative-maestro/SKILL.md`。这里的 `~` 指助手所在系统的当前用户目录。Codex 与支持共享目录的通用助手使用 `~/.agents/skills/`，Claude Code 使用 `~/.claude/skills/`。
2. 在预览中核对同名文件的处理。安装向导保留用户内容，升级只更新能按原登记和校验值核实的文件。命令行安装器遇到同名文件时，按提示输入 `KEEP` 跳过该项，或输入 `BOTH` 保留共享内容并使用专属目录。请留意自定义说明中的旧路径。
3. 在管理窗口核对设备连接。没有写作机时先[添加电脑](#核对两台电脑)。如需离线排查，可在允许调用工具的中文空目录运行已登记程序的 `doctor`，检查本机文件、入口与预设目标。只有 Skill 却缺少程序时请重新安装。目录限制工具时请停在该提示，不从当前目录另找同名程序。
4. 完全退出并重开 Antigravity。在正常对话中说“用 Narrative Maestro 看看《潮汐》，给第二章写一个备选结尾”。点开选中技能的标记，核对实际加载的文件、程序路径和版本。只有本人在写作机网页确认后，所选材料才可使用。同名时请先按作品编号选择。已有有效分享就直接使用，不需要新码。
5. 在另一段对话里输入 `/narrative-maestro` 单独验证显式调用。手动选中、文件存在和自动发现需分别核对。普通聊天不应发起配对。助手能读取用户级文件并不表示它有调用权限。若 MCP 不可用，先核对登记。只有本人明确选用兼容模式时才使用以下命令。

#### 每次只做一件事

从已安装的程序启动分次命令。每次命令结束后都可关闭窗口。Windows 版本包中的 `maestro-vault.exe` 由主程序自动校验并调用。请保留它与主程序在同一目录。Windows 使用[本机凭据管理器](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw)，Linux 使用当前桌面的 [Secret Service](https://gnome.pages.gitlab.gnome.org/libsecret/) 和系统 Python 的 GI 绑定，需要已经解锁的默认密钥环。系统存储不可用时，请明确选择 `connect` 在同一前台完成。程序不会把凭据改存到文本文件。

1. 在本人终端运行 `remote list` 离线查看已核对的目标。添加或重新选择写作机用 `remote add`，核对两端身份后重新测试。更换入口或写作机后，原委托不能继续使用。
2. 已有单书委托就用原编号。确需新分享时用 `auth login` 取得作品分享码和本次委托编号，在网页核对分享。运行 `auth status`，输入委托编号，核对授权范围和截止时间。
3. 用 `context` 或 `director history` 配合单书委托编号读稿、查看问答。每次都要指定原委托。查询和交稿不会延长授权。
4. 写入后如未收到结果，用 `receipt` 按原委托和原操作号查询。不要改号、换授权或重投，原委托失效请到网页核对。用 `auth logout` 输入委托编号，结束这次协作。失联只确认本机退出，请在写作机网页核对或收回分享。其他授权和设备设置保留。

**工具调用。** 固定程序绝对路径，命令末尾加 `--jsonl`。将一个 UTF-8 单行 JSON 对象写入标准输入并关闭输入，读取一行结果。成功退出 0，命令或输入不符退出 2，连接或业务失败退出 1。以下示例中的占位文字需替换为本次实际值。不要把正文、问题、作品分享码、凭据写到参数、环境变量、脚本或日志中。

| 启动参数 | 标准输入 |
|---|---|
| `remote list --jsonl` | `{"op":"remote.list"}` |
| `auth login --jsonl` | `{"op":"pair.begin"}` |
| `auth status --jsonl` | `{"op":"status","session_id":"本次委托编号"}` |
| `project search --jsonl` | `{"op":"project.search","session_id":"单书委托编号","q":"书名片段"}` |
| `project show --jsonl` | `{"op":"project.show","session_id":"单书委托编号","project_id":"原委托作品编号"}` |
| `context --jsonl` | `{"op":"context","session_id":"单书委托编号"}` |
| `submit draft --jsonl` | `{"op":"submit","session_id":"单书委托编号","basis_id":"原材料依据","operation_id":"本次新建的 UUIDv7","kind":"draft","text":"原文"}` |
| `receipt --jsonl` | `{"op":"receipt","session_id":"单书委托编号","operation_id":"原操作号"}` |
| `auth logout --jsonl` | `{"op":"auth.logout","session_id":"本次委托编号","operation_id":"本次新建的 UUIDv7"}` |

`project list`、`director history`、`director chat`、`director reply`、`submit discussion` 与 `submit review_note` 用同样的委托编号，动作和其余字段见[命令契约](docs/backend/api/m1-api-contract.md#单书交接和委托绑定)。每次写入前分别固定操作号、当前材料依据和原问题。不得把上次使用的书当作默认目标。

#### Windows 上核对到期提醒

新版共享授权无需按小时确认，也无需等弹窗。打开管理窗口核对本次剩余时间，以写作机确认的截止时间为准。需要继续时在该书「外部助手」中提前点「延长」，要提前停止则点「结束本次创作」。旧版授权以原来的期限为准，不会自动转成新授权。

#### 构建和复验

在源码目录用锁定依赖和 [Node.js 26.15.1 的官方 x64 发行包](https://nodejs.org/dist/v26.15.1/)构建，保留其 LICENSE。将下方 `node` 替换为该发行包内的实际路径。使用[单可执行程序](https://nodejs.org/api/single-executable-applications.html)封装依赖，安装程序内置清单摘要。构建运行时与仓库日常开发环境分开。Windows 构建机还使用 64 位 .NET Framework 的 [C# 编译器](https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/compiler-options/)生成本机存储和提醒组件。运行时只需系统自带的 .NET Framework 4.8 或更新版本。

```text
pnpm install --frozen-lockfile
node scripts/native/build.ts <全新输出目录的绝对路径> 1.0.0
node scripts/native-check/run.ts
```

Linux x64 也可以交叉构建 Windows x64 包。使用上面的 Linux 版 Node，在 PATH 中准备 Mono 的 `mcs` 及对应的 System、Core、Drawing 和 Windows Forms 引用，系统需有 `/usr/bin/unzip` 和 `/usr/bin/tar`。构建时从 nodejs.org 下载并按锁定的 SHA-256 校验同版本 Windows x64 ZIP。安装器和客户端使用该包的 Windows 运行时，归档不含 Linux 写作机管理组件。只有 Linux 构建机接受这个参数。

```text
node scripts/native/build.ts <全新输出目录的绝对路径> 1.3.1 --target=win32-x64
```

构建目录中包含版本归档和 `SHA256SUMS`。通过受信渠道单独核对校验值。复验命令另建两个版本的临时包，在无仓库和工具链的用户目录测试原生程序，结束后回收。交叉包须另在 Windows 上按[安装步骤](#在用户目录安装原生客户端)复验。Linux 在具备 D-Bus、GNOME 密钥环、gdbus 和 libsecret GI 的测试机上设置 `NM_TEST_NATIVE_KEYRING=1` 可复验隔离密钥环和异常退出。Windows 凭据测试只在一次性 GitHub 托管运行器执行。

### 在 Linux 写作机上准备连接

在写作机的项目列表打开「设置」，查看「连接新电脑」。本人在写作机本机终端启动登记服务后，才能通过网页打开配对窗口。连接电脑后还需要在具体作品的「外部助手」中单独分享。

1. 使用来自可信来源的 Linux x64 写作机包。核对独立取得的校验值，在只供本人使用的 `writer` 目录中运行 `sha256sum -c SHA256SUMS`。请勿以管理员身份运行来源不明的程序。
2. 运行 `./maestro-writer inspect` 做只读检查。缺少 OpenSSH 服务端或未运行时，请管理员参照[系统文档](https://documentation.ubuntu.com/server/how-to/security/openssh-server/)单独处理。程序不安装、启动或启用 SSH 服务。
3. 缺少专用入口时，让管理员在同一目录运行 `sudo ./maestro-writer prepare`。输入实际运行 Narrative Maestro 写作服务的普通 Linux 用户名。核对专用账号、固定登录程序、空登记、运行目录和 SSH 片段。只有明确输入 `PREPARE` 才会写入并重载现有服务。其他输入取消。
4. 按提示使用选定的普通账号启用本机协作并重启写作服务。管理员运行 `sudo ./maestro-writer status` 核对结果。只运行 SSH 或尚未加载设置时不会显示已就绪。不要为此把 API 暴露到局域网或公网。
5. 重复准备会检查原有登记。配置有冲突时保留原内容。首次准备失败会撤回本次创建的对象，并核对原设置。如果显示回退未核实，请停止添加电脑，让管理员按预览核对专用账号、文件和系统服务。

自动准备针对标准的 Ubuntu 24.04 x64 配置。需系统 Python 3、systemd 管理的 `ssh.service`、默认配置片段目录、系统 Ed25519 主机身份和本次启动可核对的监听记录。仅管理 `nm-writer`、本工具的受管文件和目录，不接管同名账号、个人 SSH 或其他管理员配置。自定义的启动选项、登录规则或无法核对加载顺序的配置请交由管理员处理。

维护者在装有系统 QEMU、OpenSSH 客户端与构建依赖的 Linux x64 测试机上，可用 `node --experimental-strip-types scripts/native-check/toolchain.ts --writer` 复验。该测试会下载固定的公开工具与只读基础盘。账号操作、服务启动和异常对照均在一次性 Ubuntu 来宾里执行，宿主只运行测试进程和回环客户端。不要直接在宿主运行来宾脚本。

### 核对两台电脑

管理员完成一次性准备后，在 Linux 本机核对过的 `writer` 目录运行 `sudo ./maestro-writer pairing` 并保持终端开启。它只在本机登记设备。按 Ctrl+C 可关闭登记服务。已有用户继续使用普通账号运行写作服务。

配对窗口只在所选私网地址监听 TCP 43627。若网络策略限制入站，管理员可按[Ubuntu 防火墙说明](https://documentation.ubuntu.com/server/how-to/security/firewalls/)只允许助手机地址到写作机该端口。请保留其他限制，不开放业务端口。端口占用时请先核对冲突，再重新打开配对。

1. 本人登录写作机网页，在项目列表打开「设置」，选择另一台电脑能到达的私网地址，点「连接新电脑」。设备配对码在五分钟内有效。
2. 在 Windows 新终端运行 `narrative-maestro auth`。交互安装会预览当前用户 PATH 的变化。若保留了其他同名命令，请用安装时显示的程序绝对路径。未自动发现时可展开网页上的地址，手填地址和端口。
3. 仅在本人终端输入网页上的设备配对码。切勿交给助手或写进命令。成功后客户端和网页均会确认连接。已有目标时再次运行 `auth` 只核对原连接。更换写作机使用 `narrative-maestro remote add`。
4. 连接中断后先用原命令核对结果。确认设备失效再发起新配对。不要关闭主机身份检查。设备连接不会分享作品。当前联调包对共享设备只开放设备核验，分次协作还需验证实际宿主隔离。

### 在写作机上移除电脑

管理员在 Linux 写作机的本机终端进入核对过的 `writer` 目录。请勿只删除 SSH 公钥，已经打开的连接仍可能继续读写。

1. 运行 `sudo ./maestro-writer status`，核对电脑名和完整设备编号。「待核对」和「已连接」的电脑都能移除。若只是停止分享某一本书，请在作品网页收回分享。
2. 运行 `sudo ./maestro-writer remove`，或在设置程序选 5。输入完整设备编号，核对影响后输入 `REMOVE`。其他输入取消。写作机会先禁用这台电脑，关闭对应的连接，结束委托与授权，再清理专用公钥和登记。已收稿件和其他设备的授权保留。已交给对方的材料无法远程收回。
3. 再运行 `status` 核对「已移除」。若显示「已禁用待清理」，保持禁用，排除故障后按原编号重试。若显示结果未核实、公钥缺失或写作服务不可用，请先核对服务和登记，仍需运行移除程序。重新添加时生成新申请和公钥，使用新的设备编号，重新配对授权。

### 连接管理员已准备的写作机

仅用于两台自管电脑之间的[受限连接](docs/cross-cutting/security-boundary.md#22-两台自管机器提案)。写作机需要受管的 Linux 专用账号、固定登录程序、系统 Python 3、能够提供实际认证公钥的 OpenSSH 和已开启的本机协作。客户端使用系统 OpenSSH。Linux 构建另在 `writer/` 生成本机设置程序、登录程序、配置片段、许可和校验文件，构建过程不会安装、启用或更改系统服务。

1. 在另一台电脑上用已登记的绝对路径运行 `doctor`，核对助手与写作机名称。首次使用先由本人核对主机和专用设备。缺少登记、主机身份变化或无法确认来源时停止，联系管理员重新核对。不要把个人账号、密钥或开发配置发给助手。
2. 运行 `connect`，在写作机网页预览这台设备和本次选用的助手，选择要分享的内容。成功登录还需网页授权。查询与交稿不会延长授权。退出时前台凭据随原连接失效，网页授权另行收回。
3. 若交稿后失联，请在原作品网页用操作号查回。保留结果未知的操作号，不重新交稿。再次使用前台需重新配对。

在一次性 Windows x64 测试机可用 `node --experimental-strip-types scripts/native-check/toolchain.ts --remote` 复验。需系统 OpenSSH、锁定的构建依赖和下载公开发行包的网络。按 [QEMU 官方说明](https://www.qemu.org/download/#windows)用 MSYS2 安装 `mingw-w64-ucrt-x86_64-qemu` 和 `mingw-w64-ucrt-x86_64-ncurses`，将测试环境变量 `NM_TEST_MSYS2` 设为 MSYS2 的绝对安装目录。验收记录模拟器版本、程序和固件摘要，在临时目录核对固定的来宾镜像与工具摘要。Ubuntu 来宾仅向宿主回环提供专用 SSH。测试用独立身份与虚构样书，包含断开来宾网卡。普通安装不运行这套演练，Windows 客户端无须 MSYS2 或 QEMU。

### 让本机助手配对

本机协作默认关闭，仅在隔离的开发环境可用。完成迁移后，选择一种启动方式。

- 仅本次启用时，在**终端**执行第 4 步，把其中的 `pnpm dev` 换成 `LOCAL_CLI_ENABLED=true pnpm dev`。
- 每次启动都启用时，在 **`.env` 文件**中单独写一行 `LOCAL_CLI_ENABLED=true`，再按第 4 步正常启动。关闭时改为 `false` 并重启。文件里只写配置，`pnpm dev` 留在终端执行。

这会启用网页配对和本机协作接口。命令行工具仍需单独启动。

已安装的原生工具直接运行 `connect`。只有在使用下面的旧版仓库命令时，才在网页粘贴作品分享码后勾选「使用旧版本机前台」。旧版无法核对设备与助手。切勿用它重试失效的新版申请。

运行旧版命令时，另开一个未加载项目 `.env` 的终端，在仓库根目录执行。端口应当指向本机 API。

```bash
env -i HOME="$HOME" PATH="$PATH" pnpm --silent maestro --api http://127.0.0.1:3002
```

从同一台电脑上的其他目录启动时，可以直接指定已安装依赖的仓库。把下面的路径换成自己的绝对路径。

```bash
env -i HOME="$HOME" PATH="$PATH" pnpm --dir "/path/to/Narrative-Maestro" --silent maestro --api http://127.0.0.1:3002
```

使用旧版命令时，保留这个终端直到协作结束。每次启动都会生成新的作品分享码，必须在同一进程中继续输入。旧版中文终端将 Director 回答记为 Codex。需要按实际助手署名、跨机协作或[分次调用](#每次只做一件事)时，请使用[原生客户端](#在用户目录安装原生客户端)。

**在 Windows 上用 Gemini 时，先确认是哪款应用。** Google 的 [Windows 桌面应用](https://support.google.com/gemini/answer/18263854?hl=zh-Hans)、[Antigravity](https://antigravity.google/docs/skills/) 和 [Gemini CLI](https://geminicli.com/docs/cli/skills/) 有不同的扩展入口。Google 目前在 [Skill 适用范围](https://support.google.com/gemini/answer/17094296?hl=en)与[自定义应用适用范围](https://support.google.com/gemini/answer/17209137?hl=en)中均未列出 Windows 版 Gemini 桌面应用。不要把仓库、配置文件、密钥或登录信息交给助手来查找入口。写作机上的开发服务只允许本机访问，不能把上述地址改成局域网地址。

MCP 可通过 `maestro_project_list` 和 `maestro_project_search` 查本机已核实的有效分享。重名时按作品编号核对。列表为空时先查原申请状态。历史书目许可只供查看、撤回。兼容命令 `project list`、`project search`、`project show` 仅在原单书委托内核对作品。

1. 打开要协作的书，点「外部助手」。只粘贴本人刚启动的工具显示的作品分享码。不要把账号、登录信息或项目配置交给助手。
2. 写下想请助手做的事。「允许助手提交的内容」可以多选。只想听听看法，勾「讨论建议」即可。想让助手起草，先选「目标章节」，再勾「整章候选稿」。选章不会分享正文。想让助手审阅，展开「允许阅读的材料」，勾选这一章的工作稿或正式版，再勾「审阅意见」。如果这一章还没写过，先保存工作稿，重新打开「外部助手」。点「核对授权」，检查设备、书名、版本、动作和期限。已有授权时先核对原授权，再决定是否交接。已分享的内容可能传到助手服务。
3. 在原终端输入 `status` 检查范围。确认终端适合展示原文后，输入 `context` 查看问题和选定的材料。没有勾选材料时只会显示问题。材料变更后需要重新确认，超过 50 万个字符时请减少选择。
4. 在允许的范围内输入 `submit 候选稿`、`submit 讨论建议` 或 `submit 审阅意见`，换行后粘贴内容。另起一行输入 `/交回` 确认，或用 `/取消` 放弃。如果原文中有这样的整行，在行首多加一个 `/`。交回只留下建议或候选，原稿不变，也不会触发审核。请记下提交前显示的交稿编号。断线后可凭它查看结果，不要重复交稿。
5. 如果没收到答复，保留原终端，输入 `receipt`，加一个空格和交稿编号。查到后会显示首次收到的时间和稿件类型。暂时查不到时，可以检查编号，稍后再查。
6. 回到本书的「外部助手」，点「外部助手的建议」，按章查找或粘贴交稿编号。打开一条建议可以核对原问题、分享的材料版本和全文。稿件有变化时会提示你。外部审阅意见仅供参考。
7. 按网页显示的授权类型和截止时间核对。新版共享授权默认 8 小时，也可选 2 小时、24 小时或自定义截止。旧版授权仍受原登录期限限制。主动退出签发授权的账号会提前结束分享，已分享的材料无法远程收回。输入 `exit` 结束前台工具，再次使用前台需要新码，不能用新码查询上次授权的回执。作者重新登录后仍能在网页回看已收到的内容。

#### 选用外部助手的稿子

打开目标章，进入编辑页，点「外部助手的候选稿」。点开候选后，选择想用的文字，点「对比原稿」。核对全文，再点「采用到工作稿」。已改过的稿子和材料需要重新核对。重登后可在「查看上次采纳」中对照原稿，尚未改动时可直接撤销。详见[选用一份建议稿](docs/user-guide.md#选用一份建议稿)。

#### 接着和 Director 聊

1. 想让助手了解之前聊过什么，点「预览旧对话」，只勾选愿意分享的问答。助手能看到完整的提问和回答，包括里面引用的原稿。在灵感或大纲阶段，如果还想让它回答新问题，再勾「让外部助手接着聊」。
2. 助手能读到配对时写的任务说明。这段话不会自动发到 Director 对话里。可以在原终端输入 `status` 核对许可，再用 `director chat` 加上作者的问题。也可以在网页的「提问对象」里选本次授权，写下追问，点「交给外部助手」。
3. 看到「等外部助手回答」后，回到本人已打开的助手，让它在原终端用 `director history` 核对问题和获准的问答。要看更早的记录用 `director history earlier`，读已选原稿用 `context`。网页不会自动启动助手。
4. 主助手用 `director reply` 加回答交回，支持与交稿相同的多行输入。网页点「刷新问答」查看。未看到结果时，用 `receipt` 加对话编号查询。若站内已经接话，先看新消息，再决定是否重提。

同一设备和系统账号下使用共享委托的助手可直接复用本书有效授权。需要交接给其他设备时，请先核对原授权、新设备和本次分享范围。子代理隔离尚未验收，当前由主助手串行处理，材料不足时保留待答。

#### 验证官方 Skill 草案

使用 Windows 原生包时，优先按[安装向导](#让-antigravity-找到写作程序)登记实际入口。下面的[写作 Skill](skills/narrative-maestro/SKILL.md) 是供单独验证的使用说明。可把整个 `skills/narrative-maestro` 文件夹单独带到助手电脑，无需复制工程。先阅读内容，再按自己客户端的方式安装一次。若已有同名文件，请先核对来源。不要放入作品原文、配对信息或密钥。

在已安装 [Gemini CLI](https://geminicli.com/docs/cli/skills/) 的电脑上，可用它的用户级安装命令，替换第一行的文件夹路径。第二行在其他目录也能核对。

```text
gemini skills install "/path/to/narrative-maestro" --scope user
gemini skills list
```

要移除上述安装，可用 `gemini skills uninstall narrative-maestro --scope user`。

[Antigravity](https://antigravity.google/docs/skills/) 和 [Codex](https://developers.openai.com/codex/skills/) 也支持用户目录下的 `.agents/skills/narrative-maestro/`。文件夹内直接放上面的技能文件，重开客户端。Windows 上使用该客户端所在系统的用户目录。

列出 Skill 只证明助手能看到说明。工具必须另外接入并经作者授权。在 [Gemini CLI 受限目录](https://geminicli.com/docs/cli/trusted-folders/)中，技能可见时本地工具仍可能被禁用。只在自己确认可信的写作目录使用。不要全局关闭保护。当前项目的逐行接口不能直接当作 MCP 工具服务登记。原生包、跨机连接和署名规则见[发现与连接](docs/backend/services/agent-tools-spec.md#35-发现与连接提案)。

#### 工具接入与隔离演练

编写工具时可加 `--jsonl`，按 [API §10.7](docs/backend/api/m1-api-contract.md#107-本机外部协作348接口已确认) 逐行从标准输入传入命令。每次新交稿都要生成独立的 UUIDv7 操作号，正文、配对密钥和登录信息均不得写进启动参数或诊断。

工具模式下，`project.list` 和 `project.search` 可带 `limit` 与 `cursor`，搜索还需 `q`。沿用原查询并原样回传 `next_cursor` 翻页，空值表示已读完。`project.show` 只附 `project_id`。旧版仓库命令只能查到本次获准的单书。「历史书目许可」仅供本人核对或收回旧记录，不能继续查书或申请新许可。

本机数据库、Valkey、Gitea 和 Chrome 就绪后，可用临时作者和虚构样书做两种检查。运行器会自行启动隔离网页与 API，结束后回收本次资源。

- 先运行 `pnpm test:cli:m1`，用固定输入检查授权、交回、断开、换账号和重登。另一本样书会实测两份候选、跨窗口冲突、采纳和撤销。
- 再在真实终端运行 `pnpm test:cli:m1 --interactive`。选 `1` 亲自读稿、交稿和核对回执。选 `2` 验证 Director 换人和撤权。选 `3` 先分享单书并按书名和编号核对，换端追问，再对照两版工作稿。每次只运行一个场景。演练不会启动 Codex 或代写回答。后两项完整验收需要已获准的独立助手，按[交接要求](docs/backend/services/agent-tools-spec.md#34-作者主动调用的本机-clim1348)另核实际执行方。没有隔离条件时按提示停止委派。

要单独排查网页，在 `bash scripts/runtime-dev-check.sh` 后加 `cli-catalog`、`cli-pair`、`cli-history`、`cli-results` 或 `cli-activity`，分别检查单书查找与历史许可、授权、问答、建议回看及旧版授权不再随操作续期。

### Gitea 初始化与开发环境重置

`pnpm dev:services` 会调用 `pnpm gitea:init`。首次运行时，脚本使用 `.env` 中的 `GITEA_ADMIN_USER`、`GITEA_ADMIN_EMAIL` 和 `GITEA_ADMIN_PASSWORD` 创建本地管理员。应用使用名为 `nm-api` 的访问令牌建立私有组织和项目仓库。令牌只需 `write:organization` 和 `write:repository` 两项权限。脚本将它写入仅当前用户可读写的 `.env`，重复启动会沿用已有值。网页作者请使用 `DEV_AUTH_*` 登录。

- 启动失败时先核对 `GITEA_BASE_URL` 和 `GITEA_ORG`。创建返回 422 时，脚本会回查同名私有组织，查不到就停止。先排查名称、可见性与权限。
- 若令牌丢失或被拒，且需要保留数据，请先核对实例、备份并停写。使用本地管理员登录 Gitea，在「设置 → 应用」确认旧 `nm-api` 没有其他使用者后撤销它。将 `.env` 中这一行改成 `GITEA_ADMIN_TOKEN=`，再运行 `pnpm gitea:init`。成功后重新加载配置启动应用。不要在终端打印令牌。

**只在确定整套开发数据均可丢弃时才重置。** `pnpm dev:reset` 会停止当前开发服务，并删除该 Compose 项目的数据卷，包括数据库、Gitea 仓库和配置。它会保留本地 `.env`。换目录不能隔离默认开发服务。`pnpm db:rollback` 也会撤销全部已应用迁移，仅用于空库往返验证。

重置前停止所有使用这套服务的进程，确认备份和 Docker 目标。可用 `docker compose --env-file .env -f deploy/docker-compose.dev.yml ps -a` 核对容器。确需清空时执行 `pnpm dev:reset`。确认本地 Gitea 卷已删除后，将原 `.env` 的令牌值置空，保留其余配置，重新执行上面的第 3、4 步。旧令牌无法用于重建后的实例。

## 技术与目录

项目使用 TypeScript 和 pnpm workspace，主要组件如下：

| 路径                                 | 职责                               |
| ------------------------------------ | ---------------------------------- |
| [`apps/web`](apps/web)               | Next.js / React 创作工作台。       |
| [`apps/api`](apps/api)               | Hono API、认证和应用装配。         |
| [`packages/core`](packages/core)     | 业务服务、数据访问和数据库迁移。   |
| [`packages/llm`](packages/llm)       | 模型调用网关及 provider 相关实现。 |
| [`packages/shared`](packages/shared) | 前后端共享的类型和数据校验。       |
| [`deploy`](deploy)                   | 本地及部署用容器配置。             |
| [`tests`](tests)                     | 单元、集成和网页相关测试。         |
| [`docs`](docs/README.md)             | 产品设计、接口契约和运维文档。     |

本地依赖包括 PostgreSQL（含 Apache AGE）、Valkey、Gitea 和 MailDev。PostgreSQL 保存业务数据，Gitea 承载项目的版本仓库。

## 开发与验证

从仓库根目录运行：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm check:docs
```

`pnpm verify` 会依次执行文档、文件内容、格式、类型、lint 和默认测试检查。默认测试不包含真实 PostgreSQL 和 Valkey 专项测试；本地可分别运行 `pnpm test:db`、`pnpm test:valkey`、`pnpm test:migrations` 和 `pnpm test:runtime`。数据库和运行时测试在原有本机服务内创建并回收专属测试资源，不使用原有业务库或共享角色；测试账号需要创建数据库和角色的权限。本机测试会映射迁移副本中的角色名，原始迁移的验证仍由 CI 配置负责。边界和异常清理见[本机统一服务与测试数据边界](docs/cross-cutting/deployment-and-operations.md#本机统一服务与测试数据边界)。

### M1 核心模块覆盖率

在仓库根目录运行下列命令。前两项不需要开发服务，第三项需要上述数据库权限和本机测试依赖。每次分别保存 V8 摘要，在终端列出目录和各模块的行、分支覆盖数。未执行的业务源码也计入分母。

```bash
pnpm coverage:m1
pnpm coverage:m1 default
pnpm coverage:m1 db
```

依次测量核心单测、默认测试、真实 PostgreSQL 集成测试。命令成功表示测试和报表校验完成。单测是否达到要求须逐个模块核对，见[覆盖率核查](docs/archive/m1-coverage.md)。

### 浏览器验收

本机服务就绪后，需要上面的测试权限、可用的 Gitea 测试管理员、Valkey 和 Chrome。默认使用本机 Chrome，可用 `CHAPTERS_E2E_CHROME` 指定兼容的可执行文件。检查程序自行启动临时 Web 和 API，使用本轮独立的开发账号。前两项使用模拟模型，手写验收在 API 进程内关闭模型。

- `pnpm test:e2e:m1` 从网页登录开始。通过控件建书、与 Director 对话、选择进入大纲阶段，创建并修改大纲与规则，按最新安排建章、生成、查看文字审核、明确通过并刷新。脚本核对项目仅推进一次、设置入口隐藏且直达返回 404。CI 在开发服务任务中执行此项。
- `pnpm test:e2e:chapters` 通过 API 准备项目、章节和规则，随后从真实章节列表进入工作台。分别验证首次生成与通过、小改后原文重送、双页交接并通过正式版保留工作稿。
- `pnpm test:e2e:handwrite` 从网页登录开始，在没有大纲、安排和正文的作品里创建首章。手写、退出、重登、清空、确认丢弃后核对本机与服务端副本、清空和丢弃前的原件，并在 API 进程退出时检查模型计划及调用均为零。

三项都在 1440px 和 390px 下核对页面请求、PostgreSQL 记录和 Gitea 文件。生成时另核对事件流和提交。终端打印本轮临时目录，每个场景保留截图与计数 JSON，测试数据随监督进程回收。`pnpm verify` 和 `pnpm test:runtime` 不包含这三项。排查时先看最后一条步骤日志，核对 HTTP 状态、SSE 终帧、自动审核任务和报告，再对照页面及请求记录。

## 文档与反馈

- [本地试用手册](docs/user-guide.md)：从启动到体验创作工作台。
- [文档导航](docs/README.md)：产品、前后端、数据和运维文档入口。
- [API 契约](docs/backend/api/m1-api-contract.md)：接口和数据结构。
- [实施路线图](docs/implementation-plan.md)：里程碑和任务规划。
- [提交问题](https://github.com/lyty1997/Narrative-Maestro/issues)：反馈缺陷或提出建议；请勿公开密码、令牌或私密作品内容。

## 许可证

Narrative Maestro 采用 [GNU Affero 通用公共许可证](LICENSE)（`AGPL-3.0-or-later`）。你可以选择遵循第 3 版或自由软件基金会发布的任何后续版本。

仓库中另有许可声明的第三方组件保留各自的许可证。
