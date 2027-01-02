/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：普通身份联验准备端四步。真实管道、归档、异常退出和取消不得越过独立回收关口。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { guard } from "../../scripts/cross-machine/lab.ts";
import { serviceEnd } from "../../scripts/cross-machine/managed-service-pipe-io.ts";
import { writerDrivers } from "../../scripts/cross-machine/managed-service-round.ts";
import { preparationSteps, type LocalPreparation } from "../../scripts/cross-machine/managed-service-pipe.ts";
import {
  servePreparation,
  type PreparationBackend
} from "../../scripts/cross-machine/managed-service-pipe-preparer.ts";
import type { History } from "../../scripts/cross-machine/managed-service-pipe-records.ts";
import type { WriterSelection } from "../../scripts/cross-machine/managed-writer-journal.ts";
import { loadHistory, parseHistory, referenceHash } from "../../scripts/cross-machine/removal-history.ts";
import { digest } from "../../scripts/native/package.ts";

const fixed = vi.hoisted(() => ({ open: vi.fn(), history: vi.fn() }));
vi.mock("../../scripts/cross-machine/managed-service-pairing.ts", () => ({
  openWriterRegistrar: fixed.open
}));
vi.mock("../../scripts/cross-machine/managed-service-registry.ts", () => ({ serviceHistory: fixed.history }));

const run = "e".repeat(24);
const input = {
  run,
  build: "linux",
  round: 2,
  scenario: "workbench",
  candidate: digest("release"),
  pack: digest("bundle")
} as const;
const job = {
  run,
  pack: { build: input.build, round: input.round, sha256: input.pack },
  a: { account: "018f9876-1200-7000-8100-000000000001", tenant: "018f9876-1200-7000-8200-000000000001" },
  b: { account: "018f9876-1200-7000-8100-000000000002", tenant: "018f9876-1200-7000-8200-000000000002" }
};
const original = ["A", "E"].map((ch, i) => ({
  deviceId: "0195aaf0-0192-7000-8000-00000000000" + String(i),
  fingerprint: "SHA256:" + ch.repeat(43),
  created: "2026-01-01T00:00:00.000001Z",
  disabled: "2026-01-01T00:00:03.000009Z"
}));
const status = { run, production: true, workbench: true, charged: 0, unresolved: 0 };
const owned = { run, inventory: "3/1/4", engine: true, marker: true };
const cleared = { run, inventory: "0/0/0", engine: false, marker: false };
function snapshot(rows: typeof original, id = run) {
  const body = { machine: writerInstance, run: id, rows };
  return parseHistory(JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) }), writerInstance);
}

function fixture(processPort?: Pick<LocalPreparation, "open" | "history">, previous?: History) {
  const selected: WriterSelection = {
    run,
    request: digest("request"),
    candidate: input.candidate,
    stage: digest("stage"),
    baseline: digest("before"),
    staged: true,
    start: digest("start"),
    job: null,
    running: false,
    retire: null,
    devices: null,
    archive: null,
    collect: null,
    cleared: false,
    rollback: false
  };
  const controller = new AbortController();
  const fence = {
    confirmRegistration: vi.fn().mockResolvedValue(undefined),
    check: () => {
      controller.signal.throwIfAborted();
    },
    signal: controller.signal
  };
  const toWorker = new PassThrough();
  const toService = new PassThrough();
  let history = structuredClone(previous);
  const record = { prepares: 0, reads: 0, saves: 0, releases: 0, closed: 0 };
  const data = structuredClone(original);
  const source: PreparationBackend = {
    history: () => history,
    provision() {
      record.prepares++;
      return Promise.resolve(job);
    },
    inventory: () => Promise.resolve(record.releases ? cleared : owned),
    disabled() {
      record.reads++;
      return Promise.resolve(data);
    },
    save(id, prev, rows, reference) {
      expect(id).toBe(run);
      expect(prev).toEqual(history);
      expect(reference).toBe(referenceHash(rows));
      record.saves++;
      history = snapshot(rows);
    },
    audit: () => Promise.resolve(status),
    release() {
      record.releases++;
      return Promise.resolve();
    }
  };
  const local: LocalPreparation = {
    selected: () => selected,
    audit: () => status,
    history: () => history,
    open(signal) {
      const closed = servePreparation({ input: toWorker, output: toService }, signal, source).then(
        () => record.closed,
        () => 1
      );
      return { input: toService, output: toWorker, closed };
    },
    ...processPort
  };
  const steps = preparationSteps(local);
  onTestFinished(async () => {
    steps.contain();
    await steps.drain().catch(() => undefined);
  });
  async function begin() {
    expect(steps.idle()).toBe(true);
    expect(await steps.prepare(input, fence)).toEqual(job);
    expect(steps.idle()).toBe(false);
    selected.job = digest(JSON.stringify(job));
    selected.running = true;
    selected.retire = digest("retire");
  }
  async function seal() {
    await begin();
    const read = await steps.disabledRows();
    expect(read).toEqual(original);
    expect(record.releases).toBe(0);
    await steps.archive(original, referenceHash(original));
    expect(record.releases).toBe(0);
    expect(await steps.disabledRows()).toEqual(original);
    selected.devices = [digest("A"), digest("B")];
    selected.archive = digest("site");
    selected.collect = digest("collect");
  }
  const release = () => steps.release(run, fence);
  return {
    controls: controller,
    local,
    source,
    selected,
    record,
    data,
    steps,
    begin,
    seal,
    release,
    fence,
    toWorker,
    toService
  };
}

it("首次发送准备指令前读取选择记录耗尽许可，准备端不建库", async () => {
  const f = fixture();
  let reads = 0;
  const selected = f.local.selected.bind(f.local);
  f.local.selected = () => {
    reads++;
    return selected();
  };
  f.fence.check = () => {
    if (reads >= 2) throw Error("读取选择记录时已过期");
  };
  await expect(f.steps.prepare(input, f.fence)).rejects.toThrow();
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(f.record.prepares).toBe(0);
});

it("先准备原任务、禁用回查、封存，再单独核准清卷，原始微秒值和引用一致", async () => {
  const f = fixture();
  await f.seal();
  expect(f.record.saves).toBe(1);
  expect(f.record.releases).toBe(0);
  await f.release();
  expect(f.record).toEqual({ prepares: 1, reads: 4, saves: 1, releases: 1, closed: 0 });
  expect(f.steps.idle()).toBe(true);
  expect(() => f.release()).toThrow();
  expect(f.record.releases).toBe(1);
});

it.each(["start", "run", "candidate", "rollback", "job", "staged"] as const)(
  "未核实原启动记录 %s 不能进入准备",
  async (key) => {
    const f = fixture();
    if (key === "start") f.selected.start = null;
    else if (key === "rollback") f.selected.rollback = true;
    else if (key === "staged") f.selected.staged = false;
    else f.selected[key] = digest("other");
    await expect(f.steps.prepare(input, f.fence)).rejects.toThrow();
    expect(f.record.prepares).toBe(0);
  }
);

it.each(["run", "pack", "tenant", "owner", "volume", "engine", "marker", "extra"] as const)(
  "准备回读错项 %s 不进入业务、不清卷",
  async (kind) => {
    const f = fixture();
    if (kind === "run") f.source.provision = () => Promise.resolve({ ...job, run: "a".repeat(24) });
    if (kind === "pack")
      f.source.provision = () => Promise.resolve({ ...job, pack: { ...job.pack, sha256: digest("other") } });
    if (kind === "tenant") f.source.provision = () => Promise.resolve({ ...job, b: job.a });
    if (kind === "owner") f.source.inventory = () => Promise.resolve({ ...owned, run: "d".repeat(24) });
    if (kind === "volume") f.source.inventory = () => Promise.resolve({ ...owned, inventory: "3/1/3" });
    if (kind === "engine" || kind === "marker")
      f.source.inventory = () => Promise.resolve({ ...owned, [kind]: false });
    if (kind === "extra") f.source.provision = () => Promise.resolve({ ...job, other: true });
    await expect(f.steps.prepare(input, f.fence)).rejects.toThrow();
    expect(f.record.releases).toBe(0);
    expect(f.steps.idle()).toBe(false);
  }
);

it.each(["unknown", "unretired", "other", "job", "stop"] as const)(
  "非本轮已停止并已开始移除的任务 %s 不读禁用记录",
  async (kind) => {
    const f = fixture();
    await f.begin();
    if (kind === "unknown") f.selected.running = false;
    if (kind === "unretired") f.selected.retire = null;
    if (kind === "other") f.selected.request = digest("other");
    if (kind === "job") f.selected.job = digest("other");
    if (kind === "stop") f.steps.contain();
    await expect(async () => f.steps.disabledRows()).rejects.toThrow();
    expect(f.record.reads).toBe(0);
  }
);

it.each(["stamp", "microseconds", "moved", "retire", "prior", "missing", "duplicate"] as const)(
  "封存前 %s 变化保留现场",
  async (kind) => {
    const f = fixture();
    await f.begin();
    await f.steps.disabledRows();
    guard(f.data[0]);
    if (kind === "microseconds") f.data[0].disabled = "2026-01-01T00:00:03.000008Z";
    if (kind === "moved") f.selected.request = digest("other");
    if (kind === "retire") f.selected.retire = digest("other");
    if (kind === "prior") f.source.history = () => snapshot(original, "b".repeat(24));
    if (kind === "missing") f.data.pop();
    if (kind === "duplicate") f.data[1] = f.data[0];
    await expect(
      f.steps.archive(original, kind === "stamp" ? digest("other") : referenceHash(original))
    ).rejects.toThrow();
    expect(f.record.saves).toBe(0);
    expect(f.record.releases).toBe(0);
  }
);

it.each(["lost", "wrong", "truncated"] as const)("封存 %s 不重写也不提前释放", async (kind) => {
  const f = fixture();
  await f.begin();
  await f.steps.disabledRows();
  const save = f.source.save.bind(f.source);
  f.source.save = (id, prior, rows, ref) => {
    save(id, prior, rows, ref);
    if (kind === "lost") f.toService.destroy();
    else f.source.history = () => (kind === "wrong" ? snapshot(original, "b".repeat(24)) : undefined);
  };
  for (let n = 0; n < 2; n++)
    await expect(f.steps.archive(original, referenceHash(original))).rejects.toThrow();
  expect(f.record.saves).toBe(1);
  expect(f.record.releases).toBe(0);
});

it.each([
  "without",
  "archive",
  "operation",
  "pending",
  "fee",
  "other",
  "sourceFee",
  "sourcePending",
  "retire",
  "reference",
  "stop"
] as const)("缺少回收前提 %s 严禁释放", async (kind) => {
  const f = fixture();
  await f.seal();
  if (kind === "without") f.selected.collect = null;
  if (kind === "archive") f.selected.archive = null;
  if (kind === "operation") f.selected.request = digest("other");
  if (kind === "pending") f.local.audit = () => ({ ...status, unresolved: 1 });
  if (kind === "fee") f.local.audit = () => ({ ...status, charged: 1 });
  if (kind === "other") f.local.audit = () => ({ ...status, run: "d".repeat(24) });
  if (kind === "sourceFee") f.source.audit = () => Promise.resolve({ ...status, charged: 1 });
  if (kind === "sourcePending") f.source.audit = () => Promise.resolve({ ...status, unresolved: 1 });
  if (kind === "retire") f.selected.retire = digest("other");
  guard(f.data[1]);
  if (kind === "reference") f.data[1].disabled = "2026-01-01T00:00:03.000008Z";
  if (kind === "stop") f.controls.abort();
  await expect(f.release()).rejects.toThrow();
  expect(f.record.releases).toBe(0);
  expect(f.steps.idle()).toBe(false);
});

it.each(["run", "containers", "network", "volume", "engine", "marker", "other", "code"] as const)(
  "释放后回读 %s 异常不能视为清理完成或重发",
  async (kind) => {
    const f = fixture();
    await f.seal();
    const value = { ...cleared };
    if (kind === "run") value.run = "d".repeat(24);
    if (kind === "containers") value.inventory = "1/0/0";
    if (kind === "network") value.inventory = "0/1/0";
    if (kind === "volume") value.inventory = "0/0/1";
    if (kind === "engine" || kind === "marker") value[kind] = true;
    if (kind === "other") Object.assign(value, { other: true });
    if (kind === "code") f.record.closed = 1;
    f.source.inventory = () => Promise.resolve(f.record.releases ? value : owned);
    await expect(f.release()).rejects.toThrow();
    await expect(f.release()).rejects.toThrow();
    expect(f.record.releases).toBe(1);
    expect(f.steps.idle()).toBe(false);
  }
);

it.each(["intact", "lost", "microseconds", "active", "one", "extra"] as const)(
  "跨轮归档 %s 只允许原件完整且新增恰好两台",
  async (kind) => {
    const prior = {
      deviceId: "0195aaf0-0192-7000-8000-000000000009",
      fingerprint: "SHA256:" + "I".repeat(43),
      created: "2025-12-02T02:04:06.001034Z",
      disabled: "2025-12-02T02:04:06.231987Z"
    };
    const f = fixture(undefined, snapshot([prior], "9".repeat(24)));
    if (kind !== "lost") f.data.unshift({ ...prior });
    await f.begin();
    guard(f.data[0]);
    if (kind === "microseconds") f.data[0].created = "2025-12-02T02:04:06.001035Z";
    if (kind === "active") f.data[0].disabled = "";
    if (kind === "one") f.data.pop();
    if (kind === "extra")
      f.data.push({
        ...prior,
        deviceId: "0195aaf0-0192-7000-8000-000000000008",
        fingerprint: "SHA256:" + "M".repeat(43)
      });
    if (kind === "intact") {
      const records = [...original, prior];
      expect(await f.steps.disabledRows()).toEqual(records);
      await f.steps.archive(records, referenceHash(records));
      expect(f.local.history()).toEqual(snapshot(records));
      expect(await f.steps.disabledRows()).toEqual(records);
      f.selected.devices = [digest("A"), digest("B")];
      f.selected.archive = digest("site");
      f.selected.collect = digest("collect");
      await f.release();
      expect(f.record.releases).toBe(1);
    } else {
      await expect(f.steps.disabledRows()).rejects.toThrow();
      expect(f.record.saves).toBe(0);
      expect(f.record.releases).toBe(0);
    }
  }
);

it("不能跳过归档之后的本库读回", async () => {
  const f = fixture();
  await f.begin();
  await f.steps.disabledRows();
  await f.steps.archive(original, referenceHash(original));
  f.selected.devices = [digest("A"), digest("B")];
  f.selected.archive = digest("site");
  f.selected.collect = digest("collect");
  await expect(f.release()).rejects.toThrow();
  expect(f.record.releases).toBe(0);
});

it.each(["cancel", "hold", "concurrent", "lost"] as const)(
  "清卷前的查库尚未返回，出现 %s 后不得再次驱动",
  async (kind) => {
    const f = fixture();
    await f.seal();
    let late!: (value: unknown) => void;
    let start!: () => void;
    const entered = new Promise<void>((resolve) => {
      start = resolve;
    });
    f.source.audit = () =>
      new Promise((resolve) => {
        late = resolve;
        start();
      });
    const waiting = expect(f.release()).rejects.toThrow();
    await entered;
    if (kind === "cancel") f.controls.abort();
    if (kind === "hold") f.steps.contain();
    if (kind === "concurrent") await expect(f.release()).rejects.toThrow();
    if (kind === "lost") f.toWorker.destroy();
    late(status);
    await waiting;
    expect(f.record.releases).toBe(0);
    expect(f.steps.idle()).toBe(false);
  }
);

it.each(["stop", "intent", "unresolved", "cost", "aborted"] as const)(
  "独立末次核对期间发生 %s，不能先清卷再发现失效",
  async (kind) => {
    const f = fixture();
    await f.seal();
    let live = true;
    f.fence.check = () => {
      guard(live);
    };
    f.source.audit = () => {
      if (kind === "stop") live = false;
      if (kind === "intent") f.selected.collect = digest("changed");
      if (kind === "unresolved") f.local.audit = () => ({ ...status, unresolved: 1 });
      if (kind === "cost") f.local.audit = () => ({ ...status, charged: 1 });
      if (kind === "aborted") f.controls.abort();
      return Promise.resolve(status);
    };
    await expect(f.release()).rejects.toThrow();
    expect(f.record.releases).toBe(0);
    expect(f.steps.idle()).toBe(false);
  }
);

it("受管启动时限，准备端等待超过普通窗口仍可交付一次", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = fixture();
    let entered!: () => void;
    let complete!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const provision = f.source.provision.bind(f.source);
    f.source.provision = async (...args) => {
      entered();
      await gate;
      return provision(...args);
    };
    const task = f.steps.prepare(input, f.fence).catch(() => null);
    await ready;
    await vi.advanceTimersByTimeAsync(31_000);
    complete();
    expect(await task).toEqual(job);
    expect(f.record.prepares).toBe(1);
    expect(f.record.releases).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("未完成的准备触发原窗口停止，晚到结果不能签收或清卷", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = fixture();
    let late!: (value: unknown) => void;
    let ready!: () => void;
    const entered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    f.source.provision = () =>
      new Promise((resolve) => {
        late = resolve;
        ready();
      });
    const task = expect(f.steps.prepare(input, f.fence)).rejects.toThrow();
    await entered;
    await vi.advanceTimersByTimeAsync(300_000);
    late(job);
    await task;
    expect(f.record.releases).toBe(0);
    expect(f.steps.idle()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["ok", "unconfirmed", "history", "outstanding"] as const)(
  "组合固定服务与准备管道，执行器退出及独立归档 %s",
  async (kind) => {
    const f = fixture();
    const activity = { expired: 0, pending: [], disabled: [], history: undefined };
    const trail: string[] = [];
    const devices: string[] = [];
    fixed.history.mockImplementation(() => f.local.history());
    fixed.open.mockResolvedValue({
      freeze() {
        trail.push("freeze");
        return Promise.resolve();
      },
      remove(id: string) {
        devices.push(id);
        return Promise.resolve();
      },
      drain() {
        trail.push("drain");
        return Promise.resolve();
      },
      activity: () => activity
    });
    if (kind === "outstanding") f.local.audit = () => ({ ...status, unresolved: 1 });
    const host = writerDrivers(
      {
        ...f.steps,
        async launch(_input, _fence, ready) {
          await ready();
          trail.push("ready");
        },
        awaitCompletion: () => Promise.resolve(),
        stopped: () => ({ run }),
        removed(reference) {
          expect(devices).toEqual(original.map((row) => row.deviceId));
          expect(reference).toBe(referenceHash(original));
          expect(f.local.history()).toEqual(snapshot(original));
          expect(f.record.releases).toBe(0);
          if (kind === "unconfirmed") throw Error("执行器未正常退出");
          if (kind === "history") fixed.history.mockReturnValue(undefined);
          trail.push("removed");
          return Promise.resolve();
        }
      },
      {
        signal: f.controls.signal,
        pins: { gate: "gate", hostKey: "host" },
        check(id) {
          expect(id).toBe(run);
        },
        idle: () => activity,
        halted: () => false,
        hold: () => {
          f.controls.abort();
        }
      }
    );
    expect(await host.prepare(input, f.fence)).toEqual(job);
    f.selected.job = digest(JSON.stringify(job));
    await host.launch(input, f.fence);
    f.selected.running = true;
    f.selected.retire = digest("retire");
    await host.freeze(run, f.fence.signal);
    for (const { deviceId } of original) await host.remove(deviceId, f.fence.signal);
    expect(await host.disabledRows()).toEqual(original);
    const archive = host.archive(original, referenceHash(original));
    if (kind === "history" || kind === "unconfirmed") {
      await expect(archive).rejects.toThrow();
      await expect(host.release(run, f.fence)).rejects.toThrow();
      expect(f.record.releases).toBe(0);
      return;
    }
    await archive;
    expect(await host.disabledRows()).toEqual(original);
    f.selected.devices = [digest("A"), digest("B")];
    f.selected.archive = digest("site");
    f.selected.collect = digest("collect");
    expect(await host.disabledRows()).toEqual(original);
    if (kind === "outstanding") {
      expect(host.audit(run).unresolved).toBe(1);
      await expect(host.release(run, f.fence)).rejects.toThrow();
      expect(f.record.releases).toBe(0);
      return;
    }
    expect(host.audit(run)).toEqual(status);
    await host.release(run, f.fence);
    expect(trail).toEqual(["ready", "freeze", "removed", "drain"]);
    expect(host.idle()).toBe(true);
    expect(f.record.releases).toBe(1);
    await host.drain();
  }
);

it.runIf(process.platform === "linux")(
  "普通子进程经真实私有管道封存到隔离目录并正常退出，原件逐字节核对",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "nm-pipe-"));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const base = new URL("../../scripts/cross-machine/", import.meta.url);
    const code = [
      "import {servePreparation} from " +
        JSON.stringify(new URL("managed-service-pipe-preparer.ts", base).href) +
        ";",
      "import {loadHistory,saveHistory} from " +
        JSON.stringify(new URL("removal-history.ts", base).href) +
        ";",
      "const root=process.argv[1], id=" + JSON.stringify(writerInstance) + ";",
      "const history=()=>loadHistory(root,id);let released=false;",
      "import {preparerEnd} from " + JSON.stringify(new URL("managed-service-pipe-io.ts", base).href) + ";",
      "await servePreparation(preparerEnd(),new AbortController().signal,{history,",
      "provision:async()=>(" + JSON.stringify(job) + "),",
      "inventory:async()=>released?" + JSON.stringify(cleared) + ":" + JSON.stringify(owned) + ",",
      "disabled:async()=>(" + JSON.stringify(original) + "),",
      "audit:async()=>(" + JSON.stringify(status) + "),",
      "save:(run,prior,rows,hash)=>saveHistory(root,id,run,prior,rows,hash),",
      "release:async()=>{released=true;}});"
    ].join("\n");
    const f = fixture({
      history: () => loadHistory(root, writerInstance),
      open(signal) {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--input-type=module", "-e", code, root],
          {
            stdio: ["ignore", "ignore", "ignore", "pipe"],
            signal,
            env: { LANG: "C.UTF-8", NODE_ENV: "test" }
          }
        );
        return serviceEnd(child);
      }
    });
    await f.seal();
    expect(loadHistory(root, writerInstance)).toEqual(snapshot(original));
    await f.release();
    expect(f.steps.idle()).toBe(true);
    await f.steps.drain();
  }
);
