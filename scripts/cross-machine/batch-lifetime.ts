/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：批次内取消只传递一次，等待本轮执行器、浏览器和服务完成清理。
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";

// Ctrl+C 可能同时到达控制台和普通账号执行器，终端也可能接着关闭。
// 保持处理函数直到 finally 完成，不能让第二次信号恢复默认的立即退出。
export function watchTermination(controller: AbortController, input?: Readable) {
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const abort = () => {
    controller.abort();
  };
  const interrupt = () => {
    input?.destroy();
  };
  if (controller.signal.aborted) interrupt();
  else controller.signal.addEventListener("abort", interrupt, { once: true });
  for (const signal of signals) process.on(signal, abort);
  return () => {
    controller.signal.removeEventListener("abort", interrupt);
    for (const signal of signals) process.off(signal, abort);
  };
}

export function watchWorker(child: ChildProcessWithoutNullStreams, socket: Socket, signal: AbortSignal) {
  const cancelled = new AbortController();
  const pipes = [child.stdin, child.stdout, child.stderr];
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const stop = () => {
    if (cancelled.signal.aborted) return;
    cancelled.abort();
    // 不能用 exitCode 判定信号是否发过。退出前必须给普通进程时间释放锁和关闭独立进程组。
    child.stdin.destroy();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  };
  child.on("error", stop);
  for (const s of pipes) s.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  socket.once("close", stop);
  if (signal.aborted || socket.destroyed) stop();
  return {
    signal: cancelled.signal,
    closed,
    async close() {
      if (child.exitCode === null && child.signalCode === null) stop();
      await closed;
      signal.removeEventListener("abort", stop);
      socket.off("close", stop);
      child.off("error", stop);
      for (const s of pipes) s.off("error", stop);
    }
  };
}

// 取消时主动结束在途浏览器操作，finally 仍等待同一个关闭结果并核验错误。
export function closeOnAbort(signal: AbortSignal | undefined, dispose: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  const close = () => {
    signal?.removeEventListener("abort", abort);
    return (pending ??= dispose());
  };
  function abort() {
    void close().catch(() => undefined);
  }
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return close;
}
