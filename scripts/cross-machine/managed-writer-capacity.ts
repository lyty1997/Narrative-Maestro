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

export type RegistryBytes = Pick<Sizes, "registry" | "keys">;

// 归档没有尾换行。真实运行号、摘要与对应的占位串等长，旧行与微秒时间按原件计入。
export function archiveBytes(rows: History["rows"]) {
  const archive = bytes({ machine: writerInstance, run: "0".repeat(24), rows, sha256: hash });
  guard(rows.length <= limits.rows && archive <= limits.archive);
  return archive;
}

// 只从空闲的、已回读的基线出发。固定登记器在同一互斥区内重新传入本轮已知的原件。
// 预留未到的一台或两台，已到的设备使用产品移除计划逐步演算，包含最后的换行。
export function writerPlan(
  site: WriterInventory,
  run: string,
  added: readonly SshDevice[] = [],
  original = JSON.stringify(site.registry) + "\n"
) {
  owner.shape.run.parse(run);
  const { registry, keys, history } = site;
  guard(registry.devices.length === 0 && added.length <= 2 && keysMatch(registry, keys));
  // 回退写回的是登记原件。确认语义与现场一致，保留合法的缩进、转义和换行占用。
  guard(isDeepStrictEqual(deviceRegistry(original), registry));
  if (history) {
    parseHistory(JSON.stringify(history), writerInstance);
    guard(history.run !== run);
  }
  const rows = history?.rows ?? [];
  guard(referenceHash(rows) === referenceHash(registry.removed ?? []));
  const previous = { registry: Buffer.byteLength(original), keys: Buffer.byteLength(keys) };
  const admissions: RegistryBytes[] = [];
  const removals: RegistryBytes[] = [];
  let current = registry;
  let lines = keys;
  function measure(unknown: number, removed: number): RegistryBytes {
    const projected = {
      ...current,
      devices: [...current.devices, ...Array.from({ length: unknown }, () => reserve)],
      ...(removed
        ? { removed: [...(current.removed ?? []), ...Array.from({ length: removed }, () => retired)] }
        : {})
    };
    return { registry: bytes(projected) + 1, keys: Buffer.byteLength(lines) + keyBytes * unknown };
  }
  for (const d of added) {
    current = deviceRegistry(JSON.stringify({ ...current, devices: [...current.devices, d] }));
    const device = current.devices.at(-1);
    guard(device);
    const linked = enrollment(device);
    guard(linked && sharedEntries(linked.request.data));
    lines += authorizedKey(linked.request.data.ssh_public_key);
    guard(keysMatch(current, lines));
    admissions.push(measure(0, 0));
  }

  const future = Array.from({ length: 2 - added.length }, () => reserve);
  for (let n = 1; n <= future.length; n++) admissions.push(measure(n, 0));
  for (const d of added) {
    const plan = removalPlan(current, d.deviceId, lines);
    guard(plan.missing.length === 0);
    current = plan.after;
    lines = plan.remaining;
    removals.push(measure(future.length, 0));
  }
  for (let n = 1; n <= future.length; n++) removals.push(measure(future.length - n, n));
  const next = [...added, ...future].map(({ deviceId, fingerprint }) => ({
    deviceId,
    fingerprint,
    created: stamp,
    disabled: stamp
  }));
  const phases = [previous, ...admissions, ...removals];
  const report = checkWriterLimits({
    registry: Math.max(...phases.map((p) => p.registry)),
    keys: Math.max(...phases.map((p) => p.keys)),
    rows: rows.length + next.length,
    archive: archiveBytes([...rows, ...next])
  });
  return { previous, admissions, removals, report };
}

export function writerCapacity(site: WriterInventory, run: string, added: readonly SshDevice[] = []) {
  return writerPlan(site, run, added).report;
}
