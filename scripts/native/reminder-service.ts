/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在原设备连接上核对有效委托。按用户复用调度进程，本机退出事件立即停止相应任务。
 */

import { watch } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Delegation } from "./delegation.ts";
import { readRegistration } from "./files.ts";
import { ownerOf } from "./package.ts";
import { Reminder, type ReminderSite } from "./reminder.ts";
import type { ReminderIndex, Schedule } from "./reminder-index.ts";
import { independentRenewal } from "./renewal.ts";
import { ReminderDesk } from "./reminder-window.ts";

export const unavailable = () => {
  console.error("未能核对本机提醒，请在原网页检查分享期限。");
};

export function original(job: Schedule) {
  const row = readRegistration(job.root);
  if (row?.entry.target?.kind !== "ssh" || ownerOf(row) !== job.owner) return;
  const ref = new Delegation(row, job.id);
  return ref.current((_local, saved) => (saved.scope && saved.until ? ref : undefined));
}
export interface ReminderLink {
  channel: ReminderSite["channel"];
  revoked(): void;
}

function connect(job: Schedule): ReminderLink | undefined {
  const ref = original(job);
  if (!ref) return;
  return {
    channel(signal) {
      // 每次恢复原凭据、走一次最小查询后即关闭连接。版本升级只可重新核对同入口。
      const current = original(job);
      if (!current) throw new Error("原入口已结束");
      return independentRenewal(current, signal);
    },
    revoked() {
      ref.forget();
    }
  };
}
interface Pending {
  job: Schedule;
  link: ReminderLink;
  task: Reminder;
}

// 一个用户只有一个持锁的独立调度进程。检查期间不占索引锁，断网的书不会卡住另一份授权。
export async function serveReminders(
  index: ReminderIndex,
  signal: AbortSignal,
  open: (job: Schedule) => ReminderLink | undefined = connect,
  desk: Pick<ReminderDesk, "view" | "close"> = new ReminderDesk()
): Promise<void> {
  const active = new Map<string, Pending>();
  const closing = new Set<Promise<void>>();
  const retire = ({ task, job, link }: Pending) => {
    active.delete(job.id);
    task.end();
    const closed = task
      .settle()
      .then(() => {
        if (task.revoked) link.revoked();
      })
      .catch(unavailable)
      .finally(() => {
        closing.delete(closed);
      });
    closing.add(closed);
  };
  let wake = new AbortController();
  const notify = () => {
    wake.abort();
  };
  const watcher = watch(index.dir, notify);
  watcher.on("error", notify);
  signal.addEventListener("abort", notify, { once: true });
  let last = Date.now();
  try {
    while (!signal.aborted) {
      const jobs = index.list();
      const present = new Set(jobs.map((job) => job.id));
      const now = Date.now(),
        resumed = now - last > 5000 || now < last;
      last = now;
      for (const item of active.values()) {
        if (!present.has(item.job.id)) retire(item);
      }
      for (const job of jobs) {
        let item = active.get(job.id);
        // 另一条独立命令可能在本轮复核途中取得了更新的写作机截止点。
        // 放弃旧任务和旧按钮，按新记录重新检查，不继承缓存的核对结果。
        if (item && (item.job.owner !== job.owner || job.until !== item.job.until)) {
          retire(item);
          item = undefined;
        }
        if (!item) {
          let link;
          try {
            link = open(job);
          } catch {
            unavailable();
          }
          if (!link) {
            index.remove(job.id, job.owner, job.until);
            continue;
          }
          const task = new Reminder(job.until, {
            channel: link.channel,
            deadline: (value) => {
              if (index.update(job, value)) job.until = value;
            },
            claim: (time) => index.claim(job, time),
            display: desk.view(),
            failed: unavailable
          });
          item = { job, task, link };
          active.set(job.id, item);
        }
        if (item.task.done) {
          index.remove(job.id, job.owner, job.until);
          retire(item);
        } else item.task.tick(resumed);
      }
      if (!active.size) {
        await Promise.allSettled([...closing]);
        if (index.release(true)) break;
        continue;
      }
      try {
        await delay(1000, undefined, { signal: wake.signal });
      } catch (e) {
        if (!wake.signal.aborted) throw e;
      }
      wake = new AbortController();
    }
  } finally {
    signal.removeEventListener("abort", notify);
    watcher.close();
    for (const item of active.values()) retire(item);
    await Promise.allSettled([...closing]);
    await desk.close();
    index.release();
  }
}
