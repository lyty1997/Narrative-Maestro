/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：设备配对的单连接逐行收发，拒绝多帧、无效编码和超限内容，对端断开后回收监听。
 */

import { once } from "node:events";
import { connect, type Socket } from "node:net";
import type { z } from "zod";
import { uniqueObject } from "../services/cli-device.ts";

const limit = 64 * 1024;
export const pairingSocket = "/run/nm-device-pairing.sock";

export class Channel {
  readonly #socket: Socket;
  readonly #signal: AbortSignal;
  readonly #closed: Promise<void>;
  readonly #abort = (): void => {
    this.#socket.destroy();
  };
  constructor(socket: Socket, signal: AbortSignal) {
    this.#socket = socket;
    this.#signal = signal;
    this.#closed = new Promise((resolve) =>
      socket.once("close", () => {
        signal.removeEventListener("abort", this.#abort);
        resolve();
      })
    );
    socket.on("error", this.#abort);
    signal.addEventListener("abort", this.#abort, { once: true });
    if (signal.aborted) this.#abort();
  }
  async send(frame: unknown): Promise<void> {
    this.#signal.throwIfAborted();
    const bytes = Buffer.from(JSON.stringify(frame) + "\n");
    if (bytes.length > limit + 1) throw new Error("设备帧过大");
    await new Promise<void>((resolve, reject) => {
      this.#socket.write(bytes, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  async read<T>(schema: z.ZodType<T>): Promise<T> {
    this.#signal.throwIfAborted();
    const buf = Buffer.alloc(limit);
    let n = 0;
    for await (const chunk of this.#socket.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) break;
      const end = chunk.indexOf(10);
      const size = end === -1 ? chunk.length : end;
      if (size + n > limit || chunk.includes(13) || (end !== -1 && end !== chunk.length - 1)) break;
      chunk.copy(buf, n, 0, size);
      n += size;
      if (end !== -1)
        return uniqueObject(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, n)),
          schema
        );
    }
    throw new Error("配对连接中断或帧无效");
  }
  async close(): Promise<void> {
    this.#socket.destroy();
    await this.#closed;
  }
}

export async function dial<T>(
  target: { host: string; port: number } | { path: string },
  signal: AbortSignal,
  run: (channel: Channel, socket: Socket) => Promise<T>
): Promise<T> {
  signal.throwIfAborted();
  const socket = connect(target);
  const channel = new Channel(socket, signal);
  try {
    await once(socket, "connect", { signal });
    return await run(channel, socket);
  } finally {
    await channel.close();
  }
}
