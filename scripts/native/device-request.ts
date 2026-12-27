/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由安装入口生成专用 SSH 身份和公开申请，导入答复时重新核对原公钥、助手和入口。
 */

import { assistants, sharedEntries } from "../../packages/core/src/pairing/endpoint.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createUuidV7,
  DEVICE_BYTES,
  DeviceAnswerSchema,
  MachineNameSchema,
  SshPublicKeySchema,
  type DeviceRequest
} from "@narrative-maestro/shared";
import {
  deviceAnswer,
  deviceRequest,
  transfer,
  type Transfer
} from "../../packages/core/src/services/cli-device.ts";
import { checkedBytes, directory, inspect, requireCurrent } from "./files.ts";
import { bindHello } from "./hello.ts";
import { sshProgram, sshEnvironment } from "./ssh.ts";
import type { Registration } from "./package.ts";

export function keygenProgram(): string {
  const exe = sshProgram();
  const keygen = join(dirname(exe), process.platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen");
  if (!inspect(exe)?.isFile() || !inspect(keygen)?.isFile()) throw new Error("系统 OpenSSH 不可用");
  return keygen;
}
const paths = (row: Registration) => dirname(dirname(row.path));
export function privateDirectory(path: string, create = false): string {
  if (create && !inspect(path)) mkdirSync(path, { mode: 0o700 });
  const folder = directory(path);
  const info = inspect(folder);
  if (!info || (process.platform !== "win32" && (info.uid !== process.getuid?.() || info.mode & 0o077)))
    throw new Error("专用目录未受保护");
  return folder;
}
function keygen(folder: string, args: string[]): string {
  const result = spawnSync(keygenProgram(), args, {
    cwd: privateDirectory(folder),
    stdio: ["ignore", "pipe", "ignore"],
    shell: false,
    windowsHide: true,
    env: sshEnvironment(),
    timeout: 20000,
    killSignal: "SIGKILL",
    maxBuffer: 4096
  });
  if (result.error || result.status !== 0) throw new Error("专用凭据不可用");
  return result.stdout.toString("utf8").trimEnd();
}
function publicPart(folder: string): string {
  const key = inspect(join(folder, "identity"));
  if (
    !key?.isFile() ||
    key.nlink !== 1 ||
    !key.size ||
    key.size > 16384 ||
    (process.platform !== "win32" && (key.uid !== process.getuid?.() || key.mode & 0o077))
  )
    throw new Error("专用凭据无法核对");
  const value = keygen(folder, ["-y", "-P", "", "-f", "identity"]);
  return SshPublicKeySchema.parse(value.split(" ").slice(0, 2).join(" "));
}

export function newRequest(
  row: Registration,
  name: string,
  hello: boolean,
  shared = false
): Transfer<DeviceRequest> {
  const device_name = MachineNameSchema.parse(name);
  requireCurrent(row);
  keygenProgram();
  const request_id = createUuidV7();
  const dir = privateDirectory(join(paths(row), "requests"), true);
  const pending = join(dir, request_id);
  mkdirSync(pending, { mode: 0o700 });
  try {
    keygen(pending, ["-q", "-t", "ed25519", "-N", "", "-C", "NarrativeMaestro", "-f", "identity"]);
    const ssh_public_key = publicPart(pending);
    const { entry_id, assistant } = row.entry;
    const request = deviceRequest(
      JSON.stringify({
        v: 2,
        request_id,
        device_name,
        ssh_public_key,
        entries: shared
          ? assistants.map((kind) => ({
              assistant: kind,
              entry_id: kind === assistant ? entry_id : createUuidV7()
            }))
          : [{ entry_id, assistant }],
        ...(hello && { hello_public_key: bindHello(request_id) })
      })
    );
    requireCurrent(row);
    writeFileSync(join(pending, "request.json"), request.raw, { flag: "wx", mode: 0o600, flush: true });
    return request;
  } catch (e) {
    // 失败只移除本次新建目录内的预期文件，未知内容保留。
    for (const name of ["request.json", "identity.pub", "identity"]) {
      const file = join(privateDirectory(pending), name);
      const info = inspect(file);
      if (info?.isFile() && info.nlink === 1) unlinkSync(file);
    }
    rmdirSync(pending);
    throw e;
  }
}
export function matchesEntry(row: Registration, request: DeviceRequest): boolean {
  return (
    (request.entries.length === 1 || sharedEntries(request)) &&
    request.entries.some((e) => e.entry_id === row.entry.entry_id && e.assistant === row.entry.assistant)
  );
}
export function storedRequest(row: Registration, folder: string): Transfer<DeviceRequest> {
  requireCurrent(row);
  const data = deviceRequest(checkedBytes(join(privateDirectory(folder), "request.json"), DEVICE_BYTES));
  if (!matchesEntry(row, data.data) || publicPart(folder) !== data.data.ssh_public_key)
    throw new Error("与原入口不符");
  return data;
}
export function matchAnswer(row: Registration, input: Buffer) {
  const { request_id, device_id } = transfer(input, DeviceAnswerSchema).data;
  const pending = join(paths(row), "requests", request_id);
  const destination = join(paths(row), "devices", device_id);
  const installed = !!inspect(destination);
  if (installed && inspect(pending)) throw new Error("已有同号设备");
  const folder = installed ? destination : pending;
  const request = storedRequest(row, folder);
  const answer = deviceAnswer(input, request);
  const { host, port, account, host_key, writer_name: name } = answer.data;
  return {
    request,
    answer,
    folder,
    destination,
    installed,
    target: { kind: "ssh" as const, host, port, account, host_key, name, device_id }
  };
}
