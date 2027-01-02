/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅拦截同页的 Next 导航，保留新标签页和下载的原始行为。
 */

"use client";
import * as React from "react";
import LinkModule from "next/link.js";
import { isWorkbench } from "../api/workbench.ts";
import { localHref, navigateLocal } from "../api/navigation.ts";
import { LeaveContext } from "./leave-guard.tsx";

const Link = LinkModule.default;

export function WorkspaceLink(props: React.ComponentPropsWithoutRef<typeof Link>): React.ReactElement {
  const guard = React.useContext(LeaveContext);
  const anchor = React.useRef<HTMLAnchorElement>(null);
  if (isWorkbench() && typeof props.href === "string") {
    const { href, onClick, onNavigate, ...rest } = props;
    return (
      <a
        {...rest}
        href={localHref(href)}
        onClick={(event) => {
          onClick?.(event);
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            props.download ||
            props.target
          )
            return;
          event.preventDefault();
          const go = () => {
            const navigation = new Event("navigate", { cancelable: true });
            onNavigate?.(navigation);
            if (!navigation.defaultPrevented) navigateLocal(href);
          };
          if (!guard?.intercept("route", go)) go();
        }}
      />
    );
  }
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
