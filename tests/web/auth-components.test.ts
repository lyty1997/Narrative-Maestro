// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Login/AuthGate/logout-pending 组件的路由、表单与零业务动作遮罩。
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AuthMeResponse } from "@narrative-maestro/shared";

import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { ApiError } from "../../apps/web/src/api/client.ts";
import {
  createSessionQueryClientOwner,
  type SessionQueryClientOwner
} from "../../apps/web/src/api/session-query-client.ts";
import {
  AuthGate,
  AuthStateScreen,
  LoginScreen,
  LogoutButton,
  RootAuthRoute
} from "../../apps/web/src/features/auth/components.tsx";
import type {
  AuthTransitionCheckpointConsumer,
  AuthTransitionMemoryConsumer
} from "../../apps/web/src/features/auth/cleanup.ts";
import type { AuthSessionController } from "../../apps/web/src/features/auth/controller.ts";
import {
  AuthSessionProvider,
  useAuthTransitionCheckpointConsumer,
  useAuthTransitionMemoryConsumer
} from "../../apps/web/src/features/auth/provider.tsx";
import {
  INITIAL_AUTH_SESSION_STATE,
  normalizeAuthSessionState,
  reduceAuthSessionState,
  type AuthSessionState
} from "../../apps/web/src/features/auth/state.ts";

const navigation = vi.hoisted(() => ({
  pathname: "/projects",
  replace: vi.fn<(href: string) => void>()
}));

vi.mock("../../apps/web/src/api/navigation.ts", () => ({
  useAppPathname: () => navigation.pathname,
  useAppRouter: () => ({ replace: navigation.replace })
}));

const EPOCH_ID = "018f0000-0000-7000-8000-000000000232";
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

interface FakeController extends AuthSessionController {
  readonly loginMock: ReturnType<typeof vi.fn<(credentials: unknown) => Promise<void>>>;
  readonly logoutMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly resumeLoginMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly resumeLogoutMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function fakeController(state: AuthSessionState): FakeController {
  const loginMock = vi.fn<(credentials: unknown) => Promise<void>>(() => {
    return Promise.resolve();
  });
  const logoutMock = vi.fn(() => Promise.resolve());
  const resumeLoginMock = vi.fn(() => Promise.resolve());
  const resumeLogoutMock = vi.fn(() => Promise.resolve());
  return {
    loginMock,
    logoutMock,
    resumeLoginMock,
    resumeLogoutMock,
    getSnapshot: () => state,
    subscribe: () => () => undefined,
    start: () => Promise.resolve(),
    login: loginMock,
    logout: logoutMock,
    resumeLogin: resumeLoginMock,
    resumeLogout: resumeLogoutMock,
    handleSessionExpired: () => Promise.resolve(),
    registerCheckpointConsumer: () => () => undefined,
    registerMemoryConsumer: () => () => undefined,
    stop: () => undefined,
    dispose: () => Promise.resolve()
  };
}

const owners = new Set<SessionQueryClientOwner>();

function renderWithAuth(controller: AuthSessionController, child: ReactElement): ReturnType<typeof render> {
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  owners.add(owner);
  return render(
    createElement(AuthSessionProvider, {
      queryClientOwner: owner,
      controllerFactory: () => controller,
      children: child
    })
  );
}

function CleanupConsumerProbe({
  checkpoint,
  memory
}: Readonly<{
  checkpoint: AuthTransitionCheckpointConsumer;
  memory: AuthTransitionMemoryConsumer;
}>): ReactElement | null {
  useAuthTransitionCheckpointConsumer(checkpoint);
  useAuthTransitionMemoryConsumer(memory);
  return null;
}

function anonymousState(): AuthSessionState {
  return reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, { type: "boot_anonymous" });
}

function authenticatedState(): AuthSessionState {
  return reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, {
    type: "boot_authenticated",
    session: SESSION
  });
}

function loginUnknownState(): AuthSessionState {
  const transitioning = reduceAuthSessionState(anonymousState(), {
    type: "begin_login",
    epochId: EPOCH_ID
  });
  return reduceAuthSessionState(transitioning, {
    type: "login_unknown",
    epochId: EPOCH_ID,
    error: new Error("network unknown")
  });
}

function logoutPendingState(): AuthSessionState {
  const transitioning = reduceAuthSessionState(authenticatedState(), {
    type: "begin_logout",
    epochId: EPOCH_ID,
    reason: "logout"
  });
  return reduceAuthSessionState(transitioning, {
    type: "logout_pending",
    epochId: EPOCH_ID,
    reason: "logout",
    error: new Error("network unknown")
  });
}

function loggedOutState(): AuthSessionState {
  const transitioning = reduceAuthSessionState(authenticatedState(), {
    type: "begin_logout",
    epochId: EPOCH_ID,
    reason: "logout"
  });
  return reduceAuthSessionState(transitioning, { type: "anonymous", reason: "logout" });
}

afterEach(() => {
  cleanup();
  for (const owner of owners) owner.getSnapshot().client.clear();
  owners.clear();
  navigation.pathname = "/projects";
  navigation.replace.mockReset();
  window.history.replaceState({}, "", "/");
});

describe("Auth components", () => {
  it("原站切换用途清空密码和短码，只向对应登录入口交付本次输入", async () => {
    const controller = fakeController(anonymousState());
    renderWithAuth(controller, createElement(LoginScreen, { origin: true }));
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const fill = (label: string | RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await screen.findByRole("heading", { name: "登录写作机" });
    click("受邀新建账号");
    fill("邮箱", "author@example.test");
    fill("邀请码", "a".repeat(22));
    fill(/设置原站密码/u, "x".repeat(16));
    click("激活已有账号");
    for (const name of ["原站激活码", /设置原站密码/u])
      expect(screen.getByLabelText(name)).toHaveProperty("value", "");
    fill("原站激活码", "b".repeat(22));
    fill(/设置原站密码/u, "y".repeat(16));
    click("激活已有账号");
    expect(controller.loginMock).toHaveBeenCalledExactlyOnceWith({
      email: "author@example.test",
      origin: "activate",
      password: "y".repeat(16),
      activation_code: "b".repeat(22)
    });
    for (const name of ["原站激活码", /设置原站密码/u])
      expect(screen.getByLabelText(name)).toHaveProperty("value", "");
  });
  it("Provider 建立 controller 前挂载的 descendant cleanup consumer 会被缓冲并绑定", async () => {
    const controller = fakeController(anonymousState());
    const unregisterCheckpoint = vi.fn();
    const unregisterMemory = vi.fn();
    const registerCheckpoint = vi
      .fn<AuthSessionController["registerCheckpointConsumer"]>()
      .mockReturnValue(unregisterCheckpoint);
    const registerMemory = vi
      .fn<AuthSessionController["registerMemoryConsumer"]>()
      .mockReturnValue(unregisterMemory);
    controller.registerCheckpointConsumer = registerCheckpoint;
    controller.registerMemoryConsumer = registerMemory;
    const checkpoint = { checkpointForAuthTransition: vi.fn() };
    const memory = { clearForAuthTransition: vi.fn() };

    const rendered = renderWithAuth(controller, createElement(CleanupConsumerProbe, { checkpoint, memory }));

    await waitFor(() => {
      expect(registerCheckpoint).toHaveBeenCalledExactlyOnceWith(checkpoint);
      expect(registerMemory).toHaveBeenCalledExactlyOnceWith(memory);
    });

    rendered.unmount();
    expect(unregisterCheckpoint).toHaveBeenCalledTimes(1);
    expect(unregisterMemory).toHaveBeenCalledTimes(1);
  });

  it("anonymous /login 只提交 email/password；空字段留在本地且零调用", async () => {
    const controller = fakeController(anonymousState());
    renderWithAuth(controller, createElement(LoginScreen, { nextPath: "/projects/p1?tab=rules" }));

    expect(await screen.findByRole("heading", { name: "登录创作工作台" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请输入邮箱和密码");
    expect(controller.loginMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "author@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "dev-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(controller.loginMock).toHaveBeenCalledWith({
      email: "author@example.test",
      password: "dev-password"
    });
  });

  it("authenticated /login 保留合法 next，恶意 next 只回 /projects 且不闪现表单", async () => {
    const first = renderWithAuth(
      fakeController(authenticatedState()),
      createElement(LoginScreen, { nextPath: "/projects/p1/rules?chapter=3" })
    );
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/projects/p1/rules?chapter=3");
    });
    expect(screen.queryByRole("heading", { name: "登录创作工作台" })).not.toBeInTheDocument();
    first.unmount();
    navigation.replace.mockReset();

    renderWithAuth(
      fakeController(authenticatedState()),
      createElement(LoginScreen, { nextPath: "//evil.example" })
    );
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/projects");
    });
  });

  it("已知登录错误保留表单，显示原因并折叠关联短编号", async () => {
    const anonymous = reduceAuthSessionState(anonymousState(), {
      type: "login_validation_failed",
      error: new ApiError({
        errorCode: "auth.dev_provider_disabled",
        params: {},
        httpStatus: 403,
        requestId: "018f0000-0000-7000-8000-000000000011",
        traceId: "018f0000-0000-7000-8000-000000000012"
      })
    });
    renderWithAuth(fakeController(anonymous), createElement(LoginScreen));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("暂时无法使用试用账号登录");
    expect(alert).not.toHaveTextContent("auth.dev_provider_disabled");
    expect(alert.querySelector("details")).not.toHaveAttribute("open");
    expect(alert.querySelector("summary")).toHaveTextContent("查看问题编号");
    expect(alert).toHaveTextContent("018f0000…0011");
    expect(alert).toHaveTextContent("018f0000…0012");
    expect(screen.getByRole("button", { name: "登录" })).toBeVisible();
  });

  it("AuthGate anonymous 保留当前站内 query；authenticated 才渲染业务子树", async () => {
    navigation.pathname = "/projects/p1/rules";
    window.history.replaceState({}, "", "/projects/p1/rules?chapter=3");
    const first = renderWithAuth(
      fakeController(anonymousState()),
      createElement(AuthGate, { children: createElement("button", {}, "危险写操作") })
    );
    expect(await screen.findByText("需要重新登录")).toBeVisible();
    expect(screen.queryByRole("button", { name: "危险写操作" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/login?next=%2Fprojects%2Fp1%2Frules%3Fchapter%3D3");
    });
    first.unmount();

    renderWithAuth(
      fakeController(authenticatedState()),
      createElement(AuthGate, { children: createElement("button", {}, "安全业务入口") })
    );
    expect(await screen.findByRole("button", { name: "安全业务入口" })).toBeVisible();
  });

  it.each([
    ["session_expired", "重新核对登录"],
    ["legacy", "确认退出并收回授权"]
  ] as const)("换页恢复 %s 只显示对应的确认动作", async (reason, label) => {
    const state = reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, {
      type: "resume_pending",
      transitionKind: "logout",
      epochId: EPOCH_ID,
      reason,
      error: new Error("offline")
    });
    const controller = fakeController(state);
    renderWithAuth(controller, createElement(AuthStateScreen, { state }));
    expect(screen.queryByRole("button", { name: "继续退出" })).toBeNull();
    expect(controller.resumeLogoutMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: label }));
    expect(controller.resumeLogoutMock).toHaveBeenCalledWith(
      reason === "legacy" ? "confirm_legacy" : undefined
    );
  });

  it("失联页提示未确认的保存并引导从托盘重开，不显示重试", async () => {
    const { WorkbenchDisconnectedError } = await import("../../apps/web/src/api/workbench.ts");
    const state = reduceAuthSessionState(authenticatedState(), {
      type: "fatal",
      error: new WorkbenchDisconnectedError()
    });
    renderWithAuth(fakeController(state), createElement(AuthStateScreen, { state }));
    expect(screen.getByRole("alert").textContent).toMatch(/无法确认.*保存.*从托盘/u);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("login_unknown/logout_pending 只暴露对应恢复动作", async () => {
    const loginController = fakeController(loginUnknownState());
    const first = renderWithAuth(
      loginController,
      createElement(AuthStateScreen, { state: loginUnknownState() })
    );
    fireEvent.click(await screen.findByRole("button", { name: "检查登录状态" }));
    expect(loginController.resumeLoginMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "登录" })).not.toBeInTheDocument();
    first.unmount();

    const logoutController = fakeController(logoutPendingState());
    renderWithAuth(logoutController, createElement(AuthStateScreen, { state: logoutPendingState() }));
    fireEvent.click(await screen.findByRole("button", { name: "继续退出" }));
    expect(logoutController.resumeLogoutMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "检查登录状态" })).not.toBeInTheDocument();
  });

  it("logout button 只在 authenticated 可用，settled logout 的 AuthGate 不保留旧路径", async () => {
    const controller = fakeController(authenticatedState());
    const first = renderWithAuth(controller, createElement(LogoutButton));
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(controller.logoutMock).toHaveBeenCalledTimes(1);
    first.unmount();

    navigation.pathname = "/projects/p1";
    window.history.replaceState({}, "", "/projects/p1?tab=rules");
    renderWithAuth(
      fakeController(loggedOutState()),
      createElement(AuthGate, { children: createElement("button", {}, "不得出现") })
    );
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/login");
    });
    expect(screen.queryByRole("button", { name: "不得出现" })).not.toBeInTheDocument();
  });

  it("畸形 Auth state 只显示 fatal reload，不交付业务子树", async () => {
    const fatal = normalizeAuthSessionState({ kind: "authenticated", session: SESSION });
    const controller = fakeController(fatal);
    renderWithAuth(
      controller,
      createElement(AuthGate, { children: createElement("button", {}, "不得出现") })
    );

    expect(await screen.findByText("暂时无法确认登录状态")).toBeVisible();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "重新加载" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "不得出现" })).not.toBeInTheDocument();
  });

  it("根路由只按 auth/me state 导向 login/projects", async () => {
    const first = renderWithAuth(fakeController(anonymousState()), createElement(RootAuthRoute));
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/login");
    });
    first.unmount();
    navigation.replace.mockReset();

    renderWithAuth(fakeController(authenticatedState()), createElement(RootAuthRoute));
    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledWith("/projects");
    });
  });
});
