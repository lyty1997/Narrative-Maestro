/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅拦截同页的 Next 导航，保留新标签页和下载的原始行为。
 */

"use client";
import * as React from "react";
import LinkModule from "next/link.js";
import { LeaveContext } from "./leave-guard.tsx";

const Link = LinkModule.default;

export function WorkspaceLink(props: React.ComponentPropsWithoutRef<typeof Link>): React.ReactElement {
  const guard = React.useContext(LeaveContext);
  const anchor = React.useRef<HTMLAnchorElement>(null);
  return (
    <Link
      {...props}
      ref={anchor}
      onNavigate={(event) => {
        const trigger = anchor.current;
        if (
          guard?.intercept("route", () => {
            if (trigger?.isConnected) trigger.click();
          })
        )
          event.preventDefault();
        else props.onNavigate?.(event);
      }}
    />
  );
}
