/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：根据固定登录程序、受管清单、系统目录和实际写作服务的对端身份判定专用入口。
 */

import { once } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import {
  CLI_CONFIG,
  CLI_GATE,
  CLI_SOCKET,
  CLI_WRITER_STATUS,
  CLI_SHUTDOWN_MS,
  WriterStatusSchema,
  WriterRemoveSchema,
  type SshRegistry
} from "@narrative-maestro/shared";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { fileHash, inspect } from "../native/files.ts";
import { sshFingerprint } from "./authenticated-key.ts";
import { inspectSsh, type Listener } from "./openssh.ts";
import { authorizedKey, keysFile } from "./restrictions.ts";
import {
  available,
  currentService,
  fragment,
  gateDir,
  home,
  insist,
  loginUser,
  manual,
  noSharedUser,
  owner,
  parents,
  rootText,
  runtime,
  tmpfiles,
  type User
} from "./system.ts";

export const locations = [dirname(CLI_CONFIG), gateDir, fragment, tmpfiles, runtime];
export interface Installation {
  service: User;
  login: User;
  registry: SshRegistry;
  listener: Listener;
  missing?: string[];
}

// 任何预存的半套安装或同名系统对象都要交给管理员核对。准备向导不接管已有账号。
export function emptySite(): boolean {
  parents();
  if (available() && locations.every((path) => !inspect(path))) return true;
  insist(
    locations.every((path) => inspect(path)),
    manual
  );
  return false;
}

// 仅允许核对缺失的受管公钥。额外、重复或格式变化的行一概视为冲突，不改写。
export function missingKeys(registry: SshRegistry, data: string): string[] | undefined {
  const lines = data.split("\n");
  if (lines.pop() !== "") return;
  const expected = new Map(
    registry.devices.map((device) => [device.fingerprint, device.deviceId.toLowerCase()])
  );
  try {
    for (const line of lines) {
      const key = line.split(" ").slice(-2).join(" ");
      if (line + "\n" !== authorizedKey(key) || !expected.delete(sshFingerprint(key))) return;
    }
    return [...expected.values()];
  } catch {
    return;
  }
}
export function keysMatch(registry: SshRegistry, data: string): boolean {
  return missingKeys(registry, data)?.length === 0;
}
export function installation(hash: string, allowMissing = false): Installation {
  parents();
  const service = currentService();
  const login = loginUser(CLI_GATE);
  noSharedUser(service, login);
  for (const path of [dirname(CLI_CONFIG), gateDir, home]) owner(path, true, 0, 0, 0o755);
  owner(runtime, true, service.uid, login.gid, 0o2750);
  owner(CLI_GATE, false, 0, 0, 0o755);
  owner(fragment, false, 0, 0, 0o644);
  insist(readdirSync(home).length === 0 && fileHash(CLI_GATE) === hash, manual);
  const registry = deviceRegistry(rootText(CLI_CONFIG, service.gid, 0o640));
  const missing = missingKeys(registry, rootText(keysFile, login.gid, 0o640));
  insist(login.uid === registry.transportUid && missing && (allowMissing || !missing.length), manual);
  return {
    service,
    login,
    registry,
    listener: inspectSsh(service.name, true),
    ...(missing.length && { missing })
  };
}

export const writerPending =
  "专用入口已核实，尚未连上写作服务或登记不一致。请用选定的普通账号启用本机协作并重启写作服务。若已启动，请管理员核对设备登记，再运行 status。";
export async function deviceStatus(site: Installation, remove?: string) {
  if (!inspect(CLI_SOCKET)) return;
  const item = lstatSync(CLI_SOCKET);
  insist(
    item.isSocket() &&
      item.uid === site.service.uid &&
      item.gid === site.login.gid &&
      (item.mode & 0o7777) === 0o660,
    manual
  );
  const socket = connect(CLI_SOCKET);
  socket.on("error", () => {
    socket.destroy();
  });
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  const timeout = setTimeout(() => socket.destroy(), CLI_SHUTDOWN_MS);
  try {
    await once(socket, "connect");
    // 管理请求只发给选定的写作服务。内核核对在双方分别进行。
    if ((await peerUid(socket)) !== site.service.uid || socket.destroyed) return;
    const op =
      remove === undefined
        ? CLI_WRITER_STATUS
        : JSON.stringify(WriterRemoveSchema.parse({ v: 2, op: "remove", device_id: remove }));
    socket.write(op + "\n");
    let received = "";
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk) || chunk.length + received.length > 1024 * 1024) return;
      received += chunk.toString("latin1");
    }
    if (!/^[^\r\n]+\n$/u.test(received)) return;
    const status = WriterStatusSchema.parse(JSON.parse(received));
    if (received !== JSON.stringify(status) + "\n") return;
    if (status.uid !== site.service.uid || status.transportUid !== site.login.uid) return;
    const pending = status.pending ?? [],
      disabled = status.disabled ?? [];
    const all = [...pending, ...disabled];
    if (new Set(all).size !== all.length) return;
    const devices = new Map(site.registry.devices.map((d) => [d.deviceId.toLowerCase(), d]));
    if (!pending.every((id) => devices.get(id)?.enrollment) || !disabled.every((id) => devices.has(id)))
      return;
    if (remove !== undefined && !disabled.includes(remove)) return;
    return { pending, disabled };
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
    socket.destroy();
    await closed;
  }
}

export async function pendingDevices(site: Installation): Promise<string[] | undefined> {
  const status = await deviceStatus(site);
  return status && !status.disabled.length ? status.pending : undefined;
}
