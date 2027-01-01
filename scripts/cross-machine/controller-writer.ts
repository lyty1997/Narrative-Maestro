/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：控制端只经既有单清单和分阶段帧核实写作机。状态证明、在途复核、原号结果各自验证。
 */
import { randomBytes, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  candidateId,
  labPolicy,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import type { SoakQueue } from "./lab-controller.ts";
import { cleanupHash, verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import { entryEvidence, entryOutput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { encodeWire, wireReply, wireRequest, type WireRequest } from "./managed-service-wire-format.ts";
import { wireBudget } from "./managed-service-wire-io.ts";
import { verifyLedgerSnapshot } from "./managed-service-wire-status.ts";

export interface WriterLink {
  // 每次使用独立通道。供稿时只续写本轮已固定的原件，其他命令不能带附件。
  readonly bytes: number;
  exchange(frame: Buffer, signal: AbortSignal, answer?: (frame: Buffer) => Buffer): Promise<Buffer>;
}
function body(raw: Uint8Array) {
  return parseLabRecord(raw, entryEvidence);
}

export function controllerWriter(link: WriterLink, policy: () => LabPolicy, parent: AbortSignal) {
  const local = labPolicy.parse(policy());
  function check() {
    parent.throwIfAborted();
    guard(isDeepStrictEqual(local, labPolicy.parse(policy())));
    parent.throwIfAborted();
    return local;
  }
  async function send(request: WireRequest, answer?: (frame: Buffer) => Buffer) {
    const frame = encodeWire(wireRequest.parse(request));
    const budget = wireBudget(parent)[request.op === "supply" ? "supply" : "normal"];
    let active = true;
    function valid() {
      guard(active);
      check();
      budget.check();
    }
    valid();
    try {
      const reply = await whileActive(
        budget.signal,
        link.exchange(
          frame,
          budget.signal,
          answer &&
            ((line) => {
              valid();
              const result = answer(line);
              valid();
              return result;
            })
        )
      );
      const value = wireReply(request.op, reply);
      valid();
      return value;
    } finally {
      active = false;
    }
  }
  async function legacy(raw: Uint8Array, allowed: readonly string[]) {
    const op = verifyLabOperation(check(), raw);
    guard(allowed.includes(op.action));
    const budget = wireBudget(parent).normal;
    const result = entryOutput(
      await whileActive(budget.signal, link.exchange(Buffer.from(raw), budget.signal))
    );
    check();
    budget.check();
    return { op, result };
  }
  async function interactive(
    raw: Uint8Array,
    queue: SoakQueue,
    key: KeyObject,
    start?: { stage: Uint8Array; desktop: SignedLabRecord }
  ) {
    const op = verifyLabOperation(check(), raw);
    const action = start ? "start" : "stage";
    guard(op.action === action);
    const seen = new Set<string>();
    const response = await send(
      start
        ? { op: "start", raw: body(raw), stage: body(start.stage), desktop: start.desktop }
        : { op: "stage", raw: body(raw) },
      (line) => {
        const question = wireReply(action, line);
        guard("nonce" in question && !seen.has(question.nonce));
        seen.add(question.nonce);
        return encodeWire(queue.confirm(raw, question.nonce, question.writer, key));
      }
    );
    guard(seen.size > 0 && "fresh" in response && "proof" in response && response.fresh);
    const signed = verifyLabReceipt(check(), "writer", response.proof, op);
    guard(signed.result === (start ? "accepted" : "done") && signed.evidence === candidateId(op.claim));
    return response.proof;
  }
  return {
    check,
    interactive,
    async status(input: Uint8Array) {
      const budget = wireBudget(parent).normal;
      const nonce = randomBytes(32).toString("hex");
      const raw = Buffer.from(input);
      guard(verifyLabOperation(check(), raw).action === "check");
      const response = await send({ op: "check", raw: body(raw), nonce });
      guard("status" in response);
      const result = verifyLedgerSnapshot(check(), raw, nonce, response);
      budget.check();
      return result;
    },
    async supply(raw: Uint8Array) {
      const op = verifyLabOperation(check(), raw);
      guard(op.action === "stage");
      const result = await send({ op: "supply", raw: body(raw), bytes: link.bytes });
      guard("candidate" in result && result.candidate === candidateId(op.claim));
    },
    async preflight(raw: Uint8Array) {
      const { op, result } = await legacy(raw, ["check"]);
      guard(op.action === "check" && "warnings" in result);
      return result;
    },
    async reserve(raw: Uint8Array) {
      const { op, result } = await legacy(raw, ["open", "reserve", "query"]);
      guard("proof" in result);
      const proof = verifyLabReceipt(check(), "writer", result.proof, op);
      if (op.action === "query") guard(!result.fresh);
      else
        guard(
          (op.action === "open" || op.action === "reserve") && result.fresh && proof.result === "accepted"
        );
      return { signed: result.proof, proof };
    },
    async retire(raw: Uint8Array) {
      const { op, result } = await legacy(raw, ["retire"]);
      guard(op.action === "retire" && "signature" in result);
      guard(verifyLabReceipt(check(), "writer", result, op).result === "done");
      return result;
    },
    async collect(raw: Uint8Array) {
      const { op, result } = await legacy(raw, ["collect"]);
      guard(op.action === "collect" && "receipt" in result);
      const proof = verifyLabReceipt(check(), "writer", result.receipt, op);
      guard(proof.result === "done" && proof.evidence === cleanupHash("writer", result.report));
      return result;
    },
    async finish(raw: Uint8Array, evidence: CleanupEvidence) {
      const expected = verifiedCleanup(check(), raw, evidence);
      const response = await send(wireRequest.parse({ op: "finish", raw: body(raw), evidence }));
      guard(isDeepStrictEqual(response, expected));
    }
  };
}
