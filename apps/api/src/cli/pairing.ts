/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理作者开启的短时私网监听、限次握手及受限登记，状态读取不生成或返回配对码。
 */

import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { deviceAnswer, enrollment, type CliService } from "@narrative-maestro/core";
import { Channel, dial, pairingSocket } from "@narrative-maestro/core/pairing/channel";
import { announce } from "@narrative-maestro/core/pairing/discovery";
import {
  privateHost,
  localHosts,
  enrollmentReply,
  sharedEntries
} from "@narrative-maestro/core/pairing/endpoint";
import { issueCode, acceptDevice, type RegistrationRecord } from "@narrative-maestro/core/pairing/protocol";
import { AppError, RateLimitError } from "../lib/app-error.ts";
import { permitActivation } from "./activation.ts";
import { peerUid } from "./peer.ts";
import { protectedRegistry } from "./transport.ts";

function available() {
  try {
    const item = lstatSync(pairingSocket);
    return item.uid === 0 && item.isSocket() && (item.mode & 0o777) === 0o660;
  } catch {
    return false;
  }
}
type Phase = "waiting" | "registering" | "pending" | "connected" | "idle";
interface WindowState {
  id: string;
  owner: string;
  phase: Phase;
  expires: number;
  stop: () => void;
  failed: boolean;
  device?: string;
}

export function createDevicePairing(service: CliService) {
  let current: WindowState | undefined;
  let closed = false;
  function status(owner: string) {
    const row = current?.owner === owner ? current : undefined;
    const hosts = localHosts();
    return {
      ready: !closed && available() && hosts.length > 0,
      hosts,
      phase: row?.phase ?? "idle",
      id: row?.id ?? null,
      failed: row?.failed ?? false,
      device: row?.device ?? null
    };
  }
  function cancel(owner: string, id: string) {
    if (current?.owner !== owner || current.id !== id) throw new AppError("request.validation_failed");
    current.stop();
  }
  async function start(
    owner: string,
    host: string,
    valid: () => Promise<boolean>,
    actor?: { tenantId: string; userId: string }
  ) {
    if (current && current.phase !== "idle" && current.phase !== "connected")
      throw new RateLimitError(1, 0, 1);
    if (!localHosts().includes(host)) throw new AppError("request.validation_failed");
    if (closed || !available()) throw new AppError("system.dependency_unavailable");
    const control = new AbortController();
    const { signal } = control;
    const server = createServer();
    const row: WindowState = {
      owner,
      id: randomUUID(),
      phase: "waiting",
      expires: Date.now() + 300000,
      stop: () => {
        finish("idle", false);
      },
      failed: false
    };
    current = row;

    let poll: NodeJS.Timeout | undefined;
    let record: RegistrationRecord | undefined;
    let withdraw: (() => void) | undefined;
    let revoke: (() => void) | undefined;
    let busy = false,
      checking = false,
      attempts = 0,
      next = 0;
    let deviceId: string | undefined;
    function unlisten() {
      record = undefined;
      if (server.listening) server.close();
      withdraw?.();
      withdraw = undefined;
    }
    function finish(phase: "connected" | "idle", failed: boolean) {
      if (signal.aborted) return;
      row.phase = phase;
      row.stop = () => undefined;
      row.failed = failed;
      clearTimeout(timer);
      clearInterval(poll);
      revoke?.();
      control.abort();
      unlisten();
    }
    async function allowed() {
      return (await valid()) && !signal.aborted && Date.now() < row.expires;
    }
    async function update() {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        if (!(await allowed())) {
          finish("idle", true);
          return;
        }
        if (deviceId && row.phase === "pending") {
          const device = protectedRegistry().devices.find((d) => d.deviceId === deviceId);
          const pending = device && (await service.pairing.pendingDevices([device]));
          if (!pending) finish("idle", true);
          else if (!pending.length) finish("connected", false);
        }
      } catch {
        finish("idle", true);
      } finally {
        checking = false;
      }
    }
    async function handle(socket: Socket) {
      if (
        !record ||
        busy ||
        Date.now() < next ||
        !privateHost(socket.remoteAddress ?? "") ||
        Date.now() >= row.expires
      ) {
        socket.destroy();
        return;
      }
      busy = true;
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
      const channel = new Channel(socket, attempt);
      try {
        await acceptDevice(channel, record, async (request) => {
          unlisten();
          row.phase = "registering";
          if (!sharedEntries(request.data) || !(await allowed())) throw new Error();
          const response = await dial({ path: pairingSocket }, attempt, async (link, peer) => {
            if ((await peerUid(peer)) !== 0 || !(await allowed())) throw new Error();
            await link.send({ host, request: request.raw });
            return link.read(enrollmentReply);
          });
          const answer = deviceAnswer(response.answer, request);
          const id = answer.data.device_id;
          const device = protectedRegistry().devices.find((d) => d.deviceId === id);
          if (
            !device ||
            enrollment(device)?.answer.sha256 !== answer.sha256 ||
            answer.data.host !== host ||
            !(await allowed())
          )
            throw new Error();
          attempt.throwIfAborted();
          revoke = permitActivation(id, allowed, actor && { ...actor, loginDigest: owner });
          deviceId = id;
          row.device = request.data.device_name;
          row.phase = "pending";
          return answer;
        });
      } catch {
        next = Date.now() + 1000;
        if (row.phase !== "waiting" || ++attempts >= 3) finish("idle", true);
      } finally {
        await channel.close();
        busy = false;
      }
    }
    const timer = setTimeout(() => {
      finish("idle", true);
    }, 300000);
    try {
      const issued = await issueCode();
      if (!(await allowed())) throw new Error();
      record = issued.record;
      server.on("error", () => {
        finish("idle", true);
      });
      server.on("connection", (socket) => {
        void handle(socket).catch(() => {
          finish("idle", true);
        });
      });
      // 管理员可以按两端地址和单一端口收窄防火墙规则，端口冲突不能漂移。
      server.listen({ host, port: 43627, signal });
      await once(server, "listening", { signal });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error();
      const port = address.port;
      try {
        withdraw = announce({ host, port });
      } catch {
        /* 发现不可用时仍可由本人手填地址。 */
      }
      poll = setInterval(() => {
        void update();
      }, 1500);
      return { id: row.id, host, port, expires: row.expires, code: issued.code };
    } catch {
      finish("idle", true);
      throw new AppError("system.dependency_unavailable");
    }
  }
  return {
    status,
    cancel,
    start,
    close() {
      closed = true;
      current?.stop();
      current = undefined;
    }
  };
}
export type DevicePairing = ReturnType<typeof createDevicePairing>;
