/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：收件和扣账前在同一连接核对控制端当次许可，签名不跨阶段，等待不持有账本事务。
 */
import { randomBytes, type KeyObject } from "node:crypto";
import { uptime } from "node:os";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import {
  checkedWindow,
  proofHash,
  signLabRecord,
  verifyControllerCheck,
  verifyLabOperation,
  verifyLabReceipt,
  type ControllerCheck,
  type LabPolicy,
  type VerifiedLabOperation
} from "./lab-admission.ts";
import { ledgerStatus, type LedgerStatus } from "./lab-ledger.ts";
import type { WriterCheck } from "./lab-reservation.ts";
import { writerReceipt, type ConfirmDispatch } from "./managed-writer-release.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { writePhase, type WritePhase } from "./managed-service-wire-format.ts";

export type WritePermit = (phase: WritePhase, nonce: string, writer: WriterCheck) => ControllerCheck;

function evidence(op: VerifiedLabOperation, phase: WritePhase, nonce: string, observed: LedgerStatus) {
  const status = ledgerStatus.parse(observed);
  writePhase.parse(phase);
  guard(typeof nonce === "string" && /^[0-9a-f]{64}$/u.test(nonce));
  guard(op.action === (phase === "receive" || phase === "publish" ? "stage" : phase));
  guard(
    op.claim.scenario === "workbench" &&
      status.generation === op.claim.generation &&
      !status.stopped &&
      !status.pendingRun &&
      !status.exhausted &&
      !status.failures
  );
  if (phase === "open") guard(!status.activeBatch);
  else if (phase === "reserve" || status.activeBatch) guard(status.activeBatch === op.claim.batch);
  return digest(
    JSON.stringify(["writer-before-write-v1", phase, op.requestHash, op.commandHash, nonce, status])
  );
}

function challenge(phase: WritePhase, nonce: string, check: WriterCheck) {
  return digest(JSON.stringify(["controller-before-write-v1", phase, nonce, proofHash(check.proof)]));
}

// 只生成本次问答的答复。运行中的控制端须在持久队列复核事务内调用。
export function writerPrecommit(
  policy: LabPolicy,
  raw: Uint8Array,
  phase: WritePhase,
  nonce: string,
  writer: WriterCheck,
  key: KeyObject,
  remainingMs = 30000
): ControllerCheck {
  const op = verifyLabOperation(policy, raw);
  const receipt = verifyLabReceipt(policy, "writer", writer.proof, op);
  guard(receipt.result === "done" && receipt.evidence === evidence(op, phase, nonce, writer.status));
  const limit = Math.min(30000, remainingMs, writer.status.activeBatch ? writer.status.remainingMs : 30000);
  const request = checkedWindow(challenge(phase, nonce, writer), limit);
  const proof = signLabRecord(
    "command",
    {
      campaign: policy.campaign,
      generation: policy.generation,
      run: op.claim.run,
      action: "check",
      request
    },
    key
  );
  verifyControllerCheck(policy, proof, op.claim.run, request);
  return { proof, remainingMs: limit };
}

// 返回的同步核对函数也在写事务取得锁后执行，不能在等待文件校验或排队后沿用过期许可。
export async function writeWindow(
  policy: LabPolicy,
  op: VerifiedLabOperation,
  phase: WritePhase,
  status: LedgerStatus,
  key: KeyObject,
  confirm: ConfirmDispatch,
  signal: AbortSignal
) {
  const start = performance.now(),
    boot = uptime();
  let limit = Math.min(30000, status.activeBatch ? status.remainingMs : 30000);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
  function validate(current: LedgerStatus) {
    deadline.throwIfAborted();
    const elapsed = performance.now() - start,
      suspended = uptime() - boot;
    guard(elapsed >= 0 && elapsed < limit && suspended >= 0 && (suspended + 1) * 1000 < limit);
    guard(
      current.checkpoint === status.checkpoint && !current.stopped && current.generation === status.generation
    );
  }
  const nonce = randomBytes(32).toString("hex");
  const proof = writerReceipt(policy, op, key, "done", evidence(op, phase, nonce, status));
  const expected = challenge(phase, nonce, { proof, status });
  validate(status);
  const response = await whileActive(deadline, confirm(nonce, { status: { ...status }, proof }, deadline));
  guard(response.remainingMs <= 30000);
  verifyControllerCheck(policy, response.proof, op.claim.run, checkedWindow(expected, response.remainingMs));
  limit = Math.min(limit, response.remainingMs);
  validate(status);
  return validate;
}
