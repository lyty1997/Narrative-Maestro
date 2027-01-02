/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在私有临时目录验证首次核准、中途断开、历史用量和独立停用。
 */
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type * as Files from "../../scripts/native/files.ts";
import type * as Batch from "../../scripts/cross-machine/batch-policy.ts";
import { runWriterManager, type FixedService } from "../../scripts/cross-machine/managed-service.ts";
import { digest } from "../../scripts/native/package.ts";
import { labPolicy } from "../../scripts/cross-machine/lab-admission.ts";
import { LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { withSiteLock } from "../../scripts/cross-machine/managed-site-lock.ts";
import {
  approvedWriter,
  disableLocalWriter,
  inspectFirstApproval,
  localStopPresent,
  sealFirstApproval
} from "../../scripts/cross-machine/managed-service-approval.ts";

// 保留实际的本机封存、独占、重启和 SQLite。系统单元、终端、原机文件和外设
// 全部由隔离夹具提供，测试进程绝不读取本机的管理凭据。
const machine = vi.hoisted(() => ({
  paths: { base: "", config: "" },
  read: vi.fn<() => Buffer>(),
  identity: vi.fn(),
  measure: vi.fn(),
  unit: vi.fn(),
  stop: vi.fn(),
  idle: vi.fn(),
  termination: vi.fn(),
  installer: vi.fn()
}));
vi.mock("../../scripts/native/files.ts", async (load) => {
  const original = await load<typeof Files>();
  return {
    ...original,
    checkedBytes: (path: string, limit?: number) =>
      path === "/var/lib/nm348-writer/private/writer.pk8"
        ? machine.read()
        : original.checkedBytes(path, limit)
  };
});
vi.mock("node:sea", () => ({
  getAsset: () => new TextEncoder().encode('{"gate":"fixture","slot":{"hostKey":"sample"}}')
}));
vi.mock("../../scripts/cross-machine/batch-policy.ts", async (load) => {
  const { z } = await import("zod");
  return {
    ...(await load<typeof Batch>()),
    pins: z.strictObject({ gate: z.string(), slot: z.strictObject({ hostKey: z.string() }) })
  };
});
vi.mock("../../scripts/cross-machine/managed-linux-identity.ts", () => ({
  preparedWriterIdentity: machine.identity
}));
vi.mock("../../scripts/cross-machine/managed-site-linux.ts", () => ({ installedSite: machine.installer }));
vi.mock("../../scripts/cross-machine/managed-service-unit.ts", () => ({
  servicePaths: machine.paths,
  requireServiceUnit: machine.unit
}));
vi.mock("../../scripts/cross-machine/managed-service-console.ts", () => ({
  serviceMeasurement: machine.measure
}));
vi.mock("../../scripts/cross-machine/managed-service-registry.ts", () => ({ idleActivity: machine.idle }));
vi.mock("../../scripts/cross-machine/batch-lifetime.ts", () => ({ watchTermination: machine.termination }));

const publicText = () =>
  generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64url");
function fixture() {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "nm348-first-")));
  onTestFinished(() => {
    rmSync(parent, { recursive: true, force: true });
  });
  const config = join(parent, "cfg");
  const base = join(parent, "state");
  mkdirSync(config, { mode: 0o700 });
  const path = join(config, "policy.json");
  const writer = generateKeyPairSync("ed25519");
  const local = labPolicy.parse({
    campaign: "d".repeat(24),
    generation: 1,
    enabled: true,
    keys: {
      writer: writer.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      desktop: publicText(),
      controller: publicText(),
      native: publicText(),
      cross: publicText()
    },
    writerManager: digest("fixed"),
    desktopManager: digest("win"),
    writerRunner: digest("worker"),
    desktopRunner: digest("client"),
    writerUid: 1001,
    windowsA: "S-1-5-21-1-2-3-1002",
    windowsB: "S-1-5-21-1-2-3-1003",
    revoked: []
  });
  writeFileSync(path, JSON.stringify(local), { mode: 0o400 });
  const site = { config, base };
  const actual = {
    manager: local.writerManager,
    runner: local.writerRunner,
    writerKey: digest(local.keys.writer + "\n"),
    unit: digest("restricted"),
    transfer: digest("fixed-id")
  };
  const measure = () => actual;
  const idle = () => digest("empty");
  const show = () => inspectFirstApproval(site, measure, idle);
  const first = show();
  const accept = () => sealFirstApproval(site, first, measure, idle);
  const open = () => approvedWriter(site, measure);
  return { site, actual, path, show, local, accept, measure, first, open, writer };
}

describe.runIf(process.platform === "linux")("164 仅限本机首次核准", () => {
  test("只读预检不落盘，首次核准后原号与扣次保留，不能重建或重签", async () => {
    const f = fixture();
    expect(existsSync(f.site.base)).toBe(false);
    expect(readdirSync(f.site.config)).toEqual(["policy.json"]);
    const initial = await f.accept();
    expect(initial).toMatchObject({ batches: 0, rounds: 0, stopped: null });
    const ledger = new LabLedger(f.site.base, 1);
    const request = {
      run: "a".repeat(24),
      batch: "b".repeat(24),
      candidate: digest("candidate"),
      scenario: digest("workbench"),
      request: digest("one")
    };
    ledger.openBatch(request);
    expect(ledger.reserve(request).fresh).toBe(true);
    await expect(f.accept()).rejects.toThrow();
    expect(f.open().status).toMatchObject({ batches: 1, rounds: 1, pendingRun: request.run });
    expect(ledger.lookup(request.run)?.outcome).toBeNull();
    expect(ledger.restart()).toMatchObject({ stopped: "restart", pendingRun: request.run });
    expect(f.open).toThrow();
  });
  test.each(["runner", "manager", "writerKey", "transfer", "unit"] as const)(
    "核准期间 %s 改变，拒绝建账",
    async (property) => {
      const f = fixture();
      f.actual[property] = digest("changed");
      await expect(f.accept()).rejects.toThrow();
      expect(existsSync(f.site.base)).toBe(false);
    }
  );
  test.each(["baseline", "stop", "break"])("首次落盘中途 %s，保留现场且不可自动续办", async (fault) => {
    const f = fixture();
    const idle = () => {
      if (existsSync(join(f.site.base, "lab-ledger"))) {
        if (fault === "baseline") return digest("other");
        if (fault === "stop") disableLocalWriter(f.site);
        if (fault === "break") throw Error("power");
      }
      return f.first.baseline;
    };
    await expect(sealFirstApproval(f.site, f.first, f.measure, idle)).rejects.toThrow();
    expect(existsSync(join(f.site.config, "claimed"))).toBe(true);
    expect(existsSync(join(f.site.base, "approved"))).toBe(false);
    expect(f.open).toThrow();
    expect(f.show).toThrow();
  });
  test("首批未开，核准后初始登记与历史一起倒退也不能使用另一份起点", async () => {
    const f = fixture();
    const another = inspectFirstApproval(f.site, f.measure, () => digest("other"));
    expect(another.hash).not.toBe(f.first.hash);
    await f.accept();
    expect(f.open().baseline).toBe(f.first.baseline);
    const marker = join(f.site.base, "initial");
    renameSync(marker, marker + ".old");
    writeFileSync(marker, another.baseline, { mode: 0o400 });
    expect(f.open).toThrow();
  });
  test.each(["ledger", "root", "approval", "marker"])("丢失 %s 均不重建或置零", async (what) => {
    const f = fixture();
    await f.accept();
    const path =
      what === "root"
        ? f.site.base
        : what === "marker"
          ? join(f.site.config, "claimed")
          : join(f.site.base, what === "ledger" ? "lab-ledger" : "approved");
    renameSync(path, path + ".held");
    expect(f.open).toThrow();
    expect(f.show).toThrow();
    expect(existsSync(path)).toBe(false);
  });
  test("同一管理器占用生命周期锁时仍可本机停用，重复停止不复活", async () => {
    const f = fixture();
    await f.accept();
    await withSiteLock(f.site.base, async (check) => {
      expect(disableLocalWriter(f.site)?.stopped).toBe("manual");
      check();
      expect(localStopPresent(f.site)).toBe(true);
      expect(f.open).toThrow();
      await expect(f.accept()).rejects.toThrow();
    });
    expect(disableLocalWriter(f.site)?.stopped).toBe("manual");
    renameSync(join(f.site.config, "STOPPED"), join(f.site.config, "withheld"));
    expect(f.open).toThrow();
  });
  test("配置损坏或建账失败时仍可封住准入，不能用半套策略声称已停妥", async () => {
    const f = fixture();
    await f.accept();
    chmodSync(join(f.site.base, "policy.json"), 0o600);
    expect(() => disableLocalWriter(f.site)).toThrow();
    expect(localStopPresent(f.site)).toBe(true);
    chmodSync(join(f.site.base, "policy.json"), 0o400);
    expect(f.open).toThrow();
  });
  test("已停用的本机即使尚未建账也不能重新核准", async () => {
    const f = fixture();
    expect(disableLocalWriter(f.site)).toBeUndefined();
    await expect(f.accept()).rejects.toThrow();
    expect(existsSync(f.site.base)).toBe(false);
  });
  test("审批后本机政策换代或投递身份换号必须停止", async () => {
    const f = fixture();
    await f.accept();
    f.actual.transfer = digest("other");
    expect(f.open).toThrow();
    f.actual.transfer = digest("fixed-id");
    renameSync(f.path, f.path + ".old");
    writeFileSync(f.path, JSON.stringify({ ...f.local, generation: 2 }), { mode: 0o400 });
    expect(f.open).toThrow();
  });
});

async function boot() {
  const f = fixture();
  await f.accept();
  vi.resetAllMocks();
  Object.assign(machine.paths, f.site);
  const bytes = f.writer.privateKey.export({ format: "der", type: "pkcs8" });
  machine.read.mockReturnValue(bytes);
  machine.identity.mockReturnValue(f.actual.writerKey);
  machine.measure.mockReturnValue(f.measure);
  machine.unit.mockReturnValue(f.actual.unit);
  machine.installer.mockReturnValue({ identity: () => f.actual, idle: () => true });
  machine.idle.mockReturnValue({ history: undefined, pending: [], disabled: [], expired: 0 });
  machine.termination.mockImplementation((cancel: AbortController) => {
    machine.stop.mockImplementation(() => {
      cancel.abort();
    });
    return () => undefined;
  });
  const binding = vi.fn(() => f.actual.transfer);
  const serve = vi.fn<FixedService["serve"]>();
  const tasks = {
    idle: vi.fn(() => true),
    prepare: vi.fn(),
    launch: vi.fn(),
    awaitCompletion: vi.fn().mockResolvedValue(undefined),
    stopped: vi.fn(),
    disabledRows: vi.fn(),
    archive: vi.fn(),
    removed: vi.fn(),
    audit: vi.fn(),
    release: vi.fn(),
    contain: vi.fn(),
    drain: vi.fn().mockResolvedValue(undefined)
  };
  const start = () => runWriterManager({ binding, tasks, serve });
  return { f, bytes, binding, serve, tasks, start };
}

describe.runIf(process.platform === "linux")("固定服务持锁到排空", () => {
  test.each(["term", "local", "binding", "lost"] as const)(
    "待命期间 %s 只停止一次，不生成批次、登记或回收",
    async (mode) => {
      const { f, bytes, binding, serve, tasks, start } = await boot();
      let abortedBeforeReturn = false;
      let drainHeldLock = false;
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        serve.mockImplementationOnce(async (routes, signal) => {
          expect(signal.aborted).toBe(false);
          expect("restart" in routes).toBe(false);
          expect(machine.idle).toHaveBeenCalledWith("fixture", f.first.baseline);
          await expect(withSiteLock(f.site.base, () => Promise.resolve())).rejects.toThrow();
          expect(bytes.every((b) => b === 0)).toBe(true);
          if (mode === "term") {
            machine.stop();
            machine.stop();
          }
          if (mode === "local") disableLocalWriter(f.site);
          if (mode === "binding") binding.mockReturnValue(digest("another"));
          if (mode === "lost") renameSync(join(f.site.base, "approved"), join(f.site.base, "held"));
          vi.advanceTimersByTime(1000);
          abortedBeforeReturn = signal.aborted;
        });
        tasks.drain.mockImplementationOnce(async () => {
          await expect(withSiteLock(f.site.base, () => Promise.resolve())).rejects.toThrow();
          drainHeldLock = true;
        });
        if (mode === "term" || mode === "local") await expect(start()).resolves.toBeUndefined();
        else await expect(start()).rejects.toThrow();
        expect(serve).toHaveBeenCalledTimes(1);
        expect(abortedBeforeReturn).toBe(true);
        expect(drainHeldLock).toBe(true);
        expect(tasks.contain).toHaveBeenCalledTimes(1);
        expect(tasks.drain).toHaveBeenCalledTimes(1);
        expect(tasks.prepare).not.toHaveBeenCalled();
        expect(tasks.release).not.toHaveBeenCalled();
        await withSiteLock(f.site.base, () => Promise.resolve());
        expect(new LabLedger(f.site.base, 1).status()).toMatchObject({ batches: 0, rounds: 0 });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );
  test.each(["unit", "wrong-key", "unknown", "previous", "archive"] as const)(
    "开机 %s 不能进入收件循环",
    async (mode) => {
      const { f, serve, tasks, start } = await boot();
      if (mode === "unit") machine.unit.mockReturnValue(digest("late"));
      if (mode === "wrong-key")
        machine.read.mockReturnValue(
          generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" })
        );
      if (mode === "unknown") machine.identity.mockReturnValue(undefined);
      if (mode === "archive")
        machine.idle.mockImplementation(() => {
          throw Error("mismatch");
        });
      const ledger = new LabLedger(f.site.base, 1);
      if (mode === "previous") {
        const claim = {
          batch: "a".repeat(24),
          run: "b".repeat(24),
          candidate: digest("candidate"),
          scenario: digest("workbench"),
          request: digest("first")
        };
        ledger.openBatch(claim);
        ledger.reserve(claim);
      }
      await expect(start()).rejects.toThrow();
      expect(serve).not.toHaveBeenCalled();
      expect(tasks.prepare).not.toHaveBeenCalled();
      expect(tasks.release).not.toHaveBeenCalled();
      if (mode === "previous") expect(ledger.status()).toMatchObject({ rounds: 1, stopped: "restart" });
    }
  );
});
