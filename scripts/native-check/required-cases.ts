/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立列举联调关键用例的 Vitest 完整名称，防止同文件里的普通冒烟用例替代组合回归。
 */

export interface RequiredSuite {
  minimum: number;
  names: readonly string[];
  separate?: string;
}

// 名称包括 describe 和参数化分支。下限额外防止整段删除，新增用例也必须执行。
function suite(minimum: number, first: string, ...rest: string[]): RequiredSuite {
  return { minimum, names: [first, ...rest] };
}

const linuxHandshake = "双向验签拒绝过期、尚未生效、地址错误或非本轮的客户端";
const dualInstall = "M06 两个未配对安装目录分别从真实 JSON / TOML 登记启动，跨包对照";
const tls = suite(
  4,
  "验证方偏移 -48 小时，按对方样本签发短期证书",
  "验证方偏移 0 小时，按对方样本签发短期证书",
  "验证方偏移 48 小时，按对方样本签发短期证书",
  linuxHandshake
);
const contract = suite(
  3,
  "M06 同一夹具两宿主全量工具及错误响应一致，逐请求协议 false",
  "M06 同一夹具两宿主全量工具及错误响应一致，逐请求协议 true",
  dualInstall
);

const integration = {
  "integration/cli-session": suite(
    26,
    "有效回执已交付，再次查回时撤权不得复用旧回执",
    "有效回执已交付，再次查回时断线不得复用旧回执",
    "原号回执采用原记录，同为允许的主助手也不能替换历史子代理答案",
    ...["撤权", "断线", "换书", "只读"].map(
      (fault) => "前台写入后在线复核" + fault + "，未核实的回执不能解开原号"
    ),
    "结果未知后第一次查回也必须对应原回答 完整",
    "历史仅能交付本人所选站内问答，对话权 true 不扩大范围",
    "历史仅能交付本人所选站内问答，对话权 false 不扩大范围"
  ),
  "integration/cli-transport": suite(
    22,
    "#410 本机协作 旧前台写入已成功但状态复核断流，只能用原号查回",
    "#410 本机协作 旧回环前台在取材响应与输出之间撤权，拒绝披露内容且不重读",
    "#410 本机协作 首帧成功后读端关闭，交稿成功但回执无法写出时只提交一次并返回 1"
  ),
  "integration/cli-runtime-audit": suite(
    2,
    "#415 启动和退出均有完整的独立零计数，带模拟密钥的进程在就绪前停止",
    "#415 吞掉异常也不能把尝试调用或启动进程报成零"
  ),
  "integration/web-editor": suite(
    8,
    "跨机 Director 同号失败只认专属回执 llm.gateway_circuit_tripped 503 failed_final",
    "跨机 Director 同号失败只认专属回执 system.unknown 500 failed_final",
    "跨机 Director 同号失败只认专属回执 system.unknown 500 failed_final, failed_final",
    "跨机 Director 同号失败只认专属回执 llm.gateway_circuit_tripped 503 pending",
    "工作台从 BACKLOG 核实资格后打开手写，保存和采纳查询分别使用原契约",
    "工作台从 DRAFTING 核实资格后打开手写，保存和采纳查询分别使用原契约",
    "工作台生成争锁保留 423，章节页面说明正在生成且不重投",
    "跨工作台完成前断流，页面先回读状态再凭原号查回唯一终态"
  ),
  "integration/web-stream": suite(
    3,
    "SSH Web rejects unlisted, encoded, absolute or ambiguous targets",
    "SSH Web only permits author operations with their exact verbs, ids and query forms",
    "SSH Web multiplexes streams, blocks header injection and revokes a live session"
  ),
  "integration/web-delivery": suite(
    23,
    "交付版本缺失、重复、错误或伪造回执均在写入前拒绝",
    "交付 空体 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 JSON 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 创建 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 匿名 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 争锁 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 页面 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 脚本 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "交付 SSE 须在末次复核后完成，失败不能借已排队的数据正常结束",
    "零窗口等待尾部期间恢复，保留原保护并收回流",
    "零窗口等待尾部期间注销，保留原保护并收回流",
    "零窗口等待尾部期间过期，保留原保护并收回流",
    "零窗口等待尾部期间移除，保留原保护并收回流",
    "零窗口等待尾部期间取消，保留原保护并收回流",
    "零窗口等待尾部期间断链，保留原保护并收回流",
    "末次核验结果迟到时注销优先，不能补发回执",
    "四条长流等待尾部时保留名额，注销后短流和新长流仍能完成",
    "四条长流末次登录核验挂起时注销立即腾出名额，迟到通过不补发",
    "四条长流末次登录核验挂起时注销立即腾出名额，迟到拒绝不补发",
    "等待原登录复核时设备登记移除，首块不能沿用之前的归属",
    "等待原登录复核时设备登记移除，后续块不能沿用之前的归属",
    "等待原登录复核时设备登记移除，尾部不能沿用之前的归属",
    "等待原登录复核时设备登记移除，空体尾部不能沿用之前的归属"
  ),
  "integration/web-gateway-delivery": suite(
    16,
    "新网关发送固定版本，旧端在业务前拒绝且不降级重试",
    "空体响应拒绝未发送，失败前不交付登录引用",
    "空体响应拒绝空尾部，失败前不交付登录引用",
    "空体响应拒绝错误值，失败前不交付登录引用",
    "空体响应拒绝不同字段，失败前不交付登录引用",
    "空体响应拒绝重复，失败前不交付登录引用",
    "空体响应拒绝额外字段，失败前不交付登录引用",
    "空体响应拒绝普通头，失败前不交付登录引用",
    "空体响应拒绝临时首部，失败前不交付登录引用",
    "空体响应拒绝协商头，失败前不交付登录引用",
    "同连接另一流已确认，Writer 两帧后正常仍须独立判断结束",
    "同连接另一流已确认，Writer 两帧后缺失仍须独立判断结束",
    "同连接另一流已确认，Writer 两帧后重复仍须独立判断结束",
    "同连接另一流已确认，Writer 两帧后错误仍须独立判断结束",
    "同连接另一流已确认，Writer 两帧后重置仍须独立判断结束",
    "同连接另一流已确认，Writer 两帧后浏览器取消仍须独立判断结束"
  ),
  "integration/web-terminal-delivery": suite(
    6,
    "JSON 末次核验 成功",
    "JSON 末次核验 立即拒绝",
    "JSON 末次核验 延迟拒绝",
    "SSE 末次核验 成功",
    "SSE 末次核验 立即拒绝",
    "SSE 末次核验 延迟拒绝"
  ),
  "integration/web-verification": suite(
    7,
    "设备核验卡在建连时断开不依赖查询完成，迟到拒绝已收回",
    "设备核验卡在换号时断开不依赖查询完成，迟到拒绝已收回",
    "设备核验卡在读取前时断开不依赖查询完成，迟到拒绝已收回",
    "原登录通过后设备核验未返回，注销阻止首块且迟到结果不影响新请求",
    "原登录通过后设备核验未返回，断流阻止首块且迟到结果不影响新请求",
    "原登录通过后设备核验未返回，超时阻止首块且迟到结果不影响新请求",
    "连续取消释放流但不无限堆积登录查询，迟到失败后恢复容量"
  ),
  "integration/web-worker-delivery": suite(
    36,
    "静态 Worker 与作者契约逐字段一致且拒绝同轮换人换空间",
    ...["退出缺少元数据", "退出多余字段", "退出内容类型", "登录缺少用户", "防伪多余字段"].map(
      (mode) => "只采信页面能解析的认证结果 " + mode
    ),
    ...["写超时", "读超时", "原生超时", "手动取消", "跨页到期"].map(
      (mode) => "工作台真实桥接与业务截止 " + mode
    ),
    ...["过期", "关闭核验页时过期", "关闭核验页时有效"].map((mode) => "登录核验属于全体页面 " + mode),
    ...["断网", "502", "超时", "失去原绑定", "刷新引用"].map(
      (mode) => "退出遇到真实失联不向旧地址续发 " + mode
    ),
    ...["读流失败", "网关失联", "请求超时", "显式取消", "分享码失效", "生成争锁"].map(
      (mode) => "两页与长流的交付边界 " + mode
    ),
    ...[
      "请求",
      "响应体",
      "网关",
      "JSON损坏",
      "缺少身份",
      "缺少元数据",
      "错误元数据",
      "额外外壳字段",
      "分页非法",
      "已失效",
      "登录有效"
    ].map((mode) => "登录核验后检查排队及后续保存 " + mode)
  ),
  "integration/web-worker": suite(
    2,
    "同源页面复用 Worker 登录，窗口不接收会话引用，注销后不沿用旧引用",
    "退出结果未知只允许原轮次继续，换页、重建 Worker 和再次登录都不能代办"
  ),
  "integration/api-writer-generate": suite(
    20,
    "工作台在实际交付前复核原作者登录 正常",
    ...[
      "草稿正常",
      "草稿过期",
      "会话过期",
      "空间变化",
      "作者变化",
      "复核异常",
      "慢读",
      "设备移除",
      "并发注销",
      "背压中注销",
      "复核中注销",
      "结束前过期"
    ].map((condition) => "工作台在实际交付前复核原作者登录 " + condition)
  ),
  "integration/web-channel": suite(
    5,
    "P02 rejects client targets, ambiguous routes, inactive and ownerless registrations",
    "P02 blocks late delivery on every ownership change or disconnect, even while the upstream waits",
    "P02 enforces the chunk boundary and releases a failed stream"
  ),
  "integration/web-contexts": suite(
    6,
    "P06 原注销确认有界且重复核对不续期，不能挤占新登录",
    "P06 keeps pre-login references read-disabled and atomically rotates once",
    "P06 does not share author state across channels or resurrect a logged-out browser",
    "P06 rejects wrong owners, wrong tenants, stale CSRF and a late login"
  )
};
const cleanup = suite(
  10,
  "拒绝用业务数据库替换空锁，允许卸载器原位清空原索引",
  "按卸载前清单清退空索引 absent",
  "按卸载前清单清退空索引 checks",
  "按卸载前清单清退空索引 both",
  "陌生文件在卸载前后都阻止清退",
  "拒绝卸载中新建目录、新建锁或移走旧锁",
  "拒绝同内容替换且保留全部文件 checks",
  "拒绝同内容替换且保留全部文件 owner",
  "拒绝目录替换或多链接文件",
  "索引未空或仍在创建时保留现场"
);

const unit = {
  "web/csrf": suite(
    8,
    "共享防伪请求限时归属 末位超时",
    "共享防伪请求限时归属 末位取消",
    "共享防伪请求限时归属 仍有等待者"
  ),
  "web/query-policy": suite(
    19,
    "查询取消保留实际读取的截止原因 大纲",
    "查询取消保留实际读取的截止原因 章节",
    "查询取消保留实际读取的截止原因 新读取接管"
  ),
  "web/writer-stream-reducer": suite(
    19,
    "reduceWriterStream identity、gap 与 fail-loud 用量编号按 UUID 去重，终态后缀接受大小写变化，原事件保留"
  ),
  "web/writer-panel": suite(
    43,
    "#244 真实章节路由挂载 Writer 面板 真实接收 success 展示预览、用量和正式版本，永不渲染思考",
    ...["failed", "cancelled", "safety"].map(
      (mode) => `#244 真实章节路由挂载 Writer 面板 真实接收 ${mode} 展示预览、用量和正式版本，永不渲染思考`
    )
  ),
  "web/writer-attempt": suite(
    25,
    "#241 Writer 流的唯一接收者 同号回放收到 done 后允许延迟的 HTTP 正常结束，不抢先取消读者",
    "#241 Writer 流的唯一接收者 收到 done 后即使底层连接不主动结束也释放 reader"
  ),
  "web/auth-epoch": suite(13, "Auth epoch coordinator 拒绝与工作台不一致的轮次及畸形退出原因"),
  "web/auth-feature-api": suite(
    4,
    "Auth feature typed API 过期核对凭证也不能直接发送注销",
    "Auth feature typed API 工作台由原退出轮次跨消息端口续办，后续对账失败不再发送注销"
  ),
  "web/auth-components": suite(
    13,
    "Auth components 失联页提示未确认的保存并引导从托盘重开，不显示重试",
    "Auth components 换页恢复 session_expired 只显示对应的确认动作",
    "Auth components 换页恢复 legacy 只显示对应的确认动作"
  ),
  "web/auth-session-controller": suite(
    25,
    "Auth session controller 工作台失联先保全草稿再清空内存，禁止登录与注销",
    "Auth session controller 被动过期首次核验断线，换页后只核对登录 有效",
    "Auth session controller 被动过期首次核验断线，换页后只核对登录 失效",
    "Auth session controller 主动退出换页只续办原轮次",
    "Auth session controller 旧版退出中必须本人明确选择收回授权",
    "Auth session controller 同轮过期原因被替换时不能提交稳定态或注销",
    "Auth session controller 工作台失去原登录引用时，匿名 401 不能证明主动退出成功",
    "Auth session controller 被动过期的对账断线后只复核登录，不主动注销原委托"
  ),
  "scripts/batch-lifetime": suite(
    14,
    "一次停机只转发一次，独立进程组退出且保留现场 取消先到",
    "一次停机只转发一次，独立进程组退出且保留现场 断开先到",
    "中止两端的在途读帧，不能作为停止证明 桌面离线",
    "中止两端的在途读帧，不能作为停止证明 批次终止",
    "已停止桌面正常离开不打断另一端，只有两份确认可回收",
    "取消后已缓冲的下一帧也不能继续创作",
    "停止后不得从撤权核验进入创作",
    ...["start", "pause", "close", "resume"].map(
      (step) => "撤销创作不得拉起下一进程，已启动服务仍要关闭 " + step
    ),
    "浏览器退出一次，清理异常不能被取消吞掉",
    "真实双向 TLS 桌面收尾 正常确认",
    "真实双向 TLS 桌面收尾 未确认断开"
  ),
  "scripts/writer-observation": suite(
    52,
    "收到 200 并结束仍拒绝伪查回 用量大小写重复",
    "收到 200 并结束仍拒绝伪查回 重复用量",
    "争锁、暂停、重新生成和成功查回须为同章四请求三个操作",
    "计数相同也拒绝错误查回 只有三次",
    "计数相同也拒绝错误查回 换号",
    "计数相同也拒绝错误查回 错章",
    "计数相同也拒绝错误查回 第五次",
    "查回必须完整交付 流失败",
    "不同书、不同章、首次两请求同号和关闭前偷跑查回均无效",
    "原号短回放只接受同一请求同任务的 completed 与成功 done",
    "收到 200 并结束仍拒绝伪查回 流内失败",
    "收到 200 并结束仍拒绝伪查回 异章回复",
    "加载分批倒序交付时按 Worker 与 flow 核实第四次请求，不取最近的网络结果",
    "同章旧请求、进程或流不符、取消后才完成均无效",
    "同一微秒多条加载或完成、多个流指向同一结束点均拒绝",
    "页面先就绪后实收同号短回放 迟到",
    "页面先就绪后实收同号短回放 渲染进程取消",
    ...[
      "无分块结束符",
      "连接重置",
      "提前取消",
      "结束事件矛盾",
      "跟踪丢失",
      "缺失收尾",
      "网络错误",
      "策略阻断",
      "非取消",
      "缺字节",
      "重复帧",
      "截断帧",
      "无响应体",
      "重复答复",
      "同号重试",
      "迟到重试",
      "页面失败",
      "无终态"
    ].map((fault) => "拒绝不完整的同号查回并收回观测 " + fault)
  ),
  "scripts/workbench-stages": suite(
    33,
    "双桌面已安装后时钟跳出证书有效期，只核身取消未配对安装一次",
    "安装回执丢失也要核身取消，桌面拒绝或清理未确认均保留现场",
    "开始交付或正常回收即使丢失回执也不得再按未配对清理",
    "主动关停只接受 Next 的 143 和 API 的 0，信号中止和强退不能签收",
    "移除后的服务关停失败归属原服务，API 失败也要回收 Web",
    "已交付证书后报告写作机实际失败阶段，不回显其他输出",
    "每位作者在跨网关连续登录时独立计时，失败也扣减且不重试",
    "登录期间不积累未确认额度，同一作者不得并发发起",
    "原站保持生产，测试阶段只能使用本机协作与模拟渠道",
    "双作者均撤权并复核样书才切换，纯只读轮次不切换",
    "生产核验失败禁止创作 skip-b",
    "暂停时先停接再释放锁，正常退出后才重启并重新核验",
    "阶段故障不能签收，恢复生产前收回已启动进程 close1",
    "恢复时计数符合也须为已通过且生成结束，暂停时不得留在流式",
    "锁内等待整帧受限，销毁连接且不能吞掉后续帧 半帧",
    "锁内等待整帧受限，销毁连接且不能吞掉后续帧 断链"
  ),
  "scripts/session-cleanup": cleanup,
  ...integration,
  "scripts/required-matrix": suite(
    8,
    "两个平台都要求执行同号查回的网络结束与断流反例",
    "同名文件各有 30 条无关的成功冒烟也不能顶替真实 PG 组合",
    "仅豁免已列出的异平台对照，M06 双包或 Linux 双向验签未执行不能签收"
  ),
  "scripts/cross-machine-tls": tls,
  "scripts/native-workbench-reopen": suite(1, "普通开页复用来源，托盘重开等待旧网关退出并重新核验设备"),
  "scripts/native-mcp-contract": { ...contract, separate: dualInstall },
  "shared/unique-json": suite(
    2,
    "重复成员按解码后的对象内键名判断，文档处理顺序和原文标点不影响结果",
    "深层扩展字段不依赖调用栈且仍检查叶子"
  ),
  "llm/deepseek-provider": suite(
    26,
    "DeepSeekProvider streaming 回放限流仅承认有界、单义、完整的 UTF-8 拒绝回执",
    'DeepSeekProvider streaming 拒绝证据 "code":"other","\\u0063ode":"request_not_accepted" 只在明确的本地回放生效',
    'DeepSeekProvider streaming 拒绝证据 "code":"request_not_accepted","code":"other" 只在明确的本地回放生效',
    'DeepSeekProvider streaming 拒绝证据 "code":"request_not_accepted","code":"request_not_accepted" 只在明确的本地回放生效',
    'DeepSeekProvider streaming 拒绝证据 "code":"request_not_accepted" 只在明确的本地回放生效',
    "DeepSeekProvider streaming 任意嵌套层的转义等价字段不能被顺序或分片掩盖，正文中的冒号和引号不参与计数",
    "DeepSeekProvider streaming 保持 JSON 数字语义，独立对象允许同名，单个对象内不允许折叠计数"
  ),
  "llm/local-provider": suite(
    40,
    "真实回环连接 按任务设置结构化输出，忽略思考字段，用量与结束选择同帧或分帧均只记一次",
    "真实回环连接 拒绝重复用量",
    "真实回环连接 拒绝重复计数",
    "本机候选只走已登记的零价尝试 先登记后生成，断流留待核，旧库拒绝时不发请求"
  ),
  "scripts/native-independent": suite(
    72,
    "不能用待批替换现有委托，也不按其他作品或通用申请试探",
    ...["context", "project_list", "project_show"].map(
      (entry) => "核对待批期间换发，不能把原调用转给后来加入的委托 " + entry
    ),
    ...["status", "project_list"].map(
      (entry) => "同一调用只核对一次同书待批，显式委托不探测其他申请 " + entry
    ),
    ...["status", "project_show", "project_list", "project_search", "CLI", "托盘"].map(
      (entry) => "原助手申请指定作品后关闭，批准后由新入口直接恢复 " + entry
    ),
    ...["错书", "错委托", "断线", "撤销", "待批", "新批准后迟到拒绝"].map(
      (mode) => "按申请恢复必须在线核实绑定 " + mode
    ),
    "通用申请不能自动试探，撤下选书索引的待查委托不能恢复",
    "v3 按书和按委托生成同一业务命令，只有作品详情保留作品编号",
    "卸载旧版中断的委托不新建创建锁文件",
    "慢一天时取材交付前再次核实原授权与范围 撤权",
    "慢一天时取材交付前再次核实原授权与范围 断线",
    "慢一天时取材交付前再次核实原授权与范围 截止",
    "慢一天时取材交付前再次核实原授权与范围 换依据",
    "慢一天时取材交付前再次核实原授权与范围 延期",
    "慢一天时取材交付前再次核实原授权与范围 新委托",
    "回执送达后复核断线，保留原号且不能跨委托结清",
    "回执送达后复核撤权，保留原号且不能跨委托结清",
    "回执送达后复核换范围，保留原号且不能跨委托结清",
    "回执送达后复核新委托，保留原号且不能跨委托结清",
    "复核期间另一进程已确认延长，迟到的失权响应不能删除新凭据",
    "MCP 拼接待查操作时拒绝旧截止的过时状态",
    "MCP 拼接待查操作时拒绝旧待批的过时状态",
    "MCP 拼接待查操作时拒绝换发的过时状态",
    "1970 年前的本机时间不影响建立和读取委托",
    "创建失败只清理当前尝试，不能清除已有同号凭据",
    "中断的创建可回收，跳时和并行清理不会擦除仍在创建的委托",
    "同书换发后 CLI、MCP 和管理窗口一致，仅退出失效委托 原先",
    "同书换发后 CLI、MCP 和管理窗口一致，仅退出失效委托 反序",
    "客户端偏移 310000 和跳时不改变写作机确认的待批与授权",
    "客户端偏移 -86400000 和跳时不改变写作机确认的待批与授权",
    "客户端偏移 172800000 和跳时不改变写作机确认的待批与授权",
    "同一设备按书复核 断线，不按本机创建顺序猜测",
    "同一设备按书复核 同书两份有效，不按本机创建顺序猜测",
    "同一设备按书复核 换发，不按本机创建顺序猜测",
    "同一设备按书复核 待查，不按本机创建顺序猜测",
    "v3 仅列在线确认的同名书，失效的原授权和第三本书均不可读",
    "核对第二本期间首本退出，书目不交付旧快照",
    "核对第二本期间首本更换，书目不交付旧快照",
    "核对第二本期间首本延长，书目不交付旧快照",
    "同一委托按意图隔离未明写入，跨进程可独立查回，另一委托不可代查或重投",
    "旧进程清理不能删除新入口的有效凭据",
    "从系统存储读取期间已退出，不能把迟到的凭据交给调用方",
    "登录写入系统存储期间切换入口，迟到的写入可回收",
    "分次协作按服务端最新截止复核，不能重放旧状态",
    "独立核验后发生退出，不交付旧状态或唤起提醒",
    "独立核验后发生到期，不交付旧状态或唤起提醒",
    "独立核验后发生网页延长，不交付旧状态或唤起提醒"
  ),
  "scripts/cross-machine": suite(
    38,
    "批次执行器包含真实租约且只留指定浏览器依赖，不能从来宾加载可选摘要扩展",
    "各端时区和墙钟独立，偏移与跳时不影响验收资格，缺失或损坏的样本仍失败",
    "双向公开样本只接收可签发窗口内的完整 UTC 毫秒",
    "桌面回收和各批次等待不依赖墙钟",
    "证书协商结束后两桌面按原始标识独立生成同名样书，拒绝附带对方稿件",
    "交付前按 Windows 实际读钟等待生效，拒绝过期、无效或超限证书",
    "断线和单侧确认都不能作为双桌面停止的证据",
    "本机批次按开始计轮，拒绝重放、倒退、超出 8 轮或满 8 小时的请求",
    "两端证据绑定具体租户、作者、包和申请，额外设备或未停止时不得自动回收"
  ),
  "shared/cli-creation-period": suite(
    3,
    "周期严格二选一，不从空对象推断新版默认值",
    "换时区表示同一时刻不算延长",
    "授权输入换算 UTC 后仍须能写入和按四位年份回读"
  ),
  "web/cli-grant-editor": suite(8, "浏览器比写作机快一天，仍按本地时区提交自定义截止供写作机裁决")
};
const db = {
  "db-integration/web-writer-pause-e2e": suite(
    3,
    "锁等待超时、桌面断链与伪预览均释放本轮事务且不启动取消",
    "锁内 SIGTERM，解锁后正常退出，重启只读暂停并按原号查回 保持连接",
    "锁内 SIGTERM，解锁后正常退出，重启只读暂停并按原号查回 预览后断开"
  ),
  "db-integration/cli-contributions": suite(
    15,
    "#406 外部助手交回与回执 #414 真实写入已提交才断开，独立进程只查询，不补交或修改历史",
    "#406 外部助手交回与回执 #414 核对期间授权到期，不能披露是否有回执，原记录存在 true",
    "#406 外部助手交回与回执 #414 核对期间授权到期，不能披露是否有回执，原记录存在 false"
  ),
  "db-integration/origin-login": suite(
    3,
    "认证失败不签发会话，来源、体积和频控均先于凭据消费",
    "邀请只消费一次，重装 API 后由指定本人发码，退出用原站密码登录",
    "存量激活绑定指定账号和空间，错用途、过期、重放与重复签发均失败"
  ),
  "db-integration/origin-session-keys": suite(
    3,
    "原站仅持久化摘要；存储键不能登录或撤权，原 Cookie 退出撤销原授权",
    "显式退出只撤销原登录的八小时委托，即使登录行已经自然清理",
    "旧原站与跨机键同表升级，保留原登录期限及委托，非空回退失败且空表可升降升"
  ),
  "db-integration/author-setup": suite(1, "仅指定原站本人可签发，双击只交付一次，补发失效且已设密不可覆盖"),
  "db-integration/web-author": suite(1, "工作台登录只消费本设备归属的一次性设置码，换号并可重新登录"),
  "db-integration/web-workbench": suite(
    7,
    "工作台跨页退出与原登录八小时委托的 MCP 取材 通道完好未受理",
    "工作台跨页退出与原登录八小时委托的 MCP 取材 通道完好已执行",
    "工作台跨页退出与原登录八小时委托的 MCP 取材 未送达",
    "工作台跨页退出与原登录八小时委托的 MCP 取材 回执丢失",
    "工作台跨页退出与原登录八小时委托的 MCP 取材 自然过期",
    "工作台编辑与原站差分，真实租约冲突跨 Worker 仍为 423",
    "分段验收在同一设备重登，生产额度拒绝、模拟争锁、恢复生产后仍拒绝"
  ),
  "db-integration/cli-independent": suite(1, "从仓库外启动新进程跨密钥环重启、真实交稿和退出"),
  "db-integration/cli-creation-period": suite(
    1,
    "八小时创作委托跨进程读取，网页过期保留，主动撤权失效，错租户拒绝"
  ),
  "db-integration/gateway-attempts": suite(
    21,
    "未受理后只重试一次，跨时段按物理调用锁价，重建连接、更换价格和重复调用不改变原账",
    "裸限流保留待核，重连不再外发",
    "矛盾拒绝保留待核，重连不再外发",
    "反序拒绝保留待核，重连不再外发",
    "矛盾用量保留待核，重连不再外发",
    "反序用量保留待核，重连不再外发",
    "default保留待核，重连不再外发",
    "injected保留待核，重连不再外发",
    "wrapper保留待核，重连不再外发",
    "并发争用同一请求只允许一方派发，明确未受理最多两次",
    "已产生响应但结算事务失败，流水、双月累计回滚且原登记待核",
    "独立进程收到首字前崩溃，只凭逻辑请求 ID 可找回待核调用且不得重发"
  ),
  "db-integration/cli-activity-locks": suite(
    21,
    "project 事务在授权到期前开始，等到持锁时已过期便不能延长",
    "原登录行在授权行之后等待，锁后必须再取当前时间",
    "project 撤权先提交，排队的旧活动不可延时",
    "数据库单独写入 contribution 等待原登录时过期，行策略拒绝迟到结果",
    "角色不能绕过专用过程延长截止、伪造初值或更改授权范围",
    "自定义微秒截止按回读值并发延期 custom",
    "自定义微秒截止按回读值并发延期 extended",
    "自定义微秒截止按回读值并发延期 existing",
    "锁等待中存量授权只变化一微秒，回读毫秒未变也不能覆盖",
    "跨时区与纳秒输入先向下取毫秒，禁止错租户和旧预期，重试回放原截止",
    "八小时授权延长等待行锁后重新核对 expire",
    "八小时授权延长等待行锁后重新核对 revoke",
    "八小时授权延长等待行锁后重新核对 compete"
  ),
  "db-integration/cli-collaboration": suite(
    3,
    "单书按原截止结束，作者显式延长 false，旧书目和提醒不可续期",
    "单书按原截止结束，作者显式延长 true，旧书目和提醒不可续期",
    "同一设备保持写作超过两小时，另一登录不能保活，原登录结束立即失效"
  ),
  "db-integration/handwritten-draft": suite(
    17,
    "作者从空白手写与续写 仅本人明确请求才返回工作稿资格，兼容采纳读取，不修改章节和事件",
    "作者从空白手写与续写 只开页面不写，重启服务回读换行和空稿，明确丢弃才变成无稿",
    "旧式直写与工作稿隔离 DRAFTING 已终结"
  ),
  "db-integration/draft-adoption": suite(
    26,
    "按码点只替换钥匙，保留原稿和建议。同键重放及重登不增加采纳、用量或编辑版本",
    "按需在同一快照读取本章最近采纳，重登只取关联，不能拼入读取中途采纳的新版"
  ),
  "db-integration/cli-shared-v3": suite(
    2,
    "工作台不依赖委托，只认同一设备和指纹的有效作者",
    "同名书分租户，网页只可批准本设备归属，跨连接共用同一授权，撤权后拒绝"
  ),
  "db-integration/cli-devices": suite(
    8,
    "交错操作，另一窗口为 codex，同名跨作者，原稿和倒序交回各归原书",
    "交错操作，另一窗口为 antigravity，同名跨作者，原稿和倒序交回各归原书",
    "仅有公开码、设备、别处的证明、非原入口或旧路由都不能取得授权",
    "同一 Codex 委托逐轮声明，旧回执不改签，撤权优先于重放"
  )
};

// 普通 CI 没有两份未配对的 Windows 安装。仅独立 m06 报告可以签收双包契约，真实宿主另验。
export const matrices = {
  unit,
  integration,
  db,
  windows: {
    "scripts/cross-machine-tls": { ...tls, separate: linuxHandshake },
    "scripts/session-cleanup": cleanup,
    "scripts/writer-observation": unit["scripts/writer-observation"]
  },
  m06: { "scripts/native-mcp-contract": contract }
} satisfies Record<string, Record<string, RequiredSuite>>;
