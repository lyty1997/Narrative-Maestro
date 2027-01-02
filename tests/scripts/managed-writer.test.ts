/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用临时账本、独立签名和合成登记验证写作机从预扣到两端清退的组合路径。
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, openSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { deviceRegistry, enrollment, sshFingerprint } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";
import { writerAddress, writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  candidateId,
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { SoakQueue, initializeSoakQueue } from "../../scripts/cross-machine/lab-controller.ts";
import { runControllerRound } from "../../scripts/cross-machine/controller-round.ts";
import { dispatchEntry } from "../../scripts/cross-machine/managed-service-entry-envelope.ts";
import { ledgerSnapshotReader } from "../../scripts/cross-machine/managed-service-wire-status.ts";
import { verifyStopped } from "../../scripts/cross-machine/managed-service-wire-stop.ts";
import { writerPrecommit } from "../../scripts/cross-machine/managed-service-wire-precommit.ts";
import {
  decodeWire,
  encodeWire,
  header,
  wireRequest
} from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { cleanupHash, soakStep } from "../../scripts/cross-machine/lab-soak.ts";
import {
  initializeManagedWriter,
  ManagedWriter,
  type WriterHost
} from "../../scripts/cross-machine/managed-writer.ts";
import { writerCapacity } from "../../scripts/cross-machine/managed-writer-capacity.ts";
import { writerJournal } from "../../scripts/cross-machine/managed-writer-journal.ts";
import {
  loadHistory,
  saveHistory,
  parseHistory,
  verifyRetention
} from "../../scripts/cross-machine/removal-history.ts";
import { checkedBytes, inspect } from "../../scripts/native/files.ts";
import type { WriterRegistration } from "../../scripts/cross-machine/managed-writer-retirement.ts";

// 只有登记在册的 SSH 公钥换作合成文本。真实锁定清单另有原件正反例，不读取任何实例文件。
const hostKey = vi.hoisted(() => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "Z".repeat(42));
vi.mock("../../scripts/cross-machine/dedicated.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof Dedicated>();
  const { inventory } = await import("../../scripts/cross-machine/lab.ts");
  const { digest } = await import("../../scripts/native/package.ts");
  return {
    ...actual,
    dedicatedSlot: inventory.refine(
      (s) =>
        s.hostKey === digest(hostKey) &&
        actual.dedicatedSlot.safeParse({
          ...s,
          hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51"
        }).success
    )
  };
});

const key = () => generateKeyPairSync("ed25519");
const identity = { controller: key(), native: key(), cross: key(), writer: key(), desktop: key() };
const keys = Object.fromEntries(
  Object.entries(identity).map(([k, v]) => [
    k,
    v.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
  ])
);
const id = (v: number) => v.toString(16).padStart(24, "0");
const uuid = (v: number) => "0195aaf0-0192-7000-8000-" + v.toString(16).padStart(12, "0");
const binding = { campaign: id(1), generation: 5 };
const fixed = {
  writerManager: digest("writer"),
  desktopManager: digest("desktop"),
  writerRunner: digest("registered"),
  desktopRunner: digest("runner")
};
const policy = labPolicy.parse({
  ...fixed,
  ...binding,
  keys,
  revoked: [],
  enabled: true,
  windowsA: "S-1-5-21-1-2-3-1002",
  windowsB: "S-1-5-21-1-2-3-1003",
  writerUid: 1001
});
const client = "35d23f71-14f3-4621-a6ff-ec6451273084";
function task(index = 0, version = 1, otherBatch = false) {
  const step = soakStep(index);
  const source = {
    repository: "lyty1997/Narrative-Maestro",
    version: "1.5." + String(version),
    commit: version.toString(16).padStart(40, "0"),
    migrations: digest("migrations"),
    adapter: digest("adapter"),
    lock: digest("lock")
  } as const;
  const run = id(index + 200);
  const slot = {
    slot: run,
    writer: writerAddress,
    hostKey: digest(hostKey),
    linux: { user: "nm-lab-writer", instance: writerInstance },
    windows: { user: "nm-lab-a", instance: client },
    windowsB: { user: "nm-lab-b", instance: client },
    version: source.version,
    packages: { windows: digest("native" + String(version)), linux: digest("cross" + String(version)) }
  };
  const release = {
    native: { source, package: slot.packages.windows, tools: digest("163") },
    cross: {
      source,
      package: slot.packages.linux,
      tools: digest("162"),
      workbench: digest("web" + String(version))
    }
  };
  const native = signLabRecord("native", { ...binding, ...release.native }, identity.native.privateKey);
  const cross = signLabRecord("cross", { ...binding, ...release.cross }, identity.cross.privateKey);
  const proofs = { nativeProof: proofHash(native), crossProof: proofHash(cross) };
  const claim = {
    ...binding,
    ...fixed,
    ...proofs,
    slot,
    run,
    batch: id((otherBatch ? 100 : 10) + step.batch),
    scenario: "workbench",
    build: step.build,
    round: step.round
  } as const;
  const controller = signLabRecord("controller", claim, identity.controller.privateKey);
  const raw = (action: LabAction) => {
    const command = signLabRecord(
      "command",
      { ...binding, run, action, request: proofHash(controller) },
      identity.controller.privateKey
    );
    return Buffer.from(JSON.stringify({ native, cross, controller, command }));
  };
  const candidate = candidateId(proofs);
  function desktop(action: LabAction, evidence = candidate, result: "done" | "hold" = "done") {
    const op = verifyLabOperation(policy, raw(action));
    return signLabRecord(
      "desktop",
      { ...binding, run, request: op.requestHash, command: op.commandHash, action, result, evidence },
      identity.desktop.privateKey
    );
  }
  return { index, run, candidate, claim, raw, desktop, release };
}

function paired(n: number) {
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + n.toString(16).padStart(42, "A");
  const entries = (["codex", "antigravity", "claude_code", "external_agent"] as const).map(
    (assistant, i) => ({ entryId: uuid(n * 10 + 1000 + i), assistant })
  );
  const request_id = uuid(n + 400);
  const request =
    JSON.stringify({
      v: 2,
      request_id,
      ssh_public_key: publicKey,
      device_name: "合成",
      entries: entries.map((e) => ({ assistant: e.assistant, entry_id: e.entryId }))
    }) + "\r\n";
  const answer = JSON.stringify({
    v: 2,
    request_id,
    request_sha256: digest(request),
    device_id: uuid(n),
    host: writerAddress,
    port: 22,
    account: "nm-writer",
    host_key: hostKey,
    writer_name: "写作机"
  });
  return {
    deviceId: uuid(n),
    fingerprint: sshFingerprint(publicKey),
    entries,
    enrollment: { request, answer }
  };
}
function latch() {
  let resolve: () => void = () => {
    throw Error("夹具尚未初始化");
  };
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}
// 正式归档仅部署在 Linux，强制验证 uid、0600 和目录 fsync。Windows 组合测试
// 使用隔离的文件适配器，仍校验全部原值、摘要、旧轮次及落盘回读，不代替 Linux 验收。
function fixtureArchive(base: string) {
  const path = join(base, "fixture-history.json");
  const read = () => {
    if (process.platform !== "win32") return loadHistory(base, writerInstance);
    return inspect(path)
      ? parseHistory(checkedBytes(path, 2 * 1024 * 1024).toString("utf8"), writerInstance)
      : undefined;
  };
  return {
    read,
    save(run: string, current: unknown, expected: string) {
      const before = read();
      if (process.platform !== "win32") {
        saveHistory(base, writerInstance, run, before, current, expected);
        return;
      }
      expect(before?.run).not.toBe(run);
      const body = { machine: writerInstance, run, rows: verifyRetention(before, current, expected) };
      const next = { ...body, sha256: digest(JSON.stringify(body)) };
      const tmp = path + "." + run;
      writeFileSync(tmp, JSON.stringify(next), { flag: "wx", flush: true });
      expect(read()).toStrictEqual(before);
      renameSync(tmp, path);
      expect(read()).toStrictEqual(next);
    }
  };
}
function lab() {
  const base = mkdtempSync(join(tmpdir(), "nm-writer-"));
  const archive = fixtureArchive(base);
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const time = { bootId: randomUUID(), uptimeMs: 0 };
  const monitor = { elapsedMs: 0, healthy: true, humanActions: 0, clock: id(2001) };
  initializeManagedWriter(base, policy);
  const ledger = new LabLedger(base, policy.generation, () => time);
  initializeSoakQueue(base, policy, ledger.status(), monitor);
  const queue = new SoakQueue(
    base,
    () => policy,
    () => monitor
  );
  const journal = writerJournal(base, policy);
  const releases = new Map<string, ReturnType<WriterHost["measure"]>>();
  for (const n of [1, 2, 3]) {
    const { candidate, release } = task(0, n);
    const name = "web" + String(n);
    writeFileSync(join(base, name), name, { mode: 0o400, flag: "wx" });
    releases.set(candidate, { ...release, openWorkbench: () => openSync(join(base, name), "r") });
  }
  const site = {
    local: structuredClone(policy),
    instance: writerInstance,
    address: writerAddress,
    hostKey: digest(hostKey),
    manager: fixed.writerManager,
    runner: fixed.writerRunner,
    service: {
      uid: 1001,
      gid: 1001,
      name: "nm-lab-writer",
      dir: "/home/nm-lab-writer",
      shell: "/usr/sbin/nologin"
    },
    isolated: true,
    stopped: false
  };
  let active = task();
  let registry = deviceRegistry(JSON.stringify({ transportUid: 1002, devices: [] }));
  let keys = "";
  const rows: NonNullable<WriterRegistration["history"]>["rows"] = [];
  const trace: string[] = [];
  const state = { idle: true, stopped: true, expired: 0, pending: [] as string[], charged: 0, unresolved: 0 };
  const stamp = "2026-12-01T11:22:33.123456Z";
  const job = () => ({
    run: active.run,
    pack: {
      build: active.claim.build,
      round: active.claim.round,
      sha256: active.claim.slot.packages[active.claim.build]
    },
    a: { account: uuid(9001), tenant: uuid(9002) },
    b: { account: uuid(9003), tenant: uuid(9004) }
  });
  const devices = () => [paired(active.index * 2 + 1), paired(active.index * 2 + 2)];
  const done = () => ({
    run: active.run,
    stopped: state.stopped,
    bindings: devices().map((d, i) => {
      const actor = i === 0 ? "a" : "b";
      return {
        actor,
        ...job()[actor],
        proof: { id: d.deviceId, request: digest(d.enrollment.request), pack: job().pack }
      };
    })
  });
  const update = (next: ReturnType<typeof paired>[]) => {
    registry = deviceRegistry(JSON.stringify({ ...registry, devices: next }));
    keys = next
      .map((d) => {
        const linked = enrollment(d);
        if (!linked) throw Error("登记未核实");
        return authorizedKey(linked.request.data.ssh_public_key);
      })
      .join("");
  };
  let locked = false;
  const host: WriterHost = {
    capacity: writerCapacity,
    site: () => site,
    idle: () => state.idle,
    measure: (candidate) => {
      const item = releases.get(candidate);
      if (!item) throw Error("候选未暂存");
      return item;
    },
    read: () => ({
      registry,
      keys,
      hostKey,
      port: 22,
      pending: state.pending,
      disabled: [],
      expired: state.expired,
      history: archive.read()
    }),
    async exclusive(fn) {
      expect(locked).toBe(false);
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    },
    prepare(input, fence) {
      fence.check();
      expect(input.candidate).toBe(active.candidate);
      expect(ledger.status().pendingRun).toBe(input.run);
      trace.push("prepare");
      state.idle = false;
      return Promise.resolve(job());
    },
    launch(input, fence) {
      fence.check();
      expect(input.pack).toBe(job().pack.sha256);
      trace.push("launch");
      return Promise.resolve();
    },
    freeze() {
      trace.push("freeze");
      return Promise.resolve();
    },
    stopped: () => ({
      job: job(),
      completion: done(),
      a: state.stopped,
      b: state.stopped,
      unresolved: state.unresolved,
      drivers: 0
    }),
    remove(deviceId, signal) {
      expect(locked).toBe(true);
      signal.throwIfAborted();
      const d = registry.devices.find((v) => v.deviceId === deviceId);
      if (!d) throw Error("设备缺失");
      const request = enrollment(d)?.request;
      if (!request) throw Error("申请缺失");
      trace.push("remove");
      const { fingerprint } = d;
      rows.push({ deviceId, fingerprint, created: stamp, disabled: stamp });
      registry = {
        ...registry,
        devices: registry.devices.filter((v) => v !== d),
        removed: [
          ...(registry.removed ?? []),
          { deviceId, fingerprint, request: { id: request.data.request_id, sha256: request.sha256 } }
        ]
      };
      keys = keys.replace(authorizedKey(request.data.ssh_public_key), "");
      return Promise.resolve();
    },
    disabledRows() {
      return Promise.resolve(rows);
    },
    archive(next, expected) {
      trace.push("archive");
      archive.save(active.run, next, expected);
      return Promise.resolve();
    },
    audit: (run) => ({
      run,
      production: true,
      workbench: true,
      charged: state.charged,
      unresolved: state.unresolved
    }),
    release(run, fence) {
      expect(locked).toBe(true);
      fence.check();
      expect(archive.read()?.run).toBe(run);
      trace.push("release");
      state.idle = true;
      return Promise.resolve();
    },
    contain() {
      trace.push("contain");
      site.stopped = true;
    }
  };
  const create = () => new ManagedWriter(base, host, identity.writer.privateKey, () => time);
  const service = create();
  service.restart();
  const raw = (action: LabAction) => active.raw(action);
  function prepare() {
    expect(queue.prepare(raw("reserve"), ledger.status())).toBe(true);
    if (!ledger.status().activeBatch) expect(service.reserve(raw("open")).fresh).toBe(true);
    return service.reserve(raw("reserve"));
  }
  function dispatch() {
    const debit = prepare();
    expect(debit.fresh).toBe(true);
    expect(queue.dispatch(raw("reserve"), debit.proof, ledger.status())).toBe(true);
    return debit;
  }
  const confirm: (action: LabAction) => Parameters<typeof service.stage>[1] =
    (action: LabAction) => (nonce, writer) =>
      Promise.resolve(queue.confirm(raw(action), nonce, writer, identity.controller.privateKey));
  const stage = () => service.stage(raw("stage"), confirm("stage"));
  const start = () => service.start(raw("start"), raw("stage"), active.desktop("stage"), confirm("start"));
  const begin = async () => {
    dispatch();
    await stage();
    await start();
    update(devices());
  };
  const retire = () => service.retire(raw("retire"));
  const collect = () => service.collect(raw("collect"));
  function peer() {
    const report = {
      devices: devices().map((d) => digest(active.run + ":" + d.deviceId)),
      stopped: true,
      remaining: 0,
      unresolved: 0,
      a: "revoked",
      b: "restored",
      uninstalled: 2
    };
    return { report, receipt: active.desktop("collect", cleanupHash("desktop", report)) };
  }
  async function finish() {
    await retire();
    const evidence = { writer: await collect(), desktop: peer() };
    service.finish(raw("collect"), evidence);
    monitor.elapsedMs += 500;
    time.uptimeMs = monitor.elapsedMs;
    const query = raw("query");
    const outcome = service.reserve(query).proof;
    expect(queue.complete(raw("collect"), { ...evidence, query, outcome }, ledger.status())).toBe(true);
    return evidence;
  }
  function advance(next: ReturnType<typeof task>) {
    const due = soakStep(next.index).dueMs;
    while (monitor.elapsedMs < due) {
      monitor.elapsedMs = Math.min(due, monitor.elapsedMs + 300000);
      time.uptimeMs = monitor.elapsedMs;
      expect(queue.inspect().stop).toBeNull();
    }
    active = next;
  }
  return {
    base,
    host,
    create,
    site,
    service,
    ledger,
    journal,
    queue,
    monitor,
    time,
    trace,
    state,
    rows,
    devices,
    done,
    update,
    raw,
    prepare,
    dispatch,
    confirm,
    stage,
    start,
    begin,
    retire,
    collect,
    finish,
    peer,
    advance
  };
}

describe("164 受管写作机", () => {
  it.each(["open", "reserve"] as const)("已取得 %s 答复但在账本写锁内过期，禁止写入", async (action) => {
    const f = lab();
    if (action === "reserve") f.service.reserve(f.raw("open"));
    const before = f.ledger.status();
    const raw = f.raw(action);
    const guard = await f.service.beforeWrite(
      raw,
      action,
      (nonce, writer) =>
        Promise.resolve(writerPrecommit(policy, raw, action, nonce, writer, identity.controller.privateKey)),
      new AbortController().signal
    );
    guard();
    let locked = false;
    const now = vi.spyOn(performance, "now");
    try {
      expect(() =>
        f.service.reserve(raw, (state) => {
          locked = true;
          now.mockReturnValue(performance.now() + 30001);
          guard(state);
        })
      ).toThrow();
    } finally {
      now.mockRestore();
    }
    expect(locked).toBe(true);
    expect(f.ledger.status()).toEqual(before);
    expect(f.trace).toEqual([]);
  });

  it("答复仅适用本次随机量和原阶段，停用后不得沿用已取得许可", async () => {
    const f = lab();
    const signal = new AbortController().signal;
    const raw = f.raw("stage");
    let reply!: ReturnType<typeof writerPrecommit>;
    const guard = await f.service.beforeWrite(
      raw,
      "receive",
      (nonce, writer) => {
        expect(() =>
          writerPrecommit(policy, raw, "publish", nonce, writer, identity.controller.privateKey)
        ).toThrow();
        reply = writerPrecommit(policy, raw, "receive", nonce, writer, identity.controller.privateKey);
        return Promise.resolve(reply);
      },
      signal
    );
    guard();
    for (const phase of ["receive", "publish"] as const) {
      let challenged = false;
      await expect(
        f.service.beforeWrite(
          raw,
          phase,
          () => {
            challenged = true;
            return Promise.resolve(reply);
          },
          signal
        )
      ).rejects.toThrow();
      expect(challenged).toBe(true);
    }
    f.service.stopReceipt(f.raw("stop"), digest("stop"));
    expect(guard).toThrow();
    expect(f.ledger.status()).toMatchObject({ rounds: 0, batches: 0, stopped: "manual" });
    expect(f.trace).toEqual(["contain"]);
  });

  it.each(["unopened", "opened", "charged"])(
    "停后 %s 必须绑定准备时的历史，旧挑战及已核实扣次不得降级",
    (ownership) => {
      const f = lab();
      const raw = f.raw("stop"),
        nonce = digest("this request");
      const before = f.ledger.status();
      if (ownership !== "unopened") f.service.reserve(f.raw("open"));
      if (ownership === "charged") f.service.reserve(f.raw("reserve"));
      const reply = f.service.stopReceipt(raw, nonce);
      const op = verifyLabOperation(policy, raw);
      const progress = {
        before,
        openPermitted: true,
        opened: ownership !== "unopened",
        reservePermitted: ownership !== "unopened",
        reserved: ownership === "charged"
      };
      expect(reply.ownership).toBe(ownership);
      verifyStopped(policy, op, nonce, reply, progress);
      expect(() => {
        verifyStopped(policy, op, digest("old"), reply, progress);
      }).toThrow();
      expect(() => {
        verifyStopped(policy, op, nonce, reply, {
          ...progress,
          before: { ...before, checkpoint: digest("different history") }
        });
      }).toThrow();
      if (ownership !== "charged")
        expect(() => {
          verifyStopped(policy, op, nonce, reply, { ...progress, reserved: true });
        }).toThrow();
      else
        expect(() => {
          verifyStopped(policy, op, nonce, reply, { ...progress, reservePermitted: false });
        }).toThrow();
      expect(f.service.stopReceipt(raw, nonce)).toEqual(reply);
      expect(f.trace).toEqual(["contain"]);
      expect(f.ledger.status()).toEqual(reply.status);
    }
  );

  it("驱动中止未确认，账本停止仍然生效但同号重试不得签收", () => {
    const f = lab();
    const contain = vi.fn(() => {
      throw Error("contain unavailable");
    });
    f.host.contain = contain;
    const stop = () => f.service.stopReceipt(f.raw("stop"), digest("stop"));
    expect(stop).toThrow("contain unavailable");
    expect(stop).toThrow();
    expect(contain).toHaveBeenCalledTimes(1);
    expect(f.ledger.status()).toMatchObject({ stopped: "manual", activeBatch: null, rounds: 0 });
  });

  it.each(["manual", "health", "other-owner", "prior-stop"])(
    "复用批次准备事务 %s，仅本次提交原号的进程负责停机",
    { timeout: 30000 },
    async (fault) => {
      const f = lab();
      for (const i of [1, 2]) {
        await f.begin();
        await f.finish();
        f.advance(task(i, 2));
      }
      const before = f.ledger.status();
      expect(before).toMatchObject({ batches: 2, rounds: 2, activeBatch: task(2, 2).claim.batch });
      if (fault === "other-owner") expect(f.queue.prepare(f.raw("reserve"), before)).toBe(true);
      if (fault === "prior-stop") f.queue.stop();
      let reads = 0;
      let committed = false;
      const local = () => policy;
      const queue = new SoakQueue(f.base, local, () => {
        if (++reads === 2) {
          // 第一笔事务已提交，尚未核发交付许可。另一个连接此时能看到本轮意图。
          const pending = f.queue.inspect().pending;
          committed = pending?.run === task(2, 2).run && pending.started === null;
          if (fault === "manual") f.queue.stop();
          if (fault === "health") return { ...f.monitor, healthy: false };
        }
        return f.monitor;
      });
      const snapshot = ledgerSnapshotReader(() => f.host.site(), f.ledger, identity.writer.privateKey);
      const calls: string[] = [];
      const forbidden = () => {
        throw Error("尚未取得交付许可");
      };
      const attempt = runControllerRound({
        queue,
        command: f.raw,
        key: identity.controller.privateKey,
        policy: local,
        signal: new AbortController().signal,
        writer: {
          bytes: 1,
          async exchange(frame, signal) {
            if (frame.subarray(0, header.length).equals(header)) {
              const msg = decodeWire(frame, wireRequest);
              calls.push(msg.op);
              if (msg.op === "stop")
                return encodeWire(f.service.stopReceipt(Buffer.from(JSON.stringify(msg.raw)), msg.nonce));
              if (msg.op !== "check") return forbidden();
              return encodeWire(snapshot(f.raw("check"), msg.nonce));
            }
            calls.push(verifyLabOperation(policy, frame).action);
            return dispatchEntry(frame, f.service, local, signal);
          }
        },
        desktop: { preflight: forbidden, stage: forbidden, start: forbidden, collect: forbidden }
      });
      if (fault === "other-owner" || fault === "prior-stop") {
        expect(await attempt).toBe(false);
        expect(calls).toEqual(["check"]);
        expect(f.ledger.status()).toEqual(before);
        return;
      }
      await expect(attempt).rejects.not.toThrow("停机未核实");
      expect(committed).toBe(true);
      expect(calls.filter((x) => x !== "check")).toEqual(["stop"]);
      expect(f.queue.inspect()).toMatchObject({
        stop: fault,
        pending: { run: task(2, 2).run, started: null }
      });
      expect(f.ledger.status()).toMatchObject({
        stopped: "manual",
        batches: 2,
        rounds: 2,
        activeBatch: null
      });
      expect(f.trace.filter((x) => x === "contain")).toHaveLength(1);
    }
  );

  it.each(["open", "reserve"] as const)("原号异批的停机不能中止 %s 后的原任务", (phase) => {
    const f = lab();
    if (phase === "open") f.service.reserve(f.raw("open"));
    else f.dispatch();
    const other = task(0, 1, true);
    const before = f.ledger.status();
    expect(other.run).toBe(task().run);
    expect(other.claim.batch).not.toBe(before.activeBatch);
    expect(() => f.service.reserve(other.raw("stop"))).toThrow();
    expect(f.ledger.status()).toEqual(before);
    expect(f.trace).toEqual([]);
    f.service.reserve(f.raw("stop"));
    expect(f.trace).toEqual(["contain"]);
    expect(f.ledger.status()).toMatchObject({ stopped: "manual", activeBatch: null });
  });

  it("已结算的旧轮停机迟到，不能中止后续已预扣的轮次", { timeout: 30000 }, async () => {
    const f = lab();
    const old = f.raw("stop");
    await f.begin();
    await f.finish();
    f.advance(task(1, 2));
    f.dispatch();
    const before = f.ledger.status();
    const calls = [...f.trace];
    expect(() => f.service.reserve(old)).toThrow();
    expect(f.trace).toEqual(calls);
    expect(f.ledger.status()).toEqual(before);
    f.service.reserve(f.raw("stop"));
    expect(f.trace).toEqual([...calls, "contain"]);
  });

  it("同批第二轮未预扣时停止，重复原号不重停也不接受其他请求", { timeout: 30000 }, async () => {
    const f = lab();
    await f.begin();
    await f.finish();
    f.advance(task(1, 2));
    await f.begin();
    await f.finish();
    f.advance(task(2, 2));
    const original = f.raw("stop");
    const prior = f.ledger.status();
    expect(prior).toMatchObject({ batches: 2, rounds: 2, activeBatch: task(2, 2).claim.batch });
    expect(() => f.service.reserve(task(1, 2).raw("stop"))).toThrow();
    expect(f.ledger.status()).toEqual(prior);
    const first = f.service.reserve(original);
    const stopped = f.ledger.status();
    expect(stopped).toMatchObject({ stopped: "manual", batches: 2, rounds: 2, pendingRun: null });
    expect(f.service.reserve(original)).toEqual(first);
    expect(() => f.service.reserve(task(2, 2, true).raw("stop"))).toThrow();
    expect(f.trace.filter((x) => x === "contain")).toHaveLength(1);
    expect(f.ledger.status()).toEqual(stopped);
  });

  it("执行器已启动不再出具选版许可，开始退役后启动许可也关闭", async () => {
    const f = lab();
    f.dispatch();
    const ask = (op: LabAction) => f.service.check(f.raw(op), digest("challenge"));
    expect(() => ask("stage")).not.toThrow();
    expect(() => ask("start")).toThrow();
    await f.stage();
    await f.start();
    expect(() => ask("stage")).toThrow();
    expect(() => ask("start")).not.toThrow();
    f.update(f.devices());
    await f.retire();
    expect(() => ask("stage")).toThrow();
    expect(() => ask("start")).toThrow();
  });
  it("控制端重新签发许可也不能延长原启动窗口，超时后不启动业务", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const prepare = f.host.prepare.bind(f.host);
    const original = performance.now.bind(performance);
    let offset = 0;
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => original() + offset);
    try {
      f.host.prepare = async (...args) => {
        const job = await prepare(...args);
        offset = 300_001;
        return job;
      };
      await expect(f.start()).rejects.toThrow();
      expect(f.trace).toEqual(["prepare", "contain"]);
      expect(f.ledger.lookup(task().run)?.outcome).toBeNull();
    } finally {
      monotonic.mockRestore();
    }
  });
  it.each(["restarted", "changed"] as const)(
    "退役后 %s，删卷前须再次读回两个执行端的停止及绑定",
    async (fault) => {
      const f = lab();
      await f.begin();
      await f.retire();
      if (fault === "restarted") f.state.stopped = false;
      else {
        const changed = f.done();
        const one = changed.bindings[0];
        if (!one) throw Error("测试登记不完整");
        one.proof.request = digest("another request");
        const old = f.host.stopped.bind(f.host);
        f.host.stopped = () => Object.assign({}, old(), { completion: changed });
      }
      await expect(f.collect()).rejects.toThrow();
      expect(f.trace).not.toContain("release");
      expect(f.ledger.lookup(task().run)?.outcome).toBeNull();
    }
  );
  it("清退返回后公钥清单再次非空，重复收取证据不能签发清零回执", async () => {
    const f = lab();
    await f.begin();
    const prior = f.host.read().keys;
    await f.retire();
    await f.collect();
    const old = f.host.read.bind(f.host);
    f.host.read = () => ({ ...old(), keys: prior });
    await expect(f.collect()).rejects.toThrow();
    expect(f.trace.filter((x) => x === "release")).toHaveLength(1);
  });
  it.each(["stage", "start"] as const)(
    "首次确认返回后控制端停调度，%s 在生效前须用新挑战重核",
    async (action) => {
      const f = lab();
      f.dispatch();
      if (action === "start") await f.stage();
      const seen: string[] = [];
      const confirm: ReturnType<typeof f.confirm> = async (nonce, writer, signal) => {
        seen.push(nonce);
        const reply = await f.confirm(action)(nonce, writer, signal);
        f.queue.stop();
        return reply;
      };
      const run =
        action === "stage"
          ? f.service.stage(f.raw(action), confirm)
          : f.service.start(f.raw(action), f.raw("stage"), task().desktop("stage"), confirm);
      await expect(run).rejects.toThrow();
      expect(new Set(seen).size).toBeGreaterThanOrEqual(2);
      if (action === "stage") expect(f.journal.selected()).toBeUndefined();
      expect(f.trace).not.toContain("prepare");
      expect(f.trace).not.toContain("launch");
    }
  );
  it("两端回执都有效但同序错绑，两台摘要必须与本机封存的顺序吻合", async () => {
    const f = lab();
    await f.begin();
    await f.retire();
    const writer = await f.collect();
    const peer = f.peer();
    const devices = peer.report.devices.slice().reverse();
    const desktop = { ...peer.report, devices };
    const report = { ...(writer.report as object), devices };
    const raw = f.raw("collect");
    const op = verifyLabOperation(policy, raw);
    const receipt = signLabRecord(
      "writer",
      {
        ...binding,
        run: task().run,
        request: op.requestHash,
        action: "collect",
        command: op.commandHash,
        result: "done",
        evidence: cleanupHash("writer", report)
      },
      identity.writer.privateKey
    );
    const proof = task().desktop("collect", cleanupHash("desktop", desktop));
    expect(() =>
      f.service.finish(raw, { writer: { report, receipt }, desktop: { report: desktop, receipt: proof } })
    ).toThrow();
    expect(f.ledger.lookup(task().run)?.outcome).toBeNull();
    expect(f.service.finish(raw, { writer, desktop: peer }).retired).toBe(2);
  });
  it("锁前第一条公钥已丢失，不能把部分清理当成完整主动退役", async () => {
    const f = lab();
    await f.begin();
    const read = f.host.read.bind(f.host);
    const keys = read().keys;
    const dropped = keys.slice(0, keys.indexOf("\n") + 1);
    expect(dropped.length).toBeGreaterThan(1);
    f.host.read = () => {
      const site = read();
      return { ...site, keys: site.keys.replace(dropped, "") };
    };
    await expect(f.retire()).rejects.toThrow();
    expect(f.trace).not.toContain("remove");
  });
  it("两端停止且首次切换尚未启动业务，才可回到相邻已核实版本，不能自动续批", async () => {
    const f = lab();
    await f.begin();
    await f.finish();
    f.advance(task(1, 2));
    f.dispatch();
    await f.stage();
    const before = [...f.trace];
    const old = task().raw("stage");
    expect(() => f.service.restoreSelection(old)).toThrow();
    f.service.reserve(f.raw("stop"));
    expect(() => f.service.restoreSelection(task(0, 3).raw("stage"))).toThrow();
    f.site.local.revoked.push(task().candidate);
    expect(() => f.service.restoreSelection(old)).toThrow();
    expect(f.journal.selected()?.candidate).toBe(task(1, 2).candidate);
    f.site.local.revoked = [];
    expect(f.service.restoreSelection(old)).toBe(task().candidate);
    expect(f.service.restoreSelection(old)).toBe(task().candidate);
    expect(f.journal.selected()?.candidate).toBe(task().candidate);
    expect(f.ledger.status()).toMatchObject({ rounds: 2, stopped: "manual", pendingRun: task(1, 2).run });
    await expect(f.start()).rejects.toThrow();
    expect(f.trace).toEqual([...before, "contain"]);
  });
  it.each([
    ["stage", 1],
    ["stage", 2],
    ["stage", 3],
    ["stage", 4],
    ["start", 1],
    ["start", 2],
    ["start", 3]
  ] as const)("第 %s 阶段第 %i 次等待中换件，不能确认选版或启动", async (action, at) => {
    const f = lab();
    f.dispatch();
    if (action === "start") await f.stage();
    const measure = f.host.measure.bind(f.host);
    const ask = f.confirm(action);
    let count = 0;
    const confirm: typeof ask = async (...args) => {
      const answer = await ask(...args);
      if (++count === at) f.host.measure = () => measure(task(0, 2).candidate);
      return answer;
    };
    const perform = () =>
      action === "stage"
        ? f.service.stage(f.raw(action), confirm)
        : f.service.start(f.raw(action), f.raw("stage"), task().desktop("stage"), confirm);
    await expect(perform()).rejects.toThrow();
    expect(count).toBe(at);
    expect(f.trace).not.toContain("launch");
    if (action === "stage" || at < 3) expect(f.trace).not.toContain("prepare");
    if (action === "stage" && at <= 2) expect(f.journal.selected()).toBeUndefined();
    expect(f.ledger.status()).toMatchObject({ rounds: 1, pendingRun: task().run });
    expect(f.ledger.lookup(task().run)?.outcome).toBeNull();
  });
  it.each(["就绪前", "就绪后"])("登记%s须区分启动截止与整轮的业务期限", async (when) => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const launch = f.host.launch.bind(f.host);
    const original = performance.now.bind(performance);
    let offset = 0;
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => original() + offset);
    let register: (() => void) | undefined;
    try {
      f.host.launch = async (input, fence) => {
        await launch(input, fence);
        register = () => {
          fence.check();
        };
        if (when === "就绪前") offset = 300_001;
        register();
        f.trace.push("registration");
      };
      if (when === "就绪前") {
        await expect(f.start()).rejects.toThrow();
        expect(f.trace).toEqual(["prepare", "launch", "contain"]);
        expect(f.journal.selected()?.running).toBe(false);
      } else {
        await f.start();
        offset = 300_001;
        if (!register) throw Error("未启动登记");
        expect(register).not.toThrow();
        expect(f.trace).toEqual(["prepare", "launch", "registration"]);
      }
    } finally {
      monotonic.mockRestore();
    }
  });
  it.each(["选版", "启动"] as const)(
    "%s在最后一次写日志时跨过许可截止，事务回滚且不得签回",
    async (phase) => {
      const f = lab();
      f.dispatch();
      if (phase === "启动") await f.stage();
      const now = performance.now.bind(performance);
      let writes = 0,
        offset = 0;
      const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
      const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
      // 实际 SQLite 更新，只有本次拟提交的最后一步消耗完剩余时间。
      const statement = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string
      ) {
        if (sql.startsWith("UPDATE selections SET ") && ++writes === (phase === "选版" ? 2 : 3))
          offset = phase === "启动" ? 300_001 : 30_001;
        return prepare.call(this, sql);
      });
      try {
        await expect(phase === "选版" ? f.stage() : f.start()).rejects.toThrow();
        expect(offset).toBe(phase === "启动" ? 300_001 : 30_001);
        const saved = f.journal.selected();
        expect(saved?.staged).toBe(phase === "启动");
        expect(saved?.running).toBe(false);
        expect(f.ledger.status()).toMatchObject({ stopped: "manual", pendingRun: task().run, rounds: 1 });
      } finally {
        statement.mockRestore();
        monotonic.mockRestore();
      }
    }
  );
  it.each(["准备超时", "准备换件", "登记换件"])(
    "内部交付前%s，原件或许可不符时不得越过本次检查",
    async (fault) => {
      const f = lab();
      f.dispatch();
      await f.stage();
      const now = performance.now.bind(performance);
      let offset = 0;
      const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
      const measure = f.host.measure.bind(f.host);
      let delivered = false;
      let injected = false;
      function deliver(fence: { check(): void }) {
        injected = true;
        if (fault === "准备超时") offset = 300_001;
        else f.host.measure = () => measure(task(0, 2).candidate);
        fence.check();
        delivered = true;
      }
      const prepare = f.host.prepare.bind(f.host);
      const launch = f.host.launch.bind(f.host);
      try {
        f.host.prepare = (input, fence) => {
          if (fault !== "登记换件") deliver(fence);
          return prepare(input, fence);
        };
        f.host.launch = async (input, fence) => {
          await launch(input, fence);
          if (fault === "登记换件") deliver(fence);
        };
        await expect(f.start()).rejects.toThrow();
        expect(injected).toBe(true);
        expect(delivered).toBe(false);
        expect(f.journal.selected()?.running).toBe(false);
        expect(f.ledger.status()).toMatchObject({ stopped: "manual", pendingRun: task().run, rounds: 1 });
      } finally {
        monotonic.mockRestore();
      }
    }
  );
  it("等待就绪耗尽原许可，迟到答复不得记为运行中或签回成功", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const launch = f.host.launch.bind(f.host);
    const original = performance.now.bind(performance);
    let offset = 0;
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => original() + offset);
    try {
      f.host.launch = async (...args) => {
        await launch(...args);
        offset = 300_001;
      };
      await expect(f.start()).rejects.toThrow();
      expect(f.trace).toEqual(["prepare", "launch", "contain"]);
      expect(f.journal.selected()?.running).toBe(false);
      expect(f.ledger.lookup(task().run)?.outcome).toBeNull();
    } finally {
      monotonic.mockRestore();
    }
  });
  it("启动就绪回包前换件，不把运行中记入日志，停止并保留原号", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const launch = f.host.launch.bind(f.host);
    const measure = f.host.measure.bind(f.host);
    f.host.launch = async (...args) => {
      await launch(...args);
      f.host.measure = () => measure(task(0, 2).candidate);
    };
    await expect(f.start()).rejects.toThrow();
    expect(f.trace).toEqual(["prepare", "launch", "contain"]);
    expect(f.journal.selected()?.running).toBe(false);
    expect(f.ledger.status()).toMatchObject({ rounds: 1, pendingRun: task().run });
  });
  it("只替换已封存的工作台原件，清单本身未动，仍阻止建库", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const read = f.host.measure.bind(f.host);
    f.host.measure = (candidate) => ({
      ...read(candidate),
      openWorkbench: () => openSync(join(f.base, "web2"), "r")
    });
    await expect(f.start()).rejects.toThrow();
    expect(f.trace).toEqual(["contain"]);
    expect(f.ledger.status().rounds).toBe(1);
  });
  it("控制端卡在签名确认时停止能解除等待，迟到的确认不能选版", async () => {
    const f = lab();
    f.dispatch();
    const waiting = latch(),
      ready = latch();
    let interrupted = false;
    const request = f.service.stage(f.raw("stage"), async (nonce, writer, signal) => {
      const result = await f.confirm("stage")(nonce, writer, signal);
      signal.addEventListener(
        "abort",
        () => {
          interrupted = true;
        },
        { once: true }
      );
      ready.resolve();
      await waiting.promise;
      return result;
    });
    await ready.promise;
    f.service.reserve(f.raw("stop"));
    try {
      await expect(request).rejects.toThrow();
      expect(interrupted).toBe(true);
    } finally {
      waiting.resolve();
    }
    expect(f.journal.selected()).toBeUndefined();
    expect(f.trace).toEqual(["contain"]);
  });
  it("控制端在建库后停调度，启动须有新的许可，已建资源保留", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const prepare = f.host.prepare.bind(f.host);
    f.host.prepare = async (...args) => {
      const job = await prepare(...args);
      f.queue.stop();
      return job;
    };
    await expect(f.start()).rejects.toThrow();
    expect(f.trace).toEqual(["prepare", "contain"]);
    expect(f.ledger.status().pendingRun).toBe(task().run);
  });
  it("登记和禁用归档一起倒退到空状态时按上一轮封存记录阻止新批", async () => {
    const f = lab();
    const original = structuredClone(f.host.read());
    await f.begin();
    await f.finish();
    f.advance(task(1, 2));
    f.host.read = () => original;
    expect(() => f.service.reserve(f.raw("open"))).toThrow();
    expect(f.ledger.status().batches).toBe(1);
  });
  it("归档后禁用行被替换且条数不变，删卷前必须发现", async () => {
    const f = lab();
    await f.begin();
    await f.retire();
    f.host.disabledRows = () =>
      Promise.resolve(f.rows.map((r) => ({ ...r, disabled: "2026-12-01T11:22:33.123457Z" })));
    await expect(f.collect()).rejects.toThrow();
    expect(f.trace).not.toContain("release");
  });
  it("本端清退后旧归档丢失，不能凭已收两份签名提前放行下一批", async () => {
    const f = lab();
    await f.begin();
    await f.retire();
    const writer = await f.collect();
    const current = f.host.read();
    f.host.read = () => ({ ...current, history: undefined });
    expect(() => f.service.finish(f.raw("collect"), { writer, desktop: f.peer() })).toThrow();
    expect(f.ledger.status().pendingRun).toBe(task().run);
  });
  it("已领取启动但真正执行器仍在准备，退役指令不能先移除设备", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const started = latch();
    const resume = latch();
    f.host.launch = () => {
      started.resolve();
      return resume.promise;
    };
    const running = f.start();
    await started.promise;
    f.update(f.devices());
    try {
      await expect(f.retire()).rejects.toThrow();
      expect(f.trace).not.toContain("remove");
    } finally {
      resume.resolve();
      await running.catch(() => undefined);
    }
  });
  it("两次签名换版都需已预扣、已派发、对端选中和实际文件，重投不重复建库或退役", async () => {
    const f = lab();
    const debit = f.dispatch();
    expect(f.service.reserve(f.raw("reserve")).fresh).toBe(false);
    const selected = await f.stage();
    const stageOp = verifyLabOperation(policy, f.raw("stage"));
    expect(verifyLabReceipt(policy, "writer", selected.proof, stageOp)).toMatchObject({
      result: "done",
      evidence: task().candidate
    });
    expect((await f.stage()).fresh).toBe(false);
    await expect(
      f.service.start(f.raw("start"), f.raw("stage"), debit.proof, f.confirm("start"))
    ).rejects.toThrow();
    expect((await f.start()).fresh).toBe(true);
    expect((await f.start()).fresh).toBe(false);
    f.update(f.devices());
    const retired = await f.retire();
    expect(await f.retire()).toEqual(retired);
    const writer = await f.collect();
    expect(await f.collect()).toEqual(writer);
    const proof = { writer, desktop: f.peer() };
    expect(f.service.finish(f.raw("collect"), proof).retired).toBe(2);
    expect(f.service.finish(f.raw("collect"), proof).retired).toBe(2);
    expect(f.trace).toEqual(["prepare", "launch", "freeze", "remove", "remove", "archive", "release"]);
    expect(f.ledger.status()).toMatchObject({
      pendingRun: null,
      activeBatch: null,
      rounds: 1,
      batches: 1,
      stopped: null
    });
    const bytes = readFileSync(join(f.base, "lab-ledger", "usage.sqlite"));
    for (const value of [hostKey, uuid(9001), uuid(9002), uuid(1), "ssh-ed25519", selected.proof.signature])
      expect(bytes.includes(Buffer.from(value))).toBe(false);
  });
  it("已准备未派发、同号换包、失联的控制端均不能开工", async () => {
    const f = lab();
    f.prepare();
    await expect(f.stage()).rejects.toThrow();
    expect(() => f.service.reserve(task(0, 2).raw("reserve"))).toThrow();
    expect(f.journal.selected()).toBeUndefined();
    expect(f.ledger.status()).toMatchObject({ rounds: 1, pendingRun: task().run });
    expect(f.trace).toEqual([]);
  });
  it("另一端的签名只有同一请求的 stage done 和同一候选有效", async () => {
    const f = lab();
    f.dispatch();
    const own = await f.stage();
    const req = task();
    for (const receipt of [
      req.desktop("start"),
      req.desktop("stage", req.candidate, "hold"),
      req.desktop("stage", digest("other")),
      task(1).desktop("stage"),
      task(0, 2).desktop("stage"),
      own.proof
    ]) {
      await expect(
        f.service.start(f.raw("start"), f.raw("stage"), receipt, f.confirm("start"))
      ).rejects.toThrow();
    }
    expect(f.trace).toEqual([]);
    expect((await f.start()).fresh).toBe(true);
  });
  it("已签名而实际锁文件、工具链、迁移、包、适配器或工作台不符均拒绝预扣", () => {
    const f = lab();
    for (const role of ["native", "cross"] as const) {
      for (const field of [
        "lock",
        "migrations",
        "adapter",
        "commit",
        "version",
        "repository",
        "package",
        "tools",
        "workbench"
      ]) {
        const measured = structuredClone(task().release);
        const item = measured[role];
        const target = field in item.source ? item.source : item;
        Object.assign(target, { [field]: digest("not installed") });
        const openWorkbench = vi.fn(() => openSync(join(f.base, "web1"), "r"));
        f.host.measure = () => ({ ...measured, openWorkbench });
        expect(() => f.service.reserve(f.raw("open"))).toThrow();
        expect(openWorkbench).not.toHaveBeenCalled();
      }
    }
    expect(f.ledger.status().batches).toBe(0);
  });
  it("身份、权限、引擎隔离、停止状态及残留独立复核，失效不预扣", () => {
    const f = lab();
    const site = f.host.site.bind(f.host);
    for (const patch of [
      { instance: randomUUID() },
      { address: "192.0.2.1" },
      { hostKey: digest("other") },
      { manager: digest("other") },
      { runner: digest("other") },
      { isolated: false },
      { stopped: true },
      { stopped: undefined },
      { service: { ...f.site.service, uid: 0 } },
      { service: { ...f.site.service, shell: "/bin/bash" } }
    ]) {
      f.host.site = () => Object.assign(structuredClone(f.site), patch);
      expect(() => f.service.reserve(f.raw("open"))).toThrow();
    }
    f.host.site = site;
    f.state.idle = false;
    expect(() => f.service.reserve(f.raw("open"))).toThrow();
    f.state.idle = true;
    f.update(f.devices());
    expect(() => f.service.reserve(f.raw("open"))).toThrow();
    expect(f.ledger.status().batches).toBe(0);
  });
  it("两实例并发启动恰好一个取得执行意图，另一实例不得重复建库", async () => {
    const f = lab();
    f.dispatch();
    await f.stage();
    const both = await Promise.all([
      f.start(),
      f.create().start(f.raw("start"), f.raw("stage"), task().desktop("stage"), f.confirm("start"))
    ]);
    expect(both.map((r) => r.fresh).sort()).toEqual([false, true]);
    expect(f.trace).toEqual(["prepare", "launch"]);
  });
  it.each(["stop", "time", "lost", "boot"] as const)("已派发后复核期间 %s 不得启动", async (fault) => {
    const f = lab();
    f.dispatch();
    await f.stage();
    await expect(
      f.service.start(f.raw("start"), f.raw("stage"), task().desktop("stage"), async (...args) => {
        const valid = await f.confirm("start")(...args);
        if (fault === "stop") f.service.reserve(f.raw("stop"));
        if (fault === "time") f.time.uptimeMs = 8 * 3600000;
        if (fault === "lost") return { ...valid, remainingMs: valid.remainingMs - 1 };
        if (fault === "boot") f.time.bootId = randomUUID();
        return valid;
      })
    ).rejects.toThrow();
    expect(f.trace).not.toContain("prepare");
    expect(f.trace).not.toContain("launch");
    expect(f.ledger.status().rounds).toBe(1);
  });
  it("运行中重启关闭旧批，未明结果只保留现场，不执行退役或删卷", async () => {
    const f = lab();
    await f.begin();
    expect(f.create().restart()).toMatchObject({ stopped: "restart", pendingRun: task().run, rounds: 1 });
    await expect(f.retire()).rejects.toThrow();
    expect(f.trace).toEqual(["prepare", "launch", "contain"]);
    const read = f.raw("query");
    expect(
      verifyLabReceipt(policy, "writer", f.service.reserve(read).proof, verifyLabOperation(policy, read))
        .result
    ).toBe("hold");
  });
  it.each(["stop", "pending", "expired", "foreign", "missing", "ownership", "intent"] as const)(
    "清理前 %s 证据不足时不移除、不继续登记或销毁本轮库",
    async (fault) => {
      const f = lab();
      await f.begin();
      if (fault === "stop") f.state.stopped = false;
      if (fault === "pending") f.state.pending = [uuid(1)];
      if (fault === "expired") f.state.expired = 1;
      if (fault === "foreign") f.update([...f.devices(), paired(3)]);
      if (fault === "missing") f.update([paired(2)]);
      if (fault === "ownership") {
        const proof = f.done();
        for (const b of proof.bindings) b.tenant = randomUUID();
        const freeze = f.host.stopped.bind(f.host);
        f.host.stopped = () => Object.assign({}, freeze(), { completion: proof });
      }
      if (fault === "intent") f.state.unresolved = 1;
      await expect(f.retire()).rejects.toThrow();
      expect(f.trace).toEqual(["prepare", "launch", "freeze", "contain"]);
      expect(f.ledger.status().stopped).not.toBeNull();
    }
  );
  it.each(["lost", "partial", "unchanged", "noarchive", "wrongdb", "after"] as const)(
    "移除或归档 %s 结果不明不自动补做并且保留卷",
    async (fault) => {
      const f = lab();
      await f.begin();
      const remove = f.host.remove.bind(f.host),
        archive = f.host.archive.bind(f.host);
      let reads = 0;
      f.host.remove = async (device, signal) => {
        if (fault === "unchanged") return;
        await remove(device, signal);
        if (fault === "lost") throw Error("断流");
        if (fault === "partial") f.update([]);
      };
      f.host.disabledRows = () =>
        Promise.resolve(fault === "wrongdb" || (fault === "after" && ++reads > 1) ? [] : f.rows);
      if (fault === "noarchive") f.host.archive = () => Promise.resolve();
      await expect(f.retire()).rejects.toThrow();
      f.host.remove = remove;
      f.host.archive = archive;
      const trace = [...f.trace];
      await expect(f.retire()).rejects.toThrow();
      await expect(f.collect()).rejects.toThrow();
      expect(f.trace).toEqual(trace);
      expect(f.trace).not.toContain("release");
      expect(f.trace.at(-1)).toBe("contain");
    }
  );
  it("双方回执和两台退役摘要顺序必须吻合，单边清理不释放运行号", async () => {
    const f = lab();
    await f.begin();
    await f.retire();
    const writer = await f.collect();
    const desktop = f.peer();
    desktop.report.devices.reverse();
    desktop.receipt = task().desktop("collect", cleanupHash("desktop", desktop.report));
    expect(() => f.service.finish(f.raw("collect"), { writer, desktop })).toThrow();
    expect(f.ledger.status().pendingRun).toBe(task().run);
    expect(() => f.service.reserve(task(1, 2).raw("open"))).toThrow();
    expect(f.ledger.status().rounds).toBe(1);
  });
  // 六轮连续提交及各轮之间的检查点共用真实磁盘。只给 Windows 测试进程的
  // 整组落盘留余量，各次写入仍使用受管端原有时限及同一条模拟时钟。
  it(
    "前一轮已应用的禁用归档和原始微秒保留，换批复核两次换版及旧回执迟到",
    async () => {
      const f = lab();
      const versions = [1, 2, 2, 2, 2, 3];
      let old: Awaited<ReturnType<typeof f.finish>> | undefined;
      for (const [i, version] of versions.entries()) {
        f.advance(task(i, version));
        await f.begin();
        if (old) f.service.finish(task().raw("collect"), old);
        expect(f.ledger.status().pendingRun).toBe(task(i, version).run);
        const proof = await f.finish();
        old ??= proof;
        expect(f.host.read().history?.rows).toEqual(f.rows);
        expect(f.rows.length).toBe((i + 1) * 2);
        expect(f.queue.inspect().completed).toBe(i + 1);
      }
      expect(f.ledger.status()).toMatchObject({ batches: 3, rounds: 6, stopped: null });
      expect(f.journal.selected()?.candidate).toBe(task(5, 3).candidate);
    },
    process.platform === "win32" ? 45000 : 15000
  );
});

it.each(["disconnect", "deadline", "after-first"] as const)(
  "退役单清单 %s，持锁前失去许可保留现场，已移除第一台则由原持锁者收尾",
  async (mode) => {
    const f = lab();
    await f.begin();
    const request = f.raw("retire");
    const link = new AbortController();
    const original = f.host.exclusive.bind(f.host);
    const remove = f.host.remove.bind(f.host);
    const now = performance.now();
    const tick = vi.spyOn(performance, "now").mockReturnValue(now);
    f.host.exclusive = (work) => {
      if (mode === "disconnect") link.abort();
      if (mode === "deadline") tick.mockReturnValue(now + 30_000);
      return original(work);
    };
    f.host.remove = async (id, signal) => {
      await remove(id, signal);
      if (mode === "after-first") link.abort();
    };
    try {
      await expect(dispatchEntry(request, f.service, () => policy, link.signal)).rejects.toThrow();
    } finally {
      tick.mockRestore();
    }
    if (mode === "after-first") {
      const saved = await f.retire();
      expect(verifyLabReceipt(policy, "writer", saved, verifyLabOperation(policy, request)).result).toBe(
        "done"
      );
      expect(f.trace).toEqual(["prepare", "launch", "freeze", "remove", "remove", "archive"]);
      expect(f.host.read().registry.devices).toHaveLength(0);
      expect(f.ledger.status().stopped).toBeNull();
    } else {
      await expect(f.retire()).rejects.toThrow();
      expect(f.trace).toEqual(["prepare", "launch", "freeze", "contain"]);
      expect(f.host.read().registry.devices).toHaveLength(2);
      expect(f.ledger.status().stopped).not.toBeNull();
    }
    expect(f.trace).not.toContain("release");
  }
);
