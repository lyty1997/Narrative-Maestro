"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在当前登录范围内打开本机协作窗口，换号、关闭和退出时取消在途请求。
 */

import * as React from "react";
import { useAuthSession } from "../auth/provider.tsx";
import { beginCliLifetime } from "./lifetime.ts";
import type { GrantOwner } from "./grant-activity.ts";
import styles from "./assistant.module.css";

interface Props {
  readonly scope: string;
  readonly label: string;
  readonly children: (owner: GrantOwner) => React.ReactNode;
}
function Launcher({ label, children }: Props): React.ReactElement {
  const [owner, setOwner] = React.useState<GrantOwner | null>(null);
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
      {owner ? children(owner) : null}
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
