/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只为本机管理端核对登记，禁用单台设备后切断对应连接，并单独清理委托。
 */

import { inFlight } from "./activation.ts";
import type { Socket } from "node:net";
import type { CliService } from "@narrative-maestro/core";
import {
  CLI_WRITER_STATUS,
  WriterRemoveSchema,
  WriterStatusSchema,
  type SshRegistry
} from "@narrative-maestro/shared";

export async function writerStatus(service: CliService, registry: SshRegistry): Promise<Buffer | undefined> {
  if (registry.devices.some((d) => inFlight(d.deviceId))) return;
  const states = await service.pairing.deviceStates(registry);
  if (!states) return;
  const { pending, disabled } = states;
  const result = WriterStatusSchema.parse({
    v: 2,
    uid: process.getuid?.(),
    transportUid: registry.transportUid,
    ...(pending.length && { pending }),
    ...(disabled.length && { disabled })
  });
  return Buffer.from(JSON.stringify(result));
}

// 每个监听器独立跟踪内核核实过的专用入口。直到读到完整指纹，连接没有业务权限。
export class DeviceConnections {
  readonly #clients = new Map<Socket, string | undefined>();
  readonly #blocked = new Set<string>();

  accept(socket: Socket) {
    if (this.#clients.size >= 32 || socket.destroyed) return false;
    this.#clients.set(socket, undefined);
    socket.once("close", () => {
      this.#clients.delete(socket);
    });
    return true;
  }
  identify(socket: Socket, key: string, registry: SshRegistry) {
    if (
      !this.#clients.has(socket) ||
      this.#blocked.has(key) ||
      registry.removed?.some((d) => d.fingerprint === key)
    )
      return false;
    this.#clients.set(socket, key);
    return true;
  }
  async #disconnect(key: string) {
    // 同一轮事件循环内先阻止后来的指纹，再关闭既有连接。等待 close，不等待无权的迟到响应。
    this.#blocked.add(key);
    const closing: Promise<void>[] = [];
    for (const [socket, fingerprint] of this.#clients) {
      if (fingerprint !== key) continue;
      closing.push(new Promise<void>((resolve) => socket.once("close", resolve)));
      socket.destroy();
    }
    await Promise.all(closing);
  }

  // 仅在内核确认管理员后调用。只认严格的单个管理帧，设备身份、实际公钥均取自本机登记。
  async manage(frame: Buffer, service: CliService, registry: SshRegistry): Promise<Buffer | undefined> {
    if (frame.equals(Buffer.from(CLI_WRITER_STATUS))) return writerStatus(service, registry);
    const command = WriterRemoveSchema.parse(JSON.parse(frame.toString("utf8")));
    if (!frame.equals(Buffer.from(JSON.stringify(command)))) return;
    const device = registry.devices.find((d) => d.deviceId.toLowerCase() === command.device_id);
    if (!device || !(await service.pairing.disableDevice(device))) return;
    await this.#disconnect(device.fingerprint);
    if (!(await service.pairing.clearDevice(device))) return;
    return writerStatus(service, registry);
  }
}
