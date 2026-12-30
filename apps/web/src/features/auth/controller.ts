/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 Auth epoch capability、auth/me 对账、session 资源清理与外部 Tab reload。
 */

import { isWorkbench, onWorkbenchDisconnect, WorkbenchDisconnectedError } from "../../api/workbench.ts";
import {
  AuthMeResponseSchema,
  createUuidV7,
  type AuthMeResponse,
  type UUIDv7
} from "@narrative-maestro/shared";

import {
  AuthEpochChangedError,
  AuthEpochUnavailableError,
  AuthTransitionSupersededError,
  logoutReason,
  type AuthLogoutReason,
  type AuthEpochCoordinator,
  type AuthEpochMarker,
  type AuthTransitionCapability,
  type AuthTransitionKind
} from "../../api/auth-epoch.ts";
import { subscribeAuthSessionExpired } from "../../api/auth-session-events.ts";
import type { AuthSessionExpiredListener } from "../../api/auth-session-events.ts";
import { ApiClientContractError, ApiError, type RequestContext } from "../../api/client.ts";
import { qk } from "../../api/query-keys.ts";
import type { SessionQueryClientOwner } from "../../api/session-query-client.ts";
import {
  LocalLoginSchema,
  BrowserCredentialsSchema,
  fetchCurrentAuthSession,
  reconcileCurrentAuthSession,
  submitDevLogin,
  submitLogout,
  type DevCredentials
} from "./api.ts";
import {
  type AuthTransitionCheckpointConsumer,
  type AuthTransitionCleanupPipeline,
  type AuthTransitionMemoryConsumer
} from "./cleanup.ts";
import {
  INITIAL_AUTH_SESSION_STATE,
  reduceAuthSessionState,
  type AuthSessionEvent,
  type AuthSessionState
} from "./state.ts";

export interface AuthFeatureGateway {
  readCurrent(context: RequestContext): Promise<AuthMeResponse>;
  login(
    credentials: DevCredentials,
    context: RequestContext,
    capability: AuthTransitionCapability
  ): Promise<void>;
  logout(context: RequestContext, capability: AuthTransitionCapability): Promise<void>;
  reconcile(context: RequestContext, capability: AuthTransitionCapability): Promise<AuthMeResponse>;
}

export interface AuthSessionControllerDependencies {
  readonly coordinator: AuthEpochCoordinator;
  readonly queryClientOwner: SessionQueryClientOwner;
  readonly cleanup: AuthTransitionCleanupPipeline;
  readonly gateway?: AuthFeatureGateway;
  readonly createTraceId?: () => UUIDv7;
  readonly subscribeSessionExpired?: (listener: AuthSessionExpiredListener) => () => void;
  readonly reload: () => void;
}

export interface AuthSessionController {
  getSnapshot(): AuthSessionState;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  login(credentials: unknown): Promise<void>;
  logout(): Promise<void>;
  resumeLogin(): Promise<void>;
  resumeLogout(confirmation?: "confirm_legacy"): Promise<void>;
  handleSessionExpired(error: unknown): Promise<void>;
  registerCheckpointConsumer(consumer: AuthTransitionCheckpointConsumer): () => void;
  registerMemoryConsumer(consumer: AuthTransitionMemoryConsumer): () => void;
  stop(): void;
  dispose(): Promise<void>;
}

export class AuthInputError extends Error {
  override readonly name = "AuthInputError";
}

export class AuthReconcileContractError extends Error {
  override readonly name = "AuthReconcileContractError";
}

const DEFAULT_GATEWAY: AuthFeatureGateway = {
  readCurrent: fetchCurrentAuthSession,
  login: submitDevLogin,
  logout: submitLogout,
  reconcile: reconcileCurrentAuthSession
};

function isSessionExpired(error: unknown): error is ApiError {
  return error instanceof ApiError && error.errorCode === "auth.session_expired";
}

function isOwnershipLoss(error: unknown): boolean {
  return error instanceof AuthTransitionSupersededError || error instanceof AuthEpochChangedError;
}

function isAuthContractFailure(error: unknown): boolean {
  return error instanceof ApiClientContractError || error instanceof AuthReconcileContractError;
}

function isAbortFrom(signal: AbortSignal, error: unknown): boolean {
  return (
    signal.aborted &&
    (error === signal.reason || (error instanceof DOMException && error.name === "AbortError"))
  );
}

function settledSession(input: unknown): Readonly<AuthMeResponse> {
  const parsed = AuthMeResponseSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuthReconcileContractError("auth/me 未返回有效 user + tenant + features");
  }
  return Object.freeze({
    user: Object.freeze(parsed.data.user),
    tenant: Object.freeze(parsed.data.tenant),
    features: Object.freeze(parsed.data.features)
  });
}

function pendingMarkerError(reason: AuthLogoutReason | undefined): AuthReconcileContractError {
  return new AuthReconcileContractError(
    reason === "legacy"
      ? "旧版无法区分退出和登录过期，请确认是否退出并收回授权"
      : reason === "logout"
        ? "上次退出尚未确认，请继续原来的退出操作"
        : "需要重新核对登录状态"
  );
}

export function createAuthSessionController(
  dependencies: AuthSessionControllerDependencies
): AuthSessionController {
  const {
    coordinator,
    queryClientOwner,
    cleanup,
    gateway = DEFAULT_GATEWAY,
    createTraceId = createUuidV7,
    subscribeSessionExpired = subscribeAuthSessionExpired,
    reload
  } = dependencies;
  let state: AuthSessionState = INITIAL_AUTH_SESSION_STATE;
  let startPromise: Promise<void> | undefined;
  let activeAuthOperation: Promise<void> | undefined;
  let pendingKind: AuthTransitionKind | undefined;
  let ownedEpochId: UUIDv7 | undefined;
  let initializingCoordinator = true;
  let stopped = false;
  let unsubscribeInvalidated: (() => void) | undefined;
  let unsubscribeSessionExpired: (() => void) | undefined;
  let unsubscribeDisconnect: (() => void) | undefined;
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const managedOperations = new Set<Promise<unknown>>();
  const isolationByEpoch = new Map<UUIDv7, Promise<void>>();
  const reloadScheduled = new Set<UUIDv7>();
  let isolationTail: Promise<void> | undefined;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const transition = (event: AuthSessionEvent): void => {
    if (stopped || (state.kind === "fatal" && state.error instanceof WorkbenchDisconnectedError)) return;
    const next = reduceAuthSessionState(state, event);
    if (next === state) return;
    state = next;
    notify();
  };

  const failClosed = (error: unknown): void => {
    transition({ type: "fatal", error });
  };

  const track = <T>(operation: Promise<T>): Promise<T> => {
    managedOperations.add(operation);
    const release = (): void => {
      managedOperations.delete(operation);
    };
    void operation.then(release, release);
    return operation;
  };

  const observeBackground = (operation: Promise<void>): void => {
    const handled = operation.catch((error: unknown) => {
      if (!stopped) failClosed(error);
    });
    let coordinatorTracked = handled;
    try {
      coordinatorTracked = coordinator.trackOperation(handled);
    } catch (error: unknown) {
      failClosed(error);
    }
    void track(coordinatorTracked);
  };

  const ensureIsolation = (epochId: UUIDv7): Promise<void> => {
    const existing = isolationByEpoch.get(epochId);
    if (existing !== undefined) return existing;

    const beginIsolation = (): Promise<void> => {
      try {
        return cleanup.isolate();
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error("Auth cleanup 同步失败"));
      }
    };
    const previousIsolation = isolationTail;
    // 首轮同步进入 isolate() 以封住 descendant unmount 竞态；后续 epoch 无论前轮成功或失败都在同一队列收敛。
    const operation =
      previousIsolation === undefined
        ? beginIsolation()
        : previousIsolation.then(beginIsolation, beginIsolation);
    isolationTail = operation;
    isolationByEpoch.set(epochId, operation);
    const releaseTail = (): void => {
      if (isolationTail === operation) isolationTail = undefined;
    };
    void operation.then(releaseTail, releaseTail);
    observeBackground(operation);
    return operation;
  };

  const currentMarkerOrFatal = (): AuthEpochMarker | undefined => {
    try {
      return coordinator.currentMarker();
    } catch (error: unknown) {
      failClosed(error);
      return undefined;
    }
  };

  const scheduleExternalReload = (marker: Extract<AuthEpochMarker, { phase: "settled" }>): void => {
    if (reloadScheduled.has(marker.epoch_id)) return;
    reloadScheduled.add(marker.epoch_id);
    const operation = ensureIsolation(marker.epoch_id).then(() => {
      if (stopped || ownedEpochId === marker.epoch_id) return;
      const current = currentMarkerOrFatal();
      if (
        current?.phase !== "settled" ||
        current.epoch_id !== marker.epoch_id ||
        state.kind !== "external_stale"
      ) {
        return;
      }
      reload();
    });
    observeBackground(operation);
  };

  const markExternal = (marker: AuthEpochMarker): void => {
    transition({
      type: "external_stale",
      epochId: marker.epoch_id,
      phase: marker.phase,
      ...(marker.phase === "transitioning" ? { transitionKind: marker.kind } : {})
    });
    void ensureIsolation(marker.epoch_id);
    if (marker.phase === "settled") scheduleExternalReload(marker);
  };

  const handleInvalidation = (): void => {
    if (stopped) return;
    const marker = currentMarkerOrFatal();
    if (marker === undefined) return;

    if (initializingCoordinator) {
      if (marker.phase === "transitioning") void ensureIsolation(marker.epoch_id);
      return;
    }
    if (ownedEpochId === marker.epoch_id && marker.phase === "settled") return;

    const locallyRequested = marker.phase === "transitioning" && pendingKind === marker.kind;
    if (locallyRequested) {
      transition(
        marker.kind === "login"
          ? { type: "begin_login", epochId: marker.epoch_id }
          : {
              type: "begin_logout",
              epochId: marker.epoch_id,
              reason: logoutReason(marker) ?? "legacy"
            }
      );
      void ensureIsolation(marker.epoch_id);
      return;
    }
    markExternal(marker);
  };

  const recoverAfterOwnershipLoss = (): void => {
    const marker = currentMarkerOrFatal();
    if (marker !== undefined) markExternal(marker);
  };

  const operationContext = (traceId: UUIDv7, signal?: AbortSignal): RequestContext => ({
    traceId,
    signal: signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
  });

  const cacheAuthenticated = (
    capability: AuthTransitionCapability,
    rawSession: unknown,
    eventType: "authenticated"
  ): void => {
    const session = settledSession(rawSession);
    const lease = capability.commitSettled();
    coordinator.assertCurrent(lease);
    queryClientOwner.getSnapshot().client.setQueryData(qk.authMe, session);
    transition({ type: eventType, session });
  };

  const cacheAnonymous = (
    capability: AuthTransitionCapability,
    reason: "login_failed" | "logout" | "session_expired",
    error?: unknown
  ): void => {
    const lease = capability.commitSettled();
    coordinator.assertCurrent(lease);
    queryClientOwner.getSnapshot().client.removeQueries({ queryKey: qk.authMe, exact: true });
    transition({ type: "anonymous", reason, ...(error === undefined ? {} : { error }) });
  };

  const reconcileLogin = async (
    capability: AuthTransitionCapability,
    context: RequestContext,
    lifecycleError: unknown
  ): Promise<void> => {
    try {
      const session = await gateway.reconcile(context, capability);
      cacheAuthenticated(capability, session, "authenticated");
    } catch (error: unknown) {
      if (isOwnershipLoss(error)) throw error;
      if (isAuthContractFailure(error)) throw error;
      if (isSessionExpired(error)) {
        cacheAnonymous(capability, "login_failed", lifecycleError ?? error);
        return;
      }
      transition({ type: "login_unknown", epochId: capability.epochId, error });
    }
  };

  const reconcileLogout = async (
    capability: AuthTransitionCapability,
    context: RequestContext,
    reason: AuthLogoutReason
  ): Promise<void> => {
    try {
      const session = await gateway.reconcile(context, capability);
      if (reason === "session_expired") {
        // 401 与 auth/me 200 竞态时，以后到的权威 auth/me 建立全新、已清内存的 settled epoch。
        cacheAuthenticated(capability, session, "authenticated");
        return;
      }
      transition({
        type: "logout_pending",
        epochId: capability.epochId,
        reason,
        error: new AuthReconcileContractError("logout 后 auth/me 仍返回有效 session")
      });
    } catch (error: unknown) {
      if (isOwnershipLoss(error)) throw error;
      if (isAuthContractFailure(error)) throw error;
      if (isSessionExpired(error)) {
        cacheAnonymous(capability, reason === "session_expired" ? "session_expired" : "logout");
        return;
      }
      transition({ type: "logout_pending", epochId: capability.epochId, reason, error });
    }
  };

  const performLogin = async (credentials: DevCredentials): Promise<void> => {
    pendingKind = "login";
    const traceId = createTraceId();
    const context = operationContext(traceId);
    try {
      await coordinator.runTransition("login", async (capability) => {
        ownedEpochId = capability.epochId;
        await ensureIsolation(capability.epochId);
        if (state.kind !== "login_transitioning" || state.epochId !== capability.epochId) {
          throw new AuthTransitionSupersededError();
        }
        let lifecycleError: unknown = undefined;
        try {
          await gateway.login(credentials, context, capability);
        } catch (error: unknown) {
          if (isOwnershipLoss(error)) throw error;
          // login response 失败、畸形或断线都不能证明 cookie 是否已经变化，只允许 auth/me 对账。
          lifecycleError = error;
        }
        await reconcileLogin(capability, context, lifecycleError);
      });
    } finally {
      pendingKind = undefined;
      ownedEpochId = undefined;
    }
  };

  const performResumeLogin = async (epochId: UUIDv7): Promise<void> => {
    pendingKind = "login";
    const context = operationContext(createTraceId());
    try {
      await coordinator.resumeTransition(epochId, async (capability) => {
        if (capability.kind !== "login") throw new AuthTransitionSupersededError();
        ownedEpochId = capability.epochId;
        transition({ type: "begin_login", epochId: capability.epochId });
        await ensureIsolation(capability.epochId);
        // 恢复 login transition 只读 auth/me，绝不重放 credentials POST。
        await reconcileLogin(capability, context, undefined);
      });
    } finally {
      pendingKind = undefined;
      ownedEpochId = undefined;
    }
  };

  const performLogout = async (
    epochId: UUIDv7 | undefined,
    reason: AuthLogoutReason,
    confirmation?: "confirm_legacy"
  ): Promise<void> => {
    pendingKind = "logout";
    const context = operationContext(createTraceId());
    const operation = async (capability: AuthTransitionCapability): Promise<void> => {
      if (capability.kind !== "logout" || capability.logoutReason !== reason)
        throw new AuthTransitionSupersededError();
      ownedEpochId = capability.epochId;
      if (epochId !== undefined) {
        transition({ type: "begin_logout", epochId: capability.epochId, reason });
      }
      await ensureIsolation(capability.epochId);
      capability.assertOwned();
      if (
        state.kind !== "logout_transitioning" ||
        state.epochId !== capability.epochId ||
        state.reason !== reason
      ) {
        throw new AuthTransitionSupersededError();
      }
      if (reason !== "session_expired") {
        try {
          await gateway.logout(context, capability);
        } catch (error: unknown) {
          if (isOwnershipLoss(error)) throw error;
          // 工作台丢失引用也会变成匿名，不能据此证明原登录已撤权。
          if (isWorkbench() || !isSessionExpired(error)) {
            transition({
              type: "logout_pending",
              epochId: capability.epochId,
              reason,
              error
            });
            return;
          }
        }
      }
      await reconcileLogout(capability, context, reason);
    };

    try {
      if (epochId === undefined) {
        if (reason === "legacy") throw new AuthTransitionSupersededError();
        await coordinator.runTransition(reason, operation);
      } else {
        await coordinator.resumeTransition(epochId, operation, confirmation);
      }
    } finally {
      pendingKind = undefined;
      ownedEpochId = undefined;
    }
  };

  const handleUnexpectedOperationError = (error: unknown): void => {
    if (stopped || isAbortFrom(lifetime.signal, error)) return;
    if (isOwnershipLoss(error)) {
      recoverAfterOwnershipLoss();
      return;
    }
    if (error instanceof AuthEpochUnavailableError || state.kind !== "fatal") failClosed(error);
  };

  const runExclusive = (operation: () => Promise<void>): Promise<void> => {
    if (activeAuthOperation !== undefined) return activeAuthOperation;
    const managed = track(operation().catch(handleUnexpectedOperationError));
    activeAuthOperation = managed;
    const release = (): void => {
      if (activeAuthOperation === managed) activeAuthOperation = undefined;
    };
    void managed.then(release, release);
    return managed;
  };

  const boot = async (): Promise<void> => {
    unsubscribeDisconnect = onWorkbenchDisconnect(() => {
      if (stopped || lifetime.signal.aborted) return;
      // 遮罩卸载编辑器前同步截取可恢复内容，随后清空业务内存。不改认证标记，不发注销。
      void ensureIsolation(createTraceId());
      const error = new WorkbenchDisconnectedError();
      lifetime.abort(error);
      failClosed(error);
    });
    if (state.kind === "fatal") return;
    unsubscribeInvalidated = coordinator.subscribeInvalidated(handleInvalidation);
    try {
      await coordinator.start();
    } catch (error: unknown) {
      failClosed(error);
      return;
    } finally {
      initializingCoordinator = false;
    }
    if (stopped) return;

    try {
      unsubscribeSessionExpired = subscribeSessionExpired((error) => controller.handleSessionExpired(error));
    } catch (error: unknown) {
      failClosed(error);
      return;
    }

    const marker = currentMarkerOrFatal();
    if (marker === undefined) return;
    if (marker.phase === "transitioning") {
      try {
        await ensureIsolation(marker.epoch_id);
      } catch {
        return;
      }
      transition({
        type: "resume_pending",
        epochId: marker.epoch_id,
        transitionKind: marker.kind,
        reason: logoutReason(marker),
        error: pendingMarkerError(logoutReason(marker))
      });
      return;
    }

    const querySnapshot = queryClientOwner.getSnapshot();
    try {
      const traceId = createTraceId();
      const session = await querySnapshot.client.query({
        queryKey: qk.authMe,
        queryFn: ({ signal }) => gateway.readCurrent(operationContext(traceId, signal))
      });
      if (
        lifetime.signal.aborted ||
        queryClientOwner.getSnapshot().client !== querySnapshot.client ||
        controller.getSnapshot().kind !== "booting"
      ) {
        return;
      }
      transition({ type: "boot_authenticated", session: settledSession(session) });
    } catch (error: unknown) {
      if (lifetime.signal.aborted || controller.getSnapshot().kind !== "booting") return;
      if (isSessionExpired(error)) {
        transition({ type: "boot_anonymous" });
      } else if (isOwnershipLoss(error)) {
        recoverAfterOwnershipLoss();
      } else {
        failClosed(error);
      }
    }
  };

  const controller: AuthSessionController = {
    getSnapshot(): AuthSessionState {
      return state;
    },

    subscribe(listener): () => void {
      if (stopped) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start(): Promise<void> {
      if (startPromise !== undefined) return startPromise;
      if (stopped) return Promise.resolve();
      startPromise = track(
        boot().catch((error: unknown) => {
          handleUnexpectedOperationError(error);
        })
      );
      return startPromise;
    },

    login(credentials): Promise<void> {
      if (state.kind !== "anonymous" || stopped) return Promise.resolve();
      const parsed = (isWorkbench() ? BrowserCredentialsSchema : LocalLoginSchema).safeParse(credentials);
      if (!parsed.success) {
        transition({
          type: "login_validation_failed",
          error: new AuthInputError("请输入有效邮箱和非空密码")
        });
        return Promise.resolve();
      }
      return runExclusive(() => performLogin(parsed.data));
    },

    logout(): Promise<void> {
      if (state.kind !== "authenticated" || stopped) return Promise.resolve();
      return runExclusive(() => performLogout(undefined, "logout"));
    },

    resumeLogin(): Promise<void> {
      if (state.kind !== "login_unknown" || stopped) return Promise.resolve();
      const { epochId } = state;
      return runExclusive(() => performResumeLogin(epochId));
    },

    resumeLogout(confirmation?: "confirm_legacy"): Promise<void> {
      if (state.kind !== "logout_pending" || stopped) return Promise.resolve();
      const { epochId, reason } = state;
      if ((reason === "legacy") !== (confirmation === "confirm_legacy")) return Promise.resolve();
      return runExclusive(() => performLogout(epochId, reason, confirmation));
    },

    handleSessionExpired(): Promise<void> {
      if (stopped) return Promise.resolve();
      if (activeAuthOperation !== undefined) return activeAuthOperation;
      if (state.kind !== "authenticated") return Promise.resolve();
      return runExclusive(() => performLogout(undefined, "session_expired"));
    },

    registerCheckpointConsumer(consumer): () => void {
      if (stopped) return () => undefined;
      return cleanup.registerCheckpointConsumer(consumer);
    },

    registerMemoryConsumer(consumer): () => void {
      if (stopped) return () => undefined;
      return cleanup.registerMemoryConsumer(consumer);
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      unsubscribeDisconnect?.();
      unsubscribeSessionExpired?.();
      unsubscribeInvalidated?.();
      lifetime.abort(new AuthEpochChangedError("AuthSessionController 已停止"));
      listeners.clear();
    },

    async dispose(): Promise<void> {
      controller.stop();
      await Promise.allSettled([...managedOperations]);
    }
  };

  return controller;
}
