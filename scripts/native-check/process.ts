/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从无工程、无工具链的临时用户环境启动登记的程序，限定子进程时长与输出。
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import { vaultStage } from "../native/windows-vault.ts";

export const win = process.platform === "win32";
const systemRoot = process.env["SystemRoot"];
if (win && !systemRoot) throw new Error("缺少 Windows 系统目录");
export const system = join(systemRoot ?? "", "System32");

export function clean(home: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    PATH: home,
    HOME: home,
    USERPROFILE: home,
    // Windows PowerShell 需要识别本机可执行扩展名。搜索路径仍只有放同名假程序的临时目录。
    ...(win
      ? { SystemRoot: systemRoot, PATHEXT: ".EXE", TEMP: home, TMP: home, LOCALAPPDATA: home, APPDATA: home }
      : {})
  };
}

export type Shell = "direct" | "PowerShell" | "cmd.exe";
export interface Run {
  cwd: string;
  exe: string;
  args?: string[];
  input?: string;
  shell?: Shell;
  status?: number;
  env?: NodeJS.ProcessEnv;
  afterFirstLine?: () => Promise<void>;
  terminate?: AbortSignal;
  onExited?: (pid: number, diagnostic: Buffer) => void;
}
function command(run: Run): { file: string; args: string[]; input: string } {
  const { exe: file, args = [], input = "" } = run;
  if (!run.shell || run.shell === "direct") return { file, args, input };
  if (!win || /[%"!\r\n]/u.test(file) || args.some((a) => !["--version", "doctor", "connect"].includes(a)))
    throw new Error("无效原生验收命令");
  if (run.shell === "cmd.exe")
    return {
      file: join(system, "cmd.exe"),
      args: ["/d", "/v:off", "/s", "/c", '""' + file + '" ' + args.join(" ") + '"'],
      input
    };
  const ps =
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; ";
  return {
    file: join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      ps +
        (input ? "@('status','status','exit') | " : "") +
        "& '" +
        file.replaceAll("'", "''") +
        "' " +
        args.join(" ") +
        "; if ($null -eq $LASTEXITCODE) { exit 125 }; exit $LASTEXITCODE"
    ],
    input: ""
  };
}

export async function runChild(run: Run): Promise<string> {
  const { file, args, input } = command(run);
  const child = spawn(file, args, {
    cwd: run.cwd,
    env: run.env ?? clean(run.cwd),
    windowsHide: true,
    windowsVerbatimArguments: run.shell === "cmd.exe",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: win && run.args?.[0] === "auth" ? 105000 : 45000,
    killSignal: "SIGKILL"
  });
  const output: Buffer[] = [];
  let size = 0;
  const state = { failed: false, terminated: false };
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      state.failed = true;
      child.kill("SIGKILL");
    } else output.push(chunk);
  });
  // 仅识别已知阶段，不把标准错误、路径或请求内容转到 CI 日志。
  let diagnostic = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    if (diagnostic.length < 1024)
      diagnostic = Buffer.concat([diagnostic, chunk.subarray(0, 1024 - diagnostic.length)]);
  });
  child.stdin.on("error", () => {
    state.failed = true;
  });
  const status = new Promise<number | null>((resolve) => {
    child.once("error", (err: NodeJS.ErrnoException) => {
      state.failed = true;
      if (err.code && ["ENOENT", "EACCES", "EPERM", "EBUSY", "ETIMEDOUT"].includes(err.code))
        console.error("无法启动原生进程", err.code);
    });
    child.once("close", resolve);
  });
  const terminate = () => {
    state.terminated = child.kill("SIGKILL");
  };
  run.terminate?.addEventListener("abort", terminate, { once: true });
  const ready = run.afterFirstLine;
  if (ready) {
    // 收到公开配对结果后再让另一个进程改变入口。等待旧进程退出时保留发生顺序。
    const first = await Promise.race([
      new Promise<boolean>((resolve) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.includes(10)) resolve(true);
        });
      }),
      status.then(() => false)
    ]);
    if (!first) throw new Error("配对前进程已退出");
    try {
      await ready();
    } catch (cause) {
      child.kill("SIGKILL");
      await status;
      throw cause;
    }
  }
  child.stdin.end(input);
  const actual = await status;
  run.terminate?.removeEventListener("abort", terminate);
  if (run.terminate) {
    if (!state.terminated || size || state.failed || actual === 0) throw new Error("进程中断反例未命中");
    return "";
  }
  if (state.failed || actual !== (run.status ?? 0) || (run.args?.[0] === "--version" && size === 0)) {
    const stage = [
      "安装包校验失败",
      "选择目录或读取登记失败",
      "选择入口或核对版本失败",
      "独占写入与自检失败",
      "入口未配置或安装内容与登记不符",
      "程序正在使用或权限不足",
      "本机系统安全存储不可用",
      "系统存储运行超时",
      "系统存储启动失败",
      ...[null, 0, 21, 22, 23, 24, 25, 26, 27].map(vaultStage),
      "未能核实本机记录",
      "原委托已失效",
      "写入结果未知",
      "文件缺失",
      "新程序自检超时",
      "CommandNotFoundException",
      "NativeCommandFailed",
      "ApplicationFailedException",
      "MethodInvocationException",
      "InvalidOperation",
      "ParserError"
    ].filter((label) => diagnostic.includes(label));
    throw new Error(
      "原生进程异常 " +
        (run.shell ?? "direct") +
        " " +
        (run.args?.[0] ?? "安装程序") +
        " 退出码 " +
        String(actual) +
        " " +
        stage.join(" ")
    );
  }
  if (run.onExited && child.pid) run.onExited(child.pid, diagnostic);
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output));
}
