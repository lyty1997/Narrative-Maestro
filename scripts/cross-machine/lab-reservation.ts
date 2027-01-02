/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在测试写作机完成双来源准入、批次预扣和回执绑定，原号重投只读回执。
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import {
  ledgerStatus,
  type LabLedger,
  type LedgerFence,
  type LedgerOutcome,
  type LedgerRun,
  type LedgerStatus
} from "./lab-ledger.ts";
import {
  candidateId,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type VerifiedLabOperation,
  type SignedLabRecord
} from "./lab-admission.ts";

export function reservationFor(operation: VerifiedLabOperation): LedgerRun {
  const c = operation.claim;
  return {
    batch: c.batch,
    run: c.run,
    request: operation.requestHash,
    candidate: candidateId(c),
    scenario: digest(JSON.stringify([c.scenario, c.build, c.round]))
  };
}

// 已扣次不代表业务终态。只有双方回收核实后的通过记录才能回报完成。
function previous(outcome: LedgerOutcome | null) {
  if (outcome === "passed") return "done";
  if (outcome === "failed") return "denied";
  return "hold";
}

export function resultHash(
  generation: number,
  claim: LedgerRun,
  sequence: number,
  outcome: LedgerOutcome | null
) {
  return digest(
    JSON.stringify([
      generation,
      claim.batch,
      claim.run,
      claim.candidate,
      claim.scenario,
      claim.request,
      sequence,
      outcome
    ])
  );
}

function writerProof(
  local: LabPolicy,
  op: VerifiedLabOperation,
  key: KeyObject,
  evidence: string,
  result: "accepted" | "done" | "stopped" | "hold" | "denied"
): SignedLabRecord {
  const record = signLabRecord(
    "writer",
    {
      campaign: local.campaign,
      generation: local.generation,
      run: op.claim.run,
      request: op.requestHash,
      action: op.action,
      command: op.commandHash,
      evidence,
      result
    },
    key
  );
  verifyLabReceipt(local, "writer", record, op);
  return record;
}

export interface WriterCheck {
  readonly status: LedgerStatus;
  readonly proof: SignedLabRecord;
}

// 168 每次领取时才产生随机量，只有仍在途的原号可取得 164 的本次检查回执。
function checkDigest(nonce: string, state: LedgerStatus) {
  guard(typeof nonce === "string" && /^[0-9a-f]{64}$/u.test(nonce));
  return digest(JSON.stringify([nonce, ledgerStatus.parse(state)]));
}

export function checkWriterAction(
  local: LabPolicy,
  raw: Uint8Array,
  nonce: string,
  ledger: LabLedger,
  key: KeyObject
): WriterCheck {
  const op = verifyLabOperation(local, raw);
  guard(op.action === "stage" || op.action === "start");
  const row = ledger.lookup(op.claim.run);
  guard(row?.request === op.requestHash && row.outcome === null);
  const status = ledger.status();
  guard(
    status.generation === local.generation &&
      status.stopped === null &&
      status.pendingRun === op.claim.run &&
      status.activeBatch === op.claim.batch
  );
  const proof = writerProof(local, op, key, checkDigest(nonce, status), "accepted");
  return { status, proof };
}

export function currentCheck(
  local: LabPolicy,
  op: VerifiedLabOperation,
  nonce: string,
  reported: WriterCheck
) {
  guard(op.action === "stage" || op.action === "start");
  const status = ledgerStatus.parse(reported.status);
  const proof = verifyLabReceipt(local, "writer", reported.proof, op);
  guard(
    status.generation === local.generation &&
      status.pendingRun === op.claim.run &&
      status.activeBatch === op.claim.batch &&
      status.stopped === null
  );
  guard(proof.result === "accepted" && proof.evidence === checkDigest(nonce, status));
  return {
    status,
    request: digest(JSON.stringify([op.requestHash, op.commandHash, proofHash(reported.proof), nonce]))
  };
}

// 真实准入只在受管端持有单实例所有权、实测组件和权限均已核对后调用。
// 预扣只返回首次派发资格，后续仍须在副作用前检查停用状态及两端的同一检查点。
export function reserveSignedRun(
  local: LabPolicy,
  raw: Uint8Array,
  ledger: LabLedger,
  key: KeyObject,
  validate?: LedgerFence
): {
  readonly fresh: boolean;
  readonly proof: SignedLabRecord;
} {
  const op = verifyLabOperation(local, raw);
  const claim = reservationFor(op);
  const before = ledger.status();
  guard(before.generation === local.generation);
  // 在写账前核实本机签发身份，拒绝候选文件冒充管理组件。
  guard(
    key.type === "private" &&
      key.asymmetricKeyType === "ed25519" &&
      createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64url") === local.keys.writer
  );
  if (op.action === "stop") {
    const status = ledger.stop(claim);
    return { fresh: false, proof: writerProof(local, op, key, status.checkpoint, "stopped") };
  }
  if (op.action === "query") {
    const row = ledger.lookup(claim.run);
    guard(row?.request === claim.request && row.batch === claim.batch);
    return {
      fresh: false,
      proof: writerProof(
        local,
        op,
        key,
        resultHash(row.generation, row, row.sequence, row.outcome),
        previous(row.outcome)
      )
    };
  }
  guard(!before.stopped);
  if (op.action === "open") {
    const opened = ledger.openBatch(claim, validate);
    const current = ledger.status();
    guard(!current.stopped && !opened.closed && current.activeBatch === claim.batch);
    return {
      fresh: opened.fresh,
      proof: writerProof(local, op, key, current.checkpoint, opened.fresh ? "accepted" : "done")
    };
  }
  guard(op.action === "reserve");
  const row = ledger.reserve(claim, validate);
  const current = ledger.status();
  const fresh =
    row.fresh &&
    row.outcome === null &&
    !current.stopped &&
    current.activeBatch === claim.batch &&
    current.pendingRun === claim.run;
  if (row.fresh) guard(fresh);
  return {
    fresh,
    proof: writerProof(local, op, key, current.checkpoint, fresh ? "accepted" : previous(row.outcome))
  };
}

// 仅验证静态条件，不能凭旧回执启动。调用者必须在实际阶段持有同代次唯一执行权。
export function verifyDesktopReservation(
  local: LabPolicy,
  raw: Uint8Array,
  receipt: SignedLabRecord,
  observed: {
    readonly manager: string;
    readonly runner: string;
    readonly windowsA: string;
    readonly windowsB: string;
    readonly checkpoint: string;
    readonly stopped: boolean;
    readonly pack: string;
  }
): VerifiedLabOperation {
  const op = verifyLabOperation(local, raw);
  guard(op.action === "reserve" && typeof observed.stopped === "boolean" && !observed.stopped);
  const proof = verifyLabReceipt(local, "writer", receipt, op);
  guard(proof.result === "accepted" && proof.evidence === observed.checkpoint);
  guard(observed.manager === local.desktopManager && observed.runner === local.desktopRunner);
  guard(observed.windowsA === local.windowsA && observed.windowsB === local.windowsB);
  guard(observed.pack === op.claim.slot.packages[op.claim.build]);
  return op;
}
