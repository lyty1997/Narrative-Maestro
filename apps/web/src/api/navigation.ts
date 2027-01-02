/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中导出当前 Next App Router 的客户端 pathname 与导航 hook。
 */

import { useContext, useMemo, useSyncExternalStore } from "react";
import { isWorkbench } from "./workbench.ts";
import { usePathname, useRouter } from "next/navigation.js";
import { LeaveContext } from "../ui/leave-guard.tsx";

const change = "nm:workspace-route";
function subscribe(listener: () => void) {
  if (!isWorkbench()) return () => undefined;
  window.addEventListener("popstate", listener);
  window.addEventListener(change, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(change, listener);
  };
}
function current() {
  if (!isWorkbench()) return "";
  const hash = window.location.hash;
  if (hash.startsWith("#book-")) return "/projects/" + hash.slice(6) + "/inspiration";
  return hash.startsWith("#/projects/") ? hash.slice(1) : "/projects";
}
export function useAppPathname() {
  const pathname = usePathname();
  return useSyncExternalStore(subscribe, current, () => "") || pathname;
}
export function localHref(path: string) {
  return path === "/projects" ? "/projects" : "/projects#" + path;
}
export function navigateLocal(path: string, replace = false) {
  if (path !== "/projects" && !path.startsWith("/projects/")) return;
  window.history[replace ? "replaceState" : "pushState"](null, "", localHref(path));
  window.dispatchEvent(new Event(change));
}

export function useAppRouter(): ReturnType<typeof useRouter> {
  const router = useRouter();
  const guard = useContext(LeaveContext);
  return useMemo<ReturnType<typeof useRouter>>(
    () => ({
      ...router,
      push(href, options) {
        const go = (): void => {
          if (isWorkbench()) navigateLocal(href);
          else router.push(href, options);
        };
        if (!guard?.intercept("route", go)) go();
      },
      replace(href, options) {
        const go = (): void => {
          if (isWorkbench()) navigateLocal(href, true);
          else router.replace(href, options);
        };
        if (!guard?.intercept("route", go)) go();
      }
    }),
    [guard, router]
  );
}
