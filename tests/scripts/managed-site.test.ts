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
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { writerAddress, writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  candidateId,
  labPolicy,
  proofHash,
  signLabRecord,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import type * as Ledger from "../../scripts/cross-machine/lab-ledger.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { withManagedSite, type SiteDrivers } from "../../scripts/cross-machine/managed-site.ts";
import { installedSite } from "../../scripts/cross-machine/managed-site-linux.ts";
import { withSiteLock } from "../../scripts/cross-machine/managed-site-lock.ts";
import { readSiteRelease } from "../../scripts/cross-machine/managed-site-files.ts";
import { initializeManagedWriter } from "../../scripts/cross-machine/managed-writer.ts";

// 替换专机现场，不运行产品管理程序，不使用真实主机密钥。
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
// Windows 只替换 /proc 时钟。真实 Linux 使用原实现。
vi.mock("../../scripts/cross-machine/lab-ledger.ts", async (load) => {
  const mod = await load<typeof Ledger>();
  if (process.platform === "linux") return mod;
  const { randomUUID } = await import("node:crypto");
  const bootId = randomUUID();
  return {
    ...mod,
    LabLedger: class extends mod.LabLedger {
      constructor(base: string, generation: number) {
        super(base, generation, () => ({ bootId, uptimeMs: 100 }));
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
const controller = signLabRecord("controller", claim, keys.controller.privateKey);
function command(action: LabAction) {
  return Buffer.from(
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
}
const refuse = (): never => {
  throw Error("不应执行本轮副作用");
};
function seal(path: string, data: unknown) {
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), { flag: "wx", mode: 0o400 });
}
function local() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-site-")));
  onTestFinished(() => {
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
  return { base, config, root, file, site, drivers, serve, ledger, contain, drain };
}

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
