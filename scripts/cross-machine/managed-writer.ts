/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅由专用来宾上的固定服务执行预扣、双端选版、普通启动和有归属的退役清退。
 */
import type { KeyObject } from "node:crypto";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import { labClock } from "./lab-window.ts";
import { candidateId, type SignedLabRecord, type VerifiedLabOperation } from "./lab-admission.ts";
import {
  LabLedger,
  StopMismatch,
  type LedgerClock,
  type LedgerFence,
  type LedgerStatus
} from "./lab-ledger.ts";
import { wireBudget } from "./managed-service-wire-io.ts";
import { writeWindow } from "./managed-service-wire-precommit.ts";
import { stoppedReceipt } from "./managed-service-wire-stop.ts";
import type { WritePhase } from "./managed-service-wire-format.ts";
import { checkWriterAction, reservationFor, reserveSignedRun } from "./lab-reservation.ts";
import { cleanupHash, verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import type { writerCapacity } from "./managed-writer-capacity.ts";
import { writerJournal, type WriterSelection } from "./managed-writer-journal.ts";
import {
  dispatchWindow,
  inspectWriter,
  verifyDesktopStage,
  verifyWriterRelease,
  writerReceipt,
  writerTrust,
  type ConfirmDispatch,
  type WriterRelease,
  type WriterSite
} from "./managed-writer-release.ts";
import {
  assertRegistration,
  baseline,
  retireWriter,
  verifyArchive,
  verifyDisabled,
  verifyRetired,
  writerJob,
  type WriterRetirement
} from "./managed-writer-retirement.ts";

export { initializeManagedWriter } from "./managed-writer-journal.ts";

function recoveryReport(devices: NonNullable<WriterSelection["devices"]>) {
  return {
    devices,
    stopped: true,
    remaining: 0,
    unresolved: 0,
    production: true,
    workbench: true,
    charged: 0,
    active: 0,
    archiveVerified: true
  };
}

type Launch = Pick<VerifiedLabOperation["claim"], "run" | "build" | "round" | "scenario"> & {
  readonly candidate: string;
  readonly pack: string;
};
interface Fence {
  readonly check: () => void;
  readonly signal: AbortSignal;
}
type Delivery = Fence & { readonly deadline: () => void };

// 写入选择或启动意图的事务只复核两段剩余时间和取消状态，不在持锁期间重新打开账本。
function beforeIntent(remaining: () => number, delivery?: Delivery) {
  return () => {
    delivery?.deadline();
    remaining();
  };
}

// 全部适配器由固定管理程序装配。准备账号只接收已核实的本轮资源，业务账号只接收普通启动参数。
// 互斥区与本机登记、过期检查共用。没有命令、路径、脚本或可选用户进入请求。
export interface WriterHost extends WriterRetirement {
  capacity: typeof writerCapacity;
  site(): WriterSite;
  idle(): boolean;
  measure(candidate: string): WriterRelease;
  exclusive<T>(task: () => Promise<T>): Promise<T>;
  prepare(input: Launch, fence: Fence): Promise<unknown>;
  launch(input: Launch, fence: Fence & { readonly confirmRegistration: () => Promise<void> }): Promise<void>;
  freeze(run: string, signal: AbortSignal, wait?: Fence): Promise<void>;
  audit(run: string): {
    run: string;
    production: boolean;
    workbench: boolean;
    charged: number;
    unresolved: number;
  };
  release(run: string, fence: Fence): Promise<void>;
  contain(): void;
}

// 只供本机固定服务在换版失败、双方停止后使用，不是可派发的新动作。
// 只能选回紧邻的、已清退且仍受信的上一份制品。保留失败轮次与停止标记，不恢复旧库。
export function restoreWriterSelection(
  context: {
    ledger: LabLedger;
    journal: ReturnType<typeof writerJournal>;
    trust: string;
    key: KeyObject;
    host: Pick<WriterHost, "site" | "idle" | "read" | "measure">;
  },
  previousStage: Uint8Array
) {
  const { ledger, journal, trust, key, host } = context;
  const raw = Buffer.from(previousStage);
  const { last, previous, count } = journal.inventory();
  guard(last && !last.start && previous?.cleared && previous.candidate !== last.candidate);
  // 现场检查不打开账本连接。在读取大文件前、持写锁提交时和回读时使用同一组条件。
  const verifySite = () => {
    const site = host.site();
    const { policy, op } = inspectWriter(site, key, raw);
    guard(writerTrust(policy) === trust && Object.is(site.stopped, true) && Object.is(host.idle(), true));
    guard(op.action === "stage" && previous.stage === op.commandHash && previous.request === op.requestHash);
    const current = host.read();
    verifyArchive(current, op);
    guard(baseline(current) === previous.archive && previous.archive === last.baseline);
    return policy;
  };
  const verify = () => {
    const policy = verifySite();
    const prior = ledger.lookup(previous.run),
      pending = ledger.lookup(last.run);
    guard(
      prior?.outcome === "passed" &&
        prior.sequence === count - 1 &&
        prior.request === previous.request &&
        prior.candidate === previous.candidate
    );
    guard(
      pending?.outcome === null &&
        pending.sequence === count &&
        pending.request === last.request &&
        pending.candidate === last.candidate
    );
    const status = ledger.status();
    guard(status.stopped && status.pendingRun === last.run && status.rounds === count);
    guard(verifyWriterRelease(policy, raw, host.measure(previous.candidate)) === previous.candidate);
  };
  verify();
  if (!last.rollback)
    journal.update(
      count,
      last.request,
      (row) => {
        guard(!row.start);
        row.rollback = true;
      },
      () => {
        // 读完原件后、实际落盘前再核实现场。此时已持有账本写锁，不能再开连接读账。
        verifySite();
      }
    );
  verify();
  guard(journal.selected()?.request === previous.request);
  return previous.candidate;
}

export class ManagedWriter {
  private readonly ledger: LabLedger;
  private readonly journal: ReturnType<typeof writerJournal>;
  private readonly trust: string;
  private readonly host: WriterHost;
  private readonly key: KeyObject;
  private readonly cancellation = new AbortController();
  private contained = false;

  constructor(base: string, host: WriterHost, key: KeyObject, clock?: () => LedgerClock) {
    const policy = host.site().local;
    this.host = host;
    this.key = key;
    this.trust = writerTrust(policy);
    this.ledger = new LabLedger(base, policy.generation, clock);
    this.journal = writerJournal(base, policy);
  }

  // 由取得本机单实例锁的服务在启动时调用一次。重启不续批，也不自行重放在途操作。
  restart() {
    const status = this.ledger.restart();
    if (status.stopped) this.contain();
    return status;
  }

  restoreSelection(previousStage: Uint8Array) {
    const { ledger, journal, trust, key, host } = this;
    return restoreWriterSelection({ ledger, journal, trust, key, host }, previousStage);
  }

  private contain() {
    if (!this.cancellation.signal.aborted) {
      this.cancellation.abort();
      this.host.contain();
      this.contained = true;
    }
  }

  private hold(): never {
    try {
      this.ledger.stop();
    } finally {
      this.contain();
    }
    throw new Error("受管写作机已停止，请保留现场复核");
  }

  private inspect(raw: Uint8Array) {
    const site = this.host.site();
    const { policy, op } = inspectWriter(site, this.key, raw);
    guard(writerTrust(policy) === this.trust);
    if (op.action !== "query" && op.action !== "stop") {
      this.cancellation.signal.throwIfAborted();
      guard(Object.is(site.stopped, false) && op.claim.scenario === "workbench");
    }
    return { policy, op };
  }

  private active(raw: Uint8Array) {
    const { policy, op } = this.inspect(raw);
    const row = this.ledger.lookup(op.claim.run);
    const current = this.ledger.status();
    guard(
      row?.request === op.requestHash &&
        row.outcome === null &&
        !current.stopped &&
        current.pendingRun === row.run &&
        current.activeBatch === row.batch
    );
    return { policy, op, sequence: row.sequence };
  }

  private empty(raw: Uint8Array) {
    const { policy, op } = this.inspect(raw);
    const candidate = candidateId(op.claim);
    verifyWriterRelease(policy, raw, this.host.measure(candidate));
    const site = this.host.read();
    assertRegistration(site, op);
    guard(Object.is(this.host.idle(), true));
    const capacity = this.host.capacity(site, op.claim.run);
    // 旧登记和旧归档一起恢复也可能相互吻合，还须与上一轮独立封存的检查点一致。
    const anchor = baseline(site);
    const { count, last } = this.journal.inventory();
    const status = this.ledger.status();
    guard(
      !status.stopped &&
        (count === status.rounds || (status.pendingRun === op.claim.run && count + 1 === status.rounds))
    );
    if (last)
      guard(
        last.cleared
          ? last.archive === anchor
          : last.request === op.requestHash && last.baseline === anchor && !last.rollback
      );
    return { baseline: anchor, capacity };
  }

  // 预检是只读的，供开批前汇报容量预警。预扣、选版和建库前仍需重读。
  preflight(input: Uint8Array) {
    const raw = Buffer.from(input);
    const { op } = this.inspect(raw);
    guard(op.action === "open" || op.action === "reserve" || op.action === "check");
    return this.empty(raw).capacity;
  }

  async beforeWrite(input: Uint8Array, phase: WritePhase, confirm: ConfirmDispatch, signal: AbortSignal) {
    const raw = Buffer.from(input);
    const { op, policy } = this.inspect(raw);
    const active = AbortSignal.any([signal, this.cancellation.signal]);
    active.throwIfAborted();
    const validate = await writeWindow(policy, op, phase, this.ledger.status(), this.key, confirm, active);
    const check = (status?: LedgerStatus) => {
      this.inspect(raw);
      validate(status ?? this.ledger.status());
    };
    check();
    return check;
  }

  stopReceipt(input: Uint8Array, nonce: string) {
    const raw = Buffer.from(input);
    const { op } = this.inspect(raw);
    guard(op.action === "stop");
    // 先提交并中止，即使原连接在签回前断开也不撤销停止。
    this.reserve(raw);
    guard(this.contained);
    const { policy } = this.inspect(raw);
    const stopped = this.ledger.confirmedStop(reservationFor(op));
    return stoppedReceipt(policy, op, nonce, stopped, this.key);
  }

  reserve(input: Uint8Array, validate?: LedgerFence) {
    const raw = Buffer.from(input);
    const { op } = this.inspect(raw);
    if (op.action === "open" || op.action === "reserve") {
      if (!this.ledger.lookup(op.claim.run)) this.empty(raw);
    }
    const { policy } = this.inspect(raw);
    let contain = op.action === "stop";
    try {
      return reserveSignedRun(policy, raw, this.ledger, this.key, validate);
    } catch (error) {
      if (error instanceof StopMismatch) contain = false;
      throw error;
    } finally {
      if (contain) this.contain();
    }
  }

  check(input: Uint8Array, nonce: string) {
    const raw = Buffer.from(input);
    const { policy, op } = this.active(raw);
    if (op.action === "stage") {
      this.empty(raw);
      guard(!this.journal.get(op.claim.run)?.start);
    } else {
      guard(op.action === "start");
      const selected = this.journal.selected();
      guard(selected?.request === op.requestHash && selected.staged && !selected.retire);
      verifyWriterRelease(policy, raw, this.host.measure(selected.candidate));
    }
    return checkWriterAction(this.inspect(raw).policy, raw, nonce, this.ledger, this.key);
  }

  async stage(input: Uint8Array, confirm: ConfirmDispatch, delivery?: Delivery) {
    const raw = Buffer.from(input);
    const { policy, op, sequence } = this.active(raw);
    guard(op.action === "stage");
    const candidate = candidateId(op.claim);
    const permit = await dispatchWindow(
      policy,
      raw,
      this.key,
      this.ledger,
      confirm,
      delivery ? AbortSignal.any([delivery.signal, this.cancellation.signal]) : this.cancellation.signal
    );
    const { baseline } = this.empty(raw);
    // 等待另一端时，许可、选中的原件和登记基线都可能变化。临界写入和回执
    // 紧跟同步复核，不能只重读授权，也不能把测量前的剩余时长当成当前时长。
    const ready = () => {
      guard(this.empty(raw).baseline === baseline);
      this.active(raw);
      delivery?.check();
      permit.validate();
    };
    await permit.refresh();
    ready();
    const fresh = this.journal.select(
      sequence,
      {
        run: op.claim.run,
        request: op.requestHash,
        candidate,
        stage: op.commandHash,
        baseline,
        staged: false,
        start: null,
        job: null,
        running: false,
        retire: null,
        devices: null,
        archive: null,
        collect: null,
        cleared: false,
        rollback: false
      },
      beforeIntent(permit.remaining, delivery)
    );
    try {
      const selected = this.journal.selected();
      guard(
        selected?.request === op.requestHash &&
          selected.candidate === candidate &&
          selected.baseline === baseline
      );
      await permit.refresh();
      ready();
      if (fresh) {
        this.journal.update(
          sequence,
          op.requestHash,
          (row) => {
            row.staged = true;
          },
          beforeIntent(permit.remaining, delivery)
        );
        await permit.refresh();
        ready();
      } else guard(selected.staged);
      return { fresh, proof: writerReceipt(policy, op, this.key, "done", candidate) };
    } catch {
      if (fresh) return this.hold();
      throw Error("原号选版尚未核实");
    }
  }

  async start(
    input: Uint8Array,
    stage: Uint8Array,
    desktop: SignedLabRecord,
    confirm: ConfirmDispatch,
    delivery?: Delivery
  ) {
    const clock = labClock();
    const raw = Buffer.from(input);
    const { policy, op, sequence } = this.active(raw);
    const { run, build, round, scenario, slot } = op.claim;
    const staged = verifyDesktopStage(policy, op, stage, desktop);
    const candidate = candidateId(op.claim);
    const approved = await dispatchWindow(
      policy,
      raw,
      this.key,
      this.ledger,
      confirm,
      this.cancellation.signal,
      clock,
      delivery?.signal
    );
    const selected = this.journal.selected();
    guard(
      selected?.request === op.requestHash &&
        selected.staged &&
        selected.stage === staged &&
        selected.candidate === candidate
    );
    const check = () => {
      this.active(raw);
      const current = this.journal.selected();
      guard(current?.request === op.requestHash && current.start === op.commandHash && !current.retire);
      this.inspect(raw);
    };
    approved.validate();
    this.inspect(raw);
    delivery?.check();
    const fresh = this.journal.update(
      sequence,
      op.requestHash,
      (row) => {
        if (row.start) {
          guard(row.start === op.commandHash);
          return false;
        }
        row.start = op.commandHash;
        return true;
      },
      beforeIntent(approved.remaining, delivery)
    );
    if (!fresh) return { fresh, proof: writerReceipt(policy, op, this.key, "hold", candidate) };
    const launch = Object.freeze({ run, build, round, scenario, candidate, pack: slot.packages[build] });
    // 已派发的准备和子进程必须真正退出后才能释放本机锁。就绪后解除请求计时与连接监听，
    // 保留整轮停用信号，避免正常收完启动回执时误关后续登记。
    const startup = new AbortController();
    const cancel = () => {
      startup.abort();
    };
    const signal = AbortSignal.any([this.cancellation.signal, startup.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      signal.throwIfAborted();
      clearTimeout(timer);
      timer = setTimeout(cancel, Math.ceil(approved.remaining()));
    };
    // 准备后站点已经不空闲，仅重验同一件制品和该轮选择，不能再调用 empty。
    const confirmRelease = () => {
      verifyWriterRelease(this.inspect(raw).policy, raw, this.host.measure(candidate));
      check();
      approved.validate();
    };
    const beforeDelivery = () => {
      signal.throwIfAborted();
      delivery?.signal.throwIfAborted();
      confirmRelease();
      delivery?.check();
      approved.remaining();
    };
    delivery?.signal.addEventListener("abort", cancel, { once: true });
    try {
      guard(this.empty(raw).baseline === selected.baseline);
      await approved.refresh();
      guard(this.empty(raw).baseline === selected.baseline);
      check();
      approved.validate();
      delivery?.check();
      arm();
      const job = writerJob(op, await this.host.prepare(launch, { check: beforeDelivery, signal }));
      check();
      this.journal.update(sequence, op.requestHash, (row) => {
        guard(!row.job);
        row.job = digest(JSON.stringify(job));
      });
      confirmRelease();
      // 建库可能耗时，启动业务前重新取得当次签名。绝不借刷新检查再次建库。
      await approved.refresh();
      beforeDelivery();
      // 驱动在登记入口真正开放前也会调用此检查。服务就绪后同一回调
      // 继续核对本轮业务归属，不再把启动期限施加给后续登记。
      let starting = true;
      const checkLaunch = () => {
        if (starting) beforeDelivery();
        else check();
      };
      let asked = false;
      const confirmRegistration = async () => {
        guard(starting && !asked);
        asked = true;
        beforeDelivery();
        await approved.refresh();
        beforeDelivery();
        arm();
      };
      arm();
      await this.host.launch(launch, { check: checkLaunch, signal, confirmRegistration });
      confirmRelease();
      this.journal.update(
        sequence,
        op.requestHash,
        (row) => {
          guard(row.job && !row.retire);
          row.running = true;
        },
        approved.remaining
      );
      // 最后一个动作已交付，单独丢失响应时仍须保留真实结果，原号不可再启动。
      confirmRelease();
      starting = false;
      return { fresh, proof: writerReceipt(policy, op, this.key, "accepted", candidate) };
    } catch {
      return this.hold();
    } finally {
      clearTimeout(timer);
      delivery?.signal.removeEventListener("abort", cancel);
    }
  }

  async retire(input: Uint8Array, request = this.cancellation.signal, checkWindow?: () => void) {
    // 受管入口透传读首帧前建立的窗口。本机直调也须限时，不能脱离原连接。
    const wait = checkWindow ? { signal: request, check: checkWindow } : wireBudget(request).normal;
    wait.check();
    const raw = Buffer.from(input);
    const { policy, op, sequence } = this.active(raw);
    guard(op.action === "retire");
    const prior = this.journal.update(sequence, op.requestHash, (row) => {
      guard(row.job && row.running);
      if (row.retire) {
        guard(row.retire === op.commandHash);
        return null;
      }
      row.retire = op.commandHash;
      return { job: row.job, baseline: row.baseline };
    });
    if (!prior) return this.retirementProof(policy, op, this.journal.get(op.claim.run));
    const check = () => {
      this.active(raw);
    };
    try {
      const signal = this.cancellation.signal;
      check();
      await this.host.freeze(op.claim.run, signal, wait);
      const retired = await this.host.exclusive(() => {
        // 等待本机完成帧和取得登记锁都占用原请求预算。进入移除后由本轮持锁者收尾。
        wait.check();
        return retireWriter(this.host, op, prior, check, signal);
      });
      check();
      const saved = this.journal.update(sequence, op.requestHash, (row) => {
        row.devices = retired.devices;
        row.archive = retired.archive;
        return row;
      });
      check();
      return this.retirementProof(policy, op, saved);
    } catch {
      return this.hold();
    }
  }

  private retirementProof(
    policy: WriterSite["local"],
    op: VerifiedLabOperation,
    row: WriterSelection | undefined
  ) {
    guard(row?.request === op.requestHash);
    return writerReceipt(
      policy,
      op,
      this.key,
      row.archive ? "done" : "hold",
      row.devices ? digest(JSON.stringify(row.devices)) : op.requestHash
    );
  }

  async collect(input: Uint8Array): Promise<CleanupEvidence["writer"]> {
    const raw = Buffer.from(input);
    const { policy, op, sequence } = this.active(raw);
    guard(op.action === "collect");
    const { run } = op.claim;
    const selected = this.journal.get(run);
    guard(selected?.archive && selected.devices);
    const report = recoveryReport(selected.devices);
    const evidence = cleanupHash("writer", report);
    if (!selected.cleared) {
      this.journal.update(sequence, op.requestHash, (row) => {
        guard(!row.collect);
        row.collect = op.commandHash;
      });
      try {
        await this.host.exclusive(async () => {
          const check = () => {
            const current = this.host.read();
            verifyArchive(current, op);
            guard(baseline(current) === selected.archive);
            verifyRetired(this.host, op, current, selected);
            this.active(raw);
          };
          check();
          await verifyDisabled(this.host, verifyArchive(this.host.read(), op));
          check();
          const result = this.host.audit(run);
          guard(
            result.run === run &&
              Object.is(result.production, true) &&
              Object.is(result.workbench, true) &&
              result.charged === 0 &&
              result.unresolved === 0
          );
          check();
          await this.host.release(run, { check, signal: this.cancellation.signal });
          const cleared = this.host.read();
          verifyArchive(cleared, op);
          guard(baseline(cleared) === selected.archive);
          this.active(raw);
          guard(Object.is(this.host.idle(), true));
          this.journal.update(sequence, op.requestHash, (row) => {
            row.cleared = true;
          });
        });
      } catch {
        return this.hold();
      }
    }
    this.active(raw);
    guard(Object.is(this.host.idle(), true));
    const cleared = this.host.read();
    verifyArchive(cleared, op);
    guard(baseline(cleared) === selected.archive);
    return { report, receipt: writerReceipt(policy, op, this.key, "done", evidence) };
  }

  finish(input: Uint8Array, evidence: CleanupEvidence) {
    const raw = Buffer.from(input);
    const { op, policy } = this.inspect(raw);
    const confirmed = verifiedCleanup(policy, raw, evidence);
    const saved = this.journal.get(confirmed.run);
    guard(saved?.request === op.requestHash && saved.collect === op.commandHash && saved.cleared);
    guard(
      saved.devices &&
        cleanupHash("writer", recoveryReport(saved.devices)) === cleanupHash("writer", evidence.writer.report)
    );
    const claim = reservationFor(op);
    if (this.ledger.lookup(claim.run)?.outcome !== "passed") {
      const current = this.host.read();
      verifyArchive(current, op);
      guard(Object.is(this.host.idle(), true) && baseline(current) === saved.archive);
      this.active(raw);
    }
    const row = this.ledger.finish(claim, "passed");
    // 与现行 72 小时队列同一批次边界，首批一轮，随后四轮。重复确认不得关闭新批。
    if ((row.sequence - 1) % 4 === 0 && this.ledger.status().activeBatch === claim.batch)
      this.ledger.closeBatch({ batch: claim.batch, candidate: claim.candidate });
    return confirmed;
  }
}
