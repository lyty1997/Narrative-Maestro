/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在控制端持久记录三日排程、原号与双端回收，只为首次派发返回执行权。
 */
import { z } from "zod";
import type { KeyObject } from "node:crypto";
import { uptime } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../native/package.ts";
import { guard, owner } from "./lab.ts";
import {
  labPolicy,
  checkedWindow,
  signLabRecord,
  verifyControllerCheck,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import { ledgerStatus, type LedgerStatus } from "./lab-ledger.ts";
import { currentCheck, reservationFor, resultHash, type WriterCheck } from "./lab-reservation.ts";
import {
  acceptanceCount,
  campaignLimit,
  sample,
  soakProgress,
  soakStep,
  verifiedCleanup,
  type CleanupEvidence
} from "./lab-soak.ts";
import { createLabStore, openLabStore } from "./lab-storage.ts";
import { controllerReceipts } from "./controller-receipts.ts";
import { writerPrecommit } from "./managed-service-wire-precommit.ts";
import type { WritePhase } from "./managed-service-wire-format.ts";

const id = owner.shape.run;
const hash = z.hash("sha256");
const ms = z.int().nonnegative();
const intent = z.strictObject({
  run: id,
  batch: id,
  candidate: hash,
  source: z.hash("sha1"),
  build: owner.shape.build,
  round: owner.shape.round,
  batchOpenedMs: ms,
  request: hash,
  started: ms.nullable()
});
const state = z.strictObject({
  campaign: id,
  generation: z.int().positive(),
  clock: id,
  lastMs: ms,
  checkpoint: hash,
  pending: intent.nullable(),
  continueAfterAcceptance: z.literal(true).optional(),
  completed: z.array(sample).max(campaignLimit(true)),
  stop: z.enum(["manual", "health", "clock", "gap", "unknown"]).nullable()
});
type State = z.infer<typeof state>;
// 由管理进程的本机经过时间和两端实际探活给出，不从候选或聊天请求读取。
export interface Monitor {
  clock: string;
  elapsedMs: number;
  healthy: boolean;
  humanActions: number;
}
const maxGap = 300000;
const windowMs = 8 * 3600000;

export function initializeSoakQueue(
  base: string,
  policy: LabPolicy,
  current: LedgerStatus,
  monitor: Monitor,
  continueAfterAcceptance?: true
) {
  const p = labPolicy.parse(policy);
  current = ledgerStatus.parse(current);
  guard(
    p.enabled &&
      z.literal(true).safeParse(monitor.healthy).success &&
      monitor.humanActions === 0 &&
      current.generation === p.generation &&
      !current.stopped
  );
  guard(current.batches === 0 && current.rounds === 0 && !current.activeBatch && !current.pendingRun);
  const initial = state.parse({
    campaign: p.campaign,
    generation: p.generation,
    clock: monitor.clock,
    lastMs: monitor.elapsedMs,
    checkpoint: current.checkpoint,
    continueAfterAcceptance,
    pending: null,
    completed: [],
    stop: null
  });
  createLabStore(base, "controller", (db) => {
    db.exec(
      "CREATE TABLE queue(id INTEGER PRIMARY KEY CHECK(id = 1), body TEXT NOT NULL, sha TEXT NOT NULL) STRICT"
    );
    const body = JSON.stringify(initial);
    db.prepare("INSERT INTO queue VALUES(1,?,?)").run(body, digest(body));
  });
}

function assess(s: State, now: Monitor) {
  if (s.stop) return;
  const last = s.completed.at(-1);
  const sinceClean = last ? now.elapsedMs - last.cleanMs : 0;
  if (now.clock !== s.clock || !Number.isSafeInteger(now.elapsedMs) || now.elapsedMs < s.lastMs)
    s.stop = "clock";
  else if (now.humanActions !== 0) s.stop = "manual";
  else if (!z.literal(true).safeParse(now.healthy).success) s.stop = "health";
  else if (now.elapsedMs - s.lastMs > maxGap) s.stop = "gap";
  // 定时探活不能延长回收间隔。整点只接受已派发轮次的回收，不能再准备或派发。
  else if (sinceClean > windowMs || (sinceClean === windowMs && s.pending?.started == null)) s.stop = "gap";
  else if (s.pending && now.elapsedMs - s.pending.batchOpenedMs >= windowMs) s.stop = "clock";
  else s.lastMs = now.elapsedMs;
}

function snapshot(s: State) {
  const progress = soakProgress(s.completed, s.continueAfterAcceptance);
  // 单独按验收前缀核对并给出稳定的证据摘要，续跑和停机均不能重算为更长的验收。
  const prefix = s.completed.slice(0, acceptanceCount);
  const acceptance =
    prefix.length === acceptanceCount
      ? { ...soakProgress(prefix), sha256: digest(JSON.stringify(prefix)) }
      : null;
  return {
    ...progress,
    acceptance,
    status: s.stop ? "stopped" : s.pending ? "pending" : progress.next ? "waiting" : "completed",
    next: s.stop || s.pending ? null : progress.next,
    stop: s.stop,
    checkpoint: s.checkpoint,
    pending: s.pending,
    records: s.completed
  };
}

// 先落盘后向外返回。控制进程退出、另一进程接手或响应丢失，均不得重投该派发。
export class SoakQueue {
  readonly receipts: ReturnType<typeof controllerReceipts>;
  private readonly store: ReturnType<typeof openLabStore>;
  private readonly local: () => LabPolicy;
  private readonly observe: () => Monitor;

  constructor(base: string, policy: () => LabPolicy, observe: () => Monitor) {
    this.store = openLabStore(base, "controller");
    this.receipts = controllerReceipts(base);
    this.local = policy;
    this.observe = observe;
  }

  private update<T>(action: (s: State, p: LabPolicy) => T) {
    return this.store((db) => {
      const row = db
        .prepare("SELECT body, sha FROM queue WHERE id=1 AND length(CAST(body AS BLOB))<=65536")
        .get();
      const body = row?.["body"];
      guard(typeof body === "string" && digest(body) === row?.["sha"]);
      const s = state.parse(JSON.parse(body));
      const p = labPolicy.parse(this.local());
      guard(s.generation === p.generation && s.campaign === p.campaign);
      if (!p.enabled) s.stop ??= "manual";
      guard(s.completed.length <= campaignLimit(s.continueAfterAcceptance));
      if (!s.stop && s.completed.length < campaignLimit(s.continueAfterAcceptance)) {
        try {
          assess(s, this.observe());
        } catch {
          s.stop = "health";
        }
      }
      const value = action(s, p);
      const next = JSON.stringify(state.parse(s));
      if (next !== body)
        guard(db.prepare("UPDATE queue SET body=?,sha=? WHERE id=1").run(next, digest(next)).changes === 1);
      return value;
    });
  }

  inspect() {
    return this.update((s) => snapshot(s));
  }
  // 计划和等待时间来自同一次持久探活。启动时间只能由首轮实际派发确定。
  nextTurn() {
    return this.update((s) => {
      const state = snapshot(s);
      const first = s.completed[0];
      const due = first && state.next ? first.startMs + state.next.dueMs - s.lastMs : 0;
      return { state, waitMs: Math.min(60000, Math.max(0, due)) };
    });
  }
  stop(reason: "manual" | "unknown" = "manual") {
    return this.update((s) => {
      s.stop ??= reason;
      return snapshot(s);
    });
  }

  // 初次准备、派发和签发都可能在 COMMIT 等锁。事务结束后再次核实，失联只保留原号。
  private permit<T>(action: (s: State, p: LabPolicy) => T, committed?: () => void) {
    const { s, p, value } = this.update((s, p) => ({ s, p, value: action(s, p) }));
    if (!value) return value;
    // 只记录这次调用已提交意图。第二次核对仍可能拒绝交付，不能据此签发或派发。
    committed?.();
    guard(s.pending);
    const since = performance.now();
    const boot = uptime();
    try {
      if (!isDeepStrictEqual(labPolicy.parse(this.local()), p)) s.stop = "manual";
      assess(s, this.observe());
      const previous = s.completed.at(-1);
      if (previous && s.lastMs - previous.cleanMs >= windowMs) s.stop ??= "gap";
    } catch {
      s.stop ??= "health";
    }
    // 复核期间另一连接可能已停机或流水已向前推进。以本次事务重读为准，
    // 只交付仍在途的原阶段，并将经过时间的高水位一起落盘，重开也不能倒退。
    const allowed = this.update((latest, policy) => {
      latest.stop ??= s.stop;
      if (!isDeepStrictEqual(policy, p)) latest.stop ??= "manual";
      if (latest.stop || latest.checkpoint !== s.checkpoint || !isDeepStrictEqual(latest.pending, s.pending))
        return false;
      if (latest.lastMs < s.lastMs) latest.stop = "clock";
      const previous = latest.completed.at(-1);
      if (previous && latest.lastMs - previous.cleanMs >= windowMs) latest.stop ??= "gap";
      return !latest.stop;
    });
    if (!allowed) return false;
    // 最后一步写回也可能阻塞。按本机单调耗时扣除复核与落盘等待，
    // 不循环写入新的采样。只有拒绝时需要再持久记录停机。
    const duration = performance.now() - since;
    const elapsed = uptime() - boot;
    const previous = s.completed.at(-1);
    const left = Math.min(
      maxGap,
      windowMs - (s.lastMs - s.pending.batchOpenedMs),
      previous ? windowMs - (s.lastMs - previous.cleanMs) : windowMs
    );
    if (duration >= 0 && elapsed >= 0 && Math.max(duration, elapsed * 1000) < left) return value;
    this.update((latest) => {
      latest.stop ??= duration < 0 || elapsed < 0 ? "clock" : "gap";
    });
    return false;
  }

  // 单轮原号和候选在开批前固定。来宾账本必须连续，即使恢复快照也不能重新领取。
  prepare(raw: Uint8Array, writer: LedgerStatus, committed?: () => void): boolean {
    const claim = (s: State, p: LabPolicy) => {
      if (s.stop || s.pending) return false;
      writer = ledgerStatus.parse(writer);
      const op = verifyLabOperation(p, raw);
      const c = op.claim;
      guard(op.action === "reserve" && c.scenario === "workbench");
      const next = soakProgress(s.completed, s.continueAfterAcceptance).next;
      guard(next?.build === c.build && next.round === c.round);
      guard(!s.completed.some((r) => r.run === c.run));
      const first = s.completed[0],
        prev = s.completed.at(-1);
      if (first && s.lastMs < first.startMs + next.dueMs) return false;
      const opening = !prev || soakStep(next.index - 1, s.continueAfterAcceptance).batch !== next.batch;
      const candidate = reservationFor(op).candidate;
      if (next.index >= acceptanceCount) {
        const accepted = s.completed[acceptanceCount - 1];
        guard(accepted?.candidate === candidate && accepted.source === op.commit);
      }
      if (opening) guard(!s.completed.some((r) => r.batch === c.batch));
      else guard(prev.batch === c.batch && prev.candidate === candidate);
      if (next.batch === 10) guard(new Set([...s.completed.map((r) => r.source), op.commit]).size >= 3);
      guard(
        writer.generation === s.generation &&
          writer.checkpoint === s.checkpoint &&
          writer.failures === 0 &&
          !writer.stopped &&
          !writer.exhausted
      );
      guard(
        writer.rounds === next.index &&
          writer.pendingRun === null &&
          writer.batches === next.batch - Number(opening)
      );
      guard(writer.activeBatch === (opening ? null : c.batch));
      s.pending = {
        request: op.requestHash,
        batch: c.batch,
        run: c.run,
        source: op.commit,
        candidate,
        build: c.build,
        round: c.round,
        batchOpenedMs: opening ? s.lastMs : prev.batchOpenedMs,
        started: null
      };
      return true;
    };
    return this.permit(claim, committed);
  }

  // 取得准备权的进程仅在本次请求还活跃时转交挑战，签出前后都重新核实持久意图。
  confirmWrite(
    raw: Uint8Array,
    phase: WritePhase,
    nonce: string,
    writer: WriterCheck,
    key: KeyObject,
    expected: LedgerStatus
  ) {
    const proof = this.permit((s, p) => {
      const task = s.pending;
      if (s.stop || task?.started !== null) return null;
      const op = verifyLabOperation(p, raw);
      const status = ledgerStatus.parse(writer.status);
      const next = soakStep(s.completed.length, s.continueAfterAcceptance);
      guard(
        task.request === op.requestHash &&
          status.checkpoint === expected.checkpoint &&
          status.rounds === s.completed.length &&
          status.batches === expected.batches &&
          status.activeBatch === expected.activeBatch &&
          status.failures === 0
      );
      if (phase === "reserve") guard(status.activeBatch === task.batch && status.batches === next.batch);
      else
        guard(
          s.checkpoint === status.checkpoint && status.batches === next.batch - Number(!status.activeBatch)
        );
      const previous = s.completed.at(-1);
      const remaining = Math.min(
        windowMs - (s.lastMs - task.batchOpenedMs),
        previous ? windowMs - (s.lastMs - previous.cleanMs) : windowMs
      );
      return writerPrecommit(p, raw, phase, nonce, writer, key, remaining);
    });
    guard(proof);
    return proof;
  }

  dispatch(raw: Uint8Array, receipt: SignedLabRecord, writer: LedgerStatus): boolean {
    return this.permit((s, p) => {
      const task = s.pending;
      if (s.stop || task?.started !== null) return false;
      writer = ledgerStatus.parse(writer);
      const op = verifyLabOperation(p, raw);
      const proof = verifyLabReceipt(p, "writer", receipt, op);
      guard(op.action === "reserve" && op.requestHash === task.request && proof.result === "accepted");
      guard(
        writer.generation === s.generation &&
          !writer.stopped &&
          writer.failures === 0 &&
          writer.checkpoint === proof.evidence
      );
      guard(
        writer.rounds === s.completed.length + 1 &&
          writer.batches === soakStep(s.completed.length, s.continueAfterAcceptance).batch
      );
      guard(writer.remainingMs > 0 && writer.pendingRun === task.run && writer.activeBatch === task.batch);
      task.started = s.lastMs;
      s.checkpoint = writer.checkpoint;
      return true;
    });
  }

  // 只能从已提交的派发记录签发本次 check。丢失应答或提前签好的启动指令均不能代替它。
  confirm(raw: Uint8Array, nonce: string, writer: WriterCheck, key: KeyObject) {
    const proof = this.permit((s, p) => {
      const task = s.pending;
      if (s.stop || task?.started == null) return null;
      const previous = s.completed.at(-1);
      if (previous && s.lastMs - previous.cleanMs >= windowMs) {
        s.stop = "gap";
        return null;
      }
      const op = verifyLabOperation(p, raw);
      const { status, request } = currentCheck(p, op, nonce, writer);
      guard(op.requestHash === task.request && status.failures === 0 && status.checkpoint === s.checkpoint);
      guard(
        status.rounds === s.completed.length + 1 &&
          status.batches === soakStep(s.completed.length, s.continueAfterAcceptance).batch
      );
      const remainingMs = Math.min(
        windowMs - (s.lastMs - task.batchOpenedMs),
        previous ? windowMs - (s.lastMs - previous.cleanMs) : windowMs
      );
      const bound = checkedWindow(request, remainingMs);
      const check = signLabRecord(
        "command",
        { campaign: s.campaign, generation: s.generation, run: task.run, request: bound, action: "check" },
        key
      );
      verifyControllerCheck(p, check, task.run, bound);
      return { proof: check, remainingMs };
    });
    guard(proof);
    return proof;
  }

  // 本轮退役、归档和清理均须取得分角色回执，且与原号、已扣账的具体包和原终态一致。
  complete(
    raw: Uint8Array,
    evidence: CleanupEvidence & { query: Uint8Array; outcome: SignedLabRecord },
    writer: LedgerStatus
  ) {
    return this.update((s, p) => {
      const task = s.pending;
      if (s.stop || task?.started == null) return false;
      writer = ledgerStatus.parse(writer);
      const op = verifyLabOperation(p, raw);
      guard(op.requestHash === task.request);
      const done = verifiedCleanup(p, raw, evidence);
      const index = s.completed.length;
      const query = verifyLabOperation(p, evidence.query);
      guard(query.action === "query" && query.requestHash === task.request);
      const result = verifyLabReceipt(p, "writer", evidence.outcome, query);
      guard(
        result.result === "done" &&
          result.evidence === resultHash(s.generation, reservationFor(query), index + 1, "passed")
      );
      const keep = index % 4 !== 0;
      guard(writer.generation === s.generation && !writer.stopped && writer.pendingRun === null);
      guard(
        writer.failures === 0 &&
          writer.rounds === index + 1 &&
          writer.batches === soakStep(index, s.continueAfterAcceptance).batch
      );
      guard(writer.activeBatch === (keep ? task.batch : null) && writer.checkpoint !== s.checkpoint);
      s.completed.push(
        sample.parse({
          ...done,
          startMs: task.started,
          cleanMs: s.lastMs,
          batchOpenedMs: task.batchOpenedMs,
          clock: s.clock,
          healthContinuous: true,
          humanActions: 0
        })
      );
      soakProgress(s.completed, s.continueAfterAcceptance);
      s.checkpoint = writer.checkpoint;
      s.pending = null;
      return true;
    });
  }
}
