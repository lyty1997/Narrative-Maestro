/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对公开申请、答复与管理员登记的原始字节，拒绝重复成员和错配的设备、入口或本人公钥。
 */

import { createHash, createPublicKey } from "node:crypto";
import type { z } from "zod";
import {
  DEVICE_BYTES,
  DeviceRequestSchema,
  DeviceAnswerSchema,
  SshPublicKeySchema,
  SshFingerprintSchema,
  SshRegistrySchema,
  type SshDevice,
  type SshRegistry,
  type DeviceRequest,
  type DeviceAnswer
} from "@narrative-maestro/shared";

export function sshFingerprint(publicKey: string): string {
  const bytes = Buffer.from(SshPublicKeySchema.parse(publicKey).slice("ssh-ed25519 ".length), "base64");
  return SshFingerprintSchema.parse(
    "SHA256:" + createHash("sha256").update(bytes).digest("base64").slice(0, -1)
  );
}
export interface Transfer<T> {
  raw: string;
  sha256: string;
  data: T;
}
function members(raw: string): number {
  let count = 0,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted && c === "\\") {
      i++;
      continue;
    }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === ":") count++;
  }
  return count;
}

// JSON.parse 丢掉重复键。语法通过后比较字符串外的成员总数，
// 包含嵌套入口和转义等价的键。原始字节从不按解析结果重新编码后算摘要。
export function uniqueObject<T>(raw: string, schema: z.ZodType<T>): T {
  const parsed: unknown = JSON.parse(raw);
  const data = schema.parse(parsed);
  if (members(raw) !== members(JSON.stringify(parsed))) throw new Error("含有重复字段");
  return data;
}

export function transfer<T>(input: string | Buffer, schema: z.ZodType<T>): Transfer<T> {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (bytes.length > DEVICE_BYTES) throw new Error("公开信息超过上限");
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (typeof input === "string" && raw !== input) throw new Error("无法逐字还原公开信息");
  return { raw, data: uniqueObject(raw, schema), sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function helloPublicKey(key: string) {
  const bytes = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({ key: bytes, type: "spki", format: "der" });
  if (
    publicKey.asymmetricKeyType !== "rsa" ||
    (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
    publicKey.export({ type: "spki", format: "der" }).toString("base64url") !== key
  )
    throw new Error("本人公钥格式无效");
  return publicKey;
}
export function deviceRequest(input: string | Buffer): Transfer<DeviceRequest> {
  const record = transfer(input, DeviceRequestSchema);
  const { hello_public_key: key } = record.data;
  if (key) helloPublicKey(key);
  return record;
}
export function deviceAnswer(
  input: string | Buffer,
  request: Transfer<DeviceRequest>
): Transfer<DeviceAnswer> {
  const record = transfer(input, DeviceAnswerSchema);
  const { request_id, request_sha256, host_key } = record.data;
  if (
    request_id !== request.data.request_id ||
    request_sha256 !== request.sha256 ||
    host_key === request.data.ssh_public_key
  )
    throw new Error("连接信息与申请不符");
  return record;
}

export function entriesFor(request: DeviceRequest): SshDevice["entries"] {
  return request.entries.map(({ assistant, entry_id }) => ({ entryId: entry_id, assistant }));
}
export function enrollment(row: SshDevice) {
  if (!row.enrollment) return;
  const request = deviceRequest(row.enrollment.request);
  const answer = deviceAnswer(row.enrollment.answer, request);
  if (
    answer.data.device_id !== row.deviceId ||
    sshFingerprint(request.data.ssh_public_key) !== row.fingerprint ||
    JSON.stringify(entriesFor(request.data)) !== JSON.stringify(row.entries)
  )
    throw new Error("受管登记不一致");
  return { request, answer };
}

export function deviceRegistry(raw: string): SshRegistry {
  const registry = uniqueObject(raw, SshRegistrySchema);
  const seen = new Set<string>();
  for (const { request } of registry.removed ?? []) {
    if (!request) continue;
    if (seen.has(request.id)) throw new Error("登记含重复申请");
    seen.add(request.id);
  }
  for (const device of registry.devices) {
    const linked = enrollment(device);
    if (!linked) continue;
    const id = linked.request.data.request_id;
    if (seen.has(id)) throw new Error("登记含重复申请");
    seen.add(id);
  }
  return registry;
}
