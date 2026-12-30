/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定 Unix 流两端核验内核 UID，一次只传一个有界文档，正常半关闭后才允许处理。
 */

import { once } from "node:events";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { guard } from "./lab.ts";
import { entryInput, entryOutput } from "./managed-service-entry-envelope.ts";
import { entrySocket } from "./managed-service-entry-policy.ts";

const limit = 64 * 1024;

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

async function send(socket: Socket, bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  guard(!socket.destroyed && bytes.length > 0 && bytes.length <= limit);
  const flushed = finished(socket, { readable: false, cleanup: true, signal });
  socket.end(bytes);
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

export function receiveEntry(
  socket: Socket,
  uid: number,
  signal: AbortSignal,
  handle: (input: Buffer, active: AbortSignal) => Promise<Buffer>
) {
  return usingPeer(socket, signal, async (active) => {
    guard(uid > 0 && (await peerUid(socket)) === uid);
    active.throwIfAborted();
    const input = await readEntry(socket, active);
    entryInput(input);
    active.throwIfAborted();
    const result = await handle(input, active);
    entryOutput(result);
    await send(socket, result, active);
  });
}

// 不能由参数、原始命令、请求字段或环境变量选择目的地。
export function submitEntry(input: Buffer, signal: AbortSignal) {
  const raw = Buffer.from(input);
  entryInput(raw);
  const socket = new Socket({ allowHalfOpen: true });
  return usingPeer(socket, signal, async (active) => {
    const connected = once(socket, "connect", { signal: active });
    socket.connect(entrySocket);
    await connected;
    guard((await peerUid(socket)) === 0);
    await send(socket, raw, active);
    const result = await readEntry(socket, active);
    entryOutput(result);
    return result;
  });
}
