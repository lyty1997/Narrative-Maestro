/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本人在本机终端输入一次性设备码，输入期间禁止回显并在退出时恢复终端。
 */

import type { Readable } from "node:stream";

type Terminal = Readable & { isTTY: boolean; isRaw: boolean; setRawMode(value: boolean): unknown };

// 逐次输入只接受一行，丢弃换行后的粘贴内容。不把短码交给 readline 历史或错误对象。
export function readDeviceCode(input: Terminal, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!input.isTTY || input.isRaw) throw new Error("需要本机交互终端");
  return new Promise((resolve, reject) => {
    let value = "";
    const end = (code?: string): void => {
      input.off("data", data);
      input.off("end", cancel);
      input.off("close", cancel);
      input.off("error", cancel);
      signal.removeEventListener("abort", cancel);
      input.pause();
      value = "";
      try {
        input.setRawMode(false);
      } catch {
        reject(new Error("无法恢复终端"));
        return;
      }
      if (code === undefined) reject(new Error("本次连接已取消"));
      else resolve(code);
    };
    const cancel = (): void => {
      end();
    };
    const data = (chunk: Buffer | string): void => {
      for (const c of chunk.toString()) {
        if (c === "\r" || c === "\n") {
          end(value);
          return;
        }
        if (c === "\x03" || c === "\x04" || c === "\x1b") {
          cancel();
          return;
        }
        if (c === "\b" || c === "\x7f") value = value.slice(0, -1);
        else if (/^[a-z0-9 -]$/i.test(c) && value.length < 16) value += c;
        else {
          cancel();
          return;
        }
      }
    };
    input.setRawMode(true);
    signal.addEventListener("abort", cancel, { once: true });
    input.once("end", cancel);
    input.once("close", cancel);
    input.once("error", cancel);
    input.on("data", data);
    input.resume();
  });
}
