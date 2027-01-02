/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：准备端只读写父子进程独占的管道。每次一问一答，半帧和非预期断开均停机。
 */
import type { ChildProcess } from "node:child_process";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { guard } from "./lab.ts";

export interface PrivatePipes {
  readonly input: Readable;
  readonly output: Writable;
}

// 普通准备进程只继承父进程专门创建的 fd 3，不使用终端、标准输出或可寻址的监听器。
function pair(pipe: Socket) {
  guard(
    process.platform === "linux" &&
      !pipe.remoteAddress &&
      !pipe.remotePort &&
      !pipe.connecting &&
      pipe.readable &&
      pipe.writable
  );
  pipe.allowHalfOpen = true;
  return { input: pipe, output: pipe };
}
export function preparerEnd() {
  guard(fstatSync(3).isSocket());
  return pair(new Socket({ fd: 3, allowHalfOpen: true }));
}
export function serviceEnd(child: ChildProcess) {
  const closed = new Promise<number | null>((resolve) => {
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    child.once("close", (code, signal) => {
      resolve(failed || signal ? null : code);
    });
  });
  // Node 类型预留两个额外描述符，运行时数组长度由实际 spawn 的 stdio 决定。
  const descriptors: readonly unknown[] = child.stdio;
  const pipe = descriptors[3];
  guard(descriptors.length === 4 && !child.stdin && !child.stdout && !child.stderr && pipe instanceof Socket);
  return { ...pair(pipe), closed };
}

// 小帧只含操作、请求摘要、轮次和校验值。唯一大帧是本机禁用行，受原归档上限约束。
const small = 4096;
const large = 2 * 1024 * 1024 + small;
const invalid = () => Error("准备管道未完成");
export async function whileActive<T>(signal: AbortSignal, operation: Promise<T>) {
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => {
        reject(invalid());
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      void operation.then(resolve, reject);
    });
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
export function privateFrames({ input, output }: PrivatePipes, parent: AbortSignal, worker: boolean) {
  const stop = new AbortController();
  const signal = stop.signal;
  const max = worker ? small : large;
  let pending: ((frame: unknown) => void) | undefined;
  let last = false;
  let written = false;
  let acceptingEnd = false;
  let complete = false;
  let used = 0;
  let storage: Buffer | undefined;
  function cancel() {
    if (complete || signal.aborted) return;
    stop.abort(invalid());
    pending = undefined;
    storage = undefined;
    input.off("data", take);
    input.destroy();
    output.destroy();
    parent.removeEventListener("abort", cancel);
  }
  function take(data: Buffer) {
    try {
      signal.throwIfAborted();
      guard(pending && Buffer.isBuffer(data) && data.length && used + data.length <= max);
      const lf = data.indexOf(10);
      guard(lf < 0 || lf === data.length - 1);
      if (!storage || storage.length < used + data.length) {
        const next = Buffer.allocUnsafe(Math.min(max, Math.max(used * 2, used + data.length)));
        storage?.copy(next, 0, 0, used);
        storage = next;
      }
      data.copy(storage, used);
      used += data.length;
      if (lf < 0) return;
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        storage.subarray(0, used - 1)
      );
      const frame: unknown = JSON.parse(raw);
      guard(raw === JSON.stringify(frame));
      const accept = pending;
      pending = undefined;
      storage = undefined;
      used = 0;
      if (last) acceptingEnd = true;
      accept(frame);
    } catch {
      cancel();
    }
  }
  input.on("error", cancel);
  output.on("error", cancel);
  input.on("end", () => {
    if (!acceptingEnd) cancel();
  });
  input.on("close", () => {
    if (!input.readableEnded) cancel();
  });
  output.on("close", () => {
    if (!output.writableFinished) cancel();
  });
  parent.addEventListener("abort", cancel, { once: true });
  if (parent.aborted || input.destroyed || output.destroyed || input.readableEnded || output.writableEnded)
    cancel();
  input.on("data", take);

  return {
    signal,
    cancel,
    async read(final = false) {
      signal.throwIfAborted();
      guard(!pending && !acceptingEnd && !complete);
      last = final;
      return whileActive(
        signal,
        new Promise<unknown>((resolve) => {
          pending = resolve;
        })
      );
    },
    async send(frame: unknown, final = false) {
      signal.throwIfAborted();
      guard(!written && !complete && !output.writableEnded);
      const bytes = Buffer.from(JSON.stringify(frame) + "\n");
      guard(bytes.length <= (worker ? large : small));
      written = true;
      if (final) acceptingEnd = true;
      return whileActive(
        signal,
        new Promise<void>((resolve, reject) => {
          output.write(bytes, (error) => {
            if (error) reject(invalid());
            else resolve();
          });
        })
      ).finally(() => {
        written = false;
      });
    },
    async end() {
      signal.throwIfAborted();
      guard(acceptingEnd && !pending && !written && !complete);
      await Promise.all([
        finished(input, { readable: true, writable: false, cleanup: true, signal }),
        finished(output, { readable: false, writable: true, cleanup: true, signal }),
        new Promise<void>((resolve) => {
          output.end(resolve);
        })
      ]);
      signal.throwIfAborted();
      complete = true;
      parent.removeEventListener("abort", cancel);
      input.off("data", take);
    }
  };
}
