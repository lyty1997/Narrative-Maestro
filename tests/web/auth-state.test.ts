/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Auth 判别联合的合法迁移、反例 fail-closed 与 next 站内白名单。
 */

import { describe, expect, it } from "vitest";

import type { AuthMeResponse } from "@narrative-maestro/shared";

import { resolveAuthNextPath, createLoginRedirect } from "../../apps/web/src/features/auth/redirect.ts";
import {
  INITIAL_AUTH_SESSION_STATE,
  normalizeAuthSessionState,
  reduceAuthSessionState,
  type AuthSessionState
} from "../../apps/web/src/features/auth/state.ts";

const EPOCH_LOGIN = "018f0000-0000-7000-8000-000000000232";
const EPOCH_LOGOUT = "018f0000-0000-7000-8000-000000000233";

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

function anonymousState(): AuthSessionState {
  return reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, { type: "boot_anonymous" });
}

function authenticatedState(): AuthSessionState {
  return reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, {
    type: "boot_authenticated",
    session: SESSION
  });
}

describe("Auth session reducer", () => {
  it("login normal/unknown/resume 只经 auth/me 结果进入 authenticated", () => {
    const anonymous = anonymousState();
    const transitioning = reduceAuthSessionState(anonymous, {
      type: "begin_login",
      epochId: EPOCH_LOGIN
    });
    const unknown = reduceAuthSessionState(transitioning, {
      type: "login_unknown",
      epochId: EPOCH_LOGIN,
      error: new Error("network unknown")
    });
    const resumed = reduceAuthSessionState(unknown, {
      type: "begin_login",
      epochId: EPOCH_LOGIN
    });
    const authenticated = reduceAuthSessionState(resumed, {
      type: "authenticated",
      session: SESSION
    });

    expect([anonymous.kind, transitioning.kind, unknown.kind, resumed.kind, authenticated.kind]).toEqual([
      "anonymous",
      "login_transitioning",
      "login_unknown",
      "login_transitioning",
      "authenticated"
    ]);
    expect(authenticated).toMatchObject({ kind: "authenticated", session: SESSION });
    expect(Object.isFrozen(authenticated)).toBe(true);
  });

  it("logout unknown 保留同 epoch，继续退出后才能证明 anonymous", () => {
    const authenticated = authenticatedState();
    const transitioning = reduceAuthSessionState(authenticated, {
      type: "begin_logout",
      epochId: EPOCH_LOGOUT,
      reason: "logout"
    });
    const pending = reduceAuthSessionState(transitioning, {
      type: "logout_pending",
      epochId: EPOCH_LOGOUT,
      reason: "logout",
      error: new Error("network unknown")
    });
    const resumed = reduceAuthSessionState(pending, {
      type: "begin_logout",
      epochId: EPOCH_LOGOUT,
      reason: "logout"
    });
    const anonymous = reduceAuthSessionState(resumed, {
      type: "anonymous",
      reason: "logout"
    });

    expect(pending).toMatchObject({ kind: "logout_pending", epochId: EPOCH_LOGOUT });
    expect(anonymous).toEqual({ kind: "anonymous", reason: "logout" });
  });

  it("非法迁移、伪造 state 与畸形 auth/me 都收敛为 fatal", () => {
    const hotSwitch = reduceAuthSessionState(authenticatedState(), {
      type: "begin_login",
      epochId: EPOCH_LOGIN
    });
    const forged = normalizeAuthSessionState({ kind: "authenticated", session: SESSION });
    const malformedSession = reduceAuthSessionState(INITIAL_AUTH_SESSION_STATE, {
      type: "boot_authenticated",
      session: { user: null }
    });

    expect(hotSwitch.kind).toBe("fatal");
    expect(forged.kind).toBe("fatal");
    expect(malformedSession.kind).toBe("fatal");
  });

  it("external marker 从任意业务态立即进入零业务动作 stale 状态", () => {
    const stale = reduceAuthSessionState(authenticatedState(), {
      type: "external_stale",
      epochId: EPOCH_LOGOUT,
      phase: "transitioning",
      transitionKind: "logout"
    });
    const settled = reduceAuthSessionState(stale, {
      type: "external_stale",
      epochId: EPOCH_LOGOUT,
      phase: "settled"
    });

    expect(stale).toEqual({
      kind: "external_stale",
      epochId: EPOCH_LOGOUT,
      phase: "transitioning",
      transitionKind: "logout"
    });
    expect(settled).toEqual({ kind: "external_stale", epochId: EPOCH_LOGOUT, phase: "settled" });
  });
});

describe("Auth next redirect whitelist", () => {
  it.each([
    ["/projects", "/projects"],
    [
      "/projects/abc/inspiration?panel=director&from=root",
      "/projects/abc/inspiration?panel=director&from=root"
    ],
    ["/项目?tab=%E5%A4%A7%E7%BA%B2", "/%E9%A1%B9%E7%9B%AE?tab=%E5%A4%A7%E7%BA%B2"],
    ["/a/../projects?cursor=opaque", "/projects?cursor=opaque"]
  ])("保留合法站内 path/query：%s", (input, expected) => {
    expect(resolveAuthNextPath(input)).toBe(expected);
  });

  it.each([
    null,
    "",
    "projects",
    "//evil.example/path",
    "https://evil.example/path",
    "javascript:alert(1)",
    "/\\evil.example/path",
    "/%5Cevil.example/path",
    "/%2F%2Fevil.example/path",
    "/a/..//evil.example/path",
    "/a/%2e%2e//evil.example/path",
    "/projects\nnext",
    "/projects#fragment",
    " /projects"
  ])("拒绝 external/protocol/scheme/backslash/control：%s", (input) => {
    expect(resolveAuthNextPath(input)).toBe("/projects");
  });

  it.each([
    "/projects",
    "/a/../projects?cursor=opaque",
    "/a/..//evil.example/path",
    "/a/%2e%2e//evil.example/path"
  ])("最终交付值始终保持单斜杠站内 path：%s", (input) => {
    const resolved = resolveAuthNextPath(input);

    expect(resolved).toMatch(/^\/(?!\/)/u);
    expect(new URL(resolved, "https://narrative-maestro.invalid").origin).toBe(
      "https://narrative-maestro.invalid"
    );
  });

  it("未认证回跳只编码经过白名单的站内路径", () => {
    expect(createLoginRedirect("/projects/p1/rules?chapter=3")).toBe(
      "/login?next=%2Fprojects%2Fp1%2Frules%3Fchapter%3D3"
    );
    expect(createLoginRedirect("//evil.example")).toBe("/login?next=%2Fprojects");
  });
});
