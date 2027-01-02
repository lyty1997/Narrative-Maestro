/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：163 按原号串联受管两端，仅首次持久准备和领取的进程可发起交付。恢复只读终态。
 */
import type { KeyObject } from "node:crypto";
import { guard } from "./lab.ts";
import { checkDesktop, type DesktopProbe } from "./desktop-preflight.ts";
import {
  candidateId,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import type { SoakQueue } from "./lab-controller.ts";
import { verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import { controllerWriter, type WriterLink, type DesktopChallenge } from "./controller-writer.ts";
import type { WritePermit } from "./managed-service-wire-precommit.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import type { stageDesktop } from "./managed-desktop.ts";
import type { collectManagedTasks, startManagedTasks } from "./managed-dispatch.ts";

interface DesktopLink {
  preflight: DesktopProbe;
  stage(
    input: Parameters<typeof stageDesktop>[1],
    signal: AbortSignal,
    confirm: DesktopChallenge
  ): Promise<SignedLabRecord>;
  start(
    input: Parameters<typeof startManagedTasks>[1],
    signal: AbortSignal,
    confirm: DesktopChallenge
  ): Promise<boolean>;
  collect(
    input: Parameters<typeof collectManagedTasks>[1],
    signal: AbortSignal
  ): Promise<CleanupEvidence["desktop"]>;
}

const actions = ["check", "open", "reserve", "stage", "start", "retire", "collect", "query"] as const;
interface Round {
  policy: () => LabPolicy;
  command(action: (typeof actions)[number]): Uint8Array;
  signal: AbortSignal;
  queue: SoakQueue;
  writer: WriterLink;
}

function bound(site: Round) {
  const local = site.policy();
  const reserve = verifyLabOperation(local, site.command("reserve"));
  guard(reserve.action === "reserve" && reserve.claim.scenario === "workbench");
  const inputs = new Map(
    actions.map((action) => {
      const raw = Buffer.from(site.command(action));
      const op = verifyLabOperation(local, raw);
      guard(op.action === action && op.requestHash === reserve.requestHash);
      return [action, raw] as const;
    })
  );
  return {
    request: reserve.requestHash,
    command: (action: (typeof actions)[number]) => {
      const raw = inputs.get(action);
      guard(raw);
      return Buffer.from(raw);
    }
  };
}

// 先核对本机保存的双端证据。即使 finish 已落盘而回包丢失，恢复时也没有任何写入口。
export async function confirmRound(site: Round) {
  const { command, request } = bound(site);
  const { pending, stop, checkpoint } = site.queue.inspect();
  guard(!stop && pending?.request === request && pending.started !== null);
  const writer = controllerWriter(site.writer, () => site.policy(), site.signal);
  const collect = command("collect"),
    query = command("query");
  const receipts = site.queue.receipts(writer.check(), command("reserve"), collect);
  receipts.read(checkpoint);
  const outcome = await writer.reserve(query);
  guard(outcome.proof.result === "done");
  const state = await writer.status(command("check"));
  const saved = receipts.read(checkpoint);
  writer.check();
  return site.queue.complete(collect, { ...saved, query, outcome: outcome.signed }, state);
}

interface Dispatch extends Round {
  command(action: (typeof actions)[number] | "stop"): Uint8Array;
  key: KeyObject;
  desktop: DesktopLink;
}

export async function runControllerRound(site: Dispatch) {
  const { command, request } = bound(site);
  // 先固定本轮的停机依据，不能等业务出错后才生成。只读恢复不需要取得停止权。
  const stop = Buffer.from(site.command("stop"));
  const halt = verifyLabOperation(site.policy(), stop);
  guard(halt.action === "stop" && halt.requestHash === request);
  const { queue, key } = site;
  const cancel = new AbortController();
  const signal = AbortSignal.any([site.signal, cancel.signal]);
  const policy = () => site.policy();
  const writer = controllerWriter(site.writer, policy, signal);
  const reserve = command("reserve");
  const stage = command("stage");
  const start = command("start");
  function pending(dispatched: boolean) {
    const { pending, stop } = queue.inspect();
    guard(!stop && pending?.request === request && (pending.started !== null) === dispatched);
    return writer.check();
  }
  try {
    const before = await writer.status(command("check"));
    const retire = command("retire"),
      collect = command("collect");
    // 只有首次取得准备权的进程负责本轮。复用批次从一开始就有远端状态，
    // 新批次则从交给传输层起就可能已开批，不能等到收到开批回执才接管。
    let batchPossible = before.activeBatch !== null;
    const progress = {
      before,
      openPermitted: false,
      opened: false,
      reservePermitted: false,
      reserved: false
    };
    let expected = before;
    function permit(input: Uint8Array): WritePermit {
      return (phase, nonce, challenge) => {
        pending(false);
        const approval = queue.confirmWrite(input, phase, nonce, challenge, key, expected);
        pending(false);
        if (phase === "open") progress.openPermitted = true;
        if (phase === "reserve") progress.reservePermitted = true;
        return approval;
      };
    }
    const intent = { committed: false };
    let dispatched = false;
    // 从首次交付到清理凭证落盘，所有异步等待共用同一取消信号。
    // 即使某个通道没有回包，也要读取另一个进程独立提交的停止决定。
    let watch: ReturnType<typeof setInterval> | undefined;
    function poll() {
      try {
        pending(dispatched);
      } catch {
        cancel.abort();
      }
    }
    let desktopExit: Promise<unknown> = Promise.resolve();
    function trackDesktop<T>(task: Promise<T>) {
      // 取消只会中止外层等待。留住实际监听者的终态，退出本身不代表完成了回收。
      desktopExit = Promise.allSettled([task]);
      return task;
    }
    let settlement: CleanupEvidence;
    try {
      const permitted = queue.prepare(reserve, before, () => {
        intent.committed = true;
      });
      if (!permitted) {
        // 事务已提交但交付复核被停用时，本进程仍须通知复用中的批次。
        // 原号已被其他进程领取或前移时，不取得代停权。
        if (!intent.committed) return false;
        const state = queue.inspect();
        if (!state.stop || state.pending?.request !== request || state.pending.started !== null) return false;
        cancel.abort();
        signal.throwIfAborted();
      }
      watch = setInterval(poll, 1000);
      pending(false);
      await writer.supply(stage, permit(stage));
      pending(false);
      const { warnings, sizes } = await writer.preflight(command("check"));
      // 仅输出经过封闭字段和阈值复算的计数，避免把来宾原始响应写入日志。
      if (warnings.length)
        console.warn("WRITER_CAPACITY_80 " + warnings.map((k) => k + "=" + String(sizes[k])).join(" "));
      pending(false);
      await checkDesktop(policy, command("check"), signal, (...args) =>
        trackDesktop(site.desktop.preflight(...args))
      );
      if (before.activeBatch === null) {
        pending(false);
        batchPossible = true;
        const open = command("open");
        const opening = await writer.reserve(open, permit(open));
        progress.opened = true;
        pending(false);
        const current = await writer.status(command("check"));
        const op = verifyLabOperation(pending(false), reserve);
        guard(
          !current.stopped &&
            current.activeBatch === op.claim.batch &&
            !current.pendingRun &&
            current.batches === before.batches + 1 &&
            current.rounds === before.rounds &&
            current.checkpoint === opening.proof.evidence
        );
        expected = current;
      }
      pending(false);
      const { signed: reserved } = await writer.reserve(reserve, permit(reserve));
      progress.reserved = true;
      const receipts = queue.receipts(pending(false), reserve, command("collect"));
      const checkpoint = receipts.reserve(reserved);
      const charged = await writer.status(command("check"));
      pending(false);
      guard(charged.checkpoint === checkpoint);
      guard(queue.dispatch(reserve, reserved, charged));
      dispatched = true;
      pending(true);
      const prepared = { reserve, stage, reserved };
      const staged = await writer.interactive(stage, queue, key);
      pending(true);
      const desktop = await writer.desktop(stage, queue, key, (confirm) =>
        trackDesktop(site.desktop.stage(structuredClone(prepared), signal, confirm))
      );
      const local = pending(true);
      const op = verifyLabOperation(local, stage);
      const proof = verifyLabReceipt(local, "desktop", desktop, op);
      guard(proof.result === "done" && proof.evidence === candidateId(op.claim));
      pending(true);
      await Promise.all([
        writer.interactive(start, queue, key, { stage, desktop }),
        (async () => {
          pending(true);
          const started = await writer.desktop(start, queue, key, (confirm) =>
            trackDesktop(site.desktop.start(structuredClone({ ...prepared, start, staged }), signal, confirm))
          );
          guard(Object.is(started, true));
        })()
      ]);
      pending(true);
      // 回执可早于下次轮询到达。直至双端原件核实落盘，每一步都要在停机处理范围内重新读队列。
      const retired = await writer.retire(retire);
      pending(true);
      const origin = await writer.collect(collect);
      pending(true);
      const client = await whileActive(
        signal,
        trackDesktop(
          site.desktop.collect(
            structuredClone({ ...prepared, start, retire, retired, collect, writer: origin }),
            signal
          )
        )
      );
      const evidence = { writer: origin, desktop: client };
      verifiedCleanup(pending(true), collect, evidence);
      receipts.save(evidence, checkpoint);
      settlement = receipts.read(checkpoint);
      pending(true);
    } catch (error) {
      clearInterval(watch);
      if (!intent.committed) throw error;
      // 未开批的普通预检拒绝或收件失联保留原号。显式停用、父取消和无法
      // 核实许可则必须传达停机，即使本次没有扣轮。不能由丢包推断开批失败。
      if (!batchPossible) {
        try {
          pending(false);
        } catch {
          cancel.abort();
        }
        if (!signal.aborted) throw error;
      }
      cancel.abort();
      // 只用开工前固定的同轮停机命令。父信号可能已取消，独立限时核实，不重发、不代签回收。
      const deadline = AbortSignal.timeout(30000);
      const halted = await Promise.allSettled([
        Promise.resolve().then(() => controllerWriter(site.writer, policy, deadline).stop(stop, progress)),
        Promise.resolve().then(() => queue.stop("unknown")),
        whileActive(deadline, desktopExit)
      ]);
      if (halted.some((result) => result.status === "rejected")) throw Error("停机未核实，保留原号及现场");
      throw error;
    } finally {
      clearInterval(watch);
    }
    // 结算可能已提交。此后的丢包只查回，不能停止下一批或重复退役。
    await writer.finish(collect, settlement);
    pending(true);
    return await confirmRound({ policy, writer: site.writer, queue, command, signal });
  } finally {
    cancel.abort();
  }
}
