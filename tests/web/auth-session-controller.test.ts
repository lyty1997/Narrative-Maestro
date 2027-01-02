/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 Auth coordinator 验证登录/退出对账、cache/L1 隔离与双 realm 单 owner。
 */

import { MutationObserver } from "@tanstack/query-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AuthMeResponse, UUIDv7 } from "@narrative-maestro/shared";

import {
  AuthEpochUnavailableError,
  createAuthEpochCoordinator,
  type AuthEpochCoordinator,
  type AuthEpochPlatform,
  type AuthTransitionCapability
} from "../../apps/web/src/api/auth-epoch.ts";
import { publishAuthSessionExpired } from "../../apps/web/src/api/auth-session-events.ts";
import { ApiError, type RequestContext } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { workbenchFetch, WorkbenchDisconnectedError } from "../../apps/web/src/api/workbench.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createSessionQueryClientOwner,
  type SessionQueryClientOwner
} from "../../apps/web/src/api/session-query-client.ts";
import { createAuthTransitionCleanupPipeline } from "../../apps/web/src/features/auth/cleanup.ts";
import {
  createAuthSessionController,
  type AuthFeatureGateway,
  type AuthSessionController
} from "../../apps/web/src/features/auth/controller.ts";
import { resetWorkspaceUiStore, useWorkspaceUiStore } from "../../apps/web/src/stores/workspace-ui-store.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000011";
const TRACE_ID = "018f0000-0000-7000-8000-000000000012";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000021";
const CREDENTIALS = { email: "author@example.test", password: "dev-password" } as const;

const SESSION: AuthMeResponse = {
  user: {
    id: "018f0000-0000-7000-8000-000000000001",
    name: "作者 A",
    email: "author@example.test",
    image: null,
    timezone: "Asia/Shanghai"
  },
  tenant: {
    id: "018f0000-0000-7000-8000-000000000002",
    name: "作者 A 的工作区",
    role: "owner",
    plan: "free"
  },
  features: { graph_builder: false, stylist: false, import_analysis: false }
};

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

function apiError(errorCode: "auth.session_expired" | "auth.session_already_active"): ApiError {
  return new ApiError({
    errorCode,
    params: {},
    httpStatus: errorCode === "auth.session_expired" ? 401 : 409,
    requestId: REQUEST_ID,
    traceId: TRACE_ID
  });
}

interface FakeTab {
  readonly platform: AuthEpochPlatform;
  dropExternalEvents(drop: boolean): void;
  emitResume(): void;
  listenerCount(): number;
}

class FakeOrigin {
  #rawMarker: string | null = null;
  #sequence = 100;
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

  nextId(): UUIDv7 {
    this.#sequence += 1;
    return `00000000-0000-7000-8000-${String(this.#sequence).padStart(12, "0")}`;
  }

  openTab(name: string): FakeTab {
    const state = {
      external: new Set<() => void>(),
      resume: new Set<() => void>(),
      dropExternal: false,
      disposed: false
    };
    this.#tabs.set(name, state);
    const assertOpen = (): void => {
      if (state.disposed) throw new AuthEpochUnavailableError(`tab ${name} 已 dispose`);
    };
    return {
      platform: {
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
                : new DOMException("aborted", "AbortError");
            }
            return operation();
          });
          this.#lockTails[resource] = result.then(
            () => undefined,
            () => undefined
          );
          return result;
        },
        createEpochId: () => this.nextId(),
        dispose: () => {
          state.disposed = true;
          state.external.clear();
          state.resume.clear();
        }
      },
      dropExternalEvents(drop) {
        state.dropExternal = drop;
      },
      emitResume() {
        for (const listener of state.resume) listener();
      },
      listenerCount() {
        return state.external.size + state.resume.size;
      }
    };
  }
}

interface FakeGateway extends AuthFeatureGateway {
  readonly readCurrent: ReturnType<typeof vi.fn<AuthFeatureGateway["readCurrent"]>>;
  readonly login: ReturnType<typeof vi.fn<AuthFeatureGateway["login"]>>;
  readonly logout: ReturnType<typeof vi.fn<AuthFeatureGateway["logout"]>>;
  readonly reconcile: ReturnType<typeof vi.fn<AuthFeatureGateway["reconcile"]>>;
}

function createGateway(authenticated: boolean): FakeGateway {
  return {
    readCurrent: vi.fn<(context: RequestContext) => Promise<AuthMeResponse>>(() => {
      return authenticated ? Promise.resolve(SESSION) : Promise.reject(apiError("auth.session_expired"));
    }),
    login: vi.fn(
      (_credentials, _context: RequestContext, capability: AuthTransitionCapability): Promise<void> => {
        capability.assertOwned();
        return Promise.resolve();
      }
    ),
    logout: vi.fn((_context: RequestContext, capability: AuthTransitionCapability): Promise<void> => {
      capability.assertOwned();
      return Promise.resolve();
    }),
    reconcile: vi.fn(
      (_context: RequestContext, capability: AuthTransitionCapability): Promise<AuthMeResponse> => {
        capability.assertOwned();
        return Promise.resolve(SESSION);
      }
    )
  };
}

interface Harness {
  readonly controller: AuthSessionController;
  readonly coordinator: AuthEpochCoordinator;
  readonly owner: SessionQueryClientOwner;
  readonly gateway: FakeGateway;
  readonly reload: ReturnType<typeof vi.fn<() => void>>;
  readonly tab: FakeTab;
}

const harnesses: Harness[] = [];

async function createHarness(
  origin: FakeOrigin,
  name: string,
  authenticated: boolean,
  options: Readonly<{ useGlobalSessionEvent?: boolean }> = {}
): Promise<Harness> {
  const tab = origin.openTab(name);
  const coordinator = createAuthEpochCoordinator(tab.platform);
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const gateway = createGateway(authenticated);
  const reload = vi.fn<() => void>();
  const controller = createAuthSessionController({
    coordinator,
    queryClientOwner: owner,
    cleanup: createAuthTransitionCleanupPipeline(owner),
    gateway,
    createTraceId: () => origin.nextId(),
    ...(options.useGlobalSessionEvent === true ? {} : { subscribeSessionExpired: () => () => undefined }),
    reload
  });
  const harness = { controller, coordinator, owner, gateway, reload, tab };
  harnesses.push(harness);
  await controller.start();
  return harness;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const harness of harnesses.splice(0)) {
    await harness.controller.dispose();
    harness.owner.getSnapshot().client.clear();
    await harness.coordinator.dispose();
  }
  resetWorkspaceUiStore();
});

describe("Auth session controller", () => {
  it("login 按 checkpoint → memory/Zustand/Query rotate → POST → auth/me → settled 收敛", async () => {
    const origin = new FakeOrigin();
    const harness = await createHarness(origin, "login", false);
    const retiredClient = harness.owner.getSnapshot().client;
    retiredClient.setQueryData(qk.projects(), [{ title: "旧 session 项目" }]);
    useWorkspaceUiStore.getState().selectChapter(PROJECT_ID);
    const order: string[] = [];
    harness.controller.registerCheckpointConsumer({
      checkpointForAuthTransition: () => {
        order.push("checkpoint");
      }
    });
    harness.controller.registerMemoryConsumer({
      clearForAuthTransition: () => {
        order.push("memory");
      }
    });
    harness.gateway.login.mockImplementationOnce(() => {
      order.push("login");
      return Promise.resolve();
    });
    harness.gateway.reconcile.mockImplementationOnce(() => {
      order.push("auth/me");
      return Promise.resolve(SESSION);
    });

    await harness.controller.login(CREDENTIALS);

    expect(order).toEqual(["checkpoint", "memory", "login", "auth/me"]);
    expect(harness.controller.getSnapshot()).toMatchObject({ kind: "authenticated", session: SESSION });
    expect(harness.owner.getSnapshot().generation).toBe(1);
    expect(harness.owner.getSnapshot().client).not.toBe(retiredClient);
    expect(harness.owner.getSnapshot().client.getQueryData(qk.projects())).toBeUndefined();
    expect(harness.owner.getSnapshot().client.getQueryData(qk.authMe)).toEqual(SESSION);
    expect(useWorkspaceUiStore.getState().selectedChapterId).toBeNull();
    expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.currentMarker()).toMatchObject({ phase: "settled" });
  });

  it("有效 session 的 login 409 只做一次 auth/me，不重复 credentials POST", async () => {
    const harness = await createHarness(new FakeOrigin(), "login-409", false);
    harness.gateway.login.mockRejectedValueOnce(apiError("auth.session_already_active"));
    harness.gateway.reconcile.mockResolvedValueOnce(SESSION);

    await harness.controller.login(CREDENTIALS);

    expect(harness.controller.getSnapshot().kind).toBe("authenticated");
    expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(1);
  });

  it("明确凭证失败仍只对账一次 auth/me，401 后 settled 回 anonymous", async () => {
    const harness = await createHarness(new FakeOrigin(), "login-known-failure", false);
    harness.gateway.login.mockRejectedValueOnce(apiError("auth.session_expired"));
    harness.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await harness.controller.login(CREDENTIALS);

    expect(harness.controller.getSnapshot()).toMatchObject({
      kind: "anonymous",
      reason: "login_failed",
      error: { errorCode: "auth.session_expired" }
    });
    expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.currentMarker()).toMatchObject({ phase: "settled" });
  });

  it("auth/me 畸形响应 fatal，不能 settled 或开放业务", async () => {
    const harness = await createHarness(new FakeOrigin(), "malformed-auth-me", false);
    harness.gateway.reconcile.mockResolvedValueOnce({ user: null } as unknown as AuthMeResponse);

    await harness.controller.login(CREDENTIALS);

    expect(harness.controller.getSnapshot().kind).toBe("fatal");
    expect(harness.coordinator.currentMarker()).toMatchObject({
      phase: "transitioning",
      kind: "login"
    });
    expect(harness.owner.getSnapshot().client.getQueryData(qk.authMe)).toBeUndefined();
  });

  it("login unknown 保留同 epoch；显式恢复只重读 auth/me", async () => {
    const harness = await createHarness(new FakeOrigin(), "login-unknown", false);
    harness.gateway.login.mockRejectedValueOnce(new Error("response unknown"));
    harness.gateway.reconcile
      .mockRejectedValueOnce(new Error("auth/me offline"))
      .mockResolvedValueOnce(SESSION);

    await harness.controller.login(CREDENTIALS);
    const pending = harness.controller.getSnapshot();
    expect(pending.kind).toBe("login_unknown");
    if (pending.kind !== "login_unknown") throw new Error("测试必须处于 login_unknown");
    expect(harness.coordinator.currentMarker()).toMatchObject({
      phase: "transitioning",
      epoch_id: pending.epochId,
      kind: "login"
    });

    await harness.controller.resumeLogin();
    expect(harness.controller.getSnapshot().kind).toBe("authenticated");
    expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(2);
    expect(harness.owner.getSnapshot().generation).toBe(1);
  });

  it("logout unknown 始终保持阻塞；继续退出复用 epoch 并重放无 body logout", async () => {
    const harness = await createHarness(new FakeOrigin(), "logout-unknown", true);
    harness.gateway.logout.mockRejectedValueOnce(new Error("response unknown")).mockResolvedValueOnce();
    harness.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await harness.controller.logout();
    const pending = harness.controller.getSnapshot();
    expect(pending.kind).toBe("logout_pending");
    if (pending.kind !== "logout_pending") throw new Error("测试必须处于 logout_pending");
    const pendingEpoch = pending.epochId;
    expect(harness.gateway.reconcile).not.toHaveBeenCalled();

    await harness.controller.resumeLogout();
    expect(harness.controller.getSnapshot()).toMatchObject({ kind: "anonymous", reason: "logout" });
    expect(harness.gateway.logout).toHaveBeenCalledTimes(2);
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.currentMarker()).toMatchObject({
      phase: "settled",
      epoch_id: pendingEpoch
    });
    expect(harness.owner.getSnapshot().generation).toBe(1);
  });

  it("工作台失去原登录引用时，匿名 401 不能证明主动退出成功", async () => {
    const harness = await createHarness(new FakeOrigin(), "lost-reference", true);
    vi.stubGlobal("window", { location: { origin: "http://nm-" + "a".repeat(32) + ".localhost:12345" } });
    harness.gateway.logout.mockRejectedValue(apiError("auth.session_expired"));
    harness.gateway.reconcile.mockRejectedValue(apiError("auth.session_expired"));
    await harness.controller.logout();
    const epoch = harness.coordinator.currentMarker().epoch_id;
    await harness.controller.resumeLogout();
    expect(harness.controller.getSnapshot()).toMatchObject({
      kind: "logout_pending",
      reason: "logout",
      epochId: epoch
    });
    expect(harness.coordinator.currentMarker()).toMatchObject({ phase: "transitioning", epoch_id: epoch });
    expect(harness.gateway.logout).toHaveBeenCalledTimes(2);
    expect(harness.gateway.reconcile).not.toHaveBeenCalled();
  });

  it("被动过期的对账断线后只复核登录，不主动注销原委托", async () => {
    const harness = await createHarness(new FakeOrigin(), "expired-retry", true);
    harness.gateway.reconcile
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(apiError("auth.session_expired"));
    await harness.controller.handleSessionExpired(apiError("auth.session_expired"));
    expect(harness.controller.getSnapshot()).toMatchObject({
      kind: "logout_pending",
      reason: "session_expired"
    });
    await harness.controller.resumeLogout();
    expect(harness.controller.getSnapshot()).toMatchObject({ kind: "anonymous", reason: "session_expired" });
    expect(harness.gateway.logout).not.toHaveBeenCalled();
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(2);
  });

  it.each(["有效", "失效"] as const)("被动过期首次核验断线，换页后只核对登录 %s", async (mode) => {
    const origin = new FakeOrigin();
    const original = await createHarness(origin, "before", true);
    original.gateway.reconcile.mockRejectedValueOnce(new Error("offline"));
    await original.controller.handleSessionExpired(apiError("auth.session_expired"));
    const refreshed = await createHarness(origin, "after", false);
    expect(refreshed.gateway.readCurrent).not.toHaveBeenCalled();
    if (mode === "有效") refreshed.gateway.reconcile.mockResolvedValueOnce(SESSION);
    else refreshed.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));
    await refreshed.controller.resumeLogout();
    expect(refreshed.gateway.logout).not.toHaveBeenCalled();
    expect(refreshed.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(refreshed.controller.getSnapshot().kind).toBe(mode === "有效" ? "authenticated" : "anonymous");
  });

  it("主动退出换页只续办原轮次", async () => {
    const origin = new FakeOrigin();
    const before = await createHarness(origin, "first", true);
    before.gateway.logout.mockRejectedValueOnce(new Error("offline"));
    await before.controller.logout();
    const after = await createHarness(origin, "next", false);
    expect(after.controller.getSnapshot()).toMatchObject({ kind: "logout_pending", reason: "logout" });
    after.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));
    await after.controller.resumeLogout();
    expect(after.gateway.logout).toHaveBeenCalledTimes(1);
    expect(after.gateway.logout.mock.calls[0]?.[1].epochId).toBe(
      before.gateway.logout.mock.calls[0]?.[1].epochId
    );
    expect(after.controller.getSnapshot()).toMatchObject({ kind: "anonymous", reason: "logout" });
  });

  it("旧版退出中必须本人明确选择收回授权", async () => {
    const origin = new FakeOrigin();
    const epoch_id = origin.nextId();
    origin
      .openTab("old")
      .platform.writeMarker(JSON.stringify({ version: 1, phase: "transitioning", kind: "logout", epoch_id }));
    const page = await createHarness(origin, "new", false);
    expect(page.controller.getSnapshot()).toMatchObject({ kind: "logout_pending", reason: "legacy" });
    await page.controller.resumeLogout();
    expect(page.gateway.logout).not.toHaveBeenCalled();
    expect(page.gateway.reconcile).not.toHaveBeenCalled();
    page.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));
    await page.controller.resumeLogout("confirm_legacy");
    expect(page.gateway.logout).toHaveBeenCalledTimes(1);
    expect(page.gateway.logout.mock.calls[0]?.[1].epochId).toBe(epoch_id);
    expect(page.controller.getSnapshot()).toMatchObject({ kind: "anonymous", reason: "logout" });
  });

  it("同轮过期原因被替换时不能提交稳定态或注销", async () => {
    const origin = new FakeOrigin();
    const writer = origin.openTab("other").platform;
    const original = {
      version: 2,
      phase: "transitioning",
      kind: "logout",
      epoch_id: origin.nextId(),
      reason: "session_expired"
    };
    writer.writeMarker(JSON.stringify(original));
    const page = await createHarness(origin, "reader", false);
    const changed = JSON.stringify({ ...original, reason: "logout" });
    page.gateway.reconcile.mockImplementationOnce(() => {
      writer.writeMarker(changed);
      return Promise.resolve(SESSION);
    });
    await page.controller.resumeLogout();
    expect(page.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(page.gateway.logout).not.toHaveBeenCalled();
    expect(writer.readMarker()).toEqual(changed);
    expect(page.controller.getSnapshot().kind).not.toBe("authenticated");
  });

  it("工作台失联先保全草稿再清空内存，禁止登录与注销", async () => {
    const channel = new MessageChannel();
    vi.stubGlobal("window", {
      location: { origin: "http://nm-" + "b".repeat(32) + ".localhost:12345" },
      isSecureContext: true
    });
    vi.stubGlobal(
      "SharedWorker",
      class extends EventTarget {
        readonly port = channel.port1;
      }
    );
    const h = await createHarness(new FakeOrigin(), "lost", true);
    const events: string[] = [];
    h.controller.registerCheckpointConsumer({
      checkpointForAuthTransition() {
        events.push("snapshot");
        throw Error("quota");
      }
    });
    h.controller.registerMemoryConsumer({
      clearForAuthTransition() {
        events.push("clear");
      }
    });
    channel.port2.onmessage = (e) => {
      e.ports[0]?.postMessage(null);
      channel.port2.postMessage("disconnected");
    };
    try {
      await expect(workbenchFetch("/api/v1/auth/me", {})).rejects.toThrow();
      await vi.waitFor(() => {
        expect(h.owner.getSnapshot().generation).toBe(1);
      });
      expect(events).toEqual(["snapshot", "clear"]);
      const lost = h.controller.getSnapshot();
      expect(lost.kind).toBe("fatal");
      expect(lost.kind === "fatal" && lost.error).toBeInstanceOf(WorkbenchDisconnectedError);
      await h.controller.handleSessionExpired(apiError("auth.session_expired"));
      await h.controller.login(CREDENTIALS);
      await h.controller.logout();
      await expect(workbenchFetch("/api/auth/login", { method: "POST" })).rejects.toThrow(
        WorkbenchDisconnectedError
      );
      expect(h.gateway.logout).not.toHaveBeenCalled();
      expect(h.gateway.login).not.toHaveBeenCalled();
      expect(h.reload).not.toHaveBeenCalled();
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });

  it("业务 session_expired 进入 logout 类隔离，只以 auth/me 401 证明 anonymous", async () => {
    const harness = await createHarness(new FakeOrigin(), "expired", true, {
      useGlobalSessionEvent: true
    });
    harness.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await publishAuthSessionExpired(apiError("auth.session_expired"));

    expect(harness.controller.getSnapshot()).toMatchObject({
      kind: "anonymous",
      reason: "session_expired"
    });
    expect(harness.gateway.logout).not.toHaveBeenCalled();
    expect(harness.gateway.reconcile).toHaveBeenCalledTimes(1);
    expect(harness.owner.getSnapshot().generation).toBe(1);
  });

  it("L1 checkpoint 失败仍清内存/轮换 client，但在任何 login HTTP 前 fatal", async () => {
    const harness = await createHarness(new FakeOrigin(), "checkpoint-failure", false);
    const retiredClient = harness.owner.getSnapshot().client;
    retiredClient.setQueryData(qk.projects(), [{ title: "不得重新开放" }]);
    harness.controller.registerCheckpointConsumer({
      checkpointForAuthTransition: () => {
        throw new DOMException("quota", "QuotaExceededError");
      }
    });

    await harness.controller.login(CREDENTIALS);

    expect(harness.controller.getSnapshot().kind).toBe("fatal");
    expect(harness.gateway.login).not.toHaveBeenCalled();
    expect(harness.owner.getSnapshot().generation).toBe(1);
    expect(harness.owner.getSnapshot().client.getQueryData(qk.projects())).toBeUndefined();
  });

  it("同 realm 双击只产生一个 credentials POST", async () => {
    const harness = await createHarness(new FakeOrigin(), "double-click", false);
    const loginGate = deferred<undefined>();
    harness.gateway.login.mockImplementationOnce(() => loginGate.promise);

    const first = harness.controller.login(CREDENTIALS);
    const second = harness.controller.login(CREDENTIALS);
    await vi.waitFor(() => {
      expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    });
    loginGate.resolve(undefined);
    await Promise.all([first, second]);

    expect(harness.gateway.login).toHaveBeenCalledTimes(1);
    expect(harness.controller.getSnapshot().kind).toBe("authenticated");
  });

  it("迟到 mutation callback 只能写退休 client，不能回填新 session", async () => {
    const harness = await createHarness(new FakeOrigin(), "late-mutation", true);
    const retiredClient = harness.owner.getSnapshot().client;
    const result = deferred<string>();
    const observer = new MutationObserver(retiredClient, {
      mutationFn: () => result.promise,
      onSuccess: (title) => {
        retiredClient.setQueryData(qk.project(PROJECT_ID), { title });
      }
    });
    const mutation = observer.mutate(undefined);
    harness.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await harness.controller.logout();
    const currentClient = harness.owner.getSnapshot().client;
    result.resolve("迟到旧账号项目");
    await mutation;

    expect(retiredClient.getQueryData(qk.project(PROJECT_ID))).toEqual({ title: "迟到旧账号项目" });
    expect(currentClient.getQueryData(qk.project(PROJECT_ID))).toBeUndefined();
  });
});

describe("Auth controller cross-realm isolation", () => {
  it("外部 transitioning 立即 checkpoint/rotate 且零 auth HTTP；settled 后只 reload", async () => {
    const origin = new FakeOrigin();
    const a = await createHarness(origin, "a", true);
    const b = await createHarness(origin, "b", true);
    const checkpointGate = deferred<undefined>();
    const checkpoint = vi.fn(() => checkpointGate.promise);
    const clearMemory = vi.fn();
    b.controller.registerCheckpointConsumer({ checkpointForAuthTransition: checkpoint });
    b.controller.registerMemoryConsumer({ clearForAuthTransition: clearMemory });
    const retiredB = b.owner.getSnapshot().client;
    retiredB.setQueryData(qk.projects(), [{ title: "B 旧页面" }]);
    a.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await a.controller.logout();
    expect(b.controller.getSnapshot()).toMatchObject({ kind: "external_stale", phase: "settled" });
    expect(b.reload).not.toHaveBeenCalled();
    checkpointGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(b.reload).toHaveBeenCalledTimes(1);
    });

    expect(b.controller.getSnapshot()).toMatchObject({ kind: "external_stale", phase: "settled" });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(clearMemory).toHaveBeenCalledTimes(1);
    expect(b.owner.getSnapshot().generation).toBe(1);
    expect(b.owner.getSnapshot().client.getQueryData(qk.projects())).toBeUndefined();
    expect(b.gateway.login).not.toHaveBeenCalled();
    expect(b.gateway.logout).not.toHaveBeenCalled();
    expect(b.gateway.reconcile).not.toHaveBeenCalled();
  });

  it("错过 storage/broadcast 后由 resume 回读最终 settled marker 并清理 reload", async () => {
    const origin = new FakeOrigin();
    const a = await createHarness(origin, "resume-a", true);
    const b = await createHarness(origin, "resume-b", true);
    b.tab.dropExternalEvents(true);
    a.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await a.controller.logout();
    expect(b.controller.getSnapshot().kind).toBe("authenticated");
    expect(b.reload).not.toHaveBeenCalled();

    b.tab.dropExternalEvents(false);
    b.tab.emitResume();
    await vi.waitFor(() => {
      expect(b.reload).toHaveBeenCalledTimes(1);
    });
    expect(b.controller.getSnapshot()).toMatchObject({ kind: "external_stale", phase: "settled" });
    expect(b.owner.getSnapshot().generation).toBe(1);
  });

  it("连续外部 epoch 共用一条隔离队列，后续 settled 不得越过较早 L1 checkpoint reload", async () => {
    const origin = new FakeOrigin();
    const a = await createHarness(origin, "serial-a", true);
    const b = await createHarness(origin, "serial-b", true);
    const firstCheckpointGate = deferred<undefined>();
    let activeCheckpoints = 0;
    let maximumActiveCheckpoints = 0;
    const checkpoint = vi.fn(() => {
      activeCheckpoints += 1;
      maximumActiveCheckpoints = Math.max(maximumActiveCheckpoints, activeCheckpoints);
      const currentCall = checkpoint.mock.calls.length;
      const completion = currentCall === 1 ? firstCheckpointGate.promise : Promise.resolve();
      return completion.finally(() => {
        activeCheckpoints -= 1;
      });
    });
    b.controller.registerCheckpointConsumer({ checkpointForAuthTransition: checkpoint });
    a.gateway.reconcile.mockRejectedValueOnce(apiError("auth.session_expired"));

    await a.controller.logout();
    await a.controller.login(CREDENTIALS);

    const checkpointCountBeforeFirstSettled = checkpoint.mock.calls.length;
    const reloadCountBeforeFirstSettled = b.reload.mock.calls.length;
    const maximumActiveBeforeFirstSettled = maximumActiveCheckpoints;

    firstCheckpointGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(checkpoint).toHaveBeenCalledTimes(2);
      expect(b.reload).toHaveBeenCalledTimes(1);
    });
    expect(checkpointCountBeforeFirstSettled).toBe(1);
    expect(reloadCountBeforeFirstSettled).toBe(0);
    expect(maximumActiveBeforeFirstSettled).toBe(1);
    expect(maximumActiveCheckpoints).toBe(1);
    expect(b.owner.getSnapshot().generation).toBe(2);
  });

  it("双 realm 并发 login 只有 transition owner 能在任何 auth HTTP 前通过", async () => {
    const origin = new FakeOrigin();
    const a = await createHarness(origin, "login-a", false);
    const b = await createHarness(origin, "login-b", false);
    const loginGate = deferred<undefined>();
    a.gateway.login.mockImplementation(() => loginGate.promise);
    b.gateway.login.mockImplementation(() => loginGate.promise);

    const first = a.controller.login(CREDENTIALS);
    const second = b.controller.login(CREDENTIALS);
    await vi.waitFor(() => {
      expect(a.gateway.login.mock.calls.length + b.gateway.login.mock.calls.length).toBe(1);
    });
    loginGate.resolve(undefined);
    await Promise.all([first, second]);

    expect(a.gateway.login.mock.calls.length + b.gateway.login.mock.calls.length).toBe(1);
    expect([a.controller.getSnapshot().kind, b.controller.getSnapshot().kind]).toContain("authenticated");
    expect([a.controller.getSnapshot().kind, b.controller.getSnapshot().kind]).toContain("external_stale");
  });

  it("刷新落在既有 transitioning marker 时不调 auth/me，只提供同 epoch 恢复", async () => {
    const origin = new FakeOrigin();
    const a = await createHarness(origin, "pending-owner", false);
    a.gateway.login.mockRejectedValueOnce(new Error("login response unknown"));
    a.gateway.reconcile.mockRejectedValueOnce(new Error("auth/me unavailable"));
    await a.controller.login(CREDENTIALS);
    expect(a.controller.getSnapshot().kind).toBe("login_unknown");

    const b = await createHarness(origin, "pending-refresh", false);
    expect(b.controller.getSnapshot().kind).toBe("login_unknown");
    expect(b.gateway.readCurrent).not.toHaveBeenCalled();
    b.gateway.reconcile.mockResolvedValueOnce(SESSION);

    await b.controller.resumeLogin();

    expect(b.controller.getSnapshot().kind).toBe("authenticated");
    expect(b.gateway.login).not.toHaveBeenCalled();
    expect(b.gateway.reconcile).toHaveBeenCalledTimes(1);
  });

  it("锁不可用时 fatal，且零 auth/me 与 lifecycle HTTP", async () => {
    const origin = new FakeOrigin();
    const tab = origin.openTab("no-locks");
    const unavailablePlatform: AuthEpochPlatform = {
      ...tab.platform,
      withLock: <T>(): Promise<T> => Promise.reject(new AuthEpochUnavailableError("locks unavailable"))
    };
    const coordinator = createAuthEpochCoordinator(unavailablePlatform);
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const gateway = createGateway(true);
    const controller = createAuthSessionController({
      coordinator,
      queryClientOwner: owner,
      cleanup: createAuthTransitionCleanupPipeline(owner),
      gateway,
      subscribeSessionExpired: () => () => undefined,
      createTraceId: () => origin.nextId(),
      reload: vi.fn()
    });
    const harness = { controller, coordinator, owner, gateway, reload: vi.fn(), tab };
    harnesses.push(harness);

    await controller.start();

    expect(controller.getSnapshot().kind).toBe("fatal");
    expect(gateway.readCurrent).not.toHaveBeenCalled();
    expect(gateway.login).not.toHaveBeenCalled();
    expect(gateway.logout).not.toHaveBeenCalled();
  });

  it("controller + coordinator dispose 后不残留 storage/resume listener", async () => {
    const harness = await createHarness(new FakeOrigin(), "dispose", true);
    expect(harness.tab.listenerCount()).toBe(2);

    await harness.controller.dispose();
    await harness.coordinator.dispose();

    expect(harness.tab.listenerCount()).toBe(0);
  });
});
