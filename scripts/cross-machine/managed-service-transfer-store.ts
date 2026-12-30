/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 root 专有空目录中排他封存公开材料和停用态凭据，只撤回本次核准的原件。
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkedBytes, inspect, sameFile } from "../native/files.ts";
import { owner } from "../remote/system.ts";
import { parseLabRecord, writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  publicFile,
  stagedPublic,
  transferLock,
  transferPublic
} from "./managed-service-transfer-inspect.ts";
import {
  transferHome,
  transferReceipt,
  transferUser,
  type TransferPins,
  type TransferReceipt
} from "./managed-service-transfer-policy.ts";

const proof = "disabled.json";

export interface TransferPlan {
  readonly pins: TransferPins;
  readonly image: string;
  readonly policy: string;
}
function persist(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function create(path: string, bytes: Buffer) {
  const fd = openSync(path, "wx", 0o400);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    guard(sameFile(fstatSync(fd), owner(path, false, 0, 0, 0o400)));
  } finally {
    closeSync(fd);
  }
}
function unchanged(before: Stats, after: Stats) {
  return before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs;
}

function binding(plan: TransferPlan, uid: number, tag: string) {
  const { source, writer, key, fingerprint } = plan.pins;
  const dir = lstatSync(transferHome, { bigint: true });
  return transferReceipt.parse({
    account: transferUser,
    uid,
    tag,
    instance: writerInstance,
    image: plan.image,
    policy: plan.policy,
    source,
    writer,
    key,
    fingerprint,
    volume: String(dir.dev),
    inode: String(dir.ino)
  });
}

export function readTransfer(plan: TransferPlan) {
  if (!inspect(transferHome)) return;
  const parent = owner(transferHome, true, 0, 0, 0o700);
  const names = readdirSync(transferHome);
  guard(names.length === 2 && names.includes(publicFile) && names.includes(proof));
  const pub = join(transferHome, publicFile);
  const saved = join(transferHome, proof);
  const key = owner(pub, false, 0, 0, 0o400);
  const record = owner(saved, false, 0, 0, 0o400);
  transferPublic(pub, plan.pins, true);
  const bytes = checkedBytes(saved, 2048);
  const parsed = parseLabRecord(bytes, transferReceipt);
  const result = binding(plan, parsed.uid, parsed.tag);
  guard(bytes.equals(Buffer.from(JSON.stringify(result) + "\n")));
  guard(unchanged(parent, owner(transferHome, true, 0, 0, 0o700)));
  guard(
    unchanged(record, owner(saved, false, 0, 0, 0o400)) && unchanged(key, owner(pub, false, 0, 0, 0o400))
  );
  return { binding: result, parent, key, record };
}

export type SealedTransfer = NonNullable<ReturnType<typeof readTransfer>>;

export function sameTransfer(plan: TransferPlan, expected: SealedTransfer) {
  const current = readTransfer(plan);
  guard(current && isDeepStrictEqual(current.binding, expected.binding));
  for (const name of ["parent", "key", "record"] as const) guard(unchanged(current[name], expected[name]));
}

// 不接受外来文件名。写出且回读全部公开材料后才能尝试建号。中途中断一律保留现场。
export function sealTransfer(plan: TransferPlan, uid: number) {
  const bytes = stagedPublic(plan.pins);
  mkdirSync(transferHome, { mode: 0o700 });
  owner(transferHome, true, 0, 0, 0o700);
  persist(dirname(transferHome));
  const receipt: TransferReceipt = binding(plan, uid, "nm348-" + randomBytes(12).toString("hex"));
  create(join(transferHome, publicFile), bytes);
  create(join(transferHome, proof), Buffer.from(JSON.stringify(receipt) + "\n"));
  persist(transferHome);
  const result = readTransfer(plan);
  guard(result && isDeepStrictEqual(result.binding, receipt));
  return result;
}

export function retireTransfer(plan: TransferPlan, original: SealedTransfer) {
  sameTransfer(plan, original);
  for (const [name, entry] of [
    [publicFile, original.key],
    [proof, original.record]
  ] as const) {
    const path = join(transferHome, name);
    guard(unchanged(entry, owner(path, false, 0, 0, 0o400)));
    unlinkSync(path);
  }
  persist(transferHome);
  const parent = owner(transferHome, true, 0, 0, 0o700);
  guard(parent.dev === original.parent.dev && parent.ino === original.parent.ino);
  rmdirSync(transferHome);
  persist(dirname(transferHome));
  guard(!inspect(transferHome));
}

// 读预检不需要创建锁。两个控制台都确认时，只有一个能在锁内重新校验并修改。
export function exclusively(perform: () => void) {
  mkdirSync(transferLock, { mode: 0o700 });
  const before = owner(transferLock, true, 0, 0, 0o700);
  try {
    perform();
  } finally {
    guard(unchanged(before, owner(transferLock, true, 0, 0, 0o700)));
    rmdirSync(transferLock);
  }
}
