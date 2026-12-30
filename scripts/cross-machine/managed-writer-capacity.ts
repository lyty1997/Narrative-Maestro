/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按登记、公钥、逐台移除和禁用归档的实际封装预留本轮容量。
 */
import { isDeepStrictEqual } from "node:util";
import { DEVICE_BYTES, type SshDevice, type SshRegistry } from "@narrative-maestro/shared";
import { assistants, sharedEntries } from "../../packages/core/src/pairing/endpoint.ts";
import { deviceRegistry, enrollment } from "../../packages/core/src/services/cli-device.ts";
import { keysMatch } from "../remote/installation.ts";
import { removalPlan } from "../remote/remove.ts";
import { authorizedKey } from "../remote/restrictions.ts";
import { writerInstance } from "./dedicated.ts";
import { guard, owner } from "./lab.ts";
import { parseHistory, referenceHash } from "./removal-history.ts";

type History = ReturnType<typeof parseHistory>;
export interface WriterInventory {
  readonly registry: SshRegistry;
  readonly keys: string;
  readonly history: History | undefined;
}

const limits = { registry: 1024 * 1024, keys: 1024 * 1024, archive: 2 * 1024 * 1024, rows: 8192 };
type Sizes = typeof limits;

export function checkWriterLimits(sizes: Sizes) {
  const warnings: (keyof Sizes)[] = [];
  for (const name of ["registry", "keys", "archive", "rows"] as const) {
    const value = sizes[name];
    guard(Number.isSafeInteger(value) && value >= 0 && value <= limits[name]);
    if (5 * value >= 4 * limits[name]) warnings.push(name);
  }
  return { sizes, warnings };
}

const id = "0".repeat(36);
const hash = "0".repeat(64);
const fingerprint = "0".repeat(50);
const stamp = "0000-00-00T00:00:00.000000Z";
// 首次开窗前还没有申请。合法 JSON 原文嵌入外层字符串时，每个 UTF-8 字节最多占两字节。
// 只用等长占位计算上界，不能把这些占位当作实际登记、禁用或归档凭证。
const reserve = {
  deviceId: id,
  fingerprint,
  entries: assistants.map((assistant) => ({ entryId: id, assistant })),
  enrollment: { request: "\\".repeat(DEVICE_BYTES), answer: "\\".repeat(DEVICE_BYTES) }
};
const retired = { deviceId: id, fingerprint, request: { id, sha256: hash } };
const keyBytes = Buffer.byteLength(authorizedKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "A".repeat(42)));
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// 只从空闲的、已回读的基线出发。固定登记器在同一互斥区内重新传入本轮已知的原件。
// 预留未到的一台或两台，已到的设备使用产品移除计划逐步演算，包含最后的换行。
export function writerCapacity(site: WriterInventory, run: string, added: readonly SshDevice[] = []) {
  owner.shape.run.parse(run);
  const { registry, keys, history } = site;
  guard(registry.devices.length === 0 && added.length <= 2 && keysMatch(registry, keys));
  guard(isDeepStrictEqual(deviceRegistry(JSON.stringify(registry)), registry));
  if (history) {
    parseHistory(JSON.stringify(history), writerInstance);
    guard(history.run !== run);
  }
  const rows = history?.rows ?? [];
  guard(referenceHash(rows) === referenceHash(registry.removed ?? []));
  const sizes: Sizes = {
    registry: bytes(registry) + 1,
    keys: Buffer.byteLength(keys),
    rows: rows.length + 2,
    archive: 0
  };
  let current = registry;
  let lines = keys;
  for (const d of added) {
    current = deviceRegistry(JSON.stringify({ ...current, devices: [...current.devices, d] }));
    const device = current.devices.at(-1);
    guard(device);
    const linked = enrollment(device);
    guard(linked && sharedEntries(linked.request.data));
    lines += authorizedKey(linked.request.data.ssh_public_key);
    guard(keysMatch(current, lines));
  }

  const future = Array.from({ length: 2 - added.length }, () => reserve);
  sizes.keys = Buffer.byteLength(lines) + keyBytes * future.length;
  const measure = (extra: (typeof reserve)[], removed: number) => {
    sizes.registry = Math.max(
      sizes.registry,
      1 +
        bytes({
          ...current,
          devices: [...current.devices, ...extra],
          ...(removed
            ? { removed: [...(current.removed ?? []), ...Array.from({ length: removed }, () => retired)] }
            : {})
        })
    );
  };
  measure(future, 0);
  for (const d of added) {
    const plan = removalPlan(current, d.deviceId, lines);
    guard(plan.missing.length === 0);
    current = plan.after;
    lines = plan.remaining;
    measure(future, 0);
  }
  for (let n = 1; n <= future.length; n++) measure(future.slice(n), n);
  const next = [...added, ...future].map(({ deviceId, fingerprint }) => ({
    deviceId,
    fingerprint,
    created: stamp,
    disabled: stamp
  }));
  sizes.archive = bytes({ machine: writerInstance, run, rows: [...rows, ...next], sha256: hash });
  return checkWriterLimits(sizes);
}
