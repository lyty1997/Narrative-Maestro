/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定普通身份只转送规定方向的帧，不能选择目标或用提前半关闭替代收件结束。
 */

import type { Readable, Writable } from "node:stream";
import { connectEntry, endEntry, submitEntry } from "./managed-service-entry-channel.ts";
import { controllerAnswer, decodeWire, wireReply } from "./managed-service-wire-format.ts";
import { wireBudget, wireReader, writeWire } from "./managed-service-wire-io.ts";

export async function relayEntry(input: Readable, output: Writable, link: AbortSignal, recheck: () => void) {
  const windows = wireBudget(link);
  const remote = wireReader(input);
  const { bytes, request } = await remote.first(windows.normal.signal);
  recheck();
  windows.normal.check();
  if (!request) {
    const result = await submitEntry(bytes, windows.normal.signal);
    recheck();
    windows.normal.check();
    await writeWire(output, result, windows.normal.signal);
    return;
  }
  const window = request.op === "supply" ? windows.supply : windows.normal;
  await connectEntry(window.signal, async (socket, signal) => {
    const local = wireReader(socket);
    const conversation = request.op === "stage" || request.op === "start";
    window.check();
    await writeWire(socket, bytes, signal);
    if (request.op === "supply") {
      for await (const chunk of remote.body(request.bytes, signal)) {
        window.check();
        await writeWire(socket, chunk, signal);
      }
    }
    if (!conversation) {
      recheck();
      window.check();
      await endEntry(socket, undefined, signal);
    }
    for (;;) {
      const line = await local.line(signal);
      const frame = wireReply(request.op, line);
      recheck();
      window.check();
      if (!conversation) {
        await local.end(signal);
        window.check();
        await writeWire(output, line, signal);
        return;
      }
      remote.clear();
      local.clear();
      await writeWire(output, line, signal);
      if (!("nonce" in frame)) {
        await remote.end(signal);
        await endEntry(socket, undefined, signal);
        await local.end(signal);
        window.check();
        return;
      }
      const answer = await remote.line(signal);
      decodeWire(answer, controllerAnswer);
      remote.clear();
      local.clear();
      recheck();
      window.check();
      await writeWire(socket, answer, signal);
    }
  });
}
