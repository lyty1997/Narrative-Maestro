/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一协调跨 Tab 认证 epoch、持久 marker、请求 lease 与 cookie transition 所有权。
 */

import { UuidSchema, type UUIDv7 } from "@narrative-maestro/shared";
import { z } from "zod";

export const AUTH_EPOCH_STORAGE_KEY = "nm.auth_epoch";
export const AUTH_EPOCH_TRANSITION_LOCK_NAME = "nm.auth_epoch.transition.v1";
export const AUTH_EPOCH_COOKIE_LOCK_NAME = "nm.auth_epoch.cookie.v1";

const SETTLED_MARKER_SCHEMA = z
  .object({
    version: z.literal(1),
    epoch_id: UuidSchema,
    phase: z.literal("settled")
  })
  .strict();

const TRANSITIONING_MARKER_SCHEMA = z
  .object({
    version: z.literal(1),
    epoch_id: UuidSchema,
    phase: z.literal("transitioning"),
    kind: z.enum(["login", "logout"])
  })
  .strict();

const LOGOUT_MARKER_SCHEMA = z.strictObject({
  version: z.literal(2),
  epoch_id: UuidSchema,
  phase: z.literal("transitioning"),
  kind: z.literal("logout"),
  reason: z.enum(["logout", "session_expired"])
});
const AUTH_EPOCH_MARKER_SCHEMA = z.union([
  SETTLED_MARKER_SCHEMA,
  TRANSITIONING_MARKER_SCHEMA,
  LOGOUT_MARKER_SCHEMA
]);

export type AuthTransitionKind = "login" | "logout";
export type AuthEpochMarker = Readonly<z.infer<typeof AUTH_EPOCH_MARKER_SCHEMA>>;
export type AuthLogoutReason = z.infer<typeof LOGOUT_MARKER_SCHEMA>["reason"] | "legacy";

export function logoutReason(marker: AuthEpochMarker): AuthLogoutReason | undefined {
  if (marker.phase !== "transitioning" || marker.kind !== "logout") return undefined;
  return marker.version === 2 ? marker.reason : "legacy";
}

export interface AuthEpochLease {
  readonly epochId: UUIDv7;
  readonly generation: number;
  readonly signal: AbortSignal;
}

export interface AuthEpochPlatform {
  readMarker(): string | null;
  writeMarker(raw: string): void;
  subscribeExternalChange(listener: () => void): () => void;
  subscribeResume(listener: () => void): () => void;
  withLock<T>(
    resource: "transition" | "cookie",
    mode: "shared" | "exclusive",
    signal: AbortSignal | undefined,
    operation: () => Promise<T>
  ): Promise<T>;
  createEpochId(): UUIDv7;
  dispose(): void;
}

export interface AuthTransitionCapability {
  readonly epochId: UUIDv7;
  readonly kind: AuthTransitionKind;
  readonly logoutReason?: AuthLogoutReason;
  readonly signal: AbortSignal;
  assertOwned(): void;
  commitSettled(): AuthEpochLease;
}

export interface AuthEpochCoordinator {
  start(): Promise<void>;
  captureLease(): AuthEpochLease;
  assertCurrent(lease: AuthEpochLease): void;
  withCsrfCookieLease<T>(lease: AuthEpochLease, operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
  runTransition<T>(
    intent: AuthTransitionKind | "session_expired",
    operation: (capability: AuthTransitionCapability) => Promise<T>
  ): Promise<T>;
  resumeTransition<T>(
    epochId: UUIDv7,
    operation: (capability: AuthTransitionCapability) => Promise<T>,
    confirmation?: "confirm_legacy"
  ): Promise<T>;
  currentMarker(): AuthEpochMarker;
  subscribeInvalidated(listener: () => void): () => void;
  trackOperation<T>(operation: Promise<T>): Promise<T>;
  dispose(): Promise<void>;
}

export class AuthEpochChangedError extends Error {
  override readonly name = "AuthEpochChangedError";

  constructor(message = "认证 epoch 已变化，旧请求必须停止") {
    super(message);
  }
}

export class AuthTransitionInProgressError extends Error {
  override readonly name = "AuthTransitionInProgressError";

  constructor() {
    super("认证 transition 尚未 settled，业务请求保持阻塞");
  }
}

export class AuthTransitionSupersededError extends Error {
  override readonly name = "AuthTransitionSupersededError";

  constructor() {
    super("认证 transition 已被更新的 epoch 取代");
  }
}

export class AuthEpochUnavailableError extends Error {
  override readonly name = "AuthEpochUnavailableError";
}

interface ActiveEpochState {
  readonly marker: AuthEpochMarker;
  readonly controller: AbortController;
  readonly lease: AuthEpochLease | undefined;
}

function markerEquals(left: AuthEpochMarker, right: AuthEpochMarker): boolean {
  return (
    left.version === right.version &&
    logoutReason(left) === logoutReason(right) &&
    left.epoch_id === right.epoch_id &&
    left.phase === right.phase &&
    (left.phase === "settled" || (right.phase === "transitioning" && left.kind === right.kind))
  );
}

function parseMarker(raw: string): AuthEpochMarker {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (cause: unknown) {
    throw new AuthEpochUnavailableError("nm.auth_epoch 不是合法 JSON", { cause });
  }
  const parsed = AUTH_EPOCH_MARKER_SCHEMA.safeParse(parsedJson);
  if (!parsed.success) {
    throw new AuthEpochUnavailableError("nm.auth_epoch 未通过版本化 schema 校验");
  }
  return parsed.data;
}

function serializeMarker(marker: AuthEpochMarker): string {
  return JSON.stringify(marker);
}

function errorFromUnknown(cause: unknown, message: string): Error {
  return cause instanceof Error ? cause : new Error(message);
}

export function createAuthEpochCoordinator(platform: AuthEpochPlatform): AuthEpochCoordinator {
  let state: ActiveEpochState | undefined;
  let generation = 0;
  let reloadRequired = false;
  let disposed = false;
  let fatalError: Error | undefined;
  let startPromise: Promise<void> | undefined;
  let unsubscribeExternal: (() => void) | undefined;
  let unsubscribeResume: (() => void) | undefined;
  let disposePromise: Promise<void> | undefined;
  const invalidationListeners = new Set<() => void>();
  const trackedOperations = new Set<Promise<unknown>>();

  const assertUsable = (): void => {
    if (disposed) {
      throw new AuthEpochUnavailableError("AuthEpochCoordinator 已 dispose");
    }
    if (fatalError !== undefined) {
      throw fatalError;
    }
  };

  const notifyInvalidated = (): void => {
    for (const listener of invalidationListeners) {
      try {
        listener();
      } catch {
        // 通知只负责同步 stop-admit/mask；持久 marker 已提交后，单个 consumer 失败不能反转状态或跳过其余清理。
      }
    }
  };

  const trackOperation = <T>(operation: Promise<T>): Promise<T> => {
    if (disposed) {
      throw new AuthEpochUnavailableError("AuthEpochCoordinator 已 dispose，不能登记新 operation");
    }
    const tracked: Promise<T> = operation.then(
      (value) => {
        trackedOperations.delete(tracked);
        return value;
      },
      (error: unknown) => {
        trackedOperations.delete(tracked);
        throw error;
      }
    );
    trackedOperations.add(tracked);
    return tracked;
  };

  const abortState = (reason: Error): void => {
    if (state !== undefined && !state.controller.signal.aborted) {
      state.controller.abort(reason);
    }
  };

  const failClosed = (cause: unknown): never => {
    const error =
      cause instanceof AuthEpochUnavailableError
        ? cause
        : new AuthEpochUnavailableError("读取或写入 auth epoch 失败", {
            cause: errorFromUnknown(cause, "未知 auth epoch 故障")
          });
    fatalError = error;
    reloadRequired = true;
    abortState(error);
    notifyInvalidated();
    throw error;
  };

  const readRequiredMarker = (): AuthEpochMarker => {
    assertUsable();
    let raw: string | null;
    try {
      raw = platform.readMarker();
    } catch (cause: unknown) {
      return failClosed(cause);
    }
    if (raw === null) {
      return failClosed(new AuthEpochUnavailableError("已初始化的 nm.auth_epoch 不得缺失"));
    }
    try {
      return parseMarker(raw);
    } catch (cause: unknown) {
      return failClosed(cause);
    }
  };

  const createState = (marker: AuthEpochMarker): ActiveEpochState => {
    const controller = new AbortController();
    generation += 1;
    return {
      marker,
      controller,
      lease:
        marker.phase === "settled"
          ? { epochId: marker.epoch_id, generation, signal: controller.signal }
          : undefined
    };
  };

  const adopt = (marker: AuthEpochMarker, source: "initial" | "owned" | "external"): void => {
    const previous = state;
    if (previous !== undefined && markerEquals(previous.marker, marker)) {
      if (source === "owned") {
        reloadRequired = false;
      }
      return;
    }
    if (previous !== undefined) {
      // 同一轮只允许从原动作收敛到稳定态。换原因、换版本都不能重用原操作权。
      if (previous.marker.epoch_id === marker.epoch_id && marker.phase === "transitioning")
        failClosed(new AuthEpochUnavailableError("同一轮登录操作的标记已改变"));
      abortState(new AuthEpochChangedError());
    }
    state = createState(marker);
    reloadRequired = source === "external" || (source === "initial" && marker.phase === "transitioning");
    if (previous !== undefined || marker.phase === "transitioning") {
      notifyInvalidated();
    }
  };

  const syncExternal = (): void => {
    try {
      const marker = readRequiredMarker();
      if (state === undefined || !markerEquals(state.marker, marker)) {
        adopt(marker, "external");
      }
    } catch {
      // failClosed 已保存错误、abort 并通知；事件回调不能再向浏览器事件循环抛未处理异常。
    }
  };

  const syncOrThrow = (): AuthEpochMarker => {
    const marker = readRequiredMarker();
    if (state === undefined || !markerEquals(state.marker, marker)) {
      adopt(marker, "external");
    }
    return marker;
  };

  const writeOwnedMarker = (marker: AuthEpochMarker): void => {
    assertUsable();
    try {
      platform.writeMarker(serializeMarker(marker));
    } catch (cause: unknown) {
      failClosed(cause);
    }
    adopt(marker, "owned");
  };

  const captureLease = (): AuthEpochLease => {
    assertUsable();
    if (state === undefined) {
      throw new AuthEpochUnavailableError("使用 AuthEpochCoordinator 前必须 await start()");
    }
    const marker = syncOrThrow();
    if (marker.phase !== "settled" || state.lease === undefined) {
      throw new AuthTransitionInProgressError();
    }
    if (reloadRequired) {
      throw new AuthEpochChangedError("检测到外部 auth epoch，当前页面必须清理并 reload");
    }
    if (state.lease.signal.aborted) {
      throw new AuthEpochChangedError();
    }
    return state.lease;
  };

  const assertCurrent = (lease: AuthEpochLease): void => {
    assertUsable();
    const marker = syncOrThrow();
    if (reloadRequired || marker.phase !== "settled" || state?.lease !== lease || lease.signal.aborted) {
      throw new AuthEpochChangedError();
    }
  };

  const createCapability = (
    marker: Extract<AuthEpochMarker, { readonly phase: "transitioning" }>
  ): { readonly capability: AuthTransitionCapability; readonly revoke: () => void } => {
    let committed = false;
    let active = true;
    const capabilityController = new AbortController();
    const assertOwned = (): void => {
      assertUsable();
      const persisted = syncOrThrow();
      if (
        !active ||
        committed ||
        !markerEquals(persisted, marker) ||
        !state ||
        !markerEquals(state.marker, marker) ||
        state.controller.signal !== stateSignal
      ) {
        throw new AuthTransitionSupersededError();
      }
    };
    const stateSignal = state?.controller.signal;
    const reason = logoutReason(marker);
    const capability: AuthTransitionCapability = {
      epochId: marker.epoch_id,
      kind: marker.kind,
      ...(reason && { logoutReason: reason }),
      signal:
        stateSignal === undefined
          ? AbortSignal.abort(new AuthTransitionSupersededError())
          : AbortSignal.any([stateSignal, capabilityController.signal]),
      assertOwned,
      commitSettled() {
        assertOwned();
        const settled: AuthEpochMarker = {
          version: 1,
          epoch_id: marker.epoch_id,
          phase: "settled"
        };
        writeOwnedMarker(settled);
        committed = true;
        const lease = state?.lease;
        if (lease === undefined) {
          throw new AuthEpochUnavailableError("settled epoch 未建立 lease");
        }
        return lease;
      }
    };
    return {
      capability,
      revoke() {
        if (!active) return;
        active = false;
        capabilityController.abort(new AuthTransitionSupersededError());
      }
    };
  };

  const start = async (): Promise<void> => {
    assertUsable();
    if (startPromise !== undefined) {
      return startPromise;
    }
    const initialization = platform
      .withLock("transition", "exclusive", undefined, () => {
        assertUsable();
        let raw: string | null;
        try {
          raw = platform.readMarker();
        } catch (cause: unknown) {
          return failClosed(cause);
        }
        let marker: AuthEpochMarker;
        if (raw === null) {
          marker = { version: 1, epoch_id: platform.createEpochId(), phase: "settled" };
          try {
            platform.writeMarker(serializeMarker(marker));
          } catch (cause: unknown) {
            return failClosed(cause);
          }
        } else {
          try {
            marker = parseMarker(raw);
          } catch (cause: unknown) {
            return failClosed(cause);
          }
        }
        adopt(marker, "initial");
        return Promise.resolve();
      })
      .then(() => {
        unsubscribeExternal = platform.subscribeExternalChange(syncExternal);
        unsubscribeResume = platform.subscribeResume(syncExternal);
        syncOrThrow();
      })
      .catch((cause: unknown) => failClosed(cause));
    startPromise = trackOperation(initialization);
    return startPromise;
  };

  return {
    start,
    captureLease,
    assertCurrent,

    async withCsrfCookieLease<T>(
      lease: AuthEpochLease,
      operation: (signal: AbortSignal) => Promise<T>
    ): Promise<T> {
      await start();
      assertCurrent(lease);
      return trackOperation(
        platform.withLock("cookie", "shared", lease.signal, async () => {
          assertCurrent(lease);
          try {
            const result = await operation(lease.signal);
            assertCurrent(lease);
            return result;
          } catch (cause: unknown) {
            assertCurrent(lease);
            throw cause;
          }
        })
      );
    },

    async runTransition<T>(
      intent: AuthTransitionKind | "session_expired",
      operation: (capability: AuthTransitionCapability) => Promise<T>
    ): Promise<T> {
      await start();
      let baseLease: AuthEpochLease;
      try {
        baseLease = captureLease();
      } catch {
        throw new AuthTransitionSupersededError();
      }
      return trackOperation(
        platform.withLock("transition", "exclusive", undefined, async () => {
          const current = syncOrThrow();
          if (
            reloadRequired ||
            current.phase !== "settled" ||
            current.epoch_id !== baseLease.epochId ||
            state?.lease !== baseLease
          ) {
            throw new AuthTransitionSupersededError();
          }
          const epoch_id = platform.createEpochId();
          const marker: AuthEpochMarker =
            intent === "login"
              ? { version: 1, epoch_id, phase: "transitioning", kind: "login" }
              : { version: 2, epoch_id, phase: "transitioning", kind: "logout", reason: intent };
          writeOwnedMarker(marker);
          return platform.withLock("cookie", "exclusive", undefined, async () => {
            const handle = createCapability(marker);
            try {
              handle.capability.assertOwned();
              return await operation(handle.capability);
            } finally {
              handle.revoke();
            }
          });
        })
      );
    },

    async resumeTransition<T>(
      epochId: UUIDv7,
      operation: (capability: AuthTransitionCapability) => Promise<T>,
      confirmation?: "confirm_legacy"
    ): Promise<T> {
      await start();
      return trackOperation(
        platform.withLock("transition", "exclusive", undefined, async () => {
          const marker = syncOrThrow();
          if (
            marker.phase !== "transitioning" ||
            marker.epoch_id !== epochId ||
            (logoutReason(marker) === "legacy") !== (confirmation === "confirm_legacy")
          ) {
            throw new AuthTransitionSupersededError();
          }
          reloadRequired = false;
          return platform.withLock("cookie", "exclusive", undefined, async () => {
            const handle = createCapability(marker);
            try {
              handle.capability.assertOwned();
              return await operation(handle.capability);
            } finally {
              handle.revoke();
            }
          });
        })
      );
    },

    currentMarker(): AuthEpochMarker {
      assertUsable();
      return syncOrThrow();
    },

    subscribeInvalidated(listener): () => void {
      assertUsable();
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },

    trackOperation,

    async dispose(): Promise<void> {
      if (disposePromise !== undefined) return disposePromise;
      unsubscribeExternal?.();
      unsubscribeResume?.();
      abortState(new AuthEpochChangedError("AuthEpochCoordinator 已 dispose"));
      notifyInvalidated();
      invalidationListeners.clear();
      disposed = true;
      disposePromise = Promise.allSettled([...trackedOperations]).then(() => {
        platform.dispose();
      });
      return disposePromise;
    }
  };
}

export interface MemoryAuthEpochPlatform extends AuthEpochPlatform {
  emitExternalChange(): void;
  emitResume(): void;
  rawMarker(): string | null;
}

/** Node/SSR 与局部单元测试使用；所有 lock 串行化，比 shared/exclusive 契约更保守。 */
export function createMemoryAuthEpochPlatform(createEpochId: () => UUIDv7): MemoryAuthEpochPlatform {
  let raw: string | null = null;
  const lockTails: Record<"transition" | "cookie", Promise<void>> = {
    transition: Promise.resolve(),
    cookie: Promise.resolve()
  };
  let disposed = false;
  const externalListeners = new Set<() => void>();
  const resumeListeners = new Set<() => void>();

  return {
    readMarker() {
      if (disposed) throw new AuthEpochUnavailableError("memory epoch platform 已 dispose");
      return raw;
    },
    writeMarker(value) {
      if (disposed) throw new AuthEpochUnavailableError("memory epoch platform 已 dispose");
      raw = value;
    },
    subscribeExternalChange(listener) {
      externalListeners.add(listener);
      return () => externalListeners.delete(listener);
    },
    subscribeResume(listener) {
      resumeListeners.add(listener);
      return () => resumeListeners.delete(listener);
    },
    withLock<T>(
      resource: "transition" | "cookie",
      _mode: "shared" | "exclusive",
      signal: AbortSignal | undefined,
      operation: () => Promise<T>
    ): Promise<T> {
      const result = lockTails[resource].then(async () => {
        if (signal?.aborted === true) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted", "AbortError");
        }
        return operation();
      });
      lockTails[resource] = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
    createEpochId,
    dispose() {
      disposed = true;
      externalListeners.clear();
      resumeListeners.clear();
    },
    emitExternalChange() {
      for (const listener of externalListeners) listener();
    },
    emitResume() {
      for (const listener of resumeListeners) listener();
    },
    rawMarker() {
      return raw;
    }
  };
}
