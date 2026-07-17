/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置 Drizzle Kit 的 PostgreSQL schema、迁移目录与开发连接。
 */

import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  // schema.ts 由 A.05（AXMI-35）落 Drizzle typed schema 时创建；当前仓库尚无此文件，
  // 故 drizzle-kit generate/check 在 A.05 前不可运行（CI 走裸 SQL migration，不经 drizzle-kit）。
  schema: "./packages/core/src/db/schema.ts",
  out: "./packages/core/migrations/drizzle",
  dbCredentials: {
    url:
      process.env["DATABASE_URL"] ??
      "postgresql://narrative:narrative_dev_password@127.0.0.1:5432/narrative_maestro"
  },
  migrations: {
    table: "__drizzle_migrations",
    schema: "public"
  }
});
