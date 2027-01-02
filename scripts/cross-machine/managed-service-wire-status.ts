/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过原 check 指令核实账本和本次挑战。查询不授予派发、领取或结算权限。
 */

import type { KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import {
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type VerifiedLabOperation
} from "./lab-admission.ts";
import { ledgerStatus, type LabLedger, type LedgerStatus } from "./lab-ledger.ts";
import type { WriterCheck } from "./lab-reservation.ts";
import { inspectWriter, writerReceipt, type WriterSite } from "./managed-writer-release.ts";
import { writerAnswer } from "./managed-service-wire-format.ts";

function requireRead(op: VerifiedLabOperation, nonce: string) {
  guard(op.action === "check" && op.claim.scenario === "workbench");
  guard(typeof nonce === "string" && /^[0-9a-f]{64}$/u.test(nonce));
}

// 签名清单已绑定实例对、运行号和命令。单独标明只读用途，不能复用在途检查的摘要。
// 两端均先按 ledgerStatus 解析，完整绑定剩余时间、停止位等未计入 checkpoint 的字段。
function evidence(nonce: string, status: LedgerStatus) {
  return digest(JSON.stringify(["writer-status-v1", nonce, status]));
}

// 仅由写作机固定服务装配。入口拿不到本机私钥、任意签名函数或账本路径。
export function ledgerSnapshotReader(
  identity: () => WriterSite,
  ledger: Pick<LabLedger, "status">,
  key: KeyObject
) {
  return (input: Uint8Array, nonce: string): WriterCheck => {
    const raw = Buffer.from(input);
    const site = identity();
    const { policy, op } = inspectWriter(site, key, raw);
    guard(Object.is(site.stopped, false));
    requireRead(op, nonce);
    // status 沿用写作机含休眠的时钟和过期保护。不能调用 restart 或续用旧批次。
    const status = ledgerStatus.parse(ledger.status());
    const checked = identity();
    guard(
      status.generation === policy.generation &&
        Object.is(checked.stopped, false) &&
        isDeepStrictEqual(site, checked)
    );
    const proof = writerReceipt(policy, op, key, "done", evidence(nonce, status));
    return { status, proof };
  };
}

// 控制端用自己发出的原清单和本次随机数调用。仅证明这一份状态的来源，
// 30 秒预算和本地队列、账本检查点及双端收尾是否一致仍由调用方核对。
export function verifyLedgerSnapshot(
  local: LabPolicy,
  raw: Uint8Array,
  nonce: string,
  answer: WriterCheck
): LedgerStatus {
  const op = verifyLabOperation(local, raw);
  requireRead(op, nonce);
  const { status, proof } = writerAnswer.parse(answer);
  const result = verifyLabReceipt(local, "writer", proof, op);
  guard(
    status.generation === local.generation &&
      result.result === "done" &&
      result.evidence === evidence(nonce, status)
  );
  return status;
}
