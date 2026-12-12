/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理开发进程组，并在启动器或监督者异常退出时回收资源。
 */
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cancelledDuringStartup, parentOf, signalGroup, waitForGroup } from "./lib/process-group.mjs";
import { managedNextEnvironment } from "./lib/next-options.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = fileURLToPath(import.meta.url);
const heartbeatMs = 1_000;
const heartbeatTimeoutMs = 15_000;
const shutdownTimeoutMs = 50_000;
/** @typedef {"both" | "api" | "web"} DevMode */

/** @param {Record<string, string | boolean>} message */
function send(message) {
  if (process.connected && process.send) {
    process.send(message, (error) => {
      if (error && process.connected) console.error("开发监督者通信失败：", error);
    });
  }
}

/** @param {DevMode} mode @param {string[]} webArgs */
function commands(mode, webArgs) {
  const result = [];
  if (mode === "both" || mode === "api") {
    result.push({
      name: "API",
      command: process.execPath,
      args: [join(root, "scripts/api-watch.mjs")],
      cwd: root,
      env: process.env
    });
  }
  if (mode === "both" || mode === "web") {
    result.push({
      name: "Web",
      command: process.execPath,
      // Next CLI 采用最后一个显式选项；独立 Web 入口仍可指定监听地址和端口。
      args: [
        join(root, "apps/web/node_modules/next/dist/bin/next"),
        "dev",
        "--hostname",
        "127.0.0.1",
        "-p",
        "3000",
        ...webArgs
      ],
      cwd: join(root, "apps/web"),
      env: managedNextEnvironment(process.env)
    });
  }
  return result;
}

/** @param {DevMode} mode @param {string[]} webArgs */
async function worker(mode, webArgs) {
  if (!process.connected) throw new Error("开发监督者缺少启动器连接");
  /** @type {import("node:child_process").ChildProcess[]} */
  const children = [];
  /** @type {Promise<void>[]} */
  const childClosures = [];
  let stopping = false;
  let failed = false;
  let lastHeartbeat = performance.now();
  let paused = false;
  /** @type {() => void} */
  let finish = () => {
    throw new Error("监督者完成回调尚未初始化");
  };
  /** @type {Promise<void>} */
  const completed = new Promise((resolvePromise) => {
    finish = resolvePromise;
  });

  /** @param {string} reason @param {boolean} [abnormal] */
  const stop = async (reason, abnormal = false) => {
    if (abnormal) failed = true;
    if (stopping) return;
    stopping = true;
    if (paused) signalGroup(process.pid, "SIGCONT");
    console.log(`开发服务收到 ${reason}，等待 API 和 Web 关闭…`);
    if (abnormal) {
      // 子管理器异常退出时，其孙进程可能已失去直接父进程；同组广播覆盖这些仍存活的进程。
      try {
        signalGroup(process.pid, "SIGTERM");
      } catch (error) {
        console.error("停止异常开发进程组失败：", error);
        failed = true;
      }
    } else {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      }
    }
    try {
      if (!(await waitForGroup(process.pid, process.pid, shutdownTimeoutMs))) {
        console.error(`开发服务关闭超过 ${String(shutdownTimeoutMs / 1_000)} 秒，强制终止剩余进程。`);
        failed = true;
        send({ type: "timeout" });
        // 进程组只由本次启动创建；监督者也在组中，由启动器观察强退结果。
        signalGroup(process.pid, "SIGKILL");
      }
      await Promise.all(childClosures);
    } catch (error) {
      console.error("无法核实开发进程组是否退出：", error);
      failed = true;
    }
    finish();
  };

  process.on("message", (message) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message?.type === "heartbeat") lastHeartbeat = performance.now();
    if (message.type === "pause" && !stopping) {
      paused = true;
      send({ type: "paused" });
    }
    if (message.type === "resume") {
      paused = false;
      lastHeartbeat = performance.now();
    }
    if (message?.type === "stop")
      void stop("reason" in message && typeof message.reason === "string" ? message.reason : "退出");
  });
  const disconnected = () => void stop("启动器断开", true);
  process.on("disconnect", disconnected);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => void stop(signal));
  }
  const heartbeat = setInterval(() => {
    send({ type: "heartbeat" });
    if (!paused && performance.now() - lastHeartbeat > heartbeatTimeoutMs) void stop("启动器失联", true);
  }, heartbeatMs);

  for (const spec of commands(mode, webArgs)) {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      stdio: ["inherit", "inherit", "inherit", "ipc"]
    });
    let ready = false;
    child.on("message", (message) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === "dev-service-ready"
      )
        ready = true;
    });
    children.push(child);
    child.once("error", (error) => {
      console.error(`${spec.name} 启动失败：`, error);
      void stop(`${spec.name} 启动失败`, true);
    });
    childClosures.push(
      new Promise((done) => {
        child.once("close", (code, signal) => {
          if (!stopping) {
            console.error(`${spec.name} 意外退出（code=${String(code)} signal=${String(signal)}）。`);
            void stop(`${spec.name} 意外退出`, true);
          } else if ((signal !== null || code !== 0) && !cancelledDuringStartup(child, ready, signal)) {
            failed = true;
            console.error(`${spec.name} 关闭失败（code=${String(code)} signal=${String(signal)}）。`);
          }
          done();
        });
      })
    );
  }
  send({ type: "ready" });
  await completed;
  clearInterval(heartbeat);
  send({ type: "finished", failed });
  process.removeListener("disconnect", disconnected);
  if (process.connected) process.disconnect?.();
  process.exitCode = failed ? 1 : 0;
}

/** @param {DevMode} mode @param {number} jobPid @param {number} wrapperPid @param {number} originalParentPid @param {string[]} webArgs */
async function controller(mode, jobPid, wrapperPid, originalParentPid, webArgs) {
  const attached = async () =>
    process.ppid === jobPid &&
    (jobPid === wrapperPid || (await parentOf(jobPid)) === wrapperPid) &&
    (await parentOf(wrapperPid)) === originalParentPid;
  if (!(await attached())) {
    throw new Error("无法确认开发启动器的父子关系");
  }
  const child = spawn(process.execPath, [script, "--worker", mode, ...webArgs], {
    cwd: root,
    detached: true,
    shell: false,
    // 监督者持有收尾管道的写端，终端与重定向入口均以 EOF 确认回收。
    stdio: ["ignore", "inherit", "inherit", "ipc", 5]
  });
  const pgid = child.pid;
  if (!pgid) throw new Error("无法启动开发监督者");
  let stopping = false;
  let failed = false;
  let workerFailed = false;
  let pausing = false;
  let lastHeartbeat = performance.now();
  let parentCheckRunning = false;
  let cleanupStarted = false;
  /** @type {NodeJS.Timeout | undefined} */
  let stopTimer;
  /** @type {() => void} */
  let finish = () => {
    throw new Error("启动器完成回调尚未初始化");
  };
  /** @type {Promise<void>} */
  const done = new Promise((resolvePromise) => {
    finish = resolvePromise;
  });

  /** @param {string} reason @param {boolean} [abnormal] */
  const stop = (reason, abnormal = false) => {
    if (abnormal) failed = true;
    if (stopping) return;
    stopping = true;
    if (pausing) {
      signalGroup(pgid, "SIGCONT");
      if (process.ppid === jobPid) {
        process.kill(jobPid, "SIGCONT");
        if (jobPid !== wrapperPid) {
          void parentOf(jobPid)
            .then((parent) => {
              if (parent === wrapperPid) process.kill(wrapperPid, "SIGCONT");
            })
            .catch((error) => console.error("恢复开发作业失败：", error));
        }
      }
    }
    if (child.connected) {
      child.send({ type: "stop", reason }, (error) => {
        if (error && child.connected) console.error("通知开发监督者停止失败：", error);
      });
    }
    stopTimer = setTimeout(() => {
      console.error(`开发监督者关闭超过 ${String(shutdownTimeoutMs / 1_000)} 秒，强制终止进程组。`);
      failed = true;
      workerFailed = true;
      try {
        signalGroup(pgid, "SIGKILL");
      } catch (error) {
        console.error("强制终止开发进程组失败：", error);
      }
    }, shutdownTimeoutMs + 1_000);
  };
  const cleanup = async () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    try {
      if (workerFailed) {
        // 监督者退出后只能由控制器唤醒暂停的服务，让它们能执行关闭处理器。
        if (pausing) signalGroup(pgid, "SIGCONT");
        signalGroup(pgid, "SIGTERM");
      }
      if (!(await waitForGroup(pgid, -1, shutdownTimeoutMs))) {
        console.error(`开发进程组关闭超过 ${String(shutdownTimeoutMs / 1_000)} 秒，强制终止。`);
        failed = true;
        signalGroup(pgid, "SIGKILL");
        if (!(await waitForGroup(pgid, -1, 5_000))) throw new Error("强退后仍有开发进程未退出");
      }
    } catch (error) {
      console.error("开发进程组清理失败：", error);
      failed = true;
    }
    clearTimeout(stopTimer);
    finish();
  };

  child.on("message", (message) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message?.type === "heartbeat" || message?.type === "ready") lastHeartbeat = performance.now();
    if (message?.type === "timeout" || ("failed" in message && message.failed === true)) failed = true;
    if (message.type === "paused" && pausing && !stopping) {
      // 业务子树暂停，组长保持可运行，仍能在控制器断开时恢复并回收整组。
      signalGroup(pgid, "SIGSTOP");
      child.kill("SIGCONT");
      process.kill(process.pid, "SIGSTOP");
    }
  });
  process.on("SIGTSTP", () => {
    if (stopping || pausing || !child.connected) return;
    pausing = true;
    child.send({ type: "pause" }, () => undefined);
  });
  // 有终端包装层时，SIGCONT 也用于后台监护，只有 SIGUSR2 表示用户已恢复作业。
  // 没有包装层时，控制器在调用方的作业组内，fg/bg 会直接向它发送 SIGCONT。
  process.on(jobPid === wrapperPid ? "SIGCONT" : "SIGUSR2", () => {
    if (!pausing) return;
    pausing = false;
    lastHeartbeat = performance.now();
    if (child.connected) child.send({ type: "resume" }, () => undefined);
    signalGroup(pgid, "SIGCONT");
  });
  child.once("error", (error) => {
    console.error("启动开发监督者失败：", error);
    failed = true;
    workerFailed = true;
    void cleanup();
  });
  child.once("exit", (code, signal) => {
    if (!stopping || code !== 0 || signal !== null) {
      failed = true;
      workerFailed = true;
    }
    void cleanup();
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => stop(signal));
  }
  const heartbeat = setInterval(() => {
    if (child.connected) {
      child.send({ type: "heartbeat" }, (error) => {
        if (error && child.connected) console.error("开发监督者心跳发送失败：", error);
      });
    }
    if (!stopping && !pausing && performance.now() - lastHeartbeat > heartbeatTimeoutMs) {
      console.error("开发监督者失联，停止受管进程组。");
      failed = true;
      workerFailed = true;
      try {
        signalGroup(pgid, "SIGTERM");
      } catch (error) {
        console.error("停止失联监督者失败：", error);
      }
      stop("监督者失联", true);
    }
    if (parentCheckRunning || stopping) return;
    parentCheckRunning = true;
    void attached()
      .then((alive) => {
        if (!alive) stop("启动进程退出", true);
      })
      .catch((error) => {
        console.error("无法核实开发启动器父进程：", error);
        stop("启动器状态不可用", true);
      })
      .finally(() => {
        parentCheckRunning = false;
      });
  }, heartbeatMs);
  await done;
  clearInterval(heartbeat);
  if (!failed) console.log("开发服务已全部关闭。");
  process.exitCode = failed ? 1 : 0;
}

const [operation, mode, ...args] = process.argv.slice(2);
if (mode !== "both" && mode !== "api" && mode !== "web") throw new Error("不支持的开发模式");
if (operation === "--worker") {
  await worker(mode, args);
} else if (operation === "--controller") {
  const [job, wrapper, parent, ...webArgs] = args;
  const jobPid = Number(job);
  const wrapperPid = Number(wrapper);
  const parentPid = Number(parent);
  if (
    !Number.isSafeInteger(jobPid) ||
    jobPid <= 1 ||
    !Number.isSafeInteger(wrapperPid) ||
    wrapperPid <= 1 ||
    !Number.isSafeInteger(parentPid) ||
    parentPid < 1
  ) {
    throw new Error("启动器 PID 无效");
  }
  await controller(mode, jobPid, wrapperPid, parentPid, webArgs);
} else {
  throw new Error("不支持的开发管理命令");
}
