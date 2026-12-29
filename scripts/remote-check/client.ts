/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在仓库外启动已登记的原生程序。拒绝错主机，核对取稿、查回、撤权与写入失联。
 */

import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  createUuidV7,
  CliPairCodeSchema,
  CliContextSchema,
  CliContributionReceiptSchema,
  SshPublicKeySchema,
  SshTargetSchema,
  type SshTarget
} from "@narrative-maestro/shared";
import { readRegistration } from "../native/files.ts";
import { assistant, encode, receipt, setup, type Registration } from "../native/package.ts";
import { knownHost, sshProgram, sshArgs, sshEnvironment } from "../native/ssh.ts";
import { clean, runChild, win } from "../native-check/process.ts";
import {
  check,
  lostOperation,
  retainedOperation,
  secondQuestion,
  original,
  question,
  suggestion,
  unknown,
  writerName
} from "./scenario.ts";

export interface Seat {
  cwd: string;
  root: string;
  credentials: string;
  deviceId: string;
  row: Registration;
  key: string;
}
export async function prepareSeat(temp: string, distribution: string): Promise<Seat> {
  const root = join(temp, "作者 工具"),
    cwd = join(temp, "示例 作品");
  mkdirSync(cwd);
  writeFileSync(join(cwd, win ? "ssh.exe" : "ssh"), "不是系统程序", { mode: 0o700 });
  const selected = String(assistant.options.indexOf("antigravity") + 1);
  await runChild({
    cwd,
    exe: join(distribution, setup),
    input: ["1", root, selected, "", "YES", ""].join("\n")
  });
  const row = readRegistration(root);
  check(row && !row.entry.target && row.entry.assistant === "antigravity", "安装离线入口");
  const deviceId = createUuidV7();
  const credentials = join(root, "devices", deviceId);
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  const sshKeygen = join(dirname(sshProgram()), win ? "ssh-keygen.exe" : "ssh-keygen");
  if (win) {
    // 只查本机版本。分别记录缺少系统目录的旧环境与正式程序所用的最小环境。
    const env = sshEnvironment();
    const before = { ...env };
    delete before["ProgramData"];
    const probe = (vars: NodeJS.ProcessEnv) =>
      spawnSync(sshProgram(), ["-V"], { cwd: credentials, env: vars, encoding: "utf8", timeout: 10000 });
    const old = probe(before);
    const current = probe(env);
    const version = /OpenSSH_for_Windows_[0-9.p]+/u.exec(current.stderr + current.stdout)?.[0];
    check(current.status === 0 && version, "系统 OpenSSH 初始化失败");
    console.log(
      "系统 OpenSSH",
      version,
      "缺少 ProgramData 时状态",
      old.status,
      "正式环境状态",
      current.status
    );
  }
  execFileSync(sshKeygen, ["-q", "-t", "ed25519", "-N", "", "-C", "nm-test", "-f", "identity"], {
    cwd: credentials,
    stdio: "ignore",
    timeout: 20000,
    env: sshEnvironment()
  });
  const key = SshPublicKeySchema.parse(
    readFileSync(join(credentials, "identity.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ")
  );
  return { cwd, root, credentials, deviceId, row, key };
}

// 管理员预设只在临时用户目录内发生，不使用或改写个人 known_hosts。
function pin(seat: Seat, hostKey: string, port: number): SshTarget {
  const target = SshTargetSchema.parse({
    kind: "ssh",
    host: "127.0.0.1",
    port,
    account: "nm-writer",
    name: writerName,
    device_id: seat.deviceId,
    host_key: hostKey
  });
  const row = { ...seat.row, entry: { ...seat.row.entry, target } };
  writeFileSync(join(seat.credentials, "known_hosts"), knownHost(target), { mode: 0o600 });
  writeFileSync(join(seat.root, receipt), encode(row), { mode: 0o600 });
  return target;
}

const failure = z.strictObject({ error_code: z.string() });
export async function verifyHost(seat: Seat, hostKey: string, port: number): Promise<SshTarget> {
  const {
    cwd,
    row: { path: exe }
  } = seat;
  check(hostKey !== seat.key, "临时主机身份");
  pin(seat, seat.key, port);
  const refused = await runChild({ cwd, exe, args: ["connect", "--jsonl"], status: 1 });
  check(failure.parse(JSON.parse(refused)).error_code === "system.dependency_unavailable", "错指纹拒绝");
  const target = pin(seat, hostKey, port);
  const output = await runChild({ cwd, exe, args: ["doctor"] });
  check(
    output.includes(writerName) && output.includes("没有建立连接") && !output.includes(hostKey),
    "离线诊断"
  );
  return target;
}

// 只在本测试创建并验证主机身份的回环来宾，检查固定入口拒绝命令和文件子系统。
export function refusedChannels(seat: Seat, target: SshTarget): void {
  check(target.host === "127.0.0.1", "隔离验收目标");
  const options = {
    cwd: seat.credentials,
    env: sshEnvironment(),
    input: "",
    timeout: 35000,
    windowsHide: true,
    encoding: "utf8"
  } as const;
  // 请求只指向本次来宾自己的回环丢弃端口，不建立监听器。连接失败或服务未启动均不能算作限制生效。
  const refused = spawnSync(
    sshProgram(),
    ["-o", "LogLevel=INFO", "-W", "127.0.0.1:9", ...sshArgs(target)],
    options
  );
  check(
    refused.status === 255 && !refused.stdout && refused.stderr.includes("administratively prohibited"),
    "转发未获得明确拒绝，状态 " + String(refused.status)
  );
  for (const subsystem of [false, true]) {
    const result = spawnSync(
      sshProgram(),
      [...(subsystem ? ["-s"] : []), ...sshArgs(target), subsystem ? "sftp" : "true"],
      // OpenSSH session.c 对子系统忽略标准错误。仅发 SFTP 版本协商，必须无应答且以固定入口的状态退出。
      subsystem ? { ...options, input: Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]) } : options
    );
    check(
      result.status === 1 &&
        !result.stdout &&
        (subsystem ? !result.stderr : result.stderr.includes("专用写作入口未接受此连接")),
      (subsystem ? "文件子系统" : "附加命令") + "拒绝结果不符，状态 " + String(result.status)
    );
  }
}
// 外层也要保留内层失败的固定步骤，不将协议、样书或进程的原始异常传出。
class SessionCheckFailed extends Error {}
type Trial =
  | { mode: "revoke" }
  | { mode: "disconnect"; during: (received: () => Promise<void>) => Promise<void> }
  | { mode: "remove"; wait: (event: "KEYGONE" | "REMOVED") => Promise<void>; received: () => Promise<void> };
export async function session(seat: Seat, trial: Trial): Promise<void> {
  const disconnect = trial.mode === "disconnect",
    removing = trial.mode === "remove";
  const {
    cwd,
    row: { path }
  } = seat;
  const child = spawn(path, ["connect", "--jsonl"], {
    cwd,
    env: clean(cwd),
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: trial.mode === "revoke" ? 160000 : 420000,
    killSignal: "SIGKILL"
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      resolve(null);
    });
    child.once("close", resolve);
  });
  let diagnostics = "";
  child.stderr.on("data", (b: Buffer) => {
    diagnostics += b.toString();
    if (diagnostics.length > 4096) child.kill("SIGKILL");
  });
  child.stdin.on("error", () => {
    child.kill("SIGKILL");
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let step = "配对";
  const read = async (cmd?: object): Promise<unknown> => {
    if (cmd) child.stdin.write(JSON.stringify(cmd) + "\n");
    const next = await output.next();
    if (next.done || /proof|secret|authorization|PRIVATE KEY/iu.test(next.value))
      throw new Error("无有效应答");
    return JSON.parse(next.value) as unknown;
  };
  try {
    const pair = z.strictObject({ pair_code: CliPairCodeSchema }).parse(await read());
    step = "确认范围";
    z.object({ state: z.literal("pending") }).parse(await read({ op: "status" }));
    const active = z
      .object({
        scope: z.literal("project"),
        basis_id: z.uuid(),
        binding: z.object({
          assistant: z.literal("antigravity"),
          mode: z.literal("foreground")
        })
      })
      .parse(await read({ op: "status" }));
    step = "取材";
    if (trial.mode === "remove") await trial.wait("KEYGONE");
    const context = CliContextSchema.parse(await read({ op: "context" }));
    check(
      context.basis_id === active.basis_id &&
        context.materials[0]?.text === original &&
        context.question === (removing ? secondQuestion : question),
      step
    );
    if (trial.mode === "disconnect") {
      step = "移除另一台";
      // 另一前台必须先收到经状态复核的真实回执。用幸存设备的独立读取向来宾确认，
      // 不让正式移除与回执之后的状态请求抢跑。
      await trial.during(async () => {
        const live = CliContextSchema.parse(await read({ op: "context" }));
        check(live.basis_id === context.basis_id && live.question === question, "回执送达后确认移除");
      });
      step = "另一设备仍能读它原来的书";
      const after = CliContextSchema.parse(await read({ op: "context" }));
      check(
        after.basis_id === context.basis_id &&
          after.question === question &&
          after.materials[0]?.text === original,
        step
      );
      console.log("另一设备的原连接、原书和原授权继续有效");
    }
    step = "交稿";
    const operation_id = disconnect ? lostOperation : removing ? retainedOperation : createUuidV7();
    const start = Date.now();
    const response = await read({
      op: "submit",
      operation_id,
      basis_id: active.basis_id,
      kind: "discussion",
      text: disconnect ? unknown : suggestion
    });
    if (trial.mode === "remove") {
      step = "仅删公钥仍可写入";
      const record = CliContributionReceiptSchema.parse(response);
      check(
        record.operation_id === retainedOperation &&
          record.basis_id === active.basis_id &&
          record.executor === "antigravity",
        step
      );
      await trial.received();
      await trial.wait("REMOVED");
      step = "设备移除后空闲连接仍未断开";
      check(failure.parse(await read()).error_code === "system.dependency_unavailable", step);
      step = "已移除设备重连";
      const retry = await runChild({ cwd, exe: path, args: ["connect", "--jsonl"], status: 1 });
      check(failure.parse(JSON.parse(retry)).error_code === "system.dependency_unavailable", step);
    } else if (disconnect) {
      step = "写入失联";
      const failureCode = failure.safeParse(response);
      if (failureCode.success && failureCode.data.error_code === "system.unknown") step = "断链条件未满足";
      check(failureCode.success && failureCode.data.error_code === "system.dependency_unavailable", step);
    } else {
      step = "查回";
      const record = CliContributionReceiptSchema.parse(response);
      check(record.operation_id === operation_id && record.executor === "antigravity", step);
      const again = CliContributionReceiptSchema.parse(await read({ op: "receipt", operation_id }));
      check(JSON.stringify(again) === JSON.stringify(record), step);
      step = "再次查回时撤权，交付前不得泄露回执";
      const denied = failure.parse(await read({ op: "receipt", operation_id }));
      check(denied.error_code === "cli.grant_invalid", step);
    }
    step = "结束";
    check((await output.next()).done && (await exit) === 1, step);
    check(
      !/[A-Za-z0-9_+-]{43}|(?:proof|pair_code|[Aa]uthorization|secret)/u.test(diagnostics),
      "连接诊断含凭据"
    );
    check(
      ![
        seat.key,
        pair.pair_code,
        original,
        question,
        secondQuestion,
        suggestion,
        unknown,
        seat.credentials,
        "PRIVATE KEY"
      ].some((v) => diagnostics.includes(v)),
      "敏感输出"
    );
    if (disconnect) {
      check(diagnostics.includes("写入结果未知") && Date.now() - start < 65000, "未知结果和回收时间");
      console.log("已发写入未收到回执，进程退出，总耗时毫秒", Date.now() - start);
    }
  } catch (error) {
    if (error instanceof SessionCheckFailed) throw error;
    throw new SessionCheckFailed("原生连接验收中断，步骤为" + step);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
}
