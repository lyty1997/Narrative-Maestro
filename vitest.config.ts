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
    // db-integration 需要真 PG，由 vitest.db.config.ts + `pnpm test:db` 单独跑；默认 test（CI quality job 无 PG）排除之。
    exclude: ["**/node_modules/**", "**/dist/**", "tests/db-integration/**"],
    restoreMocks: true
  }
});
