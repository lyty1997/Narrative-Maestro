/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限制每帧字节、读写时间和方向。转送原件前留住最后一字节，防止异常断开被当成完整输入。
 */

import { uptime } from "node:os";
import type { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { guard } from "./lab.ts";
import { entryInput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { controlLimit, decodeWire, header, wireRequest } from "./managed-service-wire-format.ts";

// 读首帧也占用接收预算。单调时钟约束事件循环停顿，uptime 另计休眠。
export function wireBudget(parent: AbortSignal) {
  const begin = performance.now(),
    boot = uptime();
  function window(ms: number) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(ms)]);
    function check() {
      signal.throwIfAborted();
      const elapsed = performance.now() - begin,
        suspended = (uptime() - boot) * 1000;
      guard(elapsed >= 0 && suspended >= 0 && elapsed < ms && suspended + 1000 < ms);
    }
    return { check, signal };
  }
  return { normal: window(30000), supply: window(300000) };
}

export function wireReader(input: Readable) {
  const source = input.iterator({ destroyOnReturn: false });
  let tail: Buffer | undefined;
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
    guard(!tail && !input.readableLength && !input.readableEnded && !input.destroyed && !input.errored);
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
  // 不取走任何协议字节，只促使已到达的 EOF 发出 end。送出末帧后才允许对端结束输入。
  function watch(parent: AbortSignal) {
    clear();
    const lost = new AbortController();
    const signal = AbortSignal.any([parent, lost.signal]);
    const cancel = () => {
      lost.abort();
    };
    const observe = () => {
      if (!input.readableLength) input.read(0);
    };
    function detach() {
      input.off("readable", observe);
      for (const event of ["end", "error", "close"]) input.off(event, cancel);
    }
    input.on("readable", observe);
    for (const event of ["end", "error", "close"]) input.once(event, cancel);
    observe();
    return { signal, detach };
  }
  async function line(signal: AbortSignal, first = false) {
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
    if (request.op === "stage" || request.op === "start") await confirmOpen(signal);
    if (request.op === "finish" || request.op === "check") await end(signal);
    return { bytes, request };
  }
  async function* body(bytes: number, signal: AbortSignal) {
    let left = bytes;
    while (left > 0) {
      const data = await chunk(signal);
      guard(data && data.length <= left);
      left -= data.length;
      if (!left) await end(signal);
      yield data;
    }
  }
  return { first, line, clear, confirmOpen, end, body, watch };
}
export type WireReader = ReturnType<typeof wireReader>;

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
