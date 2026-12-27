/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅向受检的本版 Windows 窗口传递最少展示信息，按临时编号与当前显示版本接收本人动作。
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { cliExecutorLabel, CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import { inspect, fileHash } from "./files.ts";
import { windowsReminder } from "./package.ts";
import { vaultEnvironment } from "./windows-vault.ts";
import type { Notice, Decision, ReminderSite } from "./reminder.ts";

declare const __MAESTRO_REMINDER_SHA__: string;
export function verifiedWindow(dir: string, expected: string): string {
  const exe = join(dir, windowsReminder);
  if (!expected || inspect(exe + ".config") || fileHash(exe) !== expected)
    throw new Error("提醒组件与版本包不符");
  return exe;
}
function openWindow() {
  if (process.platform !== "win32") throw new Error("需要 Windows");
  const exe = verifiedWindow(dirname(process.execPath), __MAESTRO_REMINDER_SHA__);
  return spawn(exe, [], {
    cwd: "C:\\Windows\\System32",
    env: vaultEnvironment(),
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"]
  });
}
type Display = ReminderSite["display"];
type Listener = (choice: Decision) => void;
type Form = ReturnType<typeof openWindow>;

// 使用纯文本控件。只有打开后在线核对成功，才把书名和设备名送到本次的子窗口。
// 控制字符显式显示，避免显示名换行或重排为另一条指示。
const label = (s: string) =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => "\\u{" + (c.codePointAt(0) ?? 0).toString(16) + "}");
export function displayFrame(slot: number, rev: number, view?: Notice): string {
  let content = "";
  if (view?.kind === "review") {
    const { current } = view;
    content = [
      "范围    " +
        ("sharing" in current.binding ? "此设备上的所有助手" : cliExecutorLabel(current.binding.assistant)),
      "设备    " + label(current.binding.device_name),
      current.scope === "catalog" ? "书目    仅限已分享的书名" : "单书    " + label(current.title),
      "仍受原登录期限限制，继续需本人验证。"
    ].join("\r\n");
  }
  const frame =
    [slot, rev, view?.kind ?? "hide", view?.until ?? 0, Buffer.from(content).toString("base64")].join("\t") +
    "\n";
  if (frame.length > 131072) throw new Error("协作提示过长，请回原网页核对");
  return frame;
}

export function noticeInput(handle: (slot: number, rev: number, action: Decision) => void) {
  let line = "";
  return (chunk: Buffer) => {
    for (const char of chunk) {
      if (char === 10) {
        const found = /^([1-9]\d{0,9})\t([1-9]\d{0,9})\t(open|continue|dismiss|refresh)\r?$/u.exec(line);
        line = "";
        const op = found?.[3];
        if (!found || (op !== "open" && op !== "continue" && op !== "dismiss" && op !== "refresh"))
          throw new Error("窗口动作无效");
        handle(Number(found[1]), Number(found[2]), op);
      } else {
        if (line.length >= 40 || char > 127) throw new Error("窗口动作超限");
        line += String.fromCharCode(char);
      }
    }
  };
}

// 一组授权共用一个临时窗口。无通用输入端口。stdin EOF 要求退出，超时只回收本次启动的进程。
export class ReminderDesk {
  private readonly open: () => Form;
  private readonly visible = new Map<number, { first: number; revision: number; respond: Listener }>();
  private readonly exits = new Set<Promise<void>>();
  private active: { child: Form; stop: () => void } | undefined;
  private number = 0;
  private revision = 0;
  private closing = false;
  constructor(open = openWindow) {
    this.open = open;
  }
  private launch() {
    const child = this.open();
    let stopping = false,
      closed = false;
    let kill: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopping || closed) return;
      stopping = true;
      child.stdin.end();
      kill = setTimeout(() => {
        if (!closed) child.kill("SIGKILL");
      }, CLI_SHUTDOWN_MS);
    };
    const fail = () => {
      if (this.active?.child !== child) return;
      this.active = undefined;
      stop();
      console.error("提醒窗口不可用，请回原网页核对分享。");
      const active = [...this.visible.values()];
      this.visible.clear();
      for (const { respond } of active) respond("dismiss");
    };
    const input = noticeInput((slot, rev, action) => {
      if (this.active?.child !== child) return;
      const item = this.visible.get(slot);
      // 查看和继续只认当前版本。用户可能在收到“等待验证”之前就已关闭或锁屏，
      // 这些取消动作对同一张连续显示的卡片仍有效。收起再显示后重新计版本。
      if (!item || rev < item.first || rev > item.revision) return;
      if (rev === item.revision || action === "dismiss" || action === "refresh") item.respond(action);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        input(chunk);
      } catch {
        fail();
      }
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    const done = new Promise<void>((resolve) => {
      child.once("close", (code) => {
        closed = true;
        clearTimeout(kill);
        if (!stopping) fail();
        else if (code !== 0) console.error("提醒窗口未正常退出。");
        resolve();
      });
    }).finally(() => {
      this.exits.delete(done);
    });
    this.exits.add(done);
    this.active = { child, stop };
    return child;
  }
  view(): Display {
    const slot = ++this.number;
    return (view, respond) => {
      if (this.closing || (!view && !this.visible.has(slot))) return;
      const revision = ++this.revision;
      const frame = displayFrame(slot, revision, view);
      const child = this.active?.child ?? this.launch();
      if (view)
        this.visible.set(slot, { first: this.visible.get(slot)?.first ?? revision, revision, respond });
      else this.visible.delete(slot);
      if (child.stdin.writableLength > 512 * 1024) throw new Error("提醒窗口未响应");
      child.stdin.write(frame, "ascii");
      if (!this.visible.size) {
        this.active?.stop();
        this.active = undefined;
      }
    };
  }
  async close(): Promise<void> {
    this.closing = true;
    this.visible.clear();
    this.active?.stop();
    this.active = undefined;
    await Promise.allSettled([...this.exits]);
  }
}
