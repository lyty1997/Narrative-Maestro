/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：P01 限定合成帧，仅使用受管登记和系统 OpenSSH，不执行远程命令。
 */

import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { readRegistration, requireCurrent, verifyFiles } from "../../native/files.ts";
import { sharedDevice } from "../../native/shared-device.ts";
import { connectionFiles, sshArgs, sshEnvironment, sshProgram } from "../../native/ssh.ts";

export type Route = "page" | "script" | "worker" | "login" | "sample" | "events";
export type Source = (request: {
  readonly id: string;
  readonly port: number;
  readonly route: Route;
  readonly token: string;
  readonly signal: AbortSignal;
}) => AsyncIterable<string>;

export const hex = /^[a-f0-9]{32}$/u;

export function paired(root: string): Source {
  const row = readRegistration(root);
  if (!row || row.entry.target?.kind !== "ssh" || !sharedDevice(row)) throw new Error("需要原有共享设备登记");
  const target = row.entry.target;
  verifyFiles(dirname(row.path), row.package);
  return async function* ({ id, port, route, token, signal }) {
    requireCurrent(row);
    if (
      !hex.test(id) ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      !["page", "script", "worker", "login", "sample", "events"].includes(route) ||
      (token !== "-" && !hex.test(token))
    )
      throw new Error("无效样例参数");
    signal.throwIfAborted();
    const child = spawn(sshProgram(), sshArgs(target), {
      cwd: connectionFiles(dirname(dirname(row.path)), target),
      windowsHide: true,
      shell: false,
      env: sshEnvironment(),
      stdio: ["pipe", "pipe", "ignore"]
    });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const stop = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };
    child.once("error", stop);
    child.stdin.once("error", stop);
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, 20000);
    try {
      child.stdin.write(["P01", id, String(port), route, token].join(" ") + "\n");
      let pending = "",
        total = 0;
      for await (const chunk of child.stdout) {
        if (!Buffer.isBuffer(chunk) || (total += chunk.length) > 16384) throw new Error("合成帧过大");
        pending += chunk.toString("latin1");
        while (pending.includes("\n")) {
          const lf = pending.indexOf("\n");
          yield pending.slice(0, lf);
          pending = pending.slice(lf + 1);
        }
      }
      child.stdin.end();
      if (pending || (await closed) !== 0) throw new Error("合成流提前中断");
      requireCurrent(row);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      stop();
      await closed;
    }
  };
}
