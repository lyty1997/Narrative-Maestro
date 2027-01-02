/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离目录串联固定写作端、选择账本、内核对端检查、签名查询及停机，不接触实际部署。
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type * as Peer from "../../apps/api/src/cli/peer.ts";
import type * as Files from "../../scripts/native/files.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Os from "../../scripts/remote/system.ts";
import type * as Inspector from "../../scripts/cross-machine/managed-linux-inspect.ts";
import type * as Entry from "../../scripts/cross-machine/managed-service-entry-policy.ts";
import type * as Binding from "../../scripts/cross-machine/managed-service-entry-binding.ts";
import { connectEntry, submitEntry } from "../../scripts/cross-machine/managed-service-entry-channel.ts";
import { exchangeWriterBytes } from "../../scripts/cross-machine/controller-channel.ts";
import { controllerWriter } from "../../scripts/cross-machine/controller-writer.ts";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  labPolicy,
  verifyLabOperation,
  proofHash,
  signLabRecord,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import {
  inspectFirstApproval,
  sealFirstApproval
} from "../../scripts/cross-machine/managed-service-approval.ts";
import * as releases from "../../scripts/cross-machine/managed-writer-release.ts";
import { reservationFor } from "../../scripts/cross-machine/lab-reservation.ts";
import { writerJournal } from "../../scripts/cross-machine/managed-writer-journal.ts";
import { baseline } from "../../scripts/cross-machine/managed-writer-retirement.ts";
import { approvedWriter } from "../../scripts/cross-machine/managed-service-approval.ts";
import { runWriterHost, withWriterMaintenance } from "../../scripts/cross-machine/managed-service-host.ts";
import { managedTasks } from "../../scripts/cross-machine/managed-service-runner.ts";
import { withSiteLock } from "../../scripts/cross-machine/managed-site-lock.ts";

// 只替换固定镜像、系统单元、已封存身份和测试进程没有的 OS 权限。保留服务、持锁、签名和套接字。
const machine = vi.hoisted(() => ({
  site: { base: "", config: "" },
  socket: "",
  asset: vi.fn(),
  key: vi.fn(),
  installed: vi.fn(),
  check: vi.fn(),
  scope: vi.fn(),
  binding: vi.fn(),
  image: vi.fn(),
  writerKey: vi.fn(),
  snapshot: vi.fn(),
  unit: vi.fn(),
  stop: vi.fn(),
  history: vi.fn(),
  quiet: vi.fn(),
  activity: vi.fn(),
  prompt: vi.fn(),
  uid: 911
}));
// 仅替换专机公钥的实物，保留固定实例、账号、来源和签名校验。
const keyText = vi.hoisted(() => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "S".repeat(42));
vi.mock("../../scripts/cross-machine/dedicated.ts", async (load) => {
  const d = await load<typeof Dedicated>();
  const { inventory } = await import("../../scripts/cross-machine/lab.ts");
  const { digest } = await import("../../scripts/native/package.ts");
  return {
    ...d,
    dedicatedSlot: inventory.refine(
      (s) =>
        s.hostKey === digest(keyText) &&
        d.dedicatedSlot.safeParse({
          ...s,
          hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51"
        }).success
    )
  };
});
vi.mock("node:sea", () => ({ getAsset: machine.asset }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: machine.prompt,
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    close: vi.fn()
  })
}));
vi.mock("../../scripts/cross-machine/managed-service-runner.ts", { spy: true });
vi.mock("../../scripts/cross-machine/managed-service-unit.ts", () => ({
  servicePaths: machine.site,
  requireFixedImage: machine.image,
  requireServiceUnit: machine.unit
}));
vi.mock("../../scripts/cross-machine/managed-linux-identity.ts", () => ({
  preparedWriterIdentity: machine.writerKey
}));
vi.mock("../../scripts/cross-machine/managed-linux-inspect.ts", async (load) => ({
  ...(await load<typeof Inspector>()),
  preparationSnapshot: machine.snapshot
}));
vi.mock("../../scripts/cross-machine/managed-site-linux.ts", () => ({ installedSite: machine.installed }));
vi.mock("../../scripts/cross-machine/managed-service-registry.ts", () => ({
  idleActivity: machine.activity,
  serviceHistory: machine.history
}));
vi.mock("../../scripts/cross-machine/batch-lifetime.ts", () => ({
  watchTermination(stop: AbortController) {
    machine.stop.mockImplementation(() => {
      stop.abort();
    });
    return () => undefined;
  }
}));
vi.mock("../../scripts/cross-machine/managed-service-entry-binding.ts", async (load) => ({
  ...(await load<typeof Binding>()),
  inspectEntry: machine.check
}));
vi.mock("../../scripts/cross-machine/managed-service-entry-policy.ts", async (load) => ({
  ...(await load<typeof Entry>()),
  get entrySocket() {
    return machine.socket;
  }
}));
vi.mock("../../scripts/native/files.ts", async (load) => {
  const files = await load<typeof Files>();
  return {
    ...files,
    checkedBytes: (file: string, limit?: number) =>
      file === "/var/lib/nm348-writer/private/writer.pk8"
        ? (machine.key() as Buffer)
        : files.checkedBytes(file, limit)
  };
});
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof Os>()),
  owner(path: string) {
    expect(path).toBe("/run");
  }
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Fs>();
  return {
    ...fs,
    chownSync(path: string, uid: number, gid: number) {
      expect([path, uid, gid]).toEqual([machine.socket, 0, 911]);
    },
    lstatSync(path: string, options?: Fs.StatOptions) {
      const stat = fs.lstatSync(path, options);
      return stat?.isSocket() && path === machine.socket ? Object.assign(stat, { uid: 0, gid: 911 }) : stat;
    }
  };
});
vi.mock("../../apps/api/src/cli/peer.ts", async (load) => {
  const kernel = await load<typeof Peer>();
  return {
    async peerUid(socket: Socket) {
      const uid = await kernel.peerUid(socket);
      if (uid === undefined || uid !== process.getuid?.()) return undefined;
      return "server" in socket && socket.server ? machine.uid : 0;
    }
  };
});

const sha = (n: number) => n.toString(16).padStart(64, "0");
const run = sha(1).slice(-24);
const instance = "35d23f71-14f3-4621-a6ff-ec6451273084";
const slot = {
  slot: run,
  writer: "192.168.0.164",
  linux: { instance: writerInstance, user: "nm-lab-writer" },
  windows: { instance, user: "nm-lab-a" },
  windowsB: { instance, user: "nm-lab-b" },
  hostKey: digest(keyText),
  version: "1.5.15",
  packages: { windows: sha(1), linux: sha(2) }
};
const pair = () => generateKeyPairSync("ed25519");
const roles = { controller: pair(), writer: pair(), desktop: pair(), native: pair(), cross: pair() };
const keys = Object.fromEntries(
  Object.entries(roles).map(([name, k]) => [
    name,
    k.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
  ])
);
const common = { campaign: sha(9).slice(-24), generation: 1 };
const images = { writerManager: sha(3), desktopManager: sha(4), writerRunner: sha(5), desktopRunner: sha(6) };
const policy = labPolicy.parse({
  ...common,
  ...images,
  keys,
  enabled: true,
  revoked: [],
  writerUid: 1001,
  windowsA: "S-1-5-21-1-2-3-1002",
  windowsB: "S-1-5-21-1-2-3-1003"
});
const source = {
  repository: "lyty1997/Narrative-Maestro",
  commit: "a".repeat(40),
  version: slot.version,
  adapter: sha(7),
  migrations: sha(8),
  lock: sha(9)
} as const;
const native = signLabRecord(
  "native",
  { ...common, source, tools: sha(10), package: sha(1) },
  roles.native.privateKey
);
const cross = signLabRecord(
  "cross",
  { ...common, source, tools: sha(11), package: sha(2), workbench: digest("old-web") },
  roles.cross.privateKey
);
const controller = signLabRecord(
  "controller",
  {
    ...common,
    ...images,
    slot,
    run,
    batch: sha(2).slice(-24),
    nativeProof: proofHash(native),
    crossProof: proofHash(cross),
    scenario: "workbench",
    build: "windows",
    round: 1
  },
  roles.controller.privateKey
);
function command(action: LabAction) {
  const value = signLabRecord(
    "command",
    { ...common, run, request: proofHash(controller), action },
    roles.controller.privateKey
  );
  return Buffer.from(JSON.stringify({ controller, native, cross, command: value }));
}
const transfer = {
  pins: {
    node: sha(13),
    gate: sha(14),
    hostKey: slot.hostKey,
    writer: digest(policy.keys.writer + "\n"),
    key: sha(15),
    fingerprint: "SHA256:" + "A".repeat(43),
    source: "192.168.0.163"
  },
  entry: sha(16),
  prepare: sha(17),
  uid: 911,
  port: 22
};
const actual = {
  manager: images.writerManager,
  runner: images.writerRunner,
  writerKey: transfer.pins.writer,
  unit: sha(18),
  transfer: sha(19)
};
const measure = () => actual;
const idle = () => sha(20);
const unsupported = (): never => {
  throw Error("不允许启动或清理");
};

function fixture(tty = false) {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true });
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-h-")));
  Object.assign(machine.site, { config: join(parent, "policy"), base: join(parent, "service") });
  const { config, base } = machine.site;
  machine.socket = join(parent, "host.sock");
  onTestFinished(() => {
    if (original) Object.defineProperty(process.stdin, "isTTY", original);
    else Reflect.deleteProperty(process.stdin, "isTTY");
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(parent, { force: true, recursive: true });
  });
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, "policy.json"), JSON.stringify(policy), { mode: 0o400 });
  machine.uid = 911;
  machine.scope.mockReturnValue({
    account: "nm-lab-transfer",
    uid: 911,
    instance: writerInstance,
    port: 22,
    source: transfer.pins.source,
    key: transfer.pins.key,
    fingerprint: transfer.pins.fingerprint
  });
  machine.binding.mockReturnValue(actual.transfer);
  machine.activity.mockReturnValue({ history: undefined, pending: [], disabled: [], expired: 0 });
  machine.quiet.mockImplementation((expected: string) => {
    expect(expected).toBe(actual.transfer);
  });
  machine.check.mockReturnValue({ scope: machine.scope, binding: machine.binding, quiet: machine.quiet });
  machine.asset.mockImplementation((key: string) => {
    expect(key).toBe("pins");
    return new TextEncoder().encode(
      JSON.stringify({
        slot,
        gate: transfer.pins.gate,
        node: transfer.pins.node,
        worker: images.writerRunner,
        client: "192.168.0.168"
      })
    );
  });
  machine.key.mockImplementation(() => roles.writer.privateKey.export({ type: "pkcs8", format: "der" }));
  machine.unit.mockReturnValue(actual.unit);
  machine.image.mockReturnValue(actual.manager);
  machine.writerKey.mockReturnValue(actual.writerKey);
  machine.snapshot.mockReturnValue({ registrar: false, checkpoint: idle() });
  machine.installed.mockReturnValue({
    idle: () => true,
    identity: () => ({
      ...actual,
      instance: writerInstance,
      address: slot.writer,
      hostKey: slot.hostKey,
      isolated: true,
      service: {
        uid: 1001,
        gid: 1001,
        name: slot.linux.user,
        dir: "/home/nm-lab-writer",
        shell: "/usr/sbin/nologin"
      }
    })
  });
  const ports = {
    idle: vi.fn(() => true),
    start: vi.fn(unsupported),
    open: vi.fn(unsupported),
    audit: vi.fn(unsupported),
    hold: vi.fn(unsupported),
    stopped: vi.fn(unsupported)
  };
  async function approve() {
    const authority = inspectFirstApproval(machine.site, measure, idle);
    await sealFirstApproval(machine.site, authority, measure, idle);
  }
  const client = controllerWriter(
    {
      bytes: 1,
      exchange(frame, signal, answer) {
        return connectEntry(signal, (socket, active) =>
          exchangeWriterBytes({ input: socket, output: socket, payload: unsupported }, frame, active, answer)
        );
      }
    },
    () => policy,
    AbortSignal.timeout(5000)
  );
  return { base, config, client, ports, approve, start: () => runWriterHost(transfer, ports) };
}

// 在独立授权目录中重建已结算的一轮和下一次尚未启动的换版，不开业务或传送服务。
async function maintenance() {
  const f = fixture(true);
  await f.approve();
  const raw = command("stage");
  const op = verifyLabOperation(policy, raw);
  const a = reservationFor(op);
  const b = {
    ...a,
    run: sha(40).slice(-24),
    batch: sha(42).slice(-24),
    candidate: sha(44),
    request: sha(45)
  };
  const ledger = new LabLedger(f.base, policy.generation);
  const journal = writerJournal(f.base, policy);
  const removed = ["A", "E"].map((letter, i) => ({
    deviceId: "0195aaf0-5a4c-7101-9090-55555555555" + String(i),
    fingerprint: "SHA256:" + letter.repeat(43)
  }));
  const body = {
    machine: writerInstance,
    run,
    rows: removed.map((item) => ({
      ...item,
      created: "2026-01-01T00:00:00.000001Z",
      disabled: "2026-01-01T01:00:00.000002Z"
    }))
  };
  const history = { ...body, sha256: digest(JSON.stringify(body)) };
  const registration = {
    registry: { transportUid: 1002, devices: [], removed },
    keys: "",
    hostKey: keyText,
    port: 22
  };
  const activity = { history, pending: [], disabled: [], expired: 0 };
  const archive = baseline({ ...registration, ...activity });
  machine.activity.mockReturnValue(activity);
  const initial = machine.installed() as { identity: () => unknown };
  const site = { ...initial, idle: vi.fn(() => true), registration: () => structuredClone(registration) };
  machine.installed.mockReturnValue(site);
  const folder = join(f.base, "candidates", a.candidate);
  mkdirSync(folder, { mode: 0o700 });
  for (const [file, content] of [
    ["cross.json", JSON.stringify(cross)],
    ["native.json", JSON.stringify(native)],
    ["workbench", "old-web"]
  ] as const)
    writeFileSync(join(folder, file), content, { mode: 0o400, flag: "wx" });
  ledger.openBatch(a);
  ledger.reserve(a);
  journal.select(1, {
    run,
    request: a.request,
    candidate: a.candidate,
    stage: op.commandHash,
    staged: true,
    baseline: sha(21),
    start: sha(22),
    job: sha(23),
    running: true,
    retire: sha(24),
    devices: [sha(25), sha(26)],
    archive,
    collect: sha(27),
    cleared: true,
    rollback: false
  });
  ledger.finish(a, "passed");
  ledger.closeBatch({ batch: a.batch, candidate: a.candidate });
  ledger.openBatch(b);
  ledger.reserve(b);
  journal.select(2, {
    run: b.run,
    request: b.request,
    candidate: b.candidate,
    stage: sha(29),
    staged: true,
    baseline: archive,
    start: null,
    job: null,
    running: false,
    retire: null,
    devices: null,
    archive: null,
    collect: null,
    cleared: false,
    rollback: false
  });
  const use = (visit: Parameters<typeof withWriterMaintenance>[2]) =>
    withWriterMaintenance(transfer, f.ports, visit);
  const restore = () => use(({ manager }) => Promise.resolve(manager.restoreSelection(raw)));
  return { f, a, b, raw, ledger, journal, site, folder, registration, use, restore };
}

describe.runIf(process.platform === "linux")("停用维护", () => {
  it.each(["登记", "归档", "撤销"] as const)("原件读完%s变化必须回滚选择且保持停机", async (cause) => {
    const { ledger, journal, b, restore, registration, f } = await maintenance();
    const status = ledger.stop();
    const verify = releases.verifyWriterRelease;
    const change = vi.spyOn(releases, "verifyWriterRelease").mockImplementationOnce((...args) => {
      const id = verify(...args);
      if (cause === "登记") registration.keys = "extra";
      if (cause === "归档")
        machine.activity.mockReturnValueOnce({ history: undefined, pending: [], disabled: [], expired: 0 });
      if (cause === "撤销") mkdirSync(join(f.config, "STOPPED"));
      return id;
    });
    await expect(restore()).rejects.toThrow();
    expect(change).toHaveBeenCalledOnce();
    expect(journal.selected()?.candidate).toBe(b.candidate);
    expect(journal.get(b.run)?.rollback).toBe(false);
    expect(ledger.status()).toEqual(status);
    expect(f.ports.start).not.toHaveBeenCalled();
  });
  it("原件读完现场重新忙碌，不能提交回退再报错", async () => {
    const { ledger, site, journal, b, restore } = await maintenance();
    const status = ledger.stop();
    const verify = releases.verifyWriterRelease;
    const change = vi.spyOn(releases, "verifyWriterRelease").mockImplementationOnce((...args) => {
      const id = verify(...args);
      site.idle.mockReturnValue(false);
      return id;
    });
    await expect(restore()).rejects.toThrow();
    expect(change).toHaveBeenCalledOnce();
    expect(journal.selected()?.candidate).toBe(b.candidate);
    expect(journal.get(b.run)?.rollback).toBe(false);
    expect(ledger.status()).toEqual(status);
  });
  it("明确停止后持锁复核并幂等选回上轮原件，原运行入口仍被拒绝", async () => {
    const { a, b, ledger, journal, raw, f, use, restore } = await maintenance();
    await expect(restore()).rejects.toThrow();
    expect(journal.selected()?.candidate).toBe(b.candidate);
    const status = ledger.stop();
    let stale: (() => string) | undefined;
    let oldFile: (() => number) | undefined;
    await use(async ({ manager, observe, host }) => {
      expect(Object.keys(manager)).toEqual(["restoreSelection"]);
      expect(Object.keys(host)).toEqual(["measure"]);
      expect(observe()).toMatchObject({ stopped: true, running: 0, active: 0, unresolved: 0 });
      await expect(withSiteLock(f.base, () => Promise.resolve())).rejects.toThrow();
      const release = host.measure(a.candidate);
      oldFile = () => release.openWorkbench();
      stale = () => manager.restoreSelection(raw);
      expect(stale()).toBe(a.candidate);
    });
    expect(stale).toBeDefined();
    expect(stale).toThrow();
    expect(oldFile).toThrow();
    expect(await restore()).toBe(a.candidate);
    expect(journal.selected()?.candidate).toBe(a.candidate);
    expect(journal.get(b.run)?.rollback).toBe(true);
    expect(ledger.status()).toEqual(status);
    expect(ledger.lookup(b.run)?.outcome).toBeNull();
    expect(() => approvedWriter(machine.site, measure)).toThrow();
    expect(machine.check).toHaveBeenCalledWith(transfer, "disabled");
    expect(machine.quiet).toHaveBeenCalledWith(actual.transfer);
    expect(machine.unit).toHaveBeenCalledWith("approval");
    expect(machine.scope).not.toHaveBeenCalled();
    expect(f.ports.start).not.toHaveBeenCalled();
    expect(f.ports.open).not.toHaveBeenCalled();
    expect(existsSync(machine.socket)).toBe(false);
    await withSiteLock(f.base, () => Promise.resolve());
  });
  it.each(["占锁", "进程", "现场", "传送", "撤销", "登记", "旧件", "已启动", "归档", "断代"] as const)(
    "遇到%s异常保留失败选择和原用量",
    async (cause) => {
      const { f, b, ledger, journal, registration, site, folder, restore } = await maintenance();
      const status = ledger.stop();
      if (cause === "进程") f.ports.idle.mockReturnValue(false);
      if (cause === "现场") site.idle.mockReturnValue(false);
      if (cause === "传送") machine.quiet.mockImplementationOnce(unsupported);
      if (cause === "撤销") mkdirSync(join(f.config, "STOPPED"));
      if (cause === "登记") registration.keys = "unexpected";
      if (cause === "旧件") rmSync(join(folder, "workbench"));
      if (cause === "已启动")
        journal.update(2, b.request, (row) => {
          row.start = sha(50);
        });
      if (cause === "归档")
        machine.activity.mockReturnValueOnce({ history: undefined, pending: [], disabled: [], expired: 0 });
      if (cause === "断代") machine.unit.mockReturnValueOnce(sha(60));
      if (cause === "占锁")
        await withSiteLock(f.base, async () => {
          await expect(restore()).rejects.toThrow();
        });
      else await expect(restore()).rejects.toThrow();
      expect(journal.selected()?.candidate).toBe(b.candidate);
      expect(journal.get(b.run)?.rollback).toBe(false);
      expect(ledger.status()).toEqual(status);
      expect(f.ports.open).not.toHaveBeenCalled();
      expect(f.ports.start).not.toHaveBeenCalled();
      await withSiteLock(f.base, () => Promise.resolve());
    }
  );
});

type Fixture = ReturnType<typeof fixture>;

async function withHost(f: Fixture, exercise: (serving: Promise<void>) => Promise<void>) {
  await f.approve();
  const serving = f.start();
  try {
    await Promise.race([
      serving.then(() => {
        throw Error("提前停止");
      }),
      vi.waitFor(
        () => {
          expect(machine.scope.mock.calls.length).toBeGreaterThanOrEqual(2);
        },
        {
          interval: 10,
          timeout: 1500
        }
      )
    ]);
    await exercise(serving);
  } finally {
    machine.stop();
    try {
      await serving;
    } finally {
      expect(existsSync(machine.socket)).toBe(false);
      await withSiteLock(f.base, () => Promise.resolve());
      expect(f.ports.start).not.toHaveBeenCalled();
      expect(f.ports.open).not.toHaveBeenCalled();
      expect(f.ports.audit).not.toHaveBeenCalled();
      expect(f.ports.stopped).not.toHaveBeenCalled();
    }
  }
}

describe.runIf(process.platform === "linux")("164 固定管理端组合", () => {
  it("同一受管入口用真实套接字验签查账与原号停机，释放锁且不建库", async () => {
    const f = fixture();
    await withHost(f, async (serving) => {
      expect(machine.check).toHaveBeenCalledExactlyOnceWith(transfer, "active");
      expect(managedTasks).toHaveBeenCalledTimes(1);
      const local = vi.mocked(managedTasks).mock.calls[0]?.[0];
      if (!local) throw Error("未接入执行器");
      expect(local.selected()).toBeUndefined();
      expect(local.history()).toBeUndefined();
      expect(machine.history).toHaveBeenCalledOnce();
      await expect(withSiteLock(f.base, () => Promise.resolve())).rejects.toThrow();
      const before = await f.client.status(command("check"));
      expect(before).toMatchObject({ batches: 0, rounds: 0, stopped: null });
      await expect(submitEntry(command("open"), AbortSignal.timeout(3000))).rejects.toThrow();
      expect((await f.client.status(command("check"))).checkpoint).toBe(before.checkpoint);
      await f.client.stop(command("stop"), {
        before,
        openPermitted: false,
        opened: false,
        reservePermitted: false,
        reserved: false
      });
      expect(new LabLedger(f.base, 1).status()).toMatchObject({ batches: 0, rounds: 0, stopped: "manual" });
      await expect(f.client.status(command("check"))).rejects.toThrow();
      vi.advanceTimersByTime(1000);
      await serving;
      expect(machine.stop).not.toHaveBeenCalled();
    });
    await expect(f.start()).rejects.toThrow();
    expect(existsSync(machine.socket)).toBe(false);
  });
  it("错误传送身份没有回执，同一服务仍能核对正确身份", async () => {
    const f = fixture();
    await withHost(f, async () => {
      machine.uid = 912;
      await expect(f.client.status(command("check"))).rejects.toThrow();
      machine.uid = 911;
      expect(await f.client.status(command("check"))).toMatchObject({ batches: 0, rounds: 0, stopped: null });
    });
  });
  it("停机时切断未写完的连接，收回监听并交还生命周期锁", async () => {
    const f = fixture();
    await withHost(f, async (serving) => {
      await connectEntry(AbortSignal.timeout(3000), async (socket) => {
        socket.write(Buffer.from("NM348/1 {"));
        machine.stop();
        await serving;
        expect(existsSync(machine.socket)).toBe(false);
      });
    });
    expect(new LabLedger(f.base, 1).status()).toMatchObject({ batches: 0, rounds: 0, stopped: null });
  });
  it("已绑定的入口发生变化，后续请求无回执，服务按故障收尾", async () => {
    const f = fixture();
    let listenerError: unknown;
    const failure = withHost(f, async (serving) => {
      await f.client.status(command("check"));
      machine.scope.mockImplementationOnce(unsupported);
      await expect(f.client.status(command("check"))).rejects.toThrow();
      await serving.catch((error: unknown) => {
        listenerError = error;
      });
    });
    const error = await failure.catch((cause: unknown) => cause);
    // finally 中的锁、套接字或零副作用断言必须独立生效，不能充当监听失败。
    expect(listenerError).toBeInstanceOf(Error);
    expect(error).toBe(listenerError);
    expect(new LabLedger(f.base, 1).status()).toMatchObject({ batches: 0, rounds: 0, stopped: null });
  });
  it("未核准、身份变化或缺少退役适配都不能进入待命", async () => {
    const f = fixture();
    await expect(f.start()).rejects.toThrow();
    await f.approve();
    machine.binding.mockReturnValue(sha(21));
    await expect(f.start()).rejects.toThrow();
    machine.binding.mockReturnValue(actual.transfer);
    Reflect.deleteProperty(f.ports, "stopped");
    await expect(f.start()).rejects.toThrow();
    expect(machine.scope).not.toHaveBeenCalled();
    expect(f.ports.open).not.toHaveBeenCalled();
    expect(existsSync(machine.socket)).toBe(false);
  });
  it("本机 CHECK 只复核预备绑定，不建账或开放收件", async () => {
    const f = fixture(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    machine.prompt.mockResolvedValueOnce("CHECK");
    await f.start();
    expect(log).toHaveBeenCalledWith("CHECK OK - NO CHANGE");
    expect(machine.check).toHaveBeenCalledExactlyOnceWith(transfer, "disabled");
    expect(machine.snapshot).toHaveBeenCalledOnce();
    expect(machine.scope).not.toHaveBeenCalled();
    expect(f.ports.open).not.toHaveBeenCalled();
    expect(existsSync(f.base)).toBe(false);
    expect(existsSync(machine.socket)).toBe(false);
  });
  it.each(["node", "gate", "hostKey"] as const)("本机核准拒绝与固定管理器不同的 %s 绑定", async (key) => {
    const f = fixture(true);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    machine.prompt.mockResolvedValueOnce("CHECK");
    await expect(
      runWriterHost({ ...transfer, pins: { ...transfer.pins, [key]: sha(22) } }, f.ports)
    ).rejects.toThrow();
    expect(machine.prompt).toHaveBeenCalledTimes(1);
    expect(machine.asset).toHaveBeenCalledExactlyOnceWith("pins");
    expect(machine.check).not.toHaveBeenCalled();
    expect(existsSync(f.base)).toBe(false);
  });
  it("本机检查只复核停用身份，传送件损坏仍可封住准入", async () => {
    const f = fixture(true);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    machine.check.mockImplementationOnce(unsupported);
    machine.prompt.mockResolvedValueOnce("CHECK").mockResolvedValueOnce("STOP");
    await expect(f.start()).rejects.toThrow();
    expect(machine.check).toHaveBeenCalledExactlyOnceWith(transfer, "disabled");
    machine.asset.mockImplementation(unsupported);
    await f.start();
    expect(machine.asset).toHaveBeenCalledTimes(1);
    expect(existsSync(join(f.config, "STOPPED"))).toBe(true);
    expect(existsSync(f.base)).toBe(false);
    expect(machine.scope).not.toHaveBeenCalled();
  });
});
