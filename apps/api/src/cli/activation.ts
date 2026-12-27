/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只允许当前作者的有效配对窗口激活共享设备，清理时避开正在提交的激活。
 */

import { enrollment, type CliService } from "@narrative-maestro/core";
import { sharedEntries } from "@narrative-maestro/core/pairing/endpoint";
import type { SshDevice } from "@narrative-maestro/shared";

type Owner = Parameters<CliService["pairing"]["activateDevice"]>[1];
const sessions = new Map<string, { verify: () => Promise<boolean>; owner: Owner }>();
const activating = new Set<string>();
export function permitActivation(id: string, verify: () => Promise<boolean>, owner?: Owner) {
  sessions.set(id, { verify, owner });
  return () => {
    sessions.delete(id);
  };
}
export function inFlight(id: string) {
  return activating.has(id);
}

export async function activateRegistered(
  service: { pairing: Pick<CliService["pairing"], "activateDevice" | "pendingDevices"> },
  device: SshDevice
): Promise<boolean> {
  const linked = enrollment(device);
  if (!linked || !sharedEntries(linked.request.data)) return service.pairing.activateDevice(device);
  const id = device.deviceId;
  const pending = await service.pairing.pendingDevices([device]);
  if (!pending) return false;
  if (!pending.includes(id)) return true;
  const verify = sessions.get(id);
  if (!verify || activating.has(id)) return false;
  activating.add(id);
  try {
    if (!(await verify.verify()) || sessions.get(id) !== verify) return false;
    return await service.pairing.activateDevice(device, verify.owner);
  } finally {
    activating.delete(id);
  }
}
