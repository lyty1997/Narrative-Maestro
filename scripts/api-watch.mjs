/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：监听 API 及共享包并等待 API 子进程完成关闭后重启。
 */
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cancelledDuringStartup } from "./lib/process-group.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const apiDirectory = join(root, "apps/api");
const watchDirectories = [
  join(apiDirectory, "src"),
  join(root, "packages/core/src"),
  join(root, "packages/core/config"),
  join(root, "packages/shared/src"),
  join(root, "packages/llm/src")
];
const timeoutMs = 47_000;
/** @typedef {{child: import("node:child_process").ChildProcess, expectedStop: boolean, stopPromise: Promise<void> | undefined, closed: Promise<void>}} ApiRecord */
/** @type {import("node:fs").FSWatcher[]} */
const watchers = [];
/** @type {ApiRecord | undefined} */
let current;
let closing = false;
let failed = false;
let servedOnce = false;
/** @type {Promise<void> | undefined} */
let restartPromise;
/** @type {Promise<void> | undefined} */
let shutdownPromise;
/** @type {NodeJS.Timeout | undefined} */
let debounce;

function startApi() {
  const child = spawn(process.execPath, ["--experimental-transform-types", "src/server.ts"], {
    cwd: apiDirectory,
    env: process.env,
    shell: false,
    stdio: ["inherit", "inherit", "inherit", "ipc"]
  });
  let listening = false;
  child.on("message", (message) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "api-listening"
    ) {
      listening = true;
      servedOnce = true;
      if (process.connected) process.send?.({ type: "dev-service-ready" }, () => undefined);
    }
  });
  /** @type {ApiRecord} */
  const record = { child, expectedStop: false, stopPromise: undefined, closed: Promise.resolve() };
  /** @type {Promise<void>} */
  record.closed = new Promise((resolvePromise) => {
    child.once("error", (error) => {
      console.error("API 启动失败：", error);
      failed = true;
    });
    child.once("close", (code, signal) => {
      if (!record.expectedStop && !closing) {
        if (servedOnce && !listening && !failed && signal === null && code !== 0) {
          console.error("API 热重载启动失败，等待下一次保存。");
          if (current === record) current = undefined;
        } else {
          console.error(`API 意外退出（code=${String(code)} signal=${String(signal)}）。`);
          void shutdown(true);
        }
      } else {
        // 替代进程在装配期间还没有安装退出处理器，可以被本监听器主动取消。
        const cancelledStartup = record.expectedStop && cancelledDuringStartup(child, listening, signal);
        if (!cancelledStartup && (signal !== null || code !== 0)) {
          failed = true;
          console.error(`API 关闭失败（code=${String(code)} signal=${String(signal)}）。`);
        }
      }
      resolvePromise();
    });
  });
  current = record;
}

/** @param {ApiRecord | undefined} record */
async function stopApi(record) {
  if (!record) return;
  if (record.stopPromise) return await record.stopPromise;
  record.expectedStop = true;
  record.stopPromise = (async () => {
    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      await record.closed;
      return;
    }
    record.child.kill("SIGTERM");
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    /** @type {Promise<boolean>} */
    const timeout = new Promise((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(true), timeoutMs);
    });
    const timedOut = await Promise.race([record.closed.then(() => false), timeout]);
    clearTimeout(timer);
    if (timedOut) {
      failed = true;
      console.error(`API 关闭超过 ${String(timeoutMs / 1_000)} 秒，强制终止。`);
      record.child.kill("SIGKILL");
      await record.closed;
    }
  })();
  await record.stopPromise;
}

async function restart() {
  if (closing || restartPromise) return;
  restartPromise = (async () => {
    console.log("API 文件已更改，等待当前进程关闭后重启…");
    await stopApi(current);
    if (!closing && !failed) startApi();
  })();
  try {
    await restartPromise;
  } catch (error) {
    console.error("API 重启失败：", error);
    failed = true;
  } finally {
    restartPromise = undefined;
  }
  if (failed && !closing) await shutdown(true);
}

/** @param {string} _event @param {string | Buffer | null} filename */
function onChange(_event, filename) {
  // 替代进程会读取关闭期间的全部修改，这段时间无需再排一次重启。
  if (closing || restartPromise) return;
  const path = String(filename ?? "");
  if (path.split(/[\\/]/u).some((part) => part === "node_modules" || part.startsWith("."))) return;
  clearTimeout(debounce);
  debounce = setTimeout(() => void restart(), 200);
}

async function shutdown(abnormal = false) {
  if (abnormal) failed = true;
  if (shutdownPromise) return await shutdownPromise;
  closing = true;
  shutdownPromise = (async () => {
    clearTimeout(debounce);
    for (const watcher of watchers) watcher.close();
    if (restartPromise) await restartPromise;
    await stopApi(current);
    process.exitCode = failed ? 1 : 0;
  })();
  await shutdownPromise;
}

try {
  for (const directory of watchDirectories) {
    const watcher = watch(directory, { recursive: true }, onChange);
    watchers.push(watcher);
    watcher.on("error", (error) => {
      console.error(`API 文件监听失败（${directory}）：`, error);
      void shutdown(true);
    });
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => void shutdown());
  }
  startApi();
} catch (error) {
  console.error("API 文件监听启动失败：", error);
  await shutdown(true);
}
