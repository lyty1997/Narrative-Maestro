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
