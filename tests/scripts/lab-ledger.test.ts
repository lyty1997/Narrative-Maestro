/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用私有临时账本、真实竞争进程和可控的启动时钟验证长期实验的预扣与停用。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  initializeLabLedger,
  LabLedger,
  type LedgerBatch,
  type LedgerClock,
  type LedgerRun
} from "../../scripts/cross-machine/lab-ledger.ts";

const hour = 3_600_000;
const day = 24 * hour;
const initial = { bootId: "c16ba91e-f11e-4637-bea0-f50376ca40cd", uptimeMs: 123_456 };
const reboot = { bootId: "276a2a62-c5de-4062-9346-87c636be793b", uptimeMs: 2 };
const id = (n: number) => n.toString(16).padStart(24, "0");
const sha = (n: number) => n.toString(16).padStart(64, "0");
const pack = (n: number, candidate = n): LedgerBatch => ({ batch: id(n), candidate: sha(candidate) });
const job = (n: number, b = pack(1)): LedgerRun => ({
  ...b,
  run: id(n + 100),
  scenario: sha(300),
  request: sha(500 + n)
});

function temporary(): string {
  const base = mkdtempSync(join(tmpdir(), "nm348-ledger-"));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function fixture() {
  const base = temporary();
  const clock = { ...initial };
  const open = () => new LabLedger(base, 7, () => clock);
  initializeLabLedger(base, 7);
  return { base, clock, open, db: open(), file: join(base, "lab-ledger", "usage.sqlite") };
}

// 所有子进程先打开同一份已登记账本，再由父进程统一放行，不依赖定时睡眠争抢。
type Attempt =
  | { action: "open"; input: LedgerRun }
  | { action: "reserve" | "lost"; input: LedgerRun }
  | { action: "finish"; input: LedgerRun; result: "passed" | "failed" };

const worker = `
  import {LabLedger} from "./scripts/cross-machine/lab-ledger.ts";
  const [base, sample, raw] = process.argv.slice(1);
  const db = new LabLedger(base, 7, () => JSON.parse(sample));
  const {action, input, result} = JSON.parse(raw);
  process.stdin.once("data", () => {
    try {
      if (action === "open") console.log(db.openBatch(input).fresh ? "opened" : "exists");
      else if (action === "finish") console.log(db.finish(input, result).outcome);
      else {
        const saved = db.reserve(input);
        if (action === "lost") process.exit(saved.fresh ? 37 : 38);
        console.log(saved.fresh ? "new" : "replay");
      }
    } catch (error) {
      if (error.message === "已有在途轮次" || error.message === "同号输入不符") console.log("busy");
      else if (error.message === "原终态不可变更") console.log("conflict");
      else throw error;
    }
  });
  console.log("ready");
`;

function start(base: string, attempt: Attempt) {
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "-e",
      worker,
      base,
      JSON.stringify(initial),
      JSON.stringify(attempt)
    ],
    { windowsHide: true, timeout: 12_000 }
  );
  let output = "",
    failed = false;
  const ready = new Promise<void>((resolve) => {
    child.stdout.once("data", () => {
      resolve();
    });
    child.once("close", () => {
      resolve();
    });
  });
  child.stdout.setEncoding("utf8").on("data", (part: string) => {
    output += part;
  });
  child.stderr.resume();
  const fail = () => {
    failed = true;
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      resolve();
    })
  );
  return {
    child,
    ready,
    closed,
    result: () => {
      expect(failed).toBe(false);
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).toBe(attempt.action === "lost" ? 37 : 0);
      return output.trim().split(/\r?\n/u);
    }
  };
}

async function race(base: string, attempts: Attempt[]): Promise<string[]> {
  const active: ReturnType<typeof start>[] = [];
  try {
    for (const attempt of attempts) active.push(start(base, attempt));
    await Promise.all(active.map((x) => x.ready));
    for (const { child } of active) child.stdin.end("go");
    await Promise.all(active.map((x) => x.closed));
    return active.map((x) => {
      const [ready, status, ...extra] = x.result();
      expect(ready).toBe("ready");
      expect(extra).toEqual([]);
      return status ?? "";
    });
  } finally {
    for (const { child } of active) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
    await Promise.allSettled(active.map((x) => x.closed));
  }
}

it("跨进程同时开同一批只扣一次，重复开批不能刷新授权时长", async () => {
  const { base, clock, db } = fixture();
  const jobs = await race(base, [
    { action: "open", input: job(1) },
    { action: "open", input: job(1) }
  ]);
  expect(jobs.sort()).toEqual(["exists", "opened"]);
  clock.uptimeMs += hour;
  expect(db.openBatch(job(1)).fresh).toBe(false);
  expect(db.status()).toMatchObject({ batches: 1, remainingMs: 7 * hour });
}, 16_000);

it("跨进程同号与异号并发只有一份预扣，冲突终态也只有一个胜者", async () => {
  const { base, db, open } = fixture();
  db.openBatch(job(1));
  const attempts = [job(1), job(1), job(2), job(2)];
  const results = await race(
    base,
    attempts.map((input) => ({ action: "reserve", input }))
  );
  expect([...results].sort()).toEqual(["busy", "busy", "new", "replay"]);
  const winner = attempts[results.indexOf("new")];
  if (!winner) throw new Error("没有获得预扣");
  expect(attempts[results.indexOf("replay")]).toEqual(winner);
  expect(db.status()).toMatchObject({ rounds: 1, pendingRun: winner.run });
  const received = await race(base, [
    { action: "finish", input: winner, result: "failed" },
    { action: "finish", input: winner, result: "passed" }
  ]);
  expect([
    ["failed", "conflict"],
    ["conflict", "passed"]
  ]).toContainEqual(received);
  const saved = received[0] === "failed" ? "failed" : "passed";
  expect(open().lookup(winner.run)?.outcome).toBe(saved);
  expect(open().status()).toMatchObject({
    rounds: 1,
    pendingRun: null,
    failures: saved === "failed" ? 1 : 0
  });
}, 30_000);

it("预扣进程提交后未送达回执即退出，原号只查回，服务重启保留未明轮次", async () => {
  const { base, db, open } = fixture();
  db.openBatch(job(1));
  await expect(race(base, [{ action: "lost", input: job(1) }])).resolves.toEqual([""]);
  expect(open().reserve(job(1))).toMatchObject({ fresh: false, sequence: 1, outcome: null });
  expect(open().restart()).toMatchObject({ rounds: 1, pendingRun: job(1).run, stopped: "restart" });
  expect(() => db.reserve(job(2))).toThrow("停止");
}, 16_000);

it("本机首次建账独占，未知代次、缺失和损坏的账本均不能自动重建", () => {
  const empty = temporary();
  expect(() => new LabLedger(empty, 7).status()).toThrow();
  expect(() => {
    initializeLabLedger(empty, 0);
  }).toThrow();
  expect(readdirSync(empty)).toEqual([]);
  const { db, base, file, open } = fixture();
  expect(() => {
    initializeLabLedger(base, 8);
  }).toThrow();
  for (const generation of [6, 8]) {
    expect(() => new LabLedger(base, generation).openBatch(job(1))).toThrow("代次");
  }
  expect(db.status()).toMatchObject({ generation: 7, batches: 0, rounds: 0 });
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(statSync(join(base, "lab-ledger")).mode & 0o077).toBe(0);
  }
  db.openBatch(job(1));
  db.reserve(job(1));
  writeFileSync(file, "not a database");
  expect(() => open().status()).toThrow();
  unlinkSync(file);
  expect(() => db.status()).toThrow();
  expect(() => open().status()).toThrow();
  expect(() => {
    initializeLabLedger(base, 7);
  }).toThrow();
  expect(existsSync(file)).toBe(false);
});

it("只接受已核验的固定标识，未知批次或运行号不得凭空结算", () => {
  const { db } = fixture();
  expect(db.lookup(job(1).run)).toBeUndefined();
  expect(() => db.finish(job(1), "passed")).toThrow("未知");
  expect(() => db.closeBatch(pack(1))).toThrow("批次");
  expect(() => db.reserve(job(1))).toThrow("批次");
  expect(() => db.openBatch({ ...job(1), batch: "../not-a-batch" })).toThrow();
  db.openBatch(job(1));
  for (const invalid of [
    { ...job(1), scenario: "workbench" },
    { ...job(1), request: sha(9) + "0" },
    { ...job(1), run: "1".repeat(25) },
    { ...job(1), sql: "unexpected" },
    { ...job(1), uptimeMs: 1 }
  ])
    expect(() => db.reserve(invalid)).toThrow();
  expect(db.status()).toMatchObject({ rounds: 0, stopped: null });
});

it("同号原输入只查回，候选、批次、场景和请求摘要均不可改，终态只记一次", () => {
  const { db, open, clock } = fixture();
  expect(db.openBatch(job(1))).toMatchObject({ fresh: true, closed: false });
  expect(open().openBatch(job(1)).fresh).toBe(false);
  expect(() => db.openBatch(job(1, pack(1, 2)))).toThrow("候选");
  expect(() => db.openBatch(job(2, pack(2)))).toThrow("未结束");
  const run = job(1);
  expect(db.reserve(run)).toEqual({ ...run, generation: 7, sequence: 1, fresh: true, outcome: null });
  const before = db.status().checkpoint;
  clock.uptimeMs += hour;
  const again = open().reserve({ ...run });
  expect(again).toEqual({ ...db.lookup(run.run), fresh: false });
  expect(() => db.closeBatch(pack(1))).toThrow("未结束");
  expect(() => open().reserve(job(2))).toThrow("在途");
  for (const delta of [pack(2, 1), { candidate: sha(5) }, { scenario: sha(4) }, { request: sha(8) }]) {
    const changed = { ...run, ...delta };
    expect(() => db.reserve(changed)).toThrow("同号");
    expect(() => db.finish(changed, "passed")).toThrow("同号");
  }
  expect(open().status().checkpoint).toEqual(before);
  const done = db.finish(run, "failed");
  expect(open().finish(run, "failed")).toEqual(done);
  expect(() => open().finish(run, "passed")).toThrow("终态");
  db.closeBatch(pack(1));
  db.openBatch(job(2, pack(2)));
  db.reserve(job(2, pack(2)));
  expect(open().reserve(run)).toEqual({ ...done, fresh: false });
  expect(open().finish(run, "failed")).toEqual(done);
  expect(db.status()).toMatchObject({ batches: 2, rounds: 2, failures: 1, pendingRun: job(2).run });
});

it("8 小时按开批时刻和含休眠经过时间计算，重复开批不续时，空闲到点仅允许开新批", () => {
  const { db, clock, open } = fixture();
  db.openBatch(job(1));
  clock.uptimeMs += 8 * hour - 1;
  expect(db.status().remainingMs).toBe(1);
  expect(db.openBatch(job(1))).toMatchObject({ fresh: false, closed: false });
  db.reserve(job(1));
  db.finish(job(1), "passed");
  clock.uptimeMs++;
  expect(() => db.reserve(job(2))).toThrow("批次");
  expect(db.status().remainingMs).toBe(0);
  expect(open().openBatch(job(1))).toMatchObject({ fresh: false, closed: true });
  expect(open().openBatch(job(2, pack(2))).fresh).toBe(true);
  expect(db.status()).toMatchObject({ batches: 2, rounds: 1, stopped: null });
});

it("持有 SQLite 写锁后才采样，等待跨截止时保留原号且不接收迟到成功", () => {
  const { base, db, file, open } = fixture();
  db.openBatch(job(1));
  db.reserve(job(1));
  const probe = new DatabaseSync(file);
  let busy = false;
  try {
    const delayed = new LabLedger(base, 7, () => {
      try {
        probe.exec("BEGIN IMMEDIATE; ROLLBACK");
      } catch (error) {
        busy = error instanceof Error && "errcode" in error && error.errcode === 5;
      }
      return { ...initial, uptimeMs: initial.uptimeMs + (busy ? 8 * hour : 0) };
    });
    expect(() => delayed.finish(job(1), "passed")).toThrow("停止");
    expect(busy).toBe(true);
  } finally {
    probe.close();
  }
  expect(open().status()).toMatchObject({ stopped: "timeout", pendingRun: job(1).run, rounds: 1 });
  expect(db.lookup(job(1).run)?.outcome).toBeNull();
  expect(() => db.openBatch(job(2, pack(2)))).toThrow("停止");
});

it.each(["boot", "service"])("%s 重启关闭空闲旧批但保留用量，正在执行则封存现场", (kind) => {
  for (const pending of [false, true]) {
    const { db, clock, open } = fixture();
    db.openBatch(job(1));
    db.reserve(job(1));
    if (!pending) db.finish(job(1), "passed");
    if (kind === "boot") Object.assign(clock, reboot);
    else open().restart();
    const current = open();
    expect(current.openBatch(job(1))).toMatchObject({ fresh: false, closed: true });
    expect(current.status()).toMatchObject({ batches: 1, rounds: 1, activeBatch: null });
    if (pending) {
      expect(current.status()).toMatchObject({ stopped: "restart", pendingRun: job(1).run });
      expect(current.reserve(job(1))).toMatchObject({ fresh: false, outcome: null });
      expect(() => current.finish(job(1), "passed")).toThrow("停止");
      expect(() => current.openBatch(job(2, pack(2)))).toThrow("停止");
    } else {
      expect(() => current.reserve(job(2))).toThrow("批次");
      current.openBatch(job(2, pack(2)));
      expect(current.reserve(job(2, pack(2))).sequence).toBe(2);
    }
  }
});

it("倒退、无法取时和已退役启动标识重现均持久停用", () => {
  const faults: (() => LedgerClock)[] = [
    () => ({ ...initial, uptimeMs: initial.uptimeMs - 1 }),
    () => ({ ...initial, uptimeMs: Number.NaN }),
    () => ({ ...initial, uptimeMs: 3.5 }),
    () => ({ ...initial, bootId: "" }),
    () => {
      throw new Error("不可读取");
    }
  ];
  for (const clock of faults) {
    const { base, db, open } = fixture();
    db.openBatch(job(1));
    expect(() => new LabLedger(base, 7, clock).reserve(job(1))).toThrow("停止");
    expect(open().status()).toMatchObject({ stopped: "clock", rounds: 0 });
  }
  const { db, clock } = fixture();
  db.openBatch(job(1));
  Object.assign(clock, reboot);
  db.openBatch(job(2, pack(2)));
  Object.assign(clock, initial);
  expect(db.status().stopped).toBe("clock");
});

it.each(["unknown", "unowned"] as const)("%s 首次即停，终态和已扣用量不会因重开而丢失", (value) => {
  const { db, open } = fixture();
  db.openBatch(job(1));
  db.reserve(job(1));
  db.finish(job(1), value);
  expect(open().status()).toMatchObject({ stopped: value, rounds: 1, pendingRun: null });
  expect(open().lookup(job(1).run)?.outcome).toBe(value);
  expect(() => open().finish(job(1), "passed")).toThrow("终态");
  expect(() => db.reserve(job(2))).toThrow("停止");
  expect(db.stop().stopped).toBe(value);
});

it("连续两次失败跨批、换包和重启仍熔断，已核实成功才中断失败序列", () => {
  const { db, open } = fixture();
  db.openBatch(job(1));
  for (const n of [1, 2, 3]) {
    db.reserve(job(n));
    db.finish(job(n), n === 2 ? "passed" : "failed");
  }
  expect(db.restart().failures).toBe(1);
  open().openBatch(job(4, pack(2)));
  const last = job(4, pack(2));
  db.reserve(last);
  db.finish(last, "failed");
  expect(open().status()).toMatchObject({ rounds: 4, stopped: "failures", failures: 2 });
  expect(() => db.openBatch(job(3, pack(3)))).toThrow("停止");
});

it("人工停用优先于待发和重启，原号可查却不能再次派发", () => {
  const { db, open } = fixture();
  db.openBatch(job(1));
  db.reserve(job(1));
  const stopped = open().stop();
  expect(stopped).toMatchObject({ stopped: "manual", pendingRun: job(1).run });
  expect(open().restart()).toEqual(stopped);
  expect(db.reserve(job(1)).fresh).toBe(false);
  expect(() => db.reserve(job(2))).toThrow("停止");
  expect(() => db.finish(job(1), "passed")).toThrow("停止");
  expect(() => db.openBatch(job(2, pack(2)))).toThrow("停止");
});

// 两项上限对照各自跨越百余次真实同步提交，按完整测试的 I/O 总量设置上限。
it("每批恰好 8 轮，六批用尽 48 轮，总额不因换包、重开或迟到重查而恢复", () => {
  const { db, open } = fixture();
  for (let i = 0; i < 6; ++i) {
    const b = pack(i + 1);
    db.openBatch(job(i * 8 + 1, b));
    for (let j = 1; j <= 8; ++j) {
      const n = i * 8 + j;
      const r = job(n, b);
      expect(db.reserve(r).sequence).toBe(n);
      db.finish(r, "passed");
    }
    expect(() => db.reserve(job(99, b))).toThrow("批次");
  }
  expect(() => open().openBatch(job(7, pack(7)))).toThrow("耗尽");
  expect(db.reserve(job(1)).fresh).toBe(false);
  expect(db.status()).toMatchObject({ exhausted: true, batches: 6, rounds: 48 });
}, 20_000);

it("批次先扣且未跑不退，第 12 批仍可使用，结束后拒绝第 13 批", () => {
  const { db, open } = fixture();
  for (let n = 1; n <= 12; ++n) {
    db.openBatch(job(n, pack(n)));
    if (n === 12) {
      db.reserve(job(n, pack(n)));
      db.finish(job(n, pack(n)), "passed");
    }
    db.closeBatch(pack(n));
  }
  expect(() => open().openBatch(job(13, pack(13)))).toThrow("耗尽");
  expect(db.status()).toMatchObject({ exhausted: true, batches: 12, rounds: 1 });
});

it("模拟 72 小时连续经过时间，三个候选、12 批和 48 轮在硬上限内完成", () => {
  const { db, clock, open } = fixture();
  const completed: number[] = [];
  for (let i = 0; i < 12; ++i) {
    const b = pack(i + 1, 1 + Math.floor(i / 4));
    const first = open();
    expect(first.openBatch(job(i * 4 + 1, b)).fresh).toBe(true);
    for (let j = 1; j <= 4; ++j) {
      const n = i * 4 + j;
      const r = job(n, b);
      expect(first.reserve(r)).toMatchObject({ fresh: true, sequence: n });
      clock.uptimeMs += 90 * 60_000;
      expect(open().finish(r, "passed").sequence).toBe(n);
      completed.push(clock.uptimeMs);
    }
    first.closeBatch(b);
  }
  expect(clock.uptimeMs - initial.uptimeMs).toBe(3 * day);
  expect(completed.every((ms, i) => ms - (completed[i - 1] ?? initial.uptimeMs) <= 8 * hour)).toBe(true);
  expect(db.status()).toMatchObject({
    exhausted: true,
    rounds: 48,
    batches: 12,
    pendingRun: null,
    stopped: null
  });
}, 20_000);
