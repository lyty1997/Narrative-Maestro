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
import { approvedWriter, checkSeals, localStopPresent } from "./managed-service-approval.ts";
import { serviceMeasurement, writerConsole } from "./managed-service-console.ts";
import { idleActivity } from "./managed-service-registry.ts";
import { writerDrivers, type LocalTasks } from "./managed-service-round.ts";
import { requireServiceUnit, servicePaths } from "./managed-service-unit.ts";
import { withManagedSite } from "./managed-site.ts";
import { writerJournal } from "./managed-writer-journal.ts";
import { installedSite } from "./managed-site-linux.ts";
import { inspectWriter } from "./managed-writer-release.ts";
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
