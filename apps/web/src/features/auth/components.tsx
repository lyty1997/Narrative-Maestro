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
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { AuthInputError } from "./controller.ts";
import { useAuthSession } from "./provider.tsx";
import { createLoginRedirect, resolveAuthNextPath } from "./redirect.ts";
import type { AuthSessionState } from "./state.ts";
import styles from "./auth.module.css";
import { isWorkbench } from "../../api/workbench.ts";
import { AuthorLogin } from "./author-login.tsx";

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
              title: "正在检查登录状态",
              description: "正在准备你的创作工作台。",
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
              title: "正在登录",
              description: "正在确认你的账号。",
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
              title: "正在退出登录",
              description: "正在处理还没保存的修改。",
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
              title: "你在另一个页面更改了登录状态",
              description:
                state.phase === "settled"
                  ? "正在重新打开工作台。"
                  : "另一个页面完成登录或退出后，这里会自动更新。",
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
              title: "还无法确认是否已登录",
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
              title: "还无法确认是否已退出",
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
              title: "暂时无法确认登录状态",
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
        <h1 id="login-title">登录创作工作台</h1>
        <p className={styles["lead"]}>使用试用账号的邮箱和密码登录。</p>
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
              {presentation && <ErrorReferences references={presentation.references} />}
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
  const workbench = isWorkbench();
  const auth = useAuthSession();
  const pathname = useAppPathname();
  const router = useAppRouter();

  useEffect(() => {
    if (auth.state.kind !== "anonymous" || workbench) return;
    const target =
      auth.state.reason === "logout" ? "/login" : createLoginRedirect(currentBrowserPath(pathname));
    router.replace(target);
  }, [auth.state, pathname, router, workbench]);

  if (auth.state.kind === "authenticated") return children;
  if (auth.state.kind === "anonymous") {
    if (workbench) return <AuthorLogin />;
    return (
      <main className={styles["page"]}>
        <AppState
          model={{
            kind: "unauthorized",
            title: "需要重新登录",
            description: "正在转到登录页。",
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
            description: "正在打开页面。",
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
