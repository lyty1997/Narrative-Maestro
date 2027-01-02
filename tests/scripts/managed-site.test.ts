/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以临时封存区、真实账本和分角色签名核对写作机启动、候选测量与收尾。
 */
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { CLI_CONFIG, createUuidV7 } from "@narrative-maestro/shared";
import { sampleDevice } from "./device-sample.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";
import { removalPlan } from "../../scripts/remote/remove.ts";
import { loadHistory, saveHistory } from "../../scripts/cross-machine/removal-history.ts";
import { writerJournal } from "../../scripts/cross-machine/managed-writer-journal.ts";
import type { ConfirmDispatch } from "../../scripts/cross-machine/managed-writer-release.ts";
import { currentCheck } from "../../scripts/cross-machine/lab-reservation.ts";
import { cleanupHash } from "../../scripts/cross-machine/lab-soak.ts";
import { rootText } from "../../scripts/remote/system.ts";
import type * as System from "../../scripts/remote/system.ts";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { writerAddress, writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  candidateId,
  checkedWindow,
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import type * as Ledger from "../../scripts/cross-machine/lab-ledger.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { withManagedSite, type SiteDrivers } from "../../scripts/cross-machine/managed-site.ts";
import { installedSite } from "../../scripts/cross-machine/managed-site-linux.ts";
import { withSiteLock } from "../../scripts/cross-machine/managed-site-lock.ts";
import { readSiteRelease } from "../../scripts/cross-machine/managed-site-files.ts";
import { initializeManagedWriter } from "../../scripts/cross-machine/managed-writer.ts";
import { historyRoot, writerVolume } from "../../scripts/cross-machine/managed-writer-volume.ts";

// 替换专机现场，不运行产品管理程序，不使用真实主机密钥。
const staging = vi.hoisted(() => ({ lock: "" }));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof System>()),
  get setupLock() {
    if (!staging.lock) throw Error("缺少临时登记锁");
    return staging.lock;
  },
  rootText: vi.fn()
}));
vi.mock("../../scripts/cross-machine/managed-writer-volume.ts", { spy: true });
vi.mock("../../scripts/cross-machine/managed-site-linux.ts", () => ({ installedSite: vi.fn() }));
const hostKey = vi.hoisted(() => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "R".repeat(42));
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
// Windows 没有 /proc 时钟。Linux 的两轮归档对照也固定采样时间，单独改变归档条件，
// 其余 Linux 用例保持真实采样。账本仍用临时目录中的 SQLite。
vi.mock("../../scripts/cross-machine/lab-ledger.ts", async (load) => {
  const mod = await load<typeof Ledger>();
  const { randomUUID } = await import("node:crypto");
  const bootId = randomUUID();
  return {
    ...mod,
    LabLedger: class extends mod.LabLedger {
      constructor(base: string, generation: number) {
        super(
          base,
          generation,
          process.platform === "linux" && !staging.lock ? undefined : () => ({ bootId, uptimeMs: 100 })
        );
      }
    }
  };
});
const pair = () => generateKeyPairSync("ed25519");
const keys = { writer: pair(), desktop: pair(), controller: pair(), native: pair(), cross: pair() };
const binding = { campaign: "2".repeat(24), generation: 1 };
const managers = {
  writerManager: digest("wm"),
  writerRunner: digest("wr"),
  desktopManager: digest("dm"),
  desktopRunner: digest("dr")
};
const policy = labPolicy.parse({
  ...binding,
  ...managers,
  keys: Object.fromEntries(
    Object.entries(keys).map(([k, v]) => [
      k,
      v.publicKey.export({ type: "spki", format: "der" }).toString("base64url")
    ])
  ),
  enabled: true,
  revoked: [],
  writerUid: 1001,
  windowsA: "S-1-5-21-1-2-3-1002",
  windowsB: "S-1-5-21-1-2-3-1003"
});
const source = {
  repository: "lyty1997/Narrative-Maestro",
  version: "1.5.15",
  commit: "a".repeat(40),
  lock: digest("lock"),
  migrations: digest("59"),
  adapter: digest("one")
} as const;
const packages = { windows: digest("native"), linux: digest("cross") };
const native = signLabRecord(
  "native",
  { ...binding, source, package: packages.windows, tools: digest("163") },
  keys.native.privateKey
);
const cross = signLabRecord(
  "cross",
  { ...binding, source, package: packages.linux, tools: digest("162"), workbench: digest("web") },
  keys.cross.privateKey
);
const run = "1".repeat(24);
const windows = { instance: "35d23f71-14f3-4621-a6ff-ec6451273084", user: "nm-lab-a" };
const slot = {
  slot: run,
  version: source.version,
  packages,
  linux: { user: "nm-lab-writer", instance: writerInstance },
  writer: writerAddress,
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
const id = candidateId(claim);
function requests(task: typeof claim) {
  const controller = signLabRecord("controller", task, keys.controller.privateKey);
  return (action: LabAction) =>
    Buffer.from(
      JSON.stringify({
        native,
        cross,
        controller,
        command: signLabRecord(
          "command",
          { ...binding, run: task.run, action, request: proofHash(controller) },
          keys.controller.privateKey
        )
      })
    );
}
const command = requests(claim);
const refuse = (): never => {
  throw Error("不应执行本轮副作用");
};
function seal(path: string, data: unknown) {
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), { flag: "wx", mode: 0o400 });
}
function local(retirement = false) {
  const original = { data: JSON.stringify({ transportUid: 1002, devices: [] }) + "\n" };
  vi.mocked(rootText).mockImplementation((file, gid, mode) => {
    expect([file, gid, mode]).toEqual([CLI_CONFIG, 1001, 0o640]);
    return original.data;
  });
  const volume = { dev: 1n, bsize: 4096n, available: 1024n, freeNodes: 20n };
  vi.mocked(writerVolume).mockImplementation(() => ({ ...volume }));
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-site-")));
  if (retirement) staging.lock = join(base, "registration.lock");
  onTestFinished(() => {
    staging.lock = "";
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, "candidates", id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, "workbench");
  const config = join(base, "policy.json");
  seal(config, policy);
  seal(join(root, "native.json"), native);
  seal(join(root, "cross.json"), cross);
  seal(file, "web");
  writeFileSync(join(base, "service.lock"), "", { flag: "wx", mode: 0o600 });
  initializeManagedWriter(base, policy);
  const ledger = new LabLedger(base, policy.generation);
  const site = {
    identity: vi.fn(() => ({
      instance: writerInstance,
      address: writerAddress,
      manager: policy.writerManager,
      runner: policy.writerRunner,
      isolated: true,
      hostKey: digest(hostKey),
      service: {
        uid: 1001,
        gid: 1001,
        name: "nm-lab-writer",
        shell: "/usr/sbin/nologin",
        dir: "/home/nm-lab-writer"
      }
    })),
    registration: vi.fn(() => ({
      registry: deviceRegistry(JSON.stringify({ transportUid: 1002, devices: [] })),
      keys: "",
      hostKey,
      port: 22
    })),
    idle: vi.fn(() => true)
  };
  vi.mocked(installedSite).mockReturnValue(site);
  const contain = vi.fn(),
    drain = vi.fn(() => Promise.resolve());
  const drivers: SiteDrivers = {
    pendingRegistration: () => undefined,
    idle: () => true,
    halted: () => false,
    activity: () => ({ history: undefined, pending: [], disabled: [], expired: 0 }),
    contain,
    drain,
    prepare: refuse,
    launch: refuse,
    freeze: refuse,
    stopped: refuse,
    remove: refuse,
    disabledRows: refuse,
    archive: refuse,
    audit: refuse,
    release: refuse
  };
  type Args = Parameters<Parameters<typeof withManagedSite<void>>[3]>;
  const serve = (callback: (...params: Args) => void | Promise<void>) =>
    withManagedSite(base, keys.writer.privateKey, drivers, (...params) =>
      Promise.resolve(callback(...params))
    );
  return { base, config, root, file, site, drivers, serve, ledger, contain, drain, volume, original };
}

// 仅用合成登记和临时锁，实际执行本地选版、扣账、移除计划、归档替换和结算。
// 第一轮成功封存，第二轮在两台已经移除、尚未放行清理时注入故障。
test.runIf(process.platform === "linux").each(["normal", "volume", "nodes", "io", "collision", "lost"])(
  "跨两轮在第四台移除后复核归档，%s 时只按最终证据放行清理",
  async (fault) => {
    const f = local(true);
    const disabled: { deviceId: string; fingerprint: string; created: string; disabled: string }[] = [];
    const snapshot = f.site.registration();
    const archive = join(f.base, "disabled-devices.json");
    const history = () => loadHistory(f.base, writerInstance);
    let archives = 0,
      released = 0,
      measured = 0;
    vi.mocked(writerVolume).mockImplementation((dir) => {
      if (dir !== historyRoot || disabled.length !== 4) return { ...f.volume };
      expect(existsSync(staging.lock)).toBe(true);
      expect(archives).toBe(1);
      measured++;
      if (fault === "io") throw Error("EIO");
      return {
        ...f.volume,
        available: fault === "volume" ? 0n : 1024n,
        freeNodes: fault === "nodes" ? 0n : 10n
      };
    });
    f.site.registration.mockImplementation(() => structuredClone(snapshot));
    f.drivers.activity = () => ({ history: history(), pending: [], disabled: [], expired: 0 });
    f.drivers.disabledRows = () => Promise.resolve(disabled);
    f.drivers.freeze = () => Promise.resolve();
    f.drivers.remove = (deviceId) => {
      expect(existsSync(staging.lock)).toBe(true);
      const d = snapshot.registry.devices[0];
      if (d?.deviceId !== deviceId) throw Error("移除顺序不符");
      const plan = removalPlan(snapshot.registry, deviceId, snapshot.keys);
      disabled.push({
        deviceId,
        fingerprint: d.fingerprint,
        created: "2026-01-01T00:00:00.000001Z",
        disabled: "2026-01-01T00:00:03.000002Z"
      });
      snapshot.registry = plan.after;
      snapshot.keys = plan.remaining;
      f.original.data = plan.data;
      return Promise.resolve();
    };
    f.drivers.audit = (run) => ({ run, production: true, workbench: true, charged: 0, unresolved: 0 });
    f.drivers.release = () => {
      expect(existsSync(staging.lock)).toBe(true);
      released++;
      return Promise.resolve();
    };
    let previous: Buffer | undefined;
    await f.serve(async (writer) => {
      for (const index of [0, 1]) {
        const current = index ? "5".repeat(24) : run;
        const task = {
          ...claim,
          run: current,
          batch: index ? "4".repeat(24) : claim.batch,
          slot: { ...slot, slot: current }
        };
        const raw = requests(task);
        const op = (action: LabAction) => verifyLabOperation(policy, raw(action));
        const confirm =
          (action: LabAction): ConfirmDispatch =>
          (nonce, proof) => {
            const { request } = currentCheck(policy, op(action), nonce, proof);
            const remainingMs = 60000;
            return Promise.resolve({
              remainingMs,
              proof: signLabRecord(
                "command",
                { ...binding, action: "check", run: current, request: checkedWindow(request, remainingMs) },
                keys.controller.privateKey
              )
            });
          };
        const desktop = (action: LabAction, evidence: string) => {
          const { commandHash, requestHash } = op(action);
          return signLabRecord(
            "desktop",
            {
              ...binding,
              run: current,
              command: commandHash,
              request: requestHash,
              action,
              result: "done",
              evidence
            },
            keys.desktop.privateKey
          );
        };
        const actor = () => ({ account: createUuidV7(), tenant: createUuidV7() });
        const pack = { build: claim.build, round: claim.round, sha256: packages.windows };
        const job = { run: current, a: actor(), b: actor(), pack };
        const pair = [sampleDevice(undefined, true), sampleDevice(undefined, true)];
        const bindings = pair.map(({ device, request }, i) => {
          const actor = i ? "b" : "a";
          return { actor, ...job[actor], proof: { id: device.deviceId, request: request.sha256, pack } };
        });
        f.drivers.prepare = () => Promise.resolve(job);
        f.drivers.launch = () => Promise.resolve();
        f.drivers.stopped = () => ({
          job,
          completion: { run: current, stopped: true, bindings },
          a: true,
          b: true,
          unresolved: 0,
          drivers: 0
        });
        f.drivers.archive = (rows, expected) => {
          expect(existsSync(staging.lock)).toBe(true);
          archives++;
          saveHistory(f.base, writerInstance, current, history(), rows, expected);
          if (index && fault === "lost") throw Error("归档回执丢失");
          return Promise.resolve();
        };
        expect(writer.reserve(raw("open")).fresh).toBe(true);
        expect(writer.reserve(raw("reserve")).fresh).toBe(true);
        await writer.stage(raw("stage"), confirm("stage"));
        await writer.start(raw("start"), raw("stage"), desktop("stage", id), confirm("start"));
        snapshot.registry.devices = pair.map(({ device, request, answer }) => ({
          ...device,
          enrollment: {
            request: request.raw,
            answer: JSON.stringify({ ...answer.data, host: writerAddress, host_key: hostKey, port: 22 })
          }
        }));
        snapshot.keys = pair.map(({ request }) => authorizedKey(request.data.ssh_public_key)).join("");
        const temp = archive + "." + current;
        if (index && fault === "collision") writeFileSync(temp, "partial", { flag: "wx", mode: 0o600 });
        if (index && fault !== "normal") {
          await expect(writer.retire(raw("retire"))).rejects.toThrow();
          await expect(writer.retire(raw("retire"))).rejects.toThrow();
          await expect(writer.collect(raw("collect"))).rejects.toThrow();
          expect(f.ledger.status()).toMatchObject({ rounds: 2, pendingRun: current });
          expect(f.ledger.status().stopped).toBeTruthy();
          expect(writerJournal(f.base, policy).get(current)).toMatchObject({
            archive: null,
            cleared: false,
            collect: null
          });
          expect(history()?.rows).toHaveLength(fault === "lost" ? 4 : 2);
          expect(previous?.equals(readFileSync(archive))).toBe(fault !== "lost");
          if (fault === "collision") expect(readFileSync(temp, "utf8")).toBe("partial");
        } else {
          await writer.retire(raw("retire"));
          const report = {
            devices: pair.map(({ device }) => digest(current + ":" + device.deviceId)),
            stopped: true,
            remaining: 0,
            unresolved: 0,
            a: "revoked",
            b: "restored",
            uninstalled: 2
          };
          const clean = await writer.collect(raw("collect"));
          writer.finish(raw("collect"), {
            writer: clean,
            desktop: { report, receipt: desktop("collect", cleanupHash("desktop", report)) }
          });
          expect(f.ledger.status()).toMatchObject({ rounds: index + 1, pendingRun: null, stopped: null });
          expect(writerJournal(f.base, policy).get(current)?.cleared).toBe(true);
          expect(history()?.rows).toHaveLength(2 * (index + 1));
          previous = readFileSync(archive);
        }
        const proof = writer.reserve(raw("query")).proof;
        expect(verifyLabReceipt(policy, "writer", proof, op("query")).result).toBe(
          index && fault !== "normal" ? "hold" : "done"
        );
      }
    });
    expect(measured).toBe(1);
    expect(disabled).toHaveLength(4);
    expect(archives).toBe(["volume", "nodes", "io"].includes(fault) ? 1 : 2);
    expect(released).toBe(fault === "normal" ? 2 : 1);
    expect(existsSync(staging.lock)).toBe(false);
  }
);

test("受管入口开批和预扣前都按原登记占用复算，原号查回不重复扣次", async () => {
  const f = local();
  const compact = f.original.data;
  const full = compact.padEnd(1048576);
  f.volume.freeNodes = 4n;
  await f.serve((writer, boot) => {
    f.volume.available = 100n;
    expect(writer.preflight(command("check")).warnings).toEqual([]);
    f.original.data = full;
    expect(() => writer.preflight(command("check"))).toThrow();
    expect(() => writer.reserve(command("open"))).toThrow();
    expect(f.ledger.status()).toEqual(boot);
    f.volume.available = 400n;
    expect(writer.preflight(command("check"))).toMatchObject({
      sizes: { registry: 1048576 },
      warnings: ["registry"]
    });
    expect(writer.reserve(command("open")).fresh).toBe(true);
    f.volume.available = 100n;
    expect(() => writer.reserve(command("reserve"))).toThrow();
    expect(f.ledger.status()).toMatchObject({ batches: 1, rounds: 0, pendingRun: null });
    f.original.data = compact;
    expect(writer.reserve(command("reserve")).fresh).toBe(true);
    f.original.data = full;
    expect(() => writer.preflight(command("check"))).toThrow();
    expect(writer.reserve(command("query")).fresh).toBe(false);
    expect(f.ledger.status()).toMatchObject({ batches: 1, rounds: 1, pendingRun: run });
  });
});

test.each(["blocks", "nodes", "unknown"] as const)(
  "容量不足或不可读时拒绝预检、开批和扣次，原号仍可查回 %s",
  async (reason) => {
    const f = local();
    const probe = vi.mocked(writerVolume);
    let full = true;
    probe.mockImplementation((dir) => {
      if (!full || dir !== historyRoot) return { ...f.volume };
      if (reason === "unknown") throw new Error("unavailable");
      return { ...f.volume, ...(reason === "blocks" ? { available: 1n } : { freeNodes: 2n }) };
    });
    await f.serve((writer, boot) => {
      expect(() => writer.preflight(command("check"))).toThrow();
      expect(() => writer.reserve(command("open"))).toThrow();
      expect(f.ledger.status()).toEqual(boot);
      full = false;
      expect(writer.reserve(command("open")).fresh).toBe(true);
      full = true;
      expect(() => writer.reserve(command("reserve"))).toThrow();
      expect(f.ledger.status()).toMatchObject({ batches: 1, rounds: 0, pendingRun: null });
      full = false;
      expect(writer.reserve(command("reserve")).fresh).toBe(true);
      full = true;
      expect(writer.reserve(command("query")).fresh).toBe(false);
      expect(f.ledger.status()).toMatchObject({ batches: 1, rounds: 1, pendingRun: run });
    });
  }
);

test("只读预检复核本机两份构建与工作台，重复检查不预扣，独占持续到收尾", async () => {
  const f = local();
  let late: () => void = refuse;
  f.drivers.drain = async () => {
    await expect(withSiteLock(f.base, () => Promise.resolve())).rejects.toThrow();
  };
  await f.serve(async (writer, boot) => {
    const raw = command("check");
    const first = writer.preflight(raw);
    expect(first.warnings).toEqual([]);
    expect(writer.preflight(raw)).toEqual(first);
    expect(f.ledger.status()).toMatchObject({ batches: 0, rounds: 0, checkpoint: boot.checkpoint });
    late = () => writer.preflight(raw);
    await expect(f.serve(() => Promise.resolve())).rejects.toThrow();
  });
  expect(f.contain).toHaveBeenCalledTimes(1);
  expect(late).toThrow();
  await withSiteLock(f.base, () => Promise.resolve());
});

test("重启仅收拢未明轮，原号保留、额度不返还、不重新开工", async () => {
  const f = local();
  await f.serve((writer) => {
    expect(writer.reserve(command("open")).fresh).toBe(true);
    expect(writer.reserve(command("reserve")).fresh).toBe(true);
  });
  await f.serve((writer, state) => {
    expect(state).toMatchObject({ rounds: 1, batches: 1, pendingRun: run });
    expect(state.stopped).toBeTruthy();
    expect(() => writer.preflight(command("check"))).toThrow();
    expect(writer.reserve(command("query")).fresh).toBe(false);
  });
  expect(f.ledger.lookup(run)?.outcome).toBeNull();
});

test("错误的本机回执身份、原账本丢失均不能重建或清空状态", async () => {
  const f = local();
  const serve = vi.fn(() => Promise.resolve());
  await expect(withManagedSite(f.base, keys.cross.privateKey, f.drivers, serve)).rejects.toThrow();
  const ledger = join(f.base, "lab-ledger", "usage.sqlite");
  renameSync(ledger, ledger + ".old");
  await expect(f.serve(serve)).rejects.toThrow();
  expect(existsSync(ledger)).toBe(false);
  expect(serve).not.toHaveBeenCalled();
});

test("仅接受已封存候选原件，拒绝换包、错角色、未知文件以及同内容替换", async () => {
  const f = local();
  const release = readSiteRelease(f.base, policy, id);
  const fd = release.openWorkbench();
  closeSync(fd);
  expect(() => readSiteRelease(f.base, policy, "../" + id)).toThrow();
  const prior = join(f.base, "prior");
  renameSync(f.file, prior);
  seal(f.file, "web");
  expect(() => {
    closeSync(release.openWorkbench());
  }).toThrow();
  linkSync(f.file, join(f.base, "alias"));
  expect(() => readSiteRelease(f.base, policy, id)).toThrow();
  rmSync(join(f.base, "alias"));
  const extra = join(f.root, "extra");
  seal(extra, "unexpected");
  expect(() => readSiteRelease(f.base, policy, id)).toThrow();
  rmSync(extra);
  await f.serve((writer) => {
    const check = command("check");
    expect(writer.preflight(check).warnings).toEqual([]);
    renameSync(f.file, join(f.base, "image"));
    seal(f.file, "other");
    expect(() => writer.preflight(check)).toThrow();
    const proof = join(f.root, "native.json");
    renameSync(proof, join(f.base, "original"));
    seal(proof, cross);
    expect(() => readSiteRelease(f.base, policy, id)).toThrow();
  });
});
test.runIf(process.platform === "linux")("拒绝可写封存件和开放的策略权限", async () => {
  const f = local();
  chmodSync(f.file, 0o600);
  expect(() => readSiteRelease(f.base, policy, id)).toThrow();
  chmodSync(f.config, 0o444);
  await expect(f.serve(() => Promise.resolve())).rejects.toThrow();
});

test("准备侧归档或在途状态不明不得当空现场处理", async () => {
  const f = local();
  const before = f.drivers.activity();
  await f.serve((writer) => {
    for (const missing of [{ pending: "" }, { disabled: "" }, { expired: undefined }, { history: null }]) {
      f.drivers.activity = () => Object.assign({}, before, missing);
      expect(() => writer.preflight(command("check"))).toThrow();
    }
    f.drivers.activity = () => ({ history: undefined, pending: ["active"], disabled: [], expired: 0 });
    expect(() => writer.reserve(command("open"))).toThrow();
    expect(f.ledger.status().batches).toBe(0);
  });
});
test("预检末次空闲检查期间停用，本次不得返回可启动", async () => {
  const f = local();
  let stop = false;
  f.drivers.halted = () => stop;
  f.drivers.idle = () => {
    stop = true;
    return true;
  };
  await f.serve((writer) => {
    expect(() => writer.preflight(command("check"))).toThrow();
    expect(f.ledger.status().rounds).toBe(0);
  });
});
test("测量期间撤销候选或换代，即使原指令仍匹配也不签发新轮", async () => {
  for (const replacement of [
    { ...policy, revoked: [id] },
    { ...policy, generation: 2 }
  ]) {
    const f = local();
    f.drivers.idle = () => {
      renameSync(f.config, join(f.base, "prior-policy"));
      seal(f.config, replacement);
      return true;
    };
    await f.serve((writer) => {
      expect(() => writer.preflight(command("check"))).toThrow();
      expect(() => writer.reserve(command("open"))).toThrow();
      expect(f.ledger.status().rounds).toBe(0);
    });
  }
});
test("实际实例和登记口径每次复核，旧批占用或权限分离失败不扣账", async () => {
  const f = local();
  await f.serve((writer) => {
    const raw = command("open");
    const identity = f.site.identity();
    f.site.identity.mockReturnValueOnce({ ...identity, instance: "other" });
    expect(() => writer.reserve(raw)).toThrow();
    f.site.identity.mockReturnValueOnce({ ...identity, isolated: false });
    expect(() => writer.reserve(raw)).toThrow();
    f.site.registration.mockReturnValueOnce({ ...f.site.registration(), keys: "unaccounted" });
    expect(() => writer.reserve(raw)).toThrow();
    f.site.idle.mockReturnValueOnce(false);
    expect(() => writer.reserve(raw)).toThrow();
    expect(f.ledger.status().batches).toBe(0);
  });
});
test.each(["stop", "legacy"])("登记待核对期间只接受原轮次 %s 停机，不放行查回或其他批次", async (mode) => {
  const f = local();
  await f.serve((writer) => {
    writer.reserve(command("open"));
    writer.reserve(command("reserve"));
    const pending = { run, verify: vi.fn() };
    f.drivers.pendingRegistration = () => pending;
    expect(() => writer.reserve(command("query"))).toThrow();
    expect(f.site.identity).toHaveBeenLastCalledWith(policy, pending);
    const nonce = digest("stop");
    const wrong = requests({ ...claim, batch: "4".repeat(24) });
    expect(() => writer.stopReceipt(wrong("stop"), nonce)).toThrow();
    expect(f.ledger.status().stopped).toBeNull();
    expect(f.contain).not.toHaveBeenCalled();
    if (mode === "legacy") writer.reserve(command("stop"));
    else expect(writer.stopReceipt(command("stop"), nonce).ownership).toBe("charged");
    expect(f.ledger.status()).toMatchObject({ stopped: "manual", rounds: 1 });
    expect(f.contain).toHaveBeenCalledOnce();
  });
  expect(f.contain).toHaveBeenCalledOnce();
});
test("服务停止时中止还在等控制端的确认，释放锁前完成收尾", async () => {
  const f = local();
  let signal: AbortSignal | undefined;
  let resume: () => void = refuse;
  let pending: Promise<unknown> | undefined;
  const stop = new Error("offline");
  await expect(
    f.serve((writer) => {
      writer.reserve(command("open"));
      writer.reserve(command("reserve"));
      pending = writer.stage(command("stage"), (_nonce, _proof, abort) => {
        signal = abort;
        return new Promise((_resolve, reject) => {
          resume = () => {
            reject(stop);
          };
        });
      });
      expect(signal?.aborted).toBe(false);
      throw stop;
    })
  ).rejects.toBe(stop);
  expect(signal?.aborted).toBe(true);
  resume();
  await expect(pending).rejects.toThrow();
  expect(f.drain).toHaveBeenCalledTimes(1);
  expect(f.ledger.status().pendingRun).toBe(run);
});
