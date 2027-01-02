/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web CSRF 协调器的登录代际围栏、共享加载与取消所有权。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAuthEpochCoordinator,
  createMemoryAuthEpochPlatform,
  type AuthEpochCoordinator
} from "../../apps/web/src/api/auth-epoch.ts";
import {
  createCsrfTokenCache,
  CsrfSessionEpochChangedError,
  type CsrfTokenCache
} from "../../apps/web/src/api/csrf.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) {
    throw new Error("deferred 未初始化");
  }
  return { promise, resolve };
}

let coordinator: AuthEpochCoordinator;
let cache: CsrfTokenCache;
let epochSequence = 0;

function nextEpochId(): string {
  epochSequence += 1;
  return `00000000-0000-7000-8000-${String(epochSequence).padStart(12, "0")}`;
}

async function advanceAuthEpoch(): Promise<void> {
  await coordinator.runTransition("logout", (capability) => {
    capability.commitSettled();
    return Promise.resolve();
  });
}

beforeEach(async () => {
  coordinator = createAuthEpochCoordinator(createMemoryAuthEpochPlatform(nextEpochId));
  await coordinator.start();
  cache = createCsrfTokenCache(coordinator);
});

afterEach(async () => {
  cache.dispose();
  await coordinator.dispose();
});

describe("CSRF session epoch coordinator", () => {
  it("同一 epoch 的并发冷启动共享一次 token load", async () => {
    const epoch = coordinator.captureLease();
    const token = deferred<string>();
    const loader = vi.fn(() => token.promise);

    const first = cache.getOrLoad(epoch, loader);
    const second = cache.getOrLoad(epoch, loader);
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledOnce();
    });

    token.resolve("csrf-shared");
    await expect(Promise.all([first, second])).resolves.toEqual(["csrf-shared", "csrf-shared"]);
    expect(loader).toHaveBeenCalledOnce();
  });

  it("reset 取消旧 loader，迟到结果不能覆盖新 epoch cache", async () => {
    const oldEpoch = coordinator.captureLease();
    const oldToken = deferred<string>();
    const oldLoader = vi.fn(() => oldToken.promise);
    const staleRequest = cache.getOrLoad(oldEpoch, oldLoader);
    await vi.waitFor(() => {
      expect(oldLoader).toHaveBeenCalledOnce();
    });

    const staleRejection = expect(staleRequest).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    const epochChange = advanceAuthEpoch();
    await staleRejection;
    expect(oldEpoch.signal.aborted).toBe(true);
    oldToken.resolve("csrf-old");
    await epochChange;
    const newEpoch = coordinator.captureLease();
    await expect(cache.getOrLoad(newEpoch, () => Promise.resolve("csrf-new"))).resolves.toBe("csrf-new");

    await Promise.resolve();
    await Promise.resolve();

    const shouldNotReload = vi.fn(() => Promise.resolve("unexpected"));
    await expect(cache.getOrLoad(newEpoch, shouldNotReload)).resolves.toBe("csrf-new");
    expect(shouldNotReload).not.toHaveBeenCalled();
  });

  it("调用方取消只停止自身等待，不中断同 epoch 的共享 load", async () => {
    const epoch = coordinator.captureLease();
    const token = deferred<string>();
    const loader = vi.fn(() => token.promise);
    const caller = new AbortController();

    const cancelledWaiter = cache.getOrLoad(epoch, loader, caller.signal);
    const survivingWaiter = cache.getOrLoad(epoch, loader);
    caller.abort(new DOMException("caller stopped", "AbortError"));
    await expect(cancelledWaiter).rejects.toMatchObject({ name: "AbortError" });

    token.resolve("csrf-survives");
    await expect(survivingWaiter).resolves.toBe("csrf-survives");
    expect(loader).toHaveBeenCalledOnce();
    expect(epoch.signal.aborted).toBe(false);
  });

  it("最后一个 waiter 取消后 abort 共享 load，后续调用可重新加载", async () => {
    const epoch = coordinator.captureLease();
    let loaderSignal: AbortSignal | undefined;
    const loader = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          loaderSignal = signal;
          signal.addEventListener(
            "abort",
            () => {
              reject(signal.reason instanceof Error ? signal.reason : new Error("load aborted"));
            },
            { once: true }
          );
        })
    );
    const firstCaller = new AbortController();
    const secondCaller = new AbortController();
    const first = cache.getOrLoad(epoch, loader, firstCaller.signal);
    const second = cache.getOrLoad(epoch, loader, secondCaller.signal);
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledOnce();
    });

    firstCaller.abort(new DOMException("first stopped", "AbortError"));
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(loaderSignal?.aborted).toBe(false);

    secondCaller.abort(new DOMException("second stopped", "AbortError"));
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(loaderSignal?.aborted).toBe(true);

    await expect(cache.getOrLoad(epoch, () => Promise.resolve("csrf-reloaded"))).resolves.toBe(
      "csrf-reloaded"
    );
  });

  it("loader 失败后清理 pending，下一次调用可重试", async () => {
    const epoch = coordinator.captureLease();
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce("csrf-recovered");

    await expect(cache.getOrLoad(epoch, loader)).rejects.toThrow("network down");
    await expect(cache.getOrLoad(epoch, loader)).resolves.toBe("csrf-recovered");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

it.each(["末位超时", "末位取消", "仍有等待者"] as const)("共享防伪请求限时归属 %s", async (mode) => {
  const epoch = coordinator.captureLease();
  const token = deferred<string>();
  const start = deferred<AbortSignal>();
  const loader = (signal: AbortSignal) => {
    start.resolve(signal);
    return token.promise;
  };
  const caller = new AbortController();
  const first = cache.getOrLoad(epoch, loader, caller.signal);
  const loading = await start.promise;
  const second = mode === "仍有等待者" ? cache.getOrLoad(epoch, loader) : undefined;
  const cause =
    mode === "末位取消"
      ? new DOMException("cancel", "AbortError")
      : new DOMException("deadline", "TimeoutError");
  caller.abort(cause);
  await expect(first).rejects.toBe(cause);
  token.resolve("proof");
  expect(loading.aborted).toBe(!second);
  if (!second) expect(loading.reason).toMatchObject({ name: cause.name });
  if (second) await expect(second).resolves.toBe("proof");
});
