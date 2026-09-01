"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 keyed QueryClient 子树之外持有 Auth controller，并向页面暴露稳定 session actions。
 */

import * as React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import type { SessionQueryClientOwner } from "../../api/session-query-client.ts";
import {
  createAuthTransitionCleanupPipeline,
  type AuthTransitionCheckpointConsumer,
  type AuthTransitionMemoryConsumer
} from "./cleanup.ts";
import { createAuthSessionController, type AuthSessionController } from "./controller.ts";
import { INITIAL_AUTH_SESSION_STATE, type AuthSessionState } from "./state.ts";

export interface AuthSessionContextValue {
  readonly state: AuthSessionState;
  readonly login: (credentials: unknown) => Promise<void>;
  readonly logout: () => Promise<void>;
  readonly resumeLogin: () => Promise<void>;
  readonly resumeLogout: () => Promise<void>;
  readonly registerCheckpointConsumer: (consumer: AuthTransitionCheckpointConsumer) => () => void;
  readonly registerMemoryConsumer: (consumer: AuthTransitionMemoryConsumer) => () => void;
}

export type AuthSessionControllerFactory = (
  queryClientOwner: SessionQueryClientOwner
) => AuthSessionController;

const AuthSessionContext = createContext<AuthSessionContextValue | undefined>(undefined);

function defaultControllerFactory(queryClientOwner: SessionQueryClientOwner): AuthSessionController {
  return createAuthSessionController({
    coordinator: getDefaultAuthEpochCoordinator(),
    queryClientOwner,
    cleanup: createAuthTransitionCleanupPipeline(queryClientOwner),
    reload: () => {
      window.location.reload();
    }
  });
}

export function AuthSessionProvider({
  children,
  queryClientOwner,
  controllerFactory = defaultControllerFactory
}: Readonly<{
  children: React.ReactNode;
  queryClientOwner: SessionQueryClientOwner;
  controllerFactory?: AuthSessionControllerFactory;
}>): React.ReactElement {
  const controllerRef = useRef<AuthSessionController | undefined>(undefined);
  const [state, setState] = useState<AuthSessionState>(INITIAL_AUTH_SESSION_STATE);

  useEffect(() => {
    const controller = controllerFactory(queryClientOwner);
    controllerRef.current = controller;
    const syncState = (): void => {
      setState(controller.getSnapshot());
    };
    const unsubscribe = controller.subscribe(syncState);
    syncState();
    void controller.start();
    return () => {
      unsubscribe();
      controller.stop();
      if (controllerRef.current === controller) controllerRef.current = undefined;
    };
  }, [controllerFactory, queryClientOwner]);

  const login = useCallback((credentials: unknown): Promise<void> => {
    return controllerRef.current?.login(credentials) ?? Promise.resolve();
  }, []);
  const logout = useCallback((): Promise<void> => {
    return controllerRef.current?.logout() ?? Promise.resolve();
  }, []);
  const resumeLogin = useCallback((): Promise<void> => {
    return controllerRef.current?.resumeLogin() ?? Promise.resolve();
  }, []);
  const resumeLogout = useCallback((): Promise<void> => {
    return controllerRef.current?.resumeLogout() ?? Promise.resolve();
  }, []);
  const registerCheckpointConsumer = useCallback(
    (consumer: AuthTransitionCheckpointConsumer): (() => void) =>
      controllerRef.current?.registerCheckpointConsumer(consumer) ?? (() => undefined),
    []
  );
  const registerMemoryConsumer = useCallback(
    (consumer: AuthTransitionMemoryConsumer): (() => void) =>
      controllerRef.current?.registerMemoryConsumer(consumer) ?? (() => undefined),
    []
  );

  const value = useMemo<AuthSessionContextValue>(
    () => ({
      state,
      login,
      logout,
      resumeLogin,
      resumeLogout,
      registerCheckpointConsumer,
      registerMemoryConsumer
    }),
    [state, login, logout, resumeLogin, resumeLogout, registerCheckpointConsumer, registerMemoryConsumer]
  );

  return <AuthSessionContext.Provider value={value}>{children}</AuthSessionContext.Provider>;
}

export function useAuthSession(): AuthSessionContextValue {
  const value = useContext(AuthSessionContext);
  if (value === undefined) throw new Error("useAuthSession 必须在 AuthSessionProvider 内调用");
  return value;
}

export function useAuthTransitionCheckpointConsumer(consumer: AuthTransitionCheckpointConsumer | null): void {
  const { registerCheckpointConsumer } = useAuthSession();
  useEffect(() => {
    if (consumer === null) return undefined;
    return registerCheckpointConsumer(consumer);
  }, [consumer, registerCheckpointConsumer]);
}

export function useAuthTransitionMemoryConsumer(consumer: AuthTransitionMemoryConsumer | null): void {
  const { registerMemoryConsumer } = useAuthSession();
  useEffect(() => {
    if (consumer === null) return undefined;
    return registerMemoryConsumer(consumer);
  }, [consumer, registerMemoryConsumer]);
}
