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
  signedLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import type { SoakQueue } from "./lab-controller.ts";
import type { WriterCheck } from "./lab-reservation.ts";
import type { ControllerCheck } from "./lab-admission.ts";
import { cleanupHash, verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import { entryEvidence, entryOutput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { encodeWire, wireReply, wireRequest, type WireRequest } from "./managed-service-wire-format.ts";
import { wireBudget } from "./managed-service-wire-io.ts";
import { verifyLedgerSnapshot } from "./managed-service-wire-status.ts";
import type { WritePermit } from "./managed-service-wire-precommit.ts";
import { verifyStopped, type StopProgress } from "./managed-service-wire-stop.ts";

export interface WriterLink {
  // 每次使用独立通道。供稿时只续写本轮已固定的原件，其他命令不能带附件。
  readonly bytes: number;
  exchange(frame: Buffer, signal: AbortSignal, answer?: (frame: Buffer) => Buffer): Promise<Buffer>;
}
export type DesktopChallenge = (
  nonce: string
) => Promise<{ writer: WriterCheck; controller: ControllerCheck }>;
function body(raw: Uint8Array) {
  return parseLabRecord(raw, entryEvidence);
}
type ReplyWindow = ReturnType<typeof wireBudget>["normal"];

export function controllerWriter(link: WriterLink, policy: () => LabPolicy, parent: AbortSignal) {
  const local = labPolicy.parse(policy());
  function check() {
    parent.throwIfAborted();
    guard(isDeepStrictEqual(local, labPolicy.parse(policy())));
    parent.throwIfAborted();
    return local;
  }
  // 收到完整帧后还要复核本机许可、签名和阶段语义。普通请求及供稿各使用
  // 一个从调用到交还证据的窗口，不能在进入核签或切换协议时重新计时。
  function bounded<Args extends unknown[], Result>(
    operation: (budget: ReplyWindow, ...args: Args) => Promise<Result>,
    kind: "normal" | "supply" = "normal"
  ) {
    return async (...args: Args): Promise<Result> => {
      const budget = wireBudget(parent)[kind];
      budget.check();
      const result = await operation(budget, ...args);
      budget.check();
      return result;
    };
  }
  async function send(request: WireRequest, budget: ReplyWindow, answer?: (frame: Buffer) => Buffer) {
    const frame = encodeWire(wireRequest.parse(request));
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
              const turn = wireBudget(budget.signal).challenge(request.op);
              valid();
              const result = answer(line);
              valid();
              turn.check();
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
  async function legacy(budget: ReplyWindow, raw: Uint8Array, allowed: readonly string[]) {
    const op = verifyLabOperation(check(), raw);
    guard(allowed.includes(op.action));
    budget.check();
    const result = entryOutput(
      await whileActive(budget.signal, link.exchange(Buffer.from(raw), budget.signal))
    );
    check();
    budget.check();
    return { op, result };
  }
  async function write(
    budget: ReplyWindow,
    request: Extract<WireRequest, { op: "supply" | "open" | "reserve" }>,
    permit: WritePermit
  ) {
    const expected = request.op === "supply" ? ["receive", "publish"] : [request.op];
    const seen = new Set<string>();
    const state = { invalid: false };
    const result = await send(request, budget, (line) => {
      try {
        const question = wireReply(request.op, line);
        guard(
          !state.invalid &&
            "phase" in question &&
            question.phase === expected[seen.size] &&
            !seen.has(question.nonce)
        );
        seen.add(question.nonce);
        return encodeWire(permit(question.phase, question.nonce, question.writer));
      } catch (error) {
        state.invalid = true;
        throw error;
      }
    });
    guard(!state.invalid && seen.size === expected.length);
    return result;
  }
  async function status(budget: ReplyWindow, input: Uint8Array) {
    const nonce = randomBytes(32).toString("hex");
    const raw = Buffer.from(input);
    guard(verifyLabOperation(check(), raw).action === "check");
    const response = await send({ op: "check", raw: body(raw), nonce }, budget);
    guard("status" in response);
    return verifyLedgerSnapshot(check(), raw, nonce, response);
  }
  async function interactive(
    raw: Uint8Array,
    queue: SoakQueue,
    key: KeyObject,
    start?: { stage: Uint8Array; desktop: SignedLabRecord }
  ) {
    const windows = wireBudget(parent);
    const op = verifyLabOperation(check(), raw);
    const action = start ? "start" : "stage";
    guard(op.action === action);
    const seen = new Set<string>();
    const frame: WireRequest = start
      ? { op: "start", raw: body(raw), stage: body(start.stage), desktop: start.desktop }
      : { op: "stage", raw: body(raw) };
    const budget = windows.request(frame);
    const response = await send(frame, budget, (line) => {
      const question = wireReply(action, line);
      guard("nonce" in question && !seen.has(question.nonce));
      seen.add(question.nonce);
      return encodeWire(queue.confirm(raw, question.nonce, question.writer, key));
    });
    guard(seen.size > 0 && "fresh" in response && "proof" in response && response.fresh);
    const signed = verifyLabReceipt(check(), "writer", response.proof, op);
    guard(signed.result === (start ? "accepted" : "done") && signed.evidence === candidateId(op.claim));
    budget.check();
    return response.proof;
  }
  return {
    check,
    interactive,
    // 168 自己产生挑战。转交同一操作的原件，不能拿账本快照或另一阶段的回答充数。
    async desktop<T>(
      input: Uint8Array,
      queue: SoakQueue,
      key: KeyObject,
      execute: (respond: DesktopChallenge, signal: AbortSignal) => Promise<T>
    ) {
      const windows = wireBudget(parent);
      const raw = Buffer.from(input);
      const op = verifyLabOperation(check(), raw);
      guard(op.action === "stage" || op.action === "start");
      const action = op.action;
      // 选版从首次请求直到回执验真共用一个窗口。启动入口还等待本轮业务退出，
      // 启动时限只约束启动核对，不能截断已就绪的业务。
      const lifetime = windows.dispatch(action);
      const signal = action === "stage" ? lifetime.signal : parent;
      const seen = new Set<string>();
      let active = true,
        ready = true,
        invalid = false;
      // await 期间允许传送端报告断开或异常帧，恢复时必须读取此刻的状态。
      function validate(requireIdle: boolean) {
        guard(active && !invalid && (!requireIdle || ready));
      }
      try {
        lifetime.check();
        const result = await whileActive(
          signal,
          execute(async (nonce) => {
            if (!active || !ready || invalid || seen.has(nonce)) {
              invalid = true;
              throw Error("桌面挑战重复、并发或已结束");
            }
            ready = false;
            seen.add(nonce);
            lifetime.check();
            const budget = wireBudget(lifetime.signal).challenge(action);
            const writer = await send({ op: "check", raw: body(raw), nonce }, budget);
            validate(false);
            guard("status" in writer);
            const controller = queue.confirm(raw, nonce, writer, key);
            check();
            budget.check();
            lifetime.check();
            ready = true;
            return { writer, controller };
          }, signal)
        );
        const local = check();
        validate(true);
        guard(seen.size > 0);
        if (action === "stage") {
          const proof = verifyLabReceipt(local, "desktop", signedLabRecord.parse(result), op);
          guard(proof.result === "done" && proof.evidence === candidateId(op.claim));
          lifetime.check();
        }
        return result;
      } finally {
        active = false;
      }
    },
    status: bounded(status),
    supply: bounded(async (budget, raw: Uint8Array, permit: WritePermit) => {
      const op = verifyLabOperation(check(), raw);
      guard(op.action === "stage");
      const result = await write(budget, { op: "supply", raw: body(raw), bytes: link.bytes }, permit);
      guard("candidate" in result && result.candidate === candidateId(op.claim));
    }, "supply"),
    preflight: bounded(async (budget, raw: Uint8Array) => {
      const { op, result } = await legacy(budget, raw, ["check"]);
      guard(op.action === "check" && "warnings" in result);
      return result;
    }),
    reserve: bounded(async (budget, raw: Uint8Array, permit?: WritePermit) => {
      const op = verifyLabOperation(check(), raw);
      const { action } = op;
      guard(action === "query" || action === "open" || action === "reserve");
      const result =
        action === "query"
          ? (await legacy(budget, raw, ["query"])).result
          : await write(budget, { op: action, raw: body(raw) }, (phase, nonce, writer) => {
              guard(permit);
              return permit(phase, nonce, writer);
            });
      guard("proof" in result && "fresh" in result);
      const proof = verifyLabReceipt(check(), "writer", result.proof, op);
      if (op.action === "query") guard(!result.fresh);
      else
        guard(
          (op.action === "open" || op.action === "reserve") && result.fresh && proof.result === "accepted"
        );
      return { signed: result.proof, proof };
    }),
    stop: bounded(async (budget, raw: Uint8Array, progress: StopProgress) => {
      const op = verifyLabOperation(check(), raw);
      guard(op.action === "stop");
      const nonce = randomBytes(32).toString("hex");
      const result = await send({ op: "stop", raw: body(raw), nonce }, budget);
      verifyStopped(check(), op, nonce, result, progress);
    }),
    retire: bounded(async (budget, raw: Uint8Array) => {
      const { op, result } = await legacy(budget, raw, ["retire"]);
      guard(op.action === "retire" && "signature" in result);
      guard(verifyLabReceipt(check(), "writer", result, op).result === "done");
      return result;
    }),
    collect: bounded(async (budget, raw: Uint8Array) => {
      const { op, result } = await legacy(budget, raw, ["collect"]);
      guard(op.action === "collect" && "receipt" in result);
      const proof = verifyLabReceipt(check(), "writer", result.receipt, op);
      guard(proof.result === "done" && proof.evidence === cleanupHash("writer", result.report));
      return result;
    }),
    finish: bounded(async (budget, raw: Uint8Array, evidence: CleanupEvidence) => {
      const expected = verifiedCleanup(check(), raw, evidence);
      const response = await send(wireRequest.parse({ op: "finish", raw: body(raw), evidence }), budget);
      guard(isDeepStrictEqual(response, expected));
    })
  };
}
