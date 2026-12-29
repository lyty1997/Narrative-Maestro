/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在开发控制端核对写作机结果，并在交付边界内收尾两端任务。
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";

// 证书交付后，控制端在等待写作机的最终结果。只传递格式受限的阶段和错误码，
// 不能回显进程输出，也不能把交付之后的失败归给上一个控制步骤。
export function originFailure(output: string, delivered: boolean, previous: string) {
  const failure = /^\{"scope":"e03","failed":"([a-z0-9-]{1,48})"(?:,"reason":"([A-Z0-9_]{3,24})")?\}$/mu.exec(
    output
  );
  const phase = failure?.[1];
  const step = delivered ? "164-" + (phase ?? "result") : previous;
  return { step, phase, reason: failure?.[2] };
}

// 控制端只能在尚未尝试交付服务端证书时取消安装。SSH 回执丢失时，
// 桌面可能已经收到证书，必须保留现场，按设备禁用记录走正常回收。
type Desktop = (op: string, extra?: Record<string, unknown>) => string[];
export function watchInstallation() {
  let pending: Desktop | undefined;
  let handedOff = false;
  return {
    bind:
      (send: Desktop): Desktop =>
      (op, extra) => {
        if (op === "start") pending = send;
        if (op === "deliver" || op === "collect") {
          pending = undefined;
          handedOff = true;
        }
        return send(op, extra);
      },
    collected() {
      handedOff = false;
    },
    cancel() {
      if (handedOff) return "HOLD - verify desktop and device records";
      const send = pending;
      pending = undefined;
      if (!send) return;
      try {
        if (send("cancel-install").at(-1) === "UNPAIRED CLEAN") return "UNPAIRED CLEAN";
      } catch {
        // 无回执或桌面核身失败都不能确认清理。不重试、不回显远端输出。
      }
      return "UNPAIRED HOLD";
    }
  };
}

async function waitClose(done: Promise<number | null>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      done,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
        }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 只限制控制端对本次 SSH 子进程的等待。超过写作机控制连接的 30 分钟窗口后
// 另留 5 分钟收尾，超时只关闭本地传输，绝不由此推断远端已退出或已回收。
export function watchOrigin(
  proc: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "kill" | "unref"> & {
    once(event: "error", listener: () => void): void;
    once(event: "close", listener: (code: number | null) => void): void;
  }
) {
  let failed = false;
  const fail = () => {
    failed = true;
  };
  const pipes = [proc.stdin, proc.stdout, proc.stderr];
  for (const pipe of pipes) pipe.on("error", fail);
  proc.once("error", fail);
  const closed = new Promise<number | null>((resolve) => {
    proc.once("close", resolve);
  });
  return {
    failed: () => failed,
    async finish() {
      const code = await waitClose(closed, 35 * 60_000);
      if (code !== undefined) return failed ? null : code;
      for (const pipe of pipes) pipe.destroy();
      try {
        proc.kill();
      } finally {
        if ((await waitClose(closed, 5000)) === undefined) proc.unref();
      }
      return undefined;
    }
  };
}
