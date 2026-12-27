/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置 Narrative Maestro Web 应用的 Next.js 构建行为。
 */

import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";

import { resolveWebApiProxyTarget } from "./src/server/web-api-proxy.ts";

const baseConfig: NextConfig = {
  // 本地试用也要能点到左下角的正文操作，诊断错误仍由 Next 展示。
  devIndicators: false,
  allowedDevOrigins: ["127.0.0.1"],
  // Next 内建 gzip 会等待压缩窗口，令小 SSE chunk 看起来像 terminal 后才返回；外层 Caddy 负责静态压缩。
  compress: false,
  experimental: {
    // TS 6 有完整 compiler API；该 checker 仍严格报错，同时避开 CLI --showConfig 捕获空 stdout 的构建器故障。
    useTypeScriptCli: false
  }
};

export default function createNextConfig(phase: string): NextConfig {
  const isolatedTestDistDir = process.env["NM_WEB_TEST_DIST_DIR"];
  if (isolatedTestDistDir !== undefined) {
    if (phase !== PHASE_DEVELOPMENT_SERVER) {
      throw new Error("NM_WEB_TEST_DIST_DIR 只允许 development server phase 使用");
    }
    if (!/^\.next\/rewrite-tests\/[a-z0-9-]+$/u.test(isolatedTestDistDir)) {
      throw new Error("NM_WEB_TEST_DIST_DIR 只允许 .next/rewrite-tests/<安全叶子> 测试目录");
    }
  }
  const runtimeConfig: NextConfig = {
    ...baseConfig,
    ...(isolatedTestDistDir === undefined ? {} : { distDir: isolatedTestDistDir })
  };
  const proxyTarget = resolveWebApiProxyTarget({
    explicitTarget: process.env["WEB_API_PROXY_TARGET"],
    allowDevelopmentDefault: phase === PHASE_DEVELOPMENT_SERVER || process.env.NODE_ENV === "test"
  });

  // 正式部署由 Caddy 在 Next 之前分流 /api/*；没有显式 target 时不烘焙浏览器直连兜底。
  if (proxyTarget === null) {
    return runtimeConfig;
  }

  return {
    ...runtimeConfig,
    rewrites() {
      // 仅代理网页契约。/api/cli/v1 的上游即使只监听回环，也不能借 Next 转发。
      return Promise.resolve(
        ["/api/auth/:path*", "/api/v1/:path*"].map((source) => ({
          source,
          destination: `${proxyTarget}${source}`
        }))
      );
    }
  };
}
