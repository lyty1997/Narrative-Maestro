"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在当前登录范围内打开本机协作窗口，换号、关闭和退出时取消在途请求。
 */

import * as React from "react";
import { useAuthSession } from "../auth/provider.tsx";
import { beginCliLifetime, type CliLifetime } from "./lifetime.ts";
import { watchGrantActivity, type ClockView } from "./grant-activity.ts";
import type { GrantClock } from "./activity-api.ts";
import styles from "./assistant.module.css";
const clocks = React.createContext<ClockView>({ clocks: new Map(), uncertain: false });
export function useGrantClocks(): {
  readonly uncertain: boolean;
  readonly current: <T extends GrantClock & { readonly grant_id: string }>(grant: T) => T;
} {
  const view = React.useContext(clocks);
  return {
    uncertain: view.uncertain,
    current(grant) {
      const latest = view.clocks.get(grant.grant_id);
      if (grant.state !== "active" || !latest) return grant;
      if (latest.state === "active" && Date.parse(latest.expires_at) < Date.parse(grant.expires_at))
        return grant;
      return { ...grant, ...latest };
    }
  };
}
interface Props {
  readonly scope: string;
  readonly label: string;
  readonly children: (owner: CliLifetime) => React.ReactNode;
}
function Launcher({ label, children, scope }: Props): React.ReactElement {
  const [view, setView] = React.useState<ClockView>({ clocks: new Map(), uncertain: false });
  React.useLayoutEffect(() => watchGrantActivity(scope, setView), [scope]);
  const [owner, setOwner] = React.useState<CliLifetime | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useLayoutEffect(() => {
    if (!owner) return;
    const dismiss = (): void => {
      setOwner(null);
    };
    owner.signal.addEventListener("abort", dismiss, { once: true });
    return () => {
      owner.signal.removeEventListener("abort", dismiss);
      owner.close();
    };
  }, [owner]);
  return (
    <>
      <button
        type="button"
        className={styles["open"]}
        aria-haspopup="dialog"
        onClick={() => {
          try {
            setOwner(beginCliLifetime());
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        {label}
      </button>
      {failed ? <span role="alert">请重新登录后再试。</span> : null}
      {owner ? <clocks.Provider value={view}>{children(owner)}</clocks.Provider> : null}
    </>
  );
}

export function CliLauncher({ scope, ...props }: Props): React.ReactNode {
  const { state } = useAuthSession();
  if (state.kind !== "authenticated") return null;
  return (
    <Launcher
      key={state.session.tenant.id + ":" + state.session.user.id + ":" + scope}
      scope={scope}
      {...props}
    />
  );
}
