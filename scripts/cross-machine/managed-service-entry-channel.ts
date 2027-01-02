/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定 Unix 流两端核验内核 UID，每条连接只处理一次原清单或按用途限定的交互。
 */

import { once } from "node:events";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { guard } from "./lab.ts";
import { entryInput, entryOutput } from "./managed-service-entry-envelope.ts";
import { entrySocket } from "./managed-service-entry-policy.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import {
  wireBudget,
  wireReader,
  wireSequence,
  writeWire,
  type WireReader
} from "./managed-service-wire-io.ts";
import { controlLimit, wireInteractive, type WireRequest } from "./managed-service-wire-format.ts";

const limit = controlLimit;

export async function readEntry(stream: Readable, signal: AbortSignal) {
  signal.throwIfAborted();
  const chunks: Buffer[] = [];
  let length = 0;
  const cancel = () => {
    stream.destroy();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // 不按行接受前缀，禁止第一份清单在第二份到达前抢先执行。
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      guard(Buffer.isBuffer(chunk) && chunk.length <= limit - length);
      length += chunk.length;
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    guard(stream.readableEnded && !stream.readableAborted && length > 0);
    return Buffer.concat(chunks, length);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function endEntry(socket: Socket, bytes: Buffer | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  guard(!socket.destroyed && (!bytes || (bytes.length > 0 && bytes.length <= limit)));
  const flushed = finished(socket, { readable: false, cleanup: true, signal });
  if (bytes) socket.end(bytes);
  else socket.end();
  await flushed;
  guard(socket.writableFinished);
}

async function usingPeer<T>(socket: Socket, signal: AbortSignal, work: (active: AbortSignal) => Promise<T>) {
  const lost = new AbortController();
  const cancel = () => {
    lost.abort();
    socket.destroy();
  };
  socket.on("error", cancel);
  socket.once("close", () => {
    if (!socket.readableEnded || !socket.writableFinished) cancel();
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    return await work(AbortSignal.any([signal, lost.signal]));
  } finally {
    signal.removeEventListener("abort", cancel);
    socket.destroy();
  }
}

export type FramedEntry = (
  request: WireRequest,
  reader: WireReader,
  send: (bytes: Buffer, deadline?: AbortSignal) => Promise<void>,
  window: ReturnType<typeof wireBudget>["normal"]
) => Promise<Buffer>;

export function receiveEntry(
  socket: Socket,
  uid: number,
  signal: AbortSignal,
  handle: (input: Buffer, active: AbortSignal, check: () => void) => Promise<Buffer>,
  framed?: FramedEntry
) {
  return usingPeer(socket, signal, async (active) => {
    const windows = wireBudget(active);
    const { normal } = windows;
    guard(uid > 0 && (await whileActive(normal.signal, peerUid(socket))) === uid);
    const reader = wireReader(socket);
    const { bytes, request } = await reader.first(normal.signal);
    normal.check();
    if (!request) {
      const result = await handle(bytes, normal.signal, normal.check);
      entryOutput(result);
      normal.check();
      await endEntry(socket, result, normal.signal);
      return;
    }
    guard(framed);
    const window = windows.request(request);
    const next = wireSequence(request.op);
    const peer = wireInteractive(request.op) ? reader.watch(window.signal) : undefined;
    let receiving = false;
    const delivery = peer
      ? {
          signal: peer.signal,
          check() {
            peer.signal.throwIfAborted();
            // ready 到发布挑战之间，合法原件可以积压在读缓冲区。长度和尾随字节由 body 核实。
            if (!receiving) reader.clear();
            window.check();
          }
        }
      : window;
    const result = await framed(
      request,
      reader,
      async (frame, deadline) => {
        const turn = next(frame);
        const sending = deadline ? AbortSignal.any([delivery.signal, deadline]) : delivery.signal;
        guard(peer && turn !== "final");
        await reader.confirmOpen(sending);
        window.check();
        receiving = turn === "body";
        await writeWire(socket, frame, sending);
      },
      delivery
    ).finally(() => peer?.detach());
    delivery.check();
    guard(next(result) === "final");
    if (peer) {
      reader.clear();
      await writeWire(socket, result, window.signal);
      await reader.end(window.signal);
      window.check();
      await endEntry(socket, undefined, window.signal);
    } else await endEntry(socket, result, window.signal);
  });
}

// 不能由参数、原始命令、请求字段或环境变量选择目的地。
export function connectEntry<T>(
  signal: AbortSignal,
  run: (socket: Socket, active: AbortSignal) => Promise<T>
) {
  const socket = new Socket({ allowHalfOpen: true });
  return usingPeer(socket, signal, async (active) => {
    const connected = once(socket, "connect", { signal: active });
    socket.connect(entrySocket);
    await connected;
    guard((await whileActive(active, peerUid(socket))) === 0);
    return run(socket, active);
  });
}

export function submitEntry(input: Buffer, signal: AbortSignal) {
  const raw = Buffer.from(input);
  entryInput(raw);
  return connectEntry(signal, async (socket, active) => {
    await endEntry(socket, raw, active);
    const result = await readEntry(socket, active);
    entryOutput(result);
    return result;
  });
}
