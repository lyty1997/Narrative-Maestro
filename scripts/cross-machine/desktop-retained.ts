/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：受管区只保留最近清退的一组双包和原选版依据。可否回退另由双方核对结算。
 */
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, inspect, sameFile } from "../native/files.ts";
import { builds, guard } from "./lab.ts";
import { verifyDesktopBuilds } from "./desktop-packages.ts";
import { verifyLabOperation, type LabPolicy } from "./lab-admission.ts";

type Slot = "retained" | "copying" | "retiring";
function paths(base: string, slot: Slot = "retained") {
  const root = join(directory(join(base, "lab-desktop")), slot);
  return { root, stage: join(root, "stage"), packages: join(root, "packages") };
}
export function readRetained(base: string, policy: LabPolicy) {
  return verifySlot(base, policy, "retained");
}
function verifySlot(base: string, policy: LabPolicy, slot: Slot) {
  const { root, stage, packages } = paths(base, slot);
  guard(readdirSync(directory(root)).length === 2);
  const raw = checkedBytes(stage);
  const op = verifyLabOperation(policy, raw);
  guard(op.action === "stage" && op.claim.scenario === "workbench");
  verifyDesktopBuilds(packages, op.claim.slot);
  return raw;
}

// 已验证完整包清单后才列出可移除的普通文件，未知目录或换件保留现场。
export function releaseRetained(base: string, policy: LabPolicy, expected: Uint8Array) {
  removeSlot(base, policy, expected, "retained");
}
function removeSlot(base: string, policy: LabPolicy, expected: Uint8Array, slot: "retiring" | "retained") {
  guard(verifySlot(base, policy, slot).equals(expected));
  const { root, stage, packages } = paths(base, slot);
  const folders = builds.map((b) => directory(join(packages, b)));
  const files = [stage, ...folders.flatMap((dir) => readdirSync(dir).map((name) => join(dir, name)))].map(
    (path) => {
      const old = inspect(path);
      guard(old && sameFile(old, old));
      return () => {
        guard(sameFile(old, inspect(path)));
        unlinkSync(path);
      };
    }
  );
  guard(verifySlot(base, policy, slot).equals(expected));
  for (const remove of files) remove();
  for (const d of [...folders, packages, root]) rmdirSync(directory(d));
}

export function keepDesktop(base: string, policy: LabPolicy, raw: Uint8Array, source: string) {
  const op = verifyLabOperation(policy, raw);
  guard(op.action === "stage" && op.claim.scenario === "workbench");
  verifyDesktopBuilds(source, op.claim.slot);
  const { root, stage, packages } = paths(base, "copying");
  const live = paths(base).root;
  const retired = paths(base, "retiring").root;
  guard(!inspect(root) && !inspect(retired));
  const disk = statfsSync(base, { bigint: true });
  let bytes = BigInt(raw.length);
  for (const build of builds) {
    const folder = directory(join(source, build));
    for (const name of readdirSync(folder)) {
      const info = inspect(join(folder, name));
      guard(info && sameFile(info, info));
      bytes += BigInt(info.size);
    }
  }
  guard(disk.bavail * disk.bsize >= bytes);
  const old = inspect(live) ? readRetained(base, policy) : null;
  if (old) guard(verifyLabOperation(policy, old).claim.run !== op.claim.run);
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(stage, raw, { flag: "wx", flush: true, mode: 0o600 });
  verifyDesktopBuilds(source, op.claim.slot, packages);
  guard(verifySlot(base, policy, "copying").equals(raw));
  if (old) {
    guard(readRetained(base, policy).equals(old));
    renameSync(live, retired);
  }
  try {
    guard(!inspect(live));
    renameSync(root, live);
  } catch (error) {
    if (old && !inspect(live) && verifySlot(base, policy, "retiring").equals(old)) renameSync(retired, live);
    throw error;
  }
  guard(readRetained(base, policy).equals(raw));
  if (old) removeSlot(base, policy, old, "retiring");
}
