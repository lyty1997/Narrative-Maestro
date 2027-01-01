/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：写作机本人核对公开申请并选择本机地址，重试只提供原答复，不复用其他电脑的身份。
 */

import { hostname, networkInterfaces } from "node:os";
import {
  cliExecutorLabel,
  createUuidV7,
  MachineAddressSchema,
  MachineNameSchema,
  SshRegistrySchema,
  type DeviceRequest,
  type SshRegistry
} from "@narrative-maestro/shared";
import {
  deviceAnswer,
  deviceRequest,
  entriesFor,
  enrollment,
  sshFingerprint,
  type Transfer
} from "../../packages/core/src/services/cli-device.ts";
import { offer, publicInput, type Ask } from "../native/public-files.ts";
import { insist, SetupStop } from "./system.ts";
import { account, authorizedKey } from "./restrictions.ts";
import type { Installation } from "./installation.ts";
import { register, type RegistrationCheck } from "./registry.ts";

export function priorAnswer(registry: SshRegistry, request: Transfer<DeviceRequest>) {
  const key = sshFingerprint(request.data.ssh_public_key);
  for (const old of registry.removed ?? [])
    insist(
      old.fingerprint !== key && old.request?.id !== request.data.request_id,
      "原设备已移除。请生成新的设备申请和专用公钥。"
    );
  for (const device of registry.devices) {
    const link = enrollment(device);
    if (link?.request.data.request_id === request.data.request_id) {
      insist(link.request.sha256 === request.sha256, "同号申请的内容已变更，拒绝覆盖。");
      return link.answer;
    }
    insist(device.fingerprint !== key, "同一设备公钥已有登记，请在原电脑核对连接申请。");
  }
}

export function addresses(network = networkInterfaces()) {
  const known = new Map<string, string>();
  for (const [name, links] of Object.entries(network))
    for (const nic of links ?? []) {
      const a = nic.address;
      if (!MachineNameSchema.safeParse(name).success || !MachineAddressSchema.safeParse(a).success) continue;
      if (nic.internal) {
        if (a === "127.0.0.1") known.set(a, "本机回环，仅限同机或隔离虚拟机");
        continue;
      }
      if (a === "0.0.0.0" || a === "::" || /^fe[89ab]/iu.test(a) || a.startsWith("169.254.")) continue;
      known.set(a, name + " · " + nic.family);
    }
  return known;
}

async function selectHost(ask: Ask) {
  const choices = addresses();
  const numbered: string[] = [];
  for (const [address, network] of choices) {
    const index = address === "127.0.0.1" ? "L" : String(numbered.push(address));
    console.log(index, network, address);
  }
  const selection = await ask("请选择另一台电脑能访问的本机网络编号。不会扫描网络或调整防火墙。");
  const host =
    selection === "L"
      ? "127.0.0.1"
      : /^[1-9]\d*$/u.test(selection)
        ? numbered[Number(selection) - 1]
        : undefined;
  insist(host && choices.has(host), "未选择本机地址，未登记。");
  return host;
}

export async function approve(
  site: Installation,
  hash: string,
  ask: Ask,
  signal: AbortSignal
): Promise<void> {
  let request: Transfer<DeviceRequest>;
  try {
    request = deviceRequest(publicInput(await ask("粘贴连接申请或输入申请文件的绝对路径。")));
  } catch {
    throw new SetupStop("申请无效。请核对原件、版本、完整公钥、入口和 32 KiB 上限。");
  }
  const data = request.data;
  const issued = priorAnswer(site.registry, request);
  console.log("申请电脑", data.device_name);
  for (const entry of data.entries) console.log("登记入口", cliExecutorLabel(entry.assistant));
  console.log(data.hello_public_key ? "含本人确认公钥。" : "未绑定本人确认公钥。");
  console.log("申请校验码 SHA-256", request.sha256);
  const confirmed = await ask("请对照另一台电脑的完整校验码。相同才输入另一台电脑所示的前 12 位。");
  insist(confirmed === request.sha256.slice(0, 12), "校验码不符，未登记。");
  let response = issued;
  if (response) {
    insist(
      response.data.host_key === site.listener.hostKey &&
        response.data.port === site.listener.port &&
        addresses().has(response.data.host),
      "原答复对应的主机或地址已变更。请先核对原设备。"
    );
    console.log("同一申请已经登记，将提供原连接信息。");
  } else {
    const host = await selectHost(ask);
    const name = MachineNameSchema.parse(
      (await ask("请输入便于辨认的写作机名称，按回车使用本机名称。")) || hostname()
    );
    response = issueAnswer(site, request, host, name);
    console.log("允许连接", data.device_name, "→", name, host, "端口", site.listener.port);
    console.log("将新增一份待核对登记及一条专用公钥。只允许设备核对，不授予作品权限。");
    if ((await ask("输入 ALLOW 允许连接，其他输入取消。")) !== "ALLOW") {
      console.log("已取消，未登记。");
      return;
    }
    insist(addresses().has(host), "所选地址已变化，未登记。");
    await saveEnrollment(site, request, response, hash, signal);
    console.log("待核对。请在另一台电脑导入连接信息并测试。");
  }
  console.log("答复校验码 SHA-256", response.sha256);
  try {
    await offer(ask, "answer", data.request_id, response.raw);
  } catch {
    throw new SetupStop("已保留登记，但未能导出连接信息。可以再次导入原申请，选择新的空目录或复制。");
  }
}
export function issueAnswer(
  site: Installation,
  request: Transfer<DeviceRequest>,
  host: string,
  name: string
) {
  return deviceAnswer(
    JSON.stringify({
      v: 2,
      request_id: request.data.request_id,
      request_sha256: request.sha256,
      device_id: createUuidV7(),
      writer_name: name,
      host,
      port: site.listener.port,
      account,
      host_key: site.listener.hostKey
    }),
    request
  );
}
export async function saveEnrollment(
  site: Installation,
  request: Transfer<DeviceRequest>,
  response: ReturnType<typeof issueAnswer>,
  hash: string,
  signal: AbortSignal,
  check?: RegistrationCheck
) {
  const data = request.data;
  const device = {
    deviceId: response.data.device_id,
    fingerprint: sshFingerprint(data.ssh_public_key),
    entries: entriesFor(data),
    enrollment: { request: request.raw, answer: response.raw }
  };
  const registry = SshRegistrySchema.parse({
    ...site.registry,
    devices: [...site.registry.devices, device]
  });
  await register(site, registry, authorizedKey(data.ssh_public_key), hash, signal, check);
}
