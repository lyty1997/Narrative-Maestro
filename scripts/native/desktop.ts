/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验配套窗口后只通过匿名管道收发界面动作。结束窗口时取消在途核验。
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileHash, inspect } from "./files.ts";
import { windowsDesktop } from "./package.ts";

declare const __MAESTRO_DESKTOP_SHA__: string;
export type DesktopAction = (fields: string[], signal: AbortSignal) => Promise<string[]>;
export class DisplayError extends Error {}
export async function desktop(mode: "setup" | "home" | "unregistered", act: DesktopAction) {
  const dir = dirname(process.execPath);
  const exe = join(dir, windowsDesktop);
  if (process.platform !== "win32" || inspect(exe + ".config") || fileHash(exe) !== __MAESTRO_DESKTOP_SHA__)
    throw Error();
  const ui = spawn(exe, [mode], {
    cwd: dir,
    windowsHide: false,
    shell: false,
    stdio: ["pipe", "pipe", "ignore"]
  });
  const life = new AbortController();
  let active: AbortController | undefined;
  const stop = () => {
    life.abort();
    active?.abort();
  };
  const done = new Promise<number>((resolve) => {
    ui.once("close", (code) => {
      stop();
      resolve(code ?? 1);
    });
    ui.once("error", () => {
      stop();
      resolve(1);
    });
  });
  ui.stdin.on("error", stop);
  const input = createInterface({ input: ui.stdout, crlfDelay: Infinity });
  let task: Promise<void> | undefined;
  input.on("line", (line) => {
    if (line === "cancel") {
      active?.abort();
      return;
    }
    if (task || line.length > 32768 || life.signal.aborted) {
      stop();
      ui.kill();
      return;
    }
    active = new AbortController();
    const signal = active.signal;
    const fields = line.split("\t").map((x) => Buffer.from(x, "base64").toString("utf8"));
    task = act(fields, signal)
      .catch((error: unknown) => [
        "error",
        error instanceof DisplayError ? error.message : "操作未完成。请核对程序版本、目录权限与写作机状态。"
      ])
      .then((reply) => {
        if (!life.signal.aborted)
          ui.stdin.write(
            (signal.aborted ? ["error", "操作已停止，请刷新核对。"] : reply)
              .map((x) => Buffer.from(x, "utf8").toString("base64"))
              .join("\t") + "\n"
          );
      })
      .finally(() => {
        task = undefined;
        active = undefined;
      });
  });
  try {
    const status = await done;
    await task;
    return status;
  } finally {
    input.close();
    ui.stdin.destroy();
  }
}
