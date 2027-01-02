/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在写作机固定服务的独占期内装配已核准的本机事实与受管业务驱动。
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { exclusive } from "../remote/prepare.ts";
import { guard } from "./lab.ts";
import type { LedgerStatus } from "./lab-ledger.ts";
import { readSitePolicy, readSiteRelease } from "./managed-site-files.ts";
import type { PendingRegistration } from "./managed-service-registry.ts";
import { installedSite } from "./managed-site-linux.ts";
import { withSiteLock } from "./managed-site-lock.ts";
import { ManagedWriter, type WriterHost } from "./managed-writer.ts";
import { writerJournal } from "./managed-writer-journal.ts";
import { checkArchiveSpace, measuredWriterCapacity } from "./managed-writer-space.ts";
import { inspectWriter, writerTrust, type ConfirmDispatch } from "./managed-writer-release.ts";
import type { WriterRegistration } from "./managed-writer-retirement.ts";

// 只由固定程序装配。准备端提供自己持有的禁用归档，登记器提供在途和过期状态。
// 既不能把未读取的状态填成空，也不能让它们代替本机的实际公钥清单和设备登记。
export interface SiteDrivers extends Omit<
  WriterHost,
  "site" | "measure" | "read" | "exclusive" | "capacity"
> {
  activity(): Pick<WriterRegistration, "history" | "pending" | "disabled" | "expired">;
  halted(): boolean;
  pendingRegistration(): PendingRegistration | undefined;
  drain(): Promise<void>;
}
type Service = Omit<ManagedWriter, "restart" | "restoreSelection">;

// base 在服务本机核准时固定，不接受来自操作请求的路径。首次建账、授权和本机
// 维护不在这里执行。serve 覆盖一次服务寿命，不能为每个检查或网络连接重启账本。
export async function withManagedSite<T>(
  base: string,
  key: KeyObject,
  drivers: SiteDrivers,
  serve: (writer: Service, boot: LedgerStatus) => Promise<T>
): Promise<T> {
  const installed = installedSite(base);
  return withSiteLock(base, async (locked) => {
    const initial = readSitePolicy(base);
    guard(
      key.type === "private" &&
        key.asymmetricKeyType === "ed25519" &&
        createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64url") ===
          initial.keys.writer
    );
    const trust = writerTrust(initial);
    let closing = false;
    function policy() {
      guard(!closing);
      locked();
      const local = readSitePolicy(base);
      guard(writerTrust(local) === trust);
      return local;
    }
    const shutdown = new AbortController();
    const limit = (signal: AbortSignal) => AbortSignal.any([shutdown.signal, signal]);
    // 确认是无副作用的等待。停止时即使对端不答，也不能阻塞本地驱动的收尾。
    // 已经启动的准备、运行和回收则必须等它们退出后才能释放生命周期锁。
    function confirmation(send: ConfirmDispatch): ConfirmDispatch {
      return (nonce, proof, signal) => {
        const combined = limit(signal);
        combined.throwIfAborted();
        let interrupt: () => void;
        const reply = new Promise<Awaited<ReturnType<ConfirmDispatch>>>((resolve, reject) => {
          interrupt = () => {
            reject(new Error("本轮确认已取消"));
          };
          combined.addEventListener("abort", interrupt, { once: true });
          void send(nonce, proof, combined).then(resolve, reject);
        });
        return reply.finally(() => {
          combined.removeEventListener("abort", interrupt);
        });
      };
    }
    const host: WriterHost = {
      site() {
        const pending = drivers.pendingRegistration();
        const identity = installed.identity(policy(), pending);
        const local = policy();
        const stopped = drivers.halted();
        guard(typeof stopped === "boolean");
        return {
          ...identity,
          ...(pending && { registering: pending.run }),
          local,
          stopped: stopped || !local.enabled || shutdown.signal.aborted
        };
      },
      idle: () => installed.idle() && drivers.idle(),
      measure: (candidate) => readSiteRelease(base, policy(), candidate),
      read() {
        const actual = installed.registration(policy());
        const active = drivers.activity();
        const { history, pending, disabled, expired } = active;
        guard(
          Object.hasOwn(active, "history") &&
            (history === undefined || (Boolean(history) && typeof history === "object"))
        );
        guard(
          Array.isArray(pending) && Array.isArray(disabled) && Number.isSafeInteger(expired) && expired >= 0
        );
        return { ...actual, history, pending, disabled, expired };
      },
      exclusive,
      capacity: measuredWriterCapacity,
      prepare: (job, fence) => drivers.prepare(job, { check: fence.check, signal: limit(fence.signal) }),
      launch: (job, fence) =>
        drivers.launch(job, {
          check: fence.check,
          signal: limit(fence.signal),
          confirmRegistration: fence.confirmRegistration
        }),
      freeze: (run, signal, wait) => drivers.freeze(run, limit(signal), wait),
      stopped: () => drivers.stopped(),
      remove: (id, signal) => drivers.remove(id, limit(signal)),
      disabledRows: () => drivers.disabledRows(),
      archive(rows, expected) {
        checkArchiveSpace(rows);
        return drivers.archive(rows, expected);
      },
      audit: (run) => drivers.audit(run),
      release: (run, fence) => drivers.release(run, { check: fence.check, signal: limit(fence.signal) }),
      contain() {
        if (!shutdown.signal.aborted) {
          shutdown.abort();
          drivers.contain();
        }
      }
    };
    const writer = new ManagedWriter(base, host, key);
    // 旧代次的策略或换过的信任源不能借一次重启改变账本状态。
    writerJournal(base, initial).inventory();
    const work = new Set<Promise<unknown>>();
    function track<R>(action: Promise<R>): Promise<R> {
      work.add(action);
      const settled = () => {
        work.delete(action);
      };
      void action.then(settled, settled);
      return action;
    }
    const service: Service = {
      preflight(input) {
        const raw = Buffer.from(input);
        const result = writer.preflight(raw);
        const current = host.site();
        guard(!current.stopped);
        inspectWriter(current, key, raw);
        return result;
      },
      beforeWrite: (raw, phase, confirm, signal) =>
        track(writer.beforeWrite(raw, phase, confirmation(confirm), limit(signal))),
      stopReceipt: (raw, nonce) => writer.stopReceipt(raw, nonce),
      reserve: (raw, validate) => writer.reserve(raw, validate),
      check: (raw, nonce) => writer.check(raw, nonce),
      stage: (raw, confirm, link) => track(writer.stage(raw, confirmation(confirm), link)),
      start: (raw, stage, desktop, confirm, link) =>
        track(writer.start(raw, stage, desktop, confirmation(confirm), link)),
      retire: (raw, signal, check) => track(writer.retire(raw, signal, check)),
      collect: (raw) => track(writer.collect(raw)),
      finish: (raw, evidence) => writer.finish(raw, evidence)
    };
    try {
      const boot = writer.restart();
      return await serve(service, boot);
    } finally {
      closing = true;
      try {
        host.contain();
      } finally {
        await Promise.allSettled(work);
        await drivers.drain();
      }
    }
  });
}
