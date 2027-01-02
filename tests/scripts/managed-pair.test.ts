/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合独立账本、双包目录和两端签名，核对交叉放行、停止与同号清退。
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type * as Files from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { desktopRecovery, restorePair } from "../../scripts/cross-machine/managed-recovery.ts";
import { openLabStore } from "../../scripts/cross-machine/lab-storage.ts";
import * as retainedFiles from "../../scripts/cross-machine/desktop-retained.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { deviceRegistry, sshFingerprint } from "../../packages/core/src/services/cli-device.ts";
import { digest, packageFor } from "../../scripts/native/package.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";
import { removalPlan } from "../../scripts/remote/remove.ts";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { writerAddress, writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  candidateId,
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction,
  type SignedLabRecord
} from "../../scripts/cross-machine/lab-admission.ts";
import { initializeDesktopClaims } from "../../scripts/cross-machine/lab-desktop.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { initializeSoakQueue, SoakQueue } from "../../scripts/cross-machine/lab-controller.ts";
import { confirmRound, runControllerRound } from "../../scripts/cross-machine/controller-round.ts";
import { runControllerSchedule } from "../../scripts/cross-machine/controller-schedule.ts";
import {
  checkDesktop,
  desktopPreflight,
  frameProbe,
  preflightReply
} from "../../scripts/cross-machine/desktop-preflight.ts";
import { controllerWriter, type WriterLink } from "../../scripts/cross-machine/controller-writer.ts";
import { dispatchEntry } from "../../scripts/cross-machine/managed-service-entry-envelope.ts";
import { ledgerSnapshotReader } from "../../scripts/cross-machine/managed-service-wire-status.ts";
import { writerDrivers } from "../../scripts/cross-machine/managed-service-round.ts";
import {
  controllerAnswer,
  type WritePhase,
  writeQuestion,
  decodeWire,
  encodeWire,
  header,
  wireRequest
} from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { collectDesktop } from "../../scripts/cross-machine/managed-desktop-collection.ts";
import {
  collectManagedTasks,
  startManagedTasks,
  type ManagedTasks
} from "../../scripts/cross-machine/managed-dispatch.ts";
import { desktopTask } from "../../scripts/cross-machine/managed-task.ts";
import { readdirSync, rmdirSync } from "node:fs";
import {
  stageDesktop,
  startDesktop,
  readDesktopStage,
  type DesktopManager
} from "../../scripts/cross-machine/managed-desktop.ts";
import {
  initializeManagedWriter,
  ManagedWriter,
  type WriterHost
} from "../../scripts/cross-machine/managed-writer.ts";
import { writerCapacity } from "../../scripts/cross-machine/managed-writer-capacity.ts";
import { parseHistory, verifyRetention } from "../../scripts/cross-machine/removal-history.ts";

// 只替换 E01 的主机公钥样本，实际实例约束与角色签名仍由原实现核对。
const hostKey = vi.hoisted(() => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "Z".repeat(42));
vi.mock("../../scripts/cross-machine/dedicated.ts", async (load) => {
  const d = await load<typeof Dedicated>();
  const { inventory } = await import("../../scripts/cross-machine/lab.ts");
  const { digest } = await import("../../scripts/native/package.ts");
  return {
    ...d,
    dedicatedSlot: inventory.refine(
      (s) =>
        s.hostKey === digest(hostKey) &&
        d.dedicatedSlot.safeParse({
          ...s,
          hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51"
        }).success
    )
  };
});

const win = packageFor("win32"),
  version = "1.5.15";
const run = "1".repeat(24),
  binding = { generation: 1, campaign: "2".repeat(24) };
const key = () => generateKeyPairSync("ed25519");
const keys = { native: key(), cross: key(), writer: key(), desktop: key(), controller: key() };
const managers = {
  writerManager: digest("wm"),
  writerRunner: digest("wr"),
  desktopManager: digest("dm"),
  desktopRunner: digest("dr")
};
const local = labPolicy.parse({
  ...binding,
  ...managers,
  enabled: true,
  revoked: [],
  writerUid: 1001,
  windowsA: "S-1-5-21-1-2-3-1002",
  windowsB: "S-1-5-21-1-2-3-1003",
  keys: Object.fromEntries(
    Object.entries(keys).map(([role, k]) => [
      role,
      k.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
    ])
  )
});

function image(dir: string, build: string) {
  const root = join(dir, build);
  mkdirSync(root);
  function write(name: string, body: string) {
    writeFileSync(join(root, name), body, { flag: "wx" });
    return digest(body);
  }
  const files = Object.fromEntries(
    win.files.filter((name) => name !== "maestro-use.lock").map((name) => [name, write(name, build + name)])
  );
  const manifest = write(
    "manifest.json",
    JSON.stringify({ version, files, platform: "win32", protocol: 2, arch: "x64" })
  );
  return digest(write(win.setup, build) + ":" + manifest);
}

function candidate(root: string, id = run, commit = "a".repeat(40)) {
  const incoming = join(root, "incoming");
  mkdirSync(incoming);
  const temp = join(root, "input");
  mkdirSync(temp);
  const packages = { windows: image(temp, "windows"), linux: image(temp, "linux") };
  const source = {
    repository: "lyty1997/Narrative-Maestro",
    version,
    commit,
    lock: digest("lock"),
    migrations: digest("59"),
    adapter: digest("one")
  } as const;
  const release = {
    native: { source, package: packages.windows, tools: digest("163") },
    cross: { source, package: packages.linux, tools: digest("162"), workbench: digest("web") }
  };
  const native = signLabRecord("native", { ...binding, ...release.native }, keys.native.privateKey);
  const cross = signLabRecord("cross", { ...binding, ...release.cross }, keys.cross.privateKey);
  const windows = { user: "nm-lab-a", instance: "35d23f71-14f3-4621-a6ff-ec6451273084" };
  const slot = {
    slot: id,
    version,
    packages,
    writer: writerAddress,
    linux: { user: "nm-lab-writer", instance: writerInstance },
    windows,
    windowsB: { ...windows, user: "nm-lab-b" },
    hostKey: digest(hostKey)
  };
  const claim = {
    ...binding,
    ...managers,
    slot,
    nativeProof: proofHash(native),
    crossProof: proofHash(cross),
    run: id,
    batch: "3".repeat(24),
    scenario: "workbench",
    build: "windows",
    round: 1
  } as const;
  const controller = signLabRecord("controller", claim, keys.controller.privateKey);
  const command = (action: LabAction) =>
    Buffer.from(
      JSON.stringify({
        native,
        cross,
        controller,
        command: signLabRecord(
          "command",
          { ...binding, run: id, action, request: proofHash(controller) },
          keys.controller.privateKey
        )
      })
    );
  const path = join(incoming, candidateId(claim));
  renameSync(temp, path);
  return { release, slot, command, path };
}

const uuid = (n: number) => "0195aaf0-0192-7000-8000-" + n.toString().padStart(12, "0");
function subject(i: number) {
  const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + String(i).padStart(42, "A");
  const entries = (["codex", "antigravity", "claude_code", "external_agent"] as const).map(
    (assistant, k) => ({ entryId: uuid(i * 10 + k), assistant })
  );
  const request_id = uuid(100 + i),
    deviceId = uuid(i);
  const request =
    JSON.stringify({
      v: 2,
      request_id,
      ssh_public_key: pub,
      device_name: "合成",
      entries: entries.map((e) => ({ entry_id: e.entryId, assistant: e.assistant }))
    }) + "\r\n";
  const answer = JSON.stringify({
    v: 2,
    request_id,
    request_sha256: digest(request),
    device_id: deviceId,
    host: writerAddress,
    port: 22,
    account: "nm-writer",
    host_key: hostKey,
    writer_name: "合成"
  });
  return {
    line: authorizedKey(pub),
    device: { deviceId, fingerprint: sshFingerprint(pub), entries, enrollment: { request, answer } }
  };
}

// 远端进程和登记仅用合成状态。归档原件按固定顺序核对，Linux 文件持久性由写作机专测负责。
function machine(base: string, input: ReturnType<typeof candidate>) {
  const actors = { a: subject(1), b: subject(2) };
  const who = () => ({ account: randomUUID(), tenant: randomUUID() });
  const job = {
    run,
    a: who(),
    b: who(),
    pack: { build: "windows", round: 1, sha256: input.slot.packages.windows }
  };
  const bindings = (["a", "b"] as const).map((actor) => ({
    actor,
    ...job[actor],
    proof: {
      id: actors[actor].device.deviceId,
      request: digest(actors[actor].device.enrollment.request),
      pack: job.pack
    }
  }));
  const rows: { deviceId: string; fingerprint: string; created: string; disabled: string }[] = [];
  let history: ReturnType<typeof parseHistory> | undefined;
  let registry = deviceRegistry(JSON.stringify({ transportUid: 1002, devices: [] }));
  let lines = "",
    idle = true;
  const trace: string[] = [];
  let hook: { phase: string; action: () => void } | undefined;
  function after(phase: string, action: () => void) {
    hook = { phase, action };
  }
  function record(phase: string) {
    trace.push(phase);
    if (phase === hook?.phase) hook.action();
  }
  const file = join(base, "web");
  writeFileSync(file, "web", { mode: 0o400, flag: "wx" });
  const host: WriterHost = {
    capacity: writerCapacity,
    site: () => ({
      local,
      instance: writerInstance,
      address: writerAddress,
      hostKey: digest(hostKey),
      manager: local.writerManager,
      runner: local.writerRunner,
      isolated: true,
      stopped: false,
      service: {
        uid: 1001,
        gid: 1001,
        name: "nm-lab-writer",
        shell: "/usr/sbin/nologin",
        dir: "/home/nm-lab-writer"
      }
    }),
    idle: () => idle,
    measure: () => ({ ...input.release, openWorkbench: () => openSync(file, "r") }),
    exclusive: (fn) => fn(),
    read: () => ({
      registry,
      keys: lines,
      hostKey,
      port: 22,
      history,
      pending: [],
      disabled: [],
      expired: 0
    }),
    prepare: () => {
      idle = false;
      record("prepare");
      return Promise.resolve(job);
    },
    launch: () => {
      record("launch");
      return Promise.resolve();
    },
    freeze: () => {
      record("freeze");
      return Promise.resolve();
    },
    stopped: () => ({
      job,
      completion: { run, bindings, stopped: true },
      a: true,
      b: true,
      drivers: 0,
      unresolved: 0
    }),
    remove: (id) => {
      const plan = removalPlan(registry, id, lines);
      registry = plan.after;
      lines = plan.remaining;
      const removed = registry.removed?.at(-1);
      if (!removed) throw Error("缺少本轮退役");
      const stamp = "2026-12-01T11:22:33.123456Z";
      rows.push({ deviceId: id, fingerprint: removed.fingerprint, created: stamp, disabled: stamp });
      record("remove");
      return Promise.resolve();
    },
    disabledRows: () => Promise.resolve(rows),
    archive: (data, expected) => {
      const body = { machine: writerInstance, run, rows: verifyRetention(history, data, expected) };
      history = parseHistory(
        JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) }),
        writerInstance
      );
      record("archive");
      return Promise.resolve();
    },
    audit: () => ({ run, production: true, workbench: true, charged: 0, unresolved: 0 }),
    release: () => {
      idle = true;
      record("release");
      return Promise.resolve();
    },
    contain: () => {
      record("stop");
    }
  };
  function connect() {
    // 故意先登记乙。双方的证据必须按甲乙身份归位，不能按本机文件顺序生成。
    registry = deviceRegistry(JSON.stringify({ ...registry, devices: [actors.b.device, actors.a.device] }));
    lines = actors.b.line + actors.a.line;
  }
  return { host, after, trace, connect, devices: [1, 2].map((i) => digest(run + ":" + uuid(i))) };
}

function emptyPair() {
  const root = mkdtempSync(join(tmpdir(), "nm-pair-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const base = join(root, "desktop");
  mkdirSync(base, { mode: 0o700 });
  mkdirSync(join(base, "runs"));
  const input = candidate(base);
  const { command, slot } = input;
  const { host, ...effects } = machine(root, input);
  const bootId = randomUUID();
  const clock = () => ({ bootId, uptimeMs: 1 });
  const monitor = { clock: run, elapsedMs: 1, healthy: true, humanActions: 0 };
  initializeManagedWriter(root, local);
  initializeDesktopClaims(base, local);
  const writer = new ManagedWriter(root, host, keys.writer.privateKey, clock);
  writer.restart();
  const ledger = new LabLedger(root, binding.generation, clock);
  const control = join(root, "controller");
  mkdirSync(control, { mode: 0o700 });
  return { root, control, base, slot, command, writer, ledger, host, effects, input, monitor };
}
function coldController(fault: string) {
  const f = emptyPair();
  const { writer, ledger, host, command, monitor, control, base, slot, effects } = f;
  const other = fault === "stop-diverged" ? emptyPair().writer : undefined;
  const parent = new AbortController();
  const { signal } = parent;
  let signalAccepted!: () => void;
  const accepted = new Promise<void>((resolve) => {
    signalAccepted = resolve;
  });
  const policy = () => local;
  if (fault === "halted-stage") {
    // 固定服务真实的停用位。清单签回后中止驱动，停用后不能再用普通快照代签回读。
    const drivers = writerDrivers(
      { ...host, drain: vi.fn(), removed: vi.fn(), awaitCompletion: vi.fn().mockResolvedValue(undefined) },
      {
        signal,
        pins: { gate: "gate", hostKey: "host" },
        check: vi.fn(),
        idle: vi.fn(),
        halted: () => false,
        hold: vi.fn()
      }
    );
    const identity = host.site.bind(host);
    host.site = () => ({ ...identity(), stopped: drivers.halted() });
    host.contain = () => {
      drivers.contain();
    };
  }
  const snapshot = ledgerSnapshotReader(() => host.site(), ledger, keys.writer.privateKey);
  // 安装和写作机准备并行，只有写作机实际进入 launch 才能发生设备登记。
  effects.after("launch", effects.connect);
  const log: string[] = [];
  let old: Buffer | undefined;
  const receiptPath = (stage: string) => join(control, "lab-controller", run + "." + stage);
  let started = false;
  // 业务夹具用本机假数据。账本、命令和所有回执走原签名及字节序列化，控制端不接收来宾对象。
  const link: WriterLink = {
    bytes: 3,
    async exchange(frame, abort, answer) {
      if (!frame.subarray(0, header.length).equals(header)) {
        const { action } = verifyLabOperation(local, frame);
        log.push(action);
        if (["stop", "open", "reserve"].includes(action)) throw Error("旧写入口");
        const result = await dispatchEntry(frame, writer, policy, abort);
        if (fault === "capacity-warning" && action === "check")
          return Buffer.from(
            JSON.stringify({
              sizes: { registry: 838861, keys: 0, archive: 1677722, rows: 2 },
              warnings: ["registry", "archive"]
            })
          );
        if (fault === "cancel-" + action) reopen().stop();
        return result;
      }
      const packet = decodeWire(frame, wireRequest);
      const raw = Buffer.from(JSON.stringify(packet.raw));
      const before = (phase: WritePhase) =>
        writer.beforeWrite(
          raw,
          phase,
          (nonce, writer) => {
            if (!answer) throw Error("missing confirm");
            return Promise.resolve(
              decodeWire(answer(encodeWire({ phase, nonce, writer })), controllerAnswer)
            );
          },
          abort
        );
      if (packet.op === "check" && verifyLabOperation(local, raw).action !== "check") {
        log.push("challenge");
        const nonce = fault === "other-nonce" ? digest("previous") : packet.nonce;
        return encodeWire(writer.check(raw, nonce));
      }
      log.push(packet.op === "check" ? "snapshot" : packet.op);
      switch (packet.op) {
        case "check": {
          const current = encodeWire(snapshot(raw, packet.nonce));
          if (fault === "replay" && old) return old;
          old = current;
          return current;
        }
        case "supply": {
          if (fault === "lost-supply") throw Error("lost");
          (await before("receive"))();
          (await before("publish"))();
          return encodeWire({ fresh: true, candidate: candidateId(verifyLabOperation(local, raw).claim) });
        }
        case "stop": {
          if (fault === "stop-unreachable") throw Error("offline");
          // 旧回执只替换一次性挑战，原号、账本、轮次和签名身份全部保持不变。
          const reply = writer.stopReceipt(raw, fault === "stop-old" ? digest("previous") : packet.nonce);
          if (other) return encodeWire(other.stopReceipt(raw, packet.nonce));
          if (fault === "stop-lost") throw Error("lost");
          if (fault === "stop-closed") return Buffer.alloc(0);
          return encodeWire(reply);
        }
        case "open":
        case "reserve": {
          const check = await before(packet.op);
          const result = writer.reserve(raw, check);
          if (fault === "cancel-" + packet.op) reopen().stop();
          if (fault === "lost-reserve" && packet.op === "reserve") throw Error("lost");
          if (fault === "lost-save" && packet.op === "reserve")
            writeFileSync(receiptPath("reserve"), "incomplete");
          return encodeWire(result);
        }
        case "stage":
        case "start": {
          const ask: Parameters<ManagedWriter["stage"]>[1] = (nonce, value) => {
            if (!answer) throw Error("missing confirm");
            return Promise.resolve(
              decodeWire(answer(encodeWire({ nonce, writer: value })), controllerAnswer)
            );
          };
          if (packet.op === "stage") {
            const proof = await writer.stage(raw, ask);
            if (fault === "writer-stage-lost" || fault === "halted-stage") throw Error("lost");
            return encodeWire(proof);
          }
          // 如果控制端等到写作机返回才启动桌面，写作机就不可能等到安装完成。
          await Promise.resolve();
          if (!started) throw Error("waiting for Windows");
          const response = await writer.start(
            raw,
            Buffer.from(JSON.stringify(packet.stage)),
            packet.desktop,
            ask
          );
          signalAccepted();
          if (fault === "lost-start") throw Error("lost");
          if (fault === "cancelled") parent.abort();
          return encodeWire(response);
        }
        case "finish": {
          const result = writer.finish(raw, packet.evidence);
          if (fault === "lost-finish") throw Error("lost");
          return encodeWire(result);
        }
      }
    }
  };
  function reopen() {
    return new SoakQueue(control, policy, () => monitor);
  }
  const key = keys.controller.privateKey;
  const client = (raw: Uint8Array, queue: SoakQueue): DesktopManager => ({
    key: keys.desktop.privateKey,
    base,
    privateDir: base,
    observe: () => ({
      local,
      observed: {
        manager: local.desktopManager,
        runner: local.desktopRunner,
        windowsA: local.windowsA,
        windowsB: local.windowsB,
        stopped: false,
        checkpoint: ledger.status().checkpoint,
        pack: slot.packages.windows
      }
    }),
    refresh: (nonce) => {
      const current = writer.check(raw, nonce);
      return { writer: current, controller: queue.confirm(raw, nonce, current, key) };
    }
  });
  function dispatch(queue: SoakQueue): Parameters<typeof runControllerRound>[0] {
    return {
      policy,
      queue,
      command,
      signal,
      key,
      writer: link,
      desktop: {
        preflight: (active, raw, nonce) => {
          active.throwIfAborted();
          log.push("windows-check");
          let reads = 0;
          const receipt = desktopPreflight(
            {
              key: keys.desktop.privateKey,
              policy: () => ({ ...local, enabled: fault !== "授权撤销" || reads === 0 }),
              observe: () => ({
                instance: slot.windows.instance,
                manager: local.desktopManager,
                runner: local.desktopRunner,
                windowsA: local.windowsA,
                windowsB: local.windowsB,
                permissions: ++reads === 1 || fault !== "归属变化",
                stopped: false,
                clean: fault !== "unready"
              }),
              tasks: { idle: (user) => fault !== "任务忙" || user === "nm-lab-a" }
            },
            raw,
            fault === "旧随机数" ? digest(nonce) : nonce
          );
          return Promise.resolve(fault === "错误签名" ? { ...receipt, signature: "a".repeat(86) } : receipt);
        },
        stage: async (input, active, confirm) => {
          log.push("windows-stage");
          const nonce = digest(randomUUID());
          if (fault !== "no-confirm") await confirm(nonce);
          if (fault === "reuse") await expect(confirm(nonce)).rejects.toThrow();
          expect(readFileSync(receiptPath("reserve"), "utf8")).toEqual(
            JSON.stringify({ fresh: true, proof: input.reserved })
          );
          const proof = stageDesktop(client(input.stage, queue), input, "sealed");
          if (fault === "desktop-stage-lost") throw Error("lost");
          if (fault === "desktop-stage-stop") {
            reopen().stop();
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5000);
              active.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true }
              );
            });
            await new Promise((resolve) => setTimeout(resolve, 40));
            log.push("stage-exit");
          }
          return fault === "wrong-stage" ? input.reserved : proof;
        },
        start: async (input, active, confirm) => {
          log.push("windows-start");
          started = true;
          await confirm(digest(randomUUID()));
          const result = startDesktop(client(input.start, queue), input, input.start, input.staged, vi.fn());
          if (
            fault.startsWith("stop-") ||
            ["desktop-failed", "queue-stop", "lost-start", "cancelled"].includes(fault)
          ) {
            await accepted;
            if (fault === "queue-stop") reopen().stop();
            if (["queue-stop", "lost-start", "cancelled"].includes(fault)) {
              await new Promise<void>((resolve) => {
                if (active.aborted) resolve();
                else
                  active.addEventListener(
                    "abort",
                    () => {
                      resolve();
                    },
                    { once: true }
                  );
              });
              // 收到取消与桌面监听者真正退出是两个时刻。
              await new Promise((resolve) => setTimeout(resolve, 75));
              log.push("desktop-exit");
            }
            throw Error("desktop failed");
          }
          return result;
        },
        collect: async (input) => {
          log.push("windows-clean");
          monitor.elapsedMs++;
          const root = join(base, "runs", run);
          const job = { run, build: "windows", round: 1 };
          const status = { ...job, devices: effects.devices, drivers: 0, unresolved: 0 };
          for (const [i, key] of (["a", "b"] as const).entries()) {
            const dir = join(root, "nm-lab-" + key);
            mkdirSync(dir, { recursive: true });
            writeFileSync(
              join(dir, "progress.json"),
              JSON.stringify({ ...job, key, stage: i ? "restored" : "revoked", bound: effects.devices[i] })
            );
            writeFileSync(join(dir, "client.pem"), "fixture");
          }
          for (const name of ["server.pem", "verifier-ms"]) writeFileSync(join(root, name), "fixture");
          const clean = await collectDesktop(client(input.collect, queue), input, {
            stopped: () => ({ ...status, a: "revoked", b: "restored" }),
            result: () => ({ ...status, uninstalled: 2, tasks: 0, remaining: 0 }),
            uninstall: () => Promise.resolve()
          });
          if (fault === "cancel-desktop") reopen().stop();
          if (fault === "finish-file") writeFileSync(receiptPath("finish"), "incomplete", { flag: "wx" });
          return fault === "wrong-clean" ? { ...clean, receipt: input.retired } : clean;
        }
      }
    };
  }
  return {
    signal,
    monitor,
    link,
    log,
    policy,
    command,
    dispatch,
    reopen,
    ledger,
    trace: effects.trace,
    receiptPath,
    init: async () => {
      const first = await controllerWriter(link, policy, signal).status(command("check"));
      initializeSoakQueue(control, local, first, monitor);
    }
  };
}

it("持久调度重开后只读结算原号，不能再次预扣或派发", { timeout: 30000 }, async () => {
  const f = coldController("lost-finish");
  await f.init();
  await expect(runControllerRound(f.dispatch(f.reopen()))).rejects.toThrow("lost");
  const before = f.log.length;
  const queue = f.reopen();
  const pending = queue.inspect().pending;
  const turn = queue.nextTurn.bind(queue);
  const parent = new AbortController();
  vi.spyOn(queue, "nextTurn").mockImplementation(() => {
    const next = turn();
    if (next.waitMs)
      queueMicrotask(() => {
        parent.abort();
      });
    return next;
  });
  const resume = vi.fn((request: string) => {
    expect(request).toBe(pending?.request);
    return new (class {
      readonly policy = f.policy;
      readonly writer = f.link;
      command(action: Parameters<typeof f.command>[0]) {
        return f.command(action);
      }
    })();
  });
  const select = vi.fn(() => f.dispatch(queue));
  await expect(runControllerSchedule(queue, parent.signal, { resume, select })).rejects.toMatchObject({
    name: "AbortError"
  });
  expect(resume).toHaveBeenCalledTimes(1);
  expect(select).not.toHaveBeenCalled();
  expect(queue.inspect().completed).toBe(1);
  expect(f.log.slice(before)).toEqual(["query", "snapshot"]);
  expect(f.ledger.status().rounds).toBe(1);
});

it("持久调度未派发就失联，重开保留原号且不补发", { timeout: 30000 }, async () => {
  const f = coldController("unready");
  await f.init();
  const select = vi.fn(() => f.dispatch(f.reopen()));
  const resume = vi.fn(() => f.dispatch(f.reopen()));
  const start = () => runControllerSchedule(f.reopen(), f.signal, { select, resume });
  await expect(start()).rejects.toThrow();
  const before = f.log.slice();
  expect(await start()).toMatchObject({ status: "pending", pending: { run, started: null } });
  expect(f.log).toEqual(before);
  expect(select).toHaveBeenCalledTimes(1);
  expect(resume).not.toHaveBeenCalled();
  expect(f.ledger.status()).toMatchObject({ rounds: 0, batches: 0 });
});

it("持久调度按首轮派发计时，轮间停止后不再领取", { timeout: 30000 }, async () => {
  const f = coldController("complete");
  await f.init();
  const queue = f.reopen();
  const turn = queue.nextTurn.bind(queue);
  const select = vi.fn(() => f.dispatch(queue));
  const resume = vi.fn(() => f.dispatch(queue));
  const waits: number[] = [];
  vi.spyOn(queue, "nextTurn").mockImplementation(() => {
    const next = turn();
    if (!next.waitMs) return next;
    waits.push(next.waitMs);
    if (waits.length === 1) {
      // 测试时只推进注入的探活计时，保留最后一次等待的零头。
      for (let n = 0; n < 119; n++) {
        f.monitor.elapsedMs += 60000;
        queue.inspect();
      }
    } else f.reopen().stop();
    return { ...next, waitMs: 1 };
  });
  const result = await runControllerSchedule(queue, f.signal, { select, resume });
  expect(result).toMatchObject({ status: "stopped", stop: "manual", completed: 1 });
  expect(waits).toEqual([60000, 59999]);
  expect(select).toHaveBeenCalledTimes(1);
  expect(resume).not.toHaveBeenCalled();
  expect(f.ledger.status().rounds).toBe(1);
});

const { keepDesktop, readRetained } = retainedFiles;
const failure = vi.hoisted(() => ({ stage: false }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Files>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (failure.stage && typeof args[0] === "string" && args[0].endsWith(join("", "stage")))
        throw Error("stage EIO");
      fs.writeFileSync(...args);
    }
  };
});
it("保留物换版写入失败时上一份双包仍可回读", () => {
  const f = emptyPair();
  const other = join(f.base, "replacement");
  mkdirSync(other);
  const next = candidate(other, "9".repeat(24), "b".repeat(40));
  const stage = f.command("stage");
  keepDesktop(f.base, local, stage, f.input.path);
  failure.stage = true;
  try {
    expect(() => {
      keepDesktop(f.base, local, next.command("stage"), next.path);
    }).toThrow("stage EIO");
  } finally {
    failure.stage = false;
  }
  expect(readRetained(f.base, local)).toEqual(stage);
  const normal = emptyPair();
  keepDesktop(normal.base, local, stage, normal.input.path);
  const replacement = next.command("stage");
  keepDesktop(normal.base, local, replacement, next.path);
  expect(readRetained(normal.base, local)).toEqual(replacement);
  for (const pending of ["copying", "retiring"])
    expect(existsSync(join(normal.base, "lab-desktop", pending))).toBe(false);
});
it("桌面预检逐帧核验原号并拒绝截断、串轮和回放", async () => {
  const f = emptyPair();
  const observe = vi.fn(() => ({
    instance: f.slot.windows.instance,
    manager: local.desktopManager,
    runner: local.desktopRunner,
    windowsA: local.windowsA,
    windowsB: local.windowsB,
    permissions: true,
    clean: true,
    stopped: false
  }));
  const host = { key: keys.desktop.privateKey, policy: () => local, observe, tasks: { idle: () => true } };
  const signal = new AbortController().signal;
  const raw = f.command("check");
  let saved: Buffer | undefined;
  const send = frameProbe(
    () => local,
    (_signal, id, frame) => {
      if (saved) return Promise.resolve(saved);
      expect(() => preflightReply(host, id, frame.subarray(0, -1))).toThrow();
      expect(() => preflightReply(host, id, Buffer.concat([frame, frame]))).toThrow();
      expect(() => preflightReply(host, "f".repeat(24), frame)).toThrow();
      expect(observe).not.toHaveBeenCalled();
      saved = preflightReply(host, id, frame);
      return Promise.resolve(saved);
    }
  );
  await checkDesktop(() => local, raw, signal, send);
  await expect(checkDesktop(() => local, raw, signal, send)).rejects.toThrow();
  await expect(checkDesktop(() => local, f.command("start"), signal, send)).rejects.toThrow();
  expect(f.ledger.status().rounds).toBe(0);
  expect(f.effects.trace).toEqual([]);
});
it("桌面预检只回布尔值不能开批或启动", { timeout: 30000 }, async () => {
  const f = coldController("complete");
  await f.init();
  const site = f.dispatch(f.reopen());
  site.desktop.preflight = () => Promise.resolve(true);
  await expect(runControllerRound(site)).rejects.toThrow();
  expect(f.ledger.status()).toMatchObject({ batches: 0, rounds: 0 });
  expect(f.log).not.toContain("windows-stage");
});

it.each(["旧随机数", "错误签名", "任务忙", "归属变化", "授权撤销"])(
  "桌面预检拒绝%s并保留零扣次",
  { timeout: 30000 },
  async (fault) => {
    const f = coldController(fault);
    await f.init();
    await expect(runControllerRound(f.dispatch(f.reopen()))).rejects.toThrow();
    expect(f.log).toContain("windows-check");
    expect(f.ledger.status()).toMatchObject({ batches: 0, rounds: 0 });
    expect(f.log).not.toContain("open");
  }
);

it("开批前显示已核验的容量预警，保留原批准流程", { timeout: 30000 }, async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const f = coldController("capacity-warning");
    await f.init();
    const site = f.dispatch(f.reopen());
    const before = site.desktop.preflight.bind(site.desktop);
    site.desktop.preflight = (...args) => {
      expect(warning).toHaveBeenCalledWith("WRITER_CAPACITY_80 registry=838861 archive=1677722");
      expect(f.ledger.status().rounds).toBe(0);
      return before(...args);
    };
    expect(await runControllerRound(site)).toBe(true);
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
  }
});

it.each(["open", "reserve", "retire", "collect", "query"] as const)(
  "写作机 %s 回件已到但末次核签过期，控制端不能凭旧证据推进",
  { timeout: 30000 },
  async (action) => {
    const f = coldController("complete");
    await f.init();
    const site = f.dispatch(f.reopen());
    const exchange = site.writer.exchange.bind(site.writer);
    const original = site.policy.bind(site);
    let elapsed = 0;
    let reads = 0;
    let delivered = false;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    site.writer.exchange = async (...args) => {
      const result = await exchange(...args);
      if (f.log.at(-1) === action) delivered = true;
      return result;
    };
    site.policy = () => {
      // 首次读取用于检查入帧，第二次使用当前许可核实响应中的签名。
      if (delivered && ++reads === 2) {
        elapsed += 31000;
        f.monitor.elapsedMs += 31000;
      }
      return original();
    };
    try {
      await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
      expect(elapsed).toBe(31000);
      expect(f.reopen().inspect()).toMatchObject({ completed: 0, pending: { run } });
      expect(f.log.filter((stage) => stage === action)).toHaveLength(1);
      if (action === "query") {
        // 远端已结算，只可用原号核实，不能发停机或再次执行。
        expect(f.log).not.toContain("stop");
        expect(f.ledger.status().pendingRun).toBeNull();
        const cursor = f.log.length;
        expect(await confirmRound(f.dispatch(f.reopen()))).toBe(true);
        expect(f.log.slice(cursor)).toEqual(["query", "snapshot"]);
        expect(f.reopen().inspect().completed).toBe(1);
      } else {
        expect(f.log.filter((stage) => stage === "stop")).toHaveLength(1);
        expect(f.log).not.toContain("finish");
        expect(f.log).not.toContain(
          { open: "reserve", reserve: "stage", retire: "collect", collect: "windows-clean" }[action]
        );
      }
    } finally {
      clock.mockRestore();
    }
  }
);

it.each(["stage", "collect"] as const)(
  "桌面 %s 末次核验后回执迟到，控制端停机并保留原号",
  { timeout: 30000 },
  async (action) => {
    const f = coldController("complete");
    await f.init();
    const site = f.dispatch(f.reopen());
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    // 回件已由对端合法签发。模拟最后一次核对后的传送阻塞，定时器还没机会通知。
    async function late<T>(reply: Promise<T>) {
      const signed = await reply;
      elapsed += 30000;
      f.monitor.elapsedMs += 30000;
      return signed;
    }
    const desktop = site.desktop;
    const stage = desktop.stage.bind(desktop),
      collect = desktop.collect.bind(desktop);
    if (action === "stage") desktop.stage = (...args) => late(stage(...args));
    else desktop.collect = (...args) => late(collect(...args));
    try {
      await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
      expect(elapsed).toBe(30000);
      expect(f.log.filter((s) => s === "stop")).toHaveLength(1);
      expect(f.log).not.toContain(action === "stage" ? "start" : "finish");
      expect(existsSync(f.receiptPath("finish"))).toBe(false);
      expect(f.reopen().inspect()).toMatchObject({ stop: "unknown", completed: 0, pending: { run } });
      expect(f.ledger.status()).toMatchObject({ stopped: "manual", rounds: 1, pendingRun: run });
      expect(f.trace.filter((s) => s === "release")).toHaveLength(action === "stage" ? 0 : 1);
    } finally {
      clock.mockRestore();
    }
  }
);

it.each(["stage", "collect"] as const)(
  "桌面 %s 无响应时传递超时取消并等待监听者退出",
  { timeout: 30000 },
  async (action) => {
    const f = coldController("complete");
    await f.init();
    const site = f.dispatch(f.reopen());
    const deadlines: AbortController[] = [];
    const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const cutoff = new AbortController();
      if (ms <= 30000) deadlines.push(cutoff);
      return cutoff.signal;
    });
    let interrupted = false,
      stopping = false,
      returned = false;
    async function lost(signal: AbortSignal): Promise<never> {
      // 仅触发目前已建立的超时信号，父任务仍健康，后续停机核实使用独立窗口。
      for (const limit of deadlines.splice(0)) limit.abort();
      interrupted = signal.aborted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      stopping = f.log.includes("stop");
      returned = true;
      throw Error("desktop disconnected");
    }
    site.desktop[action] = (_, signal) => lost(signal);
    try {
      await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
      expect({ interrupted, stopping, returned }).toEqual({
        interrupted: true,
        stopping: true,
        returned: true
      });
      expect(f.log.filter((s) => s === "stop")).toHaveLength(1);
      expect(f.log).not.toContain(action === "stage" ? "start" : "finish");
      expect(existsSync(f.receiptPath("finish"))).toBe(false);
      expect(f.ledger.status()).toMatchObject({ stopped: "manual", rounds: 1, pendingRun: run });
    } finally {
      timer.mockRestore();
    }
  }
);

it("控制端在桌面启动就绪后允许业务超过五分钟再完成", { timeout: 30000 }, async () => {
  const f = coldController("complete");
  await f.init();
  const site = f.dispatch(f.reopen());
  const start = site.desktop.start.bind(site.desktop);
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  site.desktop.start = async (...args) => {
    const started = await start(...args);
    // 让并发启动的写作端先交付就绪回执，后续业务仍按原号探活。
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < 2; i++) {
      elapsed += 180000;
      f.monitor.elapsedMs += 180000;
      site.queue.inspect();
    }
    return started;
  };
  try {
    expect(await runControllerRound(site)).toBe(true);
    expect(elapsed).toBe(360000);
    expect(f.reopen().inspect()).toMatchObject({ stop: null, completed: 1 });
    expect(f.trace).toEqual(["prepare", "launch", "freeze", "remove", "remove", "archive", "release"]);
  } finally {
    clock.mockRestore();
  }
});

it.each(["supply", "check", "desktop", "open", "reserve", "stage"])(
  "另一进程停机时取消 %s 的等待，尚未送达的请求不生效",
  { timeout: 30000 },
  async (point) => {
    const f = coldController("complete");
    await f.init();
    const site = f.dispatch(f.reopen());
    const exchange = site.writer.exchange.bind(site.writer);
    let observed = false;
    let interrupted = false;
    // 仅推进轮询定时器。控制账本、写作端以及通道取消都走真实路径。
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const pause = (signal: AbortSignal) => {
      observed = true;
      f.reopen().stop();
      vi.advanceTimersByTime(1500);
      interrupted = signal.aborted;
      signal.throwIfAborted();
    };
    try {
      site.writer.exchange = async (frame, signal, answer) => {
        const framed = frame.subarray(0, header.length).equals(header);
        const action = framed ? decodeWire(frame, wireRequest).op : verifyLabOperation(local, frame).action;
        if (!observed && point === action && !(framed && action === "check")) pause(signal);
        return exchange(frame, signal, answer);
      };
      if (point === "desktop") {
        const preflight = site.desktop.preflight.bind(site.desktop);
        site.desktop.preflight = async (signal, ...args) => {
          pause(signal);
          return preflight(signal, ...args);
        };
      }
      await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
      expect(observed).toBe(true);
      expect(interrupted).toBe(true);
      expect(f.log).not.toContain(point === "desktop" ? "windows-check" : point);
      expect(f.log.filter((value) => value === "stop")).toHaveLength(1);
      expect(f.ledger.status()).toMatchObject({
        batches: ["reserve", "stage"].includes(point) ? 1 : 0,
        rounds: point === "stage" ? 1 : 0,
        activeBatch: null,
        stopped: "manual"
      });
      expect(f.reopen().inspect()).toMatchObject({ stop: "manual", completed: 0 });
      expect(f.trace).toEqual(["stop"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each(["supply", "open", "reserve"])(
  "停机消息丢失时，迟到首次交付 %s 不得生效或复用已结束的应答",
  { timeout: 30000 },
  async (point) => {
    const f = coldController("stop-unreachable");
    await f.init();
    const site = f.dispatch(f.reopen());
    const exchange = site.writer.exchange.bind(site.writer);
    let deliver: (() => Promise<Buffer>) | undefined;
    site.writer.exchange = async (frame, signal, answer) => {
      if (frame.subarray(0, header.length).equals(header) && decodeWire(frame, wireRequest).op === point) {
        // 保留原始请求及其应答回调。独立连接仍然可读写，不能借用旧进程的取消信号让测试通过。
        deliver = () => exchange(frame, new AbortController().signal, answer);
        f.reopen().stop();
        throw Error("首次交付未明");
      }
      return exchange(frame, signal, answer);
    };
    await expect(runControllerRound(site)).rejects.toThrow("停机未核实");
    expect(f.log.filter((event) => event === "stop")).toHaveLength(1);
    const frozen = f.ledger.status();
    expect(frozen).toMatchObject({ batches: Number(point === "reserve"), rounds: 0, stopped: null });
    if (!deliver) throw Error("应有一次未交付的原请求");
    for (let i = 0; i < 2; i++) await expect(deliver()).rejects.toThrow();
    expect(f.ledger.status().checkpoint).toBe(frozen.checkpoint);
    expect(f.trace).toEqual([]);
    expect(f.reopen().inspect()).toMatchObject({ stop: "manual", completed: 0, pending: { run } });
    expect(await runControllerRound(f.dispatch(f.reopen()))).toBe(false);
  }
);

it.each(["receive", "publish", "open", "reserve"])(
  "收到 %s 当次挑战时独立进程刚停用，不等待轮询也不能交付",
  { timeout: 30000 },
  async (phase) => {
    const f = coldController("complete");
    await f.init();
    const site = f.dispatch(f.reopen());
    const exchange = site.writer.exchange.bind(site.writer);
    let signed = 0,
      seen = 0;
    site.writer.exchange = async (frame, signal, answer) =>
      exchange(
        frame,
        signal,
        answer &&
          ((line) => {
            const q = decodeWire(line, writeQuestion);
            if (q.phase !== phase) return answer(line);
            seen++;
            f.reopen().stop();
            const result = answer(line);
            signed++;
            return result;
          })
      );
    await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
    expect({ seen, signed }).toEqual({ seen: 1, signed: 0 });
    expect(f.ledger.status()).toMatchObject({
      batches: Number(phase === "reserve"),
      rounds: 0,
      stopped: "manual",
      activeBatch: null
    });
    expect(f.trace).toEqual(["stop"]);
    expect(f.reopen().inspect()).toMatchObject({ stop: "manual", completed: 0, pending: { run } });
  }
);

it.each(["open-lost", "cancel-open", "snapshot-lost", "abort-open"])(
  "开批生效后 %s，未预扣也停止该批，重开不重投",
  { timeout: 30000 },
  async (fault) => {
    const f = coldController(fault);
    await f.init();
    const site = f.dispatch(f.reopen());
    const parent = new AbortController();
    site.signal = parent.signal;
    const exchange = site.writer.exchange.bind(site.writer);
    site.writer.exchange = async (frame, signal, answer) => {
      const result = await exchange(frame, signal, answer);
      const latest = f.log.at(-1);
      if (latest === "open" && fault === "abort-open") parent.abort();
      if (latest === "open" && fault === "open-lost") throw Error("open-lost");
      if (latest === "snapshot" && fault === "snapshot-lost" && f.log.at(-2) === "open")
        throw Error("snapshot-lost");
      return result;
    };
    await expect(runControllerRound(site)).rejects.not.toThrow("停机未核实");
    expect(f.ledger.status()).toMatchObject({
      batches: 1,
      rounds: 0,
      activeBatch: null,
      pendingRun: null,
      stopped: "manual"
    });
    expect(f.log.filter((value) => value === "stop")).toHaveLength(1);
    expect(f.trace).toEqual(["stop"]);
    expect(f.reopen().inspect()).toMatchObject({ status: "stopped", completed: 0, pending: { run } });
    const mark = f.log.length;
    expect(await runControllerRound(f.dispatch(f.reopen()))).toBe(false);
    expect(f.log.slice(mark)).toEqual(["snapshot"]);
  }
);

it("真实驱动停用后以本次回执核实停止，不再请求普通快照", { timeout: 30000 }, async () => {
  const f = coldController("halted-stage");
  await f.init();
  await expect(runControllerRound(f.dispatch(f.reopen()))).rejects.not.toThrow("停机未核实");
  expect(f.trace).toEqual(["stop"]);
  expect(f.log.at(-1)).toBe("stop");
  await expect(controllerWriter(f.link, f.policy, f.signal).status(f.command("check"))).rejects.toThrow();
  expect(f.log.filter((step) => step === "stop")).toHaveLength(1);
  expect(f.ledger.status()).toMatchObject({ stopped: "manual", pendingRun: run, rounds: 1 });
  expect(f.reopen().inspect()).toMatchObject({ status: "stopped", completed: 0 });
});
it.each(["writer-stage-lost", "desktop-stage-lost", "desktop-stage-stop"])(
  "选版中断 %s 只停一次并等桌面退出，重开不重投",
  { timeout: 30000 },
  async (scenario) => {
    const f = coldController(scenario);
    await f.init();
    const once = () => runControllerRound(f.dispatch(f.reopen()));
    await expect(once()).rejects.toThrow();
    expect(f.ledger.status()).toMatchObject({ rounds: 1, pendingRun: run, stopped: "manual" });
    expect(f.reopen().inspect()).toMatchObject({ status: "stopped", completed: 0 });
    expect(f.trace).toEqual(["stop"]);
    expect(f.log.filter((s) => s === "stop")).toHaveLength(1);
    if (scenario === "desktop-stage-stop") expect(f.log).toContain("stage-exit");
    const length = f.log.length;
    expect(await once()).toBe(false);
    expect(f.log.slice(length)).toEqual(["snapshot"]);
  }
);

it.each([
  "lost-start",
  "cancelled",
  "desktop-failed",
  "queue-stop",
  "stop-lost",
  "stop-unreachable",
  "stop-old",
  "stop-diverged",
  "stop-closed"
])("控制端在途 %s 停止原号且不重发或代签清理", { timeout: 30000 }, async (scenario) => {
  const f = coldController(scenario);
  await f.init();
  const task = f.dispatch(f.reopen());
  const failure = runControllerRound(task);
  if (scenario.startsWith("stop-")) await expect(failure).rejects.toThrow("停机未核实");
  else await expect(failure).rejects.not.toThrow("停机未核实");
  expect(f.log.filter((name) => name === "stop")).toHaveLength(1);
  const delivered = scenario !== "stop-unreachable";
  // 停机后的普通查询不可用，原连接外不接受任何补签。
  const followup = f.log.slice(f.log.indexOf("stop") + 1).filter((event) => event !== "desktop-exit");
  expect(followup).toEqual([]);
  if (["queue-stop", "lost-start", "cancelled"].includes(scenario))
    expect(f.log.filter((event) => event === "desktop-exit")).toHaveLength(1);
  expect(f.trace).toEqual(delivered ? ["prepare", "launch", "stop"] : ["prepare", "launch"]);
  expect(f.ledger.status()).toMatchObject({
    stopped: delivered ? "manual" : null,
    rounds: 1,
    pendingRun: run
  });
  expect(f.reopen().inspect()).toMatchObject({ status: "stopped", completed: 0 });
  expect(f.log).not.toContain("retire");
  expect(f.log).not.toContain("finish");
});

it("双端已清理但结算凭证落盘冲突时只停一次，重开不重复清理", { timeout: 30000 }, async () => {
  const f = coldController("finish-file");
  await f.init();
  const once = () => runControllerRound(f.dispatch(f.reopen()));
  await expect(once()).rejects.toThrow();
  expect(f.log.filter((event) => event === "windows-clean")).toHaveLength(1);
  expect(f.log.filter((event) => event === "stop")).toHaveLength(1);
  expect(f.log).not.toContain("finish");
  expect(f.ledger.status()).toMatchObject({ rounds: 1, stopped: "manual", pendingRun: run });
  const length = f.log.length;
  expect(await once()).toBe(false);
  expect(f.log.slice(length)).toEqual(["snapshot"]);
});

it.each(["retire", "collect", "desktop"])(
  "收尾 %s 已完成但回包前停调度，优先停机且不多做清理",
  { timeout: 30000 },
  async (phase) => {
    const f = coldController("cancel-" + phase);
    await f.init();
    await expect(runControllerRound(f.dispatch(f.reopen()))).rejects.toThrow();
    expect(f.log.filter((step) => step === "stop")).toHaveLength(1);
    expect(f.log).not.toContain("finish");
    expect(f.log.includes("windows-clean")).toBe(phase === "desktop");
    expect(f.trace).toEqual([
      "prepare",
      "launch",
      "freeze",
      "remove",
      "remove",
      "archive",
      ...(phase === "retire" ? [] : ["release"]),
      "stop"
    ]);
    expect(f.ledger.status()).toMatchObject({ stopped: "manual", pendingRun: run, rounds: 1 });
    expect(f.reopen().inspect()).toMatchObject({ status: "stopped", completed: 0 });
  }
);

it.each([
  "complete",
  "replay",
  "unready",
  "no-confirm",
  "reuse",
  "other-nonce",
  "lost-supply",
  "lost-reserve",
  "lost-save",
  "wrong-stage",
  "wrong-clean",
  "lost-finish"
])("跨机控制端 %s 仅首派并行启动，恢复只核原号与清理证据", { timeout: 30000 }, async (scenario) => {
  const f = coldController(scenario);
  await f.init();
  const runOnce = () => runControllerRound(f.dispatch(f.reopen()));
  if (scenario === "complete") {
    expect(await runOnce()).toBe(true);
    expect(f.log).toEqual([
      "snapshot",
      "snapshot",
      "supply",
      "check",
      "windows-check",
      "open",
      "snapshot",
      "reserve",
      "snapshot",
      "stage",
      "windows-stage",
      "challenge",
      "start",
      "windows-start",
      "challenge",
      "retire",
      "collect",
      "windows-clean",
      "finish",
      "query",
      "snapshot"
    ]);
    expect(f.reopen().inspect().completed).toBe(1);
    return;
  }
  await expect(runOnce()).rejects.toThrow();
  const before = f.log.slice();
  if (scenario === "replay") {
    expect(before).toEqual(["snapshot", "snapshot"]);
    expect(f.ledger.status().batches).toBe(0);
    return;
  }
  expect(f.reopen().inspect().completed).toBe(0);
  expect(await runOnce()).toBe(false);
  expect(f.log.slice(before.length)).toEqual(["snapshot"]);
  expect(f.ledger.status().rounds).toBe(["lost-supply", "unready"].includes(scenario) ? 0 : 1);
  if (scenario === "unready") expect(f.ledger.status().batches).toBe(0);
  if (scenario.startsWith("lost-") && scenario !== "lost-finish")
    expect(before).not.toContain("windows-stage");
  const interrupted = !["unready", "lost-supply", "wrong-clean", "lost-finish"].includes(scenario);
  if (interrupted) {
    expect(before.at(-1)).toBe("stop");
    expect(f.trace).toEqual(["stop"]);
    expect(f.ledger.status()).toMatchObject({ stopped: "manual", pendingRun: run });
    expect(f.reopen().inspect().status).toBe("stopped");
  }
  const last = before.at(interrupted ? -2 : -1);
  expect(last).toBe(
    {
      unready: "windows-check",
      "lost-supply": "supply",
      "lost-reserve": "reserve",
      "lost-save": "reserve",
      "wrong-stage": "challenge",
      "other-nonce": "challenge",
      reuse: "challenge",
      "no-confirm": "windows-stage",
      "wrong-clean": "stop",
      "lost-finish": "finish"
    }[scenario]
  );
  if (scenario === "wrong-clean") {
    expect(before.slice(-2)).toEqual(["windows-clean", "stop"]);
    expect(f.ledger.status().stopped).toBe("manual");
  }
  if (scenario === "lost-finish") {
    const recovery = f.dispatch(f.reopen());
    for (const phase of ["reserve", "finish"]) {
      const path = f.receiptPath(phase);
      const saved = readFileSync(path);
      writeFileSync(path, saved.subarray(0, saved.length - 1));
      await expect(confirmRound(recovery)).rejects.toThrow();
      expect(f.log.slice(before.length)).toEqual(["snapshot"]);
      writeFileSync(path, saved);
    }
    expect(await confirmRound(recovery)).toBe(true);
    expect(f.log.slice(before.length)).toEqual(["snapshot", "query", "snapshot"]);
    expect(f.reopen().inspect().completed).toBe(1);
  }
});

function pair() {
  const { control, base, slot, command, writer, ledger, effects, input, monitor } = emptyPair();
  initializeSoakQueue(control, local, ledger.status(), monitor);
  const queue = new SoakQueue(
    control,
    () => local,
    () => monitor
  );
  const reserve = command("reserve"),
    stage = command("stage"),
    start = command("start");
  expect(queue.prepare(reserve, ledger.status())).toBe(true);
  writer.reserve(command("open"));
  const reserved = writer.reserve(reserve).proof;
  expect(queue.dispatch(reserve, reserved, ledger.status())).toBe(true);
  const prepared = { reserve, stage, reserved };
  const confirm =
    (raw: Uint8Array): Parameters<ManagedWriter["stage"]>[1] =>
    (nonce, proof) =>
      Promise.resolve(queue.confirm(raw, nonce, proof, keys.controller.privateKey));
  const client = (raw: Uint8Array): DesktopManager => ({
    key: keys.desktop.privateKey,
    base,
    privateDir: base,
    observe: () => ({
      local,
      observed: {
        manager: local.desktopManager,
        runner: local.desktopRunner,
        windowsA: local.windowsA,
        windowsB: local.windowsB,
        stopped: false,
        checkpoint: ledger.status().checkpoint,
        pack: slot.packages.windows
      }
    }),
    refresh: (nonce) => {
      const current = writer.check(raw, nonce);
      return { writer: current, controller: queue.confirm(raw, nonce, current, keys.controller.privateKey) };
    }
  });
  const launch = vi.fn();
  const selectWriter = async () => (await writer.stage(stage, confirm(stage))).proof;
  const selectDesktop = () => stageDesktop(client(stage), prepared, "sealed");
  const startWriter = (desktop: SignedLabRecord) => writer.start(start, stage, desktop, confirm(start));
  const startClient = (proof: SignedLabRecord) => startDesktop(client(start), prepared, start, proof, launch);
  const query = () => {
    const raw = command("query");
    return verifyLabReceipt(local, "writer", writer.reserve(raw).proof, verifyLabOperation(local, raw))
      .result;
  };
  return {
    writer,
    ...effects,
    ledger,
    queue,
    monitor,
    client,
    command,
    prepared,
    launch,
    selectWriter,
    selectDesktop,
    startWriter,
    startClient,
    query,
    path: input.path
  };
}

it.each([
  "complete",
  "old-b",
  "stop",
  "lost",
  "wrong-body",
  "collect-lost",
  "busy-b",
  "mixed",
  "no-instance",
  "skipped-check",
  "repeated-check",
  "bad-exit"
])("固定双任务 %s 逐账号核对交付和清理，失败不能重发", { timeout: 30000 }, async (scenario) => {
  const f = pair();
  const staged = await f.selectWriter();
  const desktop = f.selectDesktop();
  await f.startWriter(desktop);
  const start = f.command("start");
  const host = f.client(start);
  const managed = join(host.base, "managed");
  const root = join(host.base, "runs", run);
  const users = ["nm-lab-a", "nm-lab-b"] as const;
  const inbox = (user: string) => join(managed, "dispatch", user);
  for (const user of users) {
    mkdirSync(inbox(user), { recursive: true });
    mkdirSync(join(root, user));
  }
  writeFileSync(join(managed, "policy.json"), JSON.stringify(local));
  const seen: string[] = [];
  let cancelled = false;
  const tasks: ManagedTasks = {
    idle: (user) => (scenario === "busy-b" && user === "nm-lab-b" ? "unknown" : true),
    run: (user, check, signal) => {
      if (scenario === "no-instance") return undefined as unknown as Promise<void>;
      if (scenario === "skipped-check") return Promise.resolve();
      check();
      if (scenario === "repeated-check") check();
      const result = runTaskForAccount(user);
      const waitForAbort =
        (scenario === "lost" && seen.length === 1) || (scenario === "collect-lost" && seen.length === 3);
      if (waitForAbort)
        return result.then(
          () =>
            new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 800);
              const stop = () => {
                clearTimeout(timeout);
                cancelled = true;
                resolve();
              };
              if (signal.aborted) stop();
              else signal.addEventListener("abort", stop, { once: true });
            })
        );
      return result as Promise<void>;
    }
  };
  async function runTaskForAccount(user: (typeof users)[number]) {
    const i = user === "nm-lab-a" ? 0 : 1;
    const task = desktopTask(host.base, user, i === 0 ? local.windowsA : local.windowsB, local.desktopRunner);
    seen.push(user + " " + task.action);
    const out = join(root, user);
    const { action, ...job } = task;
    if (action === "collect") {
      rmdirSync(join(out, "client"));
      if (scenario === "collect-lost" && i === 1) throw Error("lost");
      return;
    }
    mkdirSync(join(out, "client"));
    writeFileSync(
      join(out, "progress.json"),
      JSON.stringify({
        ...job,
        key: i === 0 ? "a" : "b",
        stage: i === 0 ? "revoked" : "restored",
        bound: f.devices[i]
      })
    );
    writeFileSync(join(out, "client.pem"), "public");
    if (scenario === "stop" && i === 0) writeFileSync(join(managed, "STOP"), "stop");
    if (scenario === "lost" && i === 1) throw Error("lost");
    if (scenario === "wrong-body" && i === 0)
      writeFileSync(join(inbox("nm-lab-b"), "command.json"), f.prepared.reserve);
    if (scenario === "bad-exit" && i === 1) return false;
    await Promise.resolve();
  }
  if (scenario === "old-b") writeFileSync(join(inbox("nm-lab-b"), "command.json"), "old");
  const issue = () => startManagedTasks(host, { ...f.prepared, start, staged }, tasks);
  if (scenario === "mixed") {
    const mixed = { ...f.prepared, start, staged, collect: f.command("collect") };
    await expect(startManagedTasks(host, mixed, tasks)).rejects.toThrow();
    expect(seen).toEqual([]);
    for (const user of users) expect(readdirSync(inbox(user))).toEqual([]);
    expect(await issue()).toBe(true);
    return;
  }
  if (!["complete", "collect-lost"].includes(scenario)) {
    await expect(issue()).rejects.toThrow();
    if (scenario === "lost") expect(cancelled).toBe(true);
    const count = ["old-b", "busy-b", "no-instance", "skipped-check", "repeated-check"].includes(scenario)
      ? 0
      : ["lost", "bad-exit"].includes(scenario)
        ? 2
        : 1;
    expect(seen).toHaveLength(count);
    if (!count && ["old-b", "busy-b"].includes(scenario)) expect(readdirSync(inbox("nm-lab-a"))).toEqual([]);
    if (!count && scenario.endsWith("-check"))
      expect(readdirSync(inbox("nm-lab-a"))).toContain("command.json");
    expect(await issue()).toBe(false);
    expect(seen).toHaveLength(count);
    return;
  }
  expect(await issue()).toBe(true);
  expect(await issue()).toBe(false);
  expect(seen).toEqual(["nm-lab-a start", "nm-lab-b start"]);
  f.connect();
  const retire = f.command("retire");
  const retired = await f.writer.retire(retire);
  const collect = f.command("collect");
  const writer = await f.writer.collect(collect);
  for (const name of ["server.pem", "verifier-ms"]) writeFileSync(join(root, name), "fixture");
  const status = { run, build: "windows", round: 1, devices: f.devices, drivers: 0, unresolved: 0 };
  const clean = () =>
    collectManagedTasks(
      f.client(collect),
      { ...f.prepared, start, retire, retired, collect, writer },
      tasks,
      {
        stopped: () => ({ ...status, a: "revoked", b: "restored" }),
        result: () => ({ ...status, tasks: 0, uninstalled: 2, remaining: 0 })
      }
    );
  if (scenario === "collect-lost") {
    await expect(clean()).rejects.toThrow();
    expect(cancelled).toBe(true);
    await expect(clean()).rejects.toThrow();
  } else {
    const first = await clean();
    expect(await clean()).toEqual(first);
    for (const user of users) expect(readdirSync(inbox(user))).toEqual([]);
    expect(readdirSync(join(host.base, "runs"))).toEqual([]);
  }
  expect(seen).toEqual(["nm-lab-a start", "nm-lab-b start", "nm-lab-a collect", "nm-lab-b collect"]);
});

const steps = ["prepare", "launch", "freeze", "remove", "remove", "archive", "release"];
it.each([
  "writer",
  "desktop",
  "residue",
  "lost",
  "active",
  "intent",
  "retired",
  "stage",
  "both-lost"
] as const)(
  "%s 场景中乙先登记仍按甲乙退役，只有已核清的两端原号回收才能结算一次",
  // 同一用例需要多次落盘、重开 SQLite 和重验两份包，只放宽测试框架的整例时限。
  { timeout: 30000 },
  async (scenario) => {
    const first = scenario === "desktop" ? "desktop" : "writer";
    const f = pair();
    const earlier = first === "desktop" ? f.selectDesktop() : undefined;
    const writer = await f.selectWriter();
    const desktop = earlier ?? f.selectDesktop();
    expect(readDesktopStage(f.client(f.prepared.stage), f.prepared)).toEqual(desktop);
    if (first === "desktop") expect(f.startClient(writer)).toBe(true);
    expect((await f.startWriter(desktop)).fresh).toBe(true);
    if (first === "writer") expect(f.startClient(writer)).toBe(true);
    expect((await f.startWriter(desktop)).fresh).toBe(false);
    expect(f.startClient(writer)).toBe(false);
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(
      { run, build: "windows", round: 1 },
      expect.any(Function)
    );
    f.connect();
    const retire = f.command("retire");
    // 第一笔已经写入意图、仍在等待 freeze。原号并发重取不能提前证明设备已退役。
    const [retired, pending] = await Promise.all([f.writer.retire(retire), f.writer.retire(retire)]);
    const retirement = verifyLabOperation(local, retire);
    expect(verifyLabReceipt(local, "writer", pending, retirement).result).toBe("hold");
    expect(verifyLabReceipt(local, "writer", retired, retirement)).toMatchObject({
      result: "done",
      evidence: digest(JSON.stringify(f.devices))
    });
    expect(await f.writer.retire(retire)).toEqual(retired);
    const collect = f.command("collect"),
      op = verifyLabOperation(local, collect);
    const origin = await f.writer.collect(collect);
    expect(origin.report).toMatchObject({
      devices: f.devices,
      remaining: 0,
      active: 0,
      archiveVerified: true
    });
    expect(await f.writer.collect(collect)).toEqual(origin);
    const cleanupInput = {
      ...f.prepared,
      start: f.command("start"),
      retire,
      retired,
      collect,
      writer: origin
    };
    const host = f.client(collect);
    const root = join(host.base, "runs", run);
    const intent = join(host.privateDir, "lab-desktop", run + ".collecting");
    const job = { run, build: op.claim.build, round: op.claim.round };
    const devices = f.devices;
    const stopped = { ...job, devices, drivers: 0, unresolved: 0, a: "revoked", b: "restored" };
    const cleaned = { ...job, devices, drivers: 0, unresolved: 0, uninstalled: 2, tasks: 0, remaining: 0 };
    const uninstall = vi.fn(async () => {
      // 仅模拟两个普通账号的安装器退出，受管组件需自行核清所有留存文件。
      expect(JSON.parse(readFileSync(join(root, "retired.json"), "utf8"))).toEqual({ ...job, devices });
      if (scenario === "lost" || scenario === "both-lost") throw new Error("uninstall response lost");
      if (scenario === "residue") writeFileSync(join(root, "nm-lab-b", "unknown"), "fixture");
      if (scenario === "intent") writeFileSync(intent, "0".repeat(64));
      if (scenario === "retired")
        writeFileSync(
          join(root, "retired.json"),
          JSON.stringify({ ...job, devices: [...devices].reverse() })
        );
      if (scenario === "stage") writeFileSync(join(root, "stage.json"), "{}");
      await Promise.resolve();
    });
    const agent = {
      stopped: () => stopped,
      result: () => (scenario === "active" ? { ...cleaned, tasks: 1 } : cleaned),
      uninstall
    };
    const issue = () => collectDesktop(host, cleanupInput, agent);
    const progress = (key: "a" | "b", bound: string | undefined) => {
      const dir = join(root, "nm-lab-" + key);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "progress.json"), JSON.stringify({ ...job, key, stage: stopped[key], bound }));
    };
    await expect(collectDesktop(host, { ...cleanupInput, retired: origin.receipt }, agent)).rejects.toThrow();
    await expect(
      collectDesktop(host, { ...cleanupInput, writer: { ...origin, receipt: retired } }, agent)
    ).rejects.toThrow();
    progress("a", devices[1]);
    progress("b", devices[0]);
    await expect(issue()).rejects.toThrow();
    progress("a", undefined);
    progress("b", devices[1]);
    await expect(issue()).rejects.toThrow();
    progress("a", devices[0]);
    for (const name of ["nm-lab-a", "nm-lab-b"]) writeFileSync(join(root, name, "client.pem"), "fixture");
    writeFileSync(join(root, "verifier-ms"), "0");
    writeFileSync(join(root, "server.pem"), "fixture");
    await expect(
      collectDesktop(host, cleanupInput, { ...agent, stopped: () => ({ ...stopped, drivers: 1 }) })
    ).rejects.toThrow();
    expect(uninstall).not.toHaveBeenCalled();
    if (scenario !== "writer" && scenario !== "desktop") {
      await expect(issue()).rejects.toThrow();
      if (scenario === "both-lost") {
        rmSync(intent);
        rmSync(join(root, "retired.json"));
      }
      await expect(issue()).rejects.toThrow();
      expect(uninstall).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(root, "slot.json"), "utf8")).toBeTruthy();
      if (scenario === "residue")
        expect(readFileSync(join(root, "nm-lab-b", "unknown"), "utf8")).toBe("fixture");
      expect(f.query()).toBe("hold");
      return;
    }
    const { report, receipt } = await issue();
    expect(await issue()).toEqual({ report, receipt });
    const saved = readFileSync(intent);
    if (scenario === "writer") rmSync(intent);
    else writeFileSync(intent, "f".repeat(64));
    await expect(issue()).rejects.toThrow();
    expect(uninstall).toHaveBeenCalledTimes(1);
    writeFileSync(intent, saved);
    expect(await issue()).toEqual({ report, receipt });
    await expect(
      collectDesktop(host, cleanupInput, { ...agent, result: () => ({ ...cleaned, tasks: 1 }) })
    ).rejects.toThrow();
    expect(uninstall).toHaveBeenCalledTimes(1);
    const evidence = { writer: origin, desktop: { report, receipt } };
    expect(() => f.writer.finish(collect, { ...evidence, desktop: { report, receipt: desktop } })).toThrow();
    expect(() =>
      f.writer.finish(collect, { ...evidence, writer: { ...origin, receipt: retired } })
    ).toThrow();
    expect(f.query()).toBe("hold");
    const done = f.writer.finish(collect, evidence);
    expect(f.writer.finish(collect, evidence)).toEqual(done);
    expect(f.query()).toBe("done");
    const query = f.command("query");
    f.monitor.elapsedMs++;
    const settled = { ...evidence, query, outcome: f.writer.reserve(query).proof };
    expect(f.queue.complete(collect, settled, f.ledger.status())).toBe(true);
    expect(f.queue.complete(collect, settled, f.ledger.status())).toBe(false);
    expect(f.queue.inspect().completed).toBe(1);
    const retained = join(host.privateDir, "lab-desktop", "retained");
    expect(readFileSync(join(retained, "stage"))).toEqual(f.prepared.stage);
    for (const build of ["windows", "linux"])
      expect(existsSync(join(retained, "packages", build, "manifest.json"))).toBe(true);
    if (scenario === "desktop") {
      const dir = join(host.privateDir, "next");
      mkdirSync(dir);
      const failed = candidate(dir, "9".repeat(24), "b".repeat(40)).command("stage");
      const history = {
        stage: f.prepared.stage,
        collect,
        query,
        cleanup: evidence,
        outcome: settled.outcome,
        failed
      };
      const next = verifyLabOperation(local, failed);
      const previous = verifyLabOperation(local, f.prepared.stage);
      const state = { policy: local, stopped: true, active: 0, running: 0, unresolved: 0 };
      const peer = desktopRecovery(host.privateDir, () => state);
      const seen = {
        ...state,
        sequence: 2,
        request: next.requestHash,
        previous: previous.requestHash,
        started: false
      };
      let restored: string | null = null;
      const other = {
        read: () => seen,
        selected: () => restored,
        select: vi.fn(() => {
          restored = candidateId(previous.claim);
        })
      };
      const restore = () => restorePair(history, other, peer);
      expect(restore).toThrow();
      openLabStore(
        host.privateDir,
        "desktop"
      )((db) => {
        db.prepare("INSERT INTO claims VALUES(?,?,?,?,NULL,NULL)").run(
          next.claim.run,
          next.requestHash,
          digest("new"),
          next.commandHash
        );
      });
      for (const change of [
        { started: true },
        { stopped: false },
        { active: 1 },
        { unresolved: 1 },
        { running: 1 },
        { sequence: 1 },
        { sequence: 3 },
        { previous: next.requestHash },
        { policy: { ...local, enabled: false } }
      ]) {
        expect(() =>
          restorePair(history, { ...other, read: () => ({ ...seen, ...change }) }, peer)
        ).toThrow();
      }
      expect(() => restorePair({ ...history, outcome: receipt }, other, peer)).toThrow();
      expect(() =>
        restorePair(
          { ...history, cleanup: { ...evidence, desktop: { report, receipt: retired } } },
          other,
          peer
        )
      ).toThrow();
      expect(other.select).not.toHaveBeenCalled();
      expect(() =>
        restorePair(history, other, {
          ...peer,
          select() {
            throw new Error("lost");
          }
        })
      ).toThrow("lost");
      expect(other.select).toHaveBeenCalledTimes(1);
      expect(peer.selected(history)).toBeNull();
      const marker = join(host.privateDir, "lab-desktop", next.claim.run + ".restored");
      for (const delta of [
        { active: 1 },
        { unresolved: 1 },
        { stopped: false },
        { running: 1 },
        { policy: { ...local, enabled: false } }
      ]) {
        const prior = { ...state };
        const read = retainedFiles.readRetained;
        const moved = vi.spyOn(retainedFiles, "readRetained").mockImplementationOnce((...args) => {
          const bytes = read(...args);
          Object.assign(state, delta);
          return bytes;
        });
        try {
          expect(() => {
            peer.select(history);
          }).toThrow();
          expect(moved).toHaveBeenCalledOnce();
          expect(existsSync(marker)).toBe(false);
        } finally {
          moved.mockRestore();
          Object.assign(state, prior);
        }
        expect(peer.selected(history)).toBeNull();
      }
      expect(restore()).toBe(candidateId(previous.claim));
      expect(restore()).toBe(restored);
      expect(other.select).toHaveBeenCalledTimes(1);
      const original = retainedFiles.readRetained;
      const busy = vi.spyOn(retainedFiles, "readRetained").mockImplementationOnce((...args) => {
        const bytes = original(...args);
        state.running = 1;
        return bytes;
      });
      try {
        expect(() => peer.selected(history)).toThrow();
        expect(busy).toHaveBeenCalledOnce();
      } finally {
        busy.mockRestore();
        state.running = 0;
      }
      expect(peer.selected(history)).toBe(restored);
      expect(other.select).toHaveBeenCalledTimes(1);
      writeFileSync(join(retained, "packages", "linux", win.client), "changed");
      expect(restore).toThrow();
    }
    expect(f.trace).toEqual(steps);
  }
);

it.each([
  [0, 30, true],
  [270, 29, true],
  [270, 30, false],
  [295, 10, false]
] as const)("启动总窗口计入桌面首检 %i 秒和后续核验 %i 秒", async (pre, post, allowed) => {
  const f = pair(),
    proof = await f.selectWriter();
  f.selectDesktop();
  const raw = f.command("start"),
    client = f.client(raw);
  let elapsed = 0,
    observations = 0,
    answered = 0;
  const delayed = {
    ...client,
    observe: () => {
      if (observations++ === 0) elapsed += pre * 1000;
      return client.observe();
    },
    refresh: (nonce: string) => {
      const response = client.refresh(nonce);
      if (++answered === 2) elapsed += post * 1000;
      return response;
    }
  };
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const action = () => startDesktop(delayed, f.prepared, raw, proof, f.launch);
  try {
    if (allowed) expect(action()).toBe(true);
    else expect(action).toThrow();
  } finally {
    clock.mockRestore();
  }
  expect(elapsed).toBe((pre + post) * 1000);
  expect(f.launch).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("未选中的交叉包损坏，不能用本机证明替代对端选版回执", async () => {
  const f = pair(),
    writer = await f.selectWriter();
  writeFileSync(join(f.path, "linux", win.client), "混装");
  expect(f.selectDesktop).toThrow();
  await expect(f.startWriter(writer)).rejects.toThrow();
  expect(f.trace).toEqual([]);
  expect(f.query()).toBe("hold");
});

it.each(["stage", "start"] as const)("168 在 %s 首签后失去派发许可，新挑战阻止生效", async (action) => {
  const f = pair();
  const writer = await f.selectWriter();
  if (action === "start") f.selectDesktop();
  const raw = f.command(action),
    client = f.client(raw);
  const nonces = new Set<string>();
  const stopped = {
    ...client,
    refresh: (nonce: string) => {
      nonces.add(nonce);
      const value = client.refresh(nonce);
      f.queue.stop();
      return value;
    }
  };
  if (action === "stage") {
    expect(() => stageDesktop(stopped, f.prepared, "sealed")).toThrow();
    expect(() => readDesktopStage(client, f.prepared)).toThrow();
  } else expect(() => startDesktop(stopped, f.prepared, raw, writer, f.launch)).toThrow();
  expect(nonces.size).toBeGreaterThan(1);
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.query()).toBe("hold");
});

it("两端均已选版，建库期间停调度，未启动的两端均不再消费旧回执", async () => {
  const f = pair();
  const writer = await f.selectWriter(),
    desktop = f.selectDesktop();
  f.after("prepare", () => {
    f.queue.stop();
  });
  await expect(f.startWriter(desktop)).rejects.toThrow();
  expect(() => f.startClient(writer)).toThrow();
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.trace).toEqual(["prepare", "stop"]);
  expect(f.query()).toBe("hold");
});

it.each(["freeze", "remove", "archive", "release"] as const)(
  "在 %s 步骤停止，迟到的两端命令不能启动、再删或补签",
  async (phase) => {
    const f = pair();
    const writer = await f.selectWriter(),
      desktop = f.selectDesktop();
    expect(f.startClient(writer)).toBe(true);
    await f.startWriter(desktop);
    f.connect();
    f.after(phase, () => {
      f.writer.reserve(f.command("stop"));
    });
    const retire = () => f.writer.retire(f.command("retire"));
    const collect = () => f.writer.collect(f.command("collect"));
    if (phase === "release") {
      await retire();
      await expect(collect()).rejects.toThrow();
    } else await expect(retire()).rejects.toThrow();
    const stopped = [...steps.slice(0, steps.indexOf(phase) + 1), "stop"];
    expect(f.trace).toEqual(stopped);
    await expect(retire()).rejects.toThrow();
    await expect(collect()).rejects.toThrow();
    await expect(f.startWriter(desktop)).rejects.toThrow();
    expect(() => f.startClient(writer)).toThrow();
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(f.trace).toEqual(stopped);
    expect(f.query()).toBe("hold");
    expect(f.queue.inspect().completed).toBe(0);
  }
);
