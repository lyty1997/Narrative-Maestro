/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从本机封存区按候选摘要只读取得两份构建原件和工作台描述符。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { checkedBytes } from "../native/files.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { candidateId, labPolicy, proofHash, signedLabRecord, type LabPolicy } from "./lab-admission.ts";
import { privateDirectory } from "./managed-site-lock.ts";
import type { WriterRelease } from "./managed-writer-release.ts";

function sealed(path: string) {
  const file = lstatSync(path, { bigint: true });
  guard(file.isFile() && file.nlink === 1n && file.size > 0n);
  if (process.platform !== "win32")
    guard(Number(file.uid) === process.geteuid?.() && (file.mode & 0o7777n) === 0o400n);
  return file;
}
function unchanged(a: BigIntStats, b: BigIntStats) {
  guard(a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.size === b.size);
}
function record<T>(path: string, schema: z.ZodType<T>): T {
  const before = sealed(path);
  const bytes = checkedBytes(path);
  unchanged(before, sealed(path));
  return parseLabRecord(bytes, schema);
}

export function readSitePolicy(base: string): LabPolicy {
  privateDirectory(base);
  return record(join(base, "policy.json"), labPolicy);
}

// 这里仅投影本机原件。验签、允许的版本与代次、来源的一致性仍由
// verifyLabOperation 和 verifyWriterRelease 统一裁决，不接受随请求另传的路径或替代文件。
const fields = z.strictObject({
  campaign: labPolicy.shape.campaign,
  generation: labPolicy.shape.generation,
  source: z.strictObject({
    repository: z.literal("lyty1997/Narrative-Maestro"),
    commit: z.string(),
    version: z.string(),
    lock: z.string(),
    migrations: z.string(),
    adapter: z.string()
  }),
  package: z.string(),
  tools: z.string()
});
const crossFields = fields.extend({ workbench: z.string() });

export function readSiteRelease(base: string, local: LabPolicy, candidate: string): WriterRelease {
  const store = join(base, "candidates");
  const root = join(store, z.hash("sha256").parse(candidate));
  privateDirectory(base);
  privateDirectory(store);
  const folder = privateDirectory(root);
  const entries = readdirSync(root);
  guard(
    entries.length === 3 &&
      entries.includes("native.json") &&
      entries.includes("cross.json") &&
      entries.includes("workbench")
  );
  const first = record(join(root, "native.json"), signedLabRecord);
  const second = record(join(root, "cross.json"), signedLabRecord);
  guard(candidateId({ nativeProof: proofHash(first), crossProof: proofHash(second) }) === candidate);
  const { campaign, generation, ...native } = parseLabRecord(Buffer.from(first.payload), fields);
  const {
    campaign: other,
    generation: epoch,
    ...cross
  } = parseLabRecord(Buffer.from(second.payload), crossFields);
  guard(
    campaign === local.campaign &&
      generation === local.generation &&
      other === campaign &&
      epoch === generation
  );
  const path = join(root, "workbench");
  const file = sealed(path);
  return {
    native,
    cross,
    openWorkbench() {
      const current = privateDirectory(root);
      guard(current.dev === folder.dev && current.ino === folder.ino);
      unchanged(file, sealed(path));
      const fd = openSync(
        path,
        constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
      );
      try {
        unchanged(file, fstatSync(fd, { bigint: true }));
        unchanged(file, sealed(path));
        return fd;
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    }
  };
}
