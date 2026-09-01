"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 dev 登录、AuthGate、根路由与 logout，并对 transition/fatal 保持全屏遮罩。
 */

import * as React from "react";
import { useEffect, useState, type SubmitEvent } from "react";

import { presentApiError } from "../../api/errors.ts";
import { useAppPathname, useAppRouter } from "../../api/navigation.ts";
import { AppState } from "../../ui/app-state.tsx";
import { AuthInputError } from "./controller.ts";
import { useAuthSession } from "./provider.tsx";
import { createLoginRedirect, resolveAuthNextPath } from "./redirect.ts";
import type { AuthSessionState } from "./state.ts";
import styles from "./auth.module.css";

function currentBrowserPath(pathname: string): string {
  if (typeof window === "undefined" || window.location.pathname !== pathname) return pathname;
  return `${pathname}${window.location.search}`;
}

function invoke(operation: () => Promise<void>): void {
  void operation();
}

export function AuthStateScreen({ state }: Readonly<{ state: AuthSessionState }>): React.ReactNode {
  const auth = useAuthSession();
  switch (state.kind) {
    case "booting":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "loading",
              title: "正在验证登录状态",
              description: "只有 auth/me 确认当前用户与工作区后才会打开应用。",
              skeletonRows: 3
            }}
          />
        </main>
      );
    case "login_transitioning":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "loading",
              title: "正在建立安全会话",
              description: "正在隔离上一 session epoch 并核对当前身份。",
              skeletonRows: 2
            }}
          />
        </main>
      );
    case "logout_transitioning":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "loading",
              title: "正在安全退出",
              description: "本页已停止业务操作，正在保存本地 checkpoint 并清理内存数据。",
              skeletonRows: 2
            }}
          />
        </main>
      );
    case "external_stale":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "loading",
              title: "其他标签页已改变登录状态",
              description:
                state.phase === "settled"
                  ? "旧页面数据已隔离，正在重新载入当前会话。"
                  : "旧页面已被遮罩；等待发起方完成会话对账。",
              skeletonRows: 2
            }}
          />
        </main>
      );
    case "login_unknown":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "error",
              title: "尚未确认登录结果",
              error: state.error,
              actions: [
                {
                  kind: "action",
                  id: "resume-login",
                  label: "检查登录状态",
                  intent: "primary",
                  onSelect: () => {
                    invoke(auth.resumeLogin);
                  }
                }
              ]
            }}
          />
        </main>
      );
    case "logout_pending":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "error",
              title: "退出结果仍待确认",
              error: state.error,
              actions: [
                {
                  kind: "action",
                  id: "resume-logout",
                  label: "继续退出",
                  intent: "danger",
                  onSelect: () => {
                    invoke(auth.resumeLogout);
                  }
                }
              ]
            }}
          />
        </main>
      );
    case "fatal":
      return (
        <main className={styles["page"]}>
          <AppState
            model={{
              kind: "error",
              title: "登录安全边界不可用",
              error: state.error,
              actions: [
                {
                  kind: "action",
                  id: "reload-auth",
                  label: "重新加载",
                  intent: "primary",
                  onSelect: () => {
                    window.location.reload();
                  }
                }
              ]
            }}
          />
        </main>
      );
    case "anonymous":
    case "authenticated":
      return null;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function LoginScreen({ nextPath }: Readonly<{ nextPath?: string | null }>): React.ReactNode {
  const auth = useAuthSession();
  const router = useAppRouter();
  const destination = resolveAuthNextPath(nextPath);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (auth.state.kind === "authenticated") router.replace(destination);
  }, [auth.state.kind, destination, router]);

  if (auth.state.kind !== "anonymous") return <AuthStateScreen state={auth.state} />;

  const stateError = auth.state.error;
  const presentation = stateError === undefined ? undefined : presentApiError(stateError);
  const displayedError =
    localError ??
    (stateError instanceof AuthInputError ? stateError.message : (presentation?.message ?? null));

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setLocalError(null);
    if (email.trim().length === 0 || password.length === 0) {
      setLocalError("请输入邮箱和密码。");
      return;
    }
    invoke(() => auth.login({ email, password }));
  };

  return (
    <main className={styles["page"]}>
      <section className={styles["loginCard"]} aria-labelledby="login-title">
        <p className={styles["brand"]}>Narrative Maestro</p>
        <h1 id="login-title">开发环境登录</h1>
        <p className={styles["lead"]}>使用当前环境配置的 dev credentials 进入创作工作台。</p>
        <form className={styles["form"]} onSubmit={submit} noValidate>
          <label className={styles["field"]}>
            邮箱
            <input
              name="email"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => {
                setEmail(event.currentTarget.value);
              }}
            />
          </label>
          <label className={styles["field"]}>
            密码
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.currentTarget.value);
              }}
            />
          </label>
          {displayedError === null ? null : (
            <div className={styles["error"]} role="alert">
              {displayedError}
              {presentation?.kind === "api_error" ? <code>{presentation.errorCode}</code> : null}
              {presentation?.kind === "api_error" ? (
                <dl className={styles["errorReferences"]}>
                  {presentation.references.map((reference) => (
                    <div key={reference.kind}>
                      <dt>{reference.label}</dt>
                      <dd>{reference.shortId}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </div>
          )}
          <button className={styles["submit"]} type="submit">
            登录
          </button>
        </form>
      </section>
    </main>
  );
}

export function AuthGate({ children }: Readonly<{ children: React.ReactNode }>): React.ReactNode {
  const auth = useAuthSession();
  const pathname = useAppPathname();
  const router = useAppRouter();

  useEffect(() => {
    if (auth.state.kind !== "anonymous") return;
    const target =
      auth.state.reason === "logout" ? "/login" : createLoginRedirect(currentBrowserPath(pathname));
    router.replace(target);
  }, [auth.state, pathname, router]);

  if (auth.state.kind === "authenticated") return children;
  if (auth.state.kind === "anonymous") {
    return (
      <main className={styles["page"]}>
        <AppState
          model={{
            kind: "unauthorized",
            title: "需要重新登录",
            description: "正在转到登录页，并保留当前站内路径。",
            actions: []
          }}
        />
      </main>
    );
  }
  return <AuthStateScreen state={auth.state} />;
}

export function RootAuthRoute(): React.ReactNode {
  const auth = useAuthSession();
  const router = useAppRouter();

  useEffect(() => {
    if (auth.state.kind === "authenticated") router.replace("/projects");
    if (auth.state.kind === "anonymous") router.replace("/login");
  }, [auth.state.kind, router]);

  if (auth.state.kind === "authenticated" || auth.state.kind === "anonymous") {
    return (
      <main className={styles["page"]}>
        <AppState
          model={{
            kind: "loading",
            title: "正在进入创作工作台",
            description: "登录状态已确认，正在切换到对应入口。",
            skeletonRows: 2
          }}
        />
      </main>
    );
  }
  return <AuthStateScreen state={auth.state} />;
}

export function LogoutButton(): React.ReactNode {
  const auth = useAuthSession();
  if (auth.state.kind !== "authenticated") return null;
  return (
    <button
      className={styles["logout"]}
      type="button"
      onClick={() => {
        invoke(auth.logout);
      }}
    >
      退出登录
    </button>
  );
}
