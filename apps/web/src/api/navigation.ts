/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中导出当前 Next App Router 的客户端 pathname 与导航 hook。
 */

import { useContext, useMemo } from "react";
import { useRouter } from "next/navigation.js";
import { LeaveContext } from "../ui/leave-guard.tsx";

export { usePathname as useAppPathname } from "next/navigation.js";

export function useAppRouter(): ReturnType<typeof useRouter> {
  const router = useRouter();
  const guard = useContext(LeaveContext);
  return useMemo<ReturnType<typeof useRouter>>(
    () => ({
      ...router,
      push(href, options) {
        const go = (): void => {
          router.push(href, options);
        };
        if (!guard?.intercept("route", go)) go();
      },
      replace(href, options) {
        const go = (): void => {
          router.replace(href, options);
        };
        if (!guard?.intercept("route", go)) go();
      }
    }),
    [guard, router]
  );
}
