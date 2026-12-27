/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只用操作系统的 OpenSSH 和已登记设备目录，单一目标、无交互、无转发、无远端参数。
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { dirname, join } from "node:path";
import {
  CLI_FRAME_BYTES,
  CLI_REQUEST_MS,
  CLI_SHUTDOWN_MS,
  SshTargetSchema,
  type SshTarget
} from "@narrative-maestro/shared";
import { checkedBytes, directory, inspect, requireCurrent } from "./files.ts";
import type { Registration } from "./package.ts";

const windows = process.platform === "win32";
export const hostAlias = "nm-writing-machine";
export const knownHost = (target: SshTarget): string => hostAlias + " " + target.host_key + "\n";

export function sshProgram(): string {
  if (process.platform === "linux") return "/usr/bin/ssh";
  // 固定系统安装位置。不能由对话、工作目录、PATH 或伪造的 SystemRoot 选择可执行文件。
  if (!windows || process.env["SystemRoot"]?.toLowerCase() !== "c:\\windows")
    throw new Error("未核实的系统目录");
  return "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
}

export function sshEnvironment(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  // Win32 OpenSSH 的 w32fd.c 在解析任何选项之前就要求 ProgramData。
  // 与系统程序使用同一固定安装布局。登录文件仍由受管目录和 -F none 限定。
  return {
    NODE_ENV: "production",
    ...(platform === "win32" && { SystemRoot: "C:\\Windows", ProgramData: "C:\\ProgramData" })
  };
}

export function connectionFiles(root: string, target: SshTarget): string {
  const selected = SshTargetSchema.parse(target);
  return checkFolder(join(root, "devices", selected.device_id), selected);
}
function checkFolder(path: string, selected: SshTarget): string {
  const folder = directory(path);
  const identity = inspect(join(folder, "identity"));
  if (
    !identity?.isFile() ||
    identity.nlink !== 1 ||
    !identity.size ||
    identity.size > 16384 ||
    (!windows && (identity.mode & 0o077 || identity.uid !== process.getuid?.()))
  )
    throw new Error("未找到受保护的本机专用凭据");
  if (!checkedBytes(join(folder, "known_hosts"), 4096).equals(Buffer.from(knownHost(selected))))
    throw new Error("写作机指纹与登记不一致");
  return folder;
}

export function sshArgs(config: SshTarget): string[] {
  const target = SshTargetSchema.parse(config);
  const options = [
    "HostKeyAlias=" + hostAlias,
    "StrictHostKeyChecking=yes",
    "HostKeyAlgorithms=ssh-ed25519",
    "GlobalKnownHostsFile=none",
    "UserKnownHostsFile=known_hosts",
    "UpdateHostKeys=no",
    "VerifyHostKeyDNS=no",
    "BatchMode=yes",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "PreferredAuthentications=publickey",
    "ControlMaster=no",
    "ControlPath=none",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ConnectionAttempts=1",
    "ConnectTimeout=15",
    "ServerAliveInterval=5",
    "ServerAliveCountMax=2",
    "EscapeChar=none",
    "LogLevel=ERROR"
  ];
  return [
    "-F",
    "none",
    "-T",
    ...options.flatMap((value) => ["-o", value]),
    "-i",
    "identity",
    "-p",
    String(target.port),
    "-l",
    target.account,
    "--",
    target.host
  ];
}

export class SshFailure extends Error {}
export interface SshConnection {
  exchange(body: string): Promise<Buffer>;
  close(): Promise<void>;
}

// 清理失败只走标准错误，不能覆盖已经核实的业务回执或原请求的失败原因。
export async function closeSsh(channel: SshConnection): Promise<void> {
  try {
    await channel.close();
  } catch (cause) {
    console.error(cause instanceof SshFailure ? cause.message : "SSH 退出未核实。");
  }
}
interface Pending {
  resolve(bytes: Buffer): void;
  reject(error: Error): void;
  readonly timer: NodeJS.Timeout;
  readonly frame: Buffer;
  used: number;
}

export function connectSsh(
  registration: Registration,
  signal: AbortSignal,
  disconnected: () => void
): SshConnection {
  signal.throwIfAborted();
  requireCurrent(registration);
  const target = SshTargetSchema.parse(registration.entry.target);
  const cwd = connectionFiles(dirname(dirname(registration.path)), target);
  return openConnection(cwd, target, signal, disconnected);
}

export function testConnection(path: string, selected: SshTarget, signal: AbortSignal): SshConnection {
  signal.throwIfAborted();
  const target = SshTargetSchema.parse(selected);
  return openConnection(checkFolder(path, target), target, signal, () => undefined);
}

function openConnection(
  cwd: string,
  target: SshTarget,
  signal: AbortSignal,
  disconnected: () => void
): SshConnection {
  const executable = sshProgram();
  const child = spawn(executable, sshArgs(target), {
    cwd,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: sshEnvironment()
  });
  return exchangeSsh(child, signal, disconnected);
}

// 进程创建只由上面的系统入口负责。帧与回收在同一处管理，关闭时不再受理新命令。
export function exchangeSsh(
  child: ChildProcess & { stdin: Writable; stdout: Readable },
  signal: AbortSignal,
  disconnected: () => void
): SshConnection {
  let pending: Pending | undefined;
  let closing = false,
    exited = false;
  let forced = false;
  let reap: NodeJS.Timeout | undefined;
  const waitForExit = (): void => {
    if (exited || reap) return;
    // Windows 上 SIGTERM 也会强制终止。先关闭输入，两平台都给 OpenSSH 同样的收尾时间。
    reap = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        forced = true;
        child.kill("SIGKILL");
      }
    }, CLI_SHUTDOWN_MS);
  };
  const fail = (): void => {
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new SshFailure("没有收到完整回执"));
      pending = undefined;
    }
    if (!closing) {
      closing = true;
      disconnected();
    }
    child.stdin.destroy();
    waitForExit();
  };
  // 子进程可能先于调用方 close 退出。先保存结果，等调用方接管时再报告异常。
  const completed = new Promise<SshFailure | undefined>((resolve) => {
    child.once("close", (code, cause) => {
      exited = true;
      clearTimeout(reap);
      signal.removeEventListener("abort", fail);
      if (!closing || pending || code !== 0) fail();
      if (forced) resolve(new SshFailure("SSH 退出超时，已强制回收。"));
      else if (code !== 0) resolve(new SshFailure(`SSH 异常退出（${cause ?? String(code)}）。`));
      else resolve(undefined);
    });
  });
  signal.addEventListener("abort", fail, { once: true });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.on("data", (chunk: Buffer) => {
    const request = pending;
    const lf = chunk.indexOf(10);
    const size = lf === -1 ? chunk.length : lf;
    if (!request || size + request.used > CLI_FRAME_BYTES || (lf !== -1 && lf !== chunk.length - 1)) {
      fail();
      return;
    }
    chunk.copy(request.frame, request.used, 0, size);
    request.used += size;
    if (lf === -1) return;
    pending = undefined;
    clearTimeout(request.timer);
    request.resolve(request.frame.subarray(0, request.used));
  });
  return {
    exchange(body) {
      if (
        closing ||
        pending ||
        signal.aborted ||
        Buffer.byteLength(body) > CLI_FRAME_BYTES ||
        /[\r\n]/u.test(body)
      )
        return Promise.reject(new SshFailure("受限连接不可用"));
      return new Promise((resolve, reject) => {
        pending = {
          resolve,
          reject,
          timer: setTimeout(fail, CLI_REQUEST_MS),
          used: 0,
          frame: Buffer.alloc(CLI_FRAME_BYTES)
        };
        child.stdin.write(body + "\n");
      });
    },
    async close() {
      if (!closing) {
        closing = true;
        signal.removeEventListener("abort", fail);
        if (pending) fail();
        else {
          child.stdin.end();
          waitForExit();
        }
      }
      const failure = await completed;
      if (failure) throw failure;
    }
  };
}
