/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置默认单元与非数据库集成测试的 Vitest 运行范围。
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // 真 PG / Valkey suite 由各自专用 config + script 运行；默认 test（CI quality job 无外部服务）排除之。
    exclude: ["**/node_modules/**", "**/dist/**", "tests/db-integration/**", "tests/valkey-integration/**"],
    restoreMocks: true
  }
});
