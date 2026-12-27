/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按一份原授权合并标签页的操作，仅有新输入时才安排末次发送。
 */

export const interval = 30000;
export interface ActivityStamp {
  readonly at: number;
  readonly urgent: number | null;
}
export type ActivityDecision =
  { kind: "drop" } | { kind: "wait"; until: number } | { kind: "send"; stamp: ActivityStamp };

// 其他页的发送已覆盖这次输入时，本页不能在下一轮再发一次。
// 临近到期以同一服务端截止为准，只能优先一次。休眠期间错过整轮的旧操作作废。
export function decideActivity(
  previous: ActivityStamp | undefined,
  input: number,
  deadline: number,
  now: number,
  due: number
): ActivityDecision {
  // 限频要求的等待不算休眠。只按实际应发时刻核对有没有错过整个发送窗口。
  if (now >= deadline || input > now || now - due >= interval || (previous && previous.at >= input))
    return { kind: "drop" };
  const near = deadline - interval;
  const urgent = now >= near;
  if (previous && previous.at + interval > now && (!urgent || previous.urgent === deadline)) {
    const until = previous.at + interval;
    return { kind: "wait", until: near > now ? Math.min(until, near) : until };
  }
  return { kind: "send", stamp: { at: now, urgent: urgent ? deadline : null } };
}

interface Options {
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly claim: (input: number, deadline: number, due: number) => Promise<ActivityDecision>;
  readonly report: () => void;
  readonly failed: () => void;
}
export interface ActivityTimer {
  readonly input: () => void;
  readonly setDeadline: (value: number) => void;
}

export function createActivityTimer(options: Options): ActivityTimer {
  const { signal } = options;
  const stopped = (): boolean => signal.aborted;
  let deadline = options.deadline;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let pending: number | undefined;
  let checking = false;
  const cancel = (): void => {
    clearTimeout(waiting);
    waiting = undefined;
  };
  signal.addEventListener("abort", cancel, { once: true });

  async function flush(due?: number): Promise<void> {
    cancel();
    if (checking || pending === undefined || stopped()) return;
    const input = pending;
    checking = true;
    try {
      const result = await options.claim(input, deadline, Math.max(input, due ?? input));
      if (signal.aborted) return;
      if (result.kind === "wait") {
        waiting = setTimeout(
          () => {
            void flush(result.until);
          },
          Math.max(0, result.until - Date.now())
        );
      } else if (result.kind === "send") {
        pending = undefined;
        options.report();
      } else if (input === pending) {
        pending = undefined;
      }
    } catch {
      pending = undefined;
      if (!signal.aborted) options.failed();
    } finally {
      checking = false;
      if (!signal.aborted && pending !== undefined && waiting === undefined) void flush();
    }
  }
  return {
    input() {
      if (signal.aborted) return;
      pending = Date.now();
      if (waiting === undefined) void flush();
    },
    setDeadline(value) {
      if (value === deadline) return;
      deadline = value;
      if (pending !== undefined) void flush();
    }
  };
}
