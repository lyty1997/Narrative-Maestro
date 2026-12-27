/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原授权安排到期复核、一次提醒和本人点击，逐份收敛状态查询与确认。
 */

import { isDeepStrictEqual } from "node:util";
import type { CliRenewActive } from "@narrative-maestro/shared";
import type { Checked, Confirmation, Renewal } from "./renewal.ts";

export type Notice =
  | { kind: "offer" | "checking" | "unknown" | "web" | "signing" | "updated"; until: number }
  | { kind: "review"; until: number; current: CliRenewActive };
export type Decision = "open" | "continue" | "dismiss" | "refresh";
export interface ReminderSite {
  channel(signal: AbortSignal): Renewal;
  // 每个提醒绑定一个原委托，服务端只允许其对应一个授权。离线和在线使用同一个截止点占位。
  claim(until: number): boolean;
  deadline(value: string): void;
  display(view: Notice | undefined, respond: (choice: Decision) => void): void;
  failed(): void;
}

const windowMs = 300000;
const interval = 45000;
const retry = 5000;

// 每份授权独立持有截止点和弹窗。时钟只安排复核，在线状态、续期结果均来自原设备通道。
export class Reminder {
  private readonly site: ReminderSite;
  private readonly tasks = new Set<Promise<void>>();
  private checking?: AbortController | undefined;
  private signing?: AbortController | undefined;
  private until: number;
  private next = 0;
  private failures = 0;
  private last: CliRenewActive | undefined;
  private shown: Notice | undefined;
  private prompted: number | undefined;
  private hideAt = 0;
  private closed = false;
  private finalCheck = false;
  private reading = false;
  private invalid = false;

  constructor(initial: string | CliRenewActive, site: ReminderSite) {
    this.until = Date.parse(typeof initial === "string" ? initial : initial.expires_at);
    if (!Number.isFinite(this.until)) throw new Error("缺少原截止点");
    this.site = site;
    // 直接取材后的第一次最小核对已经完成，不再同步请求一次。
    if (typeof initial !== "string") this.observe(initial, Date.now());
  }
  get done(): boolean {
    return this.closed;
  }
  get deadline(): number {
    return this.until;
  }
  get revoked(): boolean {
    return this.invalid;
  }
  private track(task: Promise<void>) {
    const owner = task
      .catch(() => {
        this.site.failed();
        this.end();
      })
      .finally(() => {
        this.tasks.delete(owner);
      });
    this.tasks.add(owner);
  }
  async settle(): Promise<void> {
    while (this.tasks.size) await Promise.allSettled([...this.tasks]);
  }
  private render(view?: Notice) {
    if (this.shown === view) return;
    this.shown = view;
    this.site.display(view, (choice) => {
      // 上一次显示的按钮和异步响应不能用于一份新的授权或截止点。
      if (view && this.shown === view && !this.closed) this.decide(view, choice);
    });
  }
  private cancel() {
    this.signing?.abort();
    this.signing = undefined;
    this.reading = false;
  }
  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.checking?.abort();
    this.cancel();
    this.render();
    this.last = undefined;
  }
  private inactive() {
    this.invalid = true;
    this.end();
  }
  private decide(view: Notice, choice: Decision) {
    if (choice === "dismiss") {
      this.cancel();
      this.render();
    } else if (choice === "refresh") {
      this.tick(true);
    } else if (Date.now() >= this.until) {
      this.tick();
    } else if (choice === "open" && (view.kind === "offer" || view.kind === "unknown")) {
      this.reading = true;
      this.render({ kind: "checking", until: this.until });
      this.read();
    } else if (choice === "continue" && view.kind === "review") {
      this.render({ kind: "signing", until: this.until });
      const op = new AbortController();
      this.signing = op;
      this.track(this.confirm(view.current, op));
    }
  }
  // 唤醒后丢弃屏幕上的旧选择，先重查。离线只重试到最后一个已证实的时点。
  tick(wake = false): void {
    if (this.closed) return;
    const now = Date.now();
    if (this.shown?.kind === "updated" && now >= this.hideAt) this.render();
    if (now >= this.until) {
      this.cancel();
      this.render();
      if (this.failures) {
        this.end();
        return;
      }
      if (this.finalCheck) return;
      // 网页可能在最后一次复核后继续写作。核对一次，失联则停止，不凭缓存恢复或删除委托。
      this.finalCheck = true;
      this.read();
      return;
    }
    if (!wake && this.failures && !this.shown) this.unknown(now);
    if (wake) {
      this.cancel();
      // 已拒绝或只能回网页的同一轮不再给出确认入口。
      if (this.shown?.kind === "web") this.render();
      else if (this.shown) this.render({ kind: "checking", until: this.until });
      this.read();
    } else if (now >= this.next && !this.checking) this.read();
  }
  private read() {
    this.checking?.abort();
    const op = new AbortController();
    this.checking = op;
    this.track(this.refresh(op));
  }
  private async refresh(op: AbortController) {
    const started = Date.now();
    let result: Checked;
    try {
      result = await this.site.channel(op.signal).status();
    } catch {
      result = "unknown";
    }
    if (op.signal.aborted || this.closed) return;
    this.checking = undefined;
    this.observe(result, started);
  }
  private observe(result: Checked, started: number) {
    const now = Date.now();
    if (result === "ended" || result === "pending") {
      this.inactive();
      return;
    }
    if (result === "unknown") {
      this.offline(now);
      return;
    }
    const until = Date.parse(result.expires_at);
    if (until <= now || !Number.isFinite(until)) {
      this.end();
      return;
    }
    if (this.last && result.grant_id !== this.last.grant_id) {
      this.inactive();
      return;
    }
    const different = until !== this.until;
    if (different) {
      this.cancel();
      this.render();
    } else if (this.last && !isDeepStrictEqual(result, this.last)) {
      this.cancel();
      if (this.shown && this.shown.kind !== "web") this.render({ kind: "offer", until });
    }
    this.last = result;
    this.setDeadline(result.expires_at);
    const due = until - windowMs;
    this.next = Math.min(started + interval, due > now ? due : until);
    if (now < due) {
      this.reading = false;
      if (this.shown?.kind !== "updated") this.render();
    } else if (this.reading) {
      this.reading = false;
      this.render({ kind: "review", current: result, until });
    } else if (
      this.shown?.kind === "unknown" ||
      this.shown?.kind === "checking" ||
      (!this.shown && this.claim())
    ) {
      this.render({ kind: "offer", until });
    }
  }
  private setDeadline(value: string) {
    this.until = Date.parse(value);
    this.site.deadline(value);
    this.failures = 0;
    this.finalCheck = false;
  }
  private claim() {
    if (this.prompted === this.until) return false;
    this.prompted = this.until;
    return this.site.claim(this.until);
  }
  private unknown(now: number) {
    if (this.shown?.kind === "unknown" || this.shown?.kind === "web") return;
    if (this.shown || (now >= this.until - windowMs && this.claim()))
      this.render({ kind: "unknown", until: this.until });
  }
  private offline(now: number) {
    this.cancel();
    if (now >= this.until) {
      this.end();
      return;
    }
    this.next = Math.min(this.until, now + Math.min(interval, retry * 2 ** Math.min(this.failures++, 4)));
    this.unknown(now);
  }
  private async confirm(current: CliRenewActive, op: AbortController) {
    let result: Confirmation;
    try {
      result = await this.site.channel(op.signal).continueAfterClick(current, op.signal);
    } catch {
      result = "unknown";
    }
    if (op.signal.aborted || this.closed) return;
    this.signing = undefined;
    if (result === "ended") {
      this.inactive();
    } else if (result === "web") {
      this.render({ kind: "web", until: this.until });
    } else if (result === "changed") {
      this.render({ kind: "checking", until: this.until });
      this.read();
    } else if (result === "unknown") {
      this.offline(Date.now());
    } else {
      const time = Date.parse(result.expires_at);
      if (!Number.isFinite(time) || time <= Math.max(Date.now(), this.until)) {
        this.offline(Date.now());
        return;
      }
      // 旧查询可能比确认更晚到达。只有明确回执能显示成功，随后按新时点重新排程。
      this.checking?.abort();
      this.checking = undefined;
      this.last = { ...current, expires_at: result.expires_at };
      this.setDeadline(result.expires_at);
      this.next = Math.min(Date.now() + interval, time - windowMs);
      this.hideAt = Date.now() + 8000;
      this.render({ kind: "updated", until: time });
    }
  }
}
