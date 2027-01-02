/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将原号停止与本次挑战、准备时的检查点及停后实际批轮额度绑定，只确认停机决定。
 */
import type { KeyObject } from "node:crypto";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import { verifyLabReceipt, type LabPolicy, type VerifiedLabOperation } from "./lab-admission.ts";
import { ledgerStatus, type LedgerStatus, type StopOwnership } from "./lab-ledger.ts";
import { writerReceipt } from "./managed-writer-release.ts";
import { stoppedAnswer } from "./managed-service-wire-format.ts";

export interface StopProgress {
  readonly before: LedgerStatus;
  openPermitted: boolean;
  opened: boolean;
  reservePermitted: boolean;
  reserved: boolean;
}

interface Stopped {
  status: LedgerStatus;
  origin: string;
  ownership: StopOwnership;
}

function evidence(op: VerifiedLabOperation, nonce: string, stopped: Stopped) {
  guard(op.action === "stop" && typeof nonce === "string" && /^[0-9a-f]{64}$/u.test(nonce));
  return digest(
    JSON.stringify([
      "writer-stop-v1",
      op.commandHash,
      nonce,
      stopped.origin,
      stopped.ownership,
      ledgerStatus.parse(stopped.status)
    ])
  );
}

export function stoppedReceipt(
  policy: LabPolicy,
  op: VerifiedLabOperation,
  nonce: string,
  stopped: Stopped,
  key: KeyObject
) {
  const proof = writerReceipt(policy, op, key, "stopped", evidence(op, nonce, stopped));
  return stoppedAnswer.parse({ status: stopped.status, ownership: stopped.ownership, proof });
}

export function verifyStopped(
  policy: LabPolicy,
  op: VerifiedLabOperation,
  nonce: string,
  received: unknown,
  progress: StopProgress
) {
  const { status, ownership, proof } = stoppedAnswer.parse(received);
  const before = ledgerStatus.parse(progress.before);
  const receipt = verifyLabReceipt(policy, "writer", proof, op);
  guard(
    receipt.result === "stopped" &&
      receipt.evidence === evidence(op, nonce, { status, ownership, origin: before.checkpoint })
  );
  guard(
    before.generation === policy.generation &&
      !before.stopped &&
      !before.pendingRun &&
      !before.exhausted &&
      !before.failures &&
      status.generation === before.generation &&
      status.stopped === "manual" &&
      !status.activeBatch &&
      status.failures === before.failures
  );
  const reused = before.activeBatch !== null,
    charged = ownership === "charged";
  if (reused) guard(before.activeBatch === op.claim.batch && (charged || ownership === "reused"));
  else if (ownership === "unopened") guard(!progress.opened && !progress.reservePermitted);
  else guard((charged || ownership === "opened") && progress.openPermitted);
  if (charged) guard(progress.reservePermitted && (reused || progress.opened));
  else guard(!progress.reserved);
  guard(
    status.batches === before.batches + Number(!reused && ownership !== "unopened") &&
      status.rounds === before.rounds + Number(charged) &&
      status.pendingRun === (charged ? op.claim.run : null)
  );
}
