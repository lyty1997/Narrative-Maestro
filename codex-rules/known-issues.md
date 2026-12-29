<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：索引工具链与环境中的已知问题、关键词和稳定规避方式。
-->

# 已知问题 Topic 索引

> 本文件是**回归检索表**，不是事故报告。只按错误、组件或 ID 关键词检索；历史经过见 Git / issue / [`progress.md`](../docs/archive/progress.md)，当前行为以 `docs/` 真相源为准。

## 使用与维护

- 命中关键词后只读对应行；勿默认加载整文件。
- 每个可复用坑点只保留“检索词 + 稳定规避规则”；不复制测试输出、提交经过或已入 spec 的长解释。
- 同类问题更新原行；仅当现有规则无法覆盖时新增 ID。

## 环境与工具链

| ID     | 检索词 / 现象                                                          | 稳定处理                                                                                                                           |
| ------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| ENV-01 | PowerShell、中文乱码、`Get-Content`                                    | 读取中文 Markdown 显式 `-Encoding UTF8`。                                                                                          |
| ENV-02 | `rg.exe`、拒绝访问                                                     | 确认是执行权限后，退回 `Get-ChildItem -Recurse -File` + `Select-String`。                                                          |
| ENV-03 | PowerShell、Markdown 围栏、反引号、`Unexpected token`                  | 围栏 regex 用单引号字符串；不要把三个反引号直接放进双引号。                                                                        |
| ENV-05 | localhost、Privoxy、502、HMR WebSocket                                 | 本地探针用 `curl --noproxy '*'`；Next dev origin 按项目配置 `allowedDevOrigins`。                                                  |
| ENV-06 | `bwrap: loopback`、`RTM_NEWADDR`                                       | 这是沙箱初始化失败，不是项目命令失败；按审批机制以 `require_escalated` 重跑必要命令。                                              |
| ENV-07 | 文件级 `tsc`、`packages/*/src/*.js`、format / eslint 突然失败          | 禁止用 `tsc <file>` 产出源码旁 emit；污染物须同时由 git、Prettier、ESLint 三套 ignore 隔离，并检查 `git status`。                  |
| ENV-08 | `.env`、0664、shell source、token、临时文件替换 | 初始化拒绝他人可写的既有文件。source 和 token 写回均在实际读取的描述符上核对普通文件、归属及独占权限。创建用 `umask 077`，写回用 0600 临时文件原子替换。shell 还会执行赋值后附带的命令。运行数据库测试前核实文件只含配置，遇到混入命令时可用 Node `--env-file` 按数据读取、显式核对开关并直接运行 `scripts/test-db-runner.ts`。 |
| ENV-09 | 源码、裸 NUL、`file: data`、Git binary diff                            | 运行时 NUL 必须用 `"\u0000"` 等源码 escape 表示；`pnpm check:nul` 扫描 tracked/untracked 一方源码与文档并 fail-closed。            |
| ENV-10 | Bash、process substitution、`while read`、`set -e`、查询失败被当空结果 | 外部查询先用受守卫的 command substitution 捕获并检查退出码，再解析输出；process substitution 子进程失败不会可靠触发外层 `set -e`。 |
| ENV-11 | dotenv、`KEY=`、Zod `.optional()`、空串被拒                           | 仅对约定“留空即未配置”的可选字段，在字段 schema 内先把 trim 后空串归一化为 `undefined`，再做 optional 校验；不得全局吞掉必填空值。  |
| ENV-12 | `check:nul`、`spawnSync git EPERM`、沙箱                               | 这是验证脚本无法读取 Git 索引，不代表扫描通过；按审批机制在沙箱外重跑完整门禁，禁止跳过 `check:nul`。                               |
| ENV-13 | Next 16、TypeScript 6、`--showConfig`、`E1417`、stdout 为空             | 先用同一路径独立确认 `tsc --showConfig` 是合法 JSON；若 Next CLI 捕获仍为空，TS 6 可设 `experimental.useTypeScriptCli=false` 改用 compiler API checker，禁止以 `ignoreBuildErrors` 跳过类型检查。 |
| ENV-14 | Next rewrite、SSE、gzip、首 chunk 到 terminal 后才到                    | 小 SSE chunk 会被 Next 内建 gzip 压缩窗口缓冲；仅在前置 Caddy/代理已有压缩时设 `compress=false`，并以“首个非终态事件先于 durable terminal”真实代理测试验收。 |
| ENV-15 | Archify、Google Fonts、禁网、`loadEventFired`、自动更新检查              | vendored 模板必须移除远程字体并禁用自动更新检查；升级时重放 `.claude/skills/archify/LOCAL_CHANGES.md`，不得在普通绘图任务中联网更新。 |
| ENV-16 | Archify、canonical PNG、整页截图、tree hash、CRLF                       | Typed JSON/固定 HTML 可做新鲜度检查；文档 PNG 只走 Viewer-native 导出并校验 viewBox×倍率，视觉截图只作临时证据；vendored 路径禁止换行转换，避免固定摘要跨平台漂移。 |
| ENV-17 | PlantUML 1.2026、`-failfast2`、`-tsvg`、Node `spawnSync --pipe`、ETIMEDOUT | 1.2026 CLI 使用 `--stop-on-error --svg`；Node 同步 stdin pipe 可能已产出却不退出，门禁须把每图抽到临时 `.puml` 走文件编译；沙箱阻止 Node 启动 Java 时按权限规则在沙箱外重跑。 |
| ENV-18 | Next production rewrite、`WEB_API_PROXY_TARGET`、`next build`、`next start`、API 404 | production rewrite 清单在 build 产物中冻结；真实代理验收须在 `next build` 时提供显式 target，不能只给后续 `next start` 设置环境变量。 |
| ENV-19 | Next dev、`Local:`、`Ready in`、`next-env.d.ts`、`.next/dev/lock`、并行测试 | 让实际服务绑定 OS 分配的端口，核对本次实例标记及真实 HTTP 响应。Next 会改写应用根的类型入口，生产构建还会清理整个 distDir。将独立测试应用放在两者之外。rewrite 测试须读回经代理的精确标记。 |
| ENV-20 | pnpm parallel、`SIGINT`、`tsx watch`、孤儿进程、优雅关闭 | pnpm 10 的信号退出可能误报 `Failed`，且 tsx 4.23.12 只等 5 秒就强杀；需核对实际子进程和连接，不能仅凭日志或 pnpm 退出认定清理完成。 |
| ENV-21 | Linux、Playwright、Chrome、中文下载名变成 `download`、`suggestedFilename` | 精简浏览器进程环境时保留 UTF-8 字符集，如 `LANG=C.UTF-8`。页面的 `locale: "zh-CN"` 不能替代进程环境。用相同内容分别核对中文、英文文件名和下载字节。 |
| ENV-22 | Bun 1.3.11、`bun build --compile`、`node:http`、`agent: false`、`HTTP_PROXY` | 用实际发行程序对照直连和有代理的环境，分别核对回环服务与代理收到的次数。使用临时凭据，只记录请求计数和鉴权头是否存在。源码进程直连通过不能代替发行程序的检查。 |
| ENV-23 | Windows 原生程序、短路径、`RUNNER~1`、中文目录、tar.exe、PowerShell | 逐层拒绝目录链接后按卷和文件号核对同一目录。由系统设置工作目录，避免将中文路径交给 tar 的 `-C` 参数。隔离外壳保留系统目录和可执行扩展名，须同时核对子进程退出码和预期输出。 |
| ENV-24 | 批次握手、`failed-connect`、`notBefore`、来宾时差 | 启动前按请求发出与返回时间核对双方读钟区间。交付临时证书前按接收端时间核对有效期，仅在允许偏差内等待。保留系统信任与证书校验。 |
| ENV-25 | Node 管道、`destroyOnReturn: false`、双向等待读取 | 多轮协议复用输入时由持有方在最终退出路径释放流。以对端写端尚未关闭的失败用例验证进程确实退出，不用末行日志推断已退出。 |

## LLM 配置与 Provider

| ID     | 检索词 / 现象                                                          | 稳定处理                                                                                                                                |
| ------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| LLM-01 | `LLM_DEFAULT_MODEL`、`contextLimits`、`llm.provider_unsupported`、未外呼 | 模型 wire id 覆盖必须同时携带该模型的容量元数据，并保持 route、pricing、context-limit 使用同一 id；回归测试须证明请求已进入 provider I/O。 |
| LLM-02 | Gateway success、post-call protocol/schema/NUL、空白回复、`attempt_no=0`             | Agent 窄端口的成功结果必须保留共用 `finalAttempt(callId/attemptNo/retryCount)`；provider 返回后的任何校验失败都用该身份写 error audit，不得从 progress 猜测或退回 0；自由文本成功还须在 service 边界校验 trim 后非空。 |
| LLM-03 | DeepSeek、terminal usage、非空 choices、缓存命中价 | 按[网关 §10](../docs/backend/services/llm-gateway-spec.md)回放官方结束帧及独立用量帧，按当次模型和时段的分项价核算。不能仅凭历史夹具或固定缓存系数判断可用。 |
| LLM-04 | 首字前断流、零用量事件、超时重试、取消后重启 | 无输出不证明未执行。按[费用保护](../docs/cross-cutting/quota-billing.md)保留尝试和待核占用，用已接收请求但丢失响应的替身核对真实派发次数。 |

## Web 状态与传输

| ID     | 检索词 / 现象                                                        | 稳定处理                                                                                                                                                  |
| ------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WEB-01 | TanStack Query、`QueryClient.clear()`、observer 仍有旧数据、mutation 回填 | `clear()` 只清 cache entry，不终止 active observer 或 pending mutation callback；先 checkpoint L1，再轮换全新 QueryClient identity 并 keyed-remount provider；transition owner 留在 keyed 子树外，旧 client 只作退休清理。 |
| WEB-02 | Next Client Component、SSR、`gcTime`、五分钟 timer                   | Client Component 也参与服务端预渲染；QueryClient factory 按 runtime 分流，browser 使用有限 GC，SSR 保持 `Infinity`，不要依赖服务端 effect cleanup。          |
| WEB-03 | query retry、裸 `TypeError`、Response body 重发、`X-Trace-Id`       | 裸异常类型不能证明失败阶段；只重试 transport 在 fetch 尚未返回 Response 时生成的名义错误，body/schema/程序 `TypeError` 一律不得自动重发。重试前新观察者可能替换 `queryFn`，按实际读取的 `AbortSignal` 共享 trace。用退避中挂载第二个观察者验证共用 trace，下一次独立读取再换号。 |
| WEB-04 | zod `z.object()`、unknown field、silent strip、closed wire schema    | zod object 默认会剥掉未知字段；闭集 wire 的 envelope 与每层嵌套 object 都须显式 `.strict()`，并以未知顶层/嵌套字段反例验收；注入 schema 不会把 permissive schema 自动变 strict。 |
| WEB-05 | SSE、Response handoff、deferred fixture、ServerResponse、destroyed、finish/close、async generator `yield`、abort、reader lock、unterminated frame、preview delta、O(n²) | 产生 Response 的 operation 须在启动 I/O 前登记 settlement 与迟到结果清理；deferred ServerResponse 终态采用“快照 → 订阅 → 复检”，`destroyed` 只禁止继续写，仍须等待 `close/finish`，`writeHead/end` 异常也进入有界等待的受管 operation。headers 到达即取得 body 所有权，handoff 前任何拒绝都须 cancel → await settle，且先登记 retirement 再调用可同步重入的 cancel。handoff 后 abort owner 须在 consumer 不再推进时仍独立完成 cancel-settle-release。增量 framing 须单遍且限制 line / event / item 数；已解析 delta 的 append-only accumulator 使用结构共享的持久分段或有界 batching，禁止每次复制完整前缀，并以 pending body、同步重入、abandon、长流结构共享与 exact / `+1` 反例验收。 |
| WEB-06 | Writer `done.succeeded`、usage journal、`attempt_status`、terminal replay | 跨 chunk 成功证据由 shared 纯 validator 单源校验：live success 必须观察到至少一个 succeeded attempt，terminal IDs 覆盖 journal 且保持有序后缀；只有 virgin mapper 产生、consumer 识别为规范 `progress(completed) + done.succeeded` 的 terminal replay 可放宽成功 attempt，两端必须复用同一校验、穷尽 violation 并共用反例。 |
| WEB-07 | unknown props、getter、继承属性、validate 后再次读取、nested normalizer | 不可信 object 的校验与消费必须共用一次性读取的局部值或不可变快照；normalized model 不保留 raw source，normalizer 对自己登记的冻结快照必须幂等；record 只复制 own enumerable 标量，禁止 validate 后由子组件再次读取原对象，并以 getter 漂移和 inherited property 反例验收。 |
| WEB-08 | conflict snapshot、20,000、500,000、展示文本上限                 | 通用 conflict 展示层不得拿单个 DTO 字段上限判整个快照损坏；完整保留已验证的本地/current 文本，以固定高度滚动视口约束布局，并用现行契约最大快照回归。 |
| WEB-09 | TanStack infinite query、`fetchNextPage`、`invalidateQueries`、`cancelQueries`、离线翻页 | 命令按实际等待的请求去重，刷新成功后沿新游标翻页。用成功或失败通知内的再次调用核对每个调用结算时的缓存。批量取消在首条回滚通知前固定整批命令与请求身份，用相反的缓存插入顺序验证重入。升级 query-core 5.102.8 的锁版本补丁时，验证启动通知内取消或清缓存、同栈重开、成功通知内再次失效。独立静默取消应保留缓存并结束加载，已取消的退避到期后不能重新发布暂停或覆盖接手请求。断言实际 GET、命令结算、加载标志及最后一个订阅离开后的缓存回收。 |
| WEB-10 | TanStack mutation、offline、`retry:false`、paused、reconnect、unmount | `retry:false` 不阻止默认 `networkMode:"online"` 把首次执行暂停到重连；全局 mutation 固定 `networkMode:"always"`，让 feature owner 立即观察并结算失败，same-key 重试只由显式操作触发，并以离线提交→卸载→重连零续发验收。 |
| WEB-11 | `invalidateQueries`、active refetch、`throwOnError`、暂停、取消回滚 | 写入后的刷新须取得每个活动查询本次读取的结果并传播原始异常。批量失效在查询暂停时会提前兑现，`throwOnError` 也无法证明读取完成。带截止时间的调用等待实际请求，无法继续等待时向调用方报告未完成。只有写入后发起且提交的读取能解除恢复标志。取消会回滚 `isInvalidated`，从首页起每次提交都要核对 Query、失效代次和提交版本。用离线重连、失效后取消、手工写回原对象及成功通知内重入核验。 |
| WEB-12 | canonical body、raw edit、trim、idempotency key、identity             | 语义身份必须按“先 canonicalize → 与保留基线比较 → 最后分配 identity”的顺序建立；不能用 raw 表示变化代替语义变化，并以等价变换与改后还原反例验收。 |
| WEB-13 | ISODate、`slice(0, 10)`、UTC、`updated_at`、`user.timezone`、日界/月界 | ISO timestamp 表示 instant，不代表用户日历字段；用户可见日期必须用 authenticated session 的 IANA timezone 显式投影，不能依赖 wire offset 或运行宿主默认时区；脏 timezone 只回退该字段的契约默认值，并以正/负时区跨日、同 instant 不同 offset 与脏值反例验收。 |
| WEB-14 | WorkspaceShell、loading、stable frame、`100dvh`、sticky sidebar、短视口 | 数据准入只隔离权威 context 与业务 child，不得卸载项目无关 frame；固定高度 flex rail 必须指定 `min-height:0` 的纵向滚动 owner。实际渲染同时覆盖 pending→ready 连续性与宽度×高度轴，不能只测成功稳态和竖屏。 |
| WEB-15 | TanStack Query、切换 query key、命令引用、子组件 layout effect | 对外命令绑定当前 client、项目和挂载周期，引用保持稳定。挂载期间自身和子组件布局均可登记命令，空闲查询须等数据订阅决定是否刷新后再选游标。同项目旧视图也可在新视图订阅前退订。交接期间须保留新视图登记的命令及仍有接手者的请求，卸载后释放该视图的等待。用冷缓存、过期缓存、A→B→A、同项目替换及最后一个外部订阅退订核对 GET、信号与缓存。挂载中移除条目后显式刷新，还要验证该视图继续收到重建条目的更新，且退休 client 的同栈回调不能重建条目。 |
| WEB-16 | TanStack Query、`select`、游标回环、刷新错误 | `select` 执行时页已写入缓存，其抛出的异常还可能遮住后续请求错误。在 `queryFn` 校验候选页的游标链，用独立的投影结果表示缓存是否可展示。用末页孤立回复后刷新返回 404 的场景核对错误对象。 |
| WEB-17 | Director 对账、半响应、`message_id_conflict`、同一消息跨 key、replay 前置拒绝 | GET 提供落库行，POST 提供本次 key 的结局。先前发送未结算时，replay 的 CSRF、入站校验、项目可见性或本地准备失败只证明该次尝试被拒绝；仅有幂等区内的最终失败才能结算旧 key。共用错误码的失败须由持久 `failed_final` 重放状态证明，不能从 HTTP status 或错误参数猜测；token 加载和其他接口的响应头不能冒充该证明。用同 ID 旧消息对、先 unknown 后前置拒绝和首次前置拒绝分别验收。半响应须保留诊断和已有身份约束，用相符及相矛盾的完整 GET 验证恢复与冲突。同项目后续历史读取须覆盖保留的多个旧身份，GET 的消息对不能伪装为任一旧 key 的 POST 结局。 |
| WEB-18 | Director 卸载、跨视图交接、共享旧 GET、阶段拒绝、项目读取取消 | 未知发送由 session + project owner 持有；最后一个视图释放请求和 timer 前交接同身份证据，重新进入后显式继续，session 轮换清空。展示时须合并当前与保留身份的已验证消息行，不能依赖短寿命分页缓存持有长期证据；矛盾行仍须报错。最新未配对消息须核对具体未结算身份，不能以存在任一本地 turn 代替归属判断。项目推进后仍须允许同 key 继续旧身份；停止本地等待按实际在途请求判断，发送已结算时仍可中止挂起的历史读取。失效历史时，较早的共享 GET 提交后仍须失效，但不能误伤已接手的新请求。阶段拒绝在发布错误前标记项目未确认；只有标志产生后的实际权威读取能清除，旧读取消不得重建已被新读清除的标志。标志使工作台卸载业务子树时，仍挂载的项目观察者必须接手被子视图取消的读取；工作台离开后不得续发。用同步重挂载、服务端迟提交、旧 GET 完成/被接手、缓存回收和 session 轮换验收。 |
| WEB-19 | fetch mock、`mockResolvedValue`、Response body、`Body is unusable` | Response 正文只能消费一次；同一 URL 可能被自动恢复与手动刷新分别请求，mock 应为每次请求创建独立 Response。受控未完成请求必须在 `finally` 中结算，避免首个断言失败后污染后续测试。 |
| WEB-20 | 阶段推进、未知决策、项目对账、项目列表、缓存回收 | 未知写入的身份与证据独立于当前重试阶段保留；后续前置拒绝不能抹掉旧的不确定结果。写入已确认时，所有项目读取在提交前核对该证据，新的失败标志或缓存回收不得解除约束；只有之后实际提交的相符读取或 session 轮换可清除。目标达成时失效列表；页面隐藏不可信项目时仍可停止在途读取，主动停止不得自动重开。用同 key 多次重试、旧 GET 晚到、缓存移除、跨视图重入、活跃列表与同步取消验收。 |
| WEB-21 | 作者自定义 JSON、TanStack Query、结构共享、`__proto__` | 项目详情、大纲树和规则列表必须保留 JSON 自有键。对同一查询先写入空配置，再用 GET 和手动缓存写入增加嵌套特殊键，断言自有属性、原型和 DTO 仍有效。 |
| WEB-22 | CSRF 预取、写请求超时、继续确认 | 在真正发送前标记阶段。首次预取失败或明确的 `auth.csrf_invalid` 后补取失败，恢复编辑并在首次发送前复核输入。无规则写入也要同步核对项目缺失。之前已有未知结果时，重试的预取失败仍须保留原身份。用查询提交后、视图卸载前完成预取的时序核对 POST 次数、规则版本和重放身份。 |
| WEB-23 | 详情连续刷新、保留草稿、连续 404 与 503 | 区分当前 GET 证明与视图已接纳的快照。新 GET 可能在渲染前再次失效，原视图只在身份连续时保留自己的快照，确定性失败提交时立即撤销。用同批成功后再刷新、连续错误、失效重挂载和临时错误恢复核对编辑节点、输入和 effect 清理次数。 |
| WEB-24 | 章节和规则列表、项目缺失、缓存 404 | 按会话、项目和查询代次在缓存提交时记录缺失。只让此后发起并通过校验的章节列表 GET 解除。用 404 接 503、旧请求迟到、同章号重进、手工回填和条目移除核对页面与发送权限。 |
| WEB-25 | React Portal、inert、焦点、失焦保存、自动保存回读 | Portal 容器在父级 DOM 之外。把交互状态传给实际容器和命令，暂停时隔离已有焦点与失焦副作用。验证输入、粘贴、拖放和双击均被阻止，恢复时同一编辑节点仍持有原值。普通自动保存允许继续输入时，祖先节点的 `inert` 也会打断键入。用真实键盘在回读期间续写正文和侧栏，分别核对焦点、后续正文版本和写命令禁用。 |
| WEB-26 | TanStack Query、系统时钟回拨、强制重读、StrictMode | 即使 `staleTime: 0`，当 `dataUpdatedAt` 在未来时 `client.query` 仍可返回旧值。要求本次 GET 的命令应在原 Query 上显式刷新并核验提交。用墙钟回拨、设备休眠和焦点恢复核对实际请求次数、单调时钟与绝对截止，防止缓存命中或自动重读干扰窗口。`refetch` 可能加入接手前的在途请求。要求新读时先等旧读结束，并开关 StrictMode 分别验证有无缓存两种情况，避免开发态重挂载取消旧读而掩盖缺陷。 |
| WEB-27 | Writer、同键重放、窗口截止、SSE 终态交付 | 已校验的终态归原操作所有，截止只停止收新帧。下一窗口等旧读者退出，先接收已确认结果，旧请求的迟到拒绝不替代新一轮判断。用截止前收到 done、底层取消跨截止、手动继续早于或晚于清理的组合核对交付次数、锁与请求序列。 |
| WEB-28 | 章节结算、限时读取、回滚后无 error、继续对账 | 受控取消可能回滚到已失效且无错误的快照。按在途读取、所属窗口和失效代次核对超时，只延续原视图的恢复入口。用持续 503、503 后挂起、连续超时再失效或 404 核对原操作可恢复，旧快照不能授权新写入。 |
| WEB-29 | 自动审核交接、窗口聚焦、重连、正文消失 | 同章两种详情共用元数据观察期的自动刷新开关。交接前先回滚仍在途的正文读取，再失效两种详情。用慢正文、快元数据和相同或不同 Git 引用验证只展示匹配的已读版本，旧正文不能授权写入。 |
| WEB-30 | SSE、EOF、字段名截断、UTF-8 半字符 | 保留有无行分隔符的信息。仅在尾行分步解码，区分解码时的非法字节和结束解码时缺少的续字节。逐字节截断合法中文事件，再用换行封闭相同的坏行，分别验证保留原操作对账和协议报错。 |
| WEB-31 | Zod 字符串上限、Unicode 码点、非 BMP、`string.length` | 以锁定依赖和共享校验实测长度边界。分别用中文、代理对和组合字符测上限及上限加一。区分码点数、UTF-16 位置和请求体字节数，避免前端先于服务端拒绝合法内容。 |
| WEB-32 | 同章审核、退出编辑、已同步工作稿、重读与换代 | 退出编辑后仍可能留有可靠的本机工作稿。独立审核在持锁后重读云端原文，对齐本人授权、本机同步状态、草稿会话、版本、Git 引用和逐字内容。确认和首发前还要核对原持有期与本机副本代次。用空串、同文换代、令牌等待及另一页接手分别验证。 |
| WEB-33 | markdown-it 15、深层块、重复定义、同址链接 | 块嵌套达到 `maxNesting` 时可能跳过正文。在 `strip_references` 前检查引用块及列表项深度和定义条数，随后按链接的 `meta.label` 核对实际使用的标签。用相邻深度、同址不同名、重复定义和行内链接验证只改首段时后文仍完整。 |
| WEB-34 | 独立审核、版本历史、退出编辑后迟到的章节缺失 | 按章节工作台的生命周期监听查询缓存和直接读取。仅退出编辑仍须处理同页在途读取的撤权结果，重新核实权限后才可隔离旧回调。核对正文、对比和本章缓存一起撤下，同时用单个版本缺失和临时读取失败作对照。 |
| WEB-35 | ProseMirror、嵌套强调与自动链接、改别段丢格式 | 行内标记按类型存入集合，内层可替换外层链接或提前结束强调。建树前核对同类嵌套，成对扩展须跨分词检查并区分代码、实体和转义。用普通粗斜体组合、相邻链接和金额作对照，修改另一段再核对原文。 |
| WEB-36 | 草稿自动保存、聚焦刷新、审核决定、同版回退 | 章节后台读取会暂时撤销命令资格。首次发送前可补读并核实全部原始依据，真实冲突或结果未知不能自动重发。审核决定和回退借锁须覆盖写后核对，归还即恢复自动保存倒计时。独立草稿 GET 交还时复核缓存条目、失效代次和原持有者。让读回慢于保存剩余时间，再测失败后手动重读与同文换人。 |
| WEB-37 | 章节写后回读、正文 503、超时、编辑锁 | 两种详情一起失效时要分别等待结果。让正文先失败再放行元数据，并反过来让元数据先失败、正文随后撤权。禁用本机备份后检查最新输入与锁，连续超时后从冻结区域外重读。旧正文暂缺不阻止按当前章节与规则生成，已核实的版本矛盾仍须拦截。 |
| WEB-38 | Markdown、反斜杠公式、行内脚注、CRLF | 在分词合并前按原始转义标记配对公式，按标签边界识别脚注。普通方括号的序列化不能生成公式定界符。源码框会把行尾归一为 LF，编辑与粘贴预检须按保留未改动行尾后的原文计算容量。 |
| WEB-39 | textarea、重复行、混合行尾 | 先在 `beforeinput` 记录选区，再核对两端未编辑的文字并映射回原稿。分别删除 `甲\r\n甲\n乙` 的第一行和第二行，框内结果相同，提交的原稿应分别保留 LF 和 CRLF。 |
| WEB-40 | 主会话、`include_source`、首次加载丢署名 | 发送结果核对可能先于页面首读。写入同一查询缓存的入口要显式选择一致的分页和来源协议。清空缓存后先核对结果，再打开会话检查原署名。 |
| WEB-41 | SharedWorker、同号查回、`ERR_ABORTED` | 转交响应流后，页面、渲染进程和网络服务的结束顺序可不同。仅在独立验收浏览器内按原请求核实网络结束码、接收字节、完整两帧和页面结果。已收两帧但缺 HTTP 终止符也要拒绝。不得重发取证或落盘跟踪数据。 |
| WEB-42 | 工作台、注销未明、分享码 401、流中失效 | 匿名状态不能证明原登录已经撤权。仅在同一退出轮次凭原引用和防伪证明续办，确认后只保留有界的核对依据。区分作品授权拒绝与登录失效。响应头、正文各段及结束前分别核实原登录和设备，注销还要取消背压等待。 |

## Agent 编排与临时资源

| ID       | 检索词 / 现象                                                    | 稳定处理                                                                                                                                                 |
| -------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AGENT-01 | Context、合法空正文、`BudgetExceededError`、大章节、Reviewer、surrogate pair、recent ref     | 先区分“来源缺失/损坏”与“合法空值”；合法空 required source 用显式 marker 表达。公开输入可能大于单次模型预算时，由编排方用不拆 UTF-16 代理对的冻结 cursor 完整切片；同 task 的 continuation/reclaim 必须复用 durable source refs，不静默截断、重选基线或冻结不可恢复失败。 |
| AGENT-02 | orphan、GET/POST/DELETE、`active_turn`、只有 task_started        | 临时资源所有会消费或删除 state 的访问路径必须复用 orphan terminal 收敛入口；DELETE 在 durable abandon audit 与 Store CAS 完成前不得清除最后恢复证据。                  |
| AGENT-03 | 候选写作、停机、行锁、租约 | 收到停机信号时立即停止唤醒并取消执行。取得短租约和等候数据库行锁后都要复核取消状态。并行取材失败时取消其余请求，待全部退出再释放租约。 |

## PostgreSQL、数据与 API

| ID     | 检索词 / 现象                                                            | 稳定处理                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB-01  | PostgreSQL 16、`system_user`、保留字、role 语法错                        | 裸标识符避开保留字；系统角色使用 `system_role`，新对象名可用 `pg_get_keywords()` 预查。                                                                                     |
| DB-02  | EventStore、同事务乱序、`created_at`、UUIDv7                             | 因果顺序必须用单调业务序号；list 以 `created_at DESC, stream_revision DESC, event_id DESC` 稳定排序。                                                                       |
| DB-03  | `23505`、`transaction is aborted`、并发 upsert                           | 同一事务用 `ON CONFLICT` 或 savepoint；不能 catch 唯一冲突后直接在已中止事务重查。                                                                                          |
| API-01 | Hono、`app.route()`、父 middleware catch、`system.unknown`               | 子 app 错误统一在根 `app.onError` 归一化；不要依赖父 `app.use` 的 `try/await next` 捕获。                                                                                   |
| API-02 | URL query integer、裸 `Number()`、十六进制、指数、空白                 | 先用完整正十进制词法 parser 校验并完整消费，再检查安全整数与字段范围；非法输入必须在 service 前拒绝。                                                                      |
| API-03 | content safety、`blocked_terms`、per-term cap、聚合爆量、SSE frame | 单项上限不等于聚合有界；扫描期同时限制 snapshot term 数与 positions 总数，真实 count/severity 与 truncated 标记贯穿 HTTP/SSE/replay/audit，producer/consumer 共用 UTF-8 byte limits。`truncated` 是 term/position 省略的并集：`blocked_terms_count === blocked_terms.length` 时 severity 必须精确等于快照最高级；count 更大时聚合等级可相等或因遗漏 term 更高，但不得更低。 |
| DB-04  | `chapter_versions.source`、越界、读接口 500                              | 枚举三处必须同步：DB CHECK、core domain type、shared wire schema；DB 在写入点拒绝脏值。                                                                                     |
| DB-05  | `pnpm db:rollback`、只回最新、开发数据消失                               | 本仓 rollback runner 会降序回滚**全部**已应用迁移并清业务表；只在可丢数据环境用于全链往返，单迁移验证须建隔离库，执行前不得按“只回最新”理解。                               |
| DB-06  | down.sql、`DROP COLUMN IF EXISTS`、`relation does not exist`、safe-empty | 子对象级 `IF EXISTS` 不保护父表；手工可空跑的 down DDL 同时写父对象级守卫，如 `ALTER TABLE IF EXISTS ... DROP COLUMN IF EXISTS ...`，并用隔离 PG + `ON_ERROR_STOP=1` 实测。 |
| DB-07  | partial unique、重复普通索引、相同列/顺序/谓词、写放大                  | unique B-tree 已可服务相同读取；删除重复索引须新增前向 migration（不改已应用 migration），并用 catalog + `EXPLAIN` 锁定约束与查询路径，down 恢复旧索引。                 |
| DB-08  | `llm_usage_events`、同事务 `now()`、UUIDv7、usage journal、flaky        | `now()` 在同一事务内固定，UUIDv7 同毫秒内不保证随机尾部单调；checkpoint / fixture 必须从 Repository 回读 `occurred_at, id` 稳定顺序，并以最后一条 journal 记录确定 `final_call_id`，不得使用插入顺序。 |
| DB-09  | postgres.js、启动参数、测试迁移写入目标 | 校验 URL 后还须核对驱动的实际目标。3.4.9 将 URL 主机 `[::1]` 拆为 `[`，隔离测试只接受 `127.0.0.1` 和 `localhost`。派生测试库连接时校验查询参数，并在写 DDL 的同一事务中核实实际库、角色、集群及运行标记。见[本机测试数据边界](../docs/cross-cutting/deployment-and-operations.md#本机统一服务与测试数据边界)。 |
| DB-10 | RLS、`lower`、JSON 归属提示、查询计划 | 管理角色命中表达式索引不能证明业务角色可用同一索引。审核详情在普通租户角色下用真实形状请求运行 `EXPLAIN ANALYZE`，验证三个检索键及移除索引后的对照。 |
| DB-11 | `VITEST_MAX_WORKERS`、`auto-review-scan`、超时后候选消失 | Vitest 4.1.12 最后用该环境变量覆盖 `fileParallelism: false` 设置的单 worker。共享测试库时其他文件启动的协调器会扫描同一批候选。仅给普通门禁单独设置并发，用 `env -u VITEST_MAX_WORKERS pnpm test:db` 串行验证。 |
| DB-12 | 草稿保存与丢弃、项目软删、章节等锁 | 先锁定仍可见的项目，再锁章节并核验可编辑状态。普通 SELECT 与等锁后的状态可能分别成立，却从未同时成立。用 `pg_blocking_pids` 确认服务已等待，再提交并发事务，核对草稿内容、版本、事件和返回码。 |
| DB-13 | `40P01`、清空与改写、阶段稿外键 | 在同一事务内先对材料行加锁或完成版本条件更新，再保全旧原件并替换临时收尾。先追加原件引用会取得外键行锁，与先锁材料再回收原件的写入互等。登记和解除引用也须同序，先锁原件再改引用。见 `material-stage-race.test.ts` 和 `material-retention.test.ts`。 |
| DB-14 | `40P01`、安排、事件外键、大纲与规则混选 | 将事件外键隐式取得的作品行锁计入锁序。先锁作品，涉及原章再锁章，随后先大纲后规则，同类按 ID 升序。更新规则用版本条件，避免共享锁升级。用 `chapter-plan-link.test.ts` 在已持锁后推进另一事务，核对最终版本和错码。 |
| DB-15 | postgres.js、`vi.useFakeTimers`、取材超时、建连挂起 | postgres.js 3.4.9 依赖 `setTimeout` 启动连接。真实数据库测试中冻结整个进程的时钟会让首次查询和清理一起等待。仅捕获被测请求的期限回调，随即还原计时器，在指定读取步骤触发该回调。见 `cli-context.test.ts`。 |

## 章节、Gitea 与跨存储

| ID     | 检索词 / 现象                                                | 稳定处理                                                                                                                        |
| ------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| CH-01  | publish、旧 autosave、草稿诈尸、`draft_revision`             | 清空 / 转移草稿必须在同一原子写中推进 `draft_revision`，使旧 CAS 全部失效。                                                     |
| GIT-01 | Gitea contents、`content:null`、大文件、静默空正文           | `content` 为空且 `size>0` 视为正文被省略并受控失败；不可用 `?? ""` 掩盖。                                                       |
| CH-02  | `chapter_number`、软删、复用、git 路径串台                   | 章节号是稳定身份键：全量唯一，含软删行，永不复用。                                                                              |
| CH-03  | publish / revert、自愈、`reused=true`、`change_size=0`       | 幂等复用时真实 delta 不可从已推进 HEAD 还原，`change_size` 记 `null`，不伪装成 0。                                              |
| GIT-02 | publish / revert、HEAD 双读、`previousContentLength`         | 同一 `(resource, ref)` 快照只读一次；由先读端把长度等副产物带出复用。                                                           |
| GIT-03 | Gitea commits、`MAX_RESPONSE_ITEMS`、limit > 50、分页 offset | 端口 `limit` 是逻辑上限；适配器用固定物理页宽翻页后裁剪，禁止只发一页或在后续页改变 `limit`。                                   |
| GIT-04 | 版本列表、同毫秒、SHA 次序、Git 历史锚点、空 message | PG 同毫秒的 SHA 排序不保证与 Git 因果顺序一致；窗口未命中的本页 SHA 须限并发精确补查，不能只从页首向旧历史读取。 |
| CH-04  | publish / revert、去重、守卫、UoW options                    | 只抽逐值相同的守卫 / 编排骨架；清草稿、锁、事件等分叉业务体保持显式，避免配置化掩埋差异。                                       |
| CH-05  | `REVISING/done`、`draft_substate`、Writer invalid_transition | 章节状态机以 `(status, draft_substate, git_ref)` 复合状态做单行 CAS；进入 Writer 待命态时原子归一化子状态，禁止用 status-only 更新遗留旧子状态。                 |
| UOW-01 | `externalEffect`、tx2 final、孤儿 Gitea repo、补偿           | 跨存储 create：仅 `final && effectRan && compensator` 时 best-effort 补偿；retryable 留副作用给重试复用，补偿错误不得覆盖原错。 |

## 依赖审计、GitHub 与 CI

| ID    | 检索词 / 现象                                               | 稳定处理                                                                                                                          |
| ----- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| CI-01 | `pnpm audit`、npmmirror、410、audit endpoint、OSV UNKNOWN   | 当前门禁使用 osv-scanner；不得把 advisory 端点失败解释为“无漏洞”，扫描、schema 解析及每一条无法分级 advisory 都必须 fail-closed。 |
| CI-02 | pnpm override、传递依赖、exact 安全版本、重复 advisory      | 父依赖已声明兼容且修复不跨 major 时，父级限定 override 应表达带安全下限的同 major range，锁文件仍精确固定解析版本；没有兼容证据时不得放宽，更不得做无边界全局 override。 |
| CI-03 | Node 22、ESLint、heap out of memory、退出 134 | 根目录用 `pnpm lint` 顺序检查应用与包、其余文件，避免在同一个进程中累积所有类型信息。调整分组时，用 ESLint 的 JSON 结果逐路径比对并集与整仓检查，确认无遗漏、无重复。当前版本的命令行排除目录用相对路径模式，如 `apps/**`，用 `--print-config` 核实匹配。 |
| GH-02 | 本机 `gh 2.45.0`、`gh pr edit --base`、GraphQL projectCards | 优先升级 CLI；旧版复现该错误且暂不能升级时，用 REST `gh api ... -X PATCH` 修改并回读确认。                                        |
| CI-04 | `idempotency-contract.test.ts`、API §10.7、CLI 操作清单不一致 | API §10.7 的行内操作名会与已登记的 `OperationType` 精确比对。新增操作待确认时先在事务 §8 的提案段记录，接口引用提案。登记后再同步已交付清单。除文档链接检查外运行 `pnpm exec vitest run tests/shared/idempotency-contract.test.ts`。 |
| CI-05 | `remote-check`、`NM-REMINDER`、来宾确认超时 | 写作机有响应而宿主未见确认时，逐项核对 `guest.ts` 发出的标记、`guest.sh` 整行筛选和 `machine.ts` 的等待条件。用原标记及带附加内容的反例验证，只转发固定状态，不打印来宾原始日志。 |
| CI-06 | 164 隔离原站停在 `activate-a` | 独立 Next 生产构建前设置 `WEB_API_PROXY_TARGET=http://127.0.0.1:13481`。核验构建清单和实际转发仅覆盖认证和业务 API，CLI 路径应拒绝。单独启动时设置变量无法补回构建阶段缺失的规则。 |
| CI-07 | Writer 回放页面完成，网络却被取消 | 分辨最后一个事件与 HTTP 自然结束。只延后 EOF 对照并检查读者是否抢先取消。按原请求核对网络完成码、字节数和两帧终态，同时保留故障和超时拒绝。 |
