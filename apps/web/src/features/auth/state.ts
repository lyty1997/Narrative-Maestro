/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Auth feature 的封闭判别联合、合法迁移与畸形状态 fail-closed 边界。
 */

import { AuthMeResponseSchema, type AuthMeResponse, type UUIDv7 } from "@narrative-maestro/shared";
import type { AuthLogoutReason } from "../../api/auth-epoch.ts";

export type AuthAnonymousReason = "initial" | "login_failed" | "logout" | "session_expired";

export interface AuthBootingState {
  readonly kind: "booting";
}

export interface AuthAnonymousState {
  readonly kind: "anonymous";
  readonly reason: AuthAnonymousReason;
  readonly error?: unknown;
}

export interface AuthAuthenticatedState {
  readonly kind: "authenticated";
  readonly session: Readonly<AuthMeResponse>;
}

export interface AuthLoginTransitioningState {
  readonly kind: "login_transitioning";
  readonly epochId: UUIDv7;
}

export interface AuthLoginUnknownState {
  readonly kind: "login_unknown";
  readonly epochId: UUIDv7;
  readonly error: unknown;
}

export interface AuthLogoutTransitioningState {
  readonly kind: "logout_transitioning";
  readonly epochId: UUIDv7;
  readonly reason: AuthLogoutReason;
}

export interface AuthLogoutPendingState {
  readonly kind: "logout_pending";
  readonly epochId: UUIDv7;
  readonly reason: AuthLogoutReason;
  readonly error: unknown;
}

export interface AuthExternalStaleState {
  readonly kind: "external_stale";
  readonly epochId: UUIDv7;
  readonly phase: "settled" | "transitioning";
  readonly transitionKind?: "login" | "logout";
}

export interface AuthFatalState {
  readonly kind: "fatal";
  readonly error: unknown;
}

export type AuthSessionState =
  | AuthBootingState
  | AuthAnonymousState
  | AuthAuthenticatedState
  | AuthLoginTransitioningState
  | AuthLoginUnknownState
  | AuthLogoutTransitioningState
  | AuthLogoutPendingState
  | AuthExternalStaleState
  | AuthFatalState;

export type AuthSessionEvent =
  | Readonly<{ type: "boot_authenticated"; session: unknown }>
  | Readonly<{ type: "boot_anonymous" }>
  | Readonly<{
      type: "resume_pending";
      epochId: UUIDv7;
      transitionKind: "login" | "logout";
      reason: AuthLogoutReason | undefined;
      error: unknown;
    }>
  | Readonly<{ type: "login_validation_failed"; error: unknown }>
  | Readonly<{ type: "begin_login"; epochId: UUIDv7 }>
  | Readonly<{
      type: "begin_logout";
      epochId: UUIDv7;
      reason: AuthLogoutReason;
    }>
  | Readonly<{ type: "login_unknown"; epochId: UUIDv7; error: unknown }>
  | Readonly<{
      type: "logout_pending";
      epochId: UUIDv7;
      reason: AuthLogoutReason;
      error: unknown;
    }>
  | Readonly<{ type: "authenticated"; session: unknown }>
  | Readonly<{ type: "anonymous"; reason: AuthAnonymousReason; error?: unknown }>
  | Readonly<{
      type: "external_stale";
      epochId: UUIDv7;
      phase: "settled" | "transitioning";
      transitionKind?: "login" | "logout";
    }>
  | Readonly<{ type: "fatal"; error: unknown }>;

export class AuthStateContractError extends Error {
  override readonly name = "AuthStateContractError";
}

const AUTH_SESSION_STATES = new WeakSet<object>();

function registerState<T extends AuthSessionState>(state: T): T {
  const snapshot = Object.freeze(state);
  AUTH_SESSION_STATES.add(snapshot);
  return snapshot;
}

function isRegisteredState(state: unknown): state is AuthSessionState {
  return typeof state === "object" && state !== null && AUTH_SESSION_STATES.has(state);
}

function freezeSession(input: unknown): Readonly<AuthMeResponse> {
  const parsed = AuthMeResponseSchema.parse(input);
  return Object.freeze({
    user: Object.freeze(parsed.user),
    tenant: Object.freeze(parsed.tenant),
    features: Object.freeze(parsed.features)
  });
}

function fatalState(error: unknown): AuthFatalState {
  return registerState({ kind: "fatal", error });
}

function invalidTransition(state: AuthSessionState, event: AuthSessionEvent): AuthFatalState {
  return fatalState(new AuthStateContractError(`Auth 状态迁移不合法：${state.kind} -> ${event.type}`));
}

export const INITIAL_AUTH_SESSION_STATE: AuthBootingState = registerState({ kind: "booting" });

export function normalizeAuthSessionState(state: unknown): AuthSessionState {
  return isRegisteredState(state)
    ? state
    : fatalState(new AuthStateContractError("Auth 状态不是 reducer 产生的已验证快照"));
}

/** 所有公开状态都只由此 reducer 产生；闭集外状态或迁移直接变成零业务动作 fatal。 */
export function reduceAuthSessionState(
  currentInput: AuthSessionState,
  event: AuthSessionEvent
): AuthSessionState {
  const current = normalizeAuthSessionState(currentInput);
  if (current.kind === "fatal" && event.type !== "fatal") return current;

  try {
    switch (event.type) {
      case "boot_authenticated":
        return current.kind === "booting"
          ? registerState({ kind: "authenticated", session: freezeSession(event.session) })
          : invalidTransition(current, event);
      case "boot_anonymous":
        return current.kind === "booting"
          ? registerState({ kind: "anonymous", reason: "initial" })
          : invalidTransition(current, event);
      case "resume_pending":
        if (current.kind !== "booting") return invalidTransition(current, event);
        if (event.transitionKind === "login" && !event.reason)
          return registerState({ kind: "login_unknown", epochId: event.epochId, error: event.error });
        if (event.transitionKind !== "logout" || !event.reason) return invalidTransition(current, event);
        return registerState({
          kind: "logout_pending",
          epochId: event.epochId,
          reason: event.reason,
          error: event.error
        });
      case "login_validation_failed":
        return current.kind === "anonymous"
          ? registerState({ kind: "anonymous", reason: "login_failed", error: event.error })
          : invalidTransition(current, event);
      case "begin_login":
        return current.kind === "anonymous" || current.kind === "login_unknown"
          ? registerState({ kind: "login_transitioning", epochId: event.epochId })
          : invalidTransition(current, event);
      case "begin_logout":
        return current.kind === "authenticated" || current.kind === "logout_pending"
          ? registerState({
              kind: "logout_transitioning",
              epochId: event.epochId,
              reason: event.reason
            })
          : invalidTransition(current, event);
      case "login_unknown":
        return current.kind === "login_transitioning"
          ? registerState({ kind: "login_unknown", epochId: event.epochId, error: event.error })
          : invalidTransition(current, event);
      case "logout_pending":
        return current.kind === "logout_transitioning"
          ? registerState({
              kind: "logout_pending",
              epochId: event.epochId,
              reason: event.reason,
              error: event.error
            })
          : invalidTransition(current, event);
      case "authenticated":
        return current.kind === "login_transitioning" || current.kind === "logout_transitioning"
          ? registerState({ kind: "authenticated", session: freezeSession(event.session) })
          : invalidTransition(current, event);
      case "anonymous":
        if (current.kind !== "login_transitioning" && current.kind !== "logout_transitioning") {
          return invalidTransition(current, event);
        }
        return registerState({
          kind: "anonymous",
          reason: event.reason,
          ...(event.error === undefined ? {} : { error: event.error })
        });
      case "external_stale":
        return registerState({
          kind: "external_stale",
          epochId: event.epochId,
          phase: event.phase,
          ...(event.transitionKind === undefined ? {} : { transitionKind: event.transitionKind })
        });
      case "fatal":
        return fatalState(event.error);
      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  } catch (error: unknown) {
    return fatalState(error);
  }
}
