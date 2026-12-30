/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合独立账本、双包目录和两端签名，核对交叉放行、停止与同号清退。
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

function candidate(root: string) {
  const incoming = join(root, "incoming");
  mkdirSync(incoming);
  const temp = join(root, "input");
  mkdirSync(temp);
  const packages = { windows: image(temp, "windows"), linux: image(temp, "linux") };
  const source = {
    repository: "lyty1997/Narrative-Maestro",
    version,
    commit: "a".repeat(40),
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
    slot: run,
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
    run,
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
          { ...binding, run, action, request: proofHash(controller) },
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

function pair() {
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
  initializeSoakQueue(root, local, ledger.status(), monitor);
  const queue = new SoakQueue(
    root,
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
    expect(f.trace).toEqual(steps);
  }
);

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
