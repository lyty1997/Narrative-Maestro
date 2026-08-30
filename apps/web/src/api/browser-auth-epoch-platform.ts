/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 Auth epoch coordinator 接到浏览器 Storage、恢复事件、BroadcastChannel 与 Web Locks。
 */

import { createUuidV7 } from "@narrative-maestro/shared";

import {
  AUTH_EPOCH_COOKIE_LOCK_NAME,
  AUTH_EPOCH_STORAGE_KEY,
  AUTH_EPOCH_TRANSITION_LOCK_NAME,
  AuthEpochUnavailableError,
  createAuthEpochCoordinator,
  createMemoryAuthEpochPlatform,
  type AuthEpochCoordinator,
  type AuthEpochPlatform
} from "./auth-epoch.ts";

const AUTH_EPOCH_CHANNEL_NAME = "nm.auth_epoch.v1";

export function createBrowserAuthEpochPlatform(browserWindow: Window & typeof globalThis): AuthEpochPlatform {
  let disposed = false;
  let channel: BroadcastChannel | undefined;

  const assertOpen = (): void => {
    if (disposed) {
      throw new AuthEpochUnavailableError("browser auth epoch platform 已 dispose");
    }
  };

  const ensureChannel = (): BroadcastChannel | undefined => {
    if (channel !== undefined) return channel;
    if (typeof browserWindow.BroadcastChannel !== "function") return undefined;
    try {
      channel = new browserWindow.BroadcastChannel(AUTH_EPOCH_CHANNEL_NAME);
    } catch {
      return undefined;
    }
    return channel;
  };

  return {
    readMarker() {
      assertOpen();
      return browserWindow.localStorage.getItem(AUTH_EPOCH_STORAGE_KEY);
    },

    writeMarker(raw) {
      assertOpen();
      // Storage 是正确性来源；Broadcast 只在持久写成功后做低延迟唤醒。
      browserWindow.localStorage.setItem(AUTH_EPOCH_STORAGE_KEY, raw);
      try {
        ensureChannel()?.postMessage({ type: "auth_epoch_changed" });
      } catch {
        // Broadcast 可降级；其它 tab 仍由 storage event 与每边界回读收敛。
      }
    },

    subscribeExternalChange(listener) {
      assertOpen();
      const onStorage = (event: StorageEvent): void => {
        if (event.key === AUTH_EPOCH_STORAGE_KEY || event.key === null) {
          listener();
        }
      };
      const onBroadcast = (): void => {
        listener();
      };
      browserWindow.addEventListener("storage", onStorage);
      const activeChannel = ensureChannel();
      activeChannel?.addEventListener("message", onBroadcast);
      return () => {
        browserWindow.removeEventListener("storage", onStorage);
        activeChannel?.removeEventListener("message", onBroadcast);
      };
    },

    subscribeResume(listener) {
      assertOpen();
      const onVisible = (): void => {
        if (browserWindow.document.visibilityState === "visible") listener();
      };
      browserWindow.addEventListener("focus", listener);
      browserWindow.addEventListener("pageshow", listener);
      browserWindow.document.addEventListener("visibilitychange", onVisible);
      return () => {
        browserWindow.removeEventListener("focus", listener);
        browserWindow.removeEventListener("pageshow", listener);
        browserWindow.document.removeEventListener("visibilitychange", onVisible);
      };
    },

    withLock<T>(
      resource: "transition" | "cookie",
      mode: "shared" | "exclusive",
      signal: AbortSignal | undefined,
      operation: () => Promise<T>
    ): Promise<T> {
      assertOpen();
      const rawLocks: unknown = Reflect.get(browserWindow.navigator, "locks");
      if (
        typeof rawLocks !== "object" ||
        rawLocks === null ||
        typeof Reflect.get(rawLocks, "request") !== "function"
      ) {
        return Promise.reject(
          new AuthEpochUnavailableError("浏览器不支持 Web Locks，认证 cookie transition 必须 fail closed")
        );
      }
      const locks = rawLocks as LockManager;
      const options: LockOptions = signal === undefined ? { mode } : { mode, signal };
      const lockName =
        resource === "transition" ? AUTH_EPOCH_TRANSITION_LOCK_NAME : AUTH_EPOCH_COOKIE_LOCK_NAME;
      return locks.request(lockName, options, async () => operation());
    },

    createEpochId: createUuidV7,

    dispose() {
      if (disposed) return;
      disposed = true;
      channel?.close();
      channel = undefined;
    }
  };
}

let defaultCoordinator: AuthEpochCoordinator | undefined;

/** 延迟到第一次 transport 调用才触碰 window，避免 Next SSR 在模块求值期访问浏览器全局。 */
export function getDefaultAuthEpochCoordinator(): AuthEpochCoordinator {
  if (defaultCoordinator !== undefined) return defaultCoordinator;
  const platform =
    typeof window === "undefined"
      ? createMemoryAuthEpochPlatform(createUuidV7)
      : createBrowserAuthEpochPlatform(window);
  defaultCoordinator = createAuthEpochCoordinator(platform);
  return defaultCoordinator;
}

export async function disposeDefaultAuthEpochCoordinator(): Promise<void> {
  const coordinator = defaultCoordinator;
  await coordinator?.dispose();
  if (defaultCoordinator === coordinator) defaultCoordinator = undefined;
}
