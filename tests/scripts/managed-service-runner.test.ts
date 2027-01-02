/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：既有私有管道与普通子进程的组合验证。只模拟登记和本轮资源，不连接来宾。
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { guard } from "../../scripts/cross-machine/lab.ts";
import type { LocalPreparation } from "../../scripts/cross-machine/managed-service-pipe.ts";
import { serviceEnd } from "../../scripts/cross-machine/managed-service-pipe-io.ts";
import {
  servePreparation,
  type PreparationBackend
} from "../../scripts/cross-machine/managed-service-pipe-preparer.ts";
import type { History } from "../../scripts/cross-machine/managed-service-pipe-records.ts";
import { managedTasks } from "../../scripts/cross-machine/managed-service-runner.ts";
import { wireBudget } from "../../scripts/cross-machine/managed-service-wire-io.ts";
import { writerDrivers } from "../../scripts/cross-machine/managed-service-round.ts";
import type { WriterSelection } from "../../scripts/cross-machine/managed-writer-journal.ts";
import { parseHistory, referenceHash } from "../../scripts/cross-machine/removal-history.ts";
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

// 子进程没有应用、网络或系统权限。"fixture" 只让测试在登记核验后推进合成的双桌面。
const script = String.raw`
const {mode,proof,hash}=JSON.parse(process.argv[1]);
const out=s=>process.stdout.write(s+"\n");
const status=s=>process.stderr.write(s+"\n");
if(mode==="exit")process.exit(0);
if(mode==="partial-ready"){
 process.stderr.write("WAITING_FOR_LOCAL_REGISTRAR");
 process.exitCode=0;
}else{
 const lines=require("node:readline").createInterface({input:process.stdin});
 if(mode!=="silent")process.stderr.write("WAITING_FOR_LOCAL_");
 if(mode!=="silent") setImmediate(()=>{
  status("REGISTRAR");
  if(mode==="twice")status("WAITING_FOR_LOCAL_REGISTRAR");
 });
 lines.on("line",line=>{
  if(line==="fixture"){
   if(mode==="quit"){lines.close();process.stdin.destroy();return}
   if(mode==="late-exit"){process.exit(3)}
   if(mode!=="no-production")status("E03 PRODUCTION REVOKED");
   if(mode!=="no-workbench")status("E04 MOCK VERIFIED");
   if(mode!=="no-business")status("E03 BUSINESS OK");
   if(mode==="extra")proof.extra=true;
   if(mode==="another")proof.run="0".repeat(24);
   if(mode==="missing")proof.bindings.pop();
   const text=JSON.stringify(proof);
   if(mode==="oversized"){out(" ".repeat(4097));return}
   if(mode==="early-hash"){out(text+"\n"+hash);return}
   if(mode==="dup-key"){out('{"run":"wrong",'+text.slice(1));return}
   process.stdout.write(text.slice(0,10));
   if(mode!=="delayed")setImmediate(()=>out(text.slice(10)));
  }else if(mode==="delayed" && line==="remaining"){
   out(JSON.stringify(proof).slice(10));
  }else if(line==="REMOVED"){
   if(mode==="close-on-remove"){lines.close();process.stdin.destroy();return}
   if(mode==="twice-hash"){out(hash+"\n"+hash);return}
   if(mode==="wrong-hash")out("0".repeat(64));
   else out(hash);
  }else if(line===hash){
   if(mode!=="no-final")status("DEVICES_CLEARED");
   if(mode==="trailing")out(hash);
   if(mode==="tail")process.stdout.write("?");
   if(mode==="failed"){process.exitCode=73}
   if(mode==="exit-one")process.exitCode=1;
   if(mode==="late-error")status("ORIGIN_FAILED_remove");
   if(mode==="partial-error")process.stderr.write("ORIGIN_FAILED_remove");
  }else process.exit(11);
 });
}
`;
const proof = {
  run,
  stopped: true,
  bindings: (["a", "b"] as const).map((actor, i) => ({
    actor,
    ...job[actor],
    proof: { id: original[i]?.deviceId, request: digest(actor), pack: job.pack }
  }))
};
const hash = referenceHash(original);
function fixture(mode = "normal") {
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
  let history: History | undefined;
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
  let preparer: ChildProcess | undefined;
  const local: LocalPreparation = {
    selected: () => selected,
    audit: () => status,
    history: () => history,
    open(signal) {
      if (mode.startsWith("prep-")) {
        const base = new URL("../../scripts/cross-machine/", import.meta.url);
        const code = [
          "import {servePreparation} from " +
            JSON.stringify(new URL("managed-service-pipe-preparer.ts", base).href) +
            ";",
          "import {preparerEnd} from " +
            JSON.stringify(new URL("managed-service-pipe-io.ts", base).href) +
            ";",
          "const mode=process.argv[1];",
          "if(mode==='prep-open')process.exit(0);",
          "await servePreparation(preparerEnd(),new AbortController().signal,{history:()=>undefined,",
          "provision:async()=>{if(mode==='prep-read')process.exit(3);return " + JSON.stringify(job) + ";},",
          "inventory:async()=>(" + JSON.stringify(owned) + ")});"
        ].join("\n");
        preparer = spawn(
          process.execPath,
          ["--experimental-strip-types", "--input-type=module", "-e", code, mode],
          {
            stdio: ["ignore", "ignore", "ignore", "pipe"],
            env: { LANG: "C.UTF-8", NODE_ENV: "test" }
          }
        );
        const proc = preparer;
        const close = () => {
          if (!proc.killed && proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
        };
        const port = serviceEnd(proc);
        signal.addEventListener("abort", close, { once: true });
        proc.once("close", () => {
          signal.removeEventListener("abort", close);
        });
        if (signal.aborted) close();
        return port;
      }
      const closed = servePreparation({ input: toWorker, output: toService }, signal, source).then(
        () => record.closed,
        () => 1
      );
      return { input: toService, output: toWorker, closed };
    }
  };

  const state = { a: true, b: true, drivers: 0, unresolved: 0 };
  let child: ChildProcessWithoutNullStreams | undefined;
  let done: Promise<unknown> | undefined;
  const start = vi.fn(() => {
    guard(!child);
    const proc = spawn(process.execPath, ["-e", script, JSON.stringify({ mode, proof, hash })], {
      stdio: "pipe",
      env: {
        NODE_ENV: "test",
        ...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {})
      },
      windowsHide: true
    });
    child = proc;
    done = once(proc, "close");
    return proc;
  });
  const hold = vi.fn(() => {
    controller.abort();
  });
  const tasks = managedTasks({ ...local, idle: () => true, start, hold, stopped: () => state });
  const stopped = vi.fn(() => Promise.resolve());
  const activity = { expired: 0, pending: [], disabled: [], history: undefined };
  const registrar = {
    freeze: stopped,
    drain: vi.fn(() => Promise.resolve()),
    activity: () => activity,
    remove: vi.fn(() => Promise.resolve())
  };
  fixed.open.mockReset().mockResolvedValue(registrar);
  fixed.history.mockImplementation(() => history);
  const host = writerDrivers(tasks, {
    signal: controller.signal,
    pins: { gate: "fixture", hostKey: digest("host") },
    check: () => {
      fence.check();
    },
    idle: () => activity,
    halted: () => controller.signal.aborted,
    hold
  });
  const launch = () => host.launch(input, fence);
  async function prepare() {
    expect(await host.prepare(input, fence)).toEqual(job);
    selected.job = digest(JSON.stringify(job));
  }
  async function begin() {
    await prepare();
    await launch();
    expect(fixed.open).toHaveBeenCalledOnce();
    selected.running = true;
    guard(child);
    child.stdin.write("fixture\n");
  }
  async function freeze() {
    selected.retire = digest("retire");
    await host.freeze(run, fence.signal);
  }
  async function phase() {
    await begin();
    await freeze();
    expect(host.stopped()).toEqual({ ...state, job, completion: proof });
    expect(await host.disabledRows()).toEqual(original);
    await host.archive(original, hash);
    selected.devices = [digest("a"), digest("b")];
    selected.archive = digest("archived");
    selected.collect = digest("collect");
  }
  const release = () => host.release(run, fence);
  onTestFinished(async () => {
    host.contain();
    await host.drain().catch(() => undefined);
    if (done) await done;
    if (child) expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    if (preparer) expect(preparer.exitCode !== null || preparer.signalCode !== null).toBe(true);
  });
  return {
    tasks,
    host,
    record,
    controller,
    toWorker,
    toService,
    start,
    hold,
    prepare,
    launch,
    begin,
    freeze,
    phase,
    release,
    state,
    selected,
    source,
    registrar,
    async losePreparation() {
      guard(preparer);
      const close = once(preparer, "close");
      guard(preparer.kill("SIGTERM"));
      await close;
      expect(preparer.signalCode).toBe("SIGTERM");
    },
    process: () => {
      guard(child);
      return child;
    }
  };
}

it.runIf(process.platform === "linux").each(["prep-open", "prep-read", "prep-ready", "prep-live"])(
  "真实 fd3 普通准备进程在 %s 退出，持有者立即停止且禁止清卷",
  async (mode) => {
    const f = fixture(mode);
    if (mode === "prep-open" || mode === "prep-read") {
      await expect(f.prepare()).rejects.toThrow();
    } else {
      await f.prepare();
      if (mode === "prep-live") await f.launch();
      await f.losePreparation();
    }
    await vi.waitFor(
      () => {
        expect(f.hold).toHaveBeenCalledOnce();
      },
      { timeout: 1800 }
    );
    await expect(f.launch()).rejects.toThrow();
    expect(f.start).toHaveBeenCalledTimes(mode === "prep-live" ? 1 : 0);
    expect(f.record.releases).toBe(0);
    await expect(f.host.drain()).rejects.toThrow();
  }
);
it.each(["clean", "stopped", "history", "busy"] as const)(
  "实际清卷后 %s 复核归档与退役许可，不再读取已释放的进程",
  async (fault) => {
    const f = fixture();
    await f.phase();
    const signal = new AbortController();
    const check = vi.fn(() => {
      expect(f.host.stopped()).toEqual({ ...f.state, job, completion: proof });
      signal.signal.throwIfAborted();
    });
    f.registrar.drain.mockImplementationOnce(() => {
      expect(f.tasks.idle()).toBe(true);
      expect(() => f.tasks.stopped()).toThrow();
      if (fault === "stopped") signal.abort();
      if (fault === "history") fixed.history.mockReturnValue(undefined);
      if (fault === "busy") vi.spyOn(f.tasks, "idle").mockReturnValue(false);
      return Promise.resolve();
    });
    const released = f.host.release(run, { check, signal: signal.signal });
    if (fault === "clean") await released;
    else await expect(released).rejects.toThrow();
    expect(check).toHaveBeenCalled();
    expect(f.host.idle()).toBe(fault === "clean");
    expect(f.registrar.drain).toHaveBeenCalledOnce();
    expect(f.record.releases).toBe(1);
    await expect(f.release()).rejects.toThrow();
    expect(f.record.releases).toBe(1);
  }
);

it("准备、登记、两端停机、移除摘要、原站正常退出和同次清卷依次各一次", async () => {
  const f = fixture();
  await f.phase();
  expect(f.record.releases).toBe(0);
  expect(f.process().exitCode).toBe(0);
  expect(f.host.audit(run)).toEqual(status);
  expect(f.host.stopped()).toEqual({ ...f.state, job, completion: proof });
  await f.release();
  expect(f.host.idle()).toBe(true);
  await expect(f.release()).rejects.toThrow();
  expect(f.record.releases).toBe(1);
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.hold).not.toHaveBeenCalled();
  expect(f.registrar.drain).toHaveBeenCalledOnce();
});
it.each(["job", "start", "stage", "request", "candidate"] as const)(
  "准备返回后本机 %s 被替换，不得启动旧任务",
  async (key) => {
    const f = fixture();
    await f.prepare();
    f.selected[key] = digest("changed");
    await expect(f.launch()).rejects.toThrow();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.record.releases).toBe(0);
  }
);
it.each(["disconnect", "pending", "closed"] as const)(
  "管道准备完成、普通执行器尚未启动时 %s 不得再执行",
  async (which) => {
    const f = fixture();
    await f.prepare();
    if (which === "disconnect") f.toService.end();
    if (which === "closed") f.toWorker.end();
    if (which === "pending") f.toService.write("unexpected\n");
    await tick();
    await expect(f.launch()).rejects.toThrow();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.record.prepares).toBe(1);
    expect(f.record.releases).toBe(0);
    expect(f.hold).toHaveBeenCalledOnce();
  }
);
it.each(["exit", "partial-ready"] as const)("子进程就绪前 %s 不开登记", async (mode) => {
  const f = fixture(mode);
  await f.prepare();
  await expect(f.launch()).rejects.toThrow();
  expect(fixed.open).not.toHaveBeenCalled();
  await expect(f.launch()).rejects.toThrow();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.record.releases).toBe(0);
});
it("子进程启动不答，重复停用只终止一次，等待子进程真正退出", async () => {
  const f = fixture("silent");
  await f.prepare();
  const response = expect(f.launch()).rejects.toThrow();
  const child = f.process();
  const send = vi.spyOn(child, "kill");
  f.controller.abort();
  f.host.contain();
  f.host.contain();
  await response;
  await expect(f.host.drain()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(fixed.open).not.toHaveBeenCalled();
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(f.record.releases).toBe(0);
});
it("登记核验中旧启动意图被替换，不能签回就绪", async () => {
  const f = fixture();
  fixed.open.mockImplementationOnce(() => {
    f.selected.start = digest("replacement");
    return Promise.resolve(f.registrar);
  });
  await f.prepare();
  await expect(f.launch()).rejects.toThrow();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.record.releases).toBe(0);
  expect(f.hold).toHaveBeenCalledOnce();
});
it("登记尚在核实，执行器退出后迟到的就绪不能放行", async () => {
  const f = fixture("late-exit");
  let finish: () => void = () => {
    throw Error("尚未等待");
  };
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  fixed.open.mockImplementationOnce(async () => {
    f.process().stdin.write("fixture\n");
    await waiting;
    return f.registrar;
  });
  await f.prepare();
  try {
    await expect(f.launch()).rejects.toThrow();
  } finally {
    finish();
  }
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.record.releases).toBe(0);
  expect(f.hold).toHaveBeenCalledOnce();
});
it.each(["quit", "another", "extra", "missing", "oversized", "early-hash", "dup-key"] as const)(
  "既有执行器返回 %s 时不进入移除",
  async (mode) => {
    const f = fixture(mode);
    await f.begin();
    await vi.waitFor(
      () => {
        expect(f.hold).toHaveBeenCalledOnce();
      },
      { timeout: 1800 }
    );
    expect(() => f.tasks.stopped()).toThrow();
    expect(f.record.saves).toBe(0);
    expect(f.record.releases).toBe(0);
  }
);
it.each([
  "failed",
  "exit-one",
  "wrong-hash",
  "twice-hash",
  "close-on-remove",
  "trailing",
  "tail",
  "no-final",
  "no-production",
  "no-workbench",
  "no-business",
  "late-error",
  "partial-error"
] as const)("移除原件核对后 %s 不能成为业务成功或清卷证据", async (mode) => {
  const f = fixture(mode);
  await expect(f.phase()).rejects.toThrow();
  expect(f.record.saves).toBe(1);
  expect(f.record.releases).toBe(0);
  await expect(f.release()).rejects.toThrow();
  expect(f.record.releases).toBe(0);
  expect(f.start).toHaveBeenCalledOnce();
});
it.each(["a", "b", "drivers", "unresolved"] as const)("已有执行器帧仍须独立复核 %s", async (field) => {
  const f = fixture();
  await f.begin();
  await f.freeze();
  expect(f.host.stopped()).toEqual({ ...f.state, job, completion: proof });
  if (field === "a" || field === "b") f.state[field] = false;
  else f.state[field] = 1;
  expect(() => f.host.stopped()).toThrow();
  expect(f.record.releases).toBe(0);
});

it.each(["complete", "deadline", "disconnect", "stop", "exit"] as const)(
  "退役先于原站完成帧到达，%s 只在原窗口内等同一进程完整回执",
  async (mode) => {
    const f = fixture("delayed");
    await f.prepare();
    await f.launch();
    f.selected.running = true;
    f.selected.retire = digest("retire");
    const proc = f.process();
    const controller = new AbortController();
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    const original = wireBudget(controller.signal).normal;
    clock.mockReturnValue(now + 27_000);
    const received = once(proc.stdout, "data");
    const freezing = f.host.freeze(run, f.controller.signal, original);
    const outcome = freezing.then(
      () => true,
      () => false
    );
    try {
      proc.stdin.write("fixture\n");
      await received;
      // 没有换行符的前半帧不能放行。判断实际首次读取，不用轮询消除时序差异。
      expect(await Promise.race([outcome, tick().then(() => null)])).toBeNull();
      expect(() => f.host.stopped()).toThrow();
      if (mode === "disconnect") controller.abort();
      else if (mode === "stop") f.controller.abort();
      else if (mode === "exit") proc.stdin.end();
      else {
        clock.mockReturnValue(now + (mode === "deadline" ? 30_000 : 29_000));
        proc.stdin.write("remaining\n");
      }
      expect(await outcome).toBe(mode === "complete");
    } finally {
      clock.mockRestore();
    }
    if (mode === "complete") {
      expect(f.host.stopped()).toEqual({ ...f.state, job, completion: proof });
      // 退役证据已核实。失去传送连接不得中断持锁者后续独立核对。
      controller.abort();
      expect(f.host.stopped()).toEqual({ ...f.state, job, completion: proof });
    } else {
      expect(() => f.host.stopped()).toThrow();
      await expect(f.host.remove("unknown", f.controller.signal)).rejects.toThrow();
    }
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.registrar.freeze).toHaveBeenCalledOnce();
    expect(f.registrar.remove).not.toHaveBeenCalled();
    expect(f.record.saves).toBe(0);
    expect(f.record.releases).toBe(0);
  }
);
