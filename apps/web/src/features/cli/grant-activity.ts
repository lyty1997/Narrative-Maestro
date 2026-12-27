/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理当前登录和页面的前台事件、授权计时和回读，离开后取消在途工作。
 */

import { readClocks, reportActivity, type GrantClock } from "./activity-api.ts";
import { reserveActivity } from "./activity-store.ts";
import { createActivityTimer, interval, type ActivityTimer } from "./activity-timer.ts";
import { beginCliLifetime, grantChangeEvent } from "./lifetime.ts";

export interface ClockView {
  readonly clocks: ReadonlyMap<string, GrantClock>;
  readonly uncertain: boolean;
}
interface Watched {
  readonly timer: ActivityTimer;
  readonly stop: () => void;
}

export function watchGrantActivity(scope: string, show: (view: ClockView) => void): () => void {
  const owner = beginCliLifetime();
  const { signal } = owner;
  const watching = new Map<string, Watched>();
  let clocks: ClockView["clocks"] = new Map();
  let due: ReturnType<typeof setTimeout> | undefined;
  let query: AbortController | undefined;
  let retryAt = 0;
  let away = false;
  let channel: BroadcastChannel | undefined;
  const online = (): boolean => !signal.aborted && !away && navigator.onLine;

  function warn(): void {
    if (!signal.aborted) show({ clocks, uncertain: true });
  }
  function notify(retired: string | null): void {
    try {
      channel?.postMessage(retired);
    } catch {
      // 通知只加快其他页回读。各页自己核对登录和服务端截止。
      warn();
    }
  }
  function watch(id: string, deadline: number): Watched {
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const check = (): void => {
      active.throwIfAborted();
      owner.check();
      if (!online()) throw new Error("页面已离线");
    };
    const timer = createActivityTimer({
      deadline,
      signal: active,
      claim: reserveActivity(owner.epochId, scope, id, active, check),
      report: () => {
        check();
        void reportActivity(scope, id, { ...owner, check, signal: active }).then(
          () => {
            if (active.aborted) return;
            notify(null);
            refresh();
          },
          () => {
            if (!active.aborted) warn();
          }
        );
      },
      failed: warn
    });
    return {
      timer,
      stop: () => {
        controller.abort();
      }
    };
  }

  function reconcile(queriedAt: number): void {
    for (const [id, entry] of watching) {
      if (clocks.get(id)?.state === "active") continue;
      entry.stop();
      watching.delete(id);
    }
    clearTimeout(due);
    const now = Date.now();
    let next = Infinity;
    for (const [id, row] of clocks) {
      if (row.state !== "active") continue;
      const at = Date.parse(row.expires_at);
      // 本机时钟可能偏快。原截止之后发起的新查询仍确认有效时，按服务端状态工作。
      // 截止前的旧查询或操作回执没有这样的权限。
      const deadline = at <= queriedAt ? Infinity : at;
      const prior = watching.get(id);
      if (prior) prior.timer.setDeadline(deadline);
      else watching.set(id, watch(id, deadline));
      next = Math.min(next, deadline - now > interval ? deadline - interval : deadline);
    }
    if (Number.isFinite(next)) due = setTimeout(refresh, Math.min(next - now, 2147483647));
  }

  function refresh(): void {
    if (!online()) return;
    query?.abort();
    const current = new AbortController();
    query = current;
    const queriedAt = Date.now();
    const reading = AbortSignal.any([signal, current.signal]);
    void readClocks(scope, AbortSignal.any([reading, AbortSignal.timeout(20000)]))
      .then((rows) => {
        if (reading.aborted) return;
        owner.check();
        clocks = rows;
        retryAt = 0;
        reconcile(queriedAt);
        show({ clocks, uncertain: false });
      })
      .catch(() => {
        if (reading.aborted) return;
        retryAt = Date.now() + interval;
        warn();
      });
  }

  function pause(): void {
    query?.abort();
    clearTimeout(due);
    for (const entry of watching.values()) entry.stop();
    watching.clear();
  }
  function input(event: Event): void {
    if (!event.isTrusted || document.visibilityState !== "visible" || !document.hasFocus() || !online())
      return;
    for (const { timer } of watching.values()) timer.input();
    if (retryAt && Date.now() >= retryAt) {
      retryAt = 0;
      refresh();
    }
  }
  function changed(retired: string | null): void {
    // 收回单份书目许可不影响其余许可的末次操作。新许可也不能继承已有队列。
    if (retired) {
      watching.get(retired)?.stop();
      watching.delete(retired);
    }
    refresh();
  }
  function resume(): void {
    if (document.visibilityState === "visible") refresh();
  }
  signal.addEventListener(
    "abort",
    () => {
      pause();
      channel?.close();
    },
    { once: true }
  );
  try {
    channel = new BroadcastChannel("nm.cli.grants." + owner.epochId + "." + scope);
    channel.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => {
        if (event.data === null || typeof event.data === "string") changed(event.data);
      },
      { signal }
    );
  } catch {
    // 没有广播仍可在聚焦、唤醒与到期时主动查询。跨页限频由存储事务保证。
  }
  window.addEventListener(
    grantChangeEvent(scope),
    (event) => {
      const retired: unknown = event instanceof CustomEvent ? event.detail : null;
      if (retired !== null && typeof retired !== "string") return;
      notify(retired);
      changed(retired);
    },
    { signal }
  );
  for (const type of ["keydown", "input", "click", "touchstart"]) {
    document.addEventListener(type, input, { signal, capture: true, passive: true });
  }
  window.addEventListener(
    "pagehide",
    () => {
      away = true;
      pause();
    },
    { signal }
  );
  window.addEventListener(
    "pageshow",
    () => {
      away = false;
      resume();
    },
    { signal }
  );
  window.addEventListener("focus", resume, { signal });
  window.addEventListener(
    "offline",
    () => {
      pause();
      warn();
    },
    { signal }
  );
  window.addEventListener("online", refresh, { signal });
  document.addEventListener("visibilitychange", resume, { signal });
  refresh();
  return owner.close;
}
