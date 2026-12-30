"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 keyed QueryClient 子树之外持有 Auth controller，并向页面暴露稳定 session actions。
 */

import * as React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { BackupWarning, LeaveContext, LeaveGuard } from "../../ui/leave-guard.tsx";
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
  readonly resumeLogout: (confirmation?: "confirm_legacy") => Promise<void>;
  readonly registerCheckpointConsumer: (consumer: AuthTransitionCheckpointConsumer) => () => void;
  readonly registerMemoryConsumer: (consumer: AuthTransitionMemoryConsumer) => () => void;
}

export type AuthSessionControllerFactory = (
  queryClientOwner: SessionQueryClientOwner
) => AuthSessionController;

interface ControllerRegistrationBinding {
  readonly controller: AuthSessionController;
  readonly unregister: () => void;
}

interface BufferedCheckpointRegistration {
  readonly consumer: AuthTransitionCheckpointConsumer;
  binding: ControllerRegistrationBinding | undefined;
}

interface BufferedMemoryRegistration {
  readonly consumer: AuthTransitionMemoryConsumer;
  binding: ControllerRegistrationBinding | undefined;
}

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
  const [guard] = useState(() => new LeaveGuard());
  const controllerRef = useRef<AuthSessionController | undefined>(undefined);
  const checkpointRegistrationsRef = useRef(new Set<BufferedCheckpointRegistration>());
  const memoryRegistrationsRef = useRef(new Set<BufferedMemoryRegistration>());
  const [state, setState] = useState<AuthSessionState>(INITIAL_AUTH_SESSION_STATE);

  // React mount 时 descendant passive effect 可能先于 Provider effect；台账先接住注册，再绑定当前 controller。
  const registerCheckpointConsumer = useCallback(
    (consumer: AuthTransitionCheckpointConsumer): (() => void) => {
      const registration: BufferedCheckpointRegistration = { consumer, binding: undefined };
      const registrations = checkpointRegistrationsRef.current;
      registrations.add(registration);
      const controller = controllerRef.current;
      try {
        if (controller !== undefined) {
          registration.binding = {
            controller,
            unregister: controller.registerCheckpointConsumer(consumer)
          };
        }
      } catch (error: unknown) {
        registrations.delete(registration);
        throw error;
      }

      return () => {
        if (!registrations.delete(registration)) return;
        const binding = registration.binding;
        registration.binding = undefined;
        binding?.unregister();
      };
    },
    []
  );

  const registerMemoryConsumer = useCallback((consumer: AuthTransitionMemoryConsumer): (() => void) => {
    const registration: BufferedMemoryRegistration = { consumer, binding: undefined };
    const registrations = memoryRegistrationsRef.current;
    registrations.add(registration);
    const controller = controllerRef.current;
    try {
      if (controller !== undefined) {
        registration.binding = {
          controller,
          unregister: controller.registerMemoryConsumer(consumer)
        };
      }
    } catch (error: unknown) {
      registrations.delete(registration);
      throw error;
    }

    return () => {
      if (!registrations.delete(registration)) return;
      const binding = registration.binding;
      registration.binding = undefined;
      binding?.unregister();
    };
  }, []);

  useEffect(() => {
    const controller = controllerFactory(queryClientOwner);
    controllerRef.current = controller;
    for (const registration of checkpointRegistrationsRef.current) {
      if (registration.binding !== undefined) continue;
      registration.binding = {
        controller,
        unregister: controller.registerCheckpointConsumer(registration.consumer)
      };
    }
    for (const registration of memoryRegistrationsRef.current) {
      if (registration.binding !== undefined) continue;
      registration.binding = {
        controller,
        unregister: controller.registerMemoryConsumer(registration.consumer)
      };
    }
    const syncState = (): void => {
      setState(controller.getSnapshot());
    };
    const unsubscribe = controller.subscribe(syncState);
    syncState();
    void controller.start();
    return () => {
      for (const registration of checkpointRegistrationsRef.current) {
        if (registration.binding?.controller !== controller) continue;
        const { unregister } = registration.binding;
        registration.binding = undefined;
        unregister();
      }
      for (const registration of memoryRegistrationsRef.current) {
        if (registration.binding?.controller !== controller) continue;
        const { unregister } = registration.binding;
        registration.binding = undefined;
        unregister();
      }
      unsubscribe();
      controller.stop();
      if (controllerRef.current === controller) controllerRef.current = undefined;
    };
  }, [controllerFactory, queryClientOwner]);

  const login = useCallback((credentials: unknown): Promise<void> => {
    return controllerRef.current?.login(credentials) ?? Promise.resolve();
  }, []);
  const logout = useCallback((): Promise<void> => {
    const controller = controllerRef.current;
    if (!controller) return Promise.resolve();
    if (
      guard.intercept("logout", () => {
        if (controllerRef.current === controller && controller.getSnapshot().kind === "authenticated")
          void controller.logout();
      })
    )
      return Promise.resolve();
    return controller.logout();
  }, [guard]);
  const resumeLogin = useCallback((): Promise<void> => {
    return controllerRef.current?.resumeLogin() ?? Promise.resolve();
  }, []);
  const resumeLogout = useCallback((confirmation?: "confirm_legacy"): Promise<void> => {
    return controllerRef.current?.resumeLogout(confirmation) ?? Promise.resolve();
  }, []);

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

  return (
    <AuthSessionContext.Provider value={value}>
      <LeaveContext.Provider value={guard}>
        <BackupWarning guard={guard} />
        {children}
      </LeaveContext.Provider>
    </AuthSessionContext.Provider>
  );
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
