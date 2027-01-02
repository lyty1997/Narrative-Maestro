/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束每帧方向、阶段和长度。区分原件文件结束与仍需双向复核的传送连接。
 */

import { declaredAction } from "./lab-admission.ts";
import { labClock, normalMs, startCheckMs, startMs } from "./lab-window.ts";
import type { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { guard } from "./lab.ts";
import { entryInput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import {
  controlLimit,
  decodeWire,
  header,
  isWireQuestion,
  wireInteractive,
  wireReply,
  wireRequest,
  workbenchLimit,
  type WireRequest,
  type WritePhase
} from "./managed-service-wire-format.ts";

// 每条连接独立计步，三处传送都只接受本阶段的下一帧。签名和账本状态仍由两端核实。
export function wireSequence(op: WireRequest["op"]) {
  let expected: WritePhase | "ready" | "question" | "final" =
    op === "supply"
      ? "receive"
      : op === "open" || op === "reserve"
        ? op
        : wireInteractive(op)
          ? "question"
          : "final";
  let receiptNonce: string | undefined;
  return (line: Buffer): "answer" | "body" | "final" => {
    const frame = wireReply(op, line);
    if (isWireQuestion(frame)) {
      if ("phase" in frame) {
        guard(frame.phase === expected && frame.nonce !== receiptNonce);
        if (frame.phase === "receive") receiptNonce = frame.nonce;
        expected = frame.phase === "receive" ? "ready" : "final";
      } else {
        guard(op === "stage" || op === "start");
        expected = "final";
      }
      return "answer";
    }
    if ("ready" in frame) {
      guard(expected === "ready");
      expected = "publish";
      return "body";
    }
    guard(expected === "final");
    return "final";
  };
}

// 读首帧也占用接收预算。单调时钟约束事件循环停顿，uptime 另计休眠。
export function wireBudget(parent: AbortSignal) {
  const clock = labClock();
  function window(ms: number, margin = 0) {
    const deadline = clock.window(ms, margin);
    const signal = AbortSignal.any([parent, AbortSignal.timeout(Math.ceil(deadline.remaining()))]);
    function check() {
      signal.throwIfAborted();
      deadline.remaining();
    }
    return { check, signal };
  }
  const normal = window(normalMs, 1000);
  function challenge(op: WireRequest["op"]) {
    return op === "start" ? window(startCheckMs) : normal;
  }
  const dispatch = (action: "stage" | "start") => (action === "start" ? window(startMs) : normal);
  function supply() {
    return window(300_000, 1000);
  }
  return {
    normal,
    get supply() {
      return supply();
    },
    challenge,
    dispatch,
    request(input: WireRequest) {
      if (input.op === "supply") return supply();
      if (input.op === "start") return dispatch(input.op);
      // 168 转交的启动挑战与独立查账共用 check 帧。独立查账仍为普通时限。
      if (input.op === "check")
        return challenge(declaredAction(input.raw.command) === "start" ? "start" : "check");
      return normal;
    }
  };
}

export function wireReader(input: Readable) {
  const source = input.iterator({ destroyOnReturn: false });
  let tail: Buffer | undefined;
  let early: Promise<Buffer> | undefined;
  async function chunk(signal: AbortSignal) {
    signal.throwIfAborted();
    if (tail) {
      const data = tail;
      tail = undefined;
      return data;
    }
    const item = await whileActive(signal, source.next());
    signal.throwIfAborted();
    if (item.done) {
      guard(input.readableEnded && !input.readableAborted && !input.errored);
      return null;
    }
    const value: unknown = item.value;
    guard(Buffer.isBuffer(value) && value.length > 0);
    return value;
  }
  async function end(signal: AbortSignal) {
    guard((await chunk(signal)) === null);
  }
  function clear() {
    guard(
      !early && !tail && !input.readableLength && !input.readableEnded && !input.destroyed && !input.errored
    );
  }
  async function confirmOpen(signal: AbortSignal) {
    // end(最后一个答复) 会先交出完整字节，再在下一轮发出 end。
    // 在交还交付权前先处理同批结束通知，不消费下一帧，也不延长原有期限。
    clear();
    input.read(0);
    await setImmediate(undefined, { signal });
    clear();
  }
  // 交互阶段可能长时间不读下一帧。暂停的迭代器不会主动耗尽读端，半关闭也不会关闭写端。
  // 只有明确进入交互应答阶段，才能由原迭代器提前接收一行。普通清单和原件继续由原读者处理。
  function watch(parent: AbortSignal, quiet = false) {
    clear();
    let silent = quiet;
    let reply: AbortSignal | undefined;
    const lost = new AbortController();
    const signal = AbortSignal.any([parent, lost.signal]);
    const cancel = () => {
      lost.abort();
    };
    const observe = () => {
      if (!input.readableLength) input.read(0);
      if (silent && input.readableLength) cancel();
      // 残帧尚在缓冲区时 Node 不会上报 end。沿用原有读帧上限，不并行读取第二帧。
      if (reply && input.readableLength && !early) {
        early = readLine(reply);
        void early.catch(cancel);
      }
    };
    function detach() {
      input.off("readable", observe);
      for (const event of ["end", "error", "close"]) input.off(event, cancel);
    }
    input.on("readable", observe);
    for (const event of ["end", "error", "close"]) input.once(event, cancel);
    observe();
    function allowReply(active: AbortSignal) {
      silent = false;
      reply = active;
    }
    return { signal, allowReply, detach };
  }
  // 写端可能因背压迟迟不回调。在等待对端下一帧之前，先确保写入也能被读端断开打断。
  async function beforeReply(
    parent: AbortSignal,
    write: (active: AbortSignal) => Promise<void>,
    reply?: AbortSignal
  ) {
    const peer = watch(parent);
    try {
      if (reply) peer.allowReply(reply);
      await write(peer.signal);
    } finally {
      peer.detach();
    }
  }
  async function line(signal: AbortSignal, first = false) {
    if (!early) return readLine(signal, first);
    guard(!first);
    const pending = early;
    early = undefined;
    return whileActive(signal, pending);
  }
  async function readLine(signal: AbortSignal, first = false) {
    const buffer = Buffer.allocUnsafe(controlLimit);
    let count = 0,
      legacy = false;
    for (;;) {
      const src = await chunk(signal);
      if (!src) {
        guard(legacy && count > 0);
        return buffer.subarray(0, count);
      }
      if (!count) legacy = first && src[0] !== header[0];
      const pos = legacy ? -1 : src.subarray(0, controlLimit - count).indexOf(10);
      const size = pos < 0 ? src.length : pos + 1;
      guard(size <= controlLimit - count);
      src.copy(buffer, count, 0, size);
      count += size;
      if (pos >= 0) {
        if (size < src.length) tail = src.subarray(size);
        return buffer.subarray(0, count);
      }
      guard(legacy || count < controlLimit);
    }
  }
  async function first(signal: AbortSignal) {
    const bytes = await line(signal, true);
    if (bytes[0] !== header[0]) {
      entryInput(bytes);
      return { bytes, request: null };
    }
    const request = decodeWire(bytes, wireRequest);
    if (wireInteractive(request.op)) await confirmOpen(signal);
    else await end(signal);
    return { bytes, request };
  }
  async function* body(bytes: number, signal: AbortSignal, waitForEof = true) {
    guard(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= workbenchLimit);
    let left = bytes;
    while (left > 0) {
      const data = await chunk(signal);
      guard(data && data.length <= left);
      left -= data.length;
      if (!left) {
        // 文件须正常读尽才能发出尾块。线上读够后还要回答发布挑战，半关闭必须拒绝。
        if (waitForEof) await end(signal);
        else await confirmOpen(signal);
      }
      yield data;
    }
  }
  return { first, line, clear, confirmOpen, end, body, watch, beforeReply };
}
export type WireReader = ReturnType<typeof wireReader>;

// 读取原件阻塞期间，接收方关闭连接或抢发发布挑战都应取消本次传送。
// 尾块交给写端后，合法的下一帧可能比写回调先到，只解除静默检查，保留断开监听。
export async function transmitBody(
  source: WireReader,
  peer: WireReader,
  output: Writable,
  bytes: number,
  signal: AbortSignal,
  file: boolean,
  check: () => void
) {
  const quiet = peer.watch(signal, true);
  let left = bytes;
  try {
    for await (const data of source.body(bytes, quiet.signal, file)) {
      check();
      peer.clear();
      left -= data.length;
      if (!left) quiet.allowReply(signal);
      await writeWire(output, data, quiet.signal);
    }
  } finally {
    quiet.detach();
  }
}

export async function writeWire(to: Writable, data: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  guard(to.writable && !to.destroyed && !to.errored);
  await whileActive(
    signal,
    new Promise<void>((resolve, reject) => {
      to.write(data, (error) => {
        if (error) reject(error);
        else resolve();
      });
    })
  );
  signal.throwIfAborted();
}
