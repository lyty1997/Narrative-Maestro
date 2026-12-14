/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在路由测试中模拟浏览器独占锁的占用、失效和归还，保留会话自己的锁路径。
 */

export function installChapterLocks() {
  const claims: string[] = [];
  const held = new Set<string>();
  const pending = new Map<string, () => void>();
  const state = { busy: false, disabled: false };
  const base = navigator.locks;
  const request = async (
    name: string,
    options: LockOptions,
    run: (grant: Lock | null) => Promise<unknown>
  ): Promise<unknown> => {
    if (!name.startsWith("nm:chapter-write:")) return base.request(name, options, run);
    claims.push(name);
    if (state.disabled || options.mode !== "exclusive" || options.ifAvailable !== true || options.signal)
      throw new Error("未获得浏览器独占权");
    if (state.busy || held.has(name)) return run(null);
    held.add(name);
    const dropped = new Promise<void>((resolve) => {
      pending.set(name, resolve);
    });
    try {
      return await Promise.race([run({ name, mode: "exclusive" }), dropped]);
    } finally {
      pending.delete(name);
      held.delete(name);
    }
  };
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
  return {
    state,
    held,
    claims,
    drop: () => {
      for (const lose of pending.values()) lose();
    }
  };
}

export function delayedRead<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
