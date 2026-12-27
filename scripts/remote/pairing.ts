/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：受限登记组件仅从本机写作服务接收一次设备登记，并清理过期待核对设备。
 */

import { once } from "node:events";
import { chmodSync, chownSync, lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { MachineNameSchema } from "@narrative-maestro/shared";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { Channel, pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { enrollmentFrame, sharedEntries, localHosts } from "../../packages/core/src/pairing/endpoint.ts";
import { deviceRequest, enrollment } from "../../packages/core/src/services/cli-device.ts";
import { priorAnswer, issueAnswer, saveEnrollment } from "./approve.ts";
import { installation, pendingDevices, type Installation } from "./installation.ts";
import { clear } from "./remove.ts";
import { exclusive, setupText } from "./prepare.ts";
import { insist, manual } from "./system.ts";

async function receive(socket: Socket, hash: string, uid: number, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(30000)]);
  const channel = new Channel(socket, signal);
  try {
    insist((await peerUid(socket)) === uid, manual);
    const { host, request: raw } = await channel.read(enrollmentFrame);
    const request = deviceRequest(raw);
    insist(localHosts().includes(host) && sharedEntries(request.data), manual);
    const site = installation(hash);
    insist(site.service.uid === uid && !priorAnswer(site.registry, request), manual);
    const answer = issueAnswer(site, request, host, MachineNameSchema.parse(hostname()));
    signal.throwIfAborted();
    insist(!socket.destroyed, manual);
    await saveEnrollment(site, request, answer, hash, signal);
    await channel.send({ answer: answer.raw });
  } finally {
    await channel.close();
  }
}

// 仅处理本版本的共享登记。设备编号由此机生成，重启后仍可判断待核对期限。
async function expire(hash: string, signal: AbortSignal) {
  const site = installation(hash);
  const stale = site.registry.devices.filter((device) => {
    const record = enrollment(device);
    return (
      record &&
      sharedEntries(record.request.data) &&
      device.deviceId[14] === "7" &&
      Date.now() - Number.parseInt(device.deviceId.replaceAll("-", "").slice(0, 12), 16) > 330000
    );
  });
  if (!stale.length) return;
  await exclusive(async () => {
    const pending = await pendingDevices(site);
    const device = stale.find((d) => pending?.includes(d.deviceId));
    if (device) await clear(site, device.deviceId, hash, signal);
  });
}

export async function servePairing(site: Installation, hash: string, signal: AbortSignal) {
  const parent = lstatSync("/run");
  insist(parent.isDirectory() && parent.uid === 0 && !(parent.mode & 0o022), manual);
  let running: Promise<void> | undefined;
  const run = (work: Promise<void>) => {
    running = work
      .catch(() => {
        console.error("设备登记操作未完成，请检查写作服务和登记状态。");
      })
      .finally(() => {
        running = undefined;
      });
  };
  const server = createServer((socket) => {
    if (running || signal.aborted) {
      socket.destroy();
      return;
    }
    run(receive(socket, hash, site.service.uid, signal));
  });
  server.listen(pairingSocket);
  await once(server, "listening");
  const close = () => {
    server.close();
  };
  const closed = once(server, "close");
  let timer;
  try {
    chownSync(pairingSocket, 0, site.service.gid);
    chmodSync(pairingSocket, 0o660);
    signal.addEventListener("abort", close, { once: true });
    signal.throwIfAborted();
    console.log(setupText(process.env["TERM"]).pairing);
    timer = setInterval(() => {
      if (!running) run(expire(hash, signal));
    }, 60000);
    await closed;
  } finally {
    clearInterval(timer);
    signal.removeEventListener("abort", close);
    if (server.listening) close();
    await running;
  }
}
