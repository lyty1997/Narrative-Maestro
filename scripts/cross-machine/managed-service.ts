/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：写作机固定程序的本机入口。控制台独立核准或停用，系统服务只打开已核准的一代。
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { getAsset } from "node:sea";
import { checkedBytes } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { watchTermination } from "./batch-lifetime.ts";
import { pins } from "./batch-policy.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { LabLedger } from "./lab-ledger.ts";
import { preparedWriterIdentity } from "./managed-linux-identity.ts";
import { approvedWriter, checkSeals, localStopPresent, stoppedWriter } from "./managed-service-approval.ts";
import { serviceMeasurement, writerConsole } from "./managed-service-console.ts";
import { idleActivity } from "./managed-service-registry.ts";
import { writerDrivers, type LocalTasks } from "./managed-service-round.ts";
import { requireServiceUnit, servicePaths } from "./managed-service-unit.ts";
import { withManagedSite } from "./managed-site.ts";
import { withSiteLock } from "./managed-site-lock.ts";
import { readSiteRelease } from "./managed-site-files.ts";
import { restoreWriterSelection, type ManagedWriter, type WriterHost } from "./managed-writer.ts";
import type { LabPolicy } from "./lab-admission.ts";
import { writerJournal } from "./managed-writer-journal.ts";
import { installedSite } from "./managed-site-linux.ts";
import { inspectWriter, writerTrust } from "./managed-writer-release.ts";
import { assertRegistration, baseline } from "./managed-writer-retirement.ts";
import { writerAdmission, type WriterAdmission } from "./managed-service-wire-admission.ts";
import { ledgerSnapshotReader } from "./managed-service-wire-status.ts";

type Routes = Parameters<Parameters<typeof withManagedSite>[3]>[0];

// 仅供编译时静态装配。不能从 argv、环境、普通制品或远程指令加载实现或提供路径。
// 接收端只能得到已有的签名操作，拿不到本机审批、重启、原始私钥或任意进程启动能力。
export interface FixedService {
  readonly binding: () => string;
  readonly tasks: LocalTasks;
  serve(routes: Routes, signal: AbortSignal, admission: WriterAdmission): Promise<void>;
}

function localKey(expected: string) {
  const fingerprint = digest(expected + "\n");
  guard(preparedWriterIdentity("/var/lib") === fingerprint);
  const bytes = checkedBytes("/var/lib/nm348-writer/private/writer.pk8", 128);
  try {
    const key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    guard(key.asymmetricKeyType === "ed25519");
    guard(createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url") === expected);
    guard(preparedWriterIdentity("/var/lib") === fingerprint);
    return key;
  } finally {
    bytes.fill(0);
  }
}

export interface WriterMaintenance {
  readonly base: string;
  readonly manager: Pick<ManagedWriter, "restoreSelection">;
  readonly host: Pick<WriterHost, "measure">;
  readonly observe: () => {
    policy: LabPolicy;
    stopped: boolean;
    active: number;
    unresolved: number;
    running: number;
  };
}

// 只由固定程序在本机控制台静态装配。重验旧核准和停机事实，不重新启动服务，
// 也不复用此前已取消的运行驱动。回调结束即失效，绝不把运行或签发能力交给回调。
export async function withStoppedWriter<T>(
  binding: () => string,
  quiet: (expected: string) => boolean,
  use: (site: WriterMaintenance) => Promise<T>
) {
  const { base } = servicePaths;
  const measure = serviceMeasurement("approval", binding);
  return withSiteLock(base, async (locked) => {
    const approved = stoppedWriter(servicePaths, measure);
    const { policy, status } = approved;
    const key = localKey(policy.keys.writer);
    const ledger = new LabLedger(base, policy.generation);
    const journal = writerJournal(base, policy);
    const trust = writerTrust(policy);
    const installed = installedSite(base);
    const { gate } = parseLabRecord(new Uint8Array(getAsset("pins")), pins);
    function idle() {
      locked();
      checkSeals(servicePaths, approved);
      guard(requireServiceUnit("approval") === approved.unit);
      guard(Object.is(quiet(approved.transfer), true) && Object.is(installed.idle(), true));
      guard(!localStopPresent(servicePaths));
      locked();
      return true;
    }
    function read() {
      return { ...installed.registration(policy), ...idleActivity(gate) };
    }
    function observe() {
      idle();
      const current = ledger.status();
      const { last, previous, count } = journal.inventory();
      guard(
        current.stopped === "manual" &&
          current.activeBatch === null &&
          current.checkpoint === status.checkpoint &&
          count === current.rounds &&
          last &&
          !last.start &&
          last.run === current.pendingRun &&
          previous?.cleared
      );
      const state = read();
      guard(
        state.history?.run === previous.run &&
          previous.archive === last.baseline &&
          baseline(state) === previous.archive
      );
      guard(
        state.keys === "" &&
          state.registry.devices.length === 0 &&
          state.pending.length === 0 &&
          state.disabled.length === 0 &&
          state.expired === 0
      );
      locked();
      return {
        policy: structuredClone(policy),
        stopped: true,
        active: state.registry.devices.length,
        unresolved: state.pending.length,
        running: 0
      };
    }
    const host = {
      idle,
      read,
      site() {
        idle();
        return { ...installed.identity(policy), local: policy, stopped: true };
      },
      measure(candidate: string) {
        locked();
        const sealed = readSiteRelease(base, policy, candidate);
        return {
          ...sealed,
          openWorkbench() {
            locked();
            return sealed.openWorkbench();
          }
        };
      }
    };
    const manager = {
      restoreSelection(raw: Uint8Array) {
        observe();
        return restoreWriterSelection({ host, ledger, journal, key, trust }, raw);
      }
    };
    observe();
    const result = await use({
      base,
      observe,
      manager,
      host: { measure: (candidate) => host.measure(candidate) }
    });
    observe();
    return result;
  });
}

export async function runWriterManager(fixed: FixedService) {
  if (process.stdin.isTTY) {
    await writerConsole(fixed.binding);
    return;
  }
  const stop = new AbortController();
  const unwatch = watchTermination(stop);
  try {
    const measure = serviceMeasurement("system", fixed.binding);
    const approved = approvedWriter(servicePaths, measure);
    const { policy } = approved;
    const { base } = servicePaths;
    const ledger = new LabLedger(base, policy.generation);
    const journal = writerJournal(base, policy);
    const config = parseLabRecord(new Uint8Array(getAsset("pins")), pins);
    const key = localKey(policy.keys.writer);
    let failed = false;
    function permitted() {
      stop.signal.throwIfAborted();
      checkSeals(servicePaths, approved);
      guard(fixed.binding() === approved.transfer);
      stop.signal.throwIfAborted();
    }
    function hold() {
      failed = true;
      // 无论账本还能否写入，都必须先通知普通执行器和本机登记器停止。
      stop.abort();
      ledger.stop();
    }
    const drivers = writerDrivers(fixed.tasks, {
      signal: stop.signal,
      pins: { gate: config.gate, hostKey: config.slot.hostKey },
      halted() {
        if (stop.signal.aborted || localStopPresent(servicePaths)) return true;
        permitted();
        return false;
      },
      idle() {
        permitted();
        guard(requireServiceUnit("system") === approved.unit);
        const first = journal.inventory().count === 0;
        return idleActivity(config.gate, first ? approved.baseline : undefined);
      },
      check(run) {
        permitted();
        const state = ledger.status();
        guard(!state.stopped && state.pendingRun === run && state.remainingMs > 0);
      },
      hold
    });
    await withManagedSite(base, key, drivers, async (routes, boot) => {
      guard(!boot.stopped && !boot.pendingRun && !boot.activeBatch);
      // 只有拿到整个服务寿命的独占锁后，才能对外待命。重启不恢复轮次或旧授权。
      permitted();
      guard(drivers.idle());
      drivers.activity();
      const interrupt = () => {
        try {
          drivers.contain();
        } catch {
          failed = true;
        }
      };
      stop.signal.addEventListener("abort", interrupt, { once: true });
      // 计时器只负责停机，绝不靠上次采样放行本轮动作。在途期间用账本原有
      // CLOCK_BOOTTIME 口径检查休眠和超时，空闲时避免每秒改写账本。
      const timer = setInterval(() => {
        if (stop.signal.aborted) return;
        try {
          if (localStopPresent(servicePaths)) {
            stop.abort();
            return;
          }
          permitted();
          if (!drivers.idle()) {
            const { stopped } = ledger.status();
            if (stopped === "manual") stop.abort();
            else guard(!stopped);
          }
        } catch {
          failed = true;
          stop.abort();
        }
      }, 1000);
      try {
        // 收件早于普通选版预检。只复用本机权威的身份、空闲与归档核验，不把
        // 未收存的制品假作已验证，也不把本机私钥或驱动对象交给传送入口。
        let installed: ReturnType<typeof installedSite> | undefined;
        function identity() {
          permitted();
          const site = (installed ??= installedSite(base));
          return { ...site.identity(policy), local: policy, stopped: drivers.halted() };
        }
        const admission = writerAdmission(policy, {
          ledger,
          journal,
          hold,
          snapshot: ledgerSnapshotReader(identity, ledger, key),
          inspect(raw, op) {
            permitted();
            const site = (installed ??= installedSite(base));
            guard(!drivers.halted() && drivers.idle() && site.idle());
            const actual = identity();
            guard(!actual.stopped && inspectWriter(actual, key, raw).op.commandHash === op.commandHash);
            const inventory = { ...site.registration(policy), ...drivers.activity() };
            assertRegistration(inventory, op);
            guard(
              inventory.keys === "" &&
                inventory.registry.devices.length === 0 &&
                drivers.idle() &&
                site.idle()
            );
            permitted();
            return baseline(inventory);
          }
        });
        admission.recover();
        await fixed.serve(routes, stop.signal, admission);
        guard(stop.signal.aborted && !failed);
      } finally {
        clearInterval(timer);
        stop.signal.removeEventListener("abort", interrupt);
      }
    });
  } finally {
    unwatch();
  }
}
