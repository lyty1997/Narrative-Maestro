/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一 Writer 对账及权威读取的串行退避节奏与窗口截止。
 */

import { waitForOperation } from "../../api/operation-utils.ts";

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
  probe: (signal: AbortSignal, round: number) => Promise<T | undefined>
): Promise<T | undefined> {
  owner.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([owner, deadline.signal]);
  const end = performance.now() + WINDOW_MS;
  const timer = setTimeout(() => {
    deadline.abort();
  }, WINDOW_MS);
  try {
    for (let round = 0; performance.now() < end; round++) {
      signal.throwIfAborted();
      const result = await waitForOperation(probe(signal, round + 1), signal);
      signal.throwIfAborted();
      if (result !== undefined) return result;
      await waitInterval(INTERVALS_MS[round] ?? 15_000, signal);
    }
    return undefined;
  } catch (error) {
    owner.throwIfAborted();
    if (deadline.signal.aborted) return undefined;
    throw error;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
