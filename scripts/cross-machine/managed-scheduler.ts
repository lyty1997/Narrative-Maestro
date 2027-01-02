/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定管理服务调用 168 已登记的两项任务，核对本次系统实例与退出状态，不接收任务路径或命令。
 */
import { execFileSync, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { guard } from "./lab.ts";
import type { ManagedTasks } from "./managed-dispatch.ts";
import { schedulerProgram } from "./managed-scheduler-program.ts";

type Slot = "A" | "B";
export function taskSlot(name: string): Slot {
  guard(name === "nm-lab-a" || name === "nm-lab-b");
  return name === "nm-lab-a" ? "A" : "B";
}
interface Monitor {
  output: Readable;
  close: Promise<number | null>;
  permit(): void;
  interrupt(): void;
}

// COM 启动请求可能正常返回而任务从未启动。仅当看到新实例、同一实例正常完成和正常关闭才采信。
// 管道仅在本机使用，禁止把命令、凭据、任务路径或未经验证的系统输出转发给调用者。
export async function confirmTask(slot: Slot, monitor: Monitor, check: () => void) {
  let phase: "waiting" | "running" | "started" | "done" = "waiting";
  let instance = "";
  let buffer = "";
  let bytes = 0;
  try {
    for await (const chunk of monitor.output) {
      guard(Buffer.isBuffer(chunk) && (bytes += chunk.length) <= 256);
      buffer += chunk.toString("latin1");
      let pos = buffer.indexOf("\r\n");
      while (pos >= 0) {
        const line = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 2);
        if (phase === "waiting") {
          guard(line === "READY " + slot && buffer.length === 0);
          check();
          monitor.permit();
          phase = "running";
        } else if (phase === "running") {
          const m = /^RUNNING ([AB]) ([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/u.exec(line);
          guard(m?.[1] === slot && m[2] && m[2] !== "00000000-0000-0000-0000-000000000000");
          instance = m[2];
          phase = "started";
        } else {
          guard(phase === "started" && line === "DONE " + slot + " " + instance);
          phase = "done";
        }
        pos = buffer.indexOf("\r\n");
      }
    }
    guard(buffer.length === 0 && phase === "done" && (await monitor.close) === 0);
  } catch {
    monitor.interrupt();
    await monitor.close;
    throw Error("TASK_UNCONFIRMED");
  }
}

const shell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const args = ["-NoProfile", "-NonInteractive", "-Command", schedulerProgram];
function options(slot: Slot, mode: "inspect" | "launch") {
  guard(process.platform === "win32" && process.arch === "x64");
  return {
    cwd: "C:\\Windows\\System32",
    windowsHide: true,
    env: {
      NODE_ENV: "test" as const,
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      PATH: "C:\\Windows\\System32;C:\\Windows",
      NM_SLOT: slot,
      NM_MODE: mode
    }
  };
}
export function windowsManagedTasks(): ManagedTasks {
  return {
    idle(user) {
      const status = execFileSync(shell, args, {
        ...options(taskSlot(user), "inspect"),
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 7000,
        maxBuffer: 128
      });
      return status.equals(Buffer.from("IDLE\r\n"));
    },
    run(user, check, signal) {
      signal.throwIfAborted();
      const slot = taskSlot(user);
      const child = spawn(shell, args, { ...options(slot, "launch"), stdio: ["pipe", "pipe", "ignore"] });
      const close = new Promise<number | null>((resolve) => {
        child.on("error", () => {
          resolve(null);
        });
        child.once("close", (code, signal) => {
          resolve(signal ? null : code);
        });
      });
      let force: NodeJS.Timeout | undefined;
      let cancelled = false;
      const interrupt = () => {
        if (cancelled) return;
        cancelled = true;
        child.stdin.destroy();
        // 先让监控进程在父管道关闭时终止本实例。未收到退出仍按未知处理。
        force = setTimeout(() => {
          if (child.exitCode === null && !child.killed) child.kill();
        }, 5000);
      };
      child.stdin.on("error", interrupt);
      signal.addEventListener("abort", interrupt, { once: true });
      const ready = setTimeout(interrupt, 10000);
      const end = setTimeout(interrupt, 46 * 60000);
      return confirmTask(
        slot,
        {
          output: child.stdout,
          close,
          interrupt,
          permit() {
            clearTimeout(ready);
            guard(!cancelled && child.stdin.writable);
            child.stdin.write("G", "ascii");
          }
        },
        check
      )
        .then(() => {
          guard(!cancelled);
        })
        .finally(() => {
          signal.removeEventListener("abort", interrupt);
          if (force) clearTimeout(force);
          clearTimeout(ready);
          clearTimeout(end);
        });
    }
  };
}
