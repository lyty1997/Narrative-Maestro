/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立命令只为已核实的设备授权交接单实例，重启后须由协作入口主动唤起。
 */

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { z } from "zod";
import { CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import type { Delegation } from "./delegation.ts";
import { requireCurrent } from "./files.ts";
import type { Registration } from "./package.ts";
import { ReminderIndex } from "./reminder-index.ts";
import { original, serveReminders, unavailable } from "./reminder-service.ts";
import { independentRenewal } from "./renewal.ts";
import { vaultEnvironment } from "./windows-vault.ts";

const internal = "NM_REMINDER_ONCE";

// 没有公开操作、参数或常驻命令通道。一次性标记仅允许领取本机已核实的调度，不能选择目标。
export async function acceptReminder(args: readonly string[]): Promise<number | undefined> {
  if (process.platform !== "win32" || !Object.hasOwn(process.env, internal)) return;
  const key = z.uuid().safeParse(process.env[internal]);
  delete process.env["NM_REMINDER_ONCE"];
  if (!key.success || args.length) return 2;
  const index = new ReminderIndex();
  if (!index.take(key.data)) return 2;
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await serveReminders(index, controller.signal);
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    index.release();
  }
}
async function start(index: ReminderIndex, key: string) {
  const child = spawn(process.execPath, [], {
    cwd: "C:\\Windows\\System32",
    windowsHide: true,
    detached: true,
    shell: false,
    stdio: "ignore",
    env: { ...vaultEnvironment(), ProgramData: "C:\\ProgramData", USERPROFILE: homedir(), [internal]: key }
  });
  const state = { error: false, closed: false };
  const exit = new Promise<void>((resolve) => {
    child.once("error", () => {
      state.error = true;
    });
    child.once("close", () => {
      state.closed = true;
      resolve();
    });
  });
  // 只有确认同用户锁已交接时才与终端分离。多个启动者竞争失败的进程会自行退出。
  let handed = false;
  try {
    for (let i = 0; i < 100; i++) {
      if (index.running()) {
        handed = true;
        child.unref();
        return;
      }
      if (state.error || state.closed) break;
      await delay(80);
    }
    unavailable();
  } finally {
    if (!handed) {
      if (!state.closed) child.kill("SIGKILL");
      await exit;
    }
  }
}

export async function follow(ref: Delegation, until: string) {
  const row = ref.registration;
  if (process.platform !== "win32" || row.entry.target?.kind !== "ssh") return;
  try {
    const index = new ReminderIndex();
    const key = ref.current((_local, saved) => (saved.scope ? index.arm(row, ref.id, until) : undefined));
    if (key) await start(index, key);
  } catch {
    unavailable();
  }
}

// 重启后仅在本人再次配对时尝试恢复已登记的独立委托。先查状态，离线、待授权或过期均不启动。
// 继续原委托时已在业务入口核实，无需重复走这里。
export async function recover(row: Registration, signal: AbortSignal) {
  if (process.platform !== "win32" || row.entry.target?.kind !== "ssh") return;
  try {
    const index = new ReminderIndex();
    if (index.running()) return;
    // 恢复所有旧委托共用一个短时限。离线的旧入口不能逐个耗尽新配对的等待时间。
    const limited = AbortSignal.any([signal, AbortSignal.timeout(CLI_SHUTDOWN_MS)]);
    for (const job of index.list()) {
      limited.throwIfAborted();
      requireCurrent(row);
      let ref;
      try {
        ref = original(job);
      } catch {
        unavailable();
        continue;
      }
      if (!ref) {
        index.remove(job.id, job.owner, job.until);
        continue;
      }
      const status = await independentRenewal(ref, limited).status();
      limited.throwIfAborted();
      requireCurrent(row);
      if (status === "ended") {
        ref.forget();
        continue;
      }
      if (typeof status === "object") {
        await follow(ref, status.expires_at);
        return;
      }
    }
  } catch {
    unavailable();
  }
}
