/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：静态守卫浏览器 API 层不读取代理 target、不落盘敏感 token，也不直接记录请求上下文。
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const API_SOURCE_FILES = [
  "apps/web/src/api/auth-epoch.ts",
  "apps/web/src/api/client.ts",
  "apps/web/src/api/csrf.ts",
  "apps/web/src/api/idempotency.ts"
] as const;
const BROWSER_EPOCH_PLATFORM = "apps/web/src/api/browser-auth-epoch-platform.ts";

describe("Web browser security boundary", () => {
  it("proxy target 只留在 server config，CSRF/key 不写 Web Storage 或 console", () => {
    const apiSources = API_SOURCE_FILES.map((path) => readFileSync(path, "utf8")).join("\n");

    expect(apiSources).not.toContain("WEB_API_PROXY_TARGET");
    expect(apiSources).not.toContain("NEXT_PUBLIC_");
    expect(apiSources).not.toMatch(/\b(?:localStorage|sessionStorage)\s*\./u);
    expect(apiSources).not.toMatch(/\bconsole\s*\./u);
  });

  it("只有 browser epoch adapter 可访问 Web Storage，且只持久化不透明 marker", () => {
    const apiSources = API_SOURCE_FILES.map((path) => readFileSync(path, "utf8")).join("\n");
    const platformSource = readFileSync(BROWSER_EPOCH_PLATFORM, "utf8");

    expect(apiSources).not.toMatch(/\b(?:localStorage|sessionStorage)\s*\./u);
    expect(platformSource).toContain("nm.auth_epoch");
    expect(platformSource).not.toContain("csrf_token");
    expect(platformSource).not.toContain("Idempotency-Key");
    expect(platformSource).not.toMatch(/\bconsole\s*\./u);
  });
});
