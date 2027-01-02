/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按登记、回退、依次移除和归档的实际替换顺序检查剩余空间。
 */
import { dirname } from "node:path";
import { CLI_CONFIG, type SshDevice } from "@narrative-maestro/shared";
import { keysFile } from "../remote/restrictions.ts";
import { rootText } from "../remote/system.ts";
import { guard } from "./lab.ts";
import {
  archiveBytes,
  writerPlan,
  type RegistryBytes,
  type WriterInventory
} from "./managed-writer-capacity.ts";
import { historyRoot, writerVolume } from "./managed-writer-volume.ts";

type Plan = ReturnType<typeof writerPlan>;
type Volume = ReturnType<typeof writerVolume>;
type Pending = { admission: number; part: keyof RegistryBytes; previous: number } | { removal: number };

function fits(volume: Volume, sizes: number[]) {
  let blocks = 0n;
  for (const bytes of sizes) {
    guard(Number.isSafeInteger(bytes) && bytes >= 0);
    blocks += (BigInt(bytes) + volume.bsize - 1n) / volume.bsize;
  }
  // 即使最后一份公钥清单为空，独占创建临时文件仍需一个节点。
  guard(blocks <= volume.available && BigInt(sizes.length) <= volume.freeNodes);
}

// 现场原件已经计入占用，不预支其可能释放的空间。对本次检查之后的每一次替换，
// 先把临时文件和仍在用的版本一起计入峰值，改名后才去掉被替换版本。
export function checkWriterSpace(plan: Plan, pending?: Pending) {
  if (pending) {
    const index = "admission" in pending ? pending.admission : pending.removal;
    guard(index === 0 || index === 1);
  }
  const root = dirname(CLI_CONFIG);
  guard(root === dirname(keysFile));
  const config = { ...writerVolume(root) };
  const archive = writerVolume(historyRoot);
  const shared = config.dev === archive.dev;
  if (shared) {
    guard(config.bsize === archive.bsize);
    if (archive.available < config.available) config.available = archive.available;
    if (archive.freeNodes < config.freeNodes) config.freeNodes = archive.freeNodes;
  }

  const live = new Map<keyof RegistryBytes, number>();
  function replace(file: keyof RegistryBytes, bytes: number, state = live) {
    fits(config, [...state.values(), bytes]);
    state.set(file, bytes);
  }
  const admitting = pending && "admission" in pending ? pending : undefined;
  const removing = pending && "removal" in pending ? pending.removal : undefined;
  if (removing === undefined) {
    for (const [index, next] of plan.admissions.entries()) {
      if (admitting && index < admitting.admission) continue;
      const previous = index ? plan.admissions[index - 1] : plan.previous;
      guard(previous);
      const here = admitting?.admission === index;
      if (!here || admitting.part === "registry") replace("registry", next.registry);
      replace("keys", next.keys);
      // 待核对失败或回读不符时，产品只回退本次登记。旧文件可能包含额外空白。
      const rollback = new Map(live);
      replace("keys", previous.keys, rollback);
      replace("registry", here ? admitting.previous : previous.registry, rollback);
    }
  }
  for (const next of plan.removals.slice(removing ?? 0)) {
    replace("keys", next.keys);
    replace("registry", next.registry);
  }
  fits(shared ? config : archive, [...(shared ? live.values() : []), plan.report.sizes.archive]);
}

export function measuredWriterCapacity(site: WriterInventory, run: string, added: readonly SshDevice[] = []) {
  // 专机登记由已核准的写作服务组读取。原文只参与空间计算，不改变签名和检查点。
  const original = rootText(CLI_CONFIG, 1001, 0o640);
  guard(typeof original === "string" && original.length > 0);
  const plan = writerPlan(site, run, added, original);
  checkWriterSpace(plan);
  return plan.report;
}

export function checkArchiveSpace(rows: Parameters<typeof archiveBytes>[0]) {
  fits(writerVolume(historyRoot), [archiveBytes(rows)]);
}
