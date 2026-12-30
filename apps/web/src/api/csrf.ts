/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Auth epoch lease 内协调内存 CSRF token、共享加载、waiter 取消与迟到结果围栏。
 */

import { isRequestTimeout } from "./request-timeout.ts";
import { AuthEpochChangedError, type AuthEpochCoordinator, type AuthEpochLease } from "./auth-epoch.ts";
import { getDefaultAuthEpochCoordinator } from "./browser-auth-epoch-platform.ts";

export { AuthEpochChangedError as CsrfSessionEpochChangedError };
export type CsrfSessionEpoch = AuthEpochLease;

interface CachedCsrfToken {
  readonly epoch: AuthEpochLease;
  readonly token: string;
}

interface PendingCsrfTokenLoad {
  readonly epoch: AuthEpochLease;
  readonly controller: AbortController;
  readonly lifecycle: {
    waiterCount: number;
    settled: boolean;
    abandoned: boolean;
  };
  readonly promise: Promise<string>;
}

export interface CsrfTokenCache {
  getOrLoad(
    epoch: AuthEpochLease,
    loader: (signal: AbortSignal) => Promise<string>,
    callerSignal?: AbortSignal
  ): Promise<string>;
  invalidate(epoch: AuthEpochLease, tokenUsed: string): void;
  dispose(): void;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

function rejectionError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("CSRF token load 以非 Error 原因失败");
}

async function waitForTokenLoad(promise: Promise<string>, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw abortReason(signal);
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (token) => {
        signal.removeEventListener("abort", onAbort);
        resolve(token);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(rejectionError(error));
      }
    );
  });
}

export function createCsrfTokenCache(epochCoordinator: AuthEpochCoordinator): CsrfTokenCache {
  let cachedToken: CachedCsrfToken | undefined;
  let pendingLoad: PendingCsrfTokenLoad | undefined;
  let disposed = false;

  const assertOpen = (): void => {
    if (disposed) throw new AuthEpochChangedError("CSRF token cache 已 dispose");
  };

  const clear = (): void => {
    cachedToken = undefined;
    const load = pendingLoad;
    pendingLoad = undefined;
    if (load !== undefined) {
      load.lifecycle.abandoned = true;
      load.controller.abort(new AuthEpochChangedError());
    }
  };

  const unsubscribeInvalidated = epochCoordinator.subscribeInvalidated(clear);

  const releaseTokenLoad = (load: PendingCsrfTokenLoad, waiter: AbortSignal): void => {
    load.lifecycle.waiterCount -= 1;
    if (load.lifecycle.waiterCount === 0 && !load.lifecycle.settled) {
      load.lifecycle.abandoned = true;
      if (pendingLoad === load) pendingLoad = undefined;
      load.controller.abort(
        isRequestTimeout(waiter.reason)
          ? waiter.reason
          : new DOMException("CSRF token load 已无等待者", "AbortError")
      );
    }
  };

  return {
    async getOrLoad(epoch, loader, callerSignal): Promise<string> {
      assertOpen();
      epochCoordinator.assertCurrent(epoch);
      if (callerSignal?.aborted === true) throw abortReason(callerSignal);
      if (cachedToken?.epoch === epoch) return cachedToken.token;

      let load = pendingLoad?.epoch === epoch ? pendingLoad : undefined;
      if (load === undefined) {
        const controller = new AbortController();
        const lifecycle = { waiterCount: 0, settled: false, abandoned: false };
        const sharedLoad = epochCoordinator
          .withCsrfCookieLease(epoch, (epochSignal) =>
            loader(AbortSignal.any([epochSignal, controller.signal]))
          )
          .then(
            (token) => {
              lifecycle.settled = true;
              if (lifecycle.abandoned) throw abortReason(controller.signal);
              epochCoordinator.assertCurrent(epoch);
              cachedToken = { epoch, token };
              if (pendingLoad?.promise === sharedLoad) pendingLoad = undefined;
              return token;
            },
            (error: unknown) => {
              lifecycle.settled = true;
              if (pendingLoad?.promise === sharedLoad) pendingLoad = undefined;
              epochCoordinator.assertCurrent(epoch);
              throw rejectionError(error);
            }
          );
        load = { epoch, controller, lifecycle, promise: sharedLoad };
        pendingLoad = load;
      }

      load.lifecycle.waiterCount += 1;
      const waitSignal =
        callerSignal === undefined ? epoch.signal : AbortSignal.any([callerSignal, epoch.signal]);
      try {
        const token = await waitForTokenLoad(load.promise, waitSignal);
        epochCoordinator.assertCurrent(epoch);
        return token;
      } catch (error: unknown) {
        epochCoordinator.assertCurrent(epoch);
        throw error;
      } finally {
        releaseTokenLoad(load, waitSignal);
      }
    },

    invalidate(epoch, tokenUsed): void {
      assertOpen();
      epochCoordinator.assertCurrent(epoch);
      if (cachedToken?.epoch === epoch && cachedToken.token === tokenUsed) cachedToken = undefined;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeInvalidated();
      clear();
    }
  };
}

let defaultCache: { readonly coordinator: AuthEpochCoordinator; readonly cache: CsrfTokenCache } | undefined;

function getDefaultCache(): CsrfTokenCache {
  const coordinator = getDefaultAuthEpochCoordinator();
  if (defaultCache?.coordinator !== coordinator) {
    defaultCache?.cache.dispose();
    defaultCache = { coordinator, cache: createCsrfTokenCache(coordinator) };
  }
  return defaultCache.cache;
}

export function getOrLoadCsrfToken(
  epoch: AuthEpochLease,
  loader: (signal: AbortSignal) => Promise<string>,
  callerSignal?: AbortSignal
): Promise<string> {
  return getDefaultCache().getOrLoad(epoch, loader, callerSignal);
}

export function invalidateCsrfToken(epoch: AuthEpochLease, tokenUsed: string): void {
  getDefaultCache().invalidate(epoch, tokenUsed);
}
