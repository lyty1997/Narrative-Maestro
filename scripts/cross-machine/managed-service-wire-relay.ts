/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定普通身份只转送规定方向的帧，不能选择目标或用提前半关闭替代收件结束。
 */

import type { Readable, Writable } from "node:stream";
import { connectEntry, endEntry, submitEntry } from "./managed-service-entry-channel.ts";
import { controllerAnswer, decodeWire, wireInteractive } from "./managed-service-wire-format.ts";
import { transmitBody, wireBudget, wireReader, wireSequence, writeWire } from "./managed-service-wire-io.ts";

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
  const conversation = wireInteractive(request.op);
  const next = wireSequence(request.op);
  const peer = conversation ? remote.watch(window.signal) : undefined;
  await connectEntry(peer?.signal ?? window.signal, async (socket, signal) => {
    const local = wireReader(socket);
    window.check();
    await local.beforeReply(
      signal,
      async (active) => {
        await writeWire(socket, bytes, active);
        if (!conversation) {
          recheck();
          window.check();
          await endEntry(socket, undefined, active);
        }
      },
      conversation ? signal : undefined
    );
    for (;;) {
      const line = await local.line(signal);
      const turn = next(line);
      const challenge = turn === "answer" ? wireBudget(signal).normal : undefined;
      recheck();
      window.check();
      if (!conversation) {
        await local.end(signal);
        window.check();
        await writeWire(output, line, signal);
        return;
      }
      await remote.confirmOpen(challenge?.signal ?? signal);
      await local.confirmOpen(challenge?.signal ?? signal);
      window.check();
      if (turn === "final") {
        peer?.detach();
        await writeWire(output, line, signal);
        await remote.end(signal);
        await endEntry(socket, undefined, signal);
        await local.end(signal);
        window.check();
        return;
      }
      if (turn === "body") {
        if (request.op !== "supply") throw Error("收件阶段不符");
        await local.beforeReply(signal, (active) => writeWire(output, line, active));
        await transmitBody(remote, local, socket, request.bytes, signal, false, window.check);
        continue;
      }
      // 服务在等答复时必须保持连接，收件的五分钟总预算不能放宽单次核对时限。
      if (!challenge) throw Error("缺少本次问答");
      challenge.check();
      const silent = local.watch(challenge.signal, true);
      try {
        await writeWire(output, line, silent.signal);
        const answer = await remote.line(silent.signal);
        decodeWire(answer, controllerAnswer);
        await remote.confirmOpen(silent.signal);
        local.clear();
        recheck();
        window.check();
        challenge.check();
        silent.allowReply(signal);
        await writeWire(socket, answer, silent.signal);
        challenge.check();
      } finally {
        silent.detach();
      }
    }
  }).finally(() => peer?.detach());
}
