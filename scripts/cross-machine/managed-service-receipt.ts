/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：写作机只按原操作复核双方现有签名。将当次核验与领取、双端收尾与本机回执分开。
 */
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { guard } from "./lab.ts";
import {
  candidateId,
  checkedWindow,
  labPolicy,
  signedLabRecord,
  verifyControllerCheck,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import { ledgerStatus } from "./lab-ledger.ts";
import { currentCheck } from "./lab-reservation.ts";
import { verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import { entryInput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import type { FixedService } from "./managed-service.ts";
import { verifyDesktopStage, type ConfirmDispatch } from "./managed-writer-release.ts";

type Service = Parameters<FixedService["serve"]>[0];
type Actions = Pick<Service, "check" | "stage" | "start" | "finish">;
const challenge = z.hash("sha256");
const answer = z.strictObject({ status: ledgerStatus, proof: signedLabRecord });
const confirm = z.strictObject({ remainingMs: z.int(), proof: signedLabRecord });
const claim = z.strictObject({ fresh: z.boolean(), proof: signedLabRecord });
const cleanup = z.strictObject({ report: z.unknown(), receipt: signedLabRecord });
const both = z.strictObject({ writer: cleanup, desktop: cleanup });

function copy(raw: Uint8Array) {
  entryInput(raw);
  return Buffer.from(raw);
}

// 只在受管程序内部装配，不扩展 SSH 单清单入口。核对材料由原有调用方交付，缺一即停止。
// 状态查回仍走原 query，不能用核对回执宣告完成，也不能续用上一条确认连接。
export function receiptOperations(
  routes: Actions,
  current: () => LabPolicy,
  link: AbortSignal,
  deadline: () => void = () => {
    link.throwIfAborted();
  }
): Actions {
  function begin(input: Uint8Array) {
    link.throwIfAborted();
    const raw = copy(input);
    const policy = labPolicy.parse(current());
    const op = verifyLabOperation(policy, raw);
    function check() {
      link.throwIfAborted();
      guard(same(policy, labPolicy.parse(current())));
      link.throwIfAborted();
    }

    const seen = new Set<string>();
    let confirmed = false;
    function confirmation(send: ConfirmDispatch): ConfirmDispatch {
      return async (nonce, writer, deadline) => {
        // 同一操作每次核验都取新随机量，前一次尚未取得有效签名时禁止并发跳步。
        guard((seen.size === 0 || confirmed) && !seen.has(nonce));
        seen.add(nonce);
        confirmed = false;
        check();
        const signal = AbortSignal.any([link, deadline]);
        signal.throwIfAborted();
        const local = answer.parse(writer);
        const { request } = currentCheck(policy, op, challenge.parse(nonce), local);
        const response = confirm.parse(await whileActive(signal, send(nonce, local, signal)));
        check();
        signal.throwIfAborted();
        verifyControllerCheck(
          policy,
          response.proof,
          op.claim.run,
          checkedWindow(request, response.remainingMs)
        );
        confirmed = true;
        return response;
      };
    }

    async function dispatch(
      action: "stage" | "start",
      send: ConfirmDispatch,
      execute: (proof: ConfirmDispatch) => ReturnType<Service["stage"]>
    ) {
      guard(op.action === action && typeof send === "function");
      check();
      // 断线停止回传，并阻止下一次交付。已交付的动作由 withManagedSite 跟踪至实际退出。
      const result = claim.parse(await whileActive(link, execute(confirmation(send))));
      check();
      const signed = verifyLabReceipt(policy, "writer", result.proof, op);
      const state = action === "stage" ? "done" : result.fresh ? "accepted" : "hold";
      guard(confirmed && signed.evidence === candidateId(op.claim) && signed.result === state);
      return result;
    }
    return { raw, policy, op, check, dispatch, delivery: { signal: link, check, deadline } };
  }
  return {
    check(raw, nonce) {
      const task = begin(raw);
      guard(task.op.action === "stage" || task.op.action === "start");
      task.check();
      const current = answer.parse(routes.check(task.raw, challenge.parse(nonce)));
      currentCheck(task.policy, task.op, nonce, current);
      task.check();
      return current;
    },
    async stage(raw, send) {
      const task = begin(raw);
      return task.dispatch("stage", send, (confirm) => routes.stage(task.raw, confirm, task.delivery));
    },
    async start(raw, stage, desktop: SignedLabRecord, send) {
      const task = begin(raw);
      const bound = copy(stage);
      const signed = signedLabRecord.parse(desktop);
      verifyDesktopStage(task.policy, task.op, bound, signed);
      return task.dispatch("start", send, (confirm) =>
        routes.start(task.raw, bound, signed, confirm, task.delivery)
      );
    },
    finish(raw, evidence: CleanupEvidence) {
      const task = begin(raw);
      const proof = both.parse(structuredClone(evidence));
      const expected = verifiedCleanup(task.policy, task.raw, proof);
      task.check();
      const actual = routes.finish(task.raw, proof);
      guard(same(actual, expected));
      task.check();
      return expected;
    }
  };
}
