/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在写作机本地串行预扣已核准的实验批次与轮次，持久保留原号结果和停止状态。
 */
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { createLabStore, openLabStore } from "./lab-storage.ts";
import { digest } from "../native/package.ts";
import { trial } from "./live-link.ts";

const batchMs = 8 * 3_600_000;
const maxBatches = 12;
const batchRounds = 8;
const maxRounds = 48;
const generation = z.int().positive();
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const time = z.strictObject({ bootId: z.uuid().lowercase(), uptimeMs: z.int().nonnegative() });
const batch = z.strictObject({ batch: trial, candidate: sha });
const claim = batch.extend({ run: trial, scenario: sha, request: sha });
const outcome = z.enum(["passed", "failed", "unknown", "unowned"]);
const reason = z.enum(["manual", "clock", "restart", "timeout", "failures", "unknown", "unowned"]);

export type LedgerClock = Readonly<z.infer<typeof time>>;
export type LedgerBatch = Readonly<z.infer<typeof batch>>;
export type LedgerRun = Readonly<z.infer<typeof claim>>;
export type LedgerOutcome = z.infer<typeof outcome>;

// 一代最多 12 批、48 轮。保留全部收据，直接从收据计算用量，不维护可单独归零的计数器。
const entry = claim.extend({ sequence: z.int().min(1).max(maxRounds), outcome: outcome.nullable() });
const record = batch.extend({
  first: claim,
  started: time,
  closed: z.boolean(),
  rounds: z.array(entry).max(batchRounds)
});
const schema = z.strictObject({
  version: z.literal(1),
  generation,
  last: time.nullable(),
  stopped: reason.nullable(),
  batches: z.array(record).max(maxBatches)
});
type State = z.infer<typeof schema>;
type Batch = z.infer<typeof record>;
type Entry = z.infer<typeof entry>;
type Receipt = Readonly<Entry & { generation: number }>;

export const ledgerStatus = z
  .strictObject({
    generation,
    batches: z.int().min(0).max(maxBatches),
    rounds: z.int().min(0).max(maxRounds),
    failures: z.int().min(0).max(2),
    activeBatch: trial.nullable(),
    remainingMs: z.int().min(0).max(batchMs),
    pendingRun: trial.nullable(),
    stopped: reason.nullable(),
    exhausted: z.boolean(),
    checkpoint: sha
  })
  .refine(
    (v) =>
      v.failures <= v.rounds &&
      v.rounds <= v.batches * batchRounds &&
      (v.activeBatch === null
        ? v.remainingMs === 0
        : v.batches > 0 && v.remainingMs > 0 && v.stopped === null) &&
      (v.pendingRun === null || (v.rounds > 0 && (v.activeBatch !== null || v.stopped !== null))) &&
      v.exhausted === (v.rounds === maxRounds || (v.batches === maxBatches && v.activeBatch === null))
  );
export type LedgerStatus = Readonly<z.infer<typeof ledgerStatus>>;
export type LedgerFence = (current: LedgerStatus) => void;
export type StopOwnership = "unopened" | "opened" | "reused" | "charged";

function localTime(): LedgerClock {
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "ascii").trim();
  // /proc/uptime 包含休眠，按整数厘秒读取，避免在 8 小时边界做浮点舍入。
  const value = /^([0-9]+)\.([0-9]{2}) /u.exec(readFileSync("/proc/uptime", "ascii"));
  if (!value) throw new Error("无法核实本机经过时间");
  return { bootId, uptimeMs: Number(value[1]) * 1000 + Number(value[2]) * 10 };
}

export function initializeLabLedger(base: string, authorizedGeneration: number): void {
  const state: State = {
    version: 1,
    generation: generation.parse(authorizedGeneration),
    last: null,
    stopped: null,
    batches: []
  };
  createLabStore(base, "ledger", (db) => {
    db.exec(
      "CREATE TABLE ledger(id INTEGER PRIMARY KEY CHECK(id = 1), body TEXT NOT NULL, sha TEXT NOT NULL) STRICT"
    );
    const body = JSON.stringify(state);
    db.prepare("INSERT INTO ledger VALUES(1,?,?)").run(body, digest(body));
  });
}

function load(db: DatabaseSync, expected: number): State {
  const row = db
    .prepare("SELECT body, sha FROM ledger WHERE id=1 AND length(CAST(body AS BLOB)) <= 65536")
    .get();
  const raw = row?.["body"];
  if (typeof raw !== "string" || digest(raw) !== row?.["sha"]) throw new Error("实验账本损坏");
  const state = schema.parse(JSON.parse(raw));
  if (state.generation !== expected) throw new Error("实验授权代次不符");
  return state;
}

function pending(b: Batch | undefined): Entry | undefined {
  const last = b?.rounds.at(-1);
  return last?.outcome === null ? last : undefined;
}

function halt(s: State, why: NonNullable<State["stopped"]>): void {
  s.stopped ??= why;
  const last = s.batches.at(-1);
  if (last) last.closed = true;
}

function interrupt(s: State, why: "restart" | "timeout"): void {
  const last = s.batches.at(-1);
  if (pending(last)) halt(s, why);
  else if (last) last.closed = true;
}

// 所有进程在拿到写锁后采样。即使本次操作被拒绝，也须先提交到期、重启或停用状态。
function observe(s: State, clock: () => LedgerClock): void {
  if (s.stopped) return;
  let now: LedgerClock;
  try {
    now = time.parse(clock());
  } catch {
    halt(s, "clock");
    return;
  }
  const last = s.batches.at(-1);
  if (s.last && now.bootId !== s.last.bootId) {
    if (s.batches.some((b) => b.started.bootId === now.bootId)) halt(s, "clock");
    else interrupt(s, "restart");
  } else if (s.last && now.uptimeMs < s.last.uptimeMs) halt(s, "clock");
  else if (last && !last.closed && now.uptimeMs - last.started.uptimeMs >= batchMs) interrupt(s, "timeout");
  s.last = now;
}

function summary(s: State): LedgerStatus {
  const last = s.batches.at(-1);
  const active = last && !last.closed ? last : undefined;
  const rows = s.batches.flatMap((b) => b.rounds);
  let failures = 0;
  for (const row of rows) {
    if (row.outcome === "passed") failures = 0;
    if (row.outcome === "failed") failures++;
  }
  return {
    generation: s.generation,
    batches: s.batches.length,
    rounds: rows.length,
    failures,
    activeBatch: active?.batch ?? null,
    remainingMs: active && s.last ? batchMs - (s.last.uptimeMs - active.started.uptimeMs) : 0,
    pendingRun: pending(last)?.run ?? null,
    stopped: s.stopped,
    exhausted: rows.length >= maxRounds || (s.batches.length >= maxBatches && !!last?.closed),
    // 仅观察时间的变化不能改变业务检查点。整机回滚须由控制端比对独立保存的检查点。
    checkpoint: digest(JSON.stringify({ generation: s.generation, batches: s.batches, stopped: s.stopped }))
  };
}

class Refused extends Error {}

// 只有账本事务已明确判定不属于本轮时，驱动才可忽略这条远端请求。
// 账本不可读、写入失败等异常仍须中止执行。
export class StopMismatch extends Refused {}

function running(s: State): LedgerClock {
  if (s.stopped || !s.last) throw new Refused("实验已停止");
  return s.last;
}

function find(s: State, run: string): Entry | undefined {
  return s.batches.flatMap((b) => b.rounds).find((r) => r.run === run);
}

function sameRun(row: LedgerRun, input: LedgerRun): boolean {
  return (
    row.run === input.run &&
    row.batch === input.batch &&
    row.candidate === input.candidate &&
    row.scenario === input.scenario &&
    row.request === input.request
  );
}

function match(row: LedgerRun, input: LedgerRun): void {
  if (!sameRun(row, input)) throw new Refused("同号输入不符");
}

// 开批后第一轮尚未预扣也有 first。后续轮复用该批时按在途原件核对，
// 不能拿已结束的 first、旧批次或仅运行号相同的请求中止目前的驱动。
function stopMatches(s: State, input: LedgerRun): boolean {
  const last = s.batches.at(-1);
  const active = pending(last);
  if (active) return sameRun(active, input);
  if (find(s, input.run)) return false;
  if (last && !last.closed && !last.rounds.length) return sameRun(last.first, input);
  const batch = s.batches.find((b) => b.batch === input.batch);
  if (batch && !batch.rounds.length) return batch === last && sameRun(batch.first, input);
  if (s.batches.some((b) => b.first.run === input.run)) return false;
  if (last && !last.closed) return batch === last && last.candidate === input.candidate;
  return !batch;
}

// 反推本轮首次准备时控制端见过的检查点。只操作内存副本，不回写额度。
// 这样另一份同代、同号、计数相同但历史不同的账本也不能签收。
function stopOrigin(s: State, input: LedgerRun) {
  const before = structuredClone(s);
  const last = before.batches.at(-1);
  const charged = pending(last);
  let ownership: StopOwnership = "unopened";
  if (last?.batch === input.batch) {
    if (charged) last.rounds.pop();
    if (!last.rounds.length) {
      before.batches.pop();
      ownership = "opened";
    } else ownership = "reused";
    if (charged) ownership = "charged";
  }
  return { ownership, origin: summary(before).checkpoint };
}

// 仅供固定服务本地调用。目录、代次、时钟来自本机，签名和原请求摘要由调用者核实。
export class LabLedger {
  private readonly transaction: ReturnType<typeof openLabStore>;
  private readonly generation: number;
  private readonly clock: () => LedgerClock;
  // 复用已开批次时，未预扣的下一轮不在 rounds 内。仅在本次持有期间
  // 记下已成功停止的请求及终态，重启后不从空在途号推断归属。
  private lastStop?: { request: LedgerRun; checkpoint: string; ownership: StopOwnership; origin: string };

  constructor(base: string, authorizedGeneration: number, clock: () => LedgerClock = localTime) {
    this.generation = generation.parse(authorizedGeneration);
    this.clock = clock;
    this.transaction = openLabStore(base, "ledger");
  }

  private change<T>(apply: (s: State) => T): T {
    const result = this.transaction((db) => {
      const s = load(db, this.generation);
      const before = JSON.stringify(s);
      observe(s, this.clock);
      let response: { value: T } | { error: Refused };
      try {
        response = { value: apply(s) };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        response = { error };
      }
      const body = JSON.stringify(s);
      if (body !== before) {
        const written = db.prepare("UPDATE ledger SET body=?, sha=? WHERE id=1").run(body, digest(body));
        if (written.changes !== 1) throw new Error("实验账本写入失败");
      }
      return response;
    });
    if ("error" in result) throw result.error;
    return result.value;
  }

  // 固定服务在派发前、执行中及唤醒时复核。调用方负责停止在途任务，不能靠计时器单独放行。
  status(): LedgerStatus {
    return this.change(summary);
  }

  // 固定服务拿到单实例所有权时调用一次。同一次启动下的普通并发请求不能重建批次。
  restart(): LedgerStatus {
    return this.change((s) => {
      interrupt(s, "restart");
      return summary(s);
    });
  }

  openBatch(
    input: LedgerRun,
    validate?: LedgerFence
  ): Readonly<LedgerBatch & { fresh: boolean; closed: boolean }> {
    const first = claim.parse(input);
    const key = { batch: first.batch, candidate: first.candidate };
    return this.change((s) => {
      const prior = s.batches.find((b) => b.batch === key.batch);
      if (prior) {
        if (prior.candidate !== key.candidate) throw new Refused("批次候选不符");
        match(prior.first, first);
        return { ...key, fresh: false, closed: prior.closed };
      }
      const started = running(s);
      if (s.batches.length >= maxBatches || summary(s).exhausted) throw new Refused("授权预算已耗尽");
      if (s.batches.at(-1)?.closed === false) throw new Refused("原批次未结束");
      if (find(s, first.run) || s.batches.some((b) => b.first.run === first.run))
        throw new Refused("原运行号已使用");
      validate?.(summary(s));
      s.batches.push({ ...key, first, started, closed: false, rounds: [] });
      return { ...key, fresh: true, closed: false };
    });
  }

  closeBatch(input: LedgerBatch): LedgerStatus {
    const key = batch.parse(input);
    return this.change((s) => {
      const current = s.batches.find((b) => b.batch === key.batch);
      if (current?.candidate !== key.candidate) throw new Refused("批次不符");
      if (pending(current)) throw new Refused("原轮次未结束");
      current.closed = true;
      return summary(s);
    });
  }

  // 仅 fresh 为真的预扣可交给上层首次派发。丢回执、跨进程重试均只读回原收据。
  reserve(input: LedgerRun, validate?: LedgerFence): Receipt & { readonly fresh: boolean } {
    const key = claim.parse(input);
    return this.change((s) => {
      const prior = find(s, key.run);
      if (prior) {
        match(prior, key);
        return { generation: s.generation, ...prior, fresh: false };
      }
      running(s);
      const b = s.batches.at(-1);
      if (!b || b.closed || b.batch !== key.batch || b.candidate !== key.candidate)
        throw new Refused("无有效批次");
      if (pending(b)) throw new Refused("已有在途轮次");
      if (b.rounds.length === 0) match(b.first, key);
      if (s.batches.some((old) => old !== b && old.first.run === key.run))
        throw new Refused("原运行号已使用");
      const count = summary(s).rounds;
      if (count >= maxRounds || b.rounds.length >= batchRounds) throw new Refused("授权预算已耗尽");
      const row = { ...key, sequence: count + 1, outcome: null };
      validate?.(summary(s));
      b.rounds.push(row);
      return { generation: s.generation, ...row, fresh: true };
    });
  }

  lookup(run: string): Receipt | undefined {
    const key = trial.parse(run);
    return this.change((s) => {
      const row = find(s, key);
      return row && { generation: s.generation, ...row };
    });
  }

  finish(input: LedgerRun, result: LedgerOutcome): Receipt {
    const key = claim.parse(input);
    const value = outcome.parse(result);
    return this.change((s) => {
      const row = find(s, key.run);
      if (!row) throw new Refused("未知运行号");
      match(row, key);
      if (row.outcome !== null) {
        if (row.outcome !== value) throw new Refused("原终态不可变更");
        return { generation: s.generation, ...row };
      }
      running(s);
      const b = s.batches.at(-1);
      if (!b || b.closed || pending(b) !== row) throw new Refused("原轮次不在执行中");
      // passed / failed 仅在双方清退已核实后提交。任何未明结果均禁止自动开始下一轮。
      row.outcome = value;
      if (value === "unknown" || value === "unowned") halt(s, value);
      else if (summary(s).failures >= 2) halt(s, "failures");
      else if (b.rounds.length >= batchRounds || row.sequence >= maxRounds) b.closed = true;
      return { generation: s.generation, ...row };
    });
  }

  stop(input?: LedgerRun): LedgerStatus {
    const request = input === undefined ? undefined : claim.parse(input);
    const { status, source } = this.change((s) => {
      // 本机停止不依赖运行号。远端归属判断和停用必须共用这一次持锁读写。
      if (request) {
        if (this.lastStop) {
          const current = summary(s);
          if (
            !current.stopped ||
            current.checkpoint !== this.lastStop.checkpoint ||
            !sameRun(this.lastStop.request, request)
          )
            throw new StopMismatch("停机原号或检查点不符");
          return { status: current, source: this.lastStop };
        }
        if (!stopMatches(s, request)) throw new StopMismatch("停机指令与当前任务不符");
      }
      const source = request && !s.stopped ? stopOrigin(s, request) : undefined;
      halt(s, "manual");
      return { status: summary(s), source };
    });
    if (request && source) this.lastStop = { ...source, request, checkpoint: status.checkpoint };
    return status;
  }

  // 仅同一服务实例刚完成的、已核对归属的停止可以向原连接签回。
  confirmedStop(input: LedgerRun) {
    const last = this.lastStop;
    const status = this.status();
    if (
      !last ||
      !sameRun(last.request, input) ||
      status.stopped !== "manual" ||
      status.activeBatch !== null ||
      status.checkpoint !== last.checkpoint
    )
      throw new StopMismatch("停机记录无法核对");
    return { status, ownership: last.ownership, origin: last.origin };
  }
}
