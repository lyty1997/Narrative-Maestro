/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web API proxy target 与真实 rewrite 测试 distDir 的 phase/safety 配置边界。
 */

import { describe, expect, it } from "vitest";

import createNextConfig from "../../apps/web/next.config.ts";
import { resolveWebApiProxyTarget, WebRuntimeConfigError } from "../../apps/web/src/server/web-api-proxy.ts";

const PHASE_DEVELOPMENT_SERVER = "phase-development-server";
const PHASE_PRODUCTION_BUILD = "phase-production-build";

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

describe("Next rewrite test distDir", () => {
  it("只在 development phase 接受安全隔离目录，production/路径逃逸均 fail loud", () => {
    const previous = process.env["NM_WEB_TEST_DIST_DIR"];
    try {
      process.env["NM_WEB_TEST_DIST_DIR"] = ".next/rewrite-tests/fixture-1";
      expect(createNextConfig(PHASE_DEVELOPMENT_SERVER)).toMatchObject({
        distDir: ".next/rewrite-tests/fixture-1"
      });
      expect(() => createNextConfig(PHASE_PRODUCTION_BUILD)).toThrow(
        "NM_WEB_TEST_DIST_DIR 只允许 development server phase 使用"
      );

      process.env["NM_WEB_TEST_DIST_DIR"] = ".next/../outside";
      expect(() => createNextConfig(PHASE_DEVELOPMENT_SERVER)).toThrow(
        "NM_WEB_TEST_DIST_DIR 只允许 .next/rewrite-tests/<安全叶子> 测试目录"
      );
    } finally {
      if (previous === undefined) delete process.env["NM_WEB_TEST_DIST_DIR"];
      else process.env["NM_WEB_TEST_DIST_DIR"] = previous;
    }
  });
});
