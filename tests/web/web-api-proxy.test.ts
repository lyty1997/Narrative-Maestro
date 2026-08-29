/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web API proxy target 的 dev/test 缺省、production 缺省与显式 fail-closed 配置边界。
 */

import { describe, expect, it } from "vitest";

import { resolveWebApiProxyTarget, WebRuntimeConfigError } from "../../apps/web/src/server/web-api-proxy.ts";

describe("resolveWebApiProxyTarget", () => {
  it("dev/test 缺省为 loopback API，production 缺省不注册 Next rewrite", () => {
    expect(resolveWebApiProxyTarget({ explicitTarget: undefined, allowDevelopmentDefault: true })).toBe(
      "http://127.0.0.1:3002"
    );
    expect(
      resolveWebApiProxyTarget({ explicitTarget: undefined, allowDevelopmentDefault: false })
    ).toBeNull();
  });

  it.each([
    ["http://127.0.0.1:4100", "http://127.0.0.1:4100"],
    ["https://api.example.test/", "https://api.example.test"],
    ["HTTPS://API.EXAMPLE.TEST:443", "https://api.example.test"]
  ])("合法 HTTP(S) origin 规范化：%s", (raw, expected) => {
    expect(resolveWebApiProxyTarget({ explicitTarget: raw, allowDevelopmentDefault: false })).toBe(expected);
  });

  it.each([
    "",
    " http://127.0.0.1:3002",
    "//127.0.0.1:3002",
    "ftp://127.0.0.1:3002",
    "http://user:secret@127.0.0.1:3002",
    "http://127.0.0.1:3002/api",
    "http://127.0.0.1:3002/%2e%2e",
    "http://127.0.0.1:3002?tenant=x",
    "http://127.0.0.1:3002#fragment"
  ])("非法显式 target 拒启动且不回退默认值：%s", (raw) => {
    expect(() => resolveWebApiProxyTarget({ explicitTarget: raw, allowDevelopmentDefault: true })).toThrow(
      WebRuntimeConfigError
    );
  });
});
