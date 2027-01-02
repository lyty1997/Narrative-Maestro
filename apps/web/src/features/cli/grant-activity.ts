/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在授权窗口打开期间复核原登录、原作品下的授权，时间和通知都不决定权限。
 */

import * as React from "react";
import type { CliGrantRequest } from "@narrative-maestro/shared";
import { presentApiError, type ErrorPresentation } from "../../api/errors.ts";
import { equalOperationJson } from "../../api/operation-utils.ts";
import type { GrantClock } from "./activity-api.ts";
import type { CliMutation } from "./api.ts";
import { cliMutation, grantChangeEvent, type beginCliLifetime } from "./lifetime.ts";

export type GrantOwner = ReturnType<typeof beginCliLifetime>;

// 断线、服务端失败和原号仍在处理均不能证明请求未写入。
export function grantOutcomeUnknown(error: ErrorPresentation): boolean {
  return (
    error.kind === "unknown_error" ||
    error.httpStatus >= 500 ||
    error.errorCode === "request.idempotency_in_progress"
  );
}

type GrantIntent =
  | { action: "cli.catalog.revoke" | "cli.grant.revoke"; grantId: string }
  | { action: "cli.grant.extend"; grantId: string; expected: string; until: string }
  | { action: "cli.grant.create"; input: CliGrantRequest; shared: boolean };

// 同一授权窗口可以切换表单或处理另一份许可。仅保留未明写入，按原意图复用原号。
export function useGrantWrites(owner: GrantOwner) {
  const [pending, setPending] = React.useState<readonly { intent: GrantIntent; operation: CliMutation }[]>(
    []
  );
  const settle = React.useCallback((done: (intent: GrantIntent) => boolean) => {
    setPending((old) => {
      const remaining = old.filter(({ intent }) => !done(intent));
      return remaining.length === old.length ? old : remaining;
    });
  }, []);
  async function run<T>(intent: GrantIntent, submit: (operation: CliMutation) => Promise<T>): Promise<T> {
    const previous = pending.find((row) => equalOperationJson(row.intent, intent));
    const operation = cliMutation(owner, intent.action, previous?.operation);
    try {
      const result = await submit(operation);
      owner.check();
      if (previous) settle((saved) => saved === previous.intent);
      return result;
    } catch (reason) {
      if (!owner.signal.aborted) {
        const info = presentApiError(reason);
        // 明确交接冲突已结束原确认。本人重查后即使预期值又相同，也是一次新确认。
        if (
          previous &&
          info.kind === "api_error" &&
          info.httpStatus === 409 &&
          info.errorCode === "cli.handoff_changed"
        )
          settle((saved) => saved === previous.intent);
        else if (!previous && grantOutcomeUnknown(info)) setPending((old) => [...old, { intent, operation }]);
      }
      throw reason;
    }
  }
  return { pending: pending.map(({ intent }) => intent), run, settle };
}

const maxWait = 60000;
function delay(rows: readonly GrantClock[]): number {
  let next = Infinity;
  const now = Date.now();
  for (const row of rows) {
    if (row.state !== "active") continue;
    // 客户端慢钟时限制等待时间。快钟时服务端可能仍确认有效，不能按已过的本地截止反复立即查询。
    const left = Date.parse(row.expires_at) - now;
    next = Math.min(next, left > 0 ? Math.min(left, maxWait) : maxWait);
  }
  return next;
}

export function useGrantRecheck(
  scope: string,
  owner: GrantOwner,
  rows: readonly GrantClock[],
  busy: boolean,
  read: (signal: AbortSignal) => Promise<void>
): { uncertain: boolean; retry: (() => void) | undefined } {
  const [revision, retry] = React.useReducer((n: number) => n + 1, 0);
  const [checked, setChecked] = React.useState({ revision: 0, failed: false });
  const [paused, setPaused] = React.useState(() => !navigator.onLine || document.hidden);
  const recheck = React.useEffectEvent(read);

  React.useEffect(() => {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, owner.signal]);
    const pause = () => {
      setPaused(true);
    };
    const resume = () => {
      if (!navigator.onLine || document.visibilityState !== "visible") return;
      setPaused(false);
      retry();
    };
    // 只通知同一次登录中的同书窗口重查，不发送授权内容，也不把对方的消息当作回执。
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel("nm.cli.grants." + owner.epochId + "." + scope);
      channel.onmessage = retry;
    } catch {
      // 无广播时仍可在到点、聚焦和唤醒时复核。
    }
    signal.addEventListener(
      "abort",
      () => {
        channel?.close();
      },
      { once: true }
    );
    window.addEventListener(
      grantChangeEvent(scope),
      () => {
        retry();
        channel?.postMessage(null);
      },
      { signal }
    );
    window.addEventListener("pagehide", pause, { signal });
    window.addEventListener("offline", pause, { signal });
    window.addEventListener("pageshow", resume, { signal });
    window.addEventListener("online", resume, { signal });
    window.addEventListener("focus", resume, { signal });
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) pause();
        else resume();
      },
      { signal }
    );
    return () => {
      lifetime.abort();
    };
  }, [owner, scope]);

  React.useEffect(() => {
    // 回读结果改变列表时只重排下一次计时，不能再次发出同轮请求。
    if (busy || paused || owner.signal.aborted || revision !== checked.revision) return;
    const wait = checked.failed ? maxWait : delay(rows);
    if (!Number.isFinite(wait)) return;
    const timer = setTimeout(retry, wait);
    return () => {
      clearTimeout(timer);
    };
  }, [owner, rows, busy, paused, checked, revision]);

  React.useEffect(() => {
    // 初始加载、翻页和本人操作优先。期间的变更保留到操作结束再查，旧查询不覆盖新结果。
    if (busy || paused || owner.signal.aborted || revision === checked.revision) return;
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, owner.signal]);
    const signal = AbortSignal.any([active, AbortSignal.timeout(15000)]);
    void recheck(signal).then(
      () => {
        if (!active.aborted) setChecked({ revision, failed: false });
      },
      () => {
        if (!active.aborted) setChecked({ revision, failed: true });
      }
    );
    return () => {
      controller.abort();
    };
  }, [owner, busy, paused, checked, revision]);

  // 唤醒或同书变更后的回读尚未完成时，旧卡也不能继续按有效授权操作。
  const waiting = paused || revision !== checked.revision;
  return { uncertain: waiting || checked.failed, retry: waiting ? undefined : retry };
}
