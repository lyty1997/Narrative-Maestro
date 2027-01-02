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
  WEB_OPEN,
  type SshDevice,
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
import { DeviceConnections } from "./management.ts";
import { writingConnection } from "./connection.ts";
import { acceptWeb } from "./web-stream.ts";
import { workbenchRoutes, type WorkbenchApi } from "./web-resources.ts";

interface Source {
  readonly path: string;
  readonly api?: WorkbenchApi;
  registry(): SshRegistry;
}
export interface CliTransport {
  close(): Promise<void>;
}

export function protectedRegistry(): SshRegistry {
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

export async function openCliTransport(
  service: CliService,
  api?: WorkbenchApi
): Promise<CliTransport | undefined> {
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
  return listenCliTransport(service, { path: CLI_SOCKET, registry: protectedRegistry, ...(api && { api }) });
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

async function accept(
  socket: Socket,
  service: CliService,
  source: Source,
  devices: DeviceConnections
): Promise<void> {
  const connection = new AbortController();
  const gone = (): boolean => socket.destroyed;
  const drop = (): void => {
    connection.abort();
    socket.destroy();
  };
  socket.once("error", drop);
  // 帧处理期间 for-await 正等业务返回。对端退出、设备断开和服务关闭必须能独立取消在途取材。
  socket.once("end", drop);
  socket.once("close", drop);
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
    if (!management && (peer !== uid || !devices.accept(socket))) return;
    if (management) buffer = Buffer.alloc(128);
    // 只有固定入口才能先写这一行。设备身份永远不由应用帧提供。
    let lookup: (() => SshDevice | undefined) | undefined;
    let first = true;
    let web: Buffer | undefined;
    let send: ReturnType<typeof writingConnection> | undefined;
    let used = 0;
    frames: for await (const incoming of socket.iterator({ destroyOnReturn: false })) {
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
          if (lf !== incoming.length - 1) return;
          const registry = source.registry();
          if (registry.transportUid !== uid) return;
          const result = await devices.manage(frame, service, registry);
          if (result && !gone()) await reply(socket, result);
          return;
        }
        if (!send) {
          const fingerprint = SshFingerprintSchema.parse(frame.toString("utf8"));
          if (!devices.identify(socket, fingerprint, source.registry())) return;
          buffer = Buffer.alloc(CLI_FRAME_BYTES + 1);
          lookup = () => {
            const registry = source.registry();
            return registry.transportUid === uid
              ? registry.devices.find((device) => device.fingerprint === fingerprint)
              : undefined;
          };
          send = writingConnection(service, connection.signal, lookup);
        } else {
          if (lf !== incoming.length - 1) return;
          if (first && frame.subarray(0, WEB_OPEN.length).equals(Buffer.from(WEB_OPEN))) {
            web = frame.subarray(WEB_OPEN.length);
            break frames;
          }
          first = false;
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
    const api = source.api;
    if (web && lookup && api && !gone()) {
      await acceptWeb(
        socket,
        web,
        service,
        lookup,
        () => workbenchRoutes(api),
        () => {
          clearTimeout(timer);
        }
      );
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
  const devices = new DeviceConnections();
  const tasks = new Map<Socket, Promise<void>>();
  let stopping: Promise<void> | undefined;
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    if (stopping) {
      socket.destroy();
      return;
    }
    tasks.set(
      socket,
      accept(socket, service, source, devices)
        .catch(() => {
          rootLogger.warn({ event: "cli.transport_closed" }, "专用连接未正常结束");
        })
        .finally(() => {
          tasks.delete(socket);
        })
    );
  });
  // 保留管理连接与内核身份检查余量。已核实的专用入口仍最多 32 条。
  server.maxConnections = 34;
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
