/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：换序、漏跑、重名和条件跳过不能替代单测、集成、双包与 PostgreSQL 的必测证据。
 */
import { expect, it } from "vitest";
import { matrices, type RequiredSuite } from "../../scripts/native-check/required-cases.ts";
import { profile, requireMatrix } from "../../scripts/native-check/required-matrix.ts";

function result(target: keyof typeof matrices) {
  const suites: Record<string, RequiredSuite> = matrices[target];
  return {
    success: true,
    testResults: Object.entries(suites).map(([file, suite], index) => {
      const path = "tests/" + file + ".test.ts";
      return {
        name: index % 2 ? "/checkout/" + path : "C:\\checkout\\" + path.replaceAll("/", "\\"),
        status: "passed",
        assertionResults: Array.from({ length: suite.minimum }, (_, i) => ({
          fullName: suite.names[i] ?? "other-" + String(i),
          status: "passed"
        }))
      };
    })
  };
}

it.each(profile.options)("校验 %s 的完整用例和文件身份，不按顺序或计数推断通过", (target) => {
  const value = result(target);
  const check = () => requireMatrix(value, target);
  expect(check()).toEqual([]);
  value.testResults.reverse();
  for (const row of value.testResults) {
    row.assertionResults.reverse();
    expect(check()).toEqual([]);
    const essential = row.assertionResults.at(-1);
    if (!essential) throw Error("空用例清单");
    const original = essential.fullName;
    essential.fullName = "普通冒烟";
    expect(check).toThrow(/关键用例/);
    essential.fullName = original;
    row.assertionResults.push({ ...essential });
    expect(check).toThrow(/重复/);
    row.assertionResults.pop();
    for (const status of ["todo", "skipped", "pending", "failed"]) {
      row.assertionResults.push({ fullName: "额外测试", status });
      expect(check).toThrow(/未执行/);
      row.assertionResults.pop();
    }
  }
  const missing = value.testResults.pop();
  if (!missing) throw Error("空矩阵");
  expect(check).toThrow(/文件/);
  value.testResults.push(missing, { ...missing, name: missing.name.replaceAll("\\", "/") });
  expect(check).toThrow(/重复/);
  value.testResults.pop();
  missing.status = "failed";
  expect(check).toThrow();
  missing.status = "passed";
  value.success = false;
  expect(check).toThrow();
});

it("同名文件各有 30 条无关的成功冒烟也不能顶替真实 PG 组合", () => {
  const fake = result("db");
  for (const file of fake.testResults)
    file.assertionResults = Array.from({ length: 30 }, (_, i) => ({
      fullName: "smoke " + String(i),
      status: "passed"
    }));
  expect(() => requireMatrix(fake)).toThrow(/关键用例/);
  expect(() => requireMatrix(result("integration"), "unit")).toThrow();
});

it.each([
  ["unit", "managed-service-host", "停用维护 原件读完现场重新忙碌，不能提交回退再报错"],
  ["unit", "controller-channel", "受管启动时限 stage 单次问答 31000 毫秒，过期答复不写出"],
  ["unit", "lab-admission", "受管启动时限，执行端领取后首次核验 12 秒后等待 19 秒"],
  [
    "unit",
    "managed-service-pairing",
    "仅开放本轮的本机登记入口 受管启动时限，监听后核验允许才决定登记可用性"
  ],
  ["unit", "managed-service-pipe", "受管启动时限，准备端等待超过普通窗口仍可交付一次"],
  ["unit", "managed-service-wire", "受管启动时限 首问 12 秒和建库 19 秒，实际转送和账本按原请求判定"],
  ["unit", "web/cli-grant-recheck", "失联或查询失败时标为待核实，重连或再次聚焦可恢复"],
  ["unit", "web/cli-grant-switch", "历史书目核对只调用 v3 只读列表，不上报活动或续签"],
  ["db", "db-integration/cli-grant-instant", "单书首发偏移纳秒，同号等价截止重放原快照，异参冲突"],
  ["db", "db-integration/cli-logout-period", "原登录自然到期后，八小时独立委托只结束本书并只认原号回执"],
  ["unit", "managed-pair", "桌面预检逐帧核验原号并拒绝截断、串轮和回放"],
  ["windows", "managed-scheduler", "控制帧独占封存并拒绝占用、错序、混放、链接及重复发布"],
  ["windows", "managed-scheduler", "正式管道仅收一个许可字节，管理端丢失或重复写时均通知停止"],
  ["windows", "managed-scheduler", "用 Windows PowerShell 解析任务调度程序，拒绝非专用服务身份"],
  ["windows", "managed-scheduler", "用 Windows PowerShell 解析双包收件程序，拒绝非专用服务身份"],
  [
    "windows",
    "managed-service-entry-binding",
    "同一旧封存和授权摘要可复核停用、受限接收及回退读回，禁止把未启用当作服务"
  ],
  ["unit", "managed-writer", "164 受管写作机 等待就绪耗尽原许可，迟到答复不得记为运行中或签回成功"],
  ["unit", "managed-writer", "164 受管写作机 第 stage 阶段第 4 次等待中换件，不能确认选版或启动"],
  ["unit", "managed-writer", "164 受管写作机 第 start 阶段第 3 次等待中换件，不能确认选版或启动"],
  ["unit", "managed-pair", "停机消息丢失时，迟到首次交付 reserve 不得生效或复用已结束的应答"],
  ["unit", "managed-pair", "收到 publish 当次挑战时独立进程刚停用，不等待轮询也不能交付"],
  ["unit", "managed-writer", "164 受管写作机 已取得 open 答复但在账本写锁内过期，禁止写入"],
  ["unit", "managed-writer", "164 受管写作机 停后 opened 必须绑定准备时的历史，旧挑战及已核实扣次不得降级"],
  ["unit", "managed-writer", "164 受管写作机 驱动中止未确认，账本停止仍然生效但同号重试不得签收"],
  ["unit", "controller-channel", "开批挑战 half-closed 不能取得错误的答复或终态"],
  ["unit", "controller-channel", "本地原件尾部挂起时 early-publish 会关闭文件且不交出尾块"],
  ["unit", "managed-service-wire-format", "网络原件 closed 不得交出末块供发布"],
  [
    "unit",
    "managed-service-wire",
    "受管入口逐次核对写入 控制队列在 publish 挑战发出后停用，不靠另送停机阻止落盘"
  ],
  ["unit", "managed-service-wire", "受管入口逐次核对写入 收件中另连停机，只签发原号当次决定，不发布残卷"],
  ["unit", "managed-service-wire", "受管入口逐次核对写入 reused 停机回执只证本次、原检查点与实际扣次"],
  ["unit", "managed-service-receipt", "164 本机封存 受管收件 fresh 缺少发布复核或未取得许可均不得签收"],
  ["unit", "managed-service-receipt", "164 本机封存 受管收件 cached 缺少发布复核或未取得许可均不得签收"],
  ["unit", "controller-channel", "收件 last 写回调未到时断开要退出，合法下一帧不能丢"],
  ["unit", "controller-channel", "收件 publish 的耗时按每次问答三十秒和传送总时限分别核对"],
  ["unit", "managed-service-wire-format", "转送尾块未回调时收到 close，断开立即拒绝且保留正常下一帧"],
  ["unit", "managed-service-wire", "受管入口逐次核对写入 转送端复核停顿三十秒不转发过期的 receive 挑战"],
  ["unit", "managed-service-entry", "本机受管传送 真实内核 UID 校验、半关闭、预扣和原号查回，重入不重扣"],
  ["unit", "managed-service-entry", "控制端原清单没附阶段确认、换签、代次变化或撤销均不能触发任务"],
  ["unit", "controller-channel", "非交互 stop 回执随 EOF 先于写端完成到达，仍可完整读回"],
  ["unit", "managed-service-wire-format", "转送尾块未回调时收到 partial-eof，断开立即拒绝且保留正常下一帧"],
  ["unit", "managed-service-wire-format", "转送尾块未回调时收到 over-limit，断开立即拒绝且保留正常下一帧"],
  ["unit", "managed-pair", "另一进程停机时取消 open 的等待，尚未送达的请求不生效"],
  ["unit", "managed-pair", "开批生效后 open-lost，未预扣也停止该批，重开不重投"],
  ["unit", "managed-pair", "选版中断 writer-stage-lost 只停一次并等桌面退出，重开不重投"],
  ["unit", "managed-pair", "选版中断 desktop-stage-lost 只停一次并等桌面退出，重开不重投"],
  ["unit", "managed-pair", "真实驱动停用后以本次回执核实停止，不再请求普通快照"],
  ["unit", "long-story-acceptance", "引文和摘要正确仍拦截知情极性"],
  ["unit", "long-story-scope", "各书独立召回与冻结，跨书批准和旧版候选无效"],
  ["db", "fog-harbor", "雾港双书 跨租户同名先乙后甲"],
  ["unit", "long-story-acceptance", "第 6 次改稿关系写反，不进入下一次审核"],
  ["unit", "managed-pair", "固定双任务 collect-lost 逐账号核对交付和清理，失败不能重发"],
  [
    "unit",
    "managed-service-host",
    "164 固定管理端组合 同一受管入口用真实套接字验签查账与原号停机，释放锁且不建库"
  ],
  ["unit", "managed-service-runner", "登记核验中旧启动意图被替换，不能签回就绪"],
  ["unit", "managed-service-wire-format", "收存结果不能替代 check 回执"],
  ["unit", "controller-channel", "控制端 early 响应不完整或错序不返回首份结果"],
  ["unit", "managed-service-wire", "控制端经逐帧转送与本机套接字结算，末次回执丢失后只读原号和新状态"],
  [
    "unit",
    "managed-service-wire",
    "两端独立目录仅经固定入口完成首轮准备与结算，查回和双端回执均不能替代新状态"
  ],
  [
    "unit",
    "managed-service-wire",
    "写作机只读状态签名 签名覆盖完整状态，字段顺序不影响核验，篡改剩余窗口、停用或漏字段均拒绝"
  ],
  ["unit", "managed-pair", "跨机控制端 lost-finish 仅首派并行启动，恢复只核原号与清理证据"],
  ["unit", "managed-pair", "持久调度重开后只读结算原号，不能再次预扣或派发"],
  ["unit", "managed-pair", "控制端在途 stop-unreachable 停止原号且不重发或代签清理"],
  ["unit", "managed-pair", "控制端在途 stop-diverged 停止原号且不重发或代签清理"],
  ["unit", "managed-pair", "收尾 collect 已完成但回包前停调度，优先停机且不多做清理"],
  ["windows", "managed-desktop", "等待签名复核时受管交叉包损坏，receipt 不能交付或启动"],
  ["unit", "managed-service-pipe", "普通子进程经真实私有管道封存到隔离目录并正常退出，原件逐字节核对"],
  ["unit", "managed-service-pipe-io", "独立准备端拒绝 抢先回收，不能靠受管端预检替代"]
] as const)("无人值守回归 %s / %s / %s 缺文件、跳过或换名都不可签收", (target, file, name) => {
  const report = result(target);
  const belongs = (row: { name: string }) => row.name.replaceAll("\\", "/").endsWith("/" + file + ".test.ts");
  expect(() =>
    requireMatrix({ ...report, testResults: report.testResults.filter((r) => !belongs(r)) }, target)
  ).toThrow(/文件/);
  const item = report.testResults.find(belongs)?.assertionResults.find((t) => t.fullName === name);
  if (!item) throw Error("缺少必测反例");
  item.status = "skipped";
  expect(() => requireMatrix(report, target)).toThrow(/未执行/);
  item.status = "passed";
  item.fullName = "只检查首页";
  expect(() => requireMatrix(report, target)).toThrow(/关键用例/);
});

it("两个平台都要求执行同号查回的网络结束与断流反例", () => {
  for (const profile of ["unit", "windows"] as const) {
    const report = result(profile);
    const row = report.testResults.find((f) => f.name.endsWith("writer-observation.test.ts"));
    for (const fault of ["渲染进程取消", "无分块结束符", "提前取消", "结束事件矛盾", "同号重试"]) {
      const test = row?.assertionResults.find((t) => t.fullName.endsWith(" " + fault));
      if (!test) throw Error("缺少同号查回必测项 " + fault);
      test.status = "skipped";
      expect(() => requireMatrix(report, profile)).toThrow(/未执行/);
      test.status = "passed";
      const name = test.fullName;
      test.fullName = "其他冒烟";
      expect(() => requireMatrix(report, profile)).toThrow(/关键用例/);
      test.fullName = name;
    }
  }
});

it("Linux 必测覆盖受管入口、全周期和长篇评分，不能用 Windows 调度专项抵扣", () => {
  const evidence: Record<string, number> = {
    "scripts/lab-admission": 46,
    "scripts/lab-ledger": 18,
    "scripts/managed-linux-identity": 10,
    "scripts/managed-linux-inspect": 20,
    "scripts/managed-service-approval": 27,
    "scripts/managed-service-entry-policy": 5,
    "scripts/managed-service-entry": 8,
    "scripts/managed-service-pairing": 9,
    "scripts/managed-service-receipt": 44,
    "scripts/managed-service-registry": 22,
    "scripts/managed-service-round": 15,
    "scripts/managed-service-transfer-expiry": 23,
    "scripts/managed-service-transfer-policy": 49,
    "scripts/managed-service-transfer": 23,
    "scripts/managed-service-unit": 11,
    "scripts/managed-site-linux": 2,
    "scripts/managed-site-lock": 3,
    "scripts/managed-site": 22,
    "scripts/managed-writer-capacity": 13,
    "scripts/managed-writer": 77,
    "core/long-story": 6,
    "core/long-story-scope": 5,
    "core/long-story-acceptance": 25,
    "scripts/managed-pair": 101,
    "scripts/native-auth-recovery": 3,
    "scripts/native-package": 29,
    "scripts/native-mcp-hosts": 3,
    "web/cli-grant-recheck": 24,
    "scripts/managed-writer-space": 5,
    "scripts/managed-writer-volume": 12,
    "scripts/managed-service-registry-lock": 13,
    "scripts/managed-writer-archive": 10,
    "scripts/required-matrix": 75,
    "scripts/managed-service-host": 25,
    "scripts/managed-service-pipe": 73,
    "scripts/managed-service-runner": 51,
    "scripts/controller-channel": 47,
    "scripts/managed-service-wire-format": 46,
    "scripts/managed-service-wire": 72
  };
  const suites: Record<string, RequiredSuite> = matrices.unit;
  for (const [file, count] of Object.entries(evidence)) {
    const suite = suites[file];
    expect(suite?.minimum, file).toBeGreaterThanOrEqual(count);
    expect(suite?.names.length, file).toBeGreaterThan(0);
    expect(suite?.separate, file).toBeUndefined();
    expect(new Set(suite?.names).size, file).toBe(suite?.names.length);
    expect(suite?.names.length, file).toBe(count);
  }
  expect(suites["scripts/managed-scheduler"]).toBeUndefined();
  expect(matrices.windows["scripts/managed-scheduler"].minimum).toBeGreaterThanOrEqual(24);
});

it("仅豁免已列出的异平台对照，M06 双包或 Linux 双向验签未执行不能签收", () => {
  const full = result("unit");
  const skipped: string[] = [];
  for (const row of full.testResults) {
    for (const test of row.assertionResults) {
      if (test.fullName.startsWith("M06 两个未配对") || test.fullName.startsWith("双向验签拒绝")) {
        test.status = "skipped";
        skipped.push(test.fullName);
      }
    }
  }
  expect(skipped).toHaveLength(2);
  expect(() => requireMatrix(full, "unit")).toThrow(/未执行/);
  expect(() => requireMatrix(full, "m06")).toThrow(/未执行/);
  const windows = result("windows");
  for (const row of windows.testResults)
    for (const test of row.assertionResults)
      if (test.fullName.startsWith("双向验签拒绝")) test.status = "skipped";
  expect(requireMatrix(windows, "windows")).toEqual(skipped.filter((name) => name.startsWith("双向")));
  for (const file of full.testResults)
    for (const test of file.assertionResults) if (test.fullName.startsWith("双向")) test.status = "passed";
  expect(requireMatrix(full, "unit")).toEqual(skipped.filter((name) => name.startsWith("M06")));
  expect(() => requireMatrix(full, "m06")).toThrow(/未执行/);
});
