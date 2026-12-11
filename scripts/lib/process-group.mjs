/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对并等待本次创建的 POSIX 进程组退出。
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

/** @typedef {{pid: number, ppid: number, pgid: number, state: string}} ProcessRow */
/** @param {number} ms */
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** 仅在关闭路径调用。子进程报告就绪后必须自行完成收尾。
 * @param {import("node:child_process").ChildProcess} child @param {boolean} ready @param {NodeJS.Signals | null} signal */
export function cancelledDuringStartup(child, ready, signal) {
  return !ready && child.killed && signal === "SIGTERM";
}

/** @param {number} [timeoutMs] @returns {Promise<ProcessRow[]>} */
export async function processRows(timeoutMs = 5_000) {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    let errorOutput = "";
    let overflow = false;
    const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (data) => {
      output += data.toString();
      if (output.length > 2_000_000) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (data) => {
      errorOutput = (errorOutput + data.toString()).slice(0, 8_000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0 || overflow) {
        reject(new Error(`ps 失败：${errorOutput.trim()}`));
        return;
      }
      resolvePromise(
        output
          .split("\n")
          .map((line) => line.trim().split(/\s+/u))
          .filter((parts) => parts.length >= 4 && /^\d+$/u.test(parts[0] ?? ""))
          .map(([pid, ppid, pgid, state]) => ({
            pid: Number(pid),
            ppid: Number(ppid),
            pgid: Number(pgid),
            state: state ?? "?"
          }))
          .filter((row) => row.pid !== child.pid && !row.state.startsWith("Z"))
      );
    });
  });
}

/** @param {number} pid @returns {Promise<number | undefined>} */
export async function parentOf(pid) {
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH"))
        return undefined;
      throw error;
    }
  }
  return (await processRows()).find((row) => row.pid === pid)?.ppid;
}

/** @param {number} pgid @param {NodeJS.Signals | 0} signal */
export function signalGroup(pgid, signal) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) throw new Error("拒绝向无效进程组发送信号");
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

/** @param {number} pgid @param {number} excludePid @param {number} timeoutMs */
export async function waitForGroup(pgid, excludePid, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  let reported = false;
  while (signalGroup(pgid, 0)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    try {
      const rows = await processRows(Math.min(remaining, 5_000));
      if (!rows.some((row) => row.pgid === pgid && row.pid !== excludePid)) return true;
    } catch (error) {
      // ps 失效时不能证明其他成员已退出。保留期限并用内核核验整个组，超时由所有者强退。
      if (!reported) console.error("无法枚举进程组，继续等待进程组退出：", error);
      reported = true;
    }
    await sleep(Math.max(0, Math.min(200, deadline - performance.now())));
  }
  return true;
}
