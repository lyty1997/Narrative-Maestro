/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：前台提醒只借原连接，写作命令与核对逐帧串行，原终端关闭后一起退出。
 */

import type { Result } from "../maestro/results.ts";
import type { CliRenewActive } from "@narrative-maestro/shared";
import type { Session } from "./session.ts";
import { foregroundRenewal } from "./renewal.ts";
import { Reminder } from "./reminder.ts";
import { ReminderDesk } from "./reminder-window.ts";
import { unavailable } from "./reminder-service.ts";

// 写作和核对共用原 SSH，按帧串行。本人操作系统界面时没有占用队列，也不刷新前台空闲时间。
export function foregroundChecks(
  session: Session,
  desk: Pick<ReminderDesk, "view" | "close"> = new ReminderDesk()
) {
  let tail = Promise.resolve();
  let stopped = false;
  function turn<T>(send: () => Promise<T>): Promise<T> {
    const result = tail.then(() => {
      session.signal.throwIfAborted();
      if (stopped) throw new Error("前台已结束");
      return send();
    });
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  const channel = (signal: AbortSignal) =>
    foregroundRenewal({ ...session, signal: AbortSignal.any([signal, session.signal]) }, turn);
  // 原前台连接只对应同一份委托。重建调度时仍沿用已提醒的截止点。
  const prompted = new Set<number>();
  const closing = new Set<Promise<void>>();
  let active: { task: Reminder; timer: NodeJS.Timeout } | undefined;
  let starting: Promise<void> | undefined;
  const retire = () => {
    if (!active) return;
    const { task, timer } = active;
    active = undefined;
    clearInterval(timer);
    task.end();
    const closed = task.settle().finally(() => {
      closing.delete(closed);
    });
    closing.add(closed);
  };
  const stop = () => {
    stopped = true;
    retire();
  };
  session.signal.addEventListener("abort", stop, { once: true });
  async function start(result: Result) {
    // 单书授权生效后仍带 state，书目授权则没有该字段。
    if ("error_code" in result || ("state" in result && result.state === "pending")) return;
    // 也允许作者授权后直接取材。先查原委托，不能从材料和回执推算剩余时间。
    let initial: string | CliRenewActive;
    if ("binding" in result) initial = result.expires_at;
    else {
      const current = await channel(session.signal).status();
      if (stopped || typeof current === "string") return;
      initial = current;
    }
    const running = new Reminder(initial, {
      channel,
      display: desk.view(),
      claim(value) {
        if (prompted.has(value)) return false;
        prompted.add(value);
        return true;
      },
      deadline: () => undefined,
      failed: unavailable
    });
    let last = Date.now();
    const timer = setInterval(() => {
      if (active?.task !== running) return;
      const now = Date.now();
      running.tick(now < last || now - last > 5000);
      last = now;
      if (running.done) retire();
    }, 1000);
    active = { task: running, timer };
    running.tick();
    if (running.done) retire();
  }
  return {
    async run(send: () => Promise<Result>): Promise<Result> {
      const result = await turn(send);
      // 最小查询也可能在两次 tick 之间结束任务。先收回旧定时器，不能等下一秒再处理本次核实。
      // 作者可能在离线退避的最后一秒已续期。此时旧任务尚未结束，也要按服务器新截止点重新调度。
      if (
        active &&
        (active.task.done || ("binding" in result && Date.parse(result.expires_at) !== active.task.deadline))
      )
        retire();
      if (!active && !starting && !stopped)
        starting = start(result)
          .catch(unavailable)
          .finally(() => {
            starting = undefined;
          });
      return result;
    },
    async close() {
      stop();
      session.signal.removeEventListener("abort", stop);
      await Promise.allSettled([tail, starting]);
      await Promise.allSettled(closing);
      await desk.close();
    }
  };
}
