/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：静态守卫 Auth consumer 不复制 coordinator/transport/cache owner，并保持 controller 在 keyed provider 外。
 */

import { globSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const AUTH_FEATURE_FILES = globSync("apps/web/src/features/auth/*.{ts,tsx}");

describe("Auth feature source ownership", () => {
  it("feature 不直接 fetch、读 cookie/Storage、建锁或清 QueryClient singleton", () => {
    const violations = AUTH_FEATURE_FILES.filter((file) => {
      const source = readFileSync(file, "utf8");
      return /\bfetch\s*\(|document\.cookie|localStorage|sessionStorage|BroadcastChannel|navigator\.locks|queryClient[^\n]*\.clear\(|\.client\.clear\(/u.test(
        source
      );
    });
    expect(violations).toEqual([]);
  });

  it("auth endpoint 只经 typed transport/capability wrapper，组件不持有 transport 或 cache", () => {
    const apiSource = readFileSync("apps/web/src/features/auth/api.ts", "utf8");
    const componentSource = readFileSync("apps/web/src/features/auth/components.tsx", "utf8");

    expect(apiSource).toContain("requestAuthLifecycleJson");
    expect(apiSource).toContain("requestAuthReconcileJson");
    expect(apiSource).toContain("requestJson");
    expect(componentSource).not.toMatch(/requestJson|requestAuth|QueryClient|queryClient|setQueryData/u);
  });

  it("Auth controller 位于 generation-keyed QueryClientProvider 外且共享同一 owner", () => {
    const source = readFileSync("apps/web/app/providers.tsx", "utf8");
    const authOpen = source.indexOf("<AuthSessionProvider queryClientOwner={owner}>");
    const queryOpen = source.indexOf("<SessionQueryClientProvider owner={owner}>");
    const queryClose = source.indexOf("</SessionQueryClientProvider>");
    const authClose = source.indexOf("</AuthSessionProvider>");

    expect(authOpen).toBeGreaterThanOrEqual(0);
    expect(queryOpen).toBeGreaterThan(authOpen);
    expect(queryClose).toBeGreaterThan(queryOpen);
    expect(authClose).toBeGreaterThan(queryClose);
  });
});
