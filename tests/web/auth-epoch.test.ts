/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用共享 origin / 独立 realm 验证 Auth epoch marker、transition lock、漏事件围栏与资源清理。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AuthEpochChangedError,
  AuthEpochUnavailableError,
  AuthTransitionInProgressError,
  AuthTransitionSupersededError,
  createAuthEpochCoordinator,
  type AuthEpochCoordinator,
  type AuthEpochPlatform,
  type AuthTransitionCapability
} from "../../apps/web/src/api/auth-epoch.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

interface FakeTab {
  readonly platform: AuthEpochPlatform;
  dropExternalEvents(drop: boolean): void;
  emitResume(): void;
  listenerCount(): number;
  isDisposed(): boolean;
}

class FakeOrigin {
  #rawMarker: string | null = null;
  #sequence = 0;
  readonly #lockTails: Record<"transition" | "cookie", Promise<void>> = {
    transition: Promise.resolve(),
    cookie: Promise.resolve()
  };
  readonly #tabs = new Map<
    string,
    {
      readonly external: Set<() => void>;
      readonly resume: Set<() => void>;
      dropExternal: boolean;
      disposed: boolean;
    }
  >();

  openTab(name: string): FakeTab {
    const state = {
      external: new Set<() => void>(),
      resume: new Set<() => void>(),
      dropExternal: false,
      disposed: false
    };
    this.#tabs.set(name, state);
    const assertOpen = (): void => {
      if (state.disposed) throw new Error(`tab ${name} 已 dispose`);
    };
    const platform: AuthEpochPlatform = {
      readMarker: () => {
        assertOpen();
        return this.#rawMarker;
      },
      writeMarker: (raw) => {
        assertOpen();
        this.#rawMarker = raw;
        for (const [otherName, other] of this.#tabs) {
          if (otherName === name || other.disposed || other.dropExternal) continue;
          for (const listener of other.external) listener();
        }
      },
      subscribeExternalChange: (listener) => {
        state.external.add(listener);
        return () => {
          state.external.delete(listener);
        };
      },
      subscribeResume: (listener) => {
        state.resume.add(listener);
        return () => {
          state.resume.delete(listener);
        };
      },
      withLock: <T>(
        resource: "transition" | "cookie",
        _mode: "shared" | "exclusive",
        signal: AbortSignal | undefined,
        operation: () => Promise<T>
      ): Promise<T> => {
        const result = this.#lockTails[resource].then(async () => {
          if (signal?.aborted === true) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new DOMException("The operation was aborted", "AbortError");
          }
          return operation();
        });
        this.#lockTails[resource] = result.then(
          () => undefined,
          () => undefined
        );
        return result;
      },
      createEpochId: () => {
        this.#sequence += 1;
        return `00000000-0000-7000-8000-${String(this.#sequence).padStart(12, "0")}`;
      },
      dispose: () => {
        state.disposed = true;
        state.external.clear();
        state.resume.clear();
      }
    };
    return {
      platform,
      dropExternalEvents(drop) {
        state.dropExternal = drop;
      },
      emitResume() {
        for (const listener of state.resume) listener();
      },
      listenerCount() {
        return state.external.size + state.resume.size;
      },
      isDisposed() {
        return state.disposed;
      }
    };
  }

  replaceMarker(raw: string | null, notify = true): void {
    this.#rawMarker = raw;
    if (!notify) return;
    for (const state of this.#tabs.values()) {
      if (state.disposed || state.dropExternal) continue;
      for (const listener of state.external) listener();
    }
  }
}

const coordinators: AuthEpochCoordinator[] = [];

async function openCoordinator(
  origin: FakeOrigin,
  tabName: string
): Promise<{
  readonly coordinator: AuthEpochCoordinator;
  readonly tab: FakeTab;
}> {
  const tab = origin.openTab(tabName);
  const coordinator = createAuthEpochCoordinator(tab.platform);
  coordinators.push(coordinator);
  await coordinator.start();
  return { coordinator, tab };
}

afterEach(async () => {
  await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.dispose()));
});

describe("Auth epoch coordinator", () => {
  it("两个 realm 启动时共享同一 settled marker，但 lease/AbortSignal 各自独立", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");

    const aLease = a.coordinator.captureLease();
    const bLease = b.coordinator.captureLease();
    expect(aLease.epochId).toBe(bLease.epochId);
    expect(aLease).not.toBe(bLease);
    expect(aLease.signal).not.toBe(bLease.signal);
  });

  it("外部 transitioning 立即 abort 旧 lease；settled 后旧页面仍必须 reload，不能静默采纳", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");
    const aLease = a.coordinator.captureLease();
    const invalidated = vi.fn();
    a.coordinator.subscribeInvalidated(invalidated);

    await b.coordinator.runTransition("logout", (capability) => {
      expect(aLease.signal.aborted).toBe(true);
      expect(() => a.coordinator.captureLease()).toThrow(AuthTransitionInProgressError);
      capability.commitSettled();
      return Promise.resolve();
    });

    expect(invalidated).toHaveBeenCalled();
    expect(() => a.coordinator.captureLease()).toThrow(AuthEpochChangedError);
    expect(b.coordinator.captureLease().signal.aborted).toBe(false);
  });

  it("漏掉 storage/broadcast 事件时，每边界同步回读仍拒绝旧 lease", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");
    const staleLease = a.coordinator.captureLease();
    a.tab.dropExternalEvents(true);

    await b.coordinator.runTransition("login", (capability) => {
      capability.commitSettled();
      return Promise.resolve();
    });

    expect(staleLease.signal.aborted).toBe(false);
    expect(() => {
      a.coordinator.assertCurrent(staleLease);
    }).toThrow(AuthEpochChangedError);
    expect(staleLease.signal.aborted).toBe(true);
  });

  it("exclusive transition 等待在途 CSRF cookie shared lease 收敛后才执行", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");
    const csrfGate = deferred<undefined>();
    let csrfStarted = false;
    let transitionStarted = false;

    const csrfLease = a.coordinator.captureLease();
    const csrf = a.coordinator.withCsrfCookieLease(csrfLease, async () => {
      csrfStarted = true;
      return csrfGate.promise;
    });
    await vi.waitFor(() => {
      expect(csrfStarted).toBe(true);
    });
    const transition = b.coordinator.runTransition("logout", (capability) => {
      transitionStarted = true;
      capability.commitSettled();
      return Promise.resolve();
    });
    await Promise.resolve();
    expect(transitionStarted).toBe(false);
    await vi.waitFor(() => {
      expect(csrfLease.signal.aborted).toBe(true);
      expect(a.coordinator.currentMarker()).toMatchObject({ phase: "transitioning" });
    });

    csrfGate.resolve(undefined);
    await expect(csrf).rejects.toBeInstanceOf(AuthEpochChangedError);
    await transition;
    expect(transitionStarted).toBe(true);
  });

  it("并发 transition 只有先取得 ownership 的请求执行，排队败方在 callback/HTTP 前失效", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");
    const firstGate = deferred<undefined>();
    const secondCallback = vi.fn();

    const first = a.coordinator.runTransition("login", async (capability) => {
      await firstGate.promise;
      capability.commitSettled();
    });
    await vi.waitFor(() => {
      expect(a.coordinator.currentMarker()).toMatchObject({ phase: "transitioning" });
    });
    const second = b.coordinator.runTransition("login", (capability) => {
      secondCallback();
      capability.commitSettled();
      return Promise.resolve();
    });

    firstGate.resolve(undefined);
    await first;
    await expect(second).rejects.toBeInstanceOf(AuthTransitionSupersededError);
    expect(secondCallback).not.toHaveBeenCalled();
  });

  it("transitioning marker 可按同 epoch resume；旧 transition capability 不能覆盖新结果", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const b = await openCoordinator(origin, "b");
    let epochId: string | undefined;
    let staleCapability: AuthTransitionCapability | undefined;

    await a.coordinator.runTransition("logout", (capability) => {
      epochId = capability.epochId;
      staleCapability = capability;
      return Promise.resolve();
    });
    if (epochId === undefined) throw new Error("未捕获 transition epoch");
    if (staleCapability === undefined) throw new Error("未捕获 transition capability");
    expect(staleCapability.signal.aborted).toBe(true);
    expect(() => {
      staleCapability?.assertOwned();
    }).toThrow(AuthTransitionSupersededError);

    await b.coordinator.resumeTransition(epochId, (capability) => {
      expect(capability.kind).toBe("logout");
      capability.commitSettled();
      return Promise.resolve();
    });
    expect(b.coordinator.captureLease().epochId).toBe(epochId);
    expect(() => a.coordinator.captureLease()).toThrow(AuthEpochChangedError);
  });

  it("marker 损坏或初始化后缺失都 fail closed 并 abort 旧 lease", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const lease = a.coordinator.captureLease();

    origin.replaceMarker("{broken-json");
    expect(lease.signal.aborted).toBe(true);
    expect(() => {
      a.coordinator.assertCurrent(lease);
    }).toThrow(AuthEpochUnavailableError);

    const secondOrigin = new FakeOrigin();
    const b = await openCoordinator(secondOrigin, "b");
    const secondLease = b.coordinator.captureLease();
    secondOrigin.replaceMarker(null, false);
    b.tab.emitResume();
    expect(secondLease.signal.aborted).toBe(true);
    expect(() => b.coordinator.captureLease()).toThrow(AuthEpochUnavailableError);
  });

  it("拒绝与工作台不一致的轮次及畸形退出原因", async () => {
    const v7 = "00000000-0000-7000-8000-000000000001",
      v4 = v7.replace("-7000-", "-4000-");
    const logout = { version: 2, phase: "transitioning", epoch_id: v7, kind: "logout", reason: "logout" };
    for (const marker of [
      { ...logout, epoch_id: v4 },
      { ...logout, reason: "auto" },
      { ...logout, version: 1 },
      { ...logout, kind: "login" },
      { ...logout, version: 3 },
      { version: 1, phase: "settled", epoch_id: v4 }
    ]) {
      const origin = new FakeOrigin();
      origin.replaceMarker(JSON.stringify(marker));
      await expect(openCoordinator(origin, "reader")).rejects.toThrow(AuthEpochUnavailableError);
    }
  });

  it("marker fail-closed 后仍允许 abort listener 登记 cleanup，dispose 等 cleanup settle", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const cleanupGate = deferred<undefined>();
    let cleanup: Promise<undefined> | undefined;
    a.coordinator.subscribeInvalidated(() => {
      cleanup = a.coordinator.trackOperation(cleanupGate.promise);
    });

    origin.replaceMarker("{broken-json");
    expect(cleanup).toBeDefined();
    if (cleanup === undefined) throw new Error("cleanup 未登记");
    const disposal = a.coordinator.dispose();
    await Promise.resolve();
    expect(a.tab.isDisposed()).toBe(false);
    cleanupGate.resolve(undefined);
    await cleanup;
    await disposal;
    expect(a.tab.isDisposed()).toBe(true);
  });

  it("lock platform 不可用时 start 在任何业务/认证 callback 前 fail closed", async () => {
    const origin = new FakeOrigin();
    const tab = origin.openTab("no-locks");
    const unavailablePlatform: AuthEpochPlatform = {
      ...tab.platform,
      withLock: () => Promise.reject(new AuthEpochUnavailableError("locks unavailable"))
    };
    const coordinator = createAuthEpochCoordinator(unavailablePlatform);
    coordinators.push(coordinator);

    await expect(coordinator.start()).rejects.toBeInstanceOf(AuthEpochUnavailableError);
    expect(() => coordinator.captureLease()).toThrow(AuthEpochUnavailableError);
  });

  it("单个 invalidation consumer 抛错不跳过后续 listener，也不反转已提交 marker", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const secondListener = vi.fn();
    a.coordinator.subscribeInvalidated(() => {
      throw new Error("cleanup failed");
    });
    a.coordinator.subscribeInvalidated(secondListener);

    await expect(
      a.coordinator.runTransition("login", (capability) => {
        capability.commitSettled();
        return Promise.resolve();
      })
    ).resolves.toBeUndefined();
    expect(secondListener).toHaveBeenCalled();
    expect(a.coordinator.currentMarker()).toMatchObject({ phase: "settled" });
  });

  it("dispose 先 abort 再等待 tracked operation settle，最后才关闭 platform", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const gate = deferred<undefined>();
    const tracked = a.coordinator.trackOperation(gate.promise);

    const disposal = a.coordinator.dispose();
    await Promise.resolve();
    expect(a.tab.isDisposed()).toBe(false);
    gate.resolve(undefined);
    await tracked;
    await disposal;
    expect(a.tab.isDisposed()).toBe(true);
  });

  it("dispose 幂等清理 storage/resume listener 并 abort lease", async () => {
    const origin = new FakeOrigin();
    const a = await openCoordinator(origin, "a");
    const lease = a.coordinator.captureLease();
    expect(a.tab.listenerCount()).toBe(2);

    await a.coordinator.dispose();
    await a.coordinator.dispose();
    expect(a.tab.listenerCount()).toBe(0);
    expect(lease.signal.aborted).toBe(true);
  });
});
