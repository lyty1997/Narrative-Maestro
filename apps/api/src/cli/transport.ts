/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在受限 Unix 套接字上验证内核对端和登录公钥，逐帧限时，停服先清连接再等待在途事务。
 */

import { once } from "node:events";
import { chmodSync, lstatSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { deviceRegistry, type CliService } from "@narrative-maestro/core";
import {
  CLI_CONFIG,
  CLI_WRITER_STATUS,
  WriterStatusSchema,
  CLI_FRAME_BYTES,
  CLI_SOCKET,
  CLI_REQUEST_MS,
  CLI_IDLE_MS,
  CLI_LIFETIME_MS,
  SshFingerprintSchema,
  type SshRegistry
} from "@narrative-maestro/shared";
import { rootLogger } from "../lib/logger.ts";
import { peerUid } from "./peer.ts";
import { writingConnection } from "./connection.ts";

interface Source {
  readonly path: string;
  registry(): SshRegistry;
}
export interface CliTransport {
  close(): Promise<void>;
}

function protectedRegistry(): SshRegistry {
  const folder = lstatSync(dirname(CLI_CONFIG));
  const file = lstatSync(CLI_CONFIG);
  if (
    folder.uid !== 0 ||
    !folder.isDirectory() ||
    folder.mode & 0o022 ||
    file.uid !== 0 ||
    !file.isFile() ||
    file.nlink !== 1 ||
    file.mode & 0o022 ||
    file.size > 1024 * 1024
  )
    throw new Error("受限连接登记必须由管理员独占维护");
  return deviceRegistry(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(CLI_CONFIG))
  );
}

export async function openCliTransport(service: CliService): Promise<CliTransport | undefined> {
  if (process.platform !== "linux" || !lstatSync(CLI_CONFIG, { throwIfNoEntry: false })) return;
  const dir = lstatSync(dirname(CLI_SOCKET));
  const { transportUid } = protectedRegistry();
  if (
    !process.getuid ||
    process.getuid() === 0 ||
    process.getuid() === transportUid ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid() ||
    (dir.mode & 0o027) !== 0 ||
    !(dir.mode & 0o2000)
  )
    throw new Error("写作机和专用账号必须隔离，套接字目录须由写作服务独占维护");
  return listenCliTransport(service, { path: CLI_SOCKET, registry: protectedRegistry });
}

function reply(socket: Socket, bytes: Buffer): Promise<void> {
  if (bytes.length > CLI_FRAME_BYTES || bytes.includes(10) || bytes.includes(13))
    throw new Error("响应帧不合规");
  return new Promise((resolve, reject) => {
    socket.write(Buffer.concat([bytes, Buffer.from("\n")]), (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// 身份检查已在入口完成。这里仅在内核确认本机管理员后生成响应。
export async function writerStatus(service: CliService, registry: SshRegistry): Promise<Buffer | undefined> {
  const pending = await service.pairing.pendingDevices(registry.devices);
  if (!pending) return;
  const result = WriterStatusSchema.parse({
    v: 2,
    uid: process.getuid?.(),
    transportUid: registry.transportUid,
    ...(pending.length && { pending })
  });
  return Buffer.from(JSON.stringify(result));
}

async function accept(socket: Socket, service: CliService, source: Source): Promise<void> {
  const gone = (): boolean => socket.destroyed;
  const drop = (): void => {
    socket.destroy();
  };
  socket.once("error", drop);
  const lifetime = setTimeout(drop, CLI_LIFETIME_MS);
  let timer = setTimeout(drop, CLI_REQUEST_MS);
  let buffer = Buffer.alloc(50);
  const start = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(drop, ms);
  };
  try {
    const uid = source.registry().transportUid;
    const peer = await peerUid(socket);
    const management = peer === 0 && uid !== 0;
    if (!management && peer !== uid) return;
    // 只有固定入口才能先写这一行。之后所有字节均视为不受信的 v2 请求。
    let send: ReturnType<typeof writingConnection> | undefined;
    let used = 0;
    for await (const incoming of socket) {
      if (!Buffer.isBuffer(incoming) || socket.destroyed) return;
      let offset = 0;
      while (offset < incoming.length) {
        if (!used) start(CLI_REQUEST_MS);
        const lf = incoming.indexOf(10, offset);
        const size = (lf === -1 ? incoming.length : lf) - offset;
        if (!send && size + used > buffer.length) return;
        // 多留一字节即可证明超限。走同一请求上下文和 413 错误封套，停止后续取帧。
        if (send && size + used > CLI_FRAME_BYTES) {
          incoming.copy(buffer, used, offset, offset + buffer.length - used);
          const result = await send(buffer);
          if (!gone()) await reply(socket, result.body);
          return;
        }
        incoming.copy(buffer, used, offset, offset + size);
        used += size;
        if (lf === -1) break;
        const frame = buffer.subarray(0, used);
        if (management) {
          if (lf !== incoming.length - 1 || !frame.equals(Buffer.from(CLI_WRITER_STATUS))) return;
          const registry = source.registry();
          if (registry.transportUid !== uid) return;
          const result = await writerStatus(service, registry);
          if (result) await reply(socket, result);
          return;
        }
        if (!send) {
          const fingerprint = SshFingerprintSchema.parse(frame.toString("utf8"));
          buffer = Buffer.alloc(CLI_FRAME_BYTES + 1);
          send = writingConnection(service, () => {
            const registry = source.registry();
            return registry.transportUid === uid
              ? registry.devices.find((device) => device.fingerprint === fingerprint)
              : undefined;
          });
        } else {
          if (lf !== incoming.length - 1) return;
          const result = await send(frame);
          if (gone()) return;
          await reply(socket, result.body);
          if (result.finish) return;
        }
        frame.fill(0);
        used = 0;
        offset = lf + 1;
        start(CLI_IDLE_MS);
      }
    }
  } finally {
    buffer.fill(0);
    clearTimeout(timer);
    clearTimeout(lifetime);
    drop();
  }
}

// 生产路径只由 openCliTransport 决定。测试用隔离目录和真实 uid，仍走内核身份验证。
export async function listenCliTransport(service: CliService, source: Source): Promise<CliTransport> {
  const tasks = new Map<Socket, Promise<void>>();
  let stopping: Promise<void> | undefined;
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    if (stopping) {
      socket.destroy();
      return;
    }
    tasks.set(
      socket,
      accept(socket, service, source)
        .catch(() => {
          rootLogger.warn({ event: "cli.transport_closed" }, "专用连接未正常结束");
        })
        .finally(() => {
          tasks.delete(socket);
        })
    );
  });
  server.maxConnections = 32;
  const close = (): Promise<void> =>
    (stopping ??= (async () => {
      const closed = once(server, "close");
      server.close();
      for (const socket of tasks.keys()) socket.destroy();
      const [listener] = await Promise.allSettled([closed, ...tasks.values()]);
      if (listener.status === "rejected") throw new Error("套接字未正常关闭");
    })());
  const ready = once(server, "listening");
  server.listen(source.path);
  await ready;
  try {
    chmodSync(source.path, 0o660);
    return { close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
