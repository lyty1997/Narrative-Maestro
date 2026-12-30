/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一 Writer 对账及权威读取的串行退避节奏与窗口截止。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import { operationTimeRemaining, waitForOperation } from "../../api/operation-utils.ts";
import { QueryReadTimeoutError } from "../../api/query-cache.ts";

const WINDOW_MS = 5 * 60_000;
const INTERVALS_MS = [1000, 2000, 4000, 8000] as const;

async function waitInterval(delay: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, delay);
  });
  try {
    await waitForOperation(pending, signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 每轮结束后才开始等待。undefined 表示本轮继续，窗口整体返回 undefined 表示已耗尽。 */
export async function runWriterWindow<T extends object>(
  owner: AbortSignal,
  probe: (signal: AbortSignal, round: number, assertOpen: () => void) => Promise<T | undefined>
): Promise<T | undefined> {
  owner.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([owner, deadline.signal]);
  const remaining = operationTimeRemaining(WINDOW_MS);
  const expire = (): void => {
    deadline.abort(requestTimeout(new QueryReadTimeoutError("章节对账等待超时")));
  };
  const assertOpen = (): void => {
    if (remaining() <= 0) expire();
    signal.throwIfAborted();
  };
  const timer = setTimeout(expire, WINDOW_MS);
  try {
    for (let round = 0; ; round++) {
      assertOpen();
      const result = await waitForOperation(probe(signal, round + 1, assertOpen), signal);
      assertOpen();
      if (result !== undefined) return result;
      await waitInterval(Math.min(INTERVALS_MS[round] ?? 15_000, remaining()), signal);
    }
  } catch (error) {
    owner.throwIfAborted();
    if (deadline.signal.aborted) return undefined;
    throw error;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
