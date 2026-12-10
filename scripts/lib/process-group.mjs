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

/** @returns {Promise<ProcessRow[]>} */
export async function processRows() {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    let errorOutput = "";
    let overflow = false;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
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

/** @param {number} pgid @param {NodeJS.Signals} signal */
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
  while (true) {
    const members = (await processRows()).filter((row) => row.pgid === pgid && row.pid !== excludePid);
    if (members.length === 0) return true;
    if (performance.now() >= deadline) return false;
    await sleep(200);
  }
}
