/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在开批前固定本代下一轮的原请求。收件标记永不补造或更新，账本、选版和原件各自核实。
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { checkedBytes, sameFile } from "../native/files.ts";
import { guard, owner } from "./lab.ts";
import { candidateId, type LabPolicy, type VerifiedLabOperation } from "./lab-admission.ts";
import { ledgerStatus, type LabLedger } from "./lab-ledger.ts";
import { readSiteRelease } from "./managed-site-files.ts";
import { privateDirectory } from "./managed-site-lock.ts";
import { workbenchLimit } from "./managed-service-wire-format.ts";

const identity = z.strictObject({
  generation: z.int().positive(),
  sequence: z.int().min(1).max(48),
  run: owner.shape.run,
  request: z.hash("sha256"),
  candidate: z.hash("sha256")
});
type Identity = z.infer<typeof identity>;
export function intakeId(op: VerifiedLabOperation, sequence: number): Identity {
  return identity.parse({
    generation: op.claim.generation,
    sequence,
    run: op.claim.run,
    request: op.requestHash,
    candidate: candidateId(op.claim)
  });
}
function fileName(sequence: number) {
  return identity.shape.sequence.parse(sequence).toString().padStart(2, "0") + ".json";
}
function read(root: string, sequence: number) {
  const path = join(root, fileName(sequence));
  const before = lstatSync(path);
  guard(before.isFile() && before.nlink === 1 && before.size <= 512);
  if (process.platform !== "win32")
    guard(before.uid === process.geteuid?.() && (before.mode & 0o7777) === 0o400);
  const raw = checkedBytes(path, 512);
  const value = identity.parse(JSON.parse(raw.toString("utf8")) as unknown);
  const after = lstatSync(path);
  guard(
    value.sequence === sequence &&
      raw.equals(Buffer.from(JSON.stringify(value))) &&
      sameFile(before, after) &&
      before.ctimeMs === after.ctimeMs
  );
  return value;
}

function verifyStored(base: string, policy: LabPolicy, candidate: string) {
  const contents = readSiteRelease(base, policy, candidate);
  const fd = contents.openWorkbench();
  try {
    const size = fstatSync(fd).size;
    guard(size > 0 && size <= workbenchLimit);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let seen = 0;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      seen += n;
      guard(seen <= size);
      hash.update(buffer.subarray(0, n));
    }
    guard(seen === size && hash.digest("hex") === contents.cross.workbench);
    // 重开时由原件读取层复核 inode、长度和变更时间。
    closeSync(contents.openWorkbench());
  } finally {
    closeSync(fd);
  }
}

export function intakeRecords(base: string, policy: LabPolicy, ledger: Pick<LabLedger, "status" | "lookup">) {
  const root = join(base, "intake"),
    store = join(base, "candidates");
  const directory = privateDirectory(root);
  // 同一次服务寿命内，见过的原号不能消失或被改写，包括跨轮复用同一份原件的情形。
  let observed: Identity[] = [];
  const sealed = new Map<string, readonly bigint[]>();
  function stamp(candidate: string) {
    privateDirectory(join(store, candidate));
    const info = lstatSync(join(store, candidate, "workbench"), { bigint: true });
    return [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size] as const;
  }
  function checkFile(candidate: string) {
    const old = sealed.get(candidate);
    const before = stamp(candidate);
    if (old) {
      guard(same(before, old));
      readSiteRelease(base, policy, candidate);
    } else {
      // 首次及重启完整读取。之后任何身份或变更时间漂移也要停机，
      // 不替代原预检、开批、预扣各自对实际字节的校验。
      verifyStored(base, policy, candidate);
    }
    guard(same(before, stamp(candidate)));
    sealed.set(candidate, before);
  }
  function unchanged() {
    const now = privateDirectory(root);
    guard(directory.dev === now.dev && directory.ino === now.ino);
  }
  function exact(id: Identity) {
    unchanged();
    guard(same(read(root, id.sequence), id));
    unchanged();
  }
  function scan() {
    unchanged();
    privateDirectory(store);
    const status = ledgerStatus.parse(ledger.status());
    guard(!status.stopped && status.generation === policy.generation);
    const names = readdirSync(root).sort();
    guard(
      names.length <= 48 &&
        names.length >= status.rounds &&
        names.length <= status.rounds + Number(!status.pendingRun)
    );
    const records = names.map((name, i) => {
      guard(name === fileName(i + 1));
      const found = read(root, i + 1);
      guard(found.generation === policy.generation);
      const row = ledger.lookup(found.run);
      if (i < status.rounds) {
        guard(
          row?.sequence === found.sequence &&
            row.generation === found.generation &&
            row.request === found.request &&
            row.candidate === found.candidate
        );
        guard(
          row.outcome === "passed" ||
            (row.outcome === null && row.run === status.pendingRun && i === status.rounds - 1)
        );
      } else guard(!row);
      return found;
    });
    guard(same(records.slice(0, observed.length), observed));
    guard(new Set(records.map((r) => r.run)).size === records.length);
    const candidates = [...new Set(records.map((r) => r.candidate))].sort();
    guard(candidates.length <= 3 && same(readdirSync(store).sort(), candidates));
    for (const id of candidates) checkFile(id);
    guard(ledger.status().checkpoint === status.checkpoint);
    unchanged();
    observed = records;
    return { records, candidates, status };
  }
  function append(id: Identity) {
    unchanged();
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      guard(directory.dev === opened.dev && directory.ino === opened.ino && opened.isDirectory());
      writeFileSync(join(root, fileName(id.sequence)), JSON.stringify(id), {
        mode: 0o400,
        flag: "wx",
        flush: true
      });
      fsyncSync(fd);
      exact(id);
    } finally {
      closeSync(fd);
    }
  }
  return {
    scan,
    exact,
    append,
    recover() {
      return scan().records.at(-1);
    }
  };
}
