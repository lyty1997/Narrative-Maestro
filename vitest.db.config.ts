/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置真实 PostgreSQL 集成测试的串行 Vitest 运行环境。
 */

import { configDefaults, defineConfig } from "vitest/config";

// 真 PG 集成测试专用配置：只收 tests/db-integration/**，需要 docker PG + 已 migrate + db:roles。
// 与默认 vitest.config.ts 分离，使默认 `pnpm test`（CI quality job 无 PG）不会跑到这些用例。
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/db-integration/**/*.test.ts"],
    // Vitest 会把命令行 exclude 追加到数组，给每次文件发现单独的配置副本。
    exclude: [...configDefaults.exclude],
    globalSetup: ["tests/db-integration/safety-setup.ts"],
    restoreMocks: true,
    // 共享同一个 DB，文件间串行、单 fork，避免并发 seed 互相干扰。
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 20000
  }
});
