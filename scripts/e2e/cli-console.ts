/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在实答演练内按顺序读取场景和产品命令，接到停止信号立刻结束等待输入。
 */

import { interactiveCli } from "../lib/cli-input-mode.mjs";
import { commands, type Foreground } from "../maestro/commands.ts";
import { lines } from "../maestro/input.ts";
import type { ConsoleSession } from "./cli-writing.ts";

// 只在命令生成器暂停处理上一条指令时读演练选项，控制输入不进入产品命令或请求。
export interface Rehearsal extends ConsoleSession {
  prompt(hint: string): Promise<string>;
}

export async function inTerminal(work: (session: Rehearsal) => Promise<void>) {
  if (!interactiveCli(["cli-m1", "--interactive"])) throw new Error("需要交互终端");
  const foreground: Foreground = {
    print(text) {
      console.log(text);
      return Promise.resolve();
    }
  };
  const raw = lines(process.stdin);
  const stream = commands(raw, foreground);
  async function prompt(hint: string) {
    await foreground.print(hint);
    const next = await raw.next();
    if (next.done || typeof next.value !== "string" || next.value.trim() === "exit")
      throw new Error("终端演练提前结束。");
    return next.value.trim();
  }
  const cancellation = new AbortController();
  function cancel() {
    cancellation.abort();
    process.stdin.destroy();
  }
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, cancel);
  try {
    await work({ stream, foreground, prompt });
  } catch (error) {
    if (!cancellation.signal.aborted) throw error;
    console.error("演练已中断，本次验收未完成。");
    process.exitCode = 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
    await stream.return(undefined);
    await raw.return(undefined);
  }
}
