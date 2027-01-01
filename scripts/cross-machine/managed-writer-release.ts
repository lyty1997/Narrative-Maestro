/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对固定执行身份和候选制品，按本次原号互验换版回执与控制端已派发检查点。
 */
import { createHash, createPublicKey, randomBytes, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, readSync } from "node:fs";
import { uptime } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseUniqueJson } from "@narrative-maestro/shared";
import { digest } from "../native/package.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  candidateId,
  checkedWindow,
  labPolicy,
  signLabRecord,
  verifyControllerCheck,
  verifyLabOperation,
  verifyLabReceipt,
  type ControllerCheck,
  type LabPolicy,
  type SignedLabRecord,
  type VerifiedLabOperation
} from "./lab-admission.ts";
import type { LabLedger } from "./lab-ledger.ts";
import { checkWriterAction, currentCheck, type WriterCheck } from "./lab-reservation.ts";

export interface WriterSite {
  readonly local: LabPolicy;
  readonly instance: string;
  readonly address: string;
  readonly hostKey: string;
  readonly manager: string;
  readonly runner: string;
  readonly service: { uid: number; gid: number; name: string; shell: string; dir: string };
  readonly isolated: boolean;
  readonly stopped: boolean;
}

// 仅供固化组件调用。对应只读暂存区中两份构建及本机工作台的独立测量，不能取命令自报值。
type Build<K extends "native" | "cross"> = Omit<
  Parameters<typeof signLabRecord<K>>[1],
  "campaign" | "generation"
>;
export interface WriterRelease {
  readonly native: Build<"native">;
  readonly cross: Build<"cross">;
  // 只由本机受管存储在固定目录中打开不可变原件。返回新描述符，调用方负责关闭。
  openWorkbench(): number;
}

function verifyFile(fd: number, expected: string) {
  try {
    const info = fstatSync(fd, { bigint: true });
    guard(
      info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= BigInt(Number.MAX_SAFE_INTEGER)
    );
    if (process.platform !== "win32") guard(Number(info.uid) === process.getuid?.() && !(info.mode & 0o222n));
    const h = createHash("sha256");
    const chunk = Buffer.alloc(Math.min(256 * 1024, Number(info.size)));
    let position = 0;
    while (position < Number(info.size)) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, Number(info.size) - position), position);
      guard(n > 0);
      h.update(chunk.subarray(0, n));
      position += n;
    }
    const after = fstatSync(fd, { bigint: true });
    guard(
      info.dev === after.dev &&
        info.ino === after.ino &&
        info.size === after.size &&
        info.ctimeNs === after.ctimeNs &&
        info.mtimeNs === after.mtimeNs &&
        h.digest("hex") === expected
    );
  } finally {
    closeSync(fd);
  }
}

export function inspectWriter(site: WriterSite, key: KeyObject, raw: Uint8Array) {
  const policy = labPolicy.parse(site.local);
  const op = verifyLabOperation(policy, raw);
  const { slot } = op.claim;
  guard(
    key.type === "private" &&
      key.asymmetricKeyType === "ed25519" &&
      createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64url") ===
        policy.keys.writer
  );
  guard(
    site.instance === slot.linux.instance && site.address === slot.writer && site.hostKey === slot.hostKey
  );
  guard(site.manager === policy.writerManager && site.runner === policy.writerRunner);
  guard(
    Object.is(site.isolated, true) &&
      site.service.uid === policy.writerUid &&
      site.service.gid === policy.writerUid &&
      site.service.name === slot.linux.user &&
      site.service.dir === "/home/" + slot.linux.user &&
      site.service.shell === "/usr/sbin/nologin"
  );
  return { policy, op };
}

const envelope = z.object({ payload: z.string() });

export function verifyWriterRelease(policy: LabPolicy, raw: Uint8Array, measured: WriterRelease) {
  // 从刚验过签名的同一份字节取完整构建声明，不能只比较工作台和两个包的摘要。
  const op = verifyLabOperation(policy, raw);
  const { campaign, generation } = op.claim;
  const signed = parseLabRecord(raw, z.object({ native: envelope, cross: envelope }));
  for (const key of ["native", "cross"] as const) {
    guard(
      isDeepStrictEqual(parseUniqueJson(signed[key].payload), { ...measured[key], campaign, generation })
    );
  }
  // 两种安装器与清单的组合摘要由 168 按实际文件核验，164 核验工作台原件，
  // 启动前再以同一候选的 desktop stage 回执把两端实测结果绑定在一起。
  verifyFile(measured.openWorkbench(), op.workbench);
  return candidateId(op.claim);
}

export function writerReceipt(
  local: LabPolicy,
  op: VerifiedLabOperation,
  key: KeyObject,
  result: "done" | "hold" | "accepted" | "stopped",
  evidence: string
) {
  const receipt = signLabRecord(
    "writer",
    {
      campaign: local.campaign,
      generation: local.generation,
      run: op.claim.run,
      request: op.requestHash,
      action: op.action,
      command: op.commandHash,
      result,
      evidence
    },
    key
  );
  verifyLabReceipt(local, "writer", receipt, op);
  return receipt;
}

export function verifyDesktopStage(
  policy: LabPolicy,
  op: VerifiedLabOperation,
  stage: Uint8Array,
  receipt: SignedLabRecord
) {
  const selected = verifyLabOperation(policy, stage);
  guard(op.action === "start" && selected.action === "stage" && selected.requestHash === op.requestHash);
  const proof = verifyLabReceipt(policy, "desktop", receipt, selected);
  guard(proof.result === "done" && proof.evidence === candidateId(op.claim));
  return selected.commandHash;
}

export type ConfirmDispatch = (
  nonce: string,
  writer: WriterCheck,
  signal: AbortSignal
) => Promise<ControllerCheck>;

// 每次检查重新取随机量。远端确认、文件复核及本机提交共用一个窗口，不在事务中等待控制端。
export async function dispatchWindow(
  policy: LabPolicy,
  raw: Uint8Array,
  key: KeyObject,
  ledger: LabLedger,
  confirm: ConfirmDispatch,
  signal: AbortSignal
) {
  const op = verifyLabOperation(policy, raw);
  const boot = uptime();
  const since = performance.now();
  let checkpoint: string | undefined;
  let limit = 30000;

  // 每次重新问询都在同一个窗口内。签名、磁盘读写和等锁只会消耗预算。
  // 写入选版日志时与账本共用 SQLite，事务内只能读取时钟和取消状态，不能再次取锁。
  function remaining() {
    const duration = performance.now() - since;
    const elapsed = uptime() - boot;
    signal.throwIfAborted();
    guard(elapsed >= 0 && elapsed < 30 && duration >= 0 && duration < limit && (elapsed + 1) * 1000 < limit);
    return limit - duration;
  }
  function validate() {
    const current = ledger.status();
    guard(
      current.checkpoint === checkpoint &&
        current.pendingRun === op.claim.run &&
        current.activeBatch === op.claim.batch &&
        current.remainingMs > 0 &&
        !current.stopped
    );
    return Math.min(current.remainingMs, remaining());
  }

  async function refresh() {
    const nonce = randomBytes(32).toString("hex");
    const writer = checkWriterAction(policy, raw, nonce, ledger, key);
    const { status, request } = currentCheck(policy, op, nonce, writer);
    checkpoint ??= status.checkpoint;
    limit = Math.min(limit, status.remainingMs);
    const remaining = validate();
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, remaining);
    const waiting = AbortSignal.any([deadline.signal, signal]);
    let abort: (() => void) | undefined;
    try {
      const reply = await new Promise<ControllerCheck>((resolve, reject) => {
        abort = () => {
          reject(new Error("控制端确认已中断"));
        };
        waiting.addEventListener("abort", abort, { once: true });
        void confirm(nonce, writer, waiting).then(resolve, reject);
      });
      const { proof, remainingMs } = reply;
      verifyControllerCheck(policy, proof, op.claim.run, checkedWindow(request, remainingMs));
      limit = Math.min(limit, remainingMs);
      validate();
    } finally {
      if (abort) waiting.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }
  await refresh();
  return { validate, refresh, remaining };
}

export function writerTrust(p: LabPolicy) {
  // 暂停和撤销可以随时收紧，管理组件、身份及授权代次则由首次登记固定。
  return digest(JSON.stringify({ ...labPolicy.parse(p), enabled: true, revoked: [] }));
}
