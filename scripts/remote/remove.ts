/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理员确认设备后先禁用再清理，仅移除对应公钥，最后写入可重试核对的记录。
 */

import { isDeepStrictEqual } from "node:util";
import { CLI_CONFIG, type SshRegistry } from "@narrative-maestro/shared";
import { deviceRegistry, enrollment, sshFingerprint } from "../../packages/core/src/services/cli-device.ts";
import type { Ask } from "../native/public-files.ts";
import { deviceStatus, installation, missingKeys, type Installation } from "./installation.ts";
import { exclusive } from "./prepare.ts";
import { replaceOwned } from "./registry.ts";
import { keysFile } from "./restrictions.ts";
import { insist, manual, rootText, SetupStop } from "./system.ts";

const pending = "已禁用待清理。原连接不能继续访问。请核对受管清单和公钥，使用相同设备编号重试移除。";
const uncertain = "未核实移除结果。请检查写作服务并运行 status，再按原设备编号重试。";

// 只移除选定的公钥。多把同时缺失时仍能逐台处理，其他缺失项既不补回，也不报就绪。
export function removalPlan(registry: SshRegistry, id: string, keys: string) {
  const device = registry.devices.find((row) => row.deviceId.toLowerCase() === id);
  const priorMissing = missingKeys(registry, keys);
  insist(device && priorMissing, manual);
  const missing = priorMissing.filter((row) => row !== id);
  const request = enrollment(device)?.request;
  const after = {
    ...registry,
    devices: registry.devices.filter((d) => d !== device),
    removed: [
      ...(registry.removed ?? []),
      {
        deviceId: id,
        fingerprint: device.fingerprint,
        ...(request && { request: { id: request.data.request_id, sha256: request.sha256 } })
      }
    ]
  };
  const data = JSON.stringify(after) + "\n";
  const remaining = keys
    .split("\n")
    .filter((line) => !line || sshFingerprint(line.split(" ").slice(-2).join(" ")) !== device.fingerprint)
    .join("\n");
  insist(
    Buffer.byteLength(data) <= 1024 * 1024 &&
      isDeepStrictEqual(missingKeys(deviceRegistry(data), remaining), missing),
    manual
  );
  return { after, data, remaining, missing };
}

export async function clear(site: Installation, id: string, hash: string, signal: AbortSignal) {
  signal.throwIfAborted();
  insist(isDeepStrictEqual(installation(hash, true), site), manual);
  const service = site.service.gid,
    login = site.login.gid;
  const previous = rootText(CLI_CONFIG, service, 0o640);
  const keys = rootText(keysFile, login, 0o640);
  insist(isDeepStrictEqual(deviceRegistry(previous), site.registry), manual);
  const { data, remaining, after, missing } = removalPlan(site.registry, id, keys);
  // 先提交禁用、关闭对应连接并清理全部委托。失联也不得把公钥补回去。
  const result = await deviceStatus(site, id);
  if (!result) {
    const status = await deviceStatus(site);
    throw new SetupStop(status?.disabled.includes(id) ? pending : uncertain);
  }
  try {
    signal.throwIfAborted();
    if (keys !== remaining) replaceOwned(keysFile, login, keys, remaining);
    insist(rootText(keysFile, login, 0o640) === remaining, pending);
    // 清单最后提交。若上一步后中断，下次可从缺少该条公钥的状态恢复。
    signal.throwIfAborted();
    replaceOwned(CLI_CONFIG, service, previous, data);
    const done = installation(hash, true);
    insist(
      isDeepStrictEqual(done.registry, after) &&
        isDeepStrictEqual(done.missing ?? [], missing) &&
        done.listener.control === site.listener.control &&
        (await deviceStatus(done)),
      pending
    );
  } catch {
    throw new SetupStop(pending);
  }
}

export async function removeDevice(site: Installation, hash: string, ask: Ask, signal: AbortSignal) {
  const id = (await ask("请输入要移除的电脑的完整设备编号。")).trim().toLowerCase();
  if (site.registry.removed?.some((row) => row.deviceId.toLowerCase() === id)) {
    console.log("该设备已移除，未改动其他电脑。");
    return;
  }
  const device = site.registry.devices.find((row) => row.deviceId.toLowerCase() === id);
  insist(device, "没有这个设备编号，未移除。");
  console.log("移除电脑", enrollment(device)?.request.data.device_name ?? "管理员预设", id);
  console.log("将停止该设备的所有连接、申请与授权，移除专用公钥。已收交稿保留，无法收回已经交给对方的副本。");
  if ((await ask("输入 REMOVE 确认移除，其他输入取消。")) !== "REMOVE") {
    console.log("已取消，未移除。");
    return;
  }
  await exclusive(() => clear(site, id, hash, signal));
  console.log("已移除。旧连接已停止，重新连接需使用新的申请和公钥。");
  if (site.missing?.some((missing) => missing !== id))
    console.log("还有其他电脑的公钥缺失。请运行 status 核对剩余登记。");
}
