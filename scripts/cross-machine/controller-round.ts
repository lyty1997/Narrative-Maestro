/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：163 按原号串联受管两端，仅首次持久准备和领取的进程可发起交付。恢复只读终态。
 */
import type { KeyObject } from "node:crypto";
import { guard } from "./lab.ts";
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
import { whileActive } from "./managed-service-pipe-io.ts";
import type { stageDesktop } from "./managed-desktop.ts";
import type { collectManagedTasks, startManagedTasks } from "./managed-dispatch.ts";

interface DesktopLink {
  preflight(signal: AbortSignal): Promise<boolean>;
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
  const writer = controllerWriter(site.writer, site.policy, site.signal);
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
  key: KeyObject;
  desktop: DesktopLink;
}

export async function runControllerRound(site: Dispatch) {
  const { command, request } = bound(site);
  const { queue, key } = site;
  const cancel = new AbortController();
  const signal = AbortSignal.any([site.signal, cancel.signal]);
  const writer = controllerWriter(site.writer, site.policy, signal);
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
    if (!queue.prepare(reserve, before)) return false;
    pending(false);
    await writer.supply(stage);
    pending(false);
    await writer.preflight(command("check"));
    pending(false);
    guard(Object.is(await whileActive(signal, site.desktop.preflight(signal)), true));
    if (before.activeBatch === null) {
      pending(false);
      const opening = await writer.reserve(command("open"));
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
    }
    pending(false);
    const { signed: reserved } = await writer.reserve(reserve);
    const receipts = queue.receipts(pending(false), reserve, command("collect"));
    const checkpoint = receipts.reserve(reserved);
    const charged = await writer.status(command("check"));
    pending(false);
    guard(charged.checkpoint === checkpoint);
    guard(queue.dispatch(reserve, reserved, charged));
    pending(true);
    const prepared = { reserve, stage, reserved };
    const staged = await writer.interactive(stage, queue, key);
    pending(true);
    const desktop = await writer.desktop(stage, queue, key, (confirm) =>
      site.desktop.stage(structuredClone(prepared), signal, confirm)
    );
    const local = pending(true);
    const op = verifyLabOperation(local, stage);
    const proof = verifyLabReceipt(local, "desktop", desktop, op);
    guard(proof.result === "done" && proof.evidence === candidateId(op.claim));
    // 写作机等待桌面安装，桌面等待写作机。任何一端失败即中止对端，不能重发启动。
    await Promise.all([
      writer.interactive(start, queue, key, { stage, desktop }),
      (async () => {
        pending(true);
        const started = await writer.desktop(start, queue, key, (confirm) =>
          site.desktop.start(structuredClone({ ...prepared, start, staged }), signal, confirm)
        );
        guard(Object.is(started, true));
      })()
    ]);
    pending(true);
    const retire = command("retire"),
      collect = command("collect");
    const retired = await writer.retire(retire);
    pending(true);
    const origin = await writer.collect(collect);
    pending(true);
    const client = await whileActive(
      signal,
      site.desktop.collect(
        structuredClone({ ...prepared, start, retire, retired, collect, writer: origin }),
        signal
      )
    );
    const evidence = { writer: origin, desktop: client };
    verifiedCleanup(pending(true), collect, evidence);
    receipts.save(evidence, checkpoint);
    pending(true);
    await writer.finish(collect, receipts.read(checkpoint));
    pending(true);
    return await confirmRound({ ...site, command, signal });
  } finally {
    cancel.abort();
  }
}
