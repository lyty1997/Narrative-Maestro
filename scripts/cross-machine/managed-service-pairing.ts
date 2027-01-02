/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在当前 API 已就绪时承接两条产品登记，关闭时等待写入结束，禁用和清理由后续独立指令负责。
 */
import { once } from "node:events";
import { chmodSync, chownSync, lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { Channel, pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { enrollmentFrame } from "../../packages/core/src/pairing/endpoint.ts";
import { inspect } from "../native/files.ts";
import { owner } from "../remote/system.ts";
import { guard } from "./lab.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { verifiedRegistry, type LocalCheck } from "./managed-service-registry.ts";

type Registry = Awaited<ReturnType<typeof verifiedRegistry>>;

async function enroll(socket: Socket, registry: Registry, fence: LocalCheck) {
  const cut = new AbortController();
  const signal = AbortSignal.any([cut.signal, fence.signal, AbortSignal.timeout(30000)]);
  const disconnect = () => {
    cut.abort();
  };
  socket.once("close", disconnect);
  const channel = new Channel(socket, signal);
  try {
    guard((await peerUid(socket)) === registry.uid);
    const frame = await channel.read(enrollmentFrame);
    signal.throwIfAborted();
    const response = await registry.accept(frame, signal);
    fence.check();
    signal.throwIfAborted();
    await channel.send(response);
  } finally {
    socket.off("close", disconnect);
    await channel.close();
  }
}

// 固定套接字仅传产品登记帧，绝不能作为调度、核准或移除入口。连接的实际 UID
// 由内核提供。失败时只停本轮，不能重发请求、自动移除或留下可接受其他设备的窗口。
export async function openWriterRegistrar(
  pins: Parameters<typeof verifiedRegistry>[0],
  run: string,
  fence: Parameters<typeof verifiedRegistry>[2] & { confirmRegistration(): Promise<void> },
  hold: () => void
) {
  const registry = await verifiedRegistry(pins, run, fence);
  owner("/run", true);
  guard(!inspect(pairingSocket));
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, fence.signal]);
  const current = { signal, check: fence.check };
  let matched = 0;
  let running: Promise<void> | undefined;
  let failed = false;
  let stopFailed = false;
  let ready = false;
  const server = createServer((socket) => {
    if (!ready || running || matched >= 2 || signal.aborted) {
      socket.destroy();
      return;
    }
    running = enroll(socket, registry, current)
      .then(() => {
        matched++;
        if (matched === 2) close();
      }, fail)
      .finally(() => {
        running = undefined;
      });
  });
  const closed = new Promise<void>((resolve) => server.once("close", resolve));
  function close() {
    ready = false;
    if (server.listening) server.close();
  }
  function fail() {
    if (failed) return;
    failed = true;
    stop.abort();
    close();
    // 事件回调里的停止失败要在 drain 交还给持锁者，不让异步异常越过收尾。
    try {
      hold();
    } catch {
      stopFailed = true;
    }
  }
  async function drain() {
    stop.abort();
    close();
    await closed;
    await running;
    signal.removeEventListener("abort", close);
    server.off("error", fail);
    guard(!stopFailed);
  }
  fence.check();
  signal.throwIfAborted();
  server.listen(pairingSocket);
  try {
    await once(server, "listening");
  } catch (error) {
    if (server.listening) close();
    throw error;
  }
  server.on("error", fail);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    fence.check();
    // 原站就绪、设备现状查询和监听均可能等待。复核前始终拒绝连接，只有本次
    // 挑战通过且仍是原套接字才交给登记账号。
    const original = lstatSync(pairingSocket);
    guard(original.isSocket() && original.uid === 0);
    await whileActive(signal, fence.confirmRegistration());
    signal.throwIfAborted();
    fence.check();
    const observed = lstatSync(pairingSocket);
    guard(server.listening && observed.dev === original.dev && observed.ino === original.ino);
    chownSync(pairingSocket, 0, registry.uid);
    chmodSync(pairingSocket, 0o660);
    const file = lstatSync(pairingSocket);
    guard(original.dev === file.dev && original.ino === file.ino);
    guard(file.isSocket() && file.uid === 0 && file.gid === registry.uid && (file.mode & 0o7777) === 0o660);
    ready = true;
    return {
      async freeze(retiring: LocalCheck) {
        close();
        await closed;
        await running;
        guard(!failed && matched === 2 && !inspect(pairingSocket));
        signal.throwIfAborted();
        await registry.freeze(retiring);
      },
      pendingRegistration: registry.pendingRegistration,
      activity: registry.activity,
      remove: registry.remove,
      drain
    };
  } catch (error) {
    await drain();
    throw error;
  }
}
